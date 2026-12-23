from dataclasses import asdict
from datetime import UTC, datetime
from functools import lru_cache
import json
from pathlib import Path
import sqlite3

from app.core.config import get_settings
from app.domain.network_settings import (
    BackendPortMode,
    ConnectionPoolSettings,
    NetworkConnectionMode,
    NetworkSettings,
    ProxyScheme,
)
from app.infra.database import database_connection, database_transaction


_SETTINGS_ID = "default"
_SETTINGS_VERSION = 1


class NetworkSettingsRepository:
    def __init__(self, database_path: Path) -> None:
        self._database_path = database_path

    def get_settings(self) -> NetworkSettings | None:
        with database_connection(self._database_path) as connection:
            row = connection.execute(
                """
                SELECT settings_json, updated_at
                FROM network_settings
                WHERE settings_id = ?
                """,
                (_SETTINGS_ID,),
            ).fetchone()
        return None if row is None else _row_to_settings(row)

    def save_settings(self, settings: NetworkSettings, *, access_only: bool = False) -> NetworkSettings:
        now = datetime.now(UTC).isoformat()
        payload = {
            "connection_mode": settings.connection_mode.value,
            "proxy_scheme": settings.proxy_scheme.value,
            "proxy_host": settings.proxy_host,
            "proxy_port": settings.proxy_port,
            "connect_timeout_seconds": settings.connect_timeout_seconds,
            "read_timeout_seconds": settings.read_timeout_seconds,
            "stream_timeout_seconds": settings.stream_timeout_seconds,
            "connection_pool": asdict(settings.connection_pool),
            "backend_port_mode": settings.backend_port_mode.value,
            "fixed_backend_port": settings.fixed_backend_port,
        }
        access = {"gateway_v2_external_access_enabled": settings.external_access_enabled}
        # Only the dedicated access switch may write this field. Merge in SQLite
        # so a network form opened earlier cannot overwrite a newer LAN decision.
        patch = access if access_only else payload
        initial = payload | (access if access_only else {})
        with database_transaction(self._database_path) as connection:
            row = connection.execute(
                """
                INSERT INTO network_settings (
                    settings_id,
                    version,
                    settings_json,
                    created_at,
                    updated_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(settings_id) DO UPDATE SET
                    version = excluded.version,
                    settings_json = json_patch(network_settings.settings_json, ?),
                    updated_at = excluded.updated_at
                RETURNING settings_json, updated_at
                """,
                (
                    _SETTINGS_ID,
                    _SETTINGS_VERSION,
                    json.dumps(initial, ensure_ascii=False),
                    now,
                    now,
                    json.dumps(patch, ensure_ascii=False),
                ),
            ).fetchone()
            saved = _row_to_settings(row)
            if saved is None:
                raise ValueError("Invalid saved network settings")
        return saved


def _row_to_settings(row: sqlite3.Row) -> NetworkSettings | None:
    try:
        payload = json.loads(str(row["settings_json"]))
        # Old records used the connect timeout for the pool as well. Keep
        # their existing wait until the user saves an independent value.
        pool = payload.get("connection_pool", {"pool_timeout_seconds": float(payload["connect_timeout_seconds"])})
        return NetworkSettings(
            connection_mode=NetworkConnectionMode(str(payload["connection_mode"])),
            proxy_scheme=ProxyScheme(str(payload["proxy_scheme"])),
            proxy_host=str(payload["proxy_host"]),
            proxy_port=int(payload["proxy_port"]),
            connect_timeout_seconds=float(payload["connect_timeout_seconds"]),
            read_timeout_seconds=float(payload["read_timeout_seconds"]),
            stream_timeout_seconds=float(payload["stream_timeout_seconds"]),
            connection_pool=ConnectionPoolSettings(**pool),
            backend_port_mode=BackendPortMode(str(payload["backend_port_mode"])),
            fixed_backend_port=int(payload["fixed_backend_port"]),
            external_access_enabled=payload.get("gateway_v2_external_access_enabled") is True,
            updated_at=str(row["updated_at"]),
        )
    except (KeyError, TypeError, ValueError, json.JSONDecodeError):
        return None


@lru_cache
def get_network_settings_repository() -> NetworkSettingsRepository:
    settings = get_settings()
    return NetworkSettingsRepository(settings.app_database_file)
