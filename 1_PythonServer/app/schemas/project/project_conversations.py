from __future__ import annotations

import json
from dataclasses import replace
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints

from app.domain.project.conversation_branch import ChildSessionFolder
from app.domain.llm.generation_params import LlmReasoningMode
from app.domain.llm.output_limit import DEFAULT_OUTPUT_LIMIT_MESSAGE, OutputLimitAction
from app.domain.project.project_conversation import (
    conversation_session_configuration_hash,
    ProjectConversationMessage,
    ProjectConversationMessageRole,
    ProjectConversationMessageStatus,
    ProjectConversationSession,
    ProjectConversationSessionState,
    ProjectConversationRunAttemptFailure,
    ProjectConversationRunOutcome,
)
from app.domain.project.conversation_branch_overview import (
    ProjectConversationBranchGroup,
    ProjectConversationBranchGroupDetail,
    ProjectConversationBranchTurnEdge,
    ProjectConversationBranchTurnNode,
    ProjectConversationBranchTurnTarget,
)
from app.schemas.llm.chat import ChatMessageContentPartResponse, ChatToolCallResponse
from app.schemas.conversation_references import ConversationReferences

ProjectConversationRuntimeStatus = Literal["idle", "running", "error"]


class ProjectConversationSessionSettingsPatch(BaseModel):
    automatic_naming_enabled: bool | None = None
    global_memory_enabled: bool | None = None
    global_memory_extraction_enabled: bool | None = None
    memory_compression_enabled: bool | None = None
    memory_context_token_trigger_threshold: int | None = Field(default=None, ge=1)
    memory_raw_context_token_reserve: int | None = Field(default=None, ge=0)
    project_memory_enabled: bool | None = None
    project_memory_extraction_enabled: bool | None = None
    streaming_enabled: bool | None = None
    auto_collapse_assistant_process: bool | None = None
    malformed_tool_call_recovery_enabled: bool | None = None
    upstream_retry_count: int | None = Field(default=None, ge=0)
    upstream_retry_interval_seconds: int | None = Field(default=None, ge=0)
    inject_message_timestamps: bool | None = None
    system_prompt: str | None = None
    max_output_tokens: int | None = Field(default=None, ge=1)
    output_limit_action: OutputLimitAction | None = None
    output_limit_save_partial: bool | None = None
    output_limit_message: str | None = None
    output_limit_max_recoveries: int | None = Field(default=None, ge=0)
    temperature: float | None = Field(default=None, ge=0)
    top_p: float | None = Field(default=None, ge=0)
    tools_enabled: bool | None = None
    enabled_tool_names: list[str] | None = None
    max_tool_calls: int | None = Field(default=None, ge=1)
    tool_approval_mode: Literal[
        "follow_tool_policy",
        "auto_allow_ask",
    ] | None = None


class ChildSessionFolderCreateRequest(BaseModel, extra="forbid"):
    name: str | None = None


class ChildSessionFolderRenameRequest(BaseModel, extra="forbid"):
    name: str


class ChildSessionFolderMoveRequest(BaseModel, extra="forbid"):
    session_ids: list[str] = Field(min_length=1)


class ChildSessionFolderDeleteRequest(BaseModel, extra="forbid"):
    session_ids: list[str]
    protected_session_id: str | None = None


class ProjectConversationCreateRequest(BaseModel):
    folder_name: str | None = None
    folder_id: str | None = None
    title: str | None = None
    provider_id: str | None = None
    model_id: str | None = None
    reasoning_mode: LlmReasoningMode | None = None
    settings: ProjectConversationSessionSettingsPatch | None = None
    activate: bool = True
    parent_session_id: str | None = None
    created_by: Literal["user", "ai"] = "user"
    role_project_id: str | None = None


class ProjectConversationSessionUpdateRequest(BaseModel):
    role_project_id: str | None = None
    title: str | None = None
    provider_id: str | None = None
    model_id: str | None = None
    reasoning_mode: LlmReasoningMode | None = None
    settings: ProjectConversationSessionSettingsPatch | None = None


