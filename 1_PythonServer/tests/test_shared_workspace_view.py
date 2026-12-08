import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app.core.errors import NotFoundError
from app.infra.workspace_catalog_changes import WorkspaceCatalogChanges
from app.services import workspace_state
from tests.test_workspace_state import _create_services


def test_live_selection_is_broadcast_after_save_and_remembered_for_reconnect(tmp_path, monkeypatch):
    bus = WorkspaceCatalogChanges()
    monkeypatch.setattr(workspace_state, "workspace_catalog_changes", bus)
    projects, workspace, _, conversations = _create_services(tmp_path)
    project = projects.create_project(name="工作区")
    session = conversations.create_session(project.project_id, title="选中的会话")

    async def check():
        async with bus.subscribe() as queue:
            saved = await asyncio.to_thread(
                workspace.save_last_opened, project_id=project.project_id,
                session_id=session.session_id, origin="phone",
            )
            event = await asyncio.wait_for(queue.get(), 1)
            assert event["selection"] == bus.selection == {
                "project_id": project.project_id, "session_id": session.session_id,
                "origin": "phone", "updated_at": saved.updated_at,
            }
            assert not event["catalog"] and not event["projects"]
            assert workspace.get_last_opened().project_id == project.project_id
    asyncio.run(check())


def test_concurrent_edit_keeps_a_conflicting_base_and_clears_only_the_sent_text(tmp_path):
    projects, _, _, conversations = _create_services(tmp_path)
    pid = projects.create_project(name="协同草稿").project_id
    sid = conversations.create_session(pid, title="会话").session_id
    other = conversations.create_session(pid, title="另一会话").session_id
    barrier = Barrier(2)

    def edit(text):
        barrier.wait(timeout=5)
        return conversations.edit_draft(pid, sid, "", text, text)

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(edit, ["电脑", "手机"]))
    assert sum(r["applied"] for r in results) == 1
    winner = conversations.get_draft(pid, sid)
    assert all(r["draft"] == winner for r in results)
    assert conversations.edit_draft(pid, sid, winner, winner + "补充", "phone")["applied"]
    assert conversations.edit_draft(pid, sid, winner, "", "desktop") == {"applied": False, "draft": winner + "补充"}
    assert conversations.get_draft(pid, other) == ""
    with pytest.raises(NotFoundError):
        conversations.edit_draft(pid, "missing", "", "text", "phone")
