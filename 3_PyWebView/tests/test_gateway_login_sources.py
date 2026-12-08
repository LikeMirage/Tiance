"""Verify quota isolation on the private ingress and direct listeners using synthetic clients."""
import asyncio
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]


async def check():
    sys.path.insert(0, str(ROOT / "3_PyWebView/gateway"))
    import main
    import httpx
    from state import hash_password

    with tempfile.TemporaryDirectory() as folder:
        settings = main.Settings(folder)
        password = "gateway-fixture-password"
        settings.update(maxWebBrowsers=3, webClientName="工作电脑", **hash_password(password))
        settings = main.Settings(folder)  # next startup, including edits while the relay was offline
        trusted_peer = ("127.0.0.1", 24001)
        link = main.Relay(settings, 0)
        link.host = "test.invalid"
        link.ingress_clients.add(trusted_peer)
        gateway = main.Gateway(settings, link, SimpleNamespace(lan_tls_unavailable=False), "a" * 64)
        url = "/gateway/security/login"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway.application(ingress=True), client=trusted_peer),
                                     base_url="https://test.invalid") as relay:
            first = {"X-Tiance-Client-IP": "192.0.2.1"}
            pending = (await relay.get("/gateway/security/status")).json()
            assert not pending["authenticated"] and "max_browsers" not in pending and "client_name" not in pending
            for _ in range(5):
                result = await relay.post(url, headers=first, json={"password":password})
                assert result.is_success and result.headers["X-Tiance-Browser-Limit"] == "3"
            status = (await relay.get("/gateway/security/status")).json()
            assert status["max_browsers"] == 3 and status["client_name"] == "工作电脑"
            settings.update(webClientName="WW")
            assert (await relay.get("/gateway/security/status")).json()["client_name"] == "WW"
            assert (await relay.post(url, headers=first, json={"password":password})).status_code == 429
            assert (await relay.post(url, headers={"X-Tiance-Client-IP":"192.0.2.2"}, json={"password":password})).is_success
            settings.update(webIpBans={"192.0.2.7":{"added":123}})
            denied = {"X-Tiance-Client-IP":"::ffff:192.0.2.7"}
            for path in ("/gateway/security/status","/app/","/api/projects"):
                assert (await relay.get(path, headers=denied)).status_code == 403
            assert (await relay.post(url, headers=denied,json={"password":password})).status_code == 403
            assert (await relay.get("/gateway/security/status",headers=first)).status_code == 200
            assert (await relay.get("/api/llm/client-tools/desktop-events", headers=first)).status_code == 403
            settings.update(webListMode="white", webListEnabled=True)
            assert (await relay.get("/gateway/security/status", headers=first)).status_code == 403
            settings.update(webIpAllows={"192.0.2.7":{"added":123}})
            assert (await relay.get("/gateway/security/status", headers=denied)).status_code == 200
            assert (await relay.get("/gateway/security/status")).status_code == 403
            settings.update(webListEnabled=False)
            assert (await relay.get("/gateway/security/status", headers=first)).status_code == 200
            gateway.relay.sends_browser_rank = True
            settings.update(maxWebBrowsers=1)
            assert (await relay.get("/gateway/security/status",headers={"X-Tiance-Browser-Rank":"2"})).status_code == 403
            assert (await relay.get("/gateway/security/status",headers={"X-Tiance-Browser-Rank":"1"})).status_code == 200
            assert (await relay.get("/api/projects")).status_code == 403
            settings.update(maxWebBrowsers=0)
            for path in ("/gateway/security/status", "/app/", "/api/projects"):
                assert (await relay.get(path,headers=first)).status_code == 403
            assert (await relay.post(url,headers=first,json={"password":password})).status_code == 403
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway.application(ingress=True)),
                                     base_url="https://test.invalid") as unregistered:
            assert (await unregistered.post(url, headers=first, json={"password":password})).status_code == 403
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway.application()),
                                     base_url="http://127.0.0.1") as direct:
            assert (await direct.post(url, headers=first, json={"password":password})).is_success
            assert (await direct.get("/gateway/security/status",headers=denied)).is_success
        assert set(gateway.login_windows) == {("direct", "127.0.0.1"), ("relay", "192.0.2.1"), ("relay", "192.0.2.2")}


def test_login_quota_by_connection_source():
    subprocess.run([str(ROOT / "runtime/python/py313/python.exe"), "-B", __file__], check=True, timeout=25)


if __name__ == "__main__":
    asyncio.run(check())
