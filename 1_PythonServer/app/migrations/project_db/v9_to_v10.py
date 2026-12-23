"""Retire the cutoff counter while preserving verified role bindings."""
import json
import sqlite3

from app.migrations.project_db.role_hash import _digest
from app.migrations.project_db.session_settings_v8 import _session_settings_from_payload


def _updated_hash(session: dict, stored: dict) -> str | None:
    original = session.get("role_configuration_hash")
    if not original or not session.get("role_project_id"):
        return original
    settings = _session_settings_from_payload(stored)
    if stored.get("automatic_naming_enabled") is False:
        settings["automatic_naming_enabled"] = False
    if settings["enabled_tool_names"] is not None:
        settings["enabled_tool_names"] = sorted(settings["enabled_tool_names"])
    configuration = {key: session.get(key) for key in ("provider_id", "model_id", "reasoning_mode")}
    configuration["settings"] = settings
    # The retry interval was added during v9. Only old payloads can match
    # a role fingerprint from before that setting existed.
    older_match = "upstream_retry_interval_seconds" not in stored and original == _digest(configuration)
    settings["upstream_retry_interval_seconds"] = stored.get("upstream_retry_interval_seconds", 5)
    if not older_match and original != _digest(configuration):
        return original
    del settings["output_limit_max_recoveries"]
    return _digest(configuration)


def upgrade(db: sqlite3.Connection) -> None:
    for session_id, raw in db.execute("SELECT session_id, payload_json FROM conversation_sessions"):
        session = json.loads(raw)
        stored = session.get("settings")
        if not isinstance(stored, dict):
            continue
        updated_hash = _updated_hash(session, stored)
        if updated_hash == session.get("role_configuration_hash") and "output_limit_max_recoveries" not in stored:
            continue
        if updated_hash != session.get("role_configuration_hash"):
            session["role_configuration_hash"] = updated_hash
        stored.pop("output_limit_max_recoveries", None)
        db.execute("UPDATE conversation_sessions SET payload_json=? WHERE session_id=?",
                   (json.dumps(session, ensure_ascii=False, separators=(",", ":")), session_id))
    db.execute("UPDATE conversation_schema SET version=10 WHERE version=9")
