import assert from "node:assert/strict";
import { after, test } from "node:test";
import React, { act } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", server: { middlewareMode: true, watch: null }, plugins: [{
  name: "process-detail-fixture", enforce: "pre",
  transform(_, id) {
    if (id.endsWith("/getProjectConversationMessage.ts")) return "export const getProjectConversationMessage = (...args) => globalThis.readProcessFixture(...args)";
    if (id.endsWith("/SlidingContent.tsx")) return "export const SlidingContent = p => p.expanded || p.collapsedHeight ? p.children : null";
    if (id.endsWith("/LazyMarkdownPreview.tsx")) return "export const LazyMarkdownPreview = p => p.content";
  },
}] });
after(() => vite.close());
const load = path => vite.ssrLoadModule("/src/features/ai-panel/" + path);
const { mapConversationMessages } = await load("model/chatMessage.ts");
const { buildChatDisplayMessages } = await load("model/chatDisplayMessages.ts");
const { ChatProcessFoldProvider, ChatProcessFoldScope, countMessageThinkingSegments } = await load("model/chatProcessFoldState.tsx");
const { AssistantProcessTimeline } = await load("ui/ChatAssistantProcessTimeline.tsx");
const h = React.createElement;

test("expanded history loads only the selected source row, retries errors and reuses its detail", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const row = (message_id, role, fields) => ({ message_id, role, status: "done", content: "", updated_at: "v1", session_id: "s", ...fields });
  const user = row("u", "user", { content: "question" });
  const call = { call_id: "c", name: "lookup", arguments: "" };
  const assistant = row("a", "assistant", { tool_calls: [call],
    deferred_process: { thinking: true, call_titles: ["检查清单"], tool: null } });
  const tool = row("t", "tool", { deferred_process: { thinking: false, call_titles: [],
    tool: { call_id: "c", name: "lookup", title: "检查清单", ok: false } } });
  const answer = row("final", "assistant", { content: "answer" });
  const messages = buildChatDisplayMessages(mapConversationMessages([user, assistant, tool, answer], [], [], "p"));
  const message = messages.at(-1);
  assert.equal(countMessageThinkingSegments(message), 1);
  const calls = [];
  globalThis.readProcessFixture = async (project, session, id) => {
    assert.equal(project, "p"); assert.equal(session, "s");
    calls.push(id);
    if (id === "a") return row("a", "assistant", { thinking_content: "reasoning detail" });
    if (calls.filter(value => value === "t").length === 1) throw new Error("offline");
    return row("t", "tool", { content: JSON.stringify({ tool: "lookup", call_id: "c", arguments: "arguments detail", error: "failed detail", ok: false }) });
  };
  let view;
  const click = node => act(async () => node.props.onClick());
  const button = className => view.root.findByProps({ className });
  try {
    await act(async () => {
      view = create(h(ChatProcessFoldProvider, { sessionKey: "p:s" }, h(ChatProcessFoldScope, { turnId: "u", thinkingOffset: 0 },
        h(AssistantProcessTimeline, { message, autoCollapseProcess: true, isStreamingMessage: false, interactions: {}, clockTick: 0 }))));
    });
    await click(button("chat-msg__processed-toggle"));
    assert.deepEqual(calls, []);
    await click(button("chat-msg__thinking-toggle"));
    assert.deepEqual(calls, ["a"]);
    assert.match(JSON.stringify(view.toJSON()), /reasoning detail/);
    const group = view.root.findAllByType("button").find(b => b.props.className?.includes("tools-toggle"));
    await click(group);
    assert.deepEqual(calls, ["a"]);
    assert.match(JSON.stringify(view.toJSON()), /检查清单/);
    await click(button("chat-msg__tool-head-main"));
    assert.match(JSON.stringify(view.toJSON()), /offline/);
    await click(view.root.findAllByType("button").find(b => b.children.includes("重试")));
    assert.match(JSON.stringify(view.toJSON()), /failed detail/);
    assert.match(JSON.stringify(view.toJSON()), /arguments detail/);
    await click(button("chat-msg__tool-head-main"));
    await click(button("chat-msg__tool-head-main"));
    assert.deepEqual(calls, ["a", "t", "t"]);
  } finally {
    if (view) await act(async () => view.unmount());
    delete globalThis.readProcessFixture;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
