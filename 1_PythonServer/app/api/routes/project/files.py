from app.schemas.file_workspace_batch import TextFilesSaveRequest
from typing import Literal
from contextlib import aclosing
from pathlib import Path
import json

import asyncio
from fastapi import APIRouter, Query, Request, Response, WebSocket, status
from fastapi.responses import FileResponse, StreamingResponse

from app.api.event_stream import EventStreamResponse
from app.api.event_socket import serve_event_socket
from app.core.errors import BadRequestError
from app.schemas.project import (
    ProjectContentFileScopesRequest,
    ProjectContentFileSnapshotResponse,
    ProjectFileCopyRequest,
    ProjectFileContentResponse,
    ProjectFileContentSaveRequest,
    ProjectFileCreateRequest,
    ProjectMarkdownToDocxRequest,
    ProjectMarkdownToDocxResponse,
    ProjectFileMoveRequest,
    ProjectFileNodeResponse,
    ProjectFileOpenExternalRequest,
    ProjectFileOpenExternalResponse,
    ProjectFileRenameRequest,
    ProjectFileRevealRequest,
    ProjectFileTreeResponse,
    ProjectImageUploadRequest,
    ProjectImageUploadResponse,
    ProjectUserFileUploadRequest,
    ProjectUserFileUploadResponse,
)
from app.services.project import get_project_file_service
from app.services.file_preview.assets import asset_media_type as _asset_media_type
from app.services.file_preview.runtime import preview_file, validate_asset_version
from app.api.routes.archive_preview import add_archive_preview
from app.services.file_workspace_scan import read_content_snapshot

router = APIRouter(prefix="/projects", tags=["projects"])


def _archive_file(project_id: str, path: str):
    return Path(get_project_file_service().get_file_path(project_id, target_path=path))


add_archive_preview(router, "/{project_id}/files/preview", _archive_file)


class ProjectScaffoldRequest(TextFilesSaveRequest):
    project_kind: Literal["tool", "role", "theme"]


@router.post("/{project_id}/files/scaffold")
def initialize_project_files(project_id: str, payload: ProjectScaffoldRequest) -> dict:
    from app.services.application.project_scaffold import install_project_scaffold
    return install_project_scaffold(project_id, payload.project_kind, payload.updates())


@router.get("/{project_id}/files/preview", summary="Inspect editor preview resources")
async def inspect_project_preview(
    request: Request, project_id: str, path: str,
    encoding: str = Query("auto", max_length=16), delimiter: str = Query("auto", max_length=16),
) -> dict:
    file_path = get_project_file_service().get_file_path(project_id, target_path=path)
    return await preview_file(request, file_path, encoding=encoding, delimiter=delimiter)


@router.get("/{project_id}/files/preview/spreadsheet", summary="Read an editor spreadsheet rectangle")
async def read_project_spreadsheet_page(
    request: Request, project_id: str, path: str, version: str,
    sheet: int = Query(0, ge=0), row: int = Query(0, ge=0, lt=1048576),
    column: int = Query(0, ge=0, lt=16384),
    encoding: str = Query("auto", max_length=16), delimiter: str = Query("auto", max_length=16),
) -> dict:
    file_path = get_project_file_service().get_file_path(project_id, target_path=path)
    validate_asset_version(file_path, version)
    return await preview_file(request, file_path, "spreadsheet", version=version, sheet=sheet, row=row, column=column,
                              encoding=encoding, delimiter=delimiter)

@router.get("/{project_id}/files/preview/word", summary="Read a Word preview chunk")
async def read_project_word_chunk(
    request: Request, project_id: str, path: str, version: str,
    chunk: int = Query(0, ge=0),
) -> dict:
    file_path = get_project_file_service().get_file_path(project_id, target_path=path)
    validate_asset_version(file_path, version)
    return await preview_file(request, file_path, "word", version=version, chunk=chunk)


# Transport-only keepalive, below the gateway's 100-second idle timeout.
# It neither refreshes files nor limits the lifetime of a subscription.
_FILE_EVENTS_HEARTBEAT_SECONDS = 15.0


@router.get(
    "/{project_id}/files",
    response_model=ProjectFileTreeResponse,
    summary="List project files",
)
def list_project_files(
    project_id: str,
    query: str | None = Query(default=None, description="按文件名递归搜索"),
    parent_path: str | None = Query(default=None, description="仅列出该目录下一层"),
) -> ProjectFileTreeResponse:
    service = get_project_file_service()
    tree = service.list_tree_result(project_id, query=query, parent_path=parent_path)
    items = [ProjectFileNodeResponse.from_domain(node) for node in tree.items]
    return ProjectFileTreeResponse(
        project_id=project_id,
        parent_path=parent_path,
        items=items,
    )


