"""One-time grouping of old child conversations. Shared with the offline migration."""
import json
import sqlite3
from uuid import uuid4


LEGACY_NAME = "旧子会话"


def group_legacy_children(graph: dict) -> tuple[int, int]:
    if graph.get("version") != 4 or not isinstance(graph.get("nodes"), list):
        raise ValueError("Unsupported branch graph format")
    nodes = {n["session_id"]: n for n in graph["nodes"]}
    affected = {}
    for child in nodes.values():
        parent_id = child.get("parent_session_id")
        if child.get("deleted_at") or child.get("relation_kind") != "child" or not parent_id:
            continue
        parent = nodes.get(parent_id)
        # Older graphs can still point through a deleted parent. Use the same
        # surviving ancestor that the conversation tree already displays.
        if parent is not None and parent.get("deleted_at"):
            visited = {child["session_id"]}
            while parent is not None and parent.get("deleted_at"):
                if parent["session_id"] in visited:
                    raise ValueError("Cycle in deleted conversation ancestry")
                visited.add(parent["session_id"])
                parent = nodes.get(parent.get("parent_session_id"))
            if parent is not None:
                parent_id = parent["session_id"]
                if parent_id == child["session_id"]:
                    raise ValueError("Conversation is its own surviving ancestor")
                child.update(parent_session_id=parent_id, parent_branch_id=parent.get("branch_id"),
                             source_message_id=None)
                child.pop("folder_id", None)
        if parent is None:
            continue  # Already displayed as a top-level conversation.
        folders = parent.get("child_folders", [])
        if any(f["folder_id"] == child.get("folder_id") for f in folders):
            continue
        affected.setdefault(parent_id, []).append(child)
    for parent_id, children in affected.items():
        folders = nodes[parent_id].setdefault("child_folders", [])
        legacy = next((f for f in folders if f["name"] == LEGACY_NAME), None)
        if legacy is None:
            legacy = {"folder_id": uuid4().hex, "name": LEGACY_NAME}
            folders.append(legacy)
        for child in children:
            child["folder_id"] = legacy["folder_id"]
    return sum(map(len, affected.values())), len(affected)


def write_graph(db: sqlite3.Connection, graph: dict) -> None:
    db.execute("UPDATE conversation_meta SET value_json=? WHERE key='branch_graph'",
               (json.dumps(graph, ensure_ascii=False, separators=(",", ":")),))
    db.execute("""INSERT INTO conversation_meta(key,value_json) VALUES ('conversation_revision','1')
               ON CONFLICT(key) DO UPDATE SET value_json=CAST(CAST(value_json AS INTEGER)+1 AS TEXT)""")


def upgrade(db: sqlite3.Connection) -> None:
    row = db.execute("SELECT value_json FROM conversation_meta WHERE key='branch_graph'").fetchone()
    if row is not None:
        graph = json.loads(row[0])
        sessions, _ = group_legacy_children(graph)
        if sessions:
            write_graph(db, graph)
    db.execute("UPDATE conversation_schema SET version=9 WHERE version=8")
