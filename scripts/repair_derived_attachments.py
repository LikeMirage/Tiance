"""Explicit, offline repair of inherited image snapshots; dry-run by default.

No schema migration, model requests, task retries or deletion of failed history.
Only an ancestor's verified attachment may be restored into a derived session.
"""
from __future__ import annotations

import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import sys
from threading import Event
from uuid import uuid4

REPOSITORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY / "1_PythonServer"))
from app.repositories.project.conversation_attachment_files import inherit_attachment, plain_stat
from app.repositories.project.conversation_attachment_repair import plan_repairs as find_repairs


def verify_file(path: Path, record: dict) -> None:
    digest = sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    if path.stat().st_size != record["size_bytes"] or digest.hexdigest() != record["sha256"]:
        raise ValueError(f"Attachment integrity check failed: {path}")


def plan_repairs(connection: sqlite3.Connection, workspace: Path) -> list[dict]:
    if connection.execute("SELECT 1 FROM conversation_runs WHERE status = 'running' LIMIT 1").fetchone():
        raise RuntimeError("Project has running tasks; stop them before repairing attachments.")
    return [{"session_id": item.session, "source_session_id": item.ancestor, "record": item.record,
             "source": item.source, "target": item.target, "add_record": item.add_record}
            for item in find_repairs(connection, workspace, Event())]


def repair(project: Path, *, apply: bool = False) -> dict:
    workspace = project.resolve() / ".Tiance"
    database = workspace / "tiance.db"
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=5) as reader:
        reader.execute("PRAGMA query_only=ON")
        version = reader.execute("PRAGMA data_version").fetchone()[0]
        plan = plan_repairs(reader, workspace)
        summary = {"sessions": len({p["session_id"] for p in plan}), "attachments": len(plan),
            "new_records": sum(p["add_record"] for p in plan),
            "copy_bytes": sum(p["record"]["size_bytes"] for p in plan if not p["target"].exists()),
            "applied": False}
        if not apply or not plan:
            return summary
        backup_dir = workspace / "repair-backups" / (datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid4().hex[:8])
        backup_dir.mkdir(parents=True)
        backup = backup_dir / "tiance.db"
        with sqlite3.connect(backup) as saved:
            reader.backup(saved)
        created_files = []
        try:
            for item in plan:
                target = item["target"]
                for directory in reversed(target.parents[1:6]):
                    plain_stat(directory, directory=True)
                target.parent.mkdir(exist_ok=True)
                plain_stat(target.parent, directory=True)
                if not target.exists():
                    inherit_attachment(item["source"], target)
                    created_files.append(target)
                verify_file(target, item["record"])
            with sqlite3.connect(database, timeout=5) as writer:
                writer.execute("BEGIN IMMEDIATE")
                if reader.execute("PRAGMA data_version").fetchone()[0] != version:
                    raise RuntimeError("Project changed during repair; database was not modified. Retry when idle.")
                if writer.execute("SELECT 1 FROM conversation_runs WHERE status = 'running' LIMIT 1").fetchone():
                    raise RuntimeError("A task started during repair; database was not modified.")
                for item in plan:
                    if item["add_record"]:
                        ordinal = writer.execute(
                            "SELECT COALESCE(MAX(ordinal), -1) + 1 FROM conversation_session_events WHERE session_id = ? AND kind = 'attachments'",
                            (item["session_id"],),
                        ).fetchone()[0]
                        writer.execute("INSERT INTO conversation_session_events VALUES (?, 'attachments', ?, ?)",
                            (item["session_id"], ordinal, json.dumps(item["record"], ensure_ascii=False)))
                writer.commit()
        except BaseException:
            for path in reversed(created_files):
                path.unlink(missing_ok=True)
            raise
        summary.update(applied=True, backup=str(backup))
        report = {**summary, "restored": [{"session_id": p["session_id"],
            "source_session_id": p["source_session_id"], "attachment_id": p["record"]["attachment_id"]} for p in plan]}
        (backup_dir / "repair.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print(json.dumps(repair(args.project, apply=args.apply), ensure_ascii=False, indent=2))
