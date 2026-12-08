from dataclasses import replace
from pathlib import Path
from shutil import rmtree
from contextlib import contextmanager

from app.core.errors import ConflictError, NotFoundError
from app.domain.project.project_conversation import (
    ProjectConversationSession,
    ProjectConversationSessionSettings,
    conversation_session_configuration_hash,
)
from app.repositories.project.conversation_branch_store import (
    RELATION_KIND_CHILD,
    ConversationBranchStore,
)
from app.repositories.project.conversation_serialization import (
    _merge_session_settings,
    _new_session_id,
    _optional_reasoning_mode,
    _utc_now,
)
from app.repositories.project.conversation_storage import conversation_write_lock
from app.repositories.project.conversation_stores import (
    ConversationMessageStore,
    ConversationSessionStore,
)


class ProjectConversationRelationRepository:
    """Creates a fresh child session and its lineage edge as one repository action."""

    def __init__(
        self,
        *,
        session_store: ConversationSessionStore,
        message_store: ConversationMessageStore,
        branch_store: ConversationBranchStore,
    ) -> None:
        self._session_store = session_store
        self._message_store = message_store
        self._branch_store = branch_store

    def create_child_sessions(
        self,
        project_id: str,
        parent_session_id: str,
        *,
        titles: list[str | None],
        created_by: str,
        folder_id: str | None,
        folder_name: str | None,
        provider_id: str | None,
        model_id: str | None,
        reasoning_mode: str | None,
        manual_title: bool,
        set_active: bool,
        settings: dict | None,
        role_project_id: str | None = None,
        inherit_configuration: bool = True,
        reasoning_mode_set: bool = False,
    ) -> list[ProjectConversationSession]:
        conversations_dir = self._session_store.conversations_dir(
            project_id,
            for_write=True,
        )
        with _created_directories() as directories, conversation_write_lock(conversations_dir):
            parent_session = self._session_store.read_session(
                project_id,
                parent_session_id,
            )
            if parent_session is None:
                raise NotFoundError(
                    f"Conversation session '{parent_session_id}' was not found."
                )
            if (provider_id is None) != (model_id is None):
                raise ConflictError("覆盖子会话模型时必须同时指定供应商和模型。")

            graph = self._branch_store.read_graph(conversations_dir)
            now = _utc_now()
            parent_node = self._branch_store.ensure_root_node(
                graph,
                parent_session,
                created_at=parent_session.created_at or now,
            )
            sessions = []
            first_sequence = self._session_store.next_sequence_number(conversations_dir)
            for offset, title in enumerate(titles):
                session_id = _new_session_id()
                self._branch_store.create_child_node(
                    graph,
                    parent=parent_node,
                    session_id=session_id,
                    created_at=now,
                    created_by=created_by,
                    folder_id=folder_id,
                    folder_name=folder_name,
                    relation_kind=RELATION_KIND_CHILD,
                    source_message_id=None,
                )
                session = ProjectConversationSession(
                    session_id=session_id,
                    sequence_number=first_sequence + offset,
                    title=title.strip() if title and title.strip() else "新对话",
                    provider_id=(
                        provider_id
                        if provider_id is not None or not inherit_configuration
                        else parent_session.provider_id
                    ),
                    model_id=(
                        model_id
                        if model_id is not None or not inherit_configuration
                        else parent_session.model_id
                    ),
                    reasoning_mode=(
                        _optional_reasoning_mode(reasoning_mode)
                        if reasoning_mode is not None or reasoning_mode_set or not inherit_configuration
                        else parent_session.reasoning_mode
                    ),
                    created_at=now,
                    updated_at=now,
                    message_count=0,
                    manual_title=manual_title,
                    settings=_merge_session_settings(parent_session.settings if inherit_configuration else ProjectConversationSessionSettings(), settings),
                    role_project_id=role_project_id or (parent_session.role_project_id if inherit_configuration else None),
                    role_configuration_hash=parent_session.role_configuration_hash if inherit_configuration else None,
                )
                if role_project_id:
                    session = replace(
                        session,
                        role_configuration_hash=conversation_session_configuration_hash(
                            session
                        ),
                    )
                elif inherit_configuration and (
                    conversation_session_configuration_hash(session)
                    != conversation_session_configuration_hash(parent_session)
                ):
                    session = replace(session, role_project_id=None, role_configuration_hash=None)

                target_session_dir = self._session_store.session_dir(
                    project_id,
                    session_id,
                    for_write=True,
                )

                target_session_dir.mkdir(parents=True, exist_ok=False)
                directories.append(target_session_dir)
                self._session_store.write_session(target_session_dir, session)
                self._message_store.ensure_messages_file(target_session_dir)
                sessions.append(session)
            if set_active:
                index = self._session_store.read_index(conversations_dir)
                index["active_session_id"] = sessions[-1].session_id
                self._session_store.write_index(conversations_dir, index)
            self._branch_store.write_graph(conversations_dir, graph)
            return sessions


@contextmanager
def _created_directories():
    directories: list[Path] = []
    try:
        yield directories
    except BaseException:
        for directory in reversed(directories):
            rmtree(directory, ignore_errors=True)
        raise
