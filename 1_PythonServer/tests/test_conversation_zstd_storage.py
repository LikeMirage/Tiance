"""Mixed gzip/Zstandard storage, migration failure and exact readback."""
from contextlib import closing
from gzip import compress
from hashlib import sha256
from json import dumps
from pathlib import Path
from random import Random
import sqlite3

import pytest
import zstandard as zstd

from app.migrations.project_db import ensure_version, v10_to_v11
from app.migrations.runner import schema_transaction
from app.repositories.project import conversation_database as db, conversation_schema as schema
from app.repositories.project.conversation_audit_snapshots import (
    restore_audit_snapshot, store_audit_snapshot, store_prepared_audit_snapshot,
)
from app.repositories.project.conversation_audit_streaming import prepare_audit_snapshot, response_text
from app.repositories.project.conversation_compression import decode_block, decode_preview


def _digest(text):
    return sha256(b"text\0" + text.encode()).hexdigest()


def _block(con, text):
    return con.execute("SELECT payload_blob FROM conversation_audit_blocks WHERE digest=?", (_digest(text),)).fetchone()[0]


def _old_database(path):
    # The repeated section is larger than gzip's dictionary window.
    segment = Random(571).randbytes(64000).hex()
    response = "响应🙂\n" + segment * 3
    request = "请求" + segment
    payload = {"request": {"body": request}, "response": {"body": {"content": response}}}
    preview = {"request_snapshot": {"messages": [response]}, "extra": [None, "保留", 1.0]}
    with closing(sqlite3.connect(path)) as con:
        con.executescript((Path(__file__).parent / "fixtures/database/project_v6.sql").read_text(encoding="utf-8"))
        with schema_transaction(con):
            ensure_version(con, 10)
            con.execute("INSERT INTO conversation_sessions VALUES('s','{}')")
            con.execute("INSERT INTO conversation_session_documents VALUES('s','injection_preview',?)",
                        (dumps(preview, ensure_ascii=False, indent=1),))
            con.execute("INSERT INTO conversation_session_documents VALUES('s','memory_delivery','{}')")
            con.execute("INSERT INTO conversation_meta VALUES('conversation_revision','62')")
            for i in range(2):
                manifest = store_audit_snapshot(con, "s", "model_http_exchange", {**payload, "index": i})
            before = _block(con, request)
            assert _block(con, response).startswith(b"\x1f\x8b")
    # The fixture was upgraded to v10 by the old migration chain.
    return response, before, payload, manifest, preview


def test_v10_first_read_converts_once_and_preserves_shared_blocks(tmp_path):
    path = tmp_path / "tiance.db"
    target = tmp_path / "conversations/sessions/s"
    response, before, payload, manifest, preview = _old_database(path)
    assert db.read_document(target, "injection_preview") == preview
    with db.read_connection_for_path(path) as con:
        assert _block(con, response).startswith(zstd.FRAME_HEADER)
        assert _block(con, payload["request"]["body"]) == before
        assert restore_audit_snapshot(con, "s", "model_http_exchange", manifest) == {**payload, "index": 1}
        assert con.execute("SELECT COUNT(*) FROM conversation_audit_blocks").fetchone() == (2,)
        assert con.execute("SELECT value_json FROM conversation_meta WHERE key='conversation_revision'").fetchone() == ("62",)
        assert con.execute("SELECT kind,payload_json FROM conversation_session_documents").fetchall() == [("memory_delivery", "{}")]
        row = con.execute("SELECT codec,size_bytes,sha256,payload_blob FROM conversation_injection_previews").fetchone()
        assert decode_preview(*row) == dumps(preview, ensure_ascii=False, indent=1).encode()
    backup, = tmp_path.glob(f"*.before-v10-to-v{schema.SCHEMA_VERSION}.*.bak")
    with closing(sqlite3.connect(backup)) as old:
        assert old.execute("SELECT version FROM conversation_schema").fetchone() == (10,)
        assert _block(old, response).startswith(b"\x1f\x8b")
        assert old.execute("SELECT COUNT(*) FROM conversation_session_documents").fetchone() == (2,)
    with db.connection_for_path(path) as con:
        con.execute("DELETE FROM conversation_sessions WHERE session_id='s'")
        assert not con.execute("SELECT * FROM conversation_injection_previews").fetchall()


