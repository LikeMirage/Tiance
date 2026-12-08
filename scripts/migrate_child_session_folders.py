"""Move existing ungrouped child conversations into one 旧子会话 folder per parent.

Run without arguments for a preview, then with --apply. --project accepts an
individual project directory. Only the branch graph is changed and backed up.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
from uuid import uuid4

DEFAULT_DATA = Path(__file__).resolve().parents[1] / "Data"
COLLECTIONS = ("projects", "tools", "roles", "knowledge", "experience", "themes", "providers")
sys.path.insert(0, str(DEFAULT_DATA.parent / "1_PythonServer"))
from app.migrations.project_db.v8_to_v9 import group_legacy_children, write_graph


def registered_projects(data: Path):
    for collection in COLLECTIONS:
        catalog = data / collection / "catalog.json"
        if not catalog.is_file():
            continue
        for project in json.loads(catalog.read_text(encoding="utf-8-sig"))["projects"]:
            if project.get("root_path"):
                yield Path(project["root_path"])
            else:
                name = project.get("root_name") or project["project_id"]
                if Path(name).name != name or name in (".", ".."):
                    raise ValueError(f"Invalid project directory in {catalog}")
                yield catalog.parent / name


def migrate(database: Path, apply: bool) -> tuple[int, int]:
    uri = database.resolve().as_uri() + ("?mode=rw" if apply else "?mode=ro")
    with closing(sqlite3.connect(uri, uri=True, timeout=20)) as db, db:
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        row = db.execute("SELECT value_json FROM conversation_meta WHERE key='branch_graph'").fetchone()
        if not row:
            return 0, 0
        graph = json.loads(row[0])
        counts = group_legacy_children(graph)
        if apply and counts[0]:
            backups = database.parent / "migration-backups" / "child-session-folders"
            backups.mkdir(parents=True, exist_ok=True)
            with (backups / f"branch-graph-{uuid4().hex}.json").open("x", encoding="utf-8") as backup:
                backup.write(row[0])
            write_graph(db, graph)
        return counts


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA)
    parser.add_argument("--project", type=Path, action="append")
    args = parser.parse_args()
    if not args.project and not (args.data_dir / "projects" / "catalog.json").is_file():
        parser.error("No project catalog in --data-dir")
    roots = {p.resolve() for p in (args.project or registered_projects(args.data_dir))}
    total = parents = changed = scanned = missing = failures = 0
    for project in sorted(roots):
        try:
            if not project.is_dir():
                print("Unavailable project:", project)
                missing += 1
                continue
            database = project / ".Tiance" / "tiance.db"
            if not database.is_file():
                continue
            count, owners = migrate(database, args.apply)
            scanned += 1
            if count:
                print(f"{count} sessions / {owners} parents: {project}")
                changed += 1
                total += count
                parents += owners
        except (OSError, sqlite3.Error, ValueError, KeyError) as error:
            failures += 1
            print(f"Failed: {project}: {error}")
    print(f"{'Applied' if args.apply else 'Preview'}: databases={scanned}, changed_projects={changed}, "
          f"parents={parents}, sessions={total}, unavailable_roots={missing}, errors={failures}")
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
