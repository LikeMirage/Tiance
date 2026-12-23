"""Backfill missing inherited attachments, without rewriting chat history."""
from __future__ import annotations

import json
import os
import re
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from threading import Event

from app.core.errors import AppError
from app.infra.projects.workspace_lifecycle import workspace_access
from app.repositories.project.conversation_attachment_files import (
    attachment_snapshot, inherit_attachment, managed_attachment_name, matches_digest, plain_stat, unchanged,
)
from app.repositories.project.conversation_attachment_repository import referenced_attachment_ids
from app.repositories.project.conversation_branch_store import HISTORY_MODE_COPY, HISTORY_MODE_FORK
from app.repositories.project.conversation_database import (
    append_event, connection_for_path, database_path_from_workspace, session_file_maintenance,
)
from app.repositories.project.conversation_schema import validate_current_schema
from app.repositories.project.conversation_serialization import _message_from_payload


@dataclass(slots=True)
class RepairResult:
    repaired: int = 0
    skipped: int = 0
    pending: int = 0


@dataclass(frozen=True, slots=True)
class Repair:
    session: str
    message_id: str
    ancestor: str
    record: dict
    add_record: bool
    source: Path
    target: Path
    original: os.stat_result
    existing: os.stat_result | None


def _parents(db: sqlite3.Connection) -> dict[str, str]:
    row = db.execute("SELECT value_json FROM conversation_meta WHERE key='branch_graph'").fetchone()
    if not row:
        return {}
    return {n["session_id"]: n["parent_session_id"] for n in json.loads(row[0])["nodes"]
            if n.get("history_mode") in (HISTORY_MODE_COPY, HISTORY_MODE_FORK)
            and n.get("parent_session_id") and not n.get("deleted_at")}


def _ancestors(parents: dict[str, str], session: str):
    seen = {session}
    while (parent := parents.get(session)) and parent not in seen:
        yield parent
        seen.add(parent)
        session = parent


def _records(db: sqlite3.Connection, session: str) -> dict[str, dict]:
    records = {}
    for raw, in db.execute(
        "SELECT payload_json FROM conversation_session_events "
        "WHERE session_id=? AND kind='attachments' ORDER BY ordinal", (session,)
    ):
        record = json.loads(raw)
        if isinstance(record, dict) and isinstance(record.get("attachment_id"), str):
            records.setdefault(record["attachment_id"], record)
    return records


def _path(workspace: Path, session: str, record: dict) -> Path:
    name = record["stored_name"]
    if (not re.fullmatch(r"[A-Za-z0-9_-]+", session)
            or not managed_attachment_name(record["attachment_id"], name)):
        raise ValueError("Unsafe attachment path")
    return workspace / "conversations" / "sessions" / session / "attachments" / name


def _verified(path: Path, record: dict, stop: Event) -> os.stat_result:
    info = attachment_snapshot(path)
    if info.st_size != record["size_bytes"] or not matches_digest(path, info, record["sha256"], stop):
        raise ValueError(f"Attachment integrity check failed: {path.name}")
    return info


def _message_ids(raw: str) -> set[str]:
    return referenced_attachment_ids((_message_from_payload(json.loads(raw)),))


def plan_repairs(db: sqlite3.Connection, workspace: Path, stop: Event,
                 result: RepairResult | None = None) -> list[Repair]:
    """Strict for the offline tool. In the worker, isolate unrepairable references."""
    parents = _parents(db)
    plan = []
    for session in parents:
        if stop.is_set():
            return []
        # Limit JSON decoding to possible references. Text search alone never authorizes a link.
        needed = {}
        for mid, raw in db.execute(
            "SELECT message_id, payload_json FROM conversation_messages "
            "WHERE session_id=? AND instr(payload_json, 'att_')>0", (session,)
        ):
            if stop.is_set():
                return []
            try:
                for aid in _message_ids(raw):
                    needed.setdefault(aid, mid)
            except (AppError, ValueError, TypeError, KeyError):
                if result is None:
                    raise
                result.skipped += 1
        if not needed:
            continue
        records = _records(db, session)
        donors = {}
        for aid, mid in needed.items():
            if stop.is_set():
                return []
            try:
                current = records.get(aid)
                if current and _path(workspace, session, current).is_file():
                    continue
                for ancestor in _ancestors(parents, session):
                    if ancestor not in donors:
                        donors[ancestor] = _records(db, ancestor)
                    record = donors[ancestor].get(aid)
                    if record is None:
                        continue
                    if current and current != record:
                        raise ValueError("Conflicting attachment metadata")
                    source = _path(workspace, ancestor, record)
                    if not source.is_file():
                        continue
                    original = _verified(source, record, stop)
                    target = _path(workspace, session, record)
                    existing = _verified(target, record, stop) if target.exists() else None
                    plan.append(Repair(session, mid, ancestor, record, current is None,
                                       source, target, original, existing))
                    break
                else:
                    raise ValueError(f"No verified ancestor attachment for {session}: {aid}")
            except (ValueError, KeyError, TypeError, OSError) as exc:
                if result is None:
                    raise
                if isinstance(exc, OSError):
                    result.pending += 1
                else:
                    result.skipped += 1
    return plan


def _restore(db: sqlite3.Connection, item: Repair, stop: Event) -> None:
    # Revalidate after the read-only scan under the same write lock as session deletion.
    aid = item.record["attachment_id"]
    row = db.execute("SELECT payload_json FROM conversation_messages WHERE session_id=? AND message_id=?",
                     (item.session, item.message_id)).fetchone()
    if (not row or aid not in _message_ids(row[0]) or item.ancestor not in _ancestors(_parents(db), item.session)
            or _records(db, item.ancestor).get(aid) != item.record
            or _records(db, item.session).get(aid) != (None if item.add_record else item.record)
            or not unchanged(item.original, attachment_snapshot(item.source))):
        raise OSError("Attachment or branch changed during repair")
    if db.execute("SELECT 1 FROM conversation_runs WHERE session_id=? AND status='running' LIMIT 1",
                  (item.session,)).fetchone():
        raise OSError("Target session is busy")
    if item.existing is None:
        for directory in reversed(item.target.parents[1:6]):
            plain_stat(directory, directory=True)
        item.target.parent.mkdir(exist_ok=True)
        plain_stat(item.target.parent, directory=True)
        inherit_attachment(item.source, item.target)
        if not unchanged(item.original, attachment_snapshot(item.target)):
            _verified(item.target, item.record, stop)  # copy fallback
    elif not unchanged(item.existing, attachment_snapshot(item.target)):
        raise OSError("Existing attachment changed during repair")
    if item.add_record:
        # A crash before commit leaves a verified file that the next scan can register.
        append_event(item.target.parent.parent, "attachments", item.record)


def repair_inherited_attachments(workspace: Path, stop: Event) -> RepairResult:
    result = RepairResult()
    workspace = workspace.absolute()
    database = database_path_from_workspace(workspace)
    with workspace_access(workspace):
        plain_stat(workspace.parent, directory=True)
        plain_stat(workspace, directory=True)
        original_db = plain_stat(database)
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            validate_current_schema(db)
            plan = plan_repairs(db, workspace, stop, result)
    for item in plan:
        if stop.is_set():
            break
        try:
            with session_file_maintenance(workspace):
                if not os.path.samestat(original_db, plain_stat(database)):
                    raise OSError("Project changed during repair")
                with connection_for_path(database) as db:
                    _restore(db, item, stop)
            result.repaired += 1
        except (OSError, sqlite3.OperationalError):
            result.pending += 1
        except (AppError, ValueError, TypeError, KeyError):
            result.skipped += 1
    return result
