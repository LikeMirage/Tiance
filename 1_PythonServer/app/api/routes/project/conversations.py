import asyncio
from dataclasses import asdict
from functools import partial
from typing import Literal

from fastapi import WebSocket, APIRouter, Query, status

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.domain.project.conversation_branch import ChildSessionFolder
from app.core.shutdown_tasks import finish_thread, shutdown_tasks
from app.schemas.llm.usage import LlmSessionUsageSummaryResponse
from app.schemas.project import (
    ApplyConversationRoleRequest,
    ConversationImageAttachmentCreateRequest,
    ConversationImageAttachmentResponse,
    ProjectConversationBranchGroupDetailResponse,
    ProjectConversationBranchGroupListResponse,
    ProjectConversationBranchGroupResponse,
    ProjectConversationCreateRequest,
    ProjectConversationDeleteRequest,
    ProjectConversationDataViewResponse,
    ProjectConversationForkRequest,
    ProjectConversationForkResponse,
    ProjectConversationListResponse,
    ProjectConversationMessageListResponse,
    ProjectConversationMessageResponse,
    ProjectConversationMessageTurnResponse,
    ProjectConversationRunAttemptFailureResponse,
    ProjectConversationRunOutcomeResponse,
    ProjectConversationBranchNodeResponse,
    ProjectConversationMessageVariantResponse,
    ProjectConversationSessionResponse,
    ProjectConversationSessionPinRequest,
    ProjectConversationSessionStateResponse,
    ProjectConversationSessionUpdateRequest,
    ProjectConversationStateResponse,
    ProjectConversationStateSaveRequest,
    SaveConversationAsRoleRequest,
    SaveConversationAsRoleResponse,
)
from app.schemas.project.project_conversations import (
    ConversationCompactionRequest, ConversationCompactionState,
    ChildSessionFolderCreateRequest, ChildSessionFolderDeleteRequest, ChildSessionFolderMoveRequest,
    ChildSessionFolderRenameRequest, ConversationDraftEdit, ConversationReplyReadRequest, GroupedConversationCreateRequest,
)
from app.schemas.project.projects import ProjectResponse
from app.schemas.project.project_conversations import ProjectConversationNavigationResponse, ProjectConversationCloneRequest
from app.services.application.role_configuration import (
    get_role_configuration_application_service,
)
from app.services.llm.usage import get_llm_usage_service
from app.services.project import (
    get_project_conversation_service,
    get_project_service,
)
from app.services.project.conversation_background_tasks import (
    get_conversation_background_task_registry,
)
from app.services.project.conversation_memory import get_project_conversation_memory_service
from app.services.project.conversation_stream import get_project_conversation_stream_service
from app.services.project.conversation_audit import get_conversation_audit_service
from app.services.project.conversation_run_manager import get_conversation_run_manager
from app.services.project.conversation_attachments import (
    get_conversation_attachment_service,
)
from app.repositories.project.conversation_data_view_repository import (
    ConversationDataViewName,
    ConversationDataViewRepository,
)
from app.repositories.project.project_repository import get_project_repository

router = APIRouter(prefix="/projects", tags=["projects"])


@router.get("/{project_id}/conversations/{session_id}/compaction", response_model=ConversationCompactionState)
async def read_compaction_state(project_id: str, session_id: str, detail: bool = True):
    return await get_project_conversation_memory_service().compaction_state(project_id, session_id, detail=detail)


@router.post("/{project_id}/conversations/{session_id}/compaction", response_model=ConversationCompactionState)
async def start_compaction(project_id: str, session_id: str, payload: ConversationCompactionRequest):
    get_project_conversation_stream_service()  # Bind the runner even before the first chat request.
    return await get_project_conversation_memory_service().start_manual_compaction(
        project_id, session_id, blocking=payload.mode == "blocking",
    )


