import asyncio
from collections.abc import AsyncGenerator

import pytest

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes.llm import chat_socket
from app.core.errors import NotFoundError


def test_desktop_receives_tool_after_phone_closes_without_subscribing_to_parent(monkeypatch):
    from urllib.parse import urlencode
    from app.api.routes.llm import client_tools
    from app.domain.llm.chat import ChatClientCapability, ChatToolCall
    from app.services.project.conversation_run_manager import ConversationRunManager
    from app.services.tools.client_tool_bridge import ClientToolBridgeService

    bridge = ClientToolBridgeService()
    manager = ConversationRunManager(bridge)
    issue_tool = asyncio.Event()
    results = []

    class Stream(_DirectStreamService):
        async def stream_payloads(self, request, **kwargs):
            await issue_tool.wait()
            tool = await bridge.create_request(
                ChatToolCall("call-1", "interact_ai_conversation", '{"action":"send","session_id":"child"}'),
                project_id=request.project_id, session_id=request.session_id, timeout_seconds=15,
                capability=ChatClientCapability("conversation.interaction", 1),
            )
            yield {"kind": "client_tool_request", "client_tool_request": {"request_id": tool.request_id}}
            results.append(await bridge.wait_for_result(tool.request_id, timeout_seconds=15))
            yield {"kind": "done"}

    monkeypatch.setattr(chat_socket, "get_conversation_run_manager", lambda: manager)
    monkeypatch.setattr(chat_socket, "get_project_conversation_stream_service", Stream)
    monkeypatch.setattr(client_tools, "get_client_tool_bridge_service", lambda: bridge)
    app = FastAPI()
    app.include_router(chat_socket.router)
    app.include_router(client_tools.router)
    url = "/llm/client-tools/desktop-events?" + urlencode({
        "executor_id": "desktop", "capabilities": '{"conversation.interaction":1}',
    })
    with TestClient(app) as client:
        with client.websocket_connect(url) as desktop:
            with client.websocket_connect("/llm/chat/completions/socket") as phone:
                command = _start_command("phone", "continue")
                command["request"].update(project_id="translations", session_id="parent")
                phone.send_json(command)
                assert phone.receive_json()["type"] == "opened"
            client.portal.call(issue_tool.set)
            event = desktop.receive_json()
            assert event["kind"] == "client_tool_request"
            tool = event["client_tool_request"]
            assert (tool["project_id"], tool["session_id"]) == ("translations", "parent")
            path = "/llm/client-tools/" + tool["request_id"]
            assert not client.post(path + "/claim", json={"executor_id": "other-page"}).json()["acquired"]
            lease = client.post(path + "/claim", json={"executor_id": "desktop", "attempt_id": "first"}).json()
            assert lease["acquired"] and not lease["resumed"]
        # Reconnecting does not release ownership or re-execute the call.
        with client.websocket_connect(url) as reconnected:
            assert reconnected.receive_json() == event
            repeat = client.post(path + "/claim", json={"executor_id": "desktop", "attempt_id": "first"}).json()
            assert repeat["resumed"] and repeat["claim_id"] == lease["claim_id"]
            result = {"executor_id": "desktop", "claim_id": lease["claim_id"], "ok": True, "content": "sent"}
            assert client.post(path + "/result", json=result).json()["accepted"]
            assert not client.post(path + "/result", json=result).json()["accepted"]
            assert reconnected.receive_json()["request_id"] == tool["request_id"]
        assert [result.content for result in results] == ["sent"]


class _DirectStreamService:
    def validate_conversation_target(self, _request) -> None:
        return None

    async def stream_payloads(
        self,
        request,
        *,
        await_background_tasks: bool = False,
        include_persistence_checkpoints: bool = False,
    ) -> AsyncGenerator[dict[str, object | None], None]:
        del await_background_tasks, include_persistence_checkpoints
        yield {
            "kind": "delta",
            "content": request.messages[0].content,
        }
        yield {
            "kind": "done",
            "finish_reason": "stop",
        }


@pytest.mark.parametrize("trusted", [False, True])
def test_chat_origin_is_transport_metadata(monkeypatch, trusted):
    origins = []

    class Stream(_DirectStreamService):
        async def stream_payloads(self, request, **kwargs):
            origins.append(request.desktop_origin)
            yield {"kind": "done", "finish_reason": "stop"}

    monkeypatch.setattr(chat_socket, "get_project_conversation_stream_service", Stream)
    application = FastAPI()
    application.include_router(chat_socket.router)
    headers = {"x-tiance-desktop-origin": "1"} if trusted else {}
    with TestClient(application).websocket_connect("/llm/chat/completions/socket", headers=headers) as socket:
        socket.send_json(_start_command("test", "text"))
        assert [socket.receive_json()["type"] for _ in range(3)] == ["opened", "event", "complete"]
    assert origins == [trusted]


