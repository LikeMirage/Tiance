import os
import json
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import BinaryIO
from urllib.parse import urlparse
from urllib.request import ProxyHandler, Request, build_opener

from app.backend_watchdog import (
    BackendHealthMonitor,
    ShellLease,
    ShellLeaseServer,
    LEASE_INSTANCE_HEADER,
    LEASE_TOKEN_HEADER,
    build_managed_backend_environment,
)
from app.backend_process_log import backend_log_path, open_backend_process_log
from app.backend_runtime_record import (
    clear_managed_backend_record,
    record_managed_backend,
)
from app.config import PROJECT_ROOT, ShellSettings
from app.port_probe import is_port_open
from app.process_security import GATEWAY_TOKEN_ENV, GATEWAY_TOKEN_HEADER, ProcessSecurity
from app.startup_timing import mark, timed_stage


PYTHON_ENVIRONMENT_KEYS_TO_CLEAR = (
    "PYTHONHOME",
    "PYTHONPATH",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "CONDA_DEFAULT_ENV",
)
SHELL_DEFAULT_ALLOWED_ORIGINS = ("https://pywebview.flowrl.com",)
BACKEND_GRACEFUL_SHUTDOWN_TIMEOUT_SECONDS = 8.0
# Each local status request is bounded; disk commits have no forced deadline.
# The window stays visible until completion/rollback, or an explicit error.
EXIT_PREPARATION_REQUEST_TIMEOUT_SECONDS = 8.0
EXIT_PREPARATION_POLL_SECONDS = 0.1


