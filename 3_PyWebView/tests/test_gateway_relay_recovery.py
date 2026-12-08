"""Exercise the connector with temporary credentials and simulated cloud responses."""
import asyncio
import hashlib
import json
from contextlib import asynccontextmanager
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[2]


async def verify():
    sys.path.insert(0, str(ROOT / "3_PyWebView/gateway"))
    import main
    import httpx
    from state import protect
    from websockets.datastructures import Headers
    from websockets.exceptions import InvalidStatus
    from websockets.http11 import Response

    async def terminal(relay, expected):
        relay.start()
        await asyncio.wait_for(relay.task, 8)
        await asyncio.sleep(0)
        assert relay.phase == expected
        assert relay.task is relay.host is relay.url is None

    with tempfile.TemporaryDirectory() as folder:
        settings = main.Settings(folder)
        with patch("relay.socket.gethostname", side_effect=AssertionError("queried while disabled")):
            assert main.Relay(settings, 0).status()["client_name"] is None
        settings.update(invite=protect("a" * 64), revision=1)
        relay = main.Relay(settings, 0)
        registrations = []
        good_reply = False

        def register(request):
            registrations.append(request.url.path)
            assert json.loads(request.content)["name"] == relay.client_name()
            if good_reply:
                return httpx.Response(201, json={"device_id": "d" * 32, "device_key": "e" * 64})
            return httpx.Response(200, text="<html>Maintenance</html>")

        async with httpx.AsyncClient(transport=httpx.MockTransport(register)) as client:
            relay.http_client = AsyncMock(return_value=client)
            await terminal(relay, "connection_failed")
            assert len(registrations) == 2 and not settings.values["deviceId"]
            good_reply = True
            settings.update(deviceId="b" * 32, deviceKey=protect("c" * 64))

            @asynccontextmanager
            async def refused(path, headers):
                assert path == "connect"
                raise InvalidStatus(Response(status, "", Headers(response_headers)))
                yield

            relay.socket = refused
            for status in (401, 403, 404, 410):
                response_headers = {}
                await terminal(relay, "access_denied")
                assert len(registrations) == 2 and settings.values["deviceId"] == "b" * 32

            response_headers = {"X-Tiance-Registration": "missing"}
            await terminal(relay, "access_denied")
            assert len(registrations) == 3 and settings.values["deviceId"] == "d" * 32

            # Keep the first channels open while later tickets arrive.
            started = asyncio.Event()
            live_tickets = set()
            html = b'<head><meta name="tiance-assets" content="fixture"></head>'
            def frontend(request):
                assert request.url.path == "/app/index.html"
                assert request.headers["X-Tiance-Gateway-Token"] == "local-test"
                return httpx.Response(200, content=html)
            async with httpx.AsyncClient(transport=httpx.MockTransport(frontend)) as local:
                proxy = main.BackendProxy(local, "http://127.0.0.1:18200", "local-test")
                build = await proxy.frontend_build()
            assert build == hashlib.sha256(html).hexdigest()
            relay.frontend_build = AsyncMock(return_value=build)
            announced = []

            async def hold(ticket, _identity):
                live_tickets.add(ticket)
                try:
                    if len(live_tickets) == 24:
                        started.set()
                    await asyncio.Future()
                finally:
                    live_tickets.discard(ticket)

            @asynccontextmanager
            async def accepting(path, headers):
                assert path == "connect" and int(headers["X-Tiance-Max-Channels"]) >= 24
                assert headers["X-Tiance-Visitor-Policy"] == "1"
                assert headers["X-Tiance-Ip-Lists"] == "2"
                assert headers["X-Tiance-Browser-Policy"] == "1"
                assert headers["X-Tiance-Frontend-Sync"] == "1"
                class Control:
                    async def send(self, message):
                        if message.startswith("frontend "):
                            announced.append(message)
                        else:
                            await snapshots.put(json.loads(message.removeprefix("policy3 ")))
                    async def __aiter__(self):
                        yield 'policy3 ["192.0.2.10"]'
                        yield "frontend?"
                        yield "ready " + "a" * 32
                        for i in range(24):
                            yield format(i, "032x")
                        await asyncio.Future()
                yield Control()

            relay.socket, relay.channel = accepting, hold
            snapshots = asyncio.Queue()
            settings.update(webListEnabled=True)
            relay.set_list_entry("black", "192.0.2.11", True, {})  # while disconnected
            relay.start()
            try:
                await asyncio.wait_for(started.wait(), 4)
                assert announced == ["frontend " + build]
                initial = await asyncio.wait_for(snapshots.get(), 2)
                assert initial["name"] == relay.client_name() and initial["mode"] == "black"
                assert initial["max_browsers"] == 1
                assert set(initial["ips"]) == {"192.0.2.10","192.0.2.11"}
                relay.set_list_entry("black", "192.0.2.10", False, {})
                assert (await asyncio.wait_for(snapshots.get(), 2))["ips"] == ["192.0.2.11"]
                settings.update(webClientName="书房", webListMode="white", maxWebBrowsers=0)
                relay.policy_changed.set()
                assert await asyncio.wait_for(snapshots.get(), 2) == {"name":"书房", "mode":"white", "ips":[], "max_browsers":0}
                assert set(main.Settings(folder).values["webIpBans"]) == {"192.0.2.11"}
            finally:
                await relay.close()
            assert not live_tickets


def test_control_reports_failures_and_only_replaces_confirmed_missing_registration():
    subprocess.run([str(ROOT / "runtime/python/py313/python.exe"), "-B", __file__], check=True, timeout=30)


if __name__ == "__main__":
    asyncio.run(verify())