_NonBlankName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class GroupedConversationCreateRequest(BaseModel, extra="forbid"):
    folder_name: _NonBlankName
    titles: list[_NonBlankName] = Field(min_length=1)
    configuration: ProjectConversationSessionUpdateRequest = Field(default_factory=ProjectConversationSessionUpdateRequest)


class ProjectConversationDeleteRequest(BaseModel):
    session_ids: list[str] = Field(min_length=1)
    protected_session_id: str | None = None


class ProjectConversationSessionPinRequest(BaseModel):
    pinned: bool


class ProjectConversationSessionSettingsResponse(BaseModel):
    automatic_naming_enabled: bool = True
    global_memory_enabled: bool = True
    global_memory_extraction_enabled: bool = True
    memory_compression_enabled: bool = True
    memory_context_token_trigger_threshold: int = 250000
    memory_raw_context_token_reserve: int = 30000
    project_memory_enabled: bool = True
    project_memory_extraction_enabled: bool = True
    streaming_enabled: bool = True
    auto_collapse_assistant_process: bool = True
    malformed_tool_call_recovery_enabled: bool = True
    upstream_retry_count: int = Field(default=1, ge=0)
    upstream_retry_interval_seconds: int = Field(default=5, ge=0)
    inject_message_timestamps: bool = True
    system_prompt: str = ""
    max_output_tokens: int = 32768
    output_limit_action: OutputLimitAction = "retry"
    output_limit_save_partial: bool = False
    output_limit_message: str = DEFAULT_OUTPUT_LIMIT_MESSAGE
    output_limit_max_recoveries: int | None = Field(default=None, ge=0)
    temperature: float | None = None
    top_p: float | None = None
    tools_enabled: bool = True
    enabled_tool_names: list[str] | None = None
    max_tool_calls: int = 99999
    tool_approval_mode: Literal[
        "follow_tool_policy",
        "auto_allow_ask",
    ] = "auto_allow_ask"

    @classmethod
    def from_domain(
        cls,
        session: ProjectConversationSession,
    ) -> "ProjectConversationSessionSettingsResponse":
        return cls(
            automatic_naming_enabled=session.settings.automatic_naming_enabled,
            global_memory_enabled=session.settings.global_memory_enabled,
            global_memory_extraction_enabled=(
                session.settings.global_memory_extraction_enabled
            ),
            memory_compression_enabled=session.settings.memory_compression_enabled,
            memory_context_token_trigger_threshold=(
                session.settings.memory_context_token_trigger_threshold
            ),
            memory_raw_context_token_reserve=(
                session.settings.memory_raw_context_token_reserve
            ),
            project_memory_enabled=session.settings.project_memory_enabled,
            project_memory_extraction_enabled=(
                session.settings.project_memory_extraction_enabled
            ),
            streaming_enabled=session.settings.streaming_enabled,
            auto_collapse_assistant_process=session.settings.auto_collapse_assistant_process,
            malformed_tool_call_recovery_enabled=(
                session.settings.malformed_tool_call_recovery_enabled
            ),
            upstream_retry_count=session.settings.upstream_retry_count,
            upstream_retry_interval_seconds=session.settings.upstream_retry_interval_seconds,
            inject_message_timestamps=session.settings.inject_message_timestamps,
            system_prompt=session.settings.system_prompt,
            max_output_tokens=session.settings.max_output_tokens,
            output_limit_action=session.settings.output_limit_action,
            output_limit_save_partial=session.settings.output_limit_save_partial,
            output_limit_message=session.settings.output_limit_message,
            output_limit_max_recoveries=session.settings.output_limit_max_recoveries,
            temperature=session.settings.temperature,
            top_p=session.settings.top_p,
            tools_enabled=session.settings.tools_enabled,
            enabled_tool_names=list(session.settings.enabled_tool_names)
            if session.settings.enabled_tool_names is not None
            else None,
            max_tool_calls=session.settings.max_tool_calls,
            tool_approval_mode=session.settings.tool_approval_mode,
        )


