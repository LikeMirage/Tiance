from base64 import b64encode
from datetime import UTC, datetime

import pytest
from PIL import Image

from app.core.errors import BadRequestError
from app.domain.llm.chat import (
    ChatCompletionRequest,
    ChatImageRef,
    ChatImageUrl,
    ChatMessage,
    ChatMessageContentPart,
    ChatMessageContentPartType,
    ChatMessageRole,
)
from app.domain.project import Project
from app.infra.file_workspace import FileWorkspaceStorage
from app.repositories.project.conversation_attachment_repository import (
    ATTACHMENTS_DIR,
    ConversationAttachmentRepository,
)
from app.repositories.project.conversation_repository import ProjectConversationRepository
from app.services.project.conversation_attachments import ConversationAttachmentService
from app.services.project.conversation_image_references import ConversationImageReferenceResolver

PROJECT_ID = "project-attachment-test"


@pytest.mark.parametrize("with_snapshot", [True, False])
def test_replay_legacy_feishu_png_reference_with_jpeg_bytes(tmp_path, with_snapshot):
    projects = _ProjectRepository(str(tmp_path))
    project_service = _ProjectService(str(tmp_path))
    session = ProjectConversationRepository(projects).create_session(
        PROJECT_ID, title="飞书收件", provider_id="provider", model_id="vision", reasoning_mode=None,
    )
    source = tmp_path / "远程收件" / "飞书" / "old-download" / "message.png"
    source.parent.mkdir(parents=True)
    Image.new("RGB", (11, 7)).save(source, "JPEG")
    original = source.read_bytes()
    storage = FileWorkspaceStorage()
    attachments = ConversationAttachmentService(ConversationAttachmentRepository(projects), project_service, storage)
    resolver = ConversationImageReferenceResolver(
        project_service, storage, attachment_service=attachments if with_snapshot else None,
    )
    request = _image_request(session.session_id, image_path=str(source), references=[])
    prepared = resolver.prepare(request)
    if with_snapshot:
        ref = prepared.messages[0].content_parts[0].image_ref
        assert (ref.name, ref.mime_type, ref.source_path) == ("message.jpg", "image/jpeg", str(source))
        assert attachments.read_image(PROJECT_ID, session.session_id, ref) == (original, "image/jpeg")
    url = resolver.resolve(prepared).messages[0].content_parts[0].image_url.url
    assert url == "data:image/jpeg;base64," + b64encode(original).decode("ascii")
    assert source.read_bytes() == original


def test_image_is_copied_to_session_and_remains_readable_after_source_delete(tmp_path):
    repository = ProjectConversationRepository(_ProjectRepository(str(tmp_path)))
    session = repository.create_session(
        PROJECT_ID,
        title="附件测试",
        provider_id="provider",
        model_id="model",
        reasoning_mode="balanced",
    )
    source = tmp_path / "source.png"
    Image.new("RGB", (10240, 100)).save(source)

    attachment_service = ConversationAttachmentService(
        ConversationAttachmentRepository(_ProjectRepository(str(tmp_path))),
        _ProjectService(str(tmp_path)),
        FileWorkspaceStorage(),
    )
    resolver = ConversationImageReferenceResolver(
        _ProjectService(str(tmp_path)),
        FileWorkspaceStorage(),
        attachment_service=attachment_service,
    )
    request = ChatCompletionRequest(
        provider_id="provider",
        model_id="vision",
        project_id=PROJECT_ID,
        session_id=session.session_id,
        messages=(
            ChatMessage(
                role=ChatMessageRole.USER,
                content="看图",
                content_parts=(
                    ChatMessageContentPart(
                        type=ChatMessageContentPartType.IMAGE_REF,
                        image_ref=ChatImageRef(
                            path="source.png",
                            mime_type="image/png",
                            source_path=str(source),
                        ),
                    ),
                ),
            ),
        ),
    )

    prepared = resolver.prepare(request)
    attachment_uri = prepared.messages[0].content_parts[0].image_ref.path
    source.unlink()
    resolved = resolver.resolve(prepared)

    assert attachment_uri.startswith("tiance-attachment://att_")
    assert resolved.messages[0].content_parts[-1].type == ChatMessageContentPartType.IMAGE_URL
    delivery, = resolved.image_deliveries
    assert (delivery.source_width, delivery.source_height) == (10240, 100)
    assert (delivery.sent_width, delivery.sent_height, delivery.max_long_edge_px) == (8192, 80, 8192)
    assert (tmp_path / ".Tiance" / "conversations" / "sessions" / session.session_id / ATTACHMENTS_DIR).is_dir()