class BackendProcessManager:
    def __init__(self, settings: ShellSettings, security: ProcessSecurity | None = None) -> None:
        self._settings = settings
        self._security = security or ProcessSecurity()
        self._process: subprocess.Popen[bytes] | None = None
        self._started_by_shell = False
        self._lease_server = ShellLeaseServer()
        self._lease: ShellLease | None = None
        self._health_monitor: BackendHealthMonitor | None = None
        self._backend_log: BinaryIO | None = None
        self._on_backend_unavailable: Callable[[str], None] | None = None
        self._on_backend_health_changed: Callable[[bool], None] | None = None
        self._stopping = False
        self.exit_stage = "tasks"
        self._lock = threading.Lock()

    @property
    def started_by_shell(self) -> bool:
        return self._started_by_shell

    @property
    def process_id(self) -> int | None:
        with self._lock:
            process = self._process
            return process.pid if process is not None and process.poll() is None else None

    def set_backend_unavailable_callback(self, callback: Callable[[str], None]) -> None:
        self._on_backend_unavailable = callback

    def set_backend_health_callback(self, callback: Callable[[bool], None]) -> None:
        self._on_backend_health_changed = callback

    def ensure_running(self) -> None:
        with self._lock:
            process = self._process
            if process is not None:
                returncode = process.poll()
                if returncode is None:
                    mark("backend process: already managed", pid=process.pid)
                    return
                self._process = None
                self._stop_health_monitor()
                self._close_backend_log()
                clear_managed_backend_record(PROJECT_ROOT, pid=process.pid)
                mark(
                    "backend process: previous attempt exited",
                    pid=process.pid,
                    returncode=returncode,
                    log=backend_log_path(PROJECT_ROOT),
                )
                raise RuntimeError(
                    "Backend process exited during startup "
                    f"(code {returncode}). See {backend_log_path(PROJECT_ROOT)}."
                )

            if not self._settings.manage_backend:
                mark("backend process: management disabled")
                if is_port_open(self._settings.backend_host, self._settings.backend_port):
                    return
                raise RuntimeError(
                    "Backend management is disabled and no backend is listening at "
                    f"{self._settings.backend_url}."
                )

            if is_port_open(self._settings.backend_host, self._settings.backend_port):
                raise RuntimeError(
                    "Selected internal backend port became occupied before startup: "
                    f"{self._settings.backend_host}:{self._settings.backend_port}"
                )

            backend_run_file = PROJECT_ROOT / "1_PythonServer" / "run.py"
            if not backend_run_file.is_file():
                mark("backend process: run.py missing", path=backend_run_file)
                raise FileNotFoundError(f"Backend entry is missing: {backend_run_file}")

            lease = self._lease_server.start()
            self._lease = lease
            env = _build_backend_environment(self._settings, lease)
            env[GATEWAY_TOKEN_ENV] = self._security.backend_token

            creationflags = 0
            if os.name == "nt":
                creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

            with timed_stage("backend process: start"):
                backend_log: BinaryIO | None = None
                try:
                    backend_log = open_backend_process_log(PROJECT_ROOT)
                    process = subprocess.Popen(
                        [_resolve_backend_python_executable(), str(backend_run_file)],
                        cwd=str(backend_run_file.parent),
                        env=env,
                        creationflags=creationflags,
                        stdout=backend_log,
                        stderr=subprocess.STDOUT,
                    )
                except Exception:
                    if backend_log is not None:
                        backend_log.close()
                    self._lease_server.stop()
                    raise
                self._process = process
                self._backend_log = backend_log
                self._stopping = False
                self._started_by_shell = True
            record_managed_backend(
                PROJECT_ROOT,
                pid=process.pid,
                instance_id=lease.instance_id,
                api_url=self._settings.backend_url,
            )
            mark("backend process: started", pid=process.pid)

            process = self._process
            if process is None:  # pragma: no cover - assigned by Popen above
                raise RuntimeError("Managed backend process was not created")
            monitor = BackendHealthMonitor(
                process=process,
                api_url=self._settings.backend_url,
                instance_id=lease.instance_id,
                on_unavailable=lambda reason: self._handle_backend_unavailable(
                    process,
                    reason,
                ),
                on_health_changed=self._on_backend_health_changed,
            )
            self._health_monitor = monitor
            monitor.start()

    def prepare_exit(self) -> None:
        self.exit_stage = "tasks"
        with self._lock:
            process, lease = self._process, self._lease
        if process is None or process.poll() is not None:
            return
        if lease is None:
            raise RuntimeError("无法确认后端身份，未关闭窗口。")
        try:
            while process.poll() is None:
                state = self._request_exit_preparation(lease, method="POST")
                self.exit_stage = state.get("stage", "tasks")
                if state.get("ready") is True and state.get("pending_tasks") == 0:
                    return
                if not isinstance(state.get("pending_tasks"), int) or state["pending_tasks"] <= 0:
                    raise ValueError("Invalid exit preparation response")
                time.sleep(EXIT_PREPARATION_POLL_SECONDS)
        except Exception as exc:
            self.cancel_exit_preparation()
            raise RuntimeError("退出准备失败，窗口已保留，请重试退出。") from exc

    def cancel_exit_preparation(self) -> None:
        with self._lock:
            process, lease = self._process, self._lease
        if process is None or process.poll() is not None or lease is None:
            return
        try:
            self._request_exit_preparation(lease, method="DELETE")
        except Exception:
            mark("backend exit preparation: could not resume; retry exit required")

    def _request_exit_preparation(self, lease: ShellLease, *, method: str) -> dict:
        request = Request(
            f"{self._settings.backend_url.rstrip('/')}/api/desktop/exit-preparation",
            data=b"", method=method,
            headers={LEASE_INSTANCE_HEADER: lease.instance_id, LEASE_TOKEN_HEADER: lease.token,
                     GATEWAY_TOKEN_HEADER: self._security.backend_token},
        )
        with build_opener(ProxyHandler({})).open(
            request, timeout=EXIT_PREPARATION_REQUEST_TIMEOUT_SECONDS,
        ) as response:
            return json.load(response) if method == "POST" else {}

    def stop(self) -> None:
        with self._lock:
            self._stopping = True
            process = self._process
            self._process = None
            monitor = self._health_monitor
            self._health_monitor = None

        if monitor is not None:
            monitor.stop()

        if process is not None:
            if process.poll() is None:
                with timed_stage("backend process: stop", pid=process.pid):
                    self._lease_server.revoke()
                    stopped_gracefully = _wait_for_process_exit(
                        process,
                        timeout_seconds=BACKEND_GRACEFUL_SHUTDOWN_TIMEOUT_SECONDS,
                    )
                    if not stopped_gracefully:
                        _kill_process_tree(process)
                    mark("backend process: stopped", returncode=process.poll())
            if process.poll() is not None:
                clear_managed_backend_record(PROJECT_ROOT, pid=process.pid)

        self._lease_server.stop()
        self._close_backend_log()

    def _stop_health_monitor(self) -> None:
        monitor = self._health_monitor
        self._health_monitor = None
        if monitor is not None:
            monitor.stop()

    def _close_backend_log(self) -> None:
        backend_log = self._backend_log
        self._backend_log = None
        if backend_log is not None:
            backend_log.close()

    def _handle_backend_unavailable(
        self,
        process: subprocess.Popen[bytes],
        reason: str,
    ) -> None:
        if self._stopping or self._process is not process:
            return
        mark("backend process: unavailable", pid=process.pid, reason=reason)
        callback = self._on_backend_unavailable
        if callback is not None:
            callback(reason)


