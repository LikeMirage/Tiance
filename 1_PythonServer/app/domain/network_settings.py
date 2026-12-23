from dataclasses import dataclass
from enum import StrEnum
from math import isfinite


class NetworkConnectionMode(StrEnum):
    SYSTEM = "system"
    DIRECT = "direct"
    CUSTOM_PROXY = "custom_proxy"


class ProxyScheme(StrEnum):
    HTTP = "http"
    HTTPS = "https"
    SOCKS5 = "socks5"


class BackendPortMode(StrEnum):
    AUTO = "auto"
    FIXED = "fixed"


@dataclass(frozen=True, slots=True)
class ConnectionPoolSettings:
    max_connections: int = 500
    max_keepalive_connections: int = 50
    long_poll_max_connections: int = 100
    long_poll_max_keepalive_connections: int = 20
    keepalive_expiry_seconds: float = 30.0
    pool_timeout_seconds: float = 10.0  # Zero means wait until available or cancelled.

    def __post_init__(self) -> None:
        for capacity, idle in (
            (self.max_connections, self.max_keepalive_connections),
            (self.long_poll_max_connections, self.long_poll_max_keepalive_connections),
        ):
            if type(capacity) is not int or capacity < 1:
                raise ValueError("连接上限必须是正整数。")
            if type(idle) is not int or not 0 <= idle <= capacity:
                raise ValueError("保留的空闲连接数必须是非负整数，且不能超过对应的连接上限。")
        for seconds in (self.keepalive_expiry_seconds, self.pool_timeout_seconds):
            if not isfinite(seconds) or seconds < 0:
                raise ValueError("空闲保留时间和排队超时必须是非负的有限秒数。")


@dataclass(frozen=True, slots=True)
class NetworkSettings:
    connection_mode: NetworkConnectionMode
    proxy_scheme: ProxyScheme
    proxy_host: str
    proxy_port: int
    connect_timeout_seconds: float
    read_timeout_seconds: float
    stream_timeout_seconds: float
    backend_port_mode: BackendPortMode
    fixed_backend_port: int
    external_access_enabled: bool
    updated_at: str | None = None
    connection_pool: ConnectionPoolSettings = ConnectionPoolSettings()


@dataclass(frozen=True, slots=True)
class ExternalAccessStatus:
    configured_enabled: bool
    effective_enabled: bool
    restart_required: bool
    listen_host: str
    port: int
    local_url: str
    access_urls: tuple[str, ...]


DEFAULT_NETWORK_SETTINGS = NetworkSettings(
    connection_mode=NetworkConnectionMode.SYSTEM,
    proxy_scheme=ProxyScheme.HTTP,
    proxy_host="127.0.0.1",
    proxy_port=7897,
    connect_timeout_seconds=10.0,
    read_timeout_seconds=120.0,
    stream_timeout_seconds=300.0,
    backend_port_mode=BackendPortMode.AUTO,
    fixed_backend_port=18000,
    external_access_enabled=False,
)
