import json
import logging
import os
import subprocess
import sys
import threading
import time
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

from app.config import PROJECT_ROOT, ShellSettings
from app.gateway_process_log import GatewayProcessLog, configure_gateway_logging
from app.port_probe import is_port_open
from app.process_security import GATEWAY_TOKEN_HEADER, ProcessSecurity
from app.startup_timing import mark, timed_stage
from gateway.settings_file import InvalidSecuritySettings, UnsupportedSecurityVersion, parse_settings, read_settings, settings_path


GATEWAY_STARTUP_TIMEOUT_SECONDS = 20.0
GATEWAY_STOP_TIMEOUT_SECONDS = 8.0
HEALTH_INTERVAL_SECONDS = 15.0
HEALTH_RECHECK_SECONDS = 2.0
HEALTH_FAILURE_THRESHOLD = 3
logger = logging.getLogger(__name__)


class GatewayProcessManager:
    def __init__(self, settings: ShellSettings, security: ProcessSecurity) -> None:
        self._settings = settings
        self._security = security
        self._process: subprocess.Popen[bytes] | None = None
        self._log: GatewayProcessLog | None = None
        self._lock = threading.Lock()
        self._monitor: threading.Thread | None = None
        self._monitor_stop = threading.Event()
        self._wake = threading.Event()
        self.startup_status = {"state": "starting"}
        self._http = build_opener(ProxyHandler({}))

    def start(self) -> None:
        with self._lock:
            if self._monitor is None:
                self._monitor = threading.Thread(
                    target=self._watch, args=(self._monitor_stop,), name="tiance-gateway-health", daemon=True,
                )
                self._monitor.start()

    def retry(self):
        with self._lock:
            if self.startup_status["state"] == "error" and not self._monitor_stop.is_set():
                self.startup_status = {"state": "starting"}
                self._wake.set()

    def _watch(self, stop: threading.Event) -> None:
        delay = 0
        previously_ready = False
        while not stop.is_set():
            self._wake.wait(delay)
            self._wake.clear()
            with self._lock:
                if stop.is_set():
                    return
                try:
                    self._maintain_locked()
                    previously_ready = True
                    self.startup_status = {"state": "ready"}
                    delay = HEALTH_INTERVAL_SECONDS
                except (InvalidSecuritySettings, UnsupportedSecurityVersion) as exc:
                    if self.startup_status.get("message") != str(exc):
                        logger.warning("Gateway startup: %s", exc)
                    self.startup_status = {"state": "error", "message": str(exc),
                                           "canReset": isinstance(exc, InvalidSecuritySettings)}
                    # After entering the app there is no startup panel to request a retry.
                    delay = HEALTH_INTERVAL_SECONDS if previously_ready else None
                except Exception as exc:
                    self.startup_status = {"state": "error", "message": str(exc), "retrying": True}
                    delay = min(max(HEALTH_INTERVAL_SECONDS, (delay or 0) * 2), 300.0)
                    logger.warning("Gateway startup: %s; retrying in %.0fs.", exc, delay)

    def reset_invalid_settings(self):
        with self._lock:
            if not self.startup_status.get("canReset") or self._monitor_stop.is_set():
                raise ValueError("当前访问配置不需要重置。")
            path = settings_path(PROJECT_ROOT / "Data")
            original = path.read_bytes()
            try:
                parse_settings(original)
            except InvalidSecuritySettings:
                pass
            else:
                raise ValueError("配置已更改，请先重试。")
            # Persist the LAN preference before removing credentials. A crash between
            # these operations must leave either the old file or a local-only next launch.
            conn = HTTPConnection("127.0.0.1", self._settings.backend_port, timeout=5)
            try:
                conn.request("PUT", "/api/network/access", body=b'{"enabled":false}', headers={
                    "Content-Type": "application/json", GATEWAY_TOKEN_HEADER: self._security.backend_token,
                })
                response = conn.getresponse()
                status = json.loads(response.read(65536)) if response.status == 200 else None
                if not isinstance(status, dict) or status.get("configured_enabled") is not False:
                    raise RuntimeError("未能关闭局域网访问，已保留原配置。")
            finally:
                conn.close()
            if path.read_bytes() != original:
                raise ValueError("配置已更改，请先重试。")
            backup = path.with_name(f"{path.name}.bad-{time.time_ns()}")
            path.rename(backup)
            # Both the backend and shell took their network snapshots at launch.
            self.startup_status = {"state": "restart", "message": f"原配置已备份到 Data/security/{backup.name}。请重新启动天策。"}
            self._monitor_stop.set()
            self._wake.set()
            return self.startup_status

    def _maintain_locked(self) -> None:
        process = self._process
        if process is not None and process.poll() is None:
            for attempt in range(HEALTH_FAILURE_THRESHOLD):
                if attempt and self._monitor_stop.wait(HEALTH_RECHECK_SECONDS):
                    return
                if self._health_protocol() == 2:
                    return
            if self._monitor_stop.is_set():
                return
            logger.warning("Gateway PID %s is unresponsive; restarting it.", process.pid)
            _stop_gateway_process(process)
        self._start_locked()

    def _start_locked(self) -> None:
        read_settings(settings_path(PROJECT_ROOT / "Data"))
        if self._process is not None and self._process.stdin is not None:
            self._process.stdin.close()
        if self._log is not None:
            if not self._log.finish():
                raise RuntimeError("Previous gateway diagnostic output has not closed.")
            self._log = None
        if is_port_open(self._settings.api_host, self._settings.api_port):
            raise RuntimeError(
                f"本机端口 {self._settings.api_port} 已被占用，释放端口后可重试。"
            )
        entrypoint = Path(self._settings.gateway_entrypoint)
        interpreter = PROJECT_ROOT / "runtime/python/py313/python.exe" if os.name == "nt" else Path(sys.executable)
        if not entrypoint.is_file():
            raise FileNotFoundError(f"找不到访问网关程序：{entrypoint}")
        env = os.environ.copy()
        env.update(
            {
                "TIANCE_GATEWAY_HOST": self._settings.gateway_listen_host,
                "TIANCE_GATEWAY_PORT": str(self._settings.api_port),
                "TIANCE_GATEWAY_WATCH_STDIN": "1",
                "TIANCE_BACKEND_URL": self._settings.backend_url,
                "TIANCE_DATA_ROOT": str(PROJECT_ROOT / "Data"),
                "TIANCE_EXTERNAL_ACCESS_ENABLED": (
                    "true" if self._settings.external_access_enabled else "false"
                ),
                "TIANCE_FRONTEND_DEV_URL": self._settings.dev_url,
            }
        )
        configure_gateway_logging(env)
        self._log = GatewayProcessLog(PROJECT_ROOT / "Data" / "logs" / "gateway.log")
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        try:
            with timed_stage("gateway process: start"):
                self._process = subprocess.Popen(
                    [str(interpreter), "-B", "-u", str(entrypoint)],
                    cwd=str(entrypoint.parent),
                    env=env,
                    creationflags=creationflags,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    bufsize=0,
                )
                assert self._process.stdout is not None
                self._log.start(self._process.stdout)
                assert self._process.stdin is not None
                self._process.stdin.write(self._security.gateway_bootstrap())
                # The gateway watches this pipe for EOF if the shell dies.
                self._process.stdin.flush()
            self._wait_until_ready()
        except BaseException:
            try:
                _stop_gateway_process(self._process)
            finally:
                self._log.finish()
                self._process = None
            raise
        mark("gateway process: started", pid=self._process.pid)

    def stop(self) -> None:
        # Interrupt a pending confirmation probe before waiting for the monitor's lock.
        self._monitor_stop.set()
        self._wake.set()
        with self._lock:
            monitor, self._monitor = self._monitor, None
            process = self._process
            log = self._log
            try:
                _stop_gateway_process(process)
            finally:
                if process is None or process.poll() is not None:
                    self._process = None
                if log is not None and not log.finish():
                    # Keep the collector reference so a new start cannot race it.
                    logger.warning("Gateway exited but diagnostic output has not closed.")
                else:
                    self._log = None

        if monitor is not None:
            monitor.join()

    def _health_protocol(self) -> int | None:
        try:
            url = f"{self._settings.api_url}/gateway/health"
            with self._http.open(url, timeout=1) as response:
                if response.status != 200:
                    return None
                payload = json.loads(response.read(4096))
                return payload.get("security_protocol", 0) if isinstance(payload, dict) else 0
        except (OSError, HTTPException, ValueError):
            return None

    def _wait_until_ready(self) -> None:
        deadline = time.monotonic() + GATEWAY_STARTUP_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            if self._monitor_stop.is_set():
                raise RuntimeError("天策正在关闭。")
            process = self._process
            if process is None or process.poll() is not None:
                raise RuntimeError("访问网关启动时退出，详情见 Data/logs/gateway.log。")
            protocol = self._health_protocol()
            if protocol == 2:
                return
            if protocol is not None:
                raise RuntimeError("访问网关程序与桌面壳版本不一致，请重新构建访问网关。")
            time.sleep(0.1)
        raise RuntimeError(f"访问网关在 {GATEWAY_STARTUP_TIMEOUT_SECONDS:g} 秒内未就绪，详情见 Data/logs/gateway.log。")


def _stop_gateway_process(process: subprocess.Popen[bytes] | None) -> None:
    if process is not None and process.stdin is not None:
        process.stdin.close()
    if process is not None and process.poll() is None:
        try:
            process.wait(timeout=GATEWAY_STOP_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)
