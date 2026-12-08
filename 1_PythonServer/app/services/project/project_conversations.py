from datetime import UTC, datetime
from functools import lru_cache
from typing import Protocol

from app.core.errors import NotFoundError
from app.infra.conversation_runtime import conversation_runtime
from app.infra.workspace_catalog_changes import workspace_catalog_changes
from app.domain.project.project_conversation import (
    ProjectConversationMessage,
    ProjectConversationMessageRole,
    ProjectConversationMessageStatus,
    ProjectConversationMessagePage,
    ProjectConversationMessageTurn,
    ProjectConversationRunOutcome,
    ProjectConversationNamingCallRecord,
    ProjectConversationSession,
    ProjectConversationSessionState,
)
from app.domain.project.conversation_branch import (
    ChildSessionFolder,
    ProjectConversationBranchNode,
    ProjectConversationForkResult,
    ProjectConversationMessageVariant,
)
from app.domain.project.conversation_branch_overview import (
    ProjectConversationBranchGroup,
    ProjectConversationBranchGroupDetail,
    build_conversation_branch_group_detail,
    build_conversation_branch_groups,
)
from app.domain.llm.chat import (
    ChatMessageContentPart,
    ChatProtocolContinuation,
    ChatToolCall,
)
from app.repositories.project.conversation_repository import (
    ProjectConversationRepository,
    get_project_conversation_repository,
)


class ConversationActivityRecorder(Protocol):
    def record_conversation_created(self, session: ProjectConversationSession) -> bool: ...

    def record_user_message_sent(self, message: ProjectConversationMessage) -> bool: ...

    def record_ai_run_elapsed(
        self,
        *,
        run_id: str,
        project_id: str,
        session_id: str,
        user_message_id: str,
        started_at: str,
        finished_at: str | None,
        elapsed_ms: int | None,
    ) -> bool: ...


