from dataclasses import asdict, dataclass, field, replace
from hashlib import sha256
from json import dumps
from typing import Literal

from app.domain.llm.chat import (
    ChatMessageContentPart,
    ChatProtocolContinuation,
    ChatToolCall,
)
from app.domain.llm.output_limit import DEFAULT_OUTPUT_LIMIT_MESSAGE, OutputLimitAction


ProjectConversationMessageRole = Literal[
    "system", "user", "assistant", "tool", "error"
]
ProjectConversationMessageStatus = Literal["running", "done", "error", "cancelled"]
ProjectConversationRuntimeStatus = Literal["idle", "running", "error"]
ProjectConversationToolApprovalMode = Literal[
    "follow_tool_policy",
    "auto_allow_ask",
]


@dataclass(frozen=True, slots=True)
class ProjectConversationSessionSettings:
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
    upstream_retry_count: int = 1
    upstream_retry_interval_seconds: int = 5
    inject_message_timestamps: bool = True
    system_prompt: str = ""
    max_output_tokens: int = 32768
    output_limit_action: OutputLimitAction = "retry"
    output_limit_save_partial: bool = False
    output_limit_message: str = DEFAULT_OUTPUT_LIMIT_MESSAGE
    output_limit_max_recoveries: int | None = None
    temperature: float | None = None
    top_p: float | None = None
    tools_enabled: bool = True
    enabled_tool_names: tuple[str, ...] | None = None
    max_tool_calls: int = 99999
    tool_approval_mode: ProjectConversationToolApprovalMode = "auto_allow_ask"


def functional_session_recursion_guard_settings(
    settings: ProjectConversationSessionSettings,
) -> ProjectConversationSessionSettings:
    return replace(
        settings,
        automatic_naming_enabled=False,
        global_memory_extraction_enabled=False,
        memory_compression_enabled=False,
        project_memory_extraction_enabled=False,
    )


@dataclass(frozen=True, slots=True)
class ProjectConversationSession:
    session_id: str
    sequence_number: int
    title: str
    provider_id: str | None
    model_id: str | None
    created_at: str
    updated_at: str
    message_count: int
    reasoning_mode: str | None = None
    manual_title: bool = False
    settings: ProjectConversationSessionSettings = field(
        default_factory=ProjectConversationSessionSettings
    )
    pinned: bool = False
    role_project_id: str | None = None
    role_configuration_hash: str | None = None


def conversation_session_configuration_hash(
    session: ProjectConversationSession,
) -> str:
    settings = asdict(session.settings)
    # The enabled default preserves the pre-option configuration fingerprint.
    # Explicitly disabling naming still participates in role/custom detection.
    if settings["automatic_naming_enabled"]:
        settings.pop("automatic_naming_enabled")
    enabled_tool_names = settings.get("enabled_tool_names")
    if isinstance(enabled_tool_names, tuple):
        settings["enabled_tool_names"] = sorted(enabled_tool_names)
    payload = {
        "provider_id": session.provider_id,
        "model_id": session.model_id,
        "reasoning_mode": session.reasoning_mode,
        "settings": settings,
    }
    content = dumps(
        payload,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )
    return sha256(content.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class ProjectConversationMessage:
    message_id: str
    session_id: str
    role: ProjectConversationMessageRole
    content: str
    thinking_content: str
    usage: dict | None
    provider_id: str | None
    model_id: str | None
    status: ProjectConversationMessageStatus
    created_at: str
    updated_at: str
    created_at_local: str | None = None
    context_tokens: int | None = None
    context_tokens_estimated: bool = False
    target_provider_id: str | None = None
    target_model_id: str | None = None
    name: str | None = None
    tool_call_id: str | None = None
    tool_calls: tuple[ChatToolCall, ...] = ()
    protocol_continuation: ChatProtocolContinuation | None = None
    content_parts: tuple[ChatMessageContentPart, ...] = ()
    origin_message_id: str | None = None
    variant_group_id: str | None = None
    variant_index: int = 1
    references: list[dict] = field(default_factory=list)
    finish_reason: str | None = None
    include_in_context: bool = True
    message_source: str | None = None
    continuation_of: str | None = None


@dataclass(frozen=True, slots=True)
class ProjectConversationMessagePage:
    items: tuple[ProjectConversationMessage, ...]
    total_count: int
    has_more: bool
    next_before_message_id: str | None
    revision: int = 0
    reset_revision: int = 0
    next_after_message_id: str | None = None
    run_outcomes: tuple["ProjectConversationRunOutcome", ...] = ()
    run_attempt_failures: tuple["ProjectConversationRunAttemptFailure", ...] = ()


@dataclass(frozen=True, slots=True)
class ProjectConversationMessageTurn:
    user_message_id: str
    items: tuple[ProjectConversationMessage, ...]
    run_outcomes: tuple["ProjectConversationRunOutcome", ...] = ()
    run_attempt_failures: tuple["ProjectConversationRunAttemptFailure", ...] = ()


@dataclass(frozen=True, slots=True)
class ProjectConversationRunOutcome:
    run_id: str
    session_id: str
    user_message_id: str
    status: Literal["running", "done", "error", "cancelled"]
    error_code: str | None
    error_message: str | None
    attempt_count: int
    started_at: str
    settled_at: str | None


@dataclass(frozen=True, slots=True)
class ProjectConversationRunAttemptFailure:
    event_id: int
    run_id: str
    session_id: str
    user_message_id: str
    error_code: str | None
    error_message: str
    attempt_index: int
    attempt_count: int
    occurred_at: str


@dataclass(frozen=True, slots=True)
class ProjectConversationNamingCallRecord:
    naming_call_id: str
    session_id: str
    provider_id: str
    model_id: str
    request: dict
    response: dict | None
    status: str
    error: str | None
    created_at: str
    completed_at: str | None = None


@dataclass(frozen=True, slots=True)
class ProjectConversationSessionState:
    session_id: str
    runtime_status: ProjectConversationRuntimeStatus
    draft: str
    references: list[dict]
    updated_at: str
    runtime_updated_at: str = ""
    unread_reply_id: str | None = None


@dataclass(frozen=True, slots=True)
class ProjectConversationNavigationItem:
    user_message_id: str
    turn_number: int
    user_preview: str
    assistant_preview: str
    assistant_message_id: str | None


@dataclass(frozen=True, slots=True)
class ProjectConversationNavigation:
    revision: int
    reset_revision: int
    items: tuple[ProjectConversationNavigationItem, ...]
