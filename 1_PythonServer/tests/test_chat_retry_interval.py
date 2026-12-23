import asyncio
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest

from app.core.errors import to_provider_request_error
from app.domain.llm.chat import ChatCompletionResult, ChatMessage, ChatMessageRole, ChatStreamEvent, ChatStreamEventKind
from app.services.llm.chat import retry, service as service_module
from app.services.llm.provider import config_runtime
from app.schemas.llm.chat import ChatCompletionRequestBody
from pydantic import ValidationError
from tests import test_chat_usage_recording as support


def upstream_error(header=None):
    request = httpx.Request("POST", "https://example.test/responses")
    response = httpx.Response(429, request=request, json={"error": "capacity"},
                              headers={"Retry-After": header} if header is not None else {})
    return httpx.HTTPStatusError("capacity", request=request, response=response)


def test_request_contract_preserves_zero_and_rejects_negative_interval():
    payload = {"provider_id": "deepseek", "model_id": "deepseek-v4"}
    assert ChatCompletionRequestBody(**payload).to_domain().upstream_retry_interval_seconds == 5
    assert ChatCompletionRequestBody(**payload, upstream_retry_interval_seconds=0).to_domain().upstream_retry_interval_seconds == 0
    with pytest.raises(ValidationError):
        ChatCompletionRequestBody(**payload, upstream_retry_interval_seconds=-1)


@pytest.fixture(autouse=True)
def decrypt_test_key(monkeypatch):
    monkeypatch.setattr(config_runtime, "resolve_api_key_secret", lambda _key: "sk-test")


def setup_attempts(streaming, failure=None):
    result = ChatCompletionResult(provider_id="deepseek", model_id="deepseek-v4",
                                  message=ChatMessage(role=ChatMessageRole.ASSISTANT, content="ok"))
    success = (ChatStreamEvent(kind=ChatStreamEventKind.DELTA, content="ok"),
               ChatStreamEvent(kind=ChatStreamEventKind.DONE)) if streaming else result
    attempts = (failure or upstream_error("5"), success)
    remote = support._SequencedRemoteClient(**{"stream_attempts" if streaming else "complete_attempts": attempts})
    recorder = support._FakeExchangeRecorder()
    service = support._build_service(remote_client=remote, usage_service=support._FakeUsageService(), http_exchange_recorder=recorder)
    request = replace(support._request(project_id="p", session_id="s"), upstream_retry_interval_seconds=9)
    async def consume(req=request):
        return await support._collect_stream(service, req) if streaming else await service.complete(req)
    return remote, recorder, request, consume


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("interval", [0, 5])
@pytest.mark.parametrize("header", ["405207", "Tue, 01 Jan 2097 12:00:00 GMT"])
def test_retry_uses_only_session_interval_and_preserves_request(monkeypatch, streaming, interval, header):
    remote, recorder, request, consume = setup_attempts(streaming, upstream_error(header))
    waits = []
    async def sleep(seconds):
        assert len(remote.requests) == 1
        assert [a["status"] for a in recorder.attempts] == ["failed"]
        waits.append(seconds)
    monkeypatch.setattr(retry, "asyncio", SimpleNamespace(sleep=sleep))
    asyncio.run(consume(replace(request, upstream_retry_interval_seconds=interval)))
    assert waits == ([interval] if interval else [])
    assert len(remote.requests) == 2
    assert remote.requests[0].messages == remote.requests[1].messages == request.messages
    assert [a["status"] for a in recorder.attempts] == ["failed", "completed"]


@pytest.mark.parametrize("streaming", [False, True])
def test_pool_timeout_is_local_and_does_not_add_a_hidden_retry(streaming):
    remote, recorder, request, consume = setup_attempts(streaming, httpx.PoolTimeout(""))
    result = asyncio.run(consume(replace(request, upstream_retry_interval_seconds=0)))
    assert len(remote.requests) == 2
    assert [a["status"] for a in recorder.attempts] == ["failed", "completed"]
    failure = recorder.attempts[0]
    assert failure["error_code"] == "local_connection_pool_timeout"
    assert "本地连接池" in failure["error_message"] and "PoolTimeout" in failure["error_message"]
    if streaming:
        notice = next(e for e in result if e.kind == ChatStreamEventKind.RETRY_RESET)
        assert (notice.error_code, notice.error) == (failure["error_code"], failure["error_message"])


def test_local_pool_and_upstream_timeouts_remain_distinct_in_http_responses():
    local = to_provider_request_error(httpx.PoolTimeout(""))
    remote = to_provider_request_error(httpx.ReadTimeout("ReadTimeout"))
    assert (local.status_code, local.code) == (503, "local_connection_pool_timeout")
    assert (remote.status_code, remote.code, remote.message) == (502, "upstream_connection_error", "ReadTimeout")


def test_retry_notice_shows_session_deadline_when_provider_suggests_days(monkeypatch):
    from app.services.project.conversation_stream_events import stream_event_to_payload

    remote, _, request, _ = setup_attempts(True, upstream_error("405207"))
    service = support._build_service(remote_client=remote, usage_service=support._FakeUsageService())
    monkeypatch.setattr(service_module, "time", lambda: 1_800_000_000)
    async def run():
        entered, resume = asyncio.Event(), asyncio.Event()
        observed = []
        async def wait(configured):
            assert configured == 5
            entered.set()
            await resume.wait()
        async def collect():
            async for event in service.stream(replace(request, emit_response_boundaries=True, upstream_retry_interval_seconds=5)):
                observed.append(stream_event_to_payload(event))
        monkeypatch.setattr(service_module, "wait_for_upstream_retry", wait)
        task = asyncio.create_task(collect())
        await asyncio.wait_for(entered.wait(), 2)
        assert len(remote.requests) == 1
        assert observed[-1]["kind"] == "retry_reset"
        assert observed[-1]["retry_at"] == 1_800_000_005
        resume.set()
        await asyncio.wait_for(task, 2)
        assert len(remote.requests) == 2
        assert [e["kind"] for e in observed].count("model_response_started") == 2
    asyncio.run(run())


@pytest.mark.parametrize("streaming", [False, True])
def test_no_wait_or_extra_request_when_retries_disabled(monkeypatch, streaming):
    remote, recorder, request, consume = setup_attempts(streaming)
    async def unexpected_wait(*_):
        pytest.fail("No wait after the final attempt")
    monkeypatch.setattr(service_module, "wait_for_upstream_retry", unexpected_wait)
    async def run():
        if streaming:
            events = await consume(replace(request, upstream_retry_count=0))
            assert events[-1].kind == ChatStreamEventKind.ERROR
        else:
            with pytest.raises(httpx.HTTPStatusError):
                await consume(replace(request, upstream_retry_count=0))
    asyncio.run(run())
    assert len(remote.requests) == 1


@pytest.mark.parametrize("streaming", [False, True])
def test_cancel_during_wait_never_sends_next_attempt(monkeypatch, streaming):
    remote, recorder, request, consume = setup_attempts(streaming)
    async def run():
        entered = asyncio.Event()
        async def wait(configured):
            entered.set()
            await retry.wait_for_upstream_retry(configured)
        monkeypatch.setattr(service_module, "wait_for_upstream_retry", wait)
        task = asyncio.create_task(consume())
        await asyncio.wait_for(entered.wait(), timeout=2)
        assert not task.done()  # The event loop remains available while waiting.
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=1)
    asyncio.run(run())
    assert len(remote.requests) == 1
    assert [a["status"] for a in recorder.attempts] == ["failed"]
