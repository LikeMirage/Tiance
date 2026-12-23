"""Exercise the shipped tool against actual session and HTTP audit writers."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from hashlib import sha256

import pytest


TOOL = Path(__file__).resolve().parents[1]
BACKEND = TOOL.parents[2] / "1_PythonServer"


def search(root, session, **params):
    result = subprocess.run(
        [sys.executable, "-B", str(TOOL / "program/main.py")],
        input=json.dumps({"session_id": session, **params}),
        capture_output=True, text=True, encoding="utf-8", check=False,
        env={**os.environ, "PYTHONPATH": str(BACKEND), "PYTHONIOENCODING": "utf-8",
             "TIANCE_WORKSPACE_ROOT": str(root)},
    )
    output = json.loads(result.stdout)
    assert result.returncode == (0 if output["ok"] else 1)
    return output


@pytest.fixture
def history(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(BACKEND))
    from app.repositories.project import conversation_database as db
    from app.repositories.project.conversation_audit_delta import json_bytes
    from app.repositories.project.conversation_audit_snapshots import store_audit_snapshot
    from gzip import compress

    workspace = tmp_path / ".Tiance"
    sessions = workspace / "conversations"
    for session in ("a", "b"):
        db.write_session(sessions, session, {"session_id": session, "title": session})
        for i in range(3):
            body = "相同前缀" * 1200 + f"最后一行 Needle-{session}-{i}"
            record = {"response": {"content": body}, "request_snapshot": {"tools": [{"name": "sample"}]}}
            db.append_event(sessions / "sessions" / session, "model_exchanges", record)
            payload = {"response": {"status": 200, "body": {"content": body}}}
            with sqlite3.connect(workspace / "tiance.db") as connection:
                connection.execute("BEGIN")
                manifest = store_audit_snapshot(connection, session, "model_http_exchange", payload)
            original = json_bytes(payload)
            blob = compress(json_bytes(manifest))
            db.write_artifact_record(
                workspace, session_id=session, artifact_id=f"{session}-{i}", kind="model_http_exchange",
                relative_path="", encoding="utf-8", media_type="application/json", status="complete",
                size_bytes=len(original), sha256=sha256(original).hexdigest(), metadata={}, created_at=str(i),
                compression="gzip+audit-manifest-v2", stored_size_bytes=len(blob), payload_blob=blob,
            )
    return tmp_path


@pytest.mark.parametrize("source", ["model_exchanges", "artifacts"])
def test_match_restored_content_not_manifest(history, source):
    result = search(history, "a", sources=[source], query="needle-a-2")
    assert result["ok"] and result["total_count"] == 1 and result["warnings"] == []
    item, = result["results"]
    assert "Needle-a-2" in item["snippet"]
    raw = item["raw"]
    text = raw["payload"]["response"]["body"]["content"] if source == "artifacts" else raw["response"]["content"]
    assert text == "相同前缀" * 1200 + "最后一行 Needle-a-2"
    absent = search(history, "a", sources=[source], query="__tiance_audit_manifest__")
    assert absent["ok"] and absent["total_count"] == 0


def test_pagination_preserves_source_and_session_identity(history):
    page = search(history, "a", sources=["model_exchanges", "artifacts"], query="needle 最后一行",
                  mode="all_terms", include_raw=False, offset=2, limit=2)
    assert page["source_counts"] == {"model_exchanges": 3, "artifacts": 3}
    assert [x["record_id"] for x in page["results"]] == ["model_exchange:2", "a-0"]
    assert all("raw" not in x for x in page["results"])
    assert page["has_more"]
    assert search(history, "a", sources=["model_exchanges", "artifacts"], query="Needle-b")["total_count"] == 0


@pytest.mark.parametrize("source, damage", [
    ("artifacts", "UPDATE conversation_artifacts SET sha256='bad' WHERE artifact_id='a-2'"),
    ("artifacts", "DELETE FROM conversation_artifact_payloads WHERE artifact_id='a-2'"),
    ("artifacts", "UPDATE conversation_artifact_payloads SET compression='future' WHERE artifact_id='a-2'"),
    ("model_exchanges", "DELETE FROM conversation_audit_blocks"),
    ("model_exchanges", "UPDATE conversation_session_events SET payload_json = "
     "(SELECT payload_json FROM conversation_session_events WHERE session_id='b' AND ordinal=0) "
     "WHERE session_id='a' AND ordinal=2"),
])
def test_unreadable_records_are_not_successful_empty_or_partial_results(history, source, damage):
    with sqlite3.connect(history / ".Tiance/tiance.db") as connection:
        connection.execute(damage)
    result = search(history, "a", sources=[source], query="Needle-a-0", limit=1)
    assert not result["ok"] and result["error"]["code"] == "AUDIT_READ_FAILED"
