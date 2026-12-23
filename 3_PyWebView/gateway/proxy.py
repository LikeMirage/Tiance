"""Streaming HTTP and WebSocket proxy to the desktop's fixed backend."""
import asyncio
import hashlib
import zlib

import httpx
from starlette.datastructures import MutableHeaders
from starlette.requests import ClientDisconnect, Request
from starlette.responses import Response
from starlette.websockets import WebSocket, WebSocketDisconnect
from websockets.exceptions import WebSocketException

from app.core.http_encoding import accepts_gzip
from relay import DirectSocket, cancel_all


HOP = {b"connection", b"keep-alive", b"proxy-authenticate", b"proxy-authorization",
       b"te", b"trailer", b"transfer-encoding", b"upgrade", b"proxy-connection"}

MIN_GZIP_BYTES = 16 * 1024


def end_to_end(headers):
    blocked = HOP.copy()
    for key, value in headers:
        if key.lower() == b"connection":
            blocked.update(t.strip().lower() for t in value.split(b","))
    return [(k.lower(), v) for k, v in headers if k.lower() not in blocked]


def valid_path(path):
    return (path.startswith("/") and not path.startswith("//") and "\\" not in path
            and not any(part in {".", ".."} for part in path.split("/")))


class BackendProxy:
    def __init__(self, client, base, token):
        self.client = client
        self.base = httpx.URL(base)
        if self.base.host not in {"127.0.0.1", "::1", "localhost"} or self.base.scheme != "http":
            raise ValueError("Gateway backend must be a loopback HTTP listener")
        self.token = token.encode()
        self.lan_tls_unavailable = False

    async def frontend_build(self):
        # Identify the HTML actually served by this backend, including custom dist paths.
        try:
            reply = await self.client.get(self.base.copy_with(path="/app/index.html"),
                                          headers={"X-Tiance-Gateway-Token": self.token}, timeout=2)
            if reply.status_code == 200 and b'<meta name="tiance-assets"' in reply.content:
                return hashlib.sha256(reply.content).hexdigest()
        except httpx.HTTPError:
            pass
        return "-"

    def target(self, scope):
        raw = scope["raw_path"]
        if scope["query_string"]:
            raw += b"?" + scope["query_string"]
        target = self.base.copy_with(raw_path=raw)
        if target.path != scope["path"] or not valid_path(target.path):
            raise httpx.InvalidURL("Inconsistent gateway path")
        return target

    def headers(self, scope):
        blocked = {b"host", b"cookie", b"x-tiance-gateway-token", b"x-tiance-client-ip", b"x-tiance-browser-rank", b"x-tiance-lan-tls-unavailable", b"forwarded"}
        blocked.update({b"x-tiance-desktop-terminal", b"x-tiance-desktop-origin"})
        headers = [(k, v) for k, v in end_to_end(scope["headers"])
                   if k not in blocked and not k.startswith((b"x-forwarded-", b"sec-websocket-"))]
        headers.append((b"x-tiance-gateway-token", self.token))
        if scope.get("tiance_desktop_terminal"):
            headers.append((b"x-tiance-desktop-terminal", b"1"))
        if scope.get("tiance_desktop_origin"):
            headers.append((b"x-tiance-desktop-origin", b"1"))
        if self.lan_tls_unavailable and scope["path"].rstrip("/") == "/api/network/access":
            headers.append((b"x-tiance-lan-tls-unavailable", b"1"))
        return headers

    async def http(self, scope, receive, send, *, ingress=False):
        request = Request(scope, receive)
        try:
            target = self.target(scope)
        except httpx.InvalidURL:
            return await Response(status_code=400)(scope, receive, send)
        has_body = "content-length" in request.headers or "transfer-encoding" in request.headers
        body_finished = asyncio.Event()
        if not has_body:
            body_finished.set()

        async def body():
            try:
                async for chunk in request.stream():
                    yield chunk
            finally:
                body_finished.set()

        async def disconnected():
            # Only the upload reads receive() until the HTTP transport finishes with the body.
            await body_finished.wait()
            while (await receive())["type"] != "http.disconnect":
                pass

        async def forward():
            upload = body()
            upstream = httpx.Request(request.method, target, headers=self.headers(scope),
                                     content=upload if has_body else None)
            try:
                result = await self.client.send(upstream, stream=True)
            except ClientDisconnect:
                return
            except (httpx.HTTPError, OSError):
                await Response(status_code=502)(scope, receive, send)
                return
            finally:
                await upload.aclose()
                body_finished.set()
            try:
                headers = end_to_end(result.headers.raw)
                if not (scope["path"] == "/app" or scope["path"].startswith("/app/")):
                    headers = [(k,v) for k,v in headers if k != b"cache-control"] + [(b"cache-control", b"no-store")]
                compressor = None
                path = scope["path"]
                if (ingress and request.method == "GET"
                        and (path in {"/api/projects", "/api/locales/active"} or path.startswith("/api/projects/"))
                        and result.status_code == 200 and "range" not in request.headers
                        and "content-encoding" not in result.headers and "content-disposition" not in result.headers
                        and result.headers.get("content-type", "").partition(";")[0] == "application/json"
                        and int(result.headers.get("content-length", "0")) >= MIN_GZIP_BYTES):
                    out = MutableHeaders(raw=headers)
                    out.add_vary_header("Accept-Encoding")
                    if accepts_gzip(request.headers.get("accept-encoding", "")):
                        compressor = zlib.compressobj(level=3, wbits=31)
                        out["Content-Encoding"] = "gzip"
                        del out["Content-Length"]
                        if "etag" in out:
                            del out["etag"]
                await send(dict(type="http.response.start", status=result.status_code, headers=headers))
                async for part in result.aiter_raw(chunk_size=65536 if compressor else None):
                    if compressor is not None:
                        part = await asyncio.to_thread(compressor.compress, part)
                    if part:
                        await send(dict(type="http.response.body", body=part, more_body=True))
                tail = compressor.flush() if compressor is not None else b""
                await send(dict(type="http.response.body", body=tail))
            except (httpx.RequestError, ClientDisconnect, OSError):
                # Headers have been sent. Uvicorn closes an incomplete response;
                # a final empty body would report a truncated stream as successful.
                return
            finally:
                await result.aclose()

        tasks = [asyncio.create_task(fn()) for fn in (forward, disconnected)]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            await cancel_all(tasks)

    async def websocket(self, scope, receive, send):
        client = WebSocket(scope, receive, send)
        try:
            url = str(self.target(scope).copy_with(scheme="ws"))
        except httpx.InvalidURL:
            await client.close(code=1008)
            return
        headers = [(k.decode("ascii"), v.decode("latin1")) for k, v in self.headers(scope)]
        protocols = [p.strip() for field in scope.get("subprotocols", []) for p in field.split(",") if p.strip()]
        try:
            async with DirectSocket(url, additional_headers=headers, subprotocols=protocols or None,
                                    proxy=None, max_size=16 * 1024 * 1024, open_timeout=10, close_timeout=1) as upstream:
                await client.accept(subprotocol=upstream.subprotocol)

                async def to_backend():
                    while True:
                        msg = await client.receive()
                        if msg["type"] == "websocket.disconnect":
                            code = msg.get("code", 1000)
                            await upstream.close(code if code not in (1005, 1006, 1015) else 1000)
                            return
                        await upstream.send(msg["bytes"] if msg.get("bytes") is not None else msg["text"])

                async def to_client():
                    async for msg in upstream:
                        if isinstance(msg, bytes):
                            await client.send_bytes(msg)
                        else:
                            await client.send_text(msg)
                    code = upstream.close_code
                    await client.close(code=1000 if code in (None, 1005) else 1011 if code in (1006, 1015) else code)

                tasks = [asyncio.create_task(fn()) for fn in (to_backend, to_client)]
                try:
                    done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        task.result()
                finally:
                    await cancel_all(tasks)
        except (WebSocketDisconnect, WebSocketException, ClientDisconnect, OSError, TimeoutError):
            try:
                await client.close(code=1011)
            except (RuntimeError, OSError):
                pass
