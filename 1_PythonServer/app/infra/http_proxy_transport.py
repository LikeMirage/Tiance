"""HTTP(S) proxy transport for the shared HTTP/1.1 clients.

httpcore 1.0.9 can leave a CONNECT connection active forever if the TLS
upgrade fails. Report an aborted tunnel as expired *before* the pool handles
the exception, so it removes it, wakes waiters and closes it under its normal
cancellation shield. Never resend a request or close unrelated connections.
"""
import httpcore
import httpx


class _Tunnel(httpcore.AsyncConnectionInterface):
    def __init__(self, connection: httpcore.AsyncConnectionInterface) -> None:
        self._connection = connection
        self._opened = False
        self._aborted = False

    async def handle_async_request(self, request: httpcore.Request) -> httpcore.Response:
        if self._opened:
            return await self._connection.handle_async_request(request)
        try:
            response = await self._connection.handle_async_request(request)
        except httpcore.ConnectionNotAvailable:
            # Pool scheduling signal, not a failed handshake.
            raise
        except BaseException:
            # Includes cancellation during start_tls, before a response exists.
            self._aborted = True
            raise
        self._opened = True
        return response

    def has_expired(self) -> bool:
        return self._aborted or self._connection.has_expired()

    def is_available(self) -> bool:
        return not self._aborted and self._connection.is_available()

    def can_handle_request(self, origin: httpcore.Origin) -> bool:
        return self._connection.can_handle_request(origin)

    def is_closed(self) -> bool:
        return self._connection.is_closed()

    def is_idle(self) -> bool:
        return self._connection.is_idle()

    def info(self) -> str:
        return self._connection.info()

    async def aclose(self) -> None:
        await self._connection.aclose()


class _ProxyPool(httpcore.AsyncHTTPProxy):
    def create_connection(self, origin: httpcore.Origin) -> httpcore.AsyncConnectionInterface:
        connection = super().create_connection(origin)
        return _Tunnel(connection) if origin.scheme == b"https" else connection


class HTTPProxyTransport(httpx.AsyncHTTPTransport):
    def __init__(self, proxy_url: str, limits: httpx.Limits) -> None:
        proxy = httpx.Proxy(proxy_url)
        # HTTPX 0.28's transport delegates request mapping, streaming and close
        # to _pool. Keep this single integration point local to the adapter.
        self._pool = _ProxyPool(
            proxy_url=httpcore.URL(
                scheme=proxy.url.raw_scheme, host=proxy.url.raw_host,
                port=proxy.url.port, target=proxy.url.raw_path,
            ),
            proxy_auth=proxy.raw_auth,
            proxy_headers=proxy.headers.raw,
            proxy_ssl_context=proxy.ssl_context,
            ssl_context=httpx.create_ssl_context(trust_env=False),
            max_connections=limits.max_connections,
            max_keepalive_connections=limits.max_keepalive_connections,
            keepalive_expiry=limits.keepalive_expiry,
            http1=True,
            http2=False,
        )
