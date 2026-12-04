import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from app.gateway_process import GatewayProcessManager
from app.gateway_process_log import (
    GATEWAY_LOG_BACKUPS,
    GatewayProcessLog,
    RollingGatewayLog,
    configure_gateway_logging,
)
from app.process_security import ProcessSecurity


def wait_for_status(manager, state):
    deadline = time.monotonic() + 15
    while manager.startup_status["state"] != state and time.monotonic() < deadline:
        time.sleep(.02)
    assert manager.startup_status["state"] == state, manager.startup_status
    return manager.startup_status


def retained_bytes(path: Path) -> bytes:
    files = [path.with_name(f"{path.name}.{i}") for i in range(GATEWAY_LOG_BACKUPS, 0, -1)] + [path]
    return b"".join(p.read_bytes() for p in files if p.exists())


def assert_bounded(path: Path, maximum: int) -> None:
    files = list(path.parent.glob(f"{path.name}*"))
    assert len(files) <= GATEWAY_LOG_BACKUPS + 1
    assert all(p.stat().st_size <= maximum for p in files)


def test_rotation_is_bounded_during_writes_and_keeps_latest_bytes(tmp_path):
    path = tmp_path / "gateway.log"
    writer = RollingGatewayLog(path, max_bytes=100)
    complete = b""
    try:
        for index in range(50):
            chunk = (f"request {index}: ".encode() + b"x" * 31 + b"\n")
            writer.write(chunk)
            complete += chunk
            assert_bounded(path, 100)
            remaining = retained_bytes(path)
            assert remaining == complete[-len(remaining):]
    finally:
        writer.close()


def test_one_large_write_cannot_exceed_file_limit(tmp_path):
    path = tmp_path / "gateway.log"
    writer = RollingGatewayLog(path, max_bytes=128)
    payload = bytes(range(256)) * 100
    writer.write(payload)
    writer.close()
    assert_bounded(path, 128)
    assert retained_bytes(path) == payload[-384:]


def test_old_oversized_files_are_trimmed_before_opening(tmp_path):
    path = tmp_path / "gateway.log"
    for index in range(3):
        target = path if not index else path.with_name(f"{path.name}.{index}")
        target.write_bytes(b"old" * 1000 + f"tail {index}".encode())
    writer = RollingGatewayLog(path, max_bytes=100)
    assert_bounded(path, 100)
    assert path.read_bytes().endswith(b"tail 0")
    writer.write(b"new run\n")
    writer.close()
    assert_bounded(path, 100)
    assert retained_bytes(path).endswith(b"tail 0new run\n")


def test_restart_appends_small_log_without_discarding_history(tmp_path):
    path = tmp_path / "gateway.log"
    for payload in (b"first\n", b"second\n"):
        writer = RollingGatewayLog(path, max_bytes=100)
        writer.write(payload)
        writer.close()
    assert path.read_bytes() == b"first\nsecond\n"


def start_child(script: str):
    return subprocess.Popen(
        [sys.executable, "-u", "-c", script], stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, bufsize=0,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def test_pipe_capture_drains_large_output_and_keeps_final_stderr(tmp_path):
    path = tmp_path / "gateway.log"
    log = GatewayProcessLog(path, max_bytes=1024)
    process = start_child("import os; os.write(1, b'x' * 262144); os.write(2, b'final error\\n')")
    try:
        log.start(process.stdout)
        assert process.wait(timeout=5) == 0
        assert log.finish()
        assert_bounded(path, 1024)
        assert retained_bytes(path).endswith(b"final error\n")
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)
        log.finish()


def test_write_failure_still_drains_pipe_without_repeated_errors(tmp_path, monkeypatch, caplog):
    log = GatewayProcessLog(tmp_path / "gateway.log", max_bytes=1024)

    def fail(_):
        raise OSError("disk full")

    monkeypatch.setattr(log._writer, "write", fail)
    process = start_child("import os; os.write(1, b'x' * 1048576)")
    try:
        log.start(process.stdout)
        assert process.wait(timeout=5) == 0
        assert log.finish()
        assert sum("draining output without saving" in r.message for r in caplog.records) == 1
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)
        log.finish()


def test_log_filter_defaults_and_explicit_diagnostic_override():
    env = {}
    configure_gateway_logging(env)
    assert env["TIANCE_GATEWAY_LOG_LEVEL"] == "warning"
    env["TIANCE_GATEWAY_LOG_LEVEL"] = "debug"
    configure_gateway_logging(env)
    assert env["TIANCE_GATEWAY_LOG_LEVEL"] == "debug"


