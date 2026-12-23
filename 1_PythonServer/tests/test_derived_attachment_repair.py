import importlib.util
from pathlib import Path
import sqlite3
from threading import Event

import pytest

from app.domain.llm.chat import ChatImageRef, ChatMessageContentPart, ChatMessageContentPartType
from app.repositories.project.conversation_attachment_repository import ConversationAttachmentRepository
from app.repositories.project.conversation_attachment_repair import repair_inherited_attachments
from app.services.project import attachment_optimization as worker
from app.repositories.project.conversation_compaction_repository import ProjectConversationCompactionRepository
from app.repositories.project.conversation_long_term_memory_repository import (
    ProjectConversationLongTermMemoryRepository, PROJECT_MEMORY_REPOSITORY_DEFINITION, GLOBAL_MEMORY_REPOSITORY_DEFINITION,
)
from app.repositories.project.conversation_naming_repository import ProjectConversationNamingRepository
from app.repositories.project.conversation_repository import ProjectConversationRepository
from tests.test_project_conversation_naming import _FakeProjectRepository, _PROJECT_ID


@pytest.fixture
def derived_images(tmp_path, request):
    projects = _FakeProjectRepository(str(tmp_path))
    repo = ProjectConversationRepository(projects)
    source = repo.create_session(_PROJECT_ID, title='新对话', provider_id='provider', model_id='vision', reasoning_mode=None)
    attachments = ConversationAttachmentRepository(projects)
    record = attachments.save_bytes(_PROJECT_ID, source.session_id, content=b'\x89PNG\r\n\x1a\nimage',
        suffix='.png', display_name='image.png', mime_type='image/png', source_kind='upload', source_path=None, created_at='now')
    if getattr(request, 'param', None) == 'references':
        fields = dict(references=[{'type': 'file', 'reference': {'filePath': record.uri}}])
    else:
        fields = dict(content_parts=(ChatMessageContentPart(type=ChatMessageContentPartType.IMAGE_REF,
            image_ref=ChatImageRef(path=record.uri, mime_type='image/png')),))
    user = repo.append_message(_PROJECT_ID, source.session_id, role='user', content='image', **fields)
    boundary = repo.append_message(_PROJECT_ID, source.session_id, role='assistant', content='reply')
    arguments = dict(snapshot_boundary_message_id=boundary.message_id, target_provider_id='provider',
        target_model_id='vision', target_reasoning_mode=None, target_settings=source.settings,
        mode='session', trigger={})
    children = [ProjectConversationNamingRepository(projects).create_task(
        _PROJECT_ID, source.session_id, **arguments, task_prompt='name')]
    children.append(ProjectConversationCompactionRepository(projects).create_task(
        _PROJECT_ID, source.session_id, **arguments, compression_id='cmp_test',
        source_boundary_message_id=boundary.message_id, source_message_ids=(user.message_id, boundary.message_id),
        newly_covered_message_ids=(user.message_id, boundary.message_id), supersedes_compression_id=None,
        configuration_fingerprint='test'))
    for definition in (PROJECT_MEMORY_REPOSITORY_DEFINITION, GLOBAL_MEMORY_REPOSITORY_DEFINITION):
        children.append(ProjectConversationLongTermMemoryRepository(projects, definition).create_task(
            _PROJECT_ID, source.session_id, **arguments, task_id='task_'+definition.scope,
            previous_boundary_message_id=None, newly_covered_message_ids=(user.message_id, boundary.message_id)))
    return projects, repo, source, record, children


