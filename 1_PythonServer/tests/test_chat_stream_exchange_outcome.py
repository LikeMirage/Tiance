"""Use actual adapters and the persisted journal, including exits before HTTP EOF."""
import asyncio
from dataclasses import replace
import sqlite3

import httpx
import pytest

from app.domain.llm.chat import ChatStreamEventKind as Kind
from app.domain.llm.provider_catalog import AuthScheme, ProviderProtocolFamily as Family
from app.domain.llm.provider_runtime import ProviderRuntimeConfig
from app.infra.llm import chat_remote_client as remote
from app.repositories.project.conversation_database import list_embedded_artifacts_range
from tests.test_openai_responses_adapter import _provider_entry
from tests.test_streaming_http_audit import audit_fixture


TEXT = b'data: {"type":"response.output_text.delta","delta":"hello"}\n\n'
COMPLETE = b'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'


class _Stream(httpx.AsyncByteStream):
    def __init__(self, content, outcome):
        self.content = content
        self.outcome = outcome
        self.closed = 0

    async def __aiter__(self):
        yield self.content
        if self.outcome == "disconnect":
            raise httpx.ReadError("connection lost")
        if self.outcome == "cancel":
            raise asyncio.CancelledError
        if self.outcome == "eof":
            return
        raise AssertionError("do not wait for HTTP EOF after a terminal event")

    async def aclose(self):
        self.closed += 1


def _exercise(tmp_path, monkeypatch, family, data, outcome):
    audit, request = audit_fixture(tmp_path)
    auth = {
        Family.ANTHROPIC_MESSAGES: AuthScheme.X_API_KEY,
        Family.GEMINI_GENERATE_CONTENT: AuthScheme.X_GOOG_API_KEY,
    }.get(family, AuthScheme.BEARER_TOKEN)
    provider = replace(_provider_entry(), protocol_family=family, generation_auth_schemes={family: auth})
    body = _Stream(data, outcome)

    async def run():
        transport = httpx.MockTransport(lambda _: httpx.Response(200, stream=body))
        async with httpx.AsyncClient(transport=transport) as client:
            monkeypatch.setattr(remote, "get_shared_http_client", lambda: client)
            monkeypatch.setattr(remote, "get_http_timeout", lambda **kwargs: None)
            stream = remote.ChatRemoteClient().stream(
                provider_template=provider, request=request, api_key="dummy",
                runtime_config=ProviderRuntimeConfig("provider", "test", "https://example.test"),
                on_exchange=audit.record_http_exchange,
            )
            kinds = []
            try:
                if outcome == "close":
                    assert (await anext(stream)).kind == Kind.DELTA
                elif outcome in {"cancel", "disconnect"}:
                    with pytest.raises(asyncio.CancelledError if outcome == "cancel" else httpx.ReadError):
                        async for event in stream:
                            kinds.append(event.kind)
                    assert Kind.DELTA in kinds
                else:
                    async for event in stream:
                        kinds.append(event.kind)
                        if outcome == "close_after_done" and event.kind == Kind.DONE:
                            break
                    assert kinds[-1] == (Kind.ERROR if outcome in {"error", "eof"} else Kind.DONE)
            finally:
                await stream.aclose()
                await audit.close()

    asyncio.run(run())
    assert body.closed == 1
    workspace = tmp_path / ".Tiance"
    with sqlite3.connect(workspace / "tiance.db") as db:
        rows = db.execute("SELECT event_type, artifact_id FROM conversation_journal ORDER BY event_id").fetchall()
    item, = list_embedded_artifacts_range(
        workspace, session_id=request.session_id, kind="model_http_exchange", offset=0, limit=2,
    )
    assert len(rows) == 2 and rows[0][0] == "model.http_exchange.pending"
    assert rows[0][1] == rows[1][1] == item["artifact_id"]
    payload = item["content"]
    assert payload["response"]["body"]["content"].encode() == data
    assert payload["response"]["status"] == 200
    return rows[-1][0], payload["error"]


@pytest.mark.parametrize("family, data, outcome", [
    (Family.OPENAI_RESPONSES, TEXT + COMPLETE, "finish"),
    (Family.OPENAI_RESPONSES, TEXT + COMPLETE, "close_after_done"),
    (Family.OPENAI_COMPATIBLE, b'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', "finish"),
    (Family.ANTHROPIC_MESSAGES, b'data: {"type":"message_stop"}\n\n', "finish"),
    (Family.GEMINI_GENERATE_CONTENT, b'data: {"candidates":[{"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n', "finish"),
], ids=["responses", "stop-on-done", "compatible", "anthropic", "gemini"])
def test_protocol_completion_is_recorded_once(tmp_path, monkeypatch, family, data, outcome):
    assert _exercise(tmp_path, monkeypatch, family, data, outcome) == ("model.http_exchange.completed", None)


@pytest.mark.parametrize("outcome", ["close", "cancel", "disconnect", "error"])
def test_no_success_for_aborted_stream(tmp_path, monkeypatch, outcome):
    data = TEXT + (b'data: {"type":"response.failed","response":{"status":"failed"}}\n\n' if outcome == "error" else b"")
    event, error = _exercise(tmp_path, monkeypatch, Family.OPENAI_RESPONSES, data, outcome)
    assert event == "model.http_exchange.failed"
    assert error is not None
    if outcome in {"cancel", "disconnect"}:
        assert error["type"] == ("CancelledError" if outcome == "cancel" else "ReadError")


def test_clean_transport_eof_without_protocol_completion_still_emits_model_error(tmp_path, monkeypatch):
    # The HTTP body reached natural EOF. A missing protocol marker still fails
    # the model round, independently of the transport outcome.
    event, error = _exercise(tmp_path, monkeypatch, Family.OPENAI_RESPONSES, TEXT, "eof")
    assert event == "model.http_exchange.completed" and error is None