def test_gateway_startup_failure_reaps_process_and_closes_log(tmp_path, monkeypatch):
    import app.gateway_process as module

    executable = tmp_path / "main.py"
    executable.touch()
    manager = GatewayProcessManager(SimpleNamespace(
        api_host="127.0.0.1", api_port=18000, gateway_listen_host="127.0.0.1",
        gateway_entrypoint=str(executable), backend_url="http://127.0.0.1:18200",
        external_access_enabled=False, dev_url="",
    ), ProcessSecurity())
    monkeypatch.setattr(module, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(module, "is_port_open", lambda *_: False)
    created = []
    popen = subprocess.Popen

    def launch(_args, **kwargs):
        assert kwargs['env']['TIANCE_GATEWAY_LOG_LEVEL'] == 'warning'
        interpreter = tmp_path / "runtime/python/py313/python.exe" if os.name == "nt" else Path(sys.executable)
        assert _args == [str(interpreter), "-B", "-u", str(executable)]
        child = popen([sys.executable, '-u', '-c', 'import sys,time; sys.stdin.readline(); time.sleep(30)'], **kwargs)
        created.append(child)
        return child

    monkeypatch.setattr(module.subprocess, 'Popen', launch)

    def fail_ready():
        raise RuntimeError('simulated readiness failure')

    monkeypatch.setattr(manager, '_wait_until_ready', fail_ready)
    manager.start()
    assert "simulated readiness failure" in wait_for_status(manager, "error")["message"]
    assert created[0].poll() is not None
    assert created[0].stdout.closed
    manager.stop()
    # A new writer can replace the file: neither failed startup nor stop leaks it.
    writer = RollingGatewayLog(tmp_path / 'Data/logs/gateway.log', max_bytes=1)
    writer.write(b'two bytes')
    writer.close()


def test_gateway_spawn_failure_closes_log(tmp_path, monkeypatch):
    import app.gateway_process as module

    executable = tmp_path / "main.py"
    executable.touch()
    manager = GatewayProcessManager(SimpleNamespace(
        api_host="127.0.0.1", api_port=18000, gateway_listen_host="127.0.0.1",
        gateway_entrypoint=str(executable), backend_url="http://127.0.0.1:18200",
        external_access_enabled=False, dev_url="",
    ), ProcessSecurity())
    monkeypatch.setattr(module, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(module, "is_port_open", lambda *_: False)

    def fail_spawn(*args, **kwargs):
        raise OSError('simulated spawn failure')

    monkeypatch.setattr(module.subprocess, 'Popen', fail_spawn)
    manager.start()
    assert "simulated spawn failure" in wait_for_status(manager, "error")["message"]
    assert manager._log.finish()
    manager.stop()


def test_brief_health_timeout_keeps_the_same_gateway(monkeypatch):
    import app.gateway_process as module

    manager = GatewayProcessManager(SimpleNamespace(), ProcessSecurity())
    process = Mock()
    process.poll.return_value = None
    manager._process = process
    monkeypatch.setattr(module, "HEALTH_RECHECK_SECONDS", 0)
    probe = Mock(side_effect=[None, 2])
    monkeypatch.setattr(manager, "_health_protocol", probe)
    manager._maintain_locked()
    assert probe.call_count == 2
    assert manager._process is process
    process.stdin.close.assert_not_called()


def test_watchdog_restarts_its_unresponsive_child_and_stops_with_shell(tmp_path, monkeypatch):
    import app.gateway_process as module

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    entry = tmp_path / "main.py"
    entry.write_text(
        "import os, sys, time\n"
        "from http.server import BaseHTTPRequestHandler, HTTPServer\n"
        "from pathlib import Path\n"
        "sys.stdin.readline()\n"
        "class Health(BaseHTTPRequestHandler):\n"
        "    def do_GET(self):\n"
        "        if Path('stall-' + str(os.getpid())).exists(): time.sleep(30)\n"
        "        self.send_response(200); self.end_headers()\n"
        "        self.wfile.write(b'{\"security_protocol\":2}')\n"
        "    def log_message(self, *args): pass\n"
        "HTTPServer(('127.0.0.1', int(os.environ['TIANCE_GATEWAY_PORT'])), Health).serve_forever()\n",
        encoding="utf-8",
    )
    manager = GatewayProcessManager(SimpleNamespace(
        api_host="127.0.0.1", api_port=port, api_url=f"http://127.0.0.1:{port}",
        gateway_listen_host="127.0.0.1", gateway_entrypoint=str(entry),
        backend_url="http://127.0.0.1:1", external_access_enabled=False, dev_url="",
    ), ProcessSecurity())
    monkeypatch.setattr(module, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(module, "HEALTH_INTERVAL_SECONDS", .05)
    monkeypatch.setattr(module, "HEALTH_RECHECK_SECONDS", .05)
    monkeypatch.setattr(module, "GATEWAY_STOP_TIMEOUT_SECONDS", .1)
    children = []
    popen = subprocess.Popen

    def launch(args, **kwargs):
        child = popen([sys.executable, *args[1:]], **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(module.subprocess, "Popen", launch)
    try:
        manager.start()
        wait_for_status(manager, "ready")
        first = children[0]
        (tmp_path / f"stall-{first.pid}").touch()
        deadline = time.monotonic() + 15
        while len(children) < 2 and time.monotonic() < deadline:
            time.sleep(.05)
        assert len(children) == 2 and first.poll() is not None
        deadline = time.monotonic() + 5
        while manager._health_protocol() != 2 and time.monotonic() < deadline:
            time.sleep(.05)
        assert manager._health_protocol() == 2 and len(children) == 2
        monitor = manager._monitor
    finally:
        manager.stop()
    assert not monitor.is_alive()
    assert all(child.poll() is not None for child in children)