@router.get(
    "/{project_id}/conversations/data-view",
    response_model=ProjectConversationDataViewResponse,
    summary="Read a conversation data dashboard view",
)
def read_conversation_data_view(
    project_id: str,
    name: ConversationDataViewName = Query(...),
    session_id: str | None = Query(default=None),
    page: int | None = Query(default=None, ge=1),
    page_size: int = Query(default=50, ge=1),
) -> ProjectConversationDataViewResponse:
    view = ConversationDataViewRepository(
        get_project_repository(),
    ).read(
        project_id,
        name=name,
        session_id=session_id,
        page=page,
        page_size=page_size,
    )
    return ProjectConversationDataViewResponse(
        project_id=project_id,
        session_id=session_id,
        name=name,
        content=view.content,
        revision_ms=view.revision_ms,
        total_count=view.total_count,
        page=view.page,
        page_size=view.page_size,
        total_pages=view.total_pages,
        has_previous=view.has_previous,
        has_next=view.has_next,
    )
@router.post(
    "/{project_id}/conversations/{session_id}/attachments/images",
    response_model=ConversationImageAttachmentResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Save an image as a session-owned conversation attachment",
)
def create_conversation_image_attachment(
    project_id: str,
    session_id: str,
    payload: ConversationImageAttachmentCreateRequest,
) -> ConversationImageAttachmentResponse:
    image_ref = get_conversation_attachment_service().save_uploaded_image(
        project_id,
        session_id,
        filename=payload.filename,
        mime_type=payload.mime_type,
        data_base64=payload.data_base64,
        source_kind=payload.source_kind,
        source_path=payload.source_path,
    )
    return ConversationImageAttachmentResponse.from_domain(
        project_id=project_id,
        session_id=session_id,
        image_ref=image_ref,
    )


@router.get(
    "/{project_id}/conversation-branches",
    response_model=ProjectConversationBranchGroupListResponse,
    summary="List project conversation branch groups",
)
async def list_project_conversation_branch_groups(
    project_id: str,
) -> ProjectConversationBranchGroupListResponse:
    groups = await asyncio.to_thread(
        get_project_conversation_service().list_branch_groups,
        project_id,
    )
    items = [
        ProjectConversationBranchGroupResponse.from_domain(group)
        for group in groups
    ]
    return ProjectConversationBranchGroupListResponse(
        project_id=project_id,
        count=len(items),
        items=items,
    )


@router.get(
    "/{project_id}/conversation-branches/{group_id}",
    response_model=ProjectConversationBranchGroupDetailResponse,
    summary="Get a project conversation branch group",
)
async def get_project_conversation_branch_group(
    project_id: str,
    group_id: str,
) -> ProjectConversationBranchGroupDetailResponse:
    detail = await asyncio.to_thread(
        get_project_conversation_service().get_branch_group_detail,
        project_id,
        group_id,
    )
    return ProjectConversationBranchGroupDetailResponse.from_domain(project_id, detail)


@router.get(
    "/{project_id}/conversations",
    response_model=ProjectConversationListResponse,
    summary="List project conversation sessions",
)
def list_project_conversations(project_id: str) -> ProjectConversationListResponse:
    service = get_project_conversation_service()
    (
        revision,
        sessions,
        branch_nodes,
        message_variants,
        active_session_id,
        session_states,
    ) = service.get_list_data(project_id)
    items = [ProjectConversationSessionResponse.from_domain(session) for session in sessions]
    return ProjectConversationListResponse(
        project_id=project_id,
        revision=revision,
        count=len(items),
        active_session_id=active_session_id,
        session_states={
            session_id: ProjectConversationSessionStateResponse.from_domain(state)
            for session_id, state in session_states.items()
        },
        items=items,
        branch_nodes=[
            ProjectConversationBranchNodeResponse.from_domain(node)
            for node in branch_nodes
        ],
        message_variants=[
            ProjectConversationMessageVariantResponse.from_domain(variant)
            for variant in message_variants
        ],
    )


@router.get("/{project_id}/conversations/summaries", summary="List session summaries without settings or drafts")
def list_project_conversation_summaries(project_id: str) -> dict:
    revision, sessions, branch_nodes, variants, active_id, states = (
        get_project_conversation_service().get_list_data(project_id, summaries_only=True)
    )
    items = []
    for session in sessions:
        item = ProjectConversationSessionResponse.from_domain(session).model_dump(
            exclude={"settings", "role_status"}, mode="json",
        )
        items.append(item)
    return {
        "project_id": project_id, "revision": revision, "count": len(items),
        "active_session_id": active_id, "items": items,
        "session_states": {
            key: ProjectConversationSessionStateResponse.from_domain(state).model_dump(
                exclude={"draft", "references"}, mode="json",
            ) for key, state in states.items()
        },
        "branch_nodes": [ProjectConversationBranchNodeResponse.from_domain(node) for node in branch_nodes],
        "message_variants": [ProjectConversationMessageVariantResponse.from_domain(variant) for variant in variants],
    }


