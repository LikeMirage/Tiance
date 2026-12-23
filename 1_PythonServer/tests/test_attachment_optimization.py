import asyncio
import errno
import hashlib
import os
import stat
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.repositories.project import conversation_attachment_optimization as maintenance
from app.repositories.project.conversation_database import append_event, read_events
from app.services.project import attachment_optimization as worker
from tests.test_branch_attachment_batch_lookup import _add_attachment, _setup
from tests.test_project_conversation_branching import PROJECT_ID, _create_session


def _copies(root, count=3):
    root.mkdir(exist_ok=True)
    repo, _, first = _setup(root)
    sessions = [first] + [
        repo._session_store.session_dir(PROJECT_ID, _create_session(repo).session_id)
        for _ in range(count - 1)
    ]
    paths = []
    for session in sorted(sessions):
        payload = _add_attachment(session, 1)
        paths.append(session / "attachments" / payload["stored_name"])
    return root / ".Tiance", paths


def test_only_same_indexed_id_and_verified_bytes_can_be_shared(tmp_path):
    ws, paths = _copies(tmp_path, 5)
    first, second, third, fourth, fifth = paths
    first.write_bytes(b"image X")  # corrupt donor with the expected length
    fourth.write_bytes(b"image Y")
    fifth.write_bytes(b"short")
    extra = second.with_name("att_" + "a" * 32 + ".png")
    extra.write_bytes(second.read_bytes())
    unindexed = third.with_name("not-managed.txt")
    unindexed.write_bytes(second.read_bytes())
    record = read_events(second.parent.parent, "attachments")[0]
    append_event(second.parent.parent, "attachments", {
        **record, "attachment_id": extra.stem, "stored_name": extra.name,
    })
    before = {path: read_events(path.parent.parent, "attachments") for path in paths}
    result = maintenance.optimize_attachments(ws)
    assert (result.linked, result.skipped, result.pending) == (1, 3, 0)
    assert result.reclaimed_bytes == len(b"image 1")
    assert second.samefile(third)
    assert all(not second.samefile(p) for p in (first, fourth, fifth, extra, unindexed))
    assert [p.read_bytes() for p in paths] == [b"image X", b"image 1", b"image 1", b"image Y", b"short"]
    assert all(read_events(p.parent.parent, "attachments") == before[p] for p in paths)
    second.unlink()
    assert third.read_bytes() == b"image 1"


def test_cancel_resume_and_complete_without_hashing_again(tmp_path, monkeypatch):
    ws, (a, b, c) = _copies(tmp_path)
    stop = Event()
    original = os.replace

    def replace_and_stop(src, dest):
        original(src, dest)
        stop.set()

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", replace_and_stop)
        result = maintenance.optimize_attachments(ws, stop=stop)
    assert result.interrupted and result.linked == 1
    assert a.samefile(b) and not a.samefile(c)
    result = maintenance.optimize_attachments(ws)
    assert result.already_linked == result.linked == 1
    assert a.samefile(c)
    monkeypatch.setattr(maintenance, "_matches", Mock(side_effect=AssertionError("already linked")))
    assert maintenance.optimize_attachments(ws).already_linked == 2


def test_busy_target_and_stale_link_resume_without_losing_data(tmp_path, monkeypatch):
    ws, (a, b, c) = _copies(tmp_path)
    cache = tmp_path / "cache"
    stale = b.with_name(f".{b.name}.tiance-link-tmp")
    os.link(a, stale)
    original = os.replace

    def replace(src, dest):
        if dest == c:
            raise PermissionError("in use")
        original(src, dest)

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", replace)
        assert worker.optimize_project(ws, cache, Event())
    assert a.samefile(b) and not a.samefile(c)
    assert c.read_bytes() == b"image 1"
    assert not list(ws.rglob("*.tiance-link-tmp"))
    assert not list(cache.rglob("*.done"))
    assert not worker.optimize_project(ws, cache, Event())
    assert len(list(cache.rglob("*.done"))) == 1
    assert a.samefile(c)
    monkeypatch.setattr(worker, "optimize_attachments", Mock(side_effect=AssertionError("completed")))
    assert not worker.optimize_project(ws, cache, Event())


def test_interrupted_before_swap_keeps_unexpected_temp_file(tmp_path):
    ws, (a, b) = _copies(tmp_path, 2)
    foreign = b.with_name(f".{b.name}.tiance-link-tmp")
    foreign.write_bytes(b"unrelated")
    result = maintenance.optimize_attachments(ws)
    assert result.pending == 1
    assert not a.samefile(b)
    assert foreign.read_bytes() == b"unrelated"