@router.get(
    "/{project_id}/files/snapshot",
    response_model=ProjectContentFileSnapshotResponse,
    summary="List project content files",
)
async def list_project_content_files(request: Request, project_id: str):
    root = await asyncio.to_thread(get_project_file_service().get_project_root, project_id)
    return await read_content_snapshot(request, project_id, root)


@router.post('/{project_id}/files/snapshot', response_model=ProjectContentFileSnapshotResponse,
             summary="Refresh selected project content paths")
async def refresh_project_content_files(request: Request, project_id: str, payload: ProjectContentFileScopesRequest):
    if any(Path(path).is_absolute() or '..' in Path(path).parts for path in payload.paths):
        raise BadRequestError('文件路径必须位于项目内。')
    root = await asyncio.to_thread(get_project_file_service().get_project_root, project_id)
    return await read_content_snapshot(request, project_id, root, tuple(sorted(set(payload.paths))))


@router.get(
    "/{project_id}/files/events",
    summary="Watch project file changes",
)
async def watch_project_files(project_id: str) -> StreamingResponse:
    async def event_generator():
        async with aclosing(_project_file_events(project_id)) as events:
            async for payload in events:
                yield _sse_event(payload)

    return EventStreamResponse(
        event_generator(),
        heartbeat_seconds=_FILE_EVENTS_HEARTBEAT_SECONDS,
    )


@router.websocket("/{project_id}/files/events")
async def watch_project_files_socket(websocket: WebSocket, project_id: str) -> None:
    await serve_event_socket(websocket, _project_file_events(project_id))


async def _project_file_events(project_id: str):
    file_changes = get_project_file_service().watch_file_changes(project_id)
    async with aclosing(file_changes):
        async for event in file_changes:
            payload = {"kind": event.kind}
            if event.kind == "changed":
                payload["paths"] = event.paths
            yield payload


@router.post(
    "/{project_id}/files",
    response_model=ProjectFileNodeResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a file or folder in project",
)
def create_project_file(project_id: str, payload: ProjectFileCreateRequest) -> ProjectFileNodeResponse:
    service = get_project_file_service()
    node = service.create_entry(
        project_id,
        parent_path=payload.parent_path,
        kind=payload.kind,
        name=payload.name,
    )
    return ProjectFileNodeResponse.from_domain(node)


@router.patch(
    "/{project_id}/files",
    response_model=ProjectFileNodeResponse,
    summary="Rename a project file or folder",
)
def rename_project_file(
    project_id: str,
    payload: ProjectFileRenameRequest,
) -> ProjectFileNodeResponse:
    service = get_project_file_service()
    node = service.rename_entry(
        project_id,
        target_path=payload.path,
        name=payload.name,
    )
    return ProjectFileNodeResponse.from_domain(node)


@router.delete(
    "/{project_id}/files",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a project file or folder",
)
def delete_project_file(
    project_id: str,
    path: str = Query(..., description="要删除的文件或文件夹的路径"),
) -> Response:
    service = get_project_file_service()
    service.delete_entry(project_id, target_path=path)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{project_id}/files/move",
    response_model=ProjectFileNodeResponse,
    summary="Move a project file or folder",
)
def move_project_file(
    project_id: str,
    payload: ProjectFileMoveRequest,
) -> ProjectFileNodeResponse:
    service = get_project_file_service()
    node = service.move_entry(
        project_id,
        target_path=payload.path,
        target_parent_path=payload.target_parent_path,
    )
    return ProjectFileNodeResponse.from_domain(node)


@router.post(
    "/{project_id}/files/copy",
    response_model=ProjectFileNodeResponse,
    summary="Copy a project file or folder",
)
def copy_project_file(
    project_id: str,
    payload: ProjectFileCopyRequest,
) -> ProjectFileNodeResponse:
    service = get_project_file_service()
    node = service.copy_entry(
        project_id,
        target_path=payload.path,
        target_parent_path=payload.target_parent_path,
    )
    return ProjectFileNodeResponse.from_domain(node)


@router.post(
    "/{project_id}/files/reveal",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Reveal a project file or folder in file explorer",
)
def reveal_project_file(
    project_id: str,
    payload: ProjectFileRevealRequest,
) -> Response:
    service = get_project_file_service()
    service.reveal_entry(project_id, target_path=payload.path)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{project_id}/files/open-external",
    response_model=ProjectFileOpenExternalResponse,
    summary="Open a project file with local Office/WPS or the default application",
)
def open_project_file_external(
    project_id: str,
    payload: ProjectFileOpenExternalRequest,
) -> ProjectFileOpenExternalResponse:
    service = get_project_file_service()
    result = service.open_entry_external(project_id, target_path=payload.path)
    return ProjectFileOpenExternalResponse(
        project_id=project_id,
        path=payload.path,
        app_name=result.app_name,
        used_default_app=result.used_default_app,
    )