class ProjectConversationSessionResponse(BaseModel):
    session_id: str
    sequence_number: int
    title: str
    provider_id: str | None = None
    model_id: str | None = None
    reasoning_mode: LlmReasoningMode | None = None
    manual_title: bool = False
    settings: ProjectConversationSessionSettingsResponse = Field(
        default_factory=ProjectConversationSessionSettingsResponse
    )
    created_at: str
    updated_at: str
    message_count: int
    pinned: bool = False
    role_project_id: str | None = None
    role_status: Literal["selected", "custom"] = "custom"

    @classmethod
    def from_domain(
        cls,
        session: ProjectConversationSession,
    ) -> "ProjectConversationSessionResponse":
        return cls(
            session_id=session.session_id,
            sequence_number=session.sequence_number,
            title=session.title,
            provider_id=session.provider_id,
            model_id=session.model_id,
            reasoning_mode=LlmReasoningMode(session.reasoning_mode) if session.reasoning_mode else None,
            manual_title=session.manual_title,
            settings=ProjectConversationSessionSettingsResponse.from_domain(session),
            created_at=session.created_at,
            updated_at=session.updated_at,
            message_count=session.message_count,
            pinned=session.pinned,
            role_project_id=session.role_project_id,
            role_status=(
                "selected"
                if session.role_project_id
                and session.role_configuration_hash
                == conversation_session_configuration_hash(session)
                else "custom"
            ),
        )


class ConversationDraftEdit(BaseModel):
    base: str
    draft: str
    origin: str = Field(max_length=80)


class ProjectConversationStateSaveRequest(BaseModel):
    active_session_id: str | None = None
    session_runtime_statuses: dict[str, ProjectConversationRuntimeStatus] = Field(
        default_factory=dict
    )
    session_drafts: dict[str, str] = Field(default_factory=dict)
    session_references: dict[str, ConversationReferences] = Field(default_factory=dict)


class ConversationReplyReadRequest(BaseModel):
    message_id: str = Field(min_length=1)


class ProjectConversationSessionStateResponse(BaseModel):
    unread_reply_id: str | None = None
    runtime_status: ProjectConversationRuntimeStatus
    draft: str
    references: ConversationReferences = Field(default_factory=ConversationReferences)
    updated_at: str
    runtime_updated_at: str

    @classmethod
    def from_domain(
        cls,
        state: ProjectConversationSessionState,
    ) -> "ProjectConversationSessionStateResponse":
        return cls(
            runtime_status=state.runtime_status,  # type: ignore[arg-type]
            draft=state.draft,
            references=state.references,
            updated_at=state.updated_at,
            runtime_updated_at=state.runtime_updated_at or state.updated_at,
            unread_reply_id=state.unread_reply_id,
        )


class ProjectConversationStateResponse(BaseModel):
    project_id: str
    active_session_id: str | None = None
    session_states: dict[str, ProjectConversationSessionStateResponse] = Field(default_factory=dict)


class ProjectConversationListResponse(BaseModel):
    project_id: str
    revision: int = Field(ge=0)
    count: int
    active_session_id: str | None = None
    session_states: dict[str, ProjectConversationSessionStateResponse] = Field(default_factory=dict)
    items: list[ProjectConversationSessionResponse]
    branch_nodes: list["ProjectConversationBranchNodeResponse"] = Field(default_factory=list)
    message_variants: list["ProjectConversationMessageVariantResponse"] = Field(default_factory=list)


class ProjectConversationBranchNodeResponse(BaseModel):
    child_folders: list[ChildSessionFolder] = Field(default_factory=list)
    folder_id: str | None = None
    branch_id: str
    tree_id: str
    session_id: str
    parent_branch_id: str | None = None
    parent_session_id: str | None = None
    relation_kind: Literal["root", "child", "fork", "functional"]
    function_type: Literal[
        "automatic_naming",
        "global_memory_management",
        "memory_compaction",
        "project_memory_management",
    ] | None = None
    created_by: Literal["user", "ai", "system"]
    history_mode: Literal["empty", "fork", "copy"]
    source_message_id: str | None = None
    sibling_index: int
    created_at: str
    deleted_at: str | None = None

    @classmethod
    def from_domain(cls, node) -> "ProjectConversationBranchNodeResponse":
        return cls(**{field: getattr(node, field) for field in cls.model_fields})


