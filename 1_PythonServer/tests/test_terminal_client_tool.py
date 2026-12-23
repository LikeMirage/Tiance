"""Exercise the installed tool metadata, dynamic executor and client bridge together."""
import asyncio
import json
from types import SimpleNamespace

import pytest

from app.domain.llm.chat import ChatClientCapability, ChatCompletionRequest, ChatToolCall
from app.services.project.conversation_tool_loop import ConversationToolLoop
from app.services.tools.client_tool_bridge import ClientToolBridgeService, ClientToolResultPayload
from app.services.tools.tool_execution import ToolExecutionService
from app.services.tools.tool_registry import ToolRegistryService
from tests.formal_tool_paths import TOOLS_ROOT, resolve_formal_tool_root


@pytest.fixture(scope="module")
def registry():
    catalog = json.loads((TOOLS_ROOT / "catalog.json").read_text(encoding="utf-8"))
    projects = {p["project_id"]: p for p in catalog["projects"]}
    roots = [resolve_formal_tool_root(name) for name in ("terminal_manager", "execute_dynamic_tool")]
    tools = [SimpleNamespace(**projects[root.name], root_path=str(root)) for root in roots]
    registry = ToolRegistryService(SimpleNamespace(
        list_toolsets=lambda: [SimpleNamespace(**c) for c in catalog["categories"]],
        list_tool_folders=lambda key: [tool for tool in tools if tool.category_id == key],
    ))
    registry.rebuild_registry()
    terminal = registry.get_enabled_entry("terminal_manager")
    assert terminal.dynamic and not terminal.parallel
    return registry


@pytest.mark.parametrize("desktop,offered,version,expected", [
    (True, "terminal.manager", 3, True),
    (True, "terminal.manager", 2, False),
    (False, "terminal.manager", 3, False),
    (True, "editor.tabs", 3, False),
])
def test_terminal_dynamic_bridge_requires_both_source_and_capability(registry, desktop, offered, version, expected):
    async def run():
        settings = SimpleNamespace(tools_enabled=True, enabled_tool_names=("terminal_manager",))
        bridge = ClientToolBridgeService()
        loop = ConversationToolLoop(
            chat_service=None,
            conversation_service=SimpleNamespace(get_session=lambda *_: SimpleNamespace(settings=settings)),
            tool_execution_service=ToolExecutionService(registry),
            tool_result_guidance_service=None, project_service=None, tool_call_record_service=None,
            client_tool_bridge_service=bridge,
        )
        request = ChatCompletionRequest(
            provider_id="test", model_id="test", messages=(), project_id="project", session_id="chat",
            desktop_origin=desktop, client_capabilities=(ChatClientCapability(offered, version),),
        )
        call = ChatToolCall(call_id="test", name="execute_dynamic_tool", arguments=json.dumps({
            "tool_name": "terminal_manager", "arguments": {"action": "list"},
        }))
        seen = False
        async for event in loop._execute_dynamic_tool_call_events(request, call):
            item = event.client_tool_request
            if item is None:
                continue
            assert not seen
            seen = True
            assert item.project_id == "project" and item.session_id == "chat"
            assert item.capability == ChatClientCapability("terminal.manager", 3)
            assert item.model_context.get("desktop_origin", False) is expected
            claim = await bridge.claim_request(item.request_id, executor_id="test")
            assert claim.acquired
            assert await bridge.submit_result(
                item.request_id, ClientToolResultPayload(ok=expected),
                executor_id="test", claim_id=claim.claim_id,
            )
        assert seen

    asyncio.run(run())