@router.get(
    "/{project_id}/files/content",
    response_model=ProjectFileContentResponse,
    summary="Read a project file's content",
)
def read_project_file_content(
    project_id: str,
    path: str = Query(..., description="文件路径"),
) -> ProjectFileContentResponse:
    service = get_project_file_service()
    content, mtime_ms = service.read_editor_text_file(project_id, target_path=path)
    return ProjectFileContentResponse(project_id=project_id, path=path, content=content, mtime_ms=mtime_ms)


@router.get(
    "/{project_id}/files/asset",
    summary="Read a project media asset",
)
def read_project_file_asset(
    project_id: str,
    path: str = Query(..., description="媒体文件路径"),
    preview_version: str | None = Query(default=None),
    download: bool = False,
) -> FileResponse:
    service = get_project_file_service()
    file_path = service.get_file_path(project_id, target_path=path)
    validate_asset_version(file_path, preview_version)
    media_type = "application/octet-stream" if download else _asset_media_type(file_path)
    return FileResponse(
        file_path,
        media_type=media_type,
        filename=file_path.name if download else None,
        headers={"Cache-Control": "no-store"},
    )


@router.put(
    "/{project_id}/files/content",
    response_model=ProjectFileNodeResponse,
    summary="Write content to a project file",
)
def save_project_file_content(
    project_id: str,
    path: str = Query(..., description="文件路径"),
    payload: ProjectFileContentSaveRequest = ...,  # type: ignore
) -> ProjectFileNodeResponse:
    service = get_project_file_service()
    node = service.write_text_file(
        project_id,
        target_path=path,
        content=payload.content,
        expected_mtime_ms=payload.expected_mtime_ms,
    )
    return ProjectFileNodeResponse.from_domain(node)


@router.post(
    "/{project_id}/files/markdown-to-docx",
    response_model=ProjectMarkdownToDocxResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Generate a Word document from current Markdown content",
)
def generate_project_markdown_docx(
    project_id: str,
    payload: ProjectMarkdownToDocxRequest,
) -> ProjectMarkdownToDocxResponse:
    service = get_project_file_service()
    node, warnings = service.convert_markdown_content_to_docx(
        project_id,
        target_path=payload.path,
        content=payload.content,
        page_orientation=payload.page_orientation,
        page_size=payload.page_size,
    )
    return ProjectMarkdownToDocxResponse(
        project_id=project_id,
        source_path=payload.path,
        output_path=node.path,
        node=ProjectFileNodeResponse.from_domain(node),
        warnings=list(warnings),
    )


@router.post(
    "/{project_id}/uploads/images",
    response_model=ProjectImageUploadResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Save a pasted image in project uploads",
)
def upload_project_image(
    project_id: str,
    payload: ProjectImageUploadRequest,
) -> ProjectImageUploadResponse:
    service = get_project_file_service()
    node, mime_type, size_bytes = service.save_uploaded_image(
        project_id,
        filename=payload.filename,
        mime_type=payload.mime_type,
        data_base64=payload.data_base64,
    )
    return ProjectImageUploadResponse(
        project_id=project_id,
        path=node.path,
        mime_type=mime_type,
        size_bytes=size_bytes,
        node=ProjectFileNodeResponse.from_domain(node),
    )


@router.post(
    "/{project_id}/uploads/files",
    response_model=ProjectUserFileUploadResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Save a dropped file in project uploads",
)
def upload_project_user_file(
    project_id: str,
    payload: ProjectUserFileUploadRequest,
) -> ProjectUserFileUploadResponse:
    service = get_project_file_service()
    node, original_filename, mime_type, size_bytes = service.save_uploaded_file(
        project_id,
        filename=payload.filename,
        mime_type=payload.mime_type,
        data_base64=payload.data_base64,
    )
    return ProjectUserFileUploadResponse(
        project_id=project_id,
        path=node.path,
        original_filename=original_filename,
        mime_type=mime_type,
        size_bytes=size_bytes,
        node=ProjectFileNodeResponse.from_domain(node),
    )


def _sse_event(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"




@router.put("/{project_id}/files/content-batch", response_model=list[ProjectFileNodeResponse])
def save_text_file_batch(project_id: str, payload: TextFilesSaveRequest) -> list[ProjectFileNodeResponse]:
    nodes = get_project_file_service().write_text_files(project_id, payload.updates())
    return [ProjectFileNodeResponse.from_domain(node) for node in nodes]
