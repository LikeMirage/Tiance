"""Branch ancestry, copy-on-write, collection and compatibility with v11."""
from contextlib import closing
from dataclasses import replace
from json import dumps, loads
from pathlib import Path
import sqlite3

import pytest

from app.core.errors import ConflictError
from app.migrations.project_db import ensure_version
from app.migrations.runner import schema_transaction
from app.repositories.project import conversation_database as db
from app.repositories.project.conversation_branch_copy import copy_message_prefix
from app.repositories.project.conversation_serialization import _message_to_payload
from tests.test_project_conversation_branching import PROJECT_ID, _append, _create_session, _repository


def _fork(repo, parent, marker, by="user"):
    return repo.fork_session(
        PROJECT_ID, parent, source_message_id=marker.message_id, draft=None, references=None,
        created_by=by, folder_name="任务" if by == "ai" else None,
    ).session.session_id


def _refs(path, sid):
    with db.read_connection_for_path(path) as con:
        return [row[0] for row in con.execute(
            "SELECT content_id FROM conversation_message_entries WHERE session_id=? ORDER BY ordinal", (sid,)
        )]


def test_only_the_inherited_prefix_shares_even_when_every_message_is_identical(tmp_path):
    repo = _repository(tmp_path)
    root = _create_session(repo).session_id
    other = _create_session(repo).session_id
    path = db.database_path_from_session(repo.message_sync_target(PROJECT_ID, root))
    same = "同一条🙂"
    for sid in (root, other):
        _append(repo, sid, "user", same)
        _append(repo, sid, "assistant", same)
    marker = _append(repo, root, "user", same)
    assert _refs(path, root) == [None] * 3
    child = _fork(repo, root, marker)
    sibling = _fork(repo, root, marker, "ai")
    own = _append(repo, child, "user", same)
    _append(repo, child, "assistant", same)
    grandchild = _fork(repo, child, own)
    a, b, tail = _refs(path, root)
    assert a and b and a != b and tail is None
    assert _refs(path, child) == [a, b, None, None]
    assert _refs(path, grandchild) == _refs(path, sibling) == [a, b]
    assert _refs(path, other) == [None, None]
    root_messages = repo.list_messages(PROJECT_ID, root)
    inherited = repo.list_messages(PROJECT_ID, grandchild)
    assert inherited[0].message_id != root_messages[0].message_id
    assert inherited[0].origin_message_id == root_messages[0].message_id
    target = repo.message_sync_target(PROJECT_ID, grandchild)
    first = _message_to_payload(inherited[0])
    first["status"] = "done"
    first["include_in_context"] = False
    db.replace_message_payloads(target, [first, _message_to_payload(inherited[1])])
    assert _refs(path, grandchild) == [a, b]
    db.update_message_payload(target, first["message_id"], {**first, "content": "仅本分支"})
    assert _refs(path, grandchild) == [None, b]
    assert repo.list_messages(PROJECT_ID, child)[0].content == same
    assert repo.list_messages(PROJECT_ID, grandchild)[0].content == "仅本分支"
    with db.connection_for_path(path) as con:
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            con.execute("UPDATE conversation_message_bodies SET body_json='{}'")
    repo.delete_session(PROJECT_ID, None, session_ids=(root, child, sibling))
    assert _refs(path, grandchild) == [None, b]
    assert repo.list_messages(PROJECT_ID, grandchild)[1].content == same
    with db.read_connection_for_path(path) as con:
        assert con.execute("SELECT content_id FROM conversation_message_bodies").fetchall() == [(b,)]
    repo.delete_session(PROJECT_ID, None, session_ids=(grandchild,))
    with db.read_connection_for_path(path) as con:
        assert not con.execute("SELECT * FROM conversation_message_bodies").fetchall()
        assert not con.execute("PRAGMA foreign_key_check").fetchall()


def test_unresolvable_continuation_cannot_be_silently_inherited(tmp_path):
    repo = _repository(tmp_path)
    user = _append(repo, _create_session(repo).session_id, "user", "request")
    with pytest.raises(ConflictError, match="续写"):
        copy_message_prefix((replace(user, continuation_of="missing"),), target_session_id="child")


def _legacy(path, *, broken=False):
    fixture = Path(__file__).parent / "fixtures/database/project_v6.sql"
    nodes = [
        dict(session_id="g", parent_session_id="c", history_mode="copy", source_message_id="c1"),
        dict(session_id="c", parent_session_id="p", history_mode="fork", source_message_id="p2"),
        dict(session_id="orphan", parent_session_id="deleted", history_mode="copy", source_message_id="missing"),
    ]
    with closing(sqlite3.connect(path)) as con:
        con.executescript(fixture.read_text(encoding="utf8"))
        with schema_transaction(con):
            ensure_version(con, 11)
            con.execute("INSERT INTO conversation_meta VALUES('branch_graph',?)", (dumps({"nodes": nodes}),))
            for sid in ("p", "c", "g", "orphan", "unrelated"):
                con.execute("INSERT INTO conversation_sessions VALUES(?, '{}')", (sid,))
                for i in range(3):
                    mid = f"{sid}{i}"
                    payload = dict(
                        session_id=sid, message_id=mid, origin_message_id=f"p{i}", role="user",
                        content="改过" if sid == "g" and i == 1 else "汉字\0🙂\n",
                        tool_calls=[{"arguments": '{"x":[1,true]}'}], thinking_content=None,
                        protocol_continuation={"items": [1.0, False, None]}, content_parts=[],
                    )
                    if i == 1:
                        payload.update(message_source="output_limit", continuation_of="p0")
                    if broken and sid == "c" and i == 2:
                        payload["origin_message_id"] = "p0"
                    con.execute("INSERT INTO conversation_messages VALUES(?,?,?,?)", (sid, i, mid, dumps(payload)))


def test_legacy_links_only_proven_ancestors_and_repairs_local_ids(tmp_path):
    path = tmp_path / "tiance.db"
    _legacy(path)
    with closing(sqlite3.connect(path)) as con:
        before = {mid: loads(raw) for mid, raw in con.execute("SELECT message_id,payload_json FROM conversation_messages")}
    a, b, tail = _refs(path, "p")
    assert a and b and a != b and tail is None
    assert _refs(path, "c") == [a, b, None]
    assert _refs(path, "g") == [a, None, None]
    assert _refs(path, "unrelated") == _refs(path, "orphan") == [None] * 3
    for sid in ("g", "c", "orphan"):
        before[sid+"1"]["continuation_of"] = sid+"0"
    with db.read_connection_for_path(path) as con:
        after = {mid: loads(raw) for mid, raw in con.execute("SELECT message_id,payload_json FROM conversation_messages")}
        assert after == before
        assert not con.execute("PRAGMA foreign_key_check").fetchall()
    assert len(list(tmp_path.glob("*.before-v11-to-v*.bak"))) == 1


def test_migration_error_rolls_back_both_layout_and_content(tmp_path):
    path = tmp_path / "tiance.db"
    _legacy(path, broken=True)
    with closing(sqlite3.connect(path)) as con:
        before = con.execute("SELECT * FROM conversation_messages").fetchall()
        with pytest.raises(RuntimeError, match="Ambiguous continuation"):
            with schema_transaction(con):
                ensure_version(con, 12)
        assert con.execute("SELECT version FROM conversation_schema").fetchone() == (11,)
        assert con.execute("SELECT * FROM conversation_messages").fetchall() == before
        assert not con.execute("SELECT 1 FROM sqlite_schema WHERE name='conversation_message_bodies'").fetchall()
