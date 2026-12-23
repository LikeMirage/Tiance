from dataclasses import replace
from time import monotonic

import httpx
from fastapi import APIRouter, Request

from app.core.errors import local_exception_message
from app.domain.network_settings import ExternalAccessStatus
from app.infra.http_client import lease_http_client, get_shared_http_client
from app.schemas.network_settings import (
    ExternalAccessSaveRequest,
    ExternalAccessStatusResponse,
    NetworkDiagnosticResponse,
    NetworkSettingsResponse,
    NetworkSettingsSaveRequest,
)
from app.services.network_settings import get_network_settings_service


router = APIRouter(prefix="/network", tags=["network"])
_GITHUB_TARGET = "https://github.com/"


@router.get("/settings", response_model=NetworkSettingsResponse)
def get_network_settings() -> NetworkSettingsResponse:
    return NetworkSettingsResponse.from_domain(
        get_network_settings_service().get_settings(),
    )


@router.put("/settings", response_model=NetworkSettingsResponse)
def save_network_settings(
    payload: NetworkSettingsSaveRequest,
) -> NetworkSettingsResponse:
    service = get_network_settings_service()
    settings = payload.settings.to_domain()
    if "connection_pool" not in payload.settings.model_fields_set:
        # Older open windows do not know about the pool controls.
        settings = replace(settings, connection_pool=service.get_settings().connection_pool)
    return NetworkSettingsResponse.from_domain(service.save_settings(settings))


@router.get("/access", response_model=ExternalAccessStatusResponse)
def get_external_access_status(request: Request) -> ExternalAccessStatusResponse:
    return _access_response(request, get_network_settings_service().get_external_access_status())


@router.put("/access", response_model=ExternalAccessStatusResponse)
def save_external_access(
    payload: ExternalAccessSaveRequest, request: Request,
) -> ExternalAccessStatusResponse:
    return _access_response(request, get_network_settings_service().save_external_access(payload.enabled))


def _access_response(request: Request, status: ExternalAccessStatus) -> ExternalAccessStatusResponse:
    lan_failed = request.headers.get("x-tiance-lan-tls-unavailable") == "1"
    return ExternalAccessStatusResponse(
        configured_enabled=status.configured_enabled,
        effective_enabled=status.effective_enabled and not lan_failed,
        restart_required=status.configured_enabled if lan_failed else status.restart_required,
        listen_host="127.0.0.1" if lan_failed else status.listen_host,
        port=status.port,
        local_url=status.local_url,
        access_urls=[] if lan_failed else list(status.access_urls),
    )


@router.post("/diagnostics/github", response_model=NetworkDiagnosticResponse)
async def diagnose_github_connection() -> NetworkDiagnosticResponse:
    started_at = monotonic()
    try:
        async with lease_http_client(get_shared_http_client()) as client:
            response = await client.get(_GITHUB_TARGET)
        elapsed_ms = round((monotonic() - started_at) * 1000)
        return NetworkDiagnosticResponse(
            ok=response.is_success,
            target=_GITHUB_TARGET,
            status_code=response.status_code,
            elapsed_ms=elapsed_ms,
            error=None if response.is_success else f"HTTP {response.status_code}",
        )
    except httpx.RequestError as exc:
        return NetworkDiagnosticResponse(
            ok=False,
            target=_GITHUB_TARGET,
            elapsed_ms=round((monotonic() - started_at) * 1000),
            error=local_exception_message(exc),
        )
