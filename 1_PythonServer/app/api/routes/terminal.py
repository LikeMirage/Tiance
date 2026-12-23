"""Desktop-only interactive terminals. POST creates; reconnects only subscribe."""
import asyncio
from pathlib import Path
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketException
from fastapi.responses import StreamingResponse
from starlette.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field

from app.api.terminal_socket import serve
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.services.program_runner.languages import tools_for
from app.services.program_runner.plans import file_plan, shell_plan
from app.services.project import get_project_file_service
from app.services.terminal.manager import get_terminal_manager
from app.services.terminal.output import FRAME_SIZE


def require_desktop(connection: HTTPConnection):
    if connection.headers.getlist("x-tiance-desktop-terminal") != ["1"]:
        if connection.scope["type"] == "websocket":
            raise WebSocketException(code=1008)
        raise HTTPException(403, "终端仅限本机桌面端使用。")


router = APIRouter(prefix="/terminals", tags=["terminal"], dependencies=[Depends(require_desktop)])


class Program(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1)
    digest: str = Field(pattern="^[0-9a-f]{64}$")
    executable: str = Field(min_length=1)
    args: tuple[str, ...] = ()


class Launch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    project_id: str = Field(min_length=1)
    owner_session_id: str | None = Field(default=None, min_length=1)
    program: Program | None
    cols: int = Field(ge=1, le=32767)
    rows: int = Field(ge=1, le=32767)


@router.get("")
async def inventory(project_id: str):
    def discover():
        root = Path(get_project_file_service().get_project_root(project_id))
        return tools_for(root)

    tools = await asyncio.to_thread(discover)
    return {"tools": tools, "sessions": get_terminal_manager().list(project_id)}


@router.post("")
async def create(body: Launch):
    def prepare():
        files = get_project_file_service()
        if body.program:
            return file_plan(files, body.project_id, body.program.path,
                             body.program.digest, body.program.executable, body.program.args)
        return shell_plan(body.project_id, Path(files.get_project_root(body.project_id)))

    plan = await asyncio.to_thread(prepare)
    session = get_terminal_manager().create(str(body.request_id), plan, (body.cols, body.rows),
                                            owner_session_id=body.owner_session_id)
    return session.snapshot()


class TerminalInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    owner_session_id: str = Field(min_length=1)
    text: str = Field(min_length=1)


@router.post("/{session_id}/input")
async def send_input(project_id: str, session_id: str, body: TerminalInput):
    session = get_terminal_manager().get(project_id, session_id, owner_session_id=body.owner_session_id)
    data = body.text.encode("utf-8")
    if len(data) > FRAME_SIZE:
        raise BadRequestError("单次输入最多 65536 字节，请分段发送。本次没有发送。")
    await session.wait_for_input_ready()
    try:
        offset = await asyncio.to_thread(session.write, data, request_id=str(body.request_id))
    except OSError as exc:
        raise ConflictError("输入中断，可能已部分写入，请先读取输出，不要自动重发。") from exc
    return dict(session.snapshot(), output_offset=offset)


@router.get("/{session_id}/read")
async def read_output(project_id: str, session_id: str, owner_session_id: str = Query(min_length=1),
                      offset: int = Query(ge=0), limit_bytes: int = Query(ge=4, le=FRAME_SIZE),
                      wait_ms: int = Query(default=0, ge=0, le=15_000),
                      output_format: Literal["utf8-vt", "plain"] = Query(default="utf8-vt", alias="format")):
    session = get_terminal_manager().get(project_id, session_id, owner_session_id=owner_session_id)
    try:
        return await session.read_page(offset, limit_bytes, wait_ms, output_format)
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc


@router.post("/{session_id}/stop")
async def stop(project_id: str, session_id: str, owner_session_id: str | None = None):
    session = get_terminal_manager().get(project_id, session_id, owner_session_id=owner_session_id)
    await asyncio.to_thread(session.stop)
    return session.snapshot()


@router.delete("/{session_id}")
async def remove(project_id: str, session_id: str, owner_session_id: str | None = None):
    owner = get_terminal_manager()
    await owner.remove(owner.get(project_id, session_id, owner_session_id=owner_session_id))
    return {"closed": True}


@router.get("/{session_id}/output")
async def transcript(project_id: str, session_id: str):
    log = get_terminal_manager().get(project_id, session_id).output
    size = log.size

    def blocks():
        offset = 0
        while offset < size:
            block = log.read(offset)
            if not block:
                raise OSError("终端记录读取不完整")
            part = block[:size - offset]
            yield part
            offset += len(part)

    return StreamingResponse(blocks(), media_type="application/octet-stream", headers={
        "Content-Disposition": 'attachment; filename="terminal-output.ansi"',
        "Content-Length": str(size), "Cache-Control": "no-store",
    })


@router.websocket("/{session_id}/stream")
async def stream(socket: WebSocket, project_id: str, session_id: str, offset: int):
    try:
        item = get_terminal_manager().get(project_id, session_id)
    except NotFoundError:
        # Rejecting the upgrade itself looks like a retryable network error to browsers.
        await socket.accept()
        await socket.close(code=1000, reason="终端已关闭，请刷新列表。")
        return
    await serve(socket, item, offset)
