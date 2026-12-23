"""Exercise the real gateway entry point with the bundled interpreter and an isolated data root."""
import concurrent.futures
from contextlib import contextmanager
from http.client import HTTPConnection, IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import hashlib
import os
from pathlib import Path
import secrets
import socket
import subprocess
import threading
import time

import pytest

ROOT = Path(__file__).resolve().parents[2]
PREFIX = "/gateway/security/"


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Echo(BaseHTTPRequestHandler):
    def do_PUT(self):
        self.do_POST()

    def do_GET(self):
        self.do_POST()

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path == "/api/upload":
            if len(data) != int(self.headers["Content-Length"]):
                return  # The client cancelled the upload.
            body = json.dumps(hashlib.sha256(data).hexdigest()).encode()
        elif self.path == "/api/interrupted-download":
            self.send_response(200)
            self.send_header("Content-Length", "32")
            self.end_headers()
            self.wfile.write(b"partial")
            return
        elif self.path in {"/api/terminals", "/api/terminal-header-check"}:
            body = json.dumps(self.headers.get_all("X-Tiance-Desktop-Terminal", [])).encode()
        elif self.path == "/api/llm/chat/completions/stream":
            body = json.dumps(self.headers.get_all("X-Tiance-Desktop-Origin", [])).encode()
        else:
            body = json.dumps([self.path, self.headers.get("X-Tiance-Gateway-Token"),
                               self.headers.get("Cookie"), data.decode()]).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@contextmanager
def gateway(root, data, backend_port, *, external=False):
    port = free_port()
    desktop, token = secrets.token_hex(32), secrets.token_hex(32)
    env = os.environ | dict(TIANCE_GATEWAY_HOST="127.0.0.1", TIANCE_GATEWAY_PORT=str(port),
                            TIANCE_BACKEND_URL=f"http://127.0.0.1:{backend_port}", TIANCE_DATA_ROOT=str(data),
                            TIANCE_EXTERNAL_ACCESS_ENABLED=str(external).lower(), TIANCE_GATEWAY_WATCH_STDIN="1")
    cmd = [str(root / "runtime/python/py313/python.exe"), "-B", "-u", str(root / "3_PyWebView/gateway/main.py")]
    child = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    child.stdin.write((json.dumps(dict(DesktopToken=desktop, BackendToken=token)) + "\n").encode())
    child.stdin.flush()

    def call(method, path, data=None, cookie=None, *, upload=None, **headers):
        conn = HTTPConnection("127.0.0.1", port, timeout=4)
        if cookie:
            headers["Cookie"] = cookie
        try:
            payload = json.dumps(data) if data is not None else upload
            conn.request(method, path, payload, headers)
            res = conn.getresponse()
            raw = res.read()
            return res.status, dict((k.lower(), v) for k, v in res.getheaders()), json.loads(raw) if raw else None
        finally:
            conn.close()
    try:
        deadline = time.monotonic() + 15
        while True:
            try:
                if call("GET", "/gateway/health")[2]["security_protocol"] == 2:
                    break
            except OSError:
                pass
            if child.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("Gateway failed startup")
            time.sleep(.05)
        yield call, "tiance_desktop_session=" + desktop, token
    finally:
        child.stdin.close()
        try:
            code = child.wait(timeout=8)
            output = child.stdout.read().decode(errors="replace")
            assert code == 0 and "Exception in ASGI application" not in output, output
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            child.stdout.close()


@pytest.fixture
def backend():
    with ThreadingHTTPServer(("127.0.0.1", 0), Echo) as srv:
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            yield srv.server_port
        finally:
            srv.shutdown()
            thread.join()


def test_terminal_requires_desktop_and_gateway_owns_trusted_header(tmp_path, backend, monkeypatch):
    monkeypatch.setenv("TIANCE_GATEWAY_ALLOWED_ORIGINS", "https://allowed.invalid")
    forged = {"X-Tiance-Desktop-Terminal": "1"}
    with gateway(ROOT, tmp_path, backend) as (call, desktop, _):
        for method, path in (("POST", "/api/terminals"), ("GET", "/api/terminals/a/output"),
                             ("DELETE", "/api/terminals/a")):
            assert call(method, path, **forged)[0] == 403
        assert call("GET", "/api/terminal-header-check", **forged)[2] == []
        assert call("GET", "/api/terminals", cookie=desktop, **forged)[2] == ["1"]
        assert call("GET", "/api/terminals", cookie=desktop, Origin="https://allowed.invalid")[0] == 403
        chat = "/api/llm/chat/completions/stream"
        spoof = {"X-Tiance-Desktop-Origin": "1"}
        assert call("POST", chat, **spoof)[2] == []
        assert call("POST", chat, cookie=desktop, **spoof)[2] == ["1"]
        assert call("POST", chat, cookie=desktop, Origin="https://allowed.invalid", **spoof)[2] == []