def test_unsupported_disk_leaves_original_files(tmp_path, monkeypatch):
    ws, (a, b) = _copies(tmp_path, 2)
    monkeypatch.setattr(os, "link", Mock(side_effect=NotImplementedError))
    assert maintenance.optimize_attachments(ws).unsupported
    assert a.read_bytes() == b.read_bytes() == b"image 1"
    assert not a.samefile(b)
    assert not list(ws.rglob("*.tiance-link-tmp"))


def test_link_limit_splits_a_group_without_copying_or_losing_paths(tmp_path, monkeypatch):
    ws, (a, b, c, d) = _copies(tmp_path, 4)
    original = os.link

    def limited_link(src, dest):
        if src.stat().st_nlink >= 2:
            raise OSError(errno.EMLINK, "too many links")
        original(src, dest)

    monkeypatch.setattr(os, "link", limited_link)
    result = maintenance.optimize_attachments(ws)
    assert result.linked == 2 and result.pending == 0
    assert a.samefile(b) and c.samefile(d) and not a.samefile(c)
    assert a.read_bytes() == c.read_bytes() == b"image 1"


def test_deleted_donor_does_not_block_later_copies(tmp_path, monkeypatch):
    ws, (a, b, c, d, e) = _copies(tmp_path, 5)
    original = maintenance._replace_copy

    def remove_after_first_swap(*args):
        original(*args)
        if a.exists():
            a.unlink()

    with monkeypatch.context() as patch:
        patch.setattr(maintenance, "_replace_copy", remove_after_first_swap)
        result = maintenance.optimize_attachments(ws)
    assert not a.exists() and result.pending == 1
    assert b.read_bytes() == c.read_bytes() == b"image 1"
    assert d.samefile(e)
    assert maintenance.optimize_attachments(ws).pending == 0
    assert all(b.samefile(path) for path in (c, d, e))


def test_reparse_point_on_session_directory_is_skipped(tmp_path, monkeypatch):
    ws, (a, b, c) = _copies(tmp_path)
    original = Path.lstat

    def lstat(path):
        info = original(path)
        if path == b.parent.parent:
            return SimpleNamespace(st_mode=info.st_mode, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
        return info

    monkeypatch.setattr(Path, "lstat", lstat)
    assert maintenance.optimize_attachments(ws).skipped == 1
    assert a.samefile(c) and not a.samefile(b)


def test_target_replaced_during_optimization_is_never_overwritten(tmp_path, monkeypatch):
    ws, (a, b) = _copies(tmp_path, 2)
    original = os.link

    def swap_target(src, dest):
        original(src, dest)
        replacement = b.with_suffix(".new")
        replacement.write_bytes(b"image 2")
        os.replace(replacement, b)

    monkeypatch.setattr(os, "link", swap_target)
    assert maintenance.optimize_attachments(ws).pending == 1
    assert a.read_bytes() == b"image 1"
    assert b.read_bytes() == b"image 2"
    assert not list(ws.rglob("*.tiance-link-tmp"))


def test_malformed_records_and_conflicting_hashes_are_not_merged(tmp_path):
    ws, (a, b) = _copies(tmp_path, 2)
    extra = a.with_name("att_" + "f" * 32 + ".png")
    other = b.with_name(extra.name)
    for path in (extra, other):
        path.write_bytes(a.read_bytes())
        record = read_events(path.parent.parent, "attachments")[0]
        append_event(path.parent.parent, "attachments", {
            **record, "attachment_id": path.stem, "stored_name": path.name,
            "sha256": hashlib.sha256(b"image 2").hexdigest() if path == other else record["sha256"],
        })
        append_event(path.parent.parent, "attachments", {
            **record, "attachment_id": "att_" + "c" * 32, "stored_name": "../outside.png",
        })
    result = maintenance.optimize_attachments(ws)
    assert a.samefile(b) and not extra.samefile(other)
    assert result.skipped == 2


def test_worker_handles_startup_and_later_import(tmp_path, monkeypatch):
    ws, (a, b) = _copies(tmp_path / "existing", 2)
    incoming, (c, d) = _copies(tmp_path / "incoming", 2)
    catalog = [SimpleNamespace(root_path=ws.parent, project_id="one")]
    monkeypatch.setattr(worker, "_START_DELAY", 0)
    monkeypatch.setattr(worker, "get_project_repository", lambda: SimpleNamespace(list_projects=lambda: tuple(catalog)))

    async def wait_for_link(x: Path, y: Path):
        async with asyncio.timeout(5):
            while not x.samefile(y):
                await asyncio.sleep(0.02)

    async def run():
        task = asyncio.create_task(worker.watch_attachment_optimization(tmp_path / "cache"))
        try:
            await wait_for_link(a, b)
            assert not c.samefile(d)
            catalog.append(SimpleNamespace(root_path=incoming.parent, project_id="two"))
            worker.workspace_catalog_changes.publish()
            await wait_for_link(c, d)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    asyncio.run(run())
