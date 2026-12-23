import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import logging
from threading import RLock
from typing import AsyncIterator
from urllib import request as urllib_request

import httpx

from app.domain.network_settings import NetworkConnectionMode, NetworkSettings
from app.infra.http_proxy_transport import HTTPProxyTransport


@dataclass(eq=False)
class _ClientEntry:
    client: httpx.AsyncClient
    loop: asyncio.AbstractEventLoop
    users: int = 0
    retired: bool = False
    close_queued: bool = False
    close_task: asyncio.Task[None] | None = None


# Long polls hold a connection while idle. Give them an independent, lazily
# created pool. Both groups follow the same settings and retirement rules.
_HTTP_CLIENTS: dict[tuple[asyncio.AbstractEventLoop, bool], _ClientEntry] = {}
_CLIENT_ENTRIES: dict[int, _ClientEntry] = {}
_CLIENT_LOCK = RLock()
_LOGGER = logging.getLogger(__name__)
_HTTP_CLIENT_SETTINGS: NetworkSettings | None = None
_HTTP_SYSTEM_PROXY: str | None = None


def configure_shared_http_client(settings: NetworkSettings) -> None:
    global _HTTP_CLIENT_SETTINGS, _HTTP_SYSTEM_PROXY

    with _CLIENT_LOCK:
        system_proxy = (
            _get_system_proxy()
            if settings.connection_mode == NetworkConnectionMode.SYSTEM
            else None
        )
        if settings == _HTTP_CLIENT_SETTINGS and system_proxy == _HTTP_SYSTEM_PROXY:
            return
        _HTTP_CLIENT_SETTINGS = settings
        _HTTP_SYSTEM_PROXY = system_proxy
        for entry in _HTTP_CLIENTS.values():
            entry.retired = True
            _queue_idle_close(entry)
        _HTTP_CLIENTS.clear()


def get_shared_http_client(*, long_poll: bool = False) -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    key = (loop, long_poll)
    with _CLIENT_LOCK:
        # Check once per request, not per stream chunk or on a background timer.
        # The same retirement path protects requests still using the old proxy.
        configure_shared_http_client(_require_settings())
        entry = _HTTP_CLIENTS.get(key)
        if entry is not None and not entry.client.is_closed:
            return entry.client
        if entry is not None:
            _CLIENT_ENTRIES.pop(id(entry.client), None)
        client = _build_http_client(long_poll=long_poll)
        entry = _ClientEntry(client, loop)
        _HTTP_CLIENTS[key] = entry
        _CLIENT_ENTRIES[id(client)] = entry
        return client


@asynccontextmanager
async def lease_http_client(client: httpx.AsyncClient) -> AsyncIterator[httpx.AsyncClient]:
    """Hold a shared client through the entire request, including streamed bodies.

    Enter immediately after get_shared_http_client(), without an intervening
    await. This keeps caller-supplied test clients usable without taking ownership.
    """
    with _CLIENT_LOCK:
        entry = _CLIENT_ENTRIES.get(id(client))
        if entry is not None:
            entry.users += 1
    try:
        yield client
    finally:
        if entry is not None:
            with _CLIENT_LOCK:
                entry.users -= 1
                if entry.retired:
                    _queue_idle_close(entry)


def _queue_idle_close(entry: _ClientEntry) -> None:
    if entry.users or entry.close_queued or entry.close_task is not None:
        return
    if entry.loop.is_closed():
        return  # Shutdown still drains entries whose owner loop has stopped.
    entry.close_queued = True
    try:
        entry.loop.call_soon_threadsafe(_start_idle_close, entry)
    except RuntimeError:
        # The owner may have stopped between the is_closed check and scheduling.
        entry.close_queued = False


def _start_idle_close(entry: _ClientEntry) -> None:
    with _CLIENT_LOCK:
        entry.close_queued = False
        if entry.users or entry.close_task is not None:
            return
        entry.close_task = asyncio.create_task(_close_entry(entry))


