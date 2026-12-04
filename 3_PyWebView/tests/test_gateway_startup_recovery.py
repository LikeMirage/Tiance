import json
import time
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app import gateway_process
from app.api import ShellApi
from app.process_security import GATEWAY_TOKEN_HEADER, ProcessSecurity
from gateway.settings_file import InvalidSecuritySettings, UnsupportedSecurityVersion, read_settings, settings_path


def wait_for(manager, state):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and manager.startup_status["state"] != state:
        time.sleep(.01)
    assert manager.startup_status["state"] == state, manager.startup_status


def test_invalid_settings_require_local_recovery(tmp_path, monkeypatch):
    monkeypatch.setattr(gateway_process, "PROJECT_ROOT", tmp_path)
    path = settings_path(tmp_path / "Data")
    path.parent.mkdir(parents=True)
    original = b'{"version":2,"settings":{}}'
    path.write_bytes(original)
    manager = gateway_process.GatewayProcessManager(SimpleNamespace(backend_port=18200), ProcessSecurity())
    connection = Mock()
    monkeypatch.setattr(gateway_process, "HTTPConnection", lambda *args, **kwargs: connection)
    try:
        manager.start()
        wait_for(manager, "error")
        assert manager.startup_status["canReset"] and manager._process is None
        assert path.read_bytes() == original
        api = ShellApi(SimpleNamespace(), SimpleNamespace(), ProcessSecurity(), manager)
        api._window = SimpleNamespace(url="https://outside.invalid/")
        api._host_document_loaded()
        with pytest.raises(PermissionError):
            api.reset_invalid_gateway_settings()
        connection.request.assert_not_called()
        api._window.url = "about:blank"
        connection.getresponse.return_value.status = 503
        assert api.reset_invalid_gateway_settings()["state"] == "error"
        assert path.read_bytes() == original
        connection.getresponse.return_value.status = 200
        connection.getresponse.return_value.read.return_value = b'{"configured_enabled":false}'
        assert api.reset_invalid_gateway_settings()["state"] == "restart"
        args, kwargs = connection.request.call_args
        assert args == ("PUT", "/api/network/access")
        assert json.loads(kwargs["body"]) == {"enabled": False}
        assert kwargs["headers"][GATEWAY_TOKEN_HEADER] == manager._security.backend_token
        assert not path.exists()
        backup, = path.parent.glob("*.bad-*")
        assert backup.read_bytes() == original
        manager.retry()
        assert manager.startup_status["state"] == "restart" and manager._process is None
        api._host_document_loaded()
        with pytest.raises(PermissionError):
            api.retry_gateway_startup()
    finally:
        manager.stop()


def test_retry_after_manual_repair_and_transient_failure(tmp_path, monkeypatch):
    path = settings_path(tmp_path)
    path.parent.mkdir()
    path.write_bytes(b'{')
    manager = gateway_process.GatewayProcessManager(SimpleNamespace(), ProcessSecurity())
    attempts = []

    def maintain():
        read_settings(path)
        attempts.append(None)
        if len(attempts) == 1:
            raise OSError("temporary")

    monkeypatch.setattr(manager, "_maintain_locked", maintain)
    monkeypatch.setattr(gateway_process, "HEALTH_INTERVAL_SECONDS", .05)
    try:
        manager.start()
        wait_for(manager, "error")
        path.write_text('{"version":2,"settings":{"passwordHash":null,"passwordSalt":null}}')
        manager.retry()
        wait_for(manager, "ready")
        assert len(attempts) >= 2
    finally:
        manager.stop()


def test_security_document_distinguishes_absent_corrupt_and_newer(tmp_path):
    path = settings_path(tmp_path)
    assert read_settings(path) == {}
    path.parent.mkdir()
    for values in ({}, {"passwordHash": None}, {"passwordHash": "", "passwordSalt": ""},
                   {"passwordHash": None, "passwordSalt": None, "httpsPort": "wrong"}):
        path.write_text(json.dumps({"version": 2, "settings": values}))
        with pytest.raises(InvalidSecuritySettings):
            read_settings(path)
    path.write_text('{"version":3,"settings":{}}')
    with pytest.raises(UnsupportedSecurityVersion):
        read_settings(path)
    path.write_text('{"version":2,"settings":{"passwordHash":null,"passwordSalt":null}}', encoding="utf-8-sig")
    assert read_settings(path)["passwordHash"] is None