class ProjectConversationMessageVariantResponse(BaseModel):
    variant_group_id: str
    variant_index: int
    branch_id: str
    session_id: str
    message_id: str | None = None
    origin_message_id: str | None = None
    created_at: str
    deleted_at: str | None = None

    @classmethod
    def from_domain(cls, variant) -> "ProjectConversationMessageVariantResponse":
        return cls(**{field: getattr(variant, field) for field in cls.model_fields})


class ProjectConversationBranchGroupResponse(BaseModel):
    group_id: str
    root_session_id: str
    title: str
    updated_at: str
    session_ids: list[str]
    is_branched: bool

    @classmethod
    def from_domain(
        cls,
        group: ProjectConversationBranchGroup,
    ) -> "ProjectConversationBranchGroupResponse":
        return cls(
            group_id=group.group_id,
            root_session_id=group.root_session_id,
            title=group.title,
            updated_at=group.updated_at,
            session_ids=list(group.session_ids),
            is_branched=group.is_branched,
        )


class ProjectConversationBranchGroupListResponse(BaseModel):
    project_id: str
    count: int
    items: list[ProjectConversationBranchGroupResponse]


class ProjectConversationBranchTurnTargetResponse(BaseModel):
    session_id: str
    message_id: str

    @classmethod
    def from_domain(
        cls,
        target: ProjectConversationBranchTurnTarget,
    ) -> "ProjectConversationBranchTurnTargetResponse":
        return cls(session_id=target.session_id, message_id=target.message_id)


class ProjectConversationBranchTurnNodeResponse(BaseModel):
    node_id: str
    variant_group_id: str
    variant_index: int
    user_preview: str
    assistant_preview: str
    reply_status: Literal["done", "running", "missing", "error"]
    created_at: str
    targets: list[ProjectConversationBranchTurnTargetResponse]

    @classmethod
    def from_domain(
        cls,
        node: ProjectConversationBranchTurnNode,
    ) -> "ProjectConversationBranchTurnNodeResponse":
        return cls(
            node_id=node.node_id,
            variant_group_id=node.variant_group_id,
            variant_index=node.variant_index,
            user_preview=node.user_preview,
            assistant_preview=node.assistant_preview,
            reply_status=node.reply_status,  # type: ignore[arg-type]
            created_at=node.created_at,
            targets=[
                ProjectConversationBranchTurnTargetResponse.from_domain(target)
                for target in node.targets
            ],
        )


class ProjectConversationBranchTurnEdgeResponse(BaseModel):
    source_node_id: str
    target_node_id: str

    @classmethod
    def from_domain(
        cls,
        edge: ProjectConversationBranchTurnEdge,
    ) -> "ProjectConversationBranchTurnEdgeResponse":
        return cls(
            source_node_id=edge.source_node_id,
            target_node_id=edge.target_node_id,
        )


class ProjectConversationBranchGroupDetailResponse(BaseModel):
    project_id: str
    group: ProjectConversationBranchGroupResponse
    node_count: int
    edge_count: int
    nodes: list[ProjectConversationBranchTurnNodeResponse]
    edges: list[ProjectConversationBranchTurnEdgeResponse]

    @classmethod
    def from_domain(
        cls,
        project_id: str,
        detail: ProjectConversationBranchGroupDetail,
    ) -> "ProjectConversationBranchGroupDetailResponse":
        return cls(
            project_id=project_id,
            group=ProjectConversationBranchGroupResponse.from_domain(detail.group),
            node_count=len(detail.nodes),
            edge_count=len(detail.edges),
            nodes=[
                ProjectConversationBranchTurnNodeResponse.from_domain(node)
                for node in detail.nodes
            ],
            edges=[
                ProjectConversationBranchTurnEdgeResponse.from_domain(edge)
                for edge in detail.edges
            ],
        )


class ProjectConversationForkRequest(BaseModel):
    source_message_id: str = Field(min_length=1)
    draft: str = Field(default="", max_length=2_000_000)
    references: ConversationReferences = Field(default_factory=ConversationReferences)


