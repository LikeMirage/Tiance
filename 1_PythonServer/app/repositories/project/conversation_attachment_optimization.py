"""One-time storage optimization of existing immutable session attachments."""
from __future__ import annotations

import errno
import json
import os
import re
import sqlite3
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from threading import Event

from app.infra.projects.workspace_lifecycle import workspace_access
from app.repositories.project.conversation_attachment_files import (
    attachment_snapshot as _snapshot,
    managed_attachment_name,
    matches_digest as _matches,
    plain_stat,
    unchanged as _unchanged,
)
from app.repositories.project.conversation_database import database_path_from_workspace, session_file_maintenance


@dataclass(slots=True)
class OptimizationResult:
    linked: int = 0
    already_linked: int = 0
    reclaimed_bytes: int = 0
    skipped: int = 0
    pending: int = 0
    interrupted: bool = False
    unsupported: bool = False


def _groups(database: Path, stop: Event, result: OptimizationResult) -> dict[tuple[str, int, str], list[Path]]:
    # Read only the attachment index. Don't initialize/upgrade unopened databases,
    # hold a SQLite snapshot during hashing, or follow user-supplied source paths.
    groups = defaultdict(list)
    query = """
        SELECT e.session_id, e.payload_json FROM conversation_session_events e
        JOIN conversation_sessions s ON s.session_id = e.session_id
        WHERE e.kind = 'attachments' ORDER BY e.session_id, e.ordinal
    """
    previous = None
    seen = set()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1)) as connection:
        for session_id, raw in connection.execute(query):
            if stop.is_set():
                result.interrupted = True
                break
            if previous != session_id:
                previous = session_id
                seen.clear()
            try:
                record = json.loads(raw)
                attachment_id = record["attachment_id"]
                if not isinstance(attachment_id, str) or attachment_id in seen:
                    continue
                # Match the first record used by ConversationAttachmentRepository.read.
                seen.add(attachment_id)
                name, size, digest = record["stored_name"], record["size_bytes"], record["sha256"]
                if (not re.fullmatch(r"[A-Za-z0-9_-]+", session_id)
                        or not managed_attachment_name(attachment_id, name)
                        or type(size) is not int or size < 0
                        or not re.fullmatch(r"[a-f0-9]{64}", digest)):
                    result.skipped += 1
                    continue
            except (KeyError, TypeError, ValueError):
                result.skipped += 1
                continue
            path = database.parent / "conversations" / "sessions" / session_id / "attachments" / name
            groups[attachment_id, size, digest].append(path)
    return groups


def _replace_copy(workspace: Path, source: Path, original: os.stat_result,
                  target: Path, duplicate: os.stat_result) -> None:
    # Only the short recheck and swap are serialized with normal session writers.
    # A crash before replace leaves the old path intact and a reusable link.
    temporary = target.with_name(f".{target.name}.tiance-link-tmp")
    with session_file_maintenance(workspace):
        if not _unchanged(original, _snapshot(source)) or not _unchanged(duplicate, _snapshot(target)):
            raise OSError("Attachment changed during optimization")
        try:
            os.link(source, temporary)
        except FileExistsError:
            if not _unchanged(original, plain_stat(temporary)):
                raise
        try:
            if not _unchanged(original, plain_stat(temporary)) or not _unchanged(duplicate, plain_stat(target)):
                raise OSError("Attachment changed before replacement")
            os.replace(temporary, target)
        finally:
            try:
                if os.path.samestat(original, plain_stat(temporary)):
                    temporary.unlink()
            except FileNotFoundError:
                pass


def optimize_attachments(workspace: Path, *, stop: Event | None = None) -> OptimizationResult:
    """Only coalesce equal, verified snapshots within a single project.

    Completed swaps are the durable per-file checkpoint. On resume, matching
    filesystem identities skip both hashing and replacement.
    """
    result = OptimizationResult()
    background = stop is not None
    stop = stop or Event()
    workspace = workspace.absolute()
    database = database_path_from_workspace(workspace)
    with workspace_access(workspace):
        plain_stat(workspace.parent, directory=True)
        plain_stat(workspace, directory=True)
        plain_stat(database)
        groups = _groups(database, stop, result)

    processed = 0
    for (_, size, digest), paths in groups.items():
        if len(paths) < 2:
            continue
        source = None
        verified = False
        for path in paths:
            processed += 1
            if stop.is_set() or (background and processed % 16 == 0 and stop.wait(0.01)):
                result.interrupted = True
                return result
            try:
                try:
                    info = _snapshot(path)
                except FileNotFoundError:
                    result.skipped += 1
                    continue
                if info.st_size != size:
                    result.skipped += 1
                    continue
                if source is None:
                    source, original = path, info
                    continue
                if os.path.samestat(original, info):
                    result.already_linked += 1
                    continue
                if not verified:
                    verified = _matches(source, original, digest, stop)
                    if not verified:
                        result.skipped += 1
                        source, original = path, info
                        continue
                if not _matches(path, info, digest, stop):
                    result.skipped += 1
                    continue
                if stop.is_set():
                    result.interrupted = True
                    return result
                try:
                    _replace_copy(workspace, source, original, path, info)
                except OSError as exc:
                    if exc.errno != errno.EMLINK and getattr(exc, "winerror", None) != 1142:
                        raise
                    # The verified target can anchor the next set of links.
                    source, original = path, info
                    continue
                result.linked += 1
                if info.st_nlink == 1:
                    result.reclaimed_bytes += size
            except ValueError:
                result.skipped += 1
            except FileNotFoundError:
                # A session disappeared after indexing. Other copies can still
                # be coalesced even when the original donor no longer exists.
                source, verified = None, False
                result.pending += 1
            except NotImplementedError:
                result.unsupported = True
                return result
            except OSError as exc:
                if exc.errno in (errno.ENOSYS, errno.ENOTSUP, errno.EROFS) or getattr(exc, "winerror", None) in (1, 50):
                    result.unsupported = True
                    return result
                result.pending += 1
    result.interrupted = stop.is_set()
    return result