@router.post("/{project_id}/conversations/{session_id}/read-reply", summary="Acknowledge a displayed reply")
def acknowledge_conversation_reply(project_id: str, session_id: str, payload: ConversationReplyReadRequest) -> bool:
    return get_project_conversation_service().acknowledge_reply(project_id, session_id, payload.message_id)


@router.get("/{project_id}/conversations/{session_id}/detail", summary="Read one session settings and draft snapshot")
def get_project_conversation_detail(project_id: str, session_id: str) -> dict:
    revision, sessions, _nodes, _variants, _active, states = (
        get_project_conversation_service().get_list_data(project_id, session_id=session_id)
    )
    if not sessions:
        raise NotFoundError(f"Conversation session '{session_id}' was not found.")
    return {
        "project_id": project_id, "revision": revision,
        "session": ProjectConversationSessionResponse.from_domain(sessions[0]),
        "state": ProjectConversationSessionStateResponse.from_domain(states[session_id]),
    }


@router.post(
    "/{project_id}/conversations",
    response_model=ProjectConversationSessionResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a project conversation session",
)
def create_project_conversation(
    project_id: str,
    payload: ProjectConversationCreateRequest,
) -> ProjectConversationSessionResponse:
    from app.services.application.conversation_creation import create_conversation
    return create_conversation(project_id, payload, service=get_project_conversation_service(),
                               projects=get_project_service(), roles=get_role_configuration_application_service())

@router.post("/{project_id}/conversations/{session_id}/child-sessions", status_code=status.HTTP_201_CREATED)
def create_grouped_sessions(project_id: str, session_id: str, payload: GroupedConversationCreateRequest) -> dict:
    from app.services.application.conversation_creation import creation_configuration

    if "title" in payload.configuration.model_fields_set:
        raise BadRequestError("批量创建使用 titles 指定各会话标题。")
    config = ProjectConversationCreateRequest(
        **payload.configuration.model_dump(exclude_unset=True), parent_session_id=session_id, created_by="ai",
    )
    options = creation_configuration(project_id, config, projects=get_project_service(),
                                     roles=get_role_configuration_application_service())
    sessions = get_project_conversation_service().create_grouped_sessions(
        project_id, session_id, payload.folder_name, payload.titles, **options,
    )
    return {"sessions": [{"session_id": s.session_id, "title": s.title} for s in sessions]}


@router.get("/{project_id}/conversations/{session_id}/child-sessions")
def list_grouped_sessions(project_id: str, session_id: str, folder_id: str | None = None,
                          folder_name: str | None = None) -> dict:
    if (folder_id is None) == (folder_name is None):
        raise BadRequestError("请指定一个分组名称或分组 ID。")
    return get_project_conversation_service().list_grouped_sessions(project_id, session_id, folder_id, folder_name)


@router.post("/{project_id}/conversations/{session_id}/child-folders", status_code=status.HTTP_201_CREATED)
def create_child_session_folder(
    project_id: str, session_id: str, payload: ChildSessionFolderCreateRequest,
) -> ChildSessionFolder:
    return get_project_conversation_service().create_child_folder(project_id, session_id, payload.name)


_CHILD_FOLDER_PATH = "/{project_id}/conversations/{session_id}/child-folders/{folder_id}"


@router.get("/{project_id}/conversations/{session_id}/child-folders")
def list_child_session_folders(project_id: str, session_id: str) -> dict:
    return {"folders": get_project_conversation_service().list_child_folders(project_id, session_id)}


@router.post(_CHILD_FOLDER_PATH + "/move")
def move_child_sessions(project_id: str, session_id: str, folder_id: str, payload: ChildSessionFolderMoveRequest) -> dict:
    changed = get_project_conversation_service().move_child_sessions(project_id, session_id, folder_id, payload.session_ids)
    return {"moved_session_ids": changed}