class ProjectConversationCloneRequest(BaseModel):
    folder_name: str = Field(min_length=1)
    source_message_id: str | None = Field(default=None, min_length=1)
    configuration: ProjectConversationSessionUpdateRequest = Field(default_factory=ProjectConversationSessionUpdateRequest)


class ProjectConversationForkResponse(BaseModel):
    session: ProjectConversationSessionResponse
    state: ProjectConversationSessionStateResponse
    branch: ProjectConversationBranchNodeResponse
    source_message: "ProjectConversationMessageResponse"
    branch_nodes: list[ProjectConversationBranchNodeResponse] = Field(default_factory=list)
    message_variants: list[ProjectConversationMessageVariantResponse] = Field(default_factory=list)


class DeferredToolResult(BaseModel):
    name: str
    call_id: str
    ok: bool | None
    title: str


class DeferredProcess(BaseModel):
    thinking: bool
    call_titles: list[str]
    tool: DeferredToolResult | None


def _tool_title(arguments: object) -> str:
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments)
        except (ValueError, RecursionError):
            return ""
    if isinstance(arguments, dict):
        for key, value in arguments.items():
            if key == "arguments" and isinstance(value, dict):
                value = value.get("call_summary")
            elif key != "call_summary":
                continue
            if isinstance(value, str) and value.strip():
                return value
    return ""


class ProjectConversationMessageResponse(BaseModel):
    message_id: str
    session_id: str
    role: ProjectConversationMessageRole
    content: str
    thinking_content: str
    finish_reason: str | None = None
    include_in_context: bool = True
    message_source: str | None = None
    continuation_of: str | None = None
    usage: dict | None = None
    context_tokens: int | None = None
    context_tokens_estimated: bool = False
    provider_id: str | None = None
    model_id: str | None = None
    target_provider_id: str | None = None
    target_model_id: str | None = None
    name: str | None = None
    tool_call_id: str | None = None
    tool_calls: list[ChatToolCallResponse] = Field(default_factory=list)
    content_parts: list[ChatMessageContentPartResponse] = Field(default_factory=list)
    references: ConversationReferences = Field(default_factory=ConversationReferences)
    status: ProjectConversationMessageStatus
    created_at: str
    updated_at: str
    origin_message_id: str
    variant_group_id: str | None = None
    variant_index: int = 1

    @classmethod
    def from_domain(
        cls,
        message: ProjectConversationMessage,
        **view_fields: DeferredProcess,
    ) -> "ProjectConversationMessageResponse":
        return cls(
            message_id=message.message_id,
            session_id=message.session_id,
            role=message.role,
            content=message.content,
            thinking_content=message.thinking_content,
            **view_fields,
            finish_reason=message.finish_reason,
            include_in_context=message.include_in_context,
            message_source=message.message_source,
            continuation_of=message.continuation_of,
            usage=message.usage,
            context_tokens=message.context_tokens,
            context_tokens_estimated=message.context_tokens_estimated,
            provider_id=message.provider_id,
            model_id=message.model_id,
            target_provider_id=message.target_provider_id,
            target_model_id=message.target_model_id,
            name=message.name,
            tool_call_id=message.tool_call_id,
            tool_calls=[ChatToolCallResponse.from_domain(call) for call in message.tool_calls],
            content_parts=[
                ChatMessageContentPartResponse.from_domain(part)
                for part in message.content_parts
            ],
            references=message.references,
            status=message.status,
            created_at=message.created_at,
            updated_at=message.updated_at,
            origin_message_id=message.origin_message_id or message.message_id,
            variant_group_id=message.variant_group_id,
            variant_index=max(1, message.variant_index),
        )


