"""Real ConPTY processes, local temporary workspaces and independent HTTP/WS clients."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
import sys
import threading
import time
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.api.routes import terminal as api
from app.core.errors import register_exception_handlers
from app.core.gateway_auth import GatewayAuthenticationMiddleware
from app.domain.terminal.plan import Plan, Step
from app.infra.file_workspace import FileWorkspaceStorage
from app.services.program_runner.languages import tools_for
from app.services.project import ProjectFileService
from app.services.terminal.manager import TerminalManager
from app.services.terminal.session import child_environment

WINDOWS = pytest.mark.skipif(os.name != "nt", reason="ConPTY requires Windows")
URL = "/api/terminals"
PROJECT = str(uuid4())
QUERY = "?project_id=" + PROJECT
HEADERS = {"x-tiance-gateway-token": "test-only", "x-tiance-desktop-terminal": "1"}


@pytest.fixture
def client(tmp_path, monkeypatch):
    files = ProjectFileService(SimpleNamespace(get_project=lambda key:
        SimpleNamespace(root_path=str(tmp_path)) if key == PROJECT else None), FileWorkspaceStorage(), None)
    registry = TerminalManager()
    monkeypatch.setattr(api, "get_project_file_service", lambda: files)
    monkeypatch.setattr(api, "get_terminal_manager", lambda: registry)
    app = FastAPI()
    app.add_middleware(GatewayAuthenticationMiddleware, token="test-only")
    register_exception_handlers(app)
    app.include_router(api.router, prefix="/api")
    with TestClient(app) as test:
        test.headers.update(HEADERS)
        try:
            yield test
        finally:
            test.portal.call(registry.close)


def launch(path=None, executable=None):
    program = None
    if path:
        program = dict(path=path.name, executable=executable or sys.executable,
                       digest=hashlib.sha256(path.read_text(encoding="utf8").encode()).hexdigest())
    return dict(request_id=str(uuid4()), project_id=PROJECT, program=program, cols=90, rows=25)


def start(client, body):
    response = client.post(URL, json=body)
    assert response.status_code == 200, response.text
    return URL + "/" + response.json()["id"]


def settle(client, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        state = client.get(URL + QUERY).json()["sessions"][-1]
        if state["phase"] in {"failed", "exited", "stopped"}:
            return state
        time.sleep(0.04)
    pytest.fail(f"Program did not exit: {state}")


def test_output_pages_reassemble_vt_and_utf8_across_byte_boundaries():
    from app.services.terminal.output import Transcript
    log = Transcript()
    try:
        data = ("\x1b[32m甲乙🙂\r\n" * 5130).encode()
        log.append(data[:6])
        partial = log.page(0, 64, finished=False)
        assert partial["next_offset"] == 5 and partial["has_more"] and not partial["complete"]
        log.append(data[6:])
        with pytest.raises(ValueError):
            log.page(6, 64, finished=True)
        offset = 0
        pages = []
        while offset < len(data):
            page = log.page(offset, 67, finished=True)
            assert offset < page["next_offset"] <= offset + 67
            offset = page["next_offset"]
            pages.append(page["output"])
        assert page["complete"] and not page["has_more"]
        assert "".join(pages).encode() == data
    finally:
        log.close()


def test_plain_text_tracks_vt_and_utf8_boundaries_across_pages_and_random_seeks():
    from app.services.terminal.output import Transcript
    from app.services.terminal.plain import BLOCK
    log = Transcript()
    try:
        prefix = "x" * (BLOCK - 1) + "中"
        title = "private-title" * 1600
        stream = (prefix + "\x1b]0;" + title + "\x1b\\甲\x1b[?25l\x1b[1;81H"
                  "\x1b[31m红色🙂\x1b[m\x1b]8;;url\x07链接\x1b]8;;\x07"
                  "\x1bPdiscard me\x1b\\\r\n\t乙\x9b2J\x1b(B")
        raw = stream.encode()
        for start in range(0, len(raw), 33):
            log.append(raw[start:start + 33])
        def plain(offset, limit):
            return log.page(offset, limit, finished=True, output_format="plain")
        offset = len(prefix.encode())
        parts = []
        while offset < len(raw):
            page = plain(offset, 521 if offset < len(raw) - 600 else 4)
            assert page["format"] == "plain" and page["next_offset"] > offset
            parts.append(page["output"])
            offset = page["next_offset"]
        expected = "甲红色🙂链接\r\n\t乙"
        assert "".join(parts) == expected and page["complete"]
        assert plain(2 * BLOCK, BLOCK)["output"] == expected
        assert plain(BLOCK + 2, 4)["output"] == ""
        assert log.page(0, 65536, finished=True)["output"] == stream
        assert plain(0, 65536)["output"] == prefix + expected
    finally:
        log.close()


def test_input_wait_has_a_deadline_and_does_not_carry_input_across_a_compilation(tmp_path):
    from app.core.errors import ConflictError
    from app.services.terminal.session import Session

    async def exercise():
        for stage in ("running", "compiling"):
            plan = Plan("project", "test", tmp_path, (Step(stage, ("test",)),))
            item = Session("id", plan, (80, 24), None)
            try:
                if stage == "compiling":
                    with pytest.raises(ConflictError, match="编译"):
                        await item.wait_for_input_ready()
                    continue
                with pytest.raises(ConflictError, match="超时"):
                    await item.wait_for_input_ready(.01)
                started = asyncio.create_task(item.wait_for_input_ready())
                await asyncio.sleep(0)
                assert not started.done()
                item._transition("running", pid=123)
                await asyncio.wait_for(started, 1)
                assert not item._readers
            finally:
                item.output.close()

    asyncio.run(exercise())


def test_input_offset_respects_multibyte_characters_across_pipe_frames():
    from app.services.terminal.output import Transcript
    log = Transcript()
    try:
        text = "甲A🙂乙"
        data = text.encode()
        for index, byte in enumerate(data, 1):
            log.append(bytes([byte]))
            assert log.input_offset() == len(data[:index].decode(errors="ignore").encode())
        assert log.page(0, 100, finished=True)["output"] == text
    finally:
        log.close()


def test_parallel_page_waiters_do_not_consume_view_notifications_or_leave_cancelled_readers(tmp_path):
    from app.services.terminal.session import Session

    async def exercise():
        item = Session("id", Plan("project", "file", tmp_path, ()), (90, 25), None)
        try:
            small = asyncio.create_task(item.read_page(0, 4, 5000))
            large = asyncio.create_task(item.read_page(0, 4096, 5000))
            cancelled = asyncio.create_task(item.read_page(0, 100, 5000))
            await asyncio.sleep(0)
            cancelled.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancelled
            item._output("中文".encode())
            page = await asyncio.wait_for(small, 2)
            assert page["wait_reason"] == "page_full" and page["has_more"] and page["output"] == "中"
            assert not large.done() and item.changed.is_set()
            item._transition("exited", exit_code=7)
            item._finish()
            result = await asyncio.wait_for(large, 2)
            assert result["complete"] and result["exit_code"] == 7 and result["output"] == "中文"
            assert not item._readers
        finally:
            item.output.close()

    asyncio.run(exercise())


@WINDOWS
def test_input_cursor_and_wait_for_interactive_output(client, tmp_path):
    path = tmp_path / "prompt.py"
    path.write_text("print('PREVIOUS',flush=True)\nprint('REPLY_' + input())\nraise SystemExit(9)\n")
    url = start(client, dict(launch(path), owner_session_id="chat-1"))
    read = url + "/read" + QUERY + "&owner_session_id=chat-1&limit_bytes=8192"
    assert client.get(read + "&offset=0&wait_ms=15001").status_code == 422
    deadline = time.monotonic() + 10
    while True:
        first = client.get(read + "&offset=0&wait_ms=100").json()
        if "PREVIOUS" in first["output"]:
            break
        assert time.monotonic() < deadline
    assert first["wait_reason"] == "wait_elapsed" and first["phase"] == "running" and not first["complete"]
    payload = dict(request_id=str(uuid4()), owner_session_id="chat-1", text="123\r")
    offset = client.post(url + "/input" + QUERY, json=payload).json()["output_offset"]
    assert offset >= first["next_offset"]
    response = client.get(read + f"&offset={offset}&wait_ms=5000").json()
    assert "REPLY_123" in response["output"] and "PREVIOUS" not in response["output"]
    assert response["wait_reason"] == "finished" and response["complete"] and response["exit_code"] == 9
    assert response["offset"] == offset and response["next_offset"] == response["total_bytes"]


@WINDOWS
def test_owner_isolation_and_non_replayable_input(client, tmp_path):
    path = tmp_path / "prompt.py"
    path.write_text("print('ONE_' + input())\nprint('TWO_' + input())")
    body = dict(launch(path), owner_session_id="chat-1")
    url = start(client, body)
    foreign = QUERY + "&owner_session_id=chat-2"
    assert client.get(url + "/read" + foreign + "&offset=0&limit_bytes=100").status_code == 404
    assert client.post(url + "/stop" + foreign).status_code == 404
    assert client.delete(url + foreign).status_code == 404
    assert client.get(url + "/read" + QUERY + "&offset=0&limit_bytes=100").status_code == 422
    data = dict(request_id=str(uuid4()), owner_session_id="chat-1", text="123\r")
    endpoint = url + "/input" + QUERY
    assert client.post(endpoint, json=dict(data, owner_session_id="chat-2")).status_code == 404
    assert client.post(endpoint, json=dict(data, text="x" * 65537)).status_code == 400
    deadline = time.monotonic() + 10
    while client.get(URL + QUERY).json()["sessions"][-1]["phase"] != "running":
        assert time.monotonic() < deadline
        time.sleep(.03)
    assert client.post(endpoint, json=data).status_code == 200
    assert client.post(endpoint, json=data).status_code == 409
    assert client.post(endpoint, json=dict(data, request_id=str(uuid4()), text="456\r")).status_code == 200
    assert settle(client)["exit_code"] == 0
    page = client.get(url + "/read" + QUERY + "&owner_session_id=chat-1&offset=0&limit_bytes=8192").json()
    assert page["complete"] and "ONE_123" in page["output"] and "TWO_456" in page["output"]
    assert page["output"].encode() == client.get(url + "/output" + QUERY).content


def test_desktop_gate_and_environment(client, monkeypatch):
    monkeypatch.setenv("TIANCE_SHELL_LEASE_TOKEN", "internal-only")
    assert not any(k.upper().startswith("TIANCE_") for k in child_environment())
    del client.headers["x-tiance-desktop-terminal"]
    assert client.post(URL, json=launch()).status_code == 403
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(URL + "/foo/stream" + QUERY + "&offset=0"):
            pass
    del client.headers["x-tiance-gateway-token"]
    assert client.get(URL + QUERY).status_code == 401


def test_snapshot_mismatch_and_path_outside_project(client, tmp_path):
    path = tmp_path / "changed.py"
    path.write_text("print('initial')")
    body = launch(path)
    path.write_text("print('modified')")
    assert client.post(URL, json=body).status_code == 409
    for name in ("../x.py", str(path), r"C:\outside.py", "x.py:other"):
        body["program"]["path"] = name
        assert client.post(URL, json=body).status_code == 400
    assert client.get(URL + QUERY).json()["sessions"] == []


@WINDOWS
def test_interactive_unicode_reconnect_and_duplicate_request(client, tmp_path):
    path = tmp_path / "交互 & 例子.py"
    path.write_text("import sys,os\ns=input('ENTER>')\nprint('ACK_'+s+'_'+str(os.get_terminal_size().columns))\nsys.exit(37)")
    body = launch(path)
    url = start(client, body)
    assert client.post(URL, json=body).status_code == 409
    assert client.post(url + "/stop?project_id=other").status_code == 404
    stream = url + "/stream" + QUERY + "&offset="
    data = bytearray()
    with client.websocket_connect(stream + "0") as ws:
        running = False
        while not running or b"ENTER>" not in data:
            msg = ws.receive()
            if "bytes" in msg:
                data.extend(msg["bytes"])
                ws.send_json({"type": "ack", "offset": len(data)})
            else:
                running = json.loads(msg["text"])["phase"] == "running"
    # Losing a connection must not cancel, rerun, or consume input on the user's behalf.
    with client.websocket_connect(stream + str(len(data))) as ws:
        ws.send_json(dict(type="resize", cols=110, rows=30))
        ws.send_bytes("天策\r".encode())
        while True:
            msg = ws.receive()
            if "bytes" in msg:
                data.extend(msg["bytes"])
                ws.send_json({"type": "ack", "offset": len(data)})
            elif msg["type"] == "websocket.close":
                break
            else:
                final = json.loads(msg["text"])
    assert final["exit_code"] == 37 and final["size"] == len(data)
    assert "ACK_天策_110" in data.decode()
    assert client.get(url + "/output" + QUERY).content == data
    assert client.delete(url + QUERY).status_code == 200
    assert client.post(URL, json=body).status_code == 409


@WINDOWS
def test_shell_and_stop(client):
    url = start(client, launch())
    with client.websocket_connect(url + "/stream" + QUERY + "&offset=0") as ws:
        total = 0
        sent = False
        data = bytearray()
        while b"RESULT_38" not in data:
            msg = ws.receive()
            if "bytes" in msg:
                data.extend(msg["bytes"])
                total += len(msg["bytes"])
                ws.send_json({"type": "ack", "offset": total})
            elif not sent and json.loads(msg["text"])["phase"] == "running":
                ws.send_bytes(b"Write-Output ('RESULT_' + (31+7))\r")
                sent = True
    assert client.post(url + "/stop" + QUERY).status_code == 200
    stopped = settle(client)
    assert stopped["phase"] == "stopped" and stopped["exit_code"] is None


@WINDOWS
def test_ctrl_c_reaches_python_without_terminating_the_session(client, tmp_path):
    source = tmp_path / "interrupt.py"
    source.write_text(
        "import time\ntry:\n print('READY')\n time.sleep(30)\n"
        "except KeyboardInterrupt:\n print('INTERRUPTED')\n"
    )
    url = start(client, launch(source))
    with client.websocket_connect(url + "/stream" + QUERY + "&offset=0") as ws:
        data = bytearray()
        while b"READY" not in data:
            message = ws.receive()
            if "bytes" in message:
                data.extend(message["bytes"])
                ws.send_json({"type": "ack", "offset": len(data)})
        ws.send_bytes(b"\x03")
        result = settle(client, 10)
    assert result["phase"] == "exited" and result["exit_code"] == 0
    assert b"INTERRUPTED" in client.get(url + "/output" + QUERY).content


@WINDOWS
def test_stop_releases_child_and_closed_viewer_gets_non_retryable_close(client, tmp_path):
    import ctypes
    from app.infra.terminal import win32

    source = tmp_path / "tree.py"
    source.write_text(
        "import subprocess,sys,time\n"
        "p=subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(60)'])\n"
        "with open('child.pid', 'w') as f: f.write(str(p.pid))\n"
        "p.wait()\n"
    )
    url = start(client, launch(source))
    pid = tmp_path / "child.pid"
    deadline = time.monotonic() + 10
    while not pid.exists() or not pid.read_text():
        assert time.monotonic() < deadline
        time.sleep(.02)
    open_process = ctypes.WinDLL("kernel32").OpenProcess
    open_process.restype = win32.handle
    handle = win32.check(open_process(0x100000, False, int(pid.read_text())))  # SYNCHRONIZE
    try:
        assert win32.wait(handle, 0) == 258  # WAIT_TIMEOUT
        assert client.delete(url + QUERY).status_code == 200
        assert win32.wait(handle, 3000) == 0
    finally:
        win32.close(handle)
    with client.websocket_connect(url + "/stream" + QUERY + "&offset=0") as ws:
        closed = ws.receive()
        assert closed["code"] == 1000 and "终端已关闭" in closed["reason"]


@WINDOWS
def test_c_compiler_with_spaces_and_no_stale_executable(client, tmp_path):
    compilers = tools_for(tmp_path)[".c"]
    if not compilers:
        pytest.skip("No C compiler installed")
    source = tmp_path / "空 格.C"
    source.write_text('#include <stdio.h>\nint main(int n,char** a){int class=17; puts("OK_C");'
                      ' if(n!=3 || *a[2]) return 2; puts(a[1]); return class;}')
    program = launch(source, compilers[0])
    program["program"]["args"] = ["spaced arg", ""]
    first = start(client, program)
    result = settle(client, 240)
    assert result["exit_code"] == 17 and result["step"] == 1, result
    output = client.get(first + "/output" + QUERY).content
    assert b"OK_C" in output and b"spaced arg" in output
    assert "spaced arg" not in result["commands"][0]
    assert not Path(result["commands"][1][0]).exists()
    source.write_text('#error compilation_must_fail\n')
    second = start(client, dict(launch(source, compilers[0]), owner_session_id="chat"))
    failed = settle(client, 60)
    assert failed["step"] == 0 and failed["exit_code"] != 0
    assert failed["commands"][1] != result["commands"][1]
    output = client.get(second + "/output" + QUERY).content
    assert b"compilation_must_fail" in output and b"OK_C" not in output
    detail = client.get(second + "/read" + QUERY + "&owner_session_id=chat&format=plain&offset=0&limit_bytes=8192").json()
    assert detail["step"] == 0 and detail["exit_code"] != 0
    assert "compilation_must_fail" in detail["output"] and "\x1b" not in detail["output"]


def test_drain_after_process_exit_and_shutdown(tmp_path):
    draining, release = threading.Event(), threading.Event()
    chunk = ("测试" * 10000).encode()

    class SlowTail:
        def run(self, command, cwd, env, size, write, ready, drain):
            ready(123)
            drain()
            draining.set()
            assert release.wait(5)
            for _ in range(300):
                write(chunk)
            return 19

        def stop(self):
            release.set()

    async def exercise():
        manager = TerminalManager(SlowTail)
        item = manager.create("id", Plan("a", "large", tmp_path, (Step("running", ("test",)),)), (80, 20))
        assert await asyncio.to_thread(draining.wait, 3)
        assert item.snapshot()["phase"] == "draining" and not item.done.is_set()
        release.set()
        await asyncio.wait_for(item.done.wait(), 10)
        assert item.snapshot()["exit_code"] == 19
        assert item.output.size == len(chunk) * 300
        for n in range(300):
            assert item.output.read(n * len(chunk), len(chunk)) == chunk
        await manager.close()
        assert not manager.list("a")

    asyncio.run(exercise())


def test_shutdown_during_compilation_never_advances_to_executable(tmp_path):
    started, release = threading.Event(), threading.Event()
    calls = []

    class Compiler:
        def run(self, command, cwd, env, size, write, ready, drain):
            calls.append(command)
            ready(123)
            started.set()
            assert release.wait(5)
            drain()
            return 0  # A successful exit racing with stop must still respect stop.

        def stop(self):
            release.set()

    async def exercise():
        manager = TerminalManager(Compiler)
        steps = (Step("compiling", ("cc",)), Step("running", ("exe",)))
        plan = Plan("project", "file.c", tmp_path, steps, cleanup=lambda: calls.append("cleanup"))
        item = manager.create("id", plan, (90, 25))
        assert await asyncio.to_thread(started.wait, 3)
        await asyncio.wait_for(manager.close(), 5)
        assert item.snapshot()["phase"] == "stopped"
        assert calls == [("cc",), "cleanup"] and manager.list("project") == []

    asyncio.run(exercise())


def test_failure_after_many_small_writes_preserves_output(tmp_path):
    class Fault:
        def run(self, command, cwd, env, size, write, ready, drain):
            ready(123)
            for i in range(10000):
                write(f"data-{i}\n".encode())
            raise OSError("terminal read failed")

    async def exercise():
        manager = TerminalManager(Fault)
        plan = Plan("project", "file.py", tmp_path, (Step("running", ("python",)),))
        item = manager.create("id", plan, (90, 25))
        await asyncio.wait_for(item.done.wait(), 10)
        assert item.snapshot()["phase"] == "failed"
        assert "terminal read failed" in item.snapshot()["error"]
        expected = b"".join(f"data-{i}\n".encode() for i in range(10000))
        first = item.output.read(0)
        assert first + item.output.read(len(first)) == expected
        await manager.close()

    asyncio.run(exercise())