@router.patch(_CHILD_FOLDER_PATH)
def rename_child_session_folder(
    project_id: str, session_id: str, folder_id: str, payload: ChildSessionFolderRenameRequest,
) -> ChildSessionFolder:
    return get_project_conversation_service().rename_child_folder(project_id, session_id, folder_id, payload.name)


@router.get(_CHILD_FOLDER_PATH + "/deletion-preview")
def preview_child_folder_deletion(project_id: str, session_id: str, folder_id: str) -> dict:
    return {"session_ids": get_project_conversation_service().folder_session_ids(project_id, session_id, folder_id)}


@router.delete(_CHILD_FOLDER_PATH, status_code=status.HTTP_204_NO_CONTENT)
@shutdown_tasks.request
async def delete_child_session_folder(
    project_id: str, session_id: str, folder_id: str, payload: ChildSessionFolderDeleteRequest,
) -> None:
    service = get_project_conversation_service()
    ids = await asyncio.to_thread(service.folder_session_ids, project_id, session_id, folder_id)
    if ids != tuple(sorted(payload.session_ids)):
        raise ConflictError("分组中的会话已变更，请重新确认删除。")
    if ids and payload.protected_session_id is not None:
        await asyncio.to_thread(service.validate_session_deletion, project_id, None, session_ids=ids,
                                protected_session_id=payload.protected_session_id)
    await _stop_and_delete_sessions(
        project_id, ids, partial(service.delete_child_folder, project_id, session_id, folder_id, ids, payload.protected_session_id),
    )


@router.get("/{project_id}/conversations/{session_id}/draft")
def get_conversation_draft(project_id: str, session_id: str):
    return {"draft": get_project_conversation_service().get_draft(project_id, session_id)}


@router.put("/{project_id}/conversations/{session_id}/draft")
def edit_conversation_draft(project_id: str, session_id: str, payload: ConversationDraftEdit):
    return get_project_conversation_service().edit_draft(
        project_id, session_id, payload.base, payload.draft, payload.origin,
    )


@router.patch(
    "/{project_id}/conversations/state",
    response_model=ProjectConversationStateResponse,
    summary="Save project conversation state",
)
def save_project_conversation_state(
    project_id: str,
    payload: ProjectConversationStateSaveRequest,
) -> ProjectConversationStateResponse:
    service = get_project_conversation_service()
    active_session_id, session_states = service.save_state(
        project_id,
        active_session_id=payload.active_session_id,
        should_update_active_session="active_session_id" in payload.model_fields_set,
        include_full_state=False,
        session_runtime_statuses=dict(payload.session_runtime_statuses),
        session_drafts=dict(payload.session_drafts),
        session_references={
            session_id: references.to_payload()
            for session_id, references in payload.session_references.items()
        },
    )
    return ProjectConversationStateResponse(
        project_id=project_id,
        active_session_id=active_session_id,
        session_states={
            session_id: ProjectConversationSessionStateResponse.from_domain(state)
            for session_id, state in session_states.items()
        },
    )


@router.patch(
    "/{project_id}/conversations/{session_id}",
    response_model=ProjectConversationSessionResponse,
    summary="Update a project conversation session",
)
def update_project_conversation(
    project_id: str,
    session_id: str,
    payload: ProjectConversationSessionUpdateRequest,
) -> ProjectConversationSessionResponse:
    from app.services.application.conversation_configuration import resolve_configuration
    changes = resolve_configuration(payload.model_dump(mode="json", exclude_unset=True))
    service = get_project_conversation_service()
    session = service.update_session(
        project_id,
        session_id,
        title=payload.title,
        should_update_title="title" in payload.model_fields_set,
        provider_id=changes.get("provider_id"),
        should_update_provider="provider_id" in changes,
        model_id=changes.get("model_id"),
        should_update_model="model_id" in changes,
        reasoning_mode=changes.get("reasoning_mode"),
        should_update_reasoning="reasoning_mode" in changes,
        manual_title=True,
        should_update_manual_title="title" in payload.model_fields_set,
        settings=changes.get("settings"),
        should_update_settings="settings" in changes,
        role_project_id=changes.get("role_project_id"),
        should_update_role_project_id="role_project_id" in changes,
    )
    return ProjectConversationSessionResponse.from_domain(session)


