"""Compare actual response bytes on the direct and authenticated relay listeners."""
import asyncio
import gzip
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
HISTORY = "/api/projects/one/conversations/two/messages"


async def check():
    sys.path.insert(0, str(ROOT / "3_PyWebView/gateway"))
    import main
    import httpx

    large = b'{"content":"' + b"record " * 20000 + b'"}'
    def upstream(request):
        content = b"{}" if "short" in request.url.params else large
        headers = {"content-type": "application/json", "content-length": str(len(content))}
        return httpx.Response(200, headers=headers, stream=httpx.ByteStream(content))

    peer = ("127.0.0.1", 23014)
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        with tempfile.TemporaryDirectory() as folder:
            gateway = main.Gateway(main.Settings(folder), SimpleNamespace(host="test.invalid", ingress_clients={peer}),
                                   main.BackendProxy(client, "http://127.0.0.1:18200", "test"), "a" * 64)
            for ingress, path, encoding, compressed in [
                (True, HISTORY + "?turn_limit=30", "br, gzip", True),
                (True, "/api/locales/active", "gzip", True),
                (True, "/api/projects/one/conversations/summaries", "gzip", True),
                (True, HISTORY, "gzip;q=0, *;q=1", False),
                (True, HISTORY + "?short=1", "gzip", False),
                (True, "/api/files/download", "gzip", False),
                (False, HISTORY, "gzip", False),
            ]:
                transport = httpx.ASGITransport(app=gateway.application(ingress=ingress), client=peer)
                origin = "https://test.invalid" if ingress else "http://localhost"
                async with httpx.AsyncClient(transport=transport, base_url=origin) as browser:
                    async with browser.stream("GET", path, headers={"Accept-Encoding": encoding}) as response:
                        assert response.status_code == 200
                        raw = b"".join([part async for part in response.aiter_raw()])
                        if compressed:
                            assert response.headers["cache-control"] == "no-store"
                            assert response.headers["content-encoding"] == "gzip"
                            assert "Accept-Encoding" in response.headers["vary"]
                            assert len(raw) < len(large) and gzip.decompress(raw) == large
                        else:
                            assert "content-encoding" not in response.headers
                            assert raw == (b"{}" if "short" in path else large)


def test_history_transfer():
    subprocess.run([str(ROOT / "runtime/python/py313/python.exe"), "-B", __file__], check=True, timeout=20)


if __name__ == "__main__":
    asyncio.run(check())
