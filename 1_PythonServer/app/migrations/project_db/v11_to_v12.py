"""Preserve local message identity. Recover only demonstrable direct inheritance."""
from graphlib import TopologicalSorter
from json import loads
import logging
import sqlite3

from app.repositories.project.conversation_message_storage import (
    BODY_TABLE, SHARED_SCHEMA, encode, inherited_entry,
)


def upgrade(db: sqlite3.Connection) -> None:
    # A database already carrying the layout may have an earlier version marker
    # (e.g. restoring old settings). Never rename the compatibility view.
    if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_messages'").fetchone():
        db.execute(BODY_TABLE)
        db.execute("ALTER TABLE conversation_messages RENAME TO conversation_message_entries")
        db.execute("ALTER TABLE conversation_message_entries ADD COLUMN content_id INTEGER "
                   "REFERENCES conversation_message_bodies(content_id)")
        for statement in SHARED_SCHEMA:
            db.execute(statement)
    elif not db.execute("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='conversation_messages'").fetchone():
        raise RuntimeError("Cannot determine the conversation message layout.")

    graph = db.execute("SELECT value_json FROM conversation_meta WHERE key='branch_graph'").fetchone()
    if graph:
        branches = {
            node["session_id"]: node for node in loads(graph[0])["nodes"]
            if not node.get("deleted_at") and node.get("history_mode") in ("copy", "fork")
        }
        # An inherited source must itself have been linked before its descendants.
        order = TopologicalSorter()
        for child, node in branches.items():
            parent = node.get("parent_session_id")
            order.add(child, *([parent] if parent in branches else []))
        for child in order.static_order():
            _upgrade_branch(db, child, branches[child])
    db.execute("UPDATE conversation_schema SET version=12 WHERE version=11")


def _source_prefix(db: sqlite3.Connection, node: dict) -> dict[str, str]:
    parent, anchor = node.get("parent_session_id"), node.get("source_message_id")
    if not parent or not anchor:
        # A reparented branch has no trustworthy boundary in its new parent.
        return {}
    boundary = db.execute(
        "SELECT ordinal FROM conversation_message_entries WHERE session_id=? AND message_id=?", (parent, anchor),
    ).fetchone()
    if boundary is None:
        return {}
    stop = boundary[0] + int(node["history_mode"] == "copy")
    sources = {}
    for mid, origin in db.execute(
        """SELECT message_id, json_extract(payload_json,'$.origin_message_id')
           FROM conversation_message_entries WHERE session_id=? AND ordinal<? ORDER BY ordinal""",
        (parent, stop),
    ):
        origin = origin or mid
        if origin in sources:
            raise RuntimeError(f"Ambiguous inherited message in session {parent}.")
        sources[origin] = mid
    return sources


def _upgrade_branch(db: sqlite3.Connection, child: str, node: dict) -> None:
    sources = _source_prefix(db, node)
    # Work from a stable list of identities; promotion can relocate database rows.
    rows = db.execute(
        """SELECT message_id, json_extract(payload_json,'$.origin_message_id') FROM conversation_message_entries
           WHERE session_id=? ORDER BY ordinal""", (child,),
    ).fetchall()
    aliases = {}
    for mid, origin in rows:
        if not origin or origin == mid:
            continue
        source = sources.get(origin)
        raw, = db.execute(
            "SELECT payload_json FROM conversation_messages WHERE session_id=? AND message_id=?", (child, mid),
        ).fetchone()
        message = loads(raw)
        original = message.get("continuation_of")
        if original and message.get("message_source") == "output_limit":
            local = aliases.get(original)
            if local is None:
                logging.getLogger(__name__).warning("Unresolved legacy continuation in %s/%s; preserving it", child, mid)
            else:
                message["continuation_of"] = local
        if message.get("role") == "user":
            for key in (origin, source, mid):
                if key:
                    if key in aliases and aliases[key] != mid:
                        raise RuntimeError(f"Ambiguous continuation in session {child}.")
                    aliases[key] = mid
        if source is None:
            if original != message.get("continuation_of"):
                db.execute("UPDATE conversation_message_entries SET payload_json=? WHERE session_id=? AND message_id=?",
                           (encode(message), child, mid))
            continue
        meta, content_id = inherited_entry(db, node["parent_session_id"], source, message)
        db.execute("UPDATE conversation_message_entries SET payload_json=?, content_id=? "
                   "WHERE session_id=? AND message_id=?", (meta, content_id, child, mid))
        restored, = db.execute(
            "SELECT payload_json FROM conversation_messages WHERE session_id=? AND message_id=?", (child, mid),
        ).fetchone()
        if encode(loads(restored)) != encode(message):
            raise RuntimeError(f"Inherited message changed during migration: {child}/{mid}.")