async def _close_entry(entry: _ClientEntry) -> None:
    try:
        if not entry.client.is_closed:
            await entry.client.aclose()
    except Exception:
        _LOGGER.exception("Unable to close retired HTTP client")
    finally:
        with _CLIENT_LOCK:
            _CLIENT_ENTRIES.pop(id(entry.client), None)


async def _drain_entry(entry: _ClientEntry) -> None:
    with _CLIENT_LOCK:
        if entry.close_task is None or entry.close_task.cancelled():
            entry.close_task = asyncio.create_task(_close_entry(entry))
        task = entry.close_task
    await asyncio.shield(task)


def start_shared_http_client() -> None:
    get_shared_http_client()


async def close_shared_http_clients() -> None:
    with _CLIENT_LOCK:
        entries = tuple(_CLIENT_ENTRIES.values())
        _HTTP_CLIENTS.clear()
        for entry in entries:
            entry.retired = True
    current_loop = asyncio.get_running_loop()
    for entry in entries:
        if entry.loop is not current_loop and entry.loop.is_running():
            await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(_drain_entry(entry), entry.loop))
        else:
            await _drain_entry(entry)


def get_http_timeout(*, stream: bool = False) -> httpx.Timeout:
    settings = _require_settings()
    return httpx.Timeout(
        connect=settings.connect_timeout_seconds,
        read=(
            settings.stream_timeout_seconds
            if stream
            else settings.read_timeout_seconds
        ),
        write=settings.read_timeout_seconds,
        pool=settings.connection_pool.pool_timeout_seconds or None,
    )


def _build_http_client(*, long_poll: bool = False) -> httpx.AsyncClient:
    settings = _require_settings()
    pool = settings.connection_pool
    limits = httpx.Limits(
        max_connections=pool.long_poll_max_connections if long_poll else pool.max_connections,
        max_keepalive_connections=(
            pool.long_poll_max_keepalive_connections if long_poll else pool.max_keepalive_connections
        ),
        keepalive_expiry=pool.keepalive_expiry_seconds,
    )
    kwargs: dict[str, object] = {
        "limits": limits,
        "timeout": get_http_timeout(),
        "trust_env": False,
        "follow_redirects": True,
    }
    proxy = None
    if settings.connection_mode == NetworkConnectionMode.SYSTEM:
        # Build from the exact snapshot used to invalidate the shared pools.
        # No environment fallback: a disabled Windows proxy means direct access.
        proxy = _HTTP_SYSTEM_PROXY
    elif settings.connection_mode == NetworkConnectionMode.CUSTOM_PROXY:
        proxy = (
            f"{settings.proxy_scheme.value}://"
            f"{settings.proxy_host}:{settings.proxy_port}"
        )
    if proxy is not None:
        if httpx.URL(proxy).scheme in ("http", "https"):
            kwargs["transport"] = HTTPProxyTransport(proxy, limits)
        else:
            kwargs["proxy"] = proxy
    return httpx.AsyncClient(**kwargs)


def get_network_proxy_url() -> str | None:
    """Use the same explicit proxy policy for non-HTTP transports (WebSocket)."""
    settings = _require_settings()
    if settings.connection_mode == NetworkConnectionMode.SYSTEM:
        return _get_system_proxy()
    if settings.connection_mode == NetworkConnectionMode.CUSTOM_PROXY:
        return f"{settings.proxy_scheme.value}://{settings.proxy_host}:{settings.proxy_port}"
    return None


def _get_system_proxy() -> str | None:
    # On Windows, "system proxy" follows the user's OS settings, including off.
    # getproxies() prefers inherited environment variables, which may be stale.
    # Other platforms retain the standard-library discovery behavior.
    resolver = getattr(urllib_request, "getproxies_registry", urllib_request.getproxies)
    proxies = resolver()
    for scheme in ("https", "http", "all"):
        proxy = proxies.get(scheme)
        if proxy:
            return proxy
    return None


def _require_settings() -> NetworkSettings:
    if _HTTP_CLIENT_SETTINGS is None:
        raise RuntimeError("Shared HTTP client settings have not been configured.")
    return _HTTP_CLIENT_SETTINGS