@router.post(
    "/{project_id}/conversations/{session_id}/role",
    response_model=ProjectConversationSessionResponse,
    summary="Apply a role to a project conversation session",
)
def apply_project_conversation_role(
    project_id: str,
    session_id: str,
    payload: ApplyConversationRoleRequest,
) -> ProjectConversationSessionResponse:
    session = get_role_configuration_application_service().apply_role(
        project_id,
        session_id,
        payload.role_project_id,
    )
    return ProjectConversationSessionResponse.from_domain(session)


@router.post(
    "/{project_id}/conversations/{session_id}/save-as-role",
    response_model=SaveConversationAsRoleResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Save a project conversation session as a role",
)
def save_project_conversation_as_role(
    project_id: str,
    session_id: str,
    payload: SaveConversationAsRoleRequest,
) -> SaveConversationAsRoleResponse:
    role, session = (
        get_role_configuration_application_service().save_session_as_role(
            project_id,
            session_id,
            name=payload.name,
            category_id=payload.category_id,
        )
    )
    project_service = get_project_service()
    return SaveConversationAsRoleResponse(
        role=ProjectResponse.from_domain(
            role,
            is_managed=project_service.is_managed_project(role),
        ),
        session=ProjectConversationSessionResponse.from_domain(session),
    )


@router.patch(
    "/{project_id}/conversations/{session_id}/pin",
    response_model=ProjectConversationSessionResponse,
    summary="Pin or unpin a project conversation session",
)
def set_project_conversation_pinned(
    project_id: str,
    session_id: str,
    payload: ProjectConversationSessionPinRequest,
) -> ProjectConversationSessionResponse:
    session = get_project_conversation_service().set_session_pinned(
        project_id,
        session_id,
        pinned=payload.pinned,
    )
    return ProjectConversationSessionResponse.from_domain(session)


@router.post(
    "/{project_id}/conversations/{session_id}/fork",
    response_model=ProjectConversationForkResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Fork a project conversation from a user message",
)
async def fork_project_conversation(
    project_id: str,
    session_id: str,
    payload: ProjectConversationForkRequest,
) -> ProjectConversationForkResponse:
    if await get_conversation_run_manager().is_running(project_id, session_id):
        raise ConflictError("当前会话正在生成，完成或停止后才能创建分支。")
    result = await asyncio.to_thread(
        get_project_conversation_service().fork_session,
        project_id,
        session_id,
        source_message_id=payload.source_message_id,
        draft=payload.draft,
        references=payload.references.to_payload(),
    )
    branch_nodes, message_variants = await asyncio.to_thread(
        get_project_conversation_service().list_branch_graph,
        project_id,
    )
    return ProjectConversationForkResponse(
        session=ProjectConversationSessionResponse.from_domain(result.session),
        state=ProjectConversationSessionStateResponse.from_domain(result.state),
        branch=ProjectConversationBranchNodeResponse.from_domain(result.branch),
        source_message=ProjectConversationMessageResponse.from_domain(result.source_message),
        branch_nodes=[
            ProjectConversationBranchNodeResponse.from_domain(node)
            for node in branch_nodes
        ],
        message_variants=[
            ProjectConversationMessageVariantResponse.from_domain(variant)
            for variant in message_variants
        ],
    )


@router.post("/{project_id}/conversations/{session_id}/clone", status_code=status.HTTP_201_CREATED)
@shutdown_tasks.request
async def clone_project_conversation(project_id: str, session_id: str, payload: ProjectConversationCloneRequest) -> dict:
    from app.services.application.conversation_configuration import resolve_configuration
    changes = await finish_thread(
        resolve_configuration, payload.configuration.model_dump(mode="json", exclude_unset=True),
    )
    shutdown_tasks.commit_started()
    result = await finish_thread(
        get_project_conversation_service().fork_session,
        project_id, session_id, source_message_id=payload.source_message_id,
        draft=None, references=None, created_by="ai", configuration=changes, folder_name=payload.folder_name,
    )
    return {"session": ProjectConversationSessionResponse.from_domain(result.session),
            "state": ProjectConversationSessionStateResponse.from_domain(result.state),
            "branch": ProjectConversationBranchNodeResponse.from_domain(result.branch),
            "source_message_id": result.source_message.message_id,
            "history_boundary": "before_source_user_message", "activated": False}


