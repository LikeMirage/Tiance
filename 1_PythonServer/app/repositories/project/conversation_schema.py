"""Fresh project schema and the single initialization/upgrade entry point."""
import logging
from pathlib import Path
from shutil import disk_usage
import sqlite3

from app.migrations.project_db import ensure_version, read_version
from app.migrations.runner import schema_transaction
from app.repositories.project.conversation_message_storage import BODY_TABLE, ENTRY_TABLE, SHARED_SCHEMA

SCHEMA_VERSION = 12
SCHEMA_STATEMENTS = (
    """CREATE TABLE conversation_schema (
            version INTEGER NOT NULL
        )""",
    """CREATE TABLE conversation_meta (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL
        )""",
    """CREATE TABLE conversation_sessions (
            session_id TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL
        )""",
    BODY_TABLE,
    ENTRY_TABLE,
    *SHARED_SCHEMA,
    """CREATE TABLE conversation_session_documents (
            session_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY(session_id, kind),
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_injection_previews (
            session_id TEXT PRIMARY KEY REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
            codec TEXT NOT NULL,
            size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
            sha256 TEXT NOT NULL,
            payload_blob BLOB NOT NULL
        )""",
    """CREATE TABLE conversation_session_events (
            session_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY(session_id, kind, ordinal),
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_project_events (
            kind TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY(kind, ordinal)
        )""",
    """CREATE TABLE conversation_artifacts (
            artifact_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            media_type TEXT NOT NULL,
            encoding TEXT,
            size_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            metadata_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_journal (
            event_id INTEGER PRIMARY KEY,
            session_id TEXT,
            run_id TEXT,
            turn_id TEXT,
            tool_call_id TEXT,
            event_type TEXT NOT NULL,
            occurred_at TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            artifact_id TEXT,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
            FOREIGN KEY(artifact_id) REFERENCES conversation_artifacts(artifact_id) ON DELETE SET NULL
        )""",
    """CREATE TABLE conversation_artifact_payloads (
            artifact_id TEXT PRIMARY KEY,
            compression TEXT NOT NULL,
            stored_size_bytes INTEGER NOT NULL,
            payload_blob BLOB NOT NULL,
            FOREIGN KEY(artifact_id) REFERENCES conversation_artifacts(artifact_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_session_runtime_states (
            session_id TEXT PRIMARY KEY,
            runtime_status TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_session_drafts (
            session_id TEXT PRIMARY KEY,
            draft TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_session_references (
            session_id TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_runs (
            run_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            user_message_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('running', 'done', 'error', 'cancelled')),
            error_code TEXT,
            error_message TEXT,
            attempt_count INTEGER NOT NULL,
            started_at TEXT NOT NULL,
            settled_at TEXT,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE
        )""",
    """CREATE TABLE conversation_audit_blocks (
            digest TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN ('text', 'json')),
            size_bytes INTEGER NOT NULL,
            payload_blob BLOB NOT NULL
        )""",
    """CREATE TABLE conversation_audit_snapshots (
            snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            stream TEXT NOT NULL,
            base_snapshot_id INTEGER,
            depth INTEGER NOT NULL,
            payload_sha256 TEXT NOT NULL,
            payload_size_bytes INTEGER NOT NULL,
            tree_sha256 TEXT NOT NULL,
            payload_blob BLOB NOT NULL,
            FOREIGN KEY(session_id) REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
            FOREIGN KEY(base_snapshot_id) REFERENCES conversation_audit_snapshots(snapshot_id)
        )""",
    """CREATE TABLE conversation_audit_snapshot_blocks (
            snapshot_id INTEGER NOT NULL,
            digest TEXT NOT NULL,
            PRIMARY KEY(snapshot_id, digest),
            FOREIGN KEY(snapshot_id) REFERENCES conversation_audit_snapshots(snapshot_id) ON DELETE CASCADE,
            FOREIGN KEY(digest) REFERENCES conversation_audit_blocks(digest)
        )""",
    """CREATE INDEX idx_conversation_messages_id
            ON conversation_message_entries(message_id)""",
    """CREATE INDEX idx_compression_record_id
        ON conversation_session_events(session_id, json_extract(payload_json, '$.compression_id'))
        WHERE kind = 'compressions'""",
    """CREATE INDEX idx_compression_status
        ON conversation_session_events(session_id, json_extract(payload_json, '$.source_type'),
            json_extract(payload_json, '$.status'), ordinal DESC)
        WHERE kind = 'compressions'""",
    """CREATE INDEX idx_conversation_artifacts_session
            ON conversation_artifacts(session_id, created_at)""",
    """CREATE INDEX idx_conversation_journal_session
            ON conversation_journal(session_id, event_id)""",
    """CREATE INDEX idx_conversation_journal_run
            ON conversation_journal(run_id, event_id)""",
    """CREATE INDEX idx_conversation_journal_tool_call
            ON conversation_journal(tool_call_id, event_id)""",
    """CREATE INDEX idx_conversation_journal_type
            ON conversation_journal(event_type, event_id)""",
    """CREATE INDEX idx_conversation_runs_session_user
            ON conversation_runs(session_id, user_message_id, started_at)""",
    """CREATE INDEX idx_audit_snapshots_stream
            ON conversation_audit_snapshots(session_id, stream, snapshot_id)""",
    """CREATE INDEX idx_audit_snapshots_base ON conversation_audit_snapshots(base_snapshot_id)""",
    """CREATE INDEX idx_audit_snapshot_blocks_digest ON conversation_audit_snapshot_blocks(digest)""",
)

def validate_current_schema(connection: sqlite3.Connection) -> None:
    try:
        rows = connection.execute("SELECT version FROM conversation_schema").fetchall()
    except sqlite3.OperationalError as exc:
        raise RuntimeError("Project conversation database has no supported schema version. No data was converted or removed.") from exc
    version = rows[0][0] if len(rows) == 1 else None
    if version != SCHEMA_VERSION:
        raise RuntimeError(f"Unsupported project conversation database version: {version}; expected {SCHEMA_VERSION}. No data was converted or removed.")


def ensure_current_schema(connection: sqlite3.Connection) -> None:
    compact = False
    with schema_transaction(connection):
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        if tables:
            version = read_version(connection)
            upgrading_storage = version is not None and version < 12
            if upgrading_storage:
                free_before = connection.execute("PRAGMA freelist_count").fetchone()[0]
            ensure_version(connection, SCHEMA_VERSION)
            if upgrading_storage:
                compact = connection.execute("PRAGMA freelist_count").fetchone()[0] > free_before
        else:
            for statement in SCHEMA_STATEMENTS:
                connection.execute(statement)
            connection.execute("INSERT INTO conversation_schema(version) VALUES (?)", (SCHEMA_VERSION,))
    if compact and not connection.in_transaction:
        _reclaim_upgrade_space(connection)


def _reclaim_upgrade_space(connection: sqlite3.Connection) -> None:
    """Best effort after commit only. A busy or full volume can reuse the pages later."""
    logger = logging.getLogger(__name__)
    try:
        filename = next(row[2] for row in connection.execute("PRAGMA database_list") if row[1] == "main")
        if not filename:
            return
        pages = connection.execute("PRAGMA page_count").fetchone()[0]
        page_size = connection.execute("PRAGMA page_size").fetchone()[0]
        if disk_usage(Path(filename).parent).free < 2 * pages * page_size:
            logger.warning("Insufficient temporary space to compact upgraded database %s", filename)
            return
        connection.execute("VACUUM")
    except (OSError, sqlite3.OperationalError):
        logger.warning("Database upgraded, but free pages could not be reclaimed.", exc_info=True)