def test_gateway_lifecycle_and_browser_access(tmp_path, backend):
    old = tmp_path / "security/access-security.json"
    old.parent.mkdir()
    old.write_text('{"settings":{"httpsEnabled":true,"protectedWebInvite":"old"}}')
    with gateway(ROOT, tmp_path, backend) as (call, desktop, backend_key):
        assert call("GET", "/gateway/web", cookie=desktop)[2] == dict(enabled=False, registered=False,
            phase="disabled", url=None, max_browsers=1, client_name=None, list_mode="black", list_enabled=False)
        assert call("PUT", "/gateway/web/client-name", {"name":"别名"}, desktop)[0] == 409
        assert call("PUT", "/gateway/web/ip-list", {"mode":"white"})[0] == 403
        assert call("PUT", "/gateway/web/browser-limit", {"max_browsers":2})[0] == 403
        assert call("PUT", "/gateway/web/browser-limit", {"max_browsers":2}, desktop)[2]["max_browsers"] == 2
        assert call("PUT", "/gateway/web/browser-limit", {"max_browsers":True}, desktop)[0] == 400
        assert call("GET", "/gateway/web", cookie=desktop)[2]["max_browsers"] == 2
        assert call("GET", "/gateway/web")[0] == 403
        assert call("GET", "/api/llm/client-tools/desktop-events")[0] == 403
        assert call("GET", "/api/llm/client-tools/desktop-events", cookie=desktop)[0] == 200
        assert call("GET", "/gateway/web/visitors/groups", cookie=desktop)[2]["items"] == []
        url = "/gateway/web/visitors/"
        ip = "192.0.2.7"
        assert call("POST", url+"ban?ip="+ip)[0] == 403
        assert call("POST", url+"ban?ip="+ip, cookie=desktop)[0] == 204
        assert [r["ip"] for r in call("GET", url+"blocked",cookie=desktop)[2]["items"]] == [ip]
        assert call("GET", "/gateway/web", cookie=desktop)[2]["list_enabled"] is False
        assert call("POST", url+"allow?ip=::ffff:"+ip,cookie=desktop)[0] == 204
        assert [r["ip"] for r in call("GET", url+"allowed",cookie=desktop)[2]["items"]] == [ip]
        assert call("PUT", "/gateway/web/ip-list", {"mode":"white"}, desktop)[2]["list_mode"] == "white"
        assert call("PUT", "/gateway/web/ip-list", {"enabled":True}, desktop)[2]["list_enabled"] is True
        assert call("POST", url+"unban?ip="+ip,cookie=desktop)[0] == 204
        assert call("GET", url+"blocked",cookie=desktop)[2]["items"] == []
        assert call("PUT", PREFIX+"password", {"newPassword":"test-password"})[0] == 403
        assert call("PUT", PREFIX+"password", {"newPassword":"test-password"}, desktop)[0] == 200
        assert call("GET", "/api/example")[0] == 401
        assert call("GET", "/app/")[0] == 200
        assert call("GET", "/api/example", Origin="https://unrelated.invalid")[0] == 403
        status, hdr, _ = call("POST", PREFIX+"login", {"password":"test-password"})
        assert status == 200 and "HttpOnly" in hdr["set-cookie"]
        browser = hdr["set-cookie"].split(";")[0]
        raw = call("POST", "/api/files?q=a%2Fb", {"value":1}, browser, **{"X-Tiance-Gateway-Token":"untrusted"})[2]
        assert raw[:3] == ["/api/files?q=a%2Fb", backend_key, None]
        assert json.loads(raw[3]) == {"value":1}
        assert call("GET", "/gateway/web", cookie=browser)[0] == 403
        settings = {"localBypassEnabled":True, "httpsEnabled":False, "httpsPort":18443, "certificatePath":""}
        assert not call("GET", PREFIX+"status", cookie=browser)[2]["can_manage_security"]
        native = desktop + "; " + browser
        assert call("GET", PREFIX+"status", cookie=native)[2]["can_manage_security"]
        assert call("PUT", PREFIX+"settings", settings, browser)[0] == 403
        assert call("DELETE", PREFIX+"password", {"currentPassword":"test-password"}, browser)[0] == 403
        assert call("POST", PREFIX+"sessions/revoke", cookie=browser)[0] == 403
        assert call("PUT", "/api/network/access", {"enabled": True}, browser)[0] == 403
        assert call("PUT", "/api/network/settings", {}, browser)[0] == 403
        assert call("GET", "/api/network/settings", cookie=browser)[0] == 200
        assert call("POST", "/api/network/diagnostics/github", {}, browser)[0] == 200
        assert call("PUT", "/api/network/settings", {}, native)[0] == 200
        assert call("PUT", PREFIX+"settings", {"httpsPort":19443}, native)[0] == 200
        assert call("PUT", PREFIX+"settings", {"localBypassEnabled":True}, native)[0] == 200
        assert call("GET", PREFIX+"status", cookie=native)[2]["https_port"] == 19443
        assert call("GET", PREFIX+"status", cookie=desktop)[2]["local_bypass_active"]
        assert call("GET", PREFIX+"status", cookie=desktop, Host="192.0.2.1")[2]["authenticated"] is False
        assert call("POST", PREFIX+"session", {"pageId":"one","activity":True}, browser)[0] == 200
        assert call("POST", PREFIX+"session/leave", {"pageId":"one"}, browser)[0] == 204
        assert call("POST", PREFIX+"session", {"pageId":"one"}, browser)[0] == 401
        assert call("POST", PREFIX+"sessions/revoke", cookie=desktop)[0] == 200
        assert call("GET", "/api/example", cookie=browser)[0] == 401
        attempts = [call("POST", PREFIX+"login", {"password":"wrong"}) for _ in range(5)]
        assert attempts[-1][0] == 429 and "retry-after" in attempts[-1][1]
    with gateway(ROOT, tmp_path, backend) as (call, desktop, _):
        assert call("GET", PREFIX+"status", cookie=desktop)[2]["local_bypass_active"]
        assert call("DELETE", PREFIX+"password", {"currentPassword":"test-password"}, desktop)[0] == 200
        assert call("GET", "/api/example")[0] == 200
        with concurrent.futures.ThreadPoolExecutor(8) as ex:
            assert all(x == 200 for x in ex.map(lambda i: call("GET", f"/api/{i}")[0], range(24)))