@router.delete(
    "/{project_id}/conversations",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete an explicit selection of project conversations",
)
async def delete_project_conversations(
    project_id: str,
    payload: ProjectConversationDeleteRequest,
) -> None:
    await _delete_project_conversations(project_id, None, payload)


@router.delete(
    "/{project_id}/conversations/{session_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a project conversation session",
)
async def delete_project_conversation(
    project_id: str,
    session_id: str,
    payload: ProjectConversationDeleteRequest,
) -> None:
    await _delete_project_conversations(project_id, session_id, payload)


@shutdown_tasks.request
async def _delete_project_conversations(
    project_id: str,
    session_id: str | None,
    payload: ProjectConversationDeleteRequest,
) -> None:
    service = get_project_conversation_service()
    protection = ({"protected_session_id": payload.protected_session_id}
                  if payload.protected_session_id is not None else {})
    selected_session_ids = await asyncio.to_thread(
        service.validate_session_deletion,
        project_id,
        session_id,
        session_ids=tuple(payload.session_ids),
        **protection,
    )
    await _stop_and_delete_sessions(
        project_id, selected_session_ids,
        partial(service.delete_session, project_id, session_id, session_ids=selected_session_ids, **protection),
    )


async def _stop_and_delete_sessions(project_id: str, selected_session_ids: tuple[str, ...], commit) -> None:
    runs = get_conversation_run_manager()
    with runs.prevent_new_runs(project_id, selected_session_ids):
        await asyncio.gather(*(
            runs.stop(project_id, selected_session_id)
            for selected_session_id in selected_session_ids
        ))
        await asyncio.gather(*(
            get_conversation_background_task_registry().cancel_session(
                project_id,
                selected_session_id,
            )
            for selected_session_id in selected_session_ids
        ))
        await asyncio.gather(*(
            get_conversation_audit_service().wait_session(
                project_id,
                selected_session_id,
            )
            for selected_session_id in selected_session_ids
        ))
        shutdown_tasks.commit_started()
        await finish_thread(commit)


@router.get(
    "/{project_id}/conversations/{session_id}/usage-summary",
    response_model=LlmSessionUsageSummaryResponse,
    summary="Get usage summary for a project conversation session",
)
def get_project_conversation_usage_summary(
    project_id: str,
    session_id: str,
) -> LlmSessionUsageSummaryResponse:
    summary = get_llm_usage_service().get_session_summary(
        project_id=project_id,
        session_id=session_id,
    )
    return LlmSessionUsageSummaryResponse.from_domain(summary)


@router.get(
    "/{project_id}/conversations/{session_id}/messages",
    response_model=ProjectConversationMessageListResponse,
    summary="List project conversation messages",
)
def list_project_conversation_messages(
    project_id: str,
    session_id: str,
    limit: int | None = Query(default=None, ge=1),
    turn_limit: int | None = Query(
        default=None, ge=1,
        description="Page by user turns, including all replies and tool results; mutually exclusive with limit.",
    ),
    before_message_id: str | None = Query(default=None),
    after_message_id: str | None = Query(default=None),
    process_details: Literal["full", "on_expand"] = "full",
) -> ProjectConversationMessageListResponse:
    service = get_project_conversation_service()
    page = service.list_messages_page(
        project_id,
        session_id,
        limit=limit,
        turn_limit=turn_limit,
        before_message_id=before_message_id,
        after_message_id=after_message_id,
    )
    messages = get_llm_usage_service().with_message_costs(project_id, session_id, page.items)
    items = ProjectConversationMessageListResponse.history_items(messages, on_expand=process_details == "on_expand")
    return ProjectConversationMessageListResponse(
        project_id=project_id,
        session_id=session_id,
        count=len(items),
        total_count=page.total_count,
        has_more=page.has_more,
        next_before_message_id=page.next_before_message_id,
        items=items,
        revision=page.revision,
        reset_revision=page.reset_revision,
        next_after_message_id=page.next_after_message_id,
        run_outcomes=[
            ProjectConversationRunOutcomeResponse.from_domain(outcome)
            for outcome in page.run_outcomes
        ],
        run_attempt_failures=[
            ProjectConversationRunAttemptFailureResponse.from_domain(failure)
            for failure in page.run_attempt_failures
        ],
    )