class ProjectConversationDisplayMessageResponse(ProjectConversationMessageResponse):
    deferred_process: DeferredProcess

    @classmethod
    def from_folded_history(cls, message: ProjectConversationMessage) -> ProjectConversationMessageResponse:
        if message.status == "running":
            return ProjectConversationMessageResponse.from_domain(message)
        if message.role in ("assistant", "error") and (message.thinking_content.strip() or message.tool_calls):
            detail = DeferredProcess(thinking=bool(message.thinking_content.strip()), tool=None,
                                     call_titles=[_tool_title(call.arguments) for call in message.tool_calls])
            preview = replace(message, thinking_content="",
                              tool_calls=tuple(replace(call, arguments="") for call in message.tool_calls))
            return cls.from_domain(preview, deferred_process=detail)
        if message.role == "tool":
            try:
                tool = json.loads(message.content)
            except (ValueError, RecursionError):
                tool = None
            # Unknown legacy payloads retain their full representation.
            if isinstance(tool, dict) and isinstance(tool.get("tool"), str) and isinstance(tool.get("call_id"), str):
                result = DeferredToolResult(name=tool["tool"], call_id=tool["call_id"], title=_tool_title(tool.get("arguments")),
                                            ok=tool.get("ok") if isinstance(tool.get("ok"), bool) else None)
                return cls.from_domain(replace(message, content="", content_parts=()),
                                       deferred_process=DeferredProcess(thinking=False, call_titles=[], tool=result))
        return ProjectConversationMessageResponse.from_domain(message)


class ProjectConversationMessageListResponse(BaseModel):
    project_id: str
    session_id: str
    count: int
    total_count: int | None = None
    has_more: bool = False
    next_before_message_id: str | None = None
    revision: int = 0
    reset_revision: int = 0
    next_after_message_id: str | None = None
    items: list[ProjectConversationDisplayMessageResponse | ProjectConversationMessageResponse]
    run_outcomes: list["ProjectConversationRunOutcomeResponse"] = Field(default_factory=list)
    run_attempt_failures: list["ProjectConversationRunAttemptFailureResponse"] = Field(
        default_factory=list,
    )

    @staticmethod
    def history_items(messages: tuple[ProjectConversationMessage, ...], *, on_expand: bool) -> list[ProjectConversationMessageResponse]:
        if on_expand:
            return [ProjectConversationDisplayMessageResponse.from_folded_history(message) for message in messages]
        return [ProjectConversationMessageResponse.from_domain(message) for message in messages]


class ProjectConversationDataViewResponse(BaseModel):
    project_id: str
    session_id: str | None = None
    name: str
    content: str
    revision_ms: int
    total_count: int | None = None
    page: int | None = None
    page_size: int | None = None
    total_pages: int | None = None
    has_previous: bool = False
    has_next: bool = False


class ProjectConversationMessageTurnResponse(BaseModel):
    project_id: str
    session_id: str
    user_message_id: str
    count: int
    items: list[ProjectConversationMessageResponse]
    run_outcomes: list["ProjectConversationRunOutcomeResponse"] = Field(default_factory=list)
    run_attempt_failures: list["ProjectConversationRunAttemptFailureResponse"] = Field(
        default_factory=list,
    )


class ProjectConversationRunOutcomeResponse(BaseModel):
    run_id: str
    session_id: str
    user_message_id: str
    status: Literal["running", "done", "error", "cancelled"]
    error_code: str | None = None
    error_message: str | None = None
    attempt_count: int = 0
    started_at: str
    settled_at: str | None = None

    @classmethod
    def from_domain(
        cls,
        outcome: ProjectConversationRunOutcome,
    ) -> "ProjectConversationRunOutcomeResponse":
        return cls(**{field: getattr(outcome, field) for field in cls.model_fields})


class ProjectConversationRunAttemptFailureResponse(BaseModel):
    event_id: int
    run_id: str
    session_id: str
    user_message_id: str
    error_code: str | None = None
    error_message: str
    attempt_index: int
    attempt_count: int
    occurred_at: str

    @classmethod
    def from_domain(
        cls,
        failure: ProjectConversationRunAttemptFailure,
    ) -> "ProjectConversationRunAttemptFailureResponse":
        return cls(**{field: getattr(failure, field) for field in cls.model_fields})


class ProjectConversationNavigationItemResponse(BaseModel):
    user_message_id: str
    turn_number: int
    user_preview: str
    assistant_preview: str
    assistant_message_id: str | None


class ProjectConversationNavigationResponse(BaseModel):
    project_id: str
    session_id: str
    revision: int
    reset_revision: int
    items: list[ProjectConversationNavigationItemResponse]