def test_password_lengths_and_desktop_default(tmp_path, backend):
    with gateway(ROOT, tmp_path, backend) as (call, desktop, _):
        assert call("GET", PREFIX+"status", cookie=desktop)[2]["local_bypass_enabled"]
        assert call("PUT", PREFIX+"password", {"newPassword":""}, desktop)[0] == 400
        assert call("PUT", PREFIX+"password", {"newPassword":"短"}, desktop)[0] == 200
        assert call("POST", PREFIX+"login", {"password":"短"})[0] == 200
        long_password = "密" * 300
        assert call("PUT", PREFIX+"password", {"newPassword":long_password,"currentPassword":"短"}, desktop)[0] == 200
        assert call("POST", PREFIX+"login", {"password":long_password})[0] == 200
        assert call("PUT", PREFIX+"settings", {"localBypassEnabled":False}, desktop)[0] == 200
    with gateway(ROOT, tmp_path, backend) as (call, desktop, _):
        assert not call("GET", PREFIX+"status", cookie=desktop)[2]["local_bypass_enabled"]
        assert not call("GET", PREFIX+"status", cookie=desktop)[2]["authenticated"]


def test_desktop_can_repair_unavailable_lan_certificate(tmp_path, backend):
    config = tmp_path / "security/access-security-v2.json"
    config.parent.mkdir()
    config.write_text(json.dumps({"version": 2, "settings": {
        "passwordHash": None, "passwordSalt": None,
        "httpsEnabled": True, "certificatePath": str(tmp_path / "missing.pfx")
    }}))
    with gateway(ROOT, tmp_path, backend, external=True) as (call, desktop, _):
        assert call("GET", PREFIX+"status", cookie=desktop)[2]["lan_tls_unavailable"]
        assert call("PUT", PREFIX+"settings", {"httpsEnabled": False}, desktop)[0] == 200
    with gateway(ROOT, tmp_path, backend, external=True) as (call, desktop, _):
        assert not call("GET", PREFIX+"status", cookie=desktop)[2]["lan_tls_unavailable"]


def test_slow_upload_cancellation_and_truncated_download(tmp_path, backend):
    content = secrets.token_bytes(10 * 1024 * 1024)
    headers = {"Content-Length": str(len(content))}

    def chunks(cancel=False):
        for offset in range(0, len(content), 65536):
            if cancel and offset >= len(content) // 2:
                raise InterruptedError("Cancelled by test client")
            yield content[offset:offset+65536]
            time.sleep(.002)

    with gateway(ROOT, tmp_path, backend) as (call, _, _):
        assert call("POST", "/api/upload", upload=chunks(), **headers)[2] == hashlib.sha256(content).hexdigest()
        with pytest.raises(InterruptedError, match="Cancelled by test client"):
            call("POST", "/api/upload", upload=chunks(cancel=True), **headers)
        with pytest.raises(IncompleteRead):
            call("GET", "/api/interrupted-download")
        assert call("GET", "/api/example")[0] == 200
