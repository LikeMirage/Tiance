"""Incremental scans must give the same records as isolated reads."""
import sqlite3

import pytest

from app.repositories.project.conversation_audit_snapshots import (
    AuditReadCache, create_audit_snapshot_schema, restore_audit_snapshot, store_audit_snapshot,
)


def test_scan_reuses_only_verified_bases_and_keeps_results_independent():
    connection = sqlite3.connect(":memory:")
    try:
        create_audit_snapshot_schema(connection)
        expected = [
            {"items": [{"text": f"line {i}", "prefix": "x" * 1500} for i in range(20)], "round": n}
            for n in range(6)
        ]
        connection.execute("BEGIN")
        manifests = [store_audit_snapshot(connection, "s", "model_exchanges", e) for e in expected]
        connection.commit()
        assert connection.execute(
            "SELECT MAX(depth) FROM conversation_audit_snapshots"
        ).fetchone()[0] >= 2

        scan = AuditReadCache()

        def read(n):
            return restore_audit_snapshot(connection, "s", "model_exchanges", manifests[n], scan=scan)

        with pytest.raises(RuntimeError, match="transaction"):
            read(0)
        connection.execute("BEGIN")
        result = read(0)
        result["items"].clear()
        for n in (1, 2, 5, 1, 0, 0, 3):
            assert read(n) == expected[n]
        with pytest.raises(RuntimeError, match="missing"):
            restore_audit_snapshot(connection, "other", "model_exchanges", manifests[3], scan=scan)
        with pytest.raises(RuntimeError, match="missing"):
            restore_audit_snapshot(connection, "s", "model_http_exchange", manifests[3], scan=scan)
    finally:
        connection.close()