def test_url_is_downloaded_once_and_saved_for_replay(tmp_path, monkeypatch):
    from io import BytesIO
    from app.services.project import conversation_attachments
    projects = _ProjectRepository(str(tmp_path))
    service = _ProjectService(str(tmp_path))
    storage = FileWorkspaceStorage()
    session = ProjectConversationRepository(projects).create_session(
        PROJECT_ID, title="URL", provider_id="provider", model_id="vision", reasoning_mode=None,
    )
    resolver = ConversationImageReferenceResolver(service, storage, attachment_service=ConversationAttachmentService(
        ConversationAttachmentRepository(projects), service, storage))
    buffer = BytesIO()
    Image.new("RGB", (24, 16)).save(buffer, "PNG")
    calls = []
    def download(url):
        calls.append(url)
        assert len(calls) == 1
        return buffer.getvalue()
    monkeypatch.setattr(conversation_attachments, "read_image_url", download)
    source = ChatImageUrl("https://example.test/temporary-link", "high")
    part = ChatMessageContentPart(type=ChatMessageContentPartType.IMAGE_URL, image_url=source)
    message = ChatMessage(role=ChatMessageRole.USER, content="图片", content_parts=(part,))
    request = ChatCompletionRequest("provider", "vision", (message,), project_id=PROJECT_ID, session_id=session.session_id)
    prepared = resolver.prepare(request)
    stored_ref = prepared.messages[0].content_parts[0].image_ref
    assert stored_ref.source_kind == "remote_image"
    for _ in range(2):
        sent = resolver.resolve(prepared)
        assert sent.image_deliveries[0].attachment_id == stored_ref.attachment_id
        assert sent.messages[0].content_parts[0].image_url.detail == "high"
    assert calls == [source.url]


def test_explicit_external_image_reference_is_copied_to_session(tmp_path):
    project_root = tmp_path / "project"
    project_root.mkdir()
    external_source = tmp_path / "downloads" / "external.png"
    external_source.parent.mkdir()
    external_source.write_bytes(b"\x89PNG\r\n\x1a\nexternal")
    repository = ProjectConversationRepository(_ProjectRepository(str(project_root)))
    session = repository.create_session(
        PROJECT_ID,
        title="外部附件测试",
        provider_id="provider",
        model_id="model",
        reasoning_mode="balanced",
    )
    attachment_repository = ConversationAttachmentRepository(
        _ProjectRepository(str(project_root))
    )
    resolver = ConversationImageReferenceResolver(
        _ProjectService(str(project_root)),
        FileWorkspaceStorage(),
        attachment_service=ConversationAttachmentService(
            attachment_repository,
            _ProjectService(str(project_root)),
            FileWorkspaceStorage(),
        ),
    )
    external_path = str(external_source)
    request = _image_request(
        session.session_id,
        image_path=external_path,
        references=[{
            "type": "file",
            "reference": {
                "displayPath": external_source.name,
                "fileName": external_source.name,
                "filePath": external_path,
                "id": "external-reference",
                "kind": "file",
                "projectId": None,
                "source": "external_path",
            },
        }],
    )

    prepared = resolver.prepare(request)
    prepared_ref = prepared.messages[0].content_parts[0].image_ref

    assert prepared_ref is not None
    assert prepared_ref.path.startswith("tiance-attachment://att_")
    assert prepared_ref.source_kind == "external_file"
    assert prepared_ref.source_path == external_path


def test_unreferenced_absolute_image_path_is_rejected(tmp_path):
    project_root = tmp_path / "project"
    project_root.mkdir()
    external_source = tmp_path / "external.png"
    external_source.write_bytes(b"\x89PNG\r\n\x1a\nexternal")
    repository = ProjectConversationRepository(_ProjectRepository(str(project_root)))
    session = repository.create_session(
        PROJECT_ID,
        title="未授权外部附件测试",
        provider_id="provider",
        model_id="model",
        reasoning_mode="balanced",
    )
    resolver = ConversationImageReferenceResolver(
        _ProjectService(str(project_root)),
        FileWorkspaceStorage(),
        attachment_service=ConversationAttachmentService(
            ConversationAttachmentRepository(_ProjectRepository(str(project_root))),
            _ProjectService(str(project_root)),
            FileWorkspaceStorage(),
        ),
    )

    with pytest.raises(BadRequestError, match="不是本消息明确引用的外部文件"):
        resolver.prepare(
            _image_request(
                session.session_id,
                image_path=str(external_source),
                references=[],
            )
        )


