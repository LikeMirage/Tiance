"""Attach archive actions to an existing, authorized file source."""
from contextlib import contextmanager
from pathlib import Path
import tempfile
from threading import BoundedSemaphore
from typing import Literal
import zipfile

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.services.file_preview.inspection import inspect_image

from app.core.errors import AppError, BadRequestError
from app.services import archives
from app.services.file_preview.policy import MIB

_slots = BoundedSemaphore(3)
_media = {".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
          ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp"}


class TemporaryMemberResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            Path(self.path).unlink(missing_ok=True)


class ExtractSelection(BaseModel):
    folder_name: str = Field(min_length=1, max_length=180)
    members: list[str] | None = Field(default=None, max_length=5000)


@contextmanager
def _operation():
    if not _slots.acquire(timeout=3):
        raise AppError("其他压缩包任务正在运行，请稍后再试。", status_code=429)
    try:
        yield
    except (ValueError, OSError, zipfile.BadZipFile) as exc:
        raise BadRequestError(str(exc)) from exc
    finally:
        _slots.release()


def sibling_name(value: str):
    name = archives.checked_name(value)
    if "/" in name or name.startswith("."):
        raise BadRequestError("请输入同级新文件或文件夹的名称。")
    return name


def add_archive_preview(router: APIRouter, prefix: str, resolve_file):
    @router.get(prefix + "/archive")
    def list_archive(path: Path = Depends(resolve_file), version: str | None = None, folder: str = "",
                     query: str = Query("", max_length=512), offset: int = Query(0, ge=0),
                     limit: int = Query(200, ge=1, le=500), sort: Literal["name", "size", "modified"] = "name",
                     descending: bool = False):
        with _operation():
            return archives.directory_page(path, folder=folder, query=query, offset=offset, limit=limit,
                                          version=version, sort=sort, descending=descending)

    @router.get(prefix + "/archive/member")
    def member(name: str, version: str, download: bool = False, path: Path = Depends(resolve_file)):
        with _operation():
            with tempfile.NamedTemporaryFile(prefix="tiance-member-", delete=False) as output:
                temporary = Path(output.name)
                try:
                    archives.read_member(path, name, output, limit=archives.MAX_EXTRACT if download else 48 * MIB,
                                         version=version)
                    media_type = _media.get(Path(name).suffix.lower(), "application/octet-stream")
                    if not download and media_type.startswith("image/"):
                        output.seek(0)
                        inspect_image(output)
                except BaseException:
                    output.close()
                    temporary.unlink(missing_ok=True)
                    raise
            return TemporaryMemberResponse(
                temporary, media_type=media_type, filename=Path(name).name,
                content_disposition_type="attachment" if download else "inline",
                headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                         "Content-Security-Policy": "sandbox; default-src 'none'"},
            )

    @router.post(prefix + "/archive/test")
    def verify(version: str, path: Path = Depends(resolve_file)):
        with _operation():
            return archives.test_archive(path, version=version)

    @router.post(prefix + "/archive/repack")
    def repack(selection: ExtractSelection, version: str, path: Path = Depends(resolve_file)):
        with _operation():
            name = sibling_name(selection.folder_name)
            return archives.repack_archive(path, path.parent / name, members=selection.members, version=version)

    @router.post(prefix + "/archive/extract")
    def extract(selection: ExtractSelection, version: str, path: Path = Depends(resolve_file)):
        with _operation():
            name = sibling_name(selection.folder_name)
            return archives.extract_archive(path, path.parent / name, members=selection.members, version=version)
