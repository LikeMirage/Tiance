"""Independent Tiance gateway process, launched with the embedded Python runtime."""
import asyncio
from contextlib import ExitStack, nullcontext
import json
import os
from pathlib import Path
import socket
import ssl
import sys
import threading

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path[:0] = [str(HERE), str(ROOT / "1_PythonServer"),
                str(ROOT / "runtime/python-packages/backend/py313/site-packages")]

import httpx
import uvicorn
from cryptography.exceptions import UnsupportedAlgorithm

from access import Gateway
from proxy import BackendProxy
from relay import Relay, cancel_all, hex_value
from state import Settings, tls_context


class Listener(uvicorn.Server):
    def capture_signals(self):
        # The shell owns all listeners and signals termination through the same pipe.
        return nullcontext()


def bind(host, port):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        if os.name == "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((host, port))
        sock.setblocking(False)
        return sock
    except BaseException:
        sock.close()
        raise


async def run(tokens):
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    if os.environ.get("TIANCE_GATEWAY_WATCH_STDIN") == "1":
        def watch():
            try:
                while os.read(sys.stdin.fileno(), 128):
                    pass
            finally:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(stop.set)
        threading.Thread(target=watch, daemon=True).start()
    settings = Settings(os.environ["TIANCE_DATA_ROOT"])
    external = os.environ.get("TIANCE_EXTERNAL_ACCESS_ENABLED", "").lower() == "true"
    use_tls = external and settings.values["httpsEnabled"]
    with ExitStack() as stack:
        ingress = stack.enter_context(bind("127.0.0.1", 0))
        host = os.environ["TIANCE_GATEWAY_HOST"] if external and not use_tls else "127.0.0.1"
        public = stack.enter_context(bind(host, int(os.environ["TIANCE_GATEWAY_PORT"])))
        # BackendProxy accepts only plain HTTP on loopback. HTTPX also builds
        # a TLS transport, which needs no CA store for this fixed destination.
        local_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        async with httpx.AsyncClient(trust_env=False, verify=local_tls, timeout=httpx.Timeout(None, connect=10, pool=30),
                                     limits=httpx.Limits(max_connections=256, max_keepalive_connections=32)) as backend:
            proxy = BackendProxy(backend, os.environ["TIANCE_BACKEND_URL"], tokens["BackendToken"])
            relay = Relay(settings, ingress.getsockname()[1], frontend_build=proxy.frontend_build)
            app = Gateway(settings, relay, proxy, tokens["DesktopToken"])
            listeners = [(public, app.application(), None), (ingress, app.application(ingress=True), None)]
            if use_tls:
                try:
                    ctx = tls_context(settings.values)
                    encrypted = stack.enter_context(bind(os.environ["TIANCE_GATEWAY_HOST"], settings.values["httpsPort"]))
                    encrypted.listen(socket.SOMAXCONN)
                except (OSError, ValueError, UnsupportedAlgorithm) as exc:
                    # Keep the desktop available to repair the settings. Its HTTP listener is loopback-only.
                    proxy.lan_tls_unavailable = True
                    print("LAN HTTPS listener unavailable:", type(exc).__name__, file=sys.stderr)
                else:
                    listeners.append((encrypted, app.application(), ctx))
            servers, tasks = [], []
            for sock, asgi, ctx in listeners:
                config = uvicorn.Config(asgi, lifespan="off", http="h11", ws="websockets-sansio",
                                        proxy_headers=False, access_log=False, server_header=False, log_level=os.getenv("TIANCE_GATEWAY_LOG_LEVEL", "warning"),
                                        timeout_keep_alive=120, timeout_graceful_shutdown=2)
                config.load()
                config.ssl = ctx
                server = Listener(config)
                servers.append(server)
                tasks.append(asyncio.create_task(server.serve(sockets=[sock])))
            sweep = asyncio.create_task(app.sessions.sweep())
            watcher = asyncio.create_task(stop.wait())
            try:
                relay.start()
                completed, _ = await asyncio.wait([watcher, *tasks], return_when=asyncio.FIRST_COMPLETED)
                for task in completed:
                    task.result()
            finally:
                await relay.close()
                await cancel_all([watcher, sweep])
                for server in servers:
                    server.should_exit = True
                app.sessions.clear()
                await asyncio.gather(*tasks, return_exceptions=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--check"]:
        # Exercise the embedded distribution, including dynamically imported protocol implementations.
        from uvicorn.protocols.http.h11_impl import H11Protocol
        from uvicorn.protocols.websockets.websockets_sansio_impl import WebSocketsSansIOProtocol
        from state import derive
        assert len(derive("gateway-runtime-check", bytes(16))) == 32
    else:
        bootstrap = json.loads(sys.stdin.buffer.readline(1025))
        if not all(hex_value(bootstrap.get(k), 64) for k in ("DesktopToken", "BackendToken")):
            raise SystemExit("Invalid gateway bootstrap credentials")
        # This process serves sockets only. On Windows a cancelled incoming
        # connection can make the IOCP accept callback close the listener.
        factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        asyncio.run(run(bootstrap), loop_factory=factory)