def test_chat_socket_multiplexes_independent_channels(monkeypatch) -> None:
    monkeypatch.setattr(
        chat_socket,
        "get_project_conversation_stream_service",
        lambda: _DirectStreamService(),
    )
    application = FastAPI()
    application.include_router(chat_socket.router)

    with TestClient(application).websocket_connect(
        "/llm/chat/completions/socket",
    ) as websocket:
        websocket.send_json(_start_command("channel-a", "A"))
        websocket.send_json(_start_command("channel-b", "B"))

        messages = [websocket.receive_json() for _ in range(8)]

    by_channel: dict[str, list[dict]] = {"channel-a": [], "channel-b": []}
    for message in messages:
        by_channel[message["channel_id"]].append(message)

    for channel_id, expected_content in (("channel-a", "A"), ("channel-b", "B")):
        channel_messages = by_channel[channel_id]
        assert [message["type"] for message in channel_messages] == [
            "opened",
            "event",
            "event",
            "complete",
        ]
        assert channel_messages[1]["event"]["content"] == expected_content
        assert channel_messages[2]["event"]["kind"] == "done"


def test_chat_socket_rejects_invalid_commands_without_closing_connection() -> None:
    application = FastAPI()
    application.include_router(chat_socket.router)

    with TestClient(application).websocket_connect(
        "/llm/chat/completions/socket",
    ) as websocket:
        websocket.send_json({
            "type": "start",
            "channel_id": "invalid",
            "request": {},
        })
        error = websocket.receive_json()

    assert error == {
        "type": "error",
        "channel_id": "invalid",
        "status": 400,
        "code": "bad_request",
        "error": "会话流通道命令参数无效。",
    }


def test_chat_socket_reconciles_orphaned_running_session(monkeypatch) -> None:
    reconciled: list[tuple[str, str]] = []

    class _MissingRunManager:
        async def subscribe(self, project_id, session_id, _checkpoint_message_id):
            raise NotFoundError("当前会话没有正在运行的生成任务。")

    class _ConversationService:
        def reconcile_missing_run_runtime_status(self, project_id, session_id):
            reconciled.append((project_id, session_id))

    monkeypatch.setattr(
        chat_socket,
        "get_conversation_run_manager",
        lambda: _MissingRunManager(),
    )
    monkeypatch.setattr(
        chat_socket,
        "get_project_conversation_service",
        lambda: _ConversationService(),
    )
    application = FastAPI()
    application.include_router(chat_socket.router)

    with TestClient(application).websocket_connect(
        "/llm/chat/completions/socket",
    ) as websocket:
        websocket.send_json({
            "type": "subscribe",
            "channel_id": "orphaned",
            "project_id": "project-1",
            "session_id": "session-1",
        })
        error = websocket.receive_json()

    assert error["type"] == "error"
    assert error["status"] == 404
    assert reconciled == [("project-1", "session-1")]


def test_chat_socket_send_timeout_closes_stalled_connection(monkeypatch) -> None:
    class _StalledWebSocket:
        def __init__(self) -> None:
            self.closed = False

        async def send_json(self, _payload) -> None:
            await asyncio.Event().wait()

        async def close(self, *, code: int) -> None:
            assert code == 1011
            self.closed = True

    async def run_test() -> None:
        websocket = _StalledWebSocket()
        session = chat_socket._ChatSocketSession(websocket)
        monkeypatch.setattr(chat_socket, "_SOCKET_SEND_TIMEOUT_SECONDS", 0.01)

        with pytest.raises(chat_socket._ChatSocketSendTimeoutError):
            await session._send({"type": "complete", "channel_id": "slow"})
        assert websocket.closed is True

    asyncio.run(run_test())


def _start_command(channel_id: str, content: str) -> dict:
    return {
        "type": "start",
        "channel_id": channel_id,
        "request": {
            "provider_id": "provider-a",
            "model_id": "model-a",
            "messages": [
                {
                    "role": "user",
                    "content": content,
                    "message_id": f"message-{content.lower()}",
                }
            ],
        },
    }
