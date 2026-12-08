from contextlib import aclosing

from fastapi import APIRouter, Query, WebSocket
from pydantic import PositiveInt, TypeAdapter, ValidationError

from app.api.event_socket import serve_event_socket
from app.services.project.conversation_stream_events import client_tool_request_to_payload

from app.schemas.llm.client_tools import (
    ClientToolClaimAck,
    ClientToolClaimRequestBody,
    ClientToolLeaseRenewAck,
    ClientToolLeaseRenewRequestBody,
    ClientToolResultAck,
    ClientToolResultRequestBody,
)
from app.services.tools.client_tool_bridge import get_client_tool_bridge_service

router = APIRouter(prefix="/llm/client-tools", tags=["llm"])


@router.websocket("/desktop-events")
async def desktop_tool_events(websocket: WebSocket, executor_id: str = Query(min_length=1, max_length=128),
                              capabilities: str = Query(max_length=8192)):
    try:
        versions = TypeAdapter(dict[str, PositiveInt]).validate_json(capabilities)
    except ValidationError:
        await websocket.close(code=1008)
        return

    async def events():
        bridge = get_client_tool_bridge_service()
        async with aclosing(bridge.desktop_requests(executor_id, versions)) as requests:
            async for key, request in requests:
                if request is None:
                    yield {"kind": "client_tool_request_cancelled", "request_id": key}
                else:
                    yield {"kind": "client_tool_request", "client_tool_request": client_tool_request_to_payload(request)}

    await serve_event_socket(websocket, events())


@router.post(
    "/{request_id}/claim",
    response_model=ClientToolClaimAck,
    summary="Claim a frontend client tool request",
)
async def claim_client_tool_request(
    request_id: str,
    payload: ClientToolClaimRequestBody,
) -> ClientToolClaimAck:
    lease = await get_client_tool_bridge_service().claim_request(
        request_id,
        executor_id=payload.executor_id,
        attempt_id=payload.attempt_id,
    )
    return ClientToolClaimAck(
        acquired=lease.acquired,
        claim_id=lease.claim_id,
        lease_duration_seconds=lease.lease_duration_seconds,
        resumed=lease.resumed,
        attempt_id=lease.attempt_id,
    )


@router.post(
    "/{request_id}/lease",
    response_model=ClientToolLeaseRenewAck,
    summary="Check ownership of a pending frontend client tool request",
)
async def renew_client_tool_request_lease(
    request_id: str,
    payload: ClientToolLeaseRenewRequestBody,
) -> ClientToolLeaseRenewAck:
    renewed = await get_client_tool_bridge_service().renew_claim(
        request_id,
        executor_id=payload.executor_id,
        claim_id=payload.claim_id,
    )
    return ClientToolLeaseRenewAck(renewed=renewed)


@router.post(
    "/{request_id}/result",
    response_model=ClientToolResultAck,
    summary="Submit a frontend client tool result",
)
async def submit_client_tool_result(
    request_id: str,
    payload: ClientToolResultRequestBody,
) -> ClientToolResultAck:
    accepted = await get_client_tool_bridge_service().submit_result(
        request_id,
        payload.to_domain(),
        executor_id=payload.executor_id,
        claim_id=payload.claim_id,
    )
    return ClientToolResultAck(accepted=accepted)