def _build_backend_environment(settings: ShellSettings, lease: ShellLease) -> dict[str, str]:
    env = os.environ.copy()
    for key in PYTHON_ENVIRONMENT_KEYS_TO_CLEAR:
        env.pop(key, None)

    env["PYTHONNOUSERSITE"] = "1"
    env["TIANCE_API_HOST"] = settings.backend_host
    env["TIANCE_API_PORT"] = str(settings.backend_port)
    env["TIANCE_GATEWAY_HOST"] = settings.gateway_listen_host
    env["TIANCE_GATEWAY_PORT"] = str(settings.api_port)
    env["TIANCE_GATEWAY_EXTERNAL_ACCESS_ENABLED"] = (
        "true" if settings.external_access_enabled else "false"
    )
    env["TIANCE_GATEWAY_HTTPS_ENABLED"] = (
        "true" if settings.gateway_https_enabled else "false"
    )
    env["TIANCE_GATEWAY_HTTPS_PORT"] = str(settings.gateway_https_port)
    env["TIANCE_API_RELOAD"] = "false"
    env["TIANCE_API_USE_EMBEDDED_PYTHON"] = "true"
    env["TIANCE_SHELL_PARENT_PID"] = str(os.getpid())
    env["ALLOWED_ORIGINS"] = _merge_allowed_origins(
        env.get("ALLOWED_ORIGINS"),
        _frontend_dev_origins(settings.dev_url),
    )
    return build_managed_backend_environment(env, lease)


def _frontend_dev_origins(dev_url: str) -> tuple[str, ...]:
    try:
        parsed = urlparse(dev_url)
        port = parsed.port
    except ValueError:
        return ()
    if parsed.scheme not in {"http", "https"} or port is None:
        return ()
    if parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        return ()

    origins = [f"{parsed.scheme}://{parsed.hostname}:{port}"]
    if parsed.hostname in {"127.0.0.1", "localhost"}:
        origins.extend(
            [
                f"{parsed.scheme}://127.0.0.1:{port}",
                f"{parsed.scheme}://localhost:{port}",
            ]
        )
    return tuple(dict.fromkeys(origins))


def _merge_allowed_origins(
    configured_origins: str | None,
    frontend_origins: tuple[str, ...],
) -> str:
    configured = [
        origin.strip()
        for origin in (configured_origins or "").split(",")
        if origin.strip()
    ]
    return ",".join(
        dict.fromkeys([*configured, *frontend_origins, *SHELL_DEFAULT_ALLOWED_ORIGINS])
    )


def _resolve_backend_python_executable() -> str:
    current_python = Path(sys.executable)
    if os.name == "nt" and current_python.name.lower() == "pythonw.exe":
        console_python = current_python.with_name("python.exe")
        if console_python.is_file():
            return str(console_python)

    return str(current_python)


def _wait_for_process_exit(
    process: subprocess.Popen[bytes],
    *,
    timeout_seconds: float,
) -> bool:
    deadline = time.monotonic() + max(float(timeout_seconds), 0.0)
    while process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.1)
    return process.poll() is not None


def _kill_process_tree(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return

    if os.name == "nt":
        try:
            completed = subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=5,
            )
            if completed.returncode == 0:
                return
        except Exception:
            pass

    try:
        process.kill()
    except Exception:
        pass
