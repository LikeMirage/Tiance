"""Run attachment maintenance after startup and when projects are imported."""
from __future__ import annotations

import asyncio
import hashlib
import logging
from pathlib import Path
from threading import Event

from app.infra.workspace_catalog_changes import workspace_catalog_changes
from app.repositories.project.conversation_attachment_files import plain_stat
from app.repositories.project.conversation_attachment_optimization import optimize_attachments
from app.repositories.project.conversation_attachment_repair import repair_inherited_attachments
from app.repositories.project.conversation_database import database_path_from_workspace
from app.repositories.project.project_repository import get_project_repository

logger = logging.getLogger(__name__)
_START_DELAY = 5.0
_RETRY_DELAY = 300.0


def _completion_marker(workspace: Path, cache: Path) -> Path:
    # A copied/imported project needs its own pass even at a previously used path.
    database = database_path_from_workspace(workspace)
    sessions = workspace / "conversations" / "sessions"
    identity = [str(workspace.absolute())]
    for path in (workspace.parent, workspace, database, sessions.parent, sessions):
        info = plain_stat(path, directory=path != database)
        identity.append((info.st_dev, info.st_ino, getattr(info, "st_birthtime_ns", None)))
    key = hashlib.sha256(repr(identity).encode("utf-8")).hexdigest()
    # v1 only merged existing copies. v2 also restores missing inherited references.
    return cache / "attachment-links-v2" / f"{key}.done"


def optimize_project(workspace: Path, cache: Path, stop: Event) -> bool:
    """Return whether to retry. A marker is advisory; losing the cache is harmless."""
    try:
        marker = _completion_marker(workspace, cache)
    except (FileNotFoundError, ValueError):
        return False
    if marker.is_file() or stop.is_set():
        return False
    repair = repair_inherited_attachments(workspace, stop)
    if stop.is_set():
        return False
    if repair.repaired or repair.skipped or repair.pending:
        logger.info("Inherited attachment repair restored=%d skipped=%d pending=%d",
                    repair.repaired, repair.skipped, repair.pending)
    if repair.pending:
        return True
    result = optimize_attachments(workspace, stop=stop)
    if result.interrupted or result.unsupported or stop.is_set():
        return False
    logger.info("Attachment optimization linked=%d existing=%d skipped=%d pending=%d",
                result.linked, result.already_linked, result.skipped, result.pending)
    if result.pending:
        return True
    if marker == _completion_marker(workspace, cache):
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
    return False


def _optimize_catalog(cache: Path, stop: Event) -> bool:
    retry = False
    for project in get_project_repository().list_projects():
        if stop.is_set():
            break
        try:
            workspace = Path(project.root_path) / ".Tiance"
            if optimize_project(workspace, cache, stop):
                retry = True
        except Exception:
            logger.exception("Attachment optimization deferred for project %s", project.project_id)
            retry = True
    return retry


async def watch_attachment_optimization(cache: Path) -> None:
    stop = Event()
    try:
        async with workspace_catalog_changes.subscribe() as changes:
            await asyncio.sleep(_START_DELAY)
            loop = asyncio.get_running_loop()
            while True:
                revision = workspace_catalog_changes.catalog_revision
                try:
                    retry = await asyncio.to_thread(_optimize_catalog, cache, stop)
                except Exception:
                    logger.exception("Attachment optimization could not read the project catalog")
                    retry = True
                deadline = loop.time() + _RETRY_DELAY if retry else None
                # Drafts, chat updates and selection changes need no new scan.
                try:
                    async with asyncio.timeout_at(deadline):
                        while revision == workspace_catalog_changes.catalog_revision:
                            await changes.get()
                except TimeoutError:
                    pass
    finally:
        stop.set()