def test_migration_rolls_back_both_payload_types_on_bad_body(tmp_path):
    path = tmp_path / "tiance.db"
    response, *_ = _old_database(path)
    damaged = compress(b"wrong data", mtime=0)
    with closing(sqlite3.connect(path)) as con, con:
        con.execute("UPDATE conversation_audit_blocks SET payload_blob=? WHERE digest=?",
                    (damaged, _digest(response)))
    with pytest.raises(RuntimeError, match="integrity"):
        db.ensure_database(tmp_path)
    with closing(sqlite3.connect(path)) as con:
        assert con.execute("SELECT version FROM conversation_schema").fetchone() == (10,)
        assert con.execute("SELECT COUNT(*) FROM conversation_session_documents").fetchone() == (2,)
        assert not con.execute("SELECT name FROM sqlite_schema WHERE name='conversation_injection_previews'").fetchall()
        assert _block(con, response) == damaged


def test_failure_after_blob_replacement_rolls_back_and_retry_succeeds(tmp_path, monkeypatch):
    path = tmp_path / "tiance.db"
    response, _, _, _, preview = _old_database(path)
    with closing(sqlite3.connect(path)) as con:
        original = _block(con, response)

    repack = v10_to_v11._repack_response

    def interrupt(con, digest):
        repack(con, digest)
        assert _block(con, response).startswith(zstd.FRAME_HEADER)
        raise OSError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(v10_to_v11, "_repack_response", interrupt)
        with pytest.raises(OSError, match="interrupted"):
            db.ensure_database(tmp_path)
    with closing(sqlite3.connect(path)) as con:
        assert _block(con, response) == original
        assert con.execute("SELECT version FROM conversation_schema").fetchone() == (10,)
    assert db.read_document(tmp_path / "conversations/sessions/s", "injection_preview") == preview


def test_no_space_for_vacuum_does_not_undo_upgrade(tmp_path, monkeypatch, caplog):
    path = tmp_path / "tiance.db"
    *_, preview = _old_database(path)
    monkeypatch.setattr(schema, "disk_usage", lambda _: type("Volume", (), {"free": 0}))
    assert db.read_document(tmp_path / "conversations/sessions/s", "injection_preview") == preview
    assert "Insufficient temporary space" in caplog.text


def test_existing_gzip_block_is_shared_with_zstd_writer(tmp_path):
    path = db.ensure_database(tmp_path)
    body = "exact contents " * 2000
    payload = {"response": {"body": {"content": body}}}
    with db.connection_for_path(path) as con:
        con.execute("INSERT INTO conversation_sessions VALUES('s','{}')")
        store_audit_snapshot(con, "s", "model_exchanges", {"content": body})
        original = _block(con, body)
        _, text = response_text(body.encode())
        with prepare_audit_snapshot({"response": {"body": {"content": text}}}) as prepared:
            manifest = store_prepared_audit_snapshot(con, "s", "model_http_exchange", prepared)
        assert _block(con, body) == original
        assert restore_audit_snapshot(con, "s", "model_http_exchange", manifest) == payload


@pytest.mark.parametrize("raw", [("汉🙂\r\n" * 3000).encode(), b"\xff\x00" * 8000], ids=["utf8", "binary"])
def test_live_http_bytes_are_zstd_without_changing_the_request_or_manifest(tmp_path, raw):
    path = db.ensure_database(tmp_path)
    encoding, text = response_text(raw)
    request = "request" * 2048
    payload = {"response": {"body": {"encoding": encoding, "content": text}}, "request": {"body": request}}
    with db.connection_for_path(path) as con:
        con.execute("INSERT INTO conversation_sessions VALUES('s','{}')")
        with prepare_audit_snapshot(payload) as prepared:
            manifest = store_prepared_audit_snapshot(con, "s", "model_http_exchange", prepared)
        content = "".join(text.chunks())
        packed = _block(con, content)
        assert packed.startswith(zstd.FRAME_HEADER)
        assert _block(con, request).startswith(b"\x1f\x8b")
        assert restore_audit_snapshot(con, "s", "model_http_exchange", manifest)["response"]["body"] == {
            "encoding": encoding, "content": content,
        }
        for invalid in (packed[:-1], packed + b"junk", packed + packed, b"unknown"):
            with pytest.raises(RuntimeError):
                decode_block(invalid, len(content.encode()))


@pytest.mark.parametrize("damage", ["codec", "size_bytes", "sha256", "payload_blob"])
def test_broken_preview_is_not_an_empty_document(tmp_path, damage):
    folder = tmp_path / "conversations"
    db.write_session(folder, "s", {"session_id": "s"})
    target = folder / "sessions/s"
    db.write_document(target, "injection_preview", {"body": "hello" * 1000})
    with db.connection_for_path(tmp_path / "tiance.db") as con:
        values = {"codec": "future", "size_bytes": 1, "sha256": "bad", "payload_blob": b"bad"}
        con.execute(f"UPDATE conversation_injection_previews SET {damage}=?", (values[damage],))
    with pytest.raises(RuntimeError):
        db.read_document(target, "injection_preview")