def load_repair():
    script = Path(__file__).resolve().parents[2] / 'scripts/repair_derived_attachments.py'
    spec = importlib.util.spec_from_file_location('repair_derived_attachments', script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize('derived_images', ['image_ref', 'references'], indirect=True)
def test_all_function_kinds_inherit_uri_only_image_and_can_read_without_parent(derived_images):
    projects, repo, source, record, children = derived_images
    attachments = ConversationAttachmentRepository(projects)
    _, original = attachments.read(_PROJECT_ID, source.session_id, record.uri)
    for child in children:
        _, inherited = attachments.read(_PROJECT_ID, child.session.session_id, record.uri)
        assert inherited.samefile(original)
    original.unlink()
    for child in children:
        copied, path = attachments.read(_PROJECT_ID, child.session.session_id, record.uri)
        assert copied == record
        assert path.read_bytes() == b'\x89PNG\r\n\x1a\nimage'
        message = repo.list_messages(_PROJECT_ID, child.session.session_id)[0]
        if message.content_parts:
            assert message.content_parts[0].image_ref.attachment_id is None
        else:
            assert message.references[0]['reference']['filePath'] == record.uri


@pytest.mark.parametrize('corrupt_source', [False, True])
def test_explicit_repair_restores_only_attachments_and_is_repeatable(derived_images, corrupt_source):
    projects, repo, source, record, children = derived_images
    root = Path(projects.project.root_path)
    attachments = ConversationAttachmentRepository(projects)
    ids = [c.session.session_id for c in children]
    for sid in ids:
        attachments.read(_PROJECT_ID, sid, record.uri)[1].unlink()
    db_path = root / '.Tiance/tiance.db'
    with sqlite3.connect(db_path) as db:
        db.executemany("DELETE FROM conversation_session_events WHERE session_id = ? AND kind = 'attachments'", [(s,) for s in ids])
        before = db.execute('SELECT * FROM conversation_messages').fetchall()
        documents = db.execute('SELECT * FROM conversation_session_documents').fetchall()
    script = load_repair()
    if corrupt_source:
        attachments.read(_PROJECT_ID, source.session_id, record.uri)[1].write_bytes(b'corrupted')
        with pytest.raises(ValueError, match='integrity'):
            script.repair(root, apply=True)
        assert not (root / '.Tiance/repair-backups').exists()
        return
    plan = script.repair(root)
    assert plan['sessions'] == plan['new_records'] == 4
    assert not plan['applied']
    applied = script.repair(root, apply=True)
    assert Path(applied['backup']).is_file()
    assert applied['applied']
    assert script.repair(root)['attachments'] == 0
    for sid in ids:
        assert attachments.read(_PROJECT_ID, sid, record.uri)[1].samefile(
            attachments.read(_PROJECT_ID, source.session_id, record.uri)[1])
    with sqlite3.connect(db_path) as db:
        assert db.execute('SELECT * FROM conversation_messages').fetchall() == before
        assert db.execute('SELECT * FROM conversation_session_documents').fetchall() == documents


@pytest.mark.parametrize('derived_images', ['references'], indirect=True)
def test_automatic_backfill_on_upgrade_including_manual_history(derived_images, tmp_path, monkeypatch):
    projects, repo, source, record, children = derived_images
    attachments = ConversationAttachmentRepository(projects)
    original = attachments.read(_PROJECT_ID, source.session_id, record.uri)[1]
    later = repo.append_message(_PROJECT_ID, source.session_id, role='user', content='later')
    repo.save_session_runtime_status(_PROJECT_ID, source.session_id, 'idle')
    fork = repo.fork_session(_PROJECT_ID, source.session_id, source_message_id=later.message_id,
                             draft="edit", references=[])
    ids = [c.session.session_id for c in children] + [fork.session.session_id]
    paths = [attachments.read(_PROJECT_ID, sid, record.uri)[1] for sid in ids]
    assert all(path.samefile(original) for path in paths)
    # One file-only, one index-only, three missing both. Keep a v1 marker.
    for path in paths[1:]:
        path.unlink()
    paths[-1].parent.rmdir()
    ws = tmp_path / '.Tiance'
    cache = tmp_path / 'cache'
    marker = worker._completion_marker(ws, cache)
    old = cache / 'attachment-links-v1' / marker.name
    old.parent.mkdir(parents=True)
    old.touch()
    with sqlite3.connect(ws / 'tiance.db') as db:
        db.executemany("DELETE FROM conversation_session_events WHERE session_id=? AND kind='attachments'",
                       [(sid,) for sid in ids if sid != ids[1]])
        before = db.execute('SELECT * FROM conversation_messages').fetchall()
    assert not worker.optimize_project(ws, cache, Event())
    assert marker != old and marker.exists()
    assert all(attachments.read(_PROJECT_ID, sid, record.uri)[1].samefile(original) for sid in ids)
    assert repair_inherited_attachments(ws, Event()).repaired == 0
    with sqlite3.connect(ws / 'tiance.db') as db:
        assert db.execute('SELECT * FROM conversation_messages').fetchall() == before
        assert db.execute("SELECT COUNT(*) FROM conversation_session_events WHERE kind='attachments'").fetchone()[0] == 6
    monkeypatch.setattr(worker, 'repair_inherited_attachments', lambda *_: pytest.fail('already repaired'))
    assert not worker.optimize_project(ws, cache, Event())
    original.unlink()
    assert all(path.read_bytes() == b'\x89PNG\r\n\x1a\nimage' for path in paths)


def test_automatic_repair_isolates_conflicts_and_retries_busy_file(derived_images, tmp_path, monkeypatch):
    from app.repositories.project import conversation_attachment_repair as repair
    projects, _, source, record, children = derived_images
    repo = ConversationAttachmentRepository(projects)
    original = repo.read(_PROJECT_ID, source.session_id, record.uri)[1]
    paths = [repo.read(_PROJECT_ID, child.session.session_id, record.uri)[1] for child in children]
    for path in paths:
        path.unlink()
    paths[0].write_bytes(b'conflict')
    ws = tmp_path / '.Tiance'
    with sqlite3.connect(ws / 'tiance.db') as db:
        db.execute("DELETE FROM conversation_session_events WHERE session_id<>? AND kind='attachments'",
                   (source.session_id,))
    inherit = repair.inherit_attachment

    def busy(source, target):
        if target == paths[1]:
            raise PermissionError('busy')
        inherit(source, target)

    with monkeypatch.context() as patch:
        patch.setattr(repair, 'inherit_attachment', busy)
        assert worker.optimize_project(ws, tmp_path / 'cache', Event())
    assert not worker._completion_marker(ws, tmp_path / 'cache').exists()
    assert paths[0].read_bytes() == b'conflict'
    assert not paths[1].exists()
    assert paths[2].samefile(original) and paths[3].samefile(original)
    result = repair_inherited_attachments(ws, Event())
    assert (result.repaired, result.skipped, result.pending) == (1, 1, 0)
    assert paths[1].samefile(original)
    assert paths[0].read_bytes() == b'conflict'


def test_failed_copy_fallback_can_resume_without_overwriting(derived_images, tmp_path, monkeypatch):
    from app.repositories.project import conversation_attachment_files as files
    projects, _, source, record, children = derived_images
    repo = ConversationAttachmentRepository(projects)
    original = repo.read(_PROJECT_ID, source.session_id, record.uri)[1]
    target = repo.read(_PROJECT_ID, children[0].session.session_id, record.uri)[1]
    target.unlink()

    def unsupported(*args):
        raise OSError('no hard links')

    def interrupted(source, output):
        output.write(source.read(2))
        raise OSError('full disk')

    ws = tmp_path / '.Tiance'
    monkeypatch.setattr(files.os, 'link', unsupported)
    with monkeypatch.context() as patch:
        patch.setattr(files, 'copyfileobj', interrupted)
        assert repair_inherited_attachments(ws, Event()).pending == 1
    assert not target.exists()
    assert repair_inherited_attachments(ws, Event()).repaired == 1
    assert not target.samefile(original)
    assert target.read_bytes() == original.read_bytes()
