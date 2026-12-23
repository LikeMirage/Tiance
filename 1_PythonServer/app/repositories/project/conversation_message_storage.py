"""Project-local message bodies. Only an explicit inherited edge can create a reference."""
from __future__ import annotations

from json import dumps, loads
import sqlite3
from typing import Any


# Keep the positions of the original keys in the metadata. SQLite json_replace
# ignores absent fields, preserves key order and handles arrays/objects as JSON.
CONTENT_FIELDS = ("content", "thinking_content", "tool_calls", "content_parts", "protocol_continuation")
_REPLACEMENTS = ", ".join(f"'$.{key}', b.body_json -> '$.{key}'" for key in CONTENT_FIELDS)
BODY_TABLE = """CREATE TABLE conversation_message_bodies (
    content_id INTEGER PRIMARY KEY,
    body_json TEXT NOT NULL CHECK(json_valid(body_json))
)"""
ENTRY_TABLE = """CREATE TABLE conversation_message_entries (
    session_id TEXT NOT NULL REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    content_id INTEGER REFERENCES conversation_message_bodies(content_id),
    PRIMARY KEY(session_id, ordinal),
    UNIQUE(session_id, message_id)
)"""
SHARED_SCHEMA = (
    """CREATE INDEX idx_conversation_message_body ON conversation_message_entries(content_id)
       WHERE content_id IS NOT NULL""",
    f"""CREATE VIEW conversation_messages AS
        SELECT e.session_id, e.ordinal, e.message_id,
            CASE WHEN e.content_id IS NULL THEN e.payload_json
                 WHEN b.content_id IS NULL THEN json('missing inherited message content')
                 ELSE json_replace(e.payload_json, {_REPLACEMENTS}) END AS payload_json
        FROM conversation_message_entries e
        LEFT JOIN conversation_message_bodies b ON b.content_id=e.content_id""",
    """CREATE TRIGGER immutable_message_body BEFORE UPDATE ON conversation_message_bodies
       BEGIN SELECT RAISE(ABORT,'Inherited message bodies are immutable'); END""",
    *(
        f"""CREATE TRIGGER collect_message_body_{name} AFTER {event} ON conversation_message_entries
            WHEN OLD.content_id IS NOT NULL {guard}
            BEGIN
                DELETE FROM conversation_message_bodies WHERE content_id=OLD.content_id
                AND NOT EXISTS (SELECT 1 FROM conversation_message_entries WHERE content_id=OLD.content_id);
            END"""
        for name, event, guard in (
            ("delete", "DELETE", ""),
            ("detach", "UPDATE OF content_id", "AND OLD.content_id IS NOT NEW.content_id"),
        )
    ),
)


def encode(value: Any) -> str:
    return dumps(value, ensure_ascii=False, separators=(",", ":"))


def _parts(payload: dict) -> tuple[str, str]:
    body = {key: payload[key] for key in CONTENT_FIELDS if key in payload}
    return encode({k: None if k in body else v for k, v in payload.items()}), encode(body)


def _require_body(db: sqlite3.Connection, content_id: int) -> str:
    row = db.execute("SELECT body_json FROM conversation_message_bodies WHERE content_id=?", (content_id,)).fetchone()
    if row is None:
        raise RuntimeError(f"Missing inherited message body {content_id}.")
    return row[0]


def inherited_entry(
    db: sqlite3.Connection, source_session: str, source_message: str, payload: dict,
) -> tuple[str, int | None]:
    """Promote a specific source on first fork. No lookup by text, hash or origin."""
    source = db.execute(
        "SELECT payload_json, content_id FROM conversation_message_entries WHERE session_id=? AND message_id=?",
        (source_session, source_message),
    ).fetchone()
    if source is None:
        raise RuntimeError("Source message for inheritance is missing.")
    meta, body = _parts(payload)
    content_id = source[1]
    if content_id is not None:
        if _require_body(db, content_id) == body:
            return meta, content_id
        return encode(payload), None

    source_meta, original = _parts(loads(source[0]))
    if original != body or body == "{}":
        return encode(payload), None
    content_id = db.execute("INSERT INTO conversation_message_bodies(body_json) VALUES (?)", (body,)).lastrowid
    db.execute(
        "UPDATE conversation_message_entries SET payload_json=?, content_id=? WHERE session_id=? AND message_id=?",
        (source_meta, content_id, source_session, source_message),
    )
    return meta, content_id


def update_entry(
    db: sqlite3.Connection, session_id: str, message_id: str, payload: dict, *, ordinal: int | None = None,
) -> None:
    """Metadata edits keep the reference. Content edits detach just this message."""
    row = db.execute(
        "SELECT content_id FROM conversation_message_entries WHERE session_id=? AND message_id=?",
        (session_id, message_id),
    ).fetchone()
    if row is None:
        raise ValueError("Cannot update a missing conversation message.")
    content_id = row[0]
    if content_id is not None:
        encoded, body = _parts(payload)
        if _require_body(db, content_id) != body:
            content_id = None
    if content_id is None:
        encoded = encode(payload)
    db.execute(
        """UPDATE conversation_message_entries SET ordinal=coalesce(?,ordinal), payload_json=?, content_id=?
           WHERE session_id=? AND message_id=?""",
        (ordinal, encoded, content_id, session_id, message_id),
    )


def replace_entries(db: sqlite3.Connection, session_id: str, payloads: list[dict]) -> None:
    # A reorder or cancellation can rewrite a whole turn. Retain the identity of
    # surviving entries until all updates finish; deleting first would collect bodies.
    old = {row[0] for row in db.execute(
        "SELECT message_id FROM conversation_message_entries WHERE session_id=?", (session_id,),
    )}
    if old:
        db.execute("UPDATE conversation_message_entries SET ordinal=-ordinal-1 WHERE session_id=?", (session_id,))
    for ordinal, payload in enumerate(payloads):
        message_id = str(payload.get("message_id") or "")
        if message_id in old:
            old.remove(message_id)
            update_entry(db, session_id, message_id, payload, ordinal=ordinal)
        else:
            db.execute(
                "INSERT INTO conversation_message_entries(session_id,ordinal,message_id,payload_json) VALUES(?,?,?,?)",
                (session_id, ordinal, message_id, encode(payload)),
            )
    if old:
        db.execute("DELETE FROM conversation_message_entries WHERE session_id=? AND ordinal<0", (session_id,))
