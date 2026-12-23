from typing import Annotated, Literal

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.errors import BadRequestError, NotFoundError
from app.domain.tools.host_capabilities import HostCapability
from app.schemas.tools.catalog import ToolExampleDetailResponse, ToolSummaryResponse
from app.services.tools.catalog import get_tool_catalog_service
from app.services.tools.catalog_access import assert_session_tool_allowed
from app.services.tools.tool_metadata import normalize_tool_name
from app.services.tools.host_capability_access import (
    RUN_OBSERVER_LEASE_SECONDS, get_host_capability_access_service,
)
from app.services.project.conversation_run_manager import get_conversation_run_manager

router = APIRouter(prefix='/tools/capabilities', tags=['tools'])


class ExternalMessagingRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: Literal['list_connections', 'send_file', 'send_text']
    platform: str = Field(min_length=1, max_length=64)
    connection_id: str | None = Field(default=None, max_length=256)
    chat_id: str | None = Field(default=None, max_length=256)
    file_path: str | None = None
    caption: str = ''
    text: str = ''

    @model_validator(mode='after')
    def require_destination(self):
        if self.action == 'send_file' and not all(value and value.strip() for value in (self.connection_id, self.chat_id, self.file_path)):
            raise ValueError('send_file 必须明确提供 connection_id、chat_id 和 file_path。')
        if self.action == 'send_text':
            if not all(value and value.strip() for value in (self.connection_id, self.chat_id, self.text)):
                raise ValueError('send_text 必须明确提供 connection_id、chat_id 和 text。')
            if self.file_path is not None or self.caption:
                raise ValueError('send_text 请使用 text，不要提供 file_path 或 caption。')
        if self.action == 'send_file' and self.text:
            raise ValueError('send_file 的附言请使用 caption。')
        return self


@router.post('/external-messaging')
async def external_messaging(payload: ExternalMessagingRequest, authorization: Annotated[str | None, Header()] = None):
    grant = _authorize(authorization, HostCapability.EXTERNAL_MESSAGING)
    from app.services.mobile.messaging import execute
    from app.services.mobile.service import get_mobile_service
    return await execute(get_mobile_service().repository, payload, grant)


class CatalogRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operation: Literal['get_parameters', 'get_examples']
    tool_name: str
    indexes: list[int] = Field(default_factory=list)
    titles: list[str] = Field(default_factory=list)
    include_all: bool = False


class RunStatusRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: Literal['status', 'watch'] = 'status'


class ConversationNamingRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=1)


@router.post('/conversation-naming')
def submit_conversation_title(payload: ConversationNamingRequest, authorization: Annotated[str | None, Header()] = None):
    grant = _authorize(authorization, HostCapability.CONVERSATION_NAMING)
    if not grant.project_id or not grant.session_id:
        raise BadRequestError('提交标题必须由自动命名功能会话发起。')
    # Identity comes exclusively from the scoped grant. The repository verifies
    # the functional branch, its parent and whether a manual title superseded it.
    from app.services.project.conversation_naming import get_project_conversation_naming_service
    return get_project_conversation_naming_service().name_parent_session(
        grant.project_id, grant.session_id, title=payload.title,
    )


def _authorize(authorization: str | None, capability: HostCapability):
    scheme, _, token = (authorization or '').partition(' ')
    access = get_host_capability_access_service()
    grant = access.authorize(token if scheme.lower() == 'bearer' else '', capability)
    if grant is None:
        raise HTTPException(401, '后端能力授权无效或已过期。', headers={'WWW-Authenticate': 'Bearer'})
    return grant


class SpeechPartRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    sha256: str = Field(pattern=r'^[0-9a-f]{64}$', min_length=64, max_length=64)
    size: int = Field(gt=0, le=90 * 1024 * 1024)


@router.post('/speech-transcription')
def speech_transcription(payload: SpeechPartRequest, authorization: Annotated[str | None, Header()] = None):
    grant = _authorize(authorization, HostCapability.SPEECH_TRANSCRIPTION)
    if grant.tool_name != "speech_transcribe" or not grant.tool_project_id or not grant.tool_call_id:
        raise HTTPException(403, "仅允许天策发起的语音转写任务申请凭证。")
    from app.services.tools.speech_identity import sign_audio
    try:
        return {"proof": sign_audio(payload.sha256, payload.size)}
    except (OSError, ValueError, RuntimeError) as exc:
        raise HTTPException(503, "无法读取本机语音转写身份。") from exc


@router.post('/catalog')
def read_catalog(payload: CatalogRequest, authorization: Annotated[str | None, Header()] = None):
    grant = _authorize(authorization, HostCapability.TOOL_CATALOG)
    name = normalize_tool_name(payload.tool_name)
    if grant.enabled_tool_names is not None and name not in {
        normalize_tool_name(value) for value in grant.enabled_tool_names
    }:
        raise NotFoundError('此工具未在本次调用范围中启用。')
    assert_session_tool_allowed(name, project_id=grant.project_id, session_id=grant.session_id)
    catalog = get_tool_catalog_service()
    if payload.operation == 'get_parameters':
        detail = catalog.get_tool_parameters(name)
        return {'name': name, 'input_schema': detail.input_schema,
                'summary': ToolSummaryResponse.from_domain(catalog.get_tool_summary(name)).model_dump()}
    examples = catalog.get_tool_examples(name, titles=tuple(payload.titles),
        indexes=tuple(payload.indexes), include_all=payload.include_all)
    return {'name': name, 'count': len(examples),
            'items': [ToolExampleDetailResponse.from_domain(item).model_dump() for item in examples]}


@router.post('/run-status')
async def read_run_status(payload: RunStatusRequest, authorization: Annotated[str | None, Header()] = None):
    grant = _authorize(authorization, HostCapability.RUN_STATUS)
    if not grant.project_id or not grant.session_id or not grant.run_id:
        raise BadRequestError('此能力要求当前项目、会话和生成任务身份。')
    access = get_host_capability_access_service()
    status = await get_conversation_run_manager().get_run_status(grant.project_id, grant.session_id)
    if not status.get('running') or status.get('stopping') or status.get('run_id') != grant.run_id:
        access.revoke(grant.token)
        return {'running': False, 'run_id': None}
    if payload.action == 'watch':
        if grant.observer:
            raise BadRequestError('观察租约不能再创建其他租约。')
        try:
            observer = access.delegate_run_observer(grant)
        except ValueError as exc:
            raise HTTPException(401, str(exc)) from exc
        return {'running': True, 'run_id': grant.run_id, 'token': observer.token,
                'lease_seconds': RUN_OBSERVER_LEASE_SECONDS}
    if grant.observer and not access.renew_run_observer(grant.token):
        raise HTTPException(401, '任务观察租约已过期。')
    return {'running': True, 'run_id': grant.run_id}