def test_fork_keeps_inherited_attachment_after_parent_is_deleted(tmp_path):
    project_repository = _ProjectRepository(str(tmp_path))
    conversation_repository = ProjectConversationRepository(project_repository)
    session = conversation_repository.create_session(
        PROJECT_ID,
        title="源会话",
        provider_id="provider",
        model_id="model",
        reasoning_mode="balanced",
    )
    attachment_repository = ConversationAttachmentRepository(project_repository)
    attachment = attachment_repository.save_bytes(
        PROJECT_ID,
        session.session_id,
        content=b"\x89PNG\r\n\x1a\nsource",
        suffix=".png",
        display_name="source.png",
        mime_type="image/png",
        source_kind="external_file",
        source_path="C:/source.png",
        created_at=datetime.now(UTC).isoformat(),
    )
    part = ChatMessageContentPart(
        type=ChatMessageContentPartType.IMAGE_REF,
        image_ref=ChatImageRef(
            path=attachment.uri,
            mime_type="image/png",
            attachment_id=attachment.attachment_id,
        ),
    )
    conversation_repository.append_message(
        PROJECT_ID,
        session.session_id,
        role="user",
        content="第一条",
        content_parts=(part,),
    )
    conversation_repository.append_message(
        PROJECT_ID,
        session.session_id,
        role="assistant",
        content="已看到",
    )
    source_message = conversation_repository.append_message(
        PROJECT_ID,
        session.session_id,
        role="user",
        content="从这里分支",
    )
    conversation_repository.save_session_runtime_status(
        PROJECT_ID,
        session.session_id,
        "idle",
    )

    fork = conversation_repository.fork_session(
        PROJECT_ID,
        session.session_id,
        source_message_id=source_message.message_id,
        draft="",
        references=[],
    )
    target_attachment = (
        tmp_path
        / ".Tiance"
        / "conversations"
        / "sessions"
        / fork.session.session_id
        / ATTACHMENTS_DIR
        / attachment.stored_name
    )
    assert target_attachment.is_file()
    assert target_attachment.read_bytes() == b"\x89PNG\r\n\x1a\nsource"
    _, parent_path = attachment_repository.read(PROJECT_ID, session.session_id, attachment.uri)
    assert parent_path.samefile(target_attachment)
    conversation_repository.delete_session(PROJECT_ID, session.session_id, session_ids=(session.session_id,))
    assert not parent_path.exists()
    record, path = attachment_repository.read(PROJECT_ID, fork.session.session_id, attachment.uri)
    assert record == attachment
    assert path.read_bytes() == b"\x89PNG\r\n\x1a\nsource"


class _ProjectRepository:
    def __init__(self, root_path: str):
        now = datetime.now(UTC).isoformat()
        self.project = Project(
            project_id=PROJECT_ID,
            name="attachment-test",
            root_path=root_path,
            is_default=False,
            sort_order=0,
            created_at=now,
            updated_at=now,
        )

    def get_project(self, project_id: str):
        return self.project if project_id == PROJECT_ID else None


class _ProjectService:
    def __init__(self, root_path: str):
        self._project = _ProjectRepository(root_path).project

    def get_project(self, project_id: str):
        return self._project if project_id == PROJECT_ID else None


def _image_request(
    session_id: str,
    *,
    image_path: str,
    references: list[dict],
) -> ChatCompletionRequest:
    return ChatCompletionRequest(
        provider_id="provider",
        model_id="vision",
        project_id=PROJECT_ID,
        session_id=session_id,
        messages=(
            ChatMessage(
                role=ChatMessageRole.USER,
                content="看图",
                content_parts=(
                    ChatMessageContentPart(
                        type=ChatMessageContentPartType.IMAGE_REF,
                        image_ref=ChatImageRef(
                            path=image_path,
                            mime_type="image/png",
                        ),
                    ),
                ),
                internal_metadata={"conversation_references": references},
            ),
        ),
    )