class ProjectConversationService:
    def __init__(
        self,
        repository: ProjectConversationRepository,
        activity_recorder: ConversationActivityRecorder | None = None,
    ) -> None:
        self._repository = repository
        self._activity_recorder = activity_recorder

    def list_sessions(self, project_id: str) -> tuple[ProjectConversationSession, ...]:
        return self._repository.list_sessions(project_id)

    def get_session(self, project_id: str, session_id: str) -> ProjectConversationSession | None:
        return self._repository.get_session(project_id, session_id)

    def record_user_message_sent(self, message: ProjectConversationMessage) -> None:
        if self._activity_recorder is not None:
            self._activity_recorder.record_user_message_sent(message)

    def record_ai_run_elapsed(
        self,
        user_message: ProjectConversationMessage,
        *,
        run_id: str,
        project_id: str,
        assistant_message: ProjectConversationMessage | None,
        elapsed_ms: int | None,
    ) -> None:
        if self._activity_recorder is None:
            return
        self._activity_recorder.record_ai_run_elapsed(
            run_id=run_id,
            project_id=project_id,
            session_id=user_message.session_id,
            user_message_id=user_message.message_id,
            started_at=user_message.created_at,
            finished_at=None,
            elapsed_ms=elapsed_ms,
        )

    def list_branch_graph(
        self,
        project_id: str,
    ) -> tuple[
        tuple[ProjectConversationBranchNode, ...],
        tuple[ProjectConversationMessageVariant, ...],
    ]:
        return self._repository.list_branch_graph(project_id)

    def get_overview_data(
        self,
        project_id: str,
    ) -> tuple[
        tuple[ProjectConversationSession, ...],
        tuple[ProjectConversationBranchNode, ...],
        str | None,
        dict[str, ProjectConversationSessionState],
    ]:
        sessions, branches, active_id, states = self._repository.get_overview_data(project_id)
        return sessions, branches, active_id, conversation_runtime.project_states(project_id, states)

    def get_list_data(self, project_id: str, *, summaries_only: bool = False, session_id: str | None = None):
        *data, states = self._repository.get_list_data(project_id, summaries_only=summaries_only, session_id=session_id)
        return (*data, conversation_runtime.project_states(project_id, states))

    def get_cache_affinity_id(self, project_id: str, session_id: str) -> str:
        return self._repository.get_cache_affinity_id(project_id, session_id)

    def list_branch_groups(
        self,
        project_id: str,
    ) -> tuple[ProjectConversationBranchGroup, ...]:
        sessions = self.list_sessions(project_id)
        branch_nodes, _message_variants = self.list_branch_graph(project_id)
        return build_conversation_branch_groups(sessions, branch_nodes)

    def get_branch_group_detail(
        self,
        project_id: str,
        group_id: str,
    ) -> ProjectConversationBranchGroupDetail:
        groups = self.list_branch_groups(project_id)
        group = next((item for item in groups if item.group_id == group_id), None)
        if group is None:
            raise NotFoundError(f"Conversation branch group '{group_id}' was not found.")
        sessions_by_id = {
            session.session_id: session
            for session in self.list_sessions(project_id)
        }
        session_messages = tuple(
            (
                sessions_by_id[session_id],
                self.list_messages(project_id, session_id),
            )
            for session_id in group.session_ids
            if session_id in sessions_by_id
        )
        return build_conversation_branch_group_detail(group, session_messages)

    def get_state(
        self,
        project_id: str,
    ) -> tuple[str | None, dict[str, ProjectConversationSessionState]]:
        active_id, states = self._repository.get_state(project_id)
        return active_id, conversation_runtime.project_states(project_id, states)

    def get_draft(self, project_id: str, session_id: str) -> str:
        return self._repository.get_draft(project_id, session_id)

    def edit_draft(self, project_id: str, session_id: str, base: str, draft: str, origin: str) -> dict:
        applied, current = self._repository.edit_draft(project_id, session_id, base, draft)
        if applied and base != draft:
            workspace_catalog_changes.publish_draft(project_id, session_id, origin)
        return {"applied": applied, "draft": current}

    def save_state(
        self,
        project_id: str,
        *,
        active_session_id: str | None,
        should_update_active_session: bool,
        session_runtime_statuses: dict[str, str],
        session_drafts: dict[str, str],
        session_references: dict[str, list[dict]],
        include_full_state: bool = True,
    ) -> tuple[str | None, dict[str, ProjectConversationSessionState]]:
        active_id, states = self._repository.save_state(
            project_id,
            active_session_id=active_session_id,
            should_update_active_session=should_update_active_session,
            session_runtime_statuses=session_runtime_statuses,
            session_drafts=session_drafts,
            session_references=session_references,
            include_full_state=include_full_state,
        )
        for session_id in session_drafts:
            workspace_catalog_changes.publish_draft(project_id, session_id)
        return active_id, conversation_runtime.project_states(project_id, states)

    def create_child_folder(self, project_id: str, parent_session_id: str, name: str | None = None) -> ChildSessionFolder:
        folder = self._repository.create_child_folder(project_id, parent_session_id, name)
        workspace_catalog_changes.publish(project_id)
        return folder

    def rename_child_folder(self, project_id: str, owner_id: str, folder_id: str, name: str) -> ChildSessionFolder:
        folder = self._repository.rename_child_folder(project_id, owner_id, folder_id, name)
        workspace_catalog_changes.publish(project_id)
        return folder

    def list_child_folders(self, project_id: str, owner_id: str) -> list[dict]:
        return self._repository.list_child_folders(project_id, owner_id)

    def move_child_sessions(self, project_id: str, owner_id: str, folder_id: str, session_ids: list[str]) -> list[str]:
        changed = self._repository.move_child_sessions(project_id, owner_id, folder_id, session_ids)
        if changed:
            workspace_catalog_changes.publish(project_id)
        return changed

    def folder_session_ids(self, project_id: str, owner_id: str, folder_id: str) -> tuple[str, ...]:
        return self._repository.folder_session_ids(project_id, owner_id, folder_id)

    def delete_child_folder(self, project_id: str, owner_id: str, folder_id: str, confirmed_ids: tuple[str, ...],
                            protected_session_id: str | None = None) -> None:
        self._repository.delete_child_folder(project_id, owner_id, folder_id, confirmed_ids, protected_session_id)
        workspace_catalog_changes.publish(project_id)

    def create_session(
        self,
        project_id: str,
        *,
        title: str | None = None,
        provider_id: str | None = None,
        model_id: str | None = None,
        reasoning_mode: str | None = None,
        manual_title: bool = False,
        set_active: bool = True,
        settings: dict | None = None,
        role_project_id: str | None = None,
        parent_session_id: str | None = None,
        folder_id: str | None = None,
        folder_name: str | None = None,
        created_by: str = "user",
        inherit_configuration: bool = True,
        reasoning_mode_set: bool = False,
    ) -> ProjectConversationSession:
        session = self._repository.create_session(
            project_id,
            title=title,
            provider_id=provider_id,
            model_id=model_id,
            reasoning_mode=reasoning_mode,
            manual_title=manual_title,
            set_active=set_active,
            settings=settings,
            role_project_id=role_project_id,
            parent_session_id=parent_session_id,
            folder_id=folder_id,
            folder_name=folder_name,
            created_by=created_by,
            inherit_configuration=inherit_configuration,
            reasoning_mode_set=reasoning_mode_set,
        )
        self._record_conversation_created(session)
        workspace_catalog_changes.publish(project_id)
        return session

    def list_grouped_sessions(self, project_id, owner_id, folder_id, folder_name):
        folder, rows = self._repository.grouped_session_activity(project_id, owner_id, folder_id, folder_name)
        starts = conversation_runtime.active_start_times(project_id, (row[0] for row in rows))
        now = datetime.now(UTC)
        sessions = []
        for session_id, title, stored_status, completed_at, error_at in rows:
            start = starts.get(session_id)
            status = conversation_runtime.effective_status(stored_status, start is not None)
            entry = {"session_id": session_id, "title": title, "runtime_status": status}
            if start is not None:
                entry.update(started_at=start.isoformat(), elapsed_seconds=max(0, int((now - start).total_seconds())))
            elif status == "error":
                entry["error_at"] = error_at
            else:
                entry["last_reply_completed_at"] = completed_at
            sessions.append(entry)
        return {"folder_id": folder["folder_id"], "folder_name": folder["name"], "sessions": sessions}

    def create_grouped_sessions(self, project_id, owner_id, folder_name, titles, **configuration):
        sessions = self._repository.create_grouped_sessions(project_id, owner_id, folder_name, titles, **configuration)
        for session in sessions:
            self._record_conversation_created(session)
        workspace_catalog_changes.publish(project_id)
        return sessions

    def update_session(
        self,
        project_id: str,
        session_id: str,
        *,
        title: str | None = None,
        should_update_title: bool = False,
        provider_id: str | None = None,
        should_update_provider: bool = False,
        model_id: str | None = None,
        should_update_model: bool = False,
        reasoning_mode: str | None = None,
        should_update_reasoning: bool = False,
        manual_title: bool | None = None,
        should_update_manual_title: bool = False,
        settings: dict | None = None,
        should_update_settings: bool = False,
        role_project_id: str | None = None,
        should_update_role_project_id: bool = False,
    ) -> ProjectConversationSession:
        session = self._repository.update_session(
            project_id,
            session_id,
            title=title,
            should_update_title=should_update_title,
            provider_id=provider_id,
            should_update_provider=should_update_provider,
            model_id=model_id,
            should_update_model=should_update_model,
            reasoning_mode=reasoning_mode,
            should_update_reasoning=should_update_reasoning,
            manual_title=manual_title,
            should_update_manual_title=should_update_manual_title,
            settings=settings,
            should_update_settings=should_update_settings,
            role_project_id=role_project_id,
            should_update_role_project_id=should_update_role_project_id,
        )
        workspace_catalog_changes.publish(project_id)
        return session

    def set_session_pinned(
        self,
        project_id: str,
        session_id: str,
        *,
        pinned: bool,
    ) -> ProjectConversationSession:
        session = self._repository.set_session_pinned(
            project_id,
            session_id,
            pinned=pinned,
        )
        workspace_catalog_changes.publish(project_id)
        return session

    def validate_session_deletion(
        self,
        project_id: str,
        session_id: str | None,
        *,
        session_ids: tuple[str, ...],
        protected_session_id: str | None = None,
    ) -> tuple[str, ...]:
        return self._repository.validate_session_deletion(
            project_id,
            session_id,
            session_ids=session_ids,
            protected_session_id=protected_session_id,
        )

    def delete_session(
        self,
        project_id: str,
        session_id: str | None,
        *,
        session_ids: tuple[str, ...],
        protected_session_id: str | None = None,
    ) -> None:
        replacement = self._repository.delete_session(
            project_id,
            session_id,
            session_ids=session_ids,
            protected_session_id=protected_session_id,
        )
        if replacement is not None:
            self._record_conversation_created(replacement)
        workspace_catalog_changes.publish(project_id)

    def fork_session(
        self,
        project_id: str,
        source_session_id: str,
        *,
        source_message_id: str | None,
        draft: str | None,
        references: list[dict] | None,
        created_by: str = "user",
        configuration: dict | None = None,
        folder_name: str | None = None,
    ) -> ProjectConversationForkResult:
        result = self._repository.fork_session(
            project_id,
            source_session_id,
            source_message_id=source_message_id,
            draft=draft,
            references=references,
            created_by=created_by,
            configuration=configuration,
            folder_name=folder_name,
        )
        self._record_conversation_created(result.session)
        workspace_catalog_changes.publish(project_id)
        return result

    def _record_conversation_created(self, session: ProjectConversationSession) -> None:
        if self._activity_recorder is not None:
            self._activity_recorder.record_conversation_created(session)

    def save_session_runtime_status(
        self,
        project_id: str,
        session_id: str,
        runtime_status: str,
    ) -> None:
        self._repository.save_session_runtime_status(
            project_id,
            session_id,
            runtime_status,
        )
        workspace_catalog_changes.publish(project_id)

    def reconcile_missing_run_runtime_status(
        self,
        project_id: str,
        session_id: str,
    ) -> None:
        if conversation_runtime.is_running(project_id, session_id):
            return
        _active_session_id, session_states = self._repository.get_state(project_id)
        state = session_states.get(session_id)
        if state is None:
            return
        if state.runtime_status == "running":
            self.save_session_runtime_status(project_id, session_id, "idle")

    def list_messages(
        self,
        project_id: str,
        session_id: str,
    ) -> tuple[ProjectConversationMessage, ...]:
        return self._repository.list_messages(project_id, session_id)

    def get_latest_message(
        self, project_id: str, session_id: str,
    ) -> ProjectConversationMessage | None:
        return self._repository.get_latest_message(project_id, session_id)

    def list_messages_page(
        self,
        project_id: str,
        session_id: str,
        *,
        limit: int | None = None,
        turn_limit: int | None = None,
        before_message_id: str | None = None,
        after_message_id: str | None = None,
    ) -> ProjectConversationMessagePage:
        return self._repository.list_messages_page(
            project_id,
            session_id,
            limit=limit,
            turn_limit=turn_limit,
            before_message_id=before_message_id,
            after_message_id=after_message_id,
        )

    def message_sync_target(self, project_id: str, session_id: str):
        return self._repository.message_sync_target(project_id, session_id)

    def get_message(self, project_id: str, session_id: str, message_id: str) -> ProjectConversationMessage:
        return self._repository.get_message(project_id, session_id, message_id)

    def message_navigation(self, project_id: str, session_id: str, *, query: str = ""):
        return self._repository.message_navigation(project_id, session_id, query=query)

    def recent_history(self, project_id: str, session_id: str, *, limit: int):
        return self._repository.recent_history(project_id, session_id, limit=limit)

    def get_message_turn(
        self,
        project_id: str,
        session_id: str,
        user_message_id: str,
    ) -> ProjectConversationMessageTurn:
        return self._repository.get_message_turn(
            project_id,
            session_id,
            user_message_id,
        )

    def accept_submission(
        self, project_id: str, session_id: str, *, run_id: str,
        user_fields: dict, existing_user: ProjectConversationMessage | None, submission: dict,
    ) -> ProjectConversationMessage:
        message = self._repository.accept_submission(
            project_id, session_id, run_id=run_id, user_fields=user_fields,
            existing_user=existing_user, submission=submission,
        )
        return message

    def received_content_parts_match(
        self, project_id: str, session_id: str, message_id: str,
        content_parts: tuple[ChatMessageContentPart, ...],
    ) -> bool:
        return self._repository.received_content_parts_match(project_id, session_id, message_id, content_parts)

    def save_prepared_content_parts(
        self, project_id: str, session_id: str, message_id: str, *,
        expected: tuple[ChatMessageContentPart, ...], prepared: tuple[ChatMessageContentPart, ...],
    ) -> ProjectConversationMessage:
        return self._repository.save_prepared_content_parts(
            project_id, session_id, message_id, expected=expected, prepared=prepared,
        )

    def begin_run(
        self,
        project_id: str,
        session_id: str,
        *,
        run_id: str,
        user_message_id: str,
        started_at: str,
    ) -> None:
        self._repository.begin_run(
            project_id,
            session_id,
            run_id=run_id,
            user_message_id=user_message_id,
            started_at=started_at,
        )

    def acknowledge_reply(self, project_id: str, session_id: str, message_id: str) -> bool:
        changed = self._repository.acknowledge_reply(project_id, session_id, message_id)
        if changed:
            workspace_catalog_changes.publish(project_id)
        return changed

    def settle_run(
        self,
        project_id: str,
        session_id: str,
        *,
        run_id: str,
        status: str,
        error_code: str | None,
        error_message: str | None,
        attempt_count: int,
        settled_at: str,
        unread_reply_id: str | None = None,
    ) -> bool:
        return self._repository.settle_run(
            project_id,
            session_id,
            run_id=run_id,
            status=status,
            error_code=error_code,
            error_message=error_message,
            attempt_count=attempt_count,
            settled_at=settled_at,
            unread_reply_id=unread_reply_id,
        )

    def get_run(
        self,
        project_id: str,
        session_id: str,
        run_id: str,
    ) -> ProjectConversationRunOutcome | None:
        return self._repository.get_run(project_id, session_id, run_id)

    def append_status_notice(
        self, project_id: str, session_id: str, *, name: str, content: str,
        status: ProjectConversationMessageStatus, message_id: str | None,
    ) -> ProjectConversationMessage | None:
        return self._repository.append_status_notice(
            project_id, session_id, name=name, content=content,
            status=status, message_id=message_id,
        )

    def append_message(
        self,
        project_id: str,
        session_id: str,
        *,
        role: ProjectConversationMessageRole,
        content: str,
        thinking_content: str = "",
        usage: dict | None = None,
        context_tokens: int | None = None,
        context_tokens_estimated: bool = False,
        provider_id: str | None = None,
        model_id: str | None = None,
        name: str | None = None,
        tool_call_id: str | None = None,
        tool_calls: tuple[ChatToolCall, ...] = (),
        protocol_continuation: ChatProtocolContinuation | None = None,
        content_parts: tuple[ChatMessageContentPart, ...] = (),
        references: list[dict] | None = None,
        status: ProjectConversationMessageStatus = "done",
        sync_session_model: bool = True,
        message_id: str | None = None,
        finish_reason: str | None = None,
        include_in_context: bool = True,
        message_source: str | None = None,
        continuation_of: str | None = None,
    ) -> ProjectConversationMessage:
        return self._repository.append_message(
            project_id,
            session_id,
            role=role,
            content=content,
            thinking_content=thinking_content,
            usage=usage,
            context_tokens=context_tokens,
            context_tokens_estimated=context_tokens_estimated,
            provider_id=provider_id,
            model_id=model_id,
            name=name,
            tool_call_id=tool_call_id,
            tool_calls=tool_calls,
            protocol_continuation=protocol_continuation,
            content_parts=content_parts,
            references=references,
            status=status,
            sync_session_model=sync_session_model,
            message_id=message_id,
            finish_reason=finish_reason,
            include_in_context=include_in_context,
            message_source=message_source,
            continuation_of=continuation_of,
        )

    def insert_system_message_after(
        self,
        project_id: str,
        session_id: str,
        *,
        after_message_id: str,
        content: str,
        name: str | None = None,
        status: ProjectConversationMessageStatus = "done",
    ) -> ProjectConversationMessage:
        return self._repository.insert_system_message_after(
            project_id,
            session_id,
            after_message_id=after_message_id,
            content=content,
            name=name,
            status=status,
        )

    def cancel_assistant_message(
        self,
        project_id: str,
        session_id: str,
        message_id: str,
        *,
        usage: dict | None = None,
        context_tokens: int | None = None,
        context_tokens_estimated: bool = False,
    ) -> ProjectConversationMessage:
        return self._repository.cancel_assistant_message(
            project_id,
            session_id,
            message_id,
            usage=usage,
            context_tokens=context_tokens,
            context_tokens_estimated=context_tokens_estimated,
        )

    def append_naming_call_record(
        self,
        project_id: str,
        session_id: str,
        record: ProjectConversationNamingCallRecord,
    ) -> None:
        self._repository.append_naming_call_record(project_id, session_id, record)

    def append_model_exchange(
        self,
        project_id: str,
        session_id: str,
        payload: dict,
    ) -> None:
        self._repository.append_model_exchange(project_id, session_id, payload)

    def write_injection_preview(
        self,
        project_id: str,
        session_id: str,
        payload: dict,
    ) -> None:
        self._repository.write_injection_preview(project_id, session_id, payload)


@lru_cache
def get_project_conversation_service() -> ProjectConversationService:
    from app.services.workspace_activity import get_workspace_activity_service

    return ProjectConversationService(
        get_project_conversation_repository(),
        get_workspace_activity_service(),
    )