@router.get(
    "/{project_id}/conversations/{session_id}/messages/navigation",
    response_model=ProjectConversationNavigationResponse,
    summary="Get the complete lightweight user-message navigation index",
)
def get_project_conversation_navigation(project_id: str, session_id: str, query: str = ""):
    navigation = get_project_conversation_service().message_navigation(project_id, session_id, query=query)
    return ProjectConversationNavigationResponse(
        project_id=project_id, session_id=session_id,
        revision=navigation.revision, reset_revision=navigation.reset_revision,
        items=[asdict(item) for item in navigation.items],
    )


@router.get(
    "/{project_id}/conversations/{session_id}/messages/{user_message_id}/turn",
    response_model=ProjectConversationMessageTurnResponse,
    summary="Get one project conversation turn by its user message",
)
def get_project_conversation_message_turn(
    project_id: str,
    session_id: str,
    user_message_id: str,
) -> ProjectConversationMessageTurnResponse:
    turn = get_project_conversation_service().get_message_turn(
        project_id,
        session_id,
        user_message_id,
    )
    items = [
        ProjectConversationMessageResponse.from_domain(message)
        for message in get_llm_usage_service().with_message_costs(project_id, session_id, turn.items)
    ]
    return ProjectConversationMessageTurnResponse(
        project_id=project_id,
        session_id=session_id,
        user_message_id=turn.user_message_id,
        count=len(items),
        items=items,
        run_outcomes=[
            ProjectConversationRunOutcomeResponse.from_domain(outcome)
            for outcome in turn.run_outcomes
        ],
        run_attempt_failures=[
            ProjectConversationRunAttemptFailureResponse.from_domain(failure)
            for failure in turn.run_attempt_failures
        ],
    )


@router.get("/{project_id}/conversations/{session_id}/messages/state")
def conversation_message_sync_state(project_id: str, session_id: str):
    from app.repositories.project.conversation_database import read_message_sync_state
    target = get_project_conversation_service().message_sync_target(project_id, session_id)
    return read_message_sync_state(target)


@router.get(
    "/{project_id}/conversations/{session_id}/messages/{message_id}",
    response_model=ProjectConversationMessageResponse,
    summary="Get one conversation message including its references",
)
def get_project_conversation_message(project_id: str, session_id: str, message_id: str):
    message = get_project_conversation_service().get_message(project_id, session_id, message_id)
    message, = get_llm_usage_service().with_message_costs(project_id, session_id, (message,))
    return ProjectConversationMessageResponse.from_domain(message)


@router.websocket("/{project_id}/conversations/{session_id}/events")
async def watch_conversation_changes(websocket: WebSocket, project_id: str, session_id: str):
    from app.api.event_socket import serve_event_socket
    from app.infra.conversation_changes import conversation_changes
    from app.repositories.project.conversation_database import database_path_from_session, read_message_sync_state

    target = await asyncio.to_thread(
        get_project_conversation_service().message_sync_target, project_id, session_id,
    )

    async def events():
        async with conversation_changes.subscribe(database_path_from_session(target)) as changes:
            previous = await asyncio.to_thread(read_message_sync_state, target)
            yield {"kind": "ready", **previous}
            while True:
                try:
                    await asyncio.wait_for(changes.get(), timeout=15)
                except asyncio.TimeoutError:
                    pass
                # Coalesce a transaction burst; no database work when idle.
                await asyncio.sleep(0.1)
                if not changes.empty():
                    changes.get_nowait()
                current = await asyncio.to_thread(read_message_sync_state, target)
                if current != previous:
                    previous = current
                    yield {"kind": "changed", **current}

    await serve_event_socket(websocket, events())
