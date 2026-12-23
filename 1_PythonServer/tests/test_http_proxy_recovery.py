"""Exercise CONNECT and TLS on loopback. MockTransport skips the connection pool."""
import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace

import httpx
import pytest

from app.domain.network_settings import DEFAULT_NETWORK_SETTINGS, NetworkConnectionMode
from app.infra import http_client as shared


class _Proxy:
    def __init__(self):
        self.requests = []
        self.handshake = asyncio.Event()
        self.release = asyncio.Event()
        self.handlers = set()

    async def serve(self, reader, writer):
        task = asyncio.current_task()
        self.handlers.add(task)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            self.requests.append(headers.split(b"\r\n", 1)[0])
            if headers.startswith(b"CONNECT "):
                writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
                await writer.drain()
                await reader.readexactly(1)  # First byte of TLS ClientHello
                self.handshake.set()
                if b"hold.invalid" in headers:
                    await reader.read()
                else:
                    # Abort TLS after CONNECT has succeeded.
                    await reader.read(8192)
                return
            writer.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\no")
            await writer.drain()
            if b"stream.invalid" in headers:
                await self.release.wait()
            writer.write(b"k")
            await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()
            self.handlers.discard(task)


@asynccontextmanager
async def _local_proxy(monkeypatch, capacity, *, system=False, pool_timeout=1):
    await shared.close_shared_http_clients()
    monkeypatch.setattr(shared, "_HTTP_CLIENT_SETTINGS", None)
    monkeypatch.setattr(shared, "_HTTP_SYSTEM_PROXY", None)
    proxy = _Proxy()
    server = await asyncio.start_server(proxy.serve, "127.0.0.1", 0)
    async with server:
        port = server.sockets[0].getsockname()[1]
        monkeypatch.setattr(shared, "_get_system_proxy", lambda: f"http://127.0.0.1:{port}")
        mode = NetworkConnectionMode.SYSTEM if system else NetworkConnectionMode.CUSTOM_PROXY
        shared.configure_shared_http_client(replace(
            DEFAULT_NETWORK_SETTINGS, connection_mode=mode, proxy_host="127.0.0.1",
            proxy_port=port, connect_timeout_seconds=1,
            connection_pool=replace(
                DEFAULT_NETWORK_SETTINGS.connection_pool,
                max_connections=capacity, max_keepalive_connections=capacity,
                long_poll_max_connections=capacity, long_poll_max_keepalive_connections=capacity,
                pool_timeout_seconds=pool_timeout,
            ),
        ))
        try:
            yield proxy
        finally:
            proxy.release.set()
            await shared.close_shared_http_clients()
            if proxy.handlers:
                await asyncio.wait_for(asyncio.gather(*proxy.handlers), 2)


@pytest.mark.parametrize("system", [False, True])
def test_failed_tunnels_return_capacity_while_another_stream_stays_open(monkeypatch, system):
    async def run():
        async with _local_proxy(monkeypatch, 2, system=system) as proxy:
            async with shared.lease_http_client(shared.get_shared_http_client()) as client:
                async with client.stream("GET", "http://stream.invalid/") as stream:
                    chunks = stream.aiter_bytes()
                    assert await anext(chunks) == b"o"
                    for _ in range(6):
                        async with shared.lease_http_client(shared.get_shared_http_client()) as current:
                            assert current is client
                            with pytest.raises(httpx.ConnectError):
                                await current.get("https://broken.invalid/")
                    assert (await client.get("http://healthy.invalid/")).text == "ok"
                    assert len(proxy.requests) == 8  # No extra attempts or replay
                    proxy.release.set()
                    assert await anext(chunks) == b"k"
    asyncio.run(run())


@pytest.mark.parametrize("cancel", [False, True])
def test_handshake_timeout_or_cancellation_releases_slot_for_waiter(monkeypatch, cancel):
    async def run():
        async with _local_proxy(monkeypatch, 1) as proxy:
            async with shared.lease_http_client(shared.get_shared_http_client()) as client:
                first = asyncio.create_task(client.get(
                    "https://hold.invalid/", timeout=httpx.Timeout(2, connect=2 if cancel else 0.3),
                ))
                await asyncio.wait_for(proxy.handshake.wait(), 2)
                waiter = asyncio.create_task(client.get("http://healthy.invalid/"))
                await asyncio.sleep(0)
                if cancel:
                    first.cancel()
                with pytest.raises(asyncio.CancelledError if cancel else httpx.ConnectTimeout):
                    await first
                assert (await waiter).text == "ok"
                assert len(proxy.requests) == 2
    asyncio.run(run())


def test_real_saturation_does_not_bypass_limits_or_block_other_workloads(monkeypatch):
    async def run():
        async with _local_proxy(monkeypatch, 1) as proxy:
            async with shared.lease_http_client(shared.get_shared_http_client(long_poll=True)) as poll:
                async with poll.stream("GET", "http://stream.invalid/") as stream:
                    with pytest.raises(httpx.PoolTimeout):
                        await poll.get("http://busy.invalid/", timeout=httpx.Timeout(2, pool=0.05))
                    assert shared.get_shared_http_client(long_poll=True) is poll
                    async with shared.lease_http_client(shared.get_shared_http_client()) as normal:
                        assert normal is not poll
                        assert (await normal.get("http://healthy.invalid/")).text == "ok"
                    assert len(proxy.requests) == 2
                    proxy.release.set()
                    assert await stream.aread() == b"ok"
                assert (await poll.get("http://healthy.invalid/")).text == "ok"
    asyncio.run(run())


def test_unlimited_pool_wait_is_cancellable_and_does_not_change_connect_timeout(monkeypatch):
    async def run():
        async with _local_proxy(monkeypatch, 1, pool_timeout=0) as proxy:
            async with shared.lease_http_client(shared.get_shared_http_client()) as client:
                assert client.timeout.pool is None and client.timeout.connect == 1
                assert shared.get_http_timeout(stream=True).pool is None
                async with client.stream("GET", "http://stream.invalid/") as stream:
                    cancelled = asyncio.create_task(client.get("http://cancelled.invalid/"))
                    queued = asyncio.create_task(client.get("http://healthy.invalid/"))
                    await asyncio.sleep(0)
                    cancelled.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await cancelled
                    assert not queued.done() and len(proxy.requests) == 1
                    proxy.release.set()
                    assert await stream.aread() == b"ok"
                assert (await asyncio.wait_for(queued, 2)).text == "ok"
                assert len(proxy.requests) == 2
    asyncio.run(run())


def test_proxy_change_retires_both_groups_after_their_own_last_user(monkeypatch):
    async def run():
        async with _local_proxy(monkeypatch, 1, system=True):
            async with shared.lease_http_client(shared.get_shared_http_client(long_poll=True)) as poll:
                async with shared.lease_http_client(shared.get_shared_http_client()) as regular:
                    monkeypatch.setattr(shared, "_get_system_proxy", lambda: None)
                    assert shared.get_shared_http_client() is not regular
                    assert shared.get_shared_http_client(long_poll=True) is not poll
                    assert not poll.is_closed and not regular.is_closed
                async with asyncio.timeout(2):
                    while not regular.is_closed:
                        await asyncio.sleep(0)
                assert not poll.is_closed
            async with asyncio.timeout(2):
                while not poll.is_closed:
                    await asyncio.sleep(0)
    asyncio.run(run())
