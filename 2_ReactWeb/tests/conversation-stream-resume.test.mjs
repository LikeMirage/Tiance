import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const vite = await createServer({
  appType: "custom",
  logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true },
});
const {
  prepareConversationStreamFullReplay,
  prepareConversationStreamResume,
} = await vite.ssrLoadModule(
  "/src/features/ai-panel/model/conversationStreamResume.ts",
);
const { buildChatDisplayMessages } = await vite.ssrLoadModule(
  "/src/features/ai-panel/model/chatDisplayMessages.ts",
);
const { createChatStreamAccumulator } = await vite.ssrLoadModule(
  "/src/features/ai-panel/model/chatStreamAccumulator.ts",
);
const {
  formatChatRetryNotice,
  formatChatRunFailureNotice,
  mapConversationMessages,
} = await vite.ssrLoadModule(
  "/src/features/ai-panel/model/chatMessage.ts",
);
const { processSequencedChatStreamEvent } = await vite.ssrLoadModule(
  "/src/features/ai-panel/model/chatStreamEventSequence.ts",
);
const { mergeStreamingRuntimeStatuses } = await vite.ssrLoadModule(
  "/src/features/ai-panel/model/conversationRuntimeState.ts",
);

after(async () => {
  await vite.close();
});

test("高速增量按帧合并，窗口隐藏、任务结束和取消仍会提交最后一段", () => {
  const frames = new Map(), timers = new Map();
  let serial = 0, writes = 0;
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  const schedule = (queue, callback) => { queue.set(++serial, callback); return serial; };
  globalThis.window = {
    requestAnimationFrame: (fn) => schedule(frames, fn), cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout: (fn) => schedule(timers, fn), clearTimeout: (id) => timers.delete(id),
  };
  globalThis.document = { visibilityState: "visible" };
  try {
    let messages = [message({ id: "a", status: "running" })];
    const start = () => createChatStreamAccumulator({
      assistantId: "a", sessionId: "s", streamProjectId: "p", isSessionPresented: () => true,
      streamingEnabled: true, onUsage() {},
      updateSessionMessages: (_p, _s, fn) => { writes++; messages = fn(messages); },
    });
    let accumulator = start();
    const emit = (kind, content) => accumulator.handleEvent({ kind, content });
    for (let i = 0; i < 20; i++) emit("thinking_delta", "想");
    assert.equal(writes, 0);
    assert.equal(frames.size, 1);
    frames.values().next().value();
    assert.equal(writes, 1);
    assert.equal(messages[0].thinkingContent, "想".repeat(20));
    assert.equal(timers.size, 0);

    emit("delta", "甲");
    globalThis.document.visibilityState = "hidden";
    timers.values().next().value();
    assert.equal(frames.size, 0);
    emit("delta", "乙");
    assert.equal(frames.size, 0);
    accumulator.finalizeCompleted();
    assert.equal(messages[0].content, "甲乙");
    assert.equal(messages[0].status, "done");
    assert.equal(timers.size, 0);

    globalThis.document.visibilityState = "visible";
    messages = [message({ id: "a", status: "running" })];
    accumulator = start();
    emit("delta", "丙");
    accumulator.finalizeCancelled();
    assert.equal(messages[0].content, "丙");
    assert.equal(messages[0].status, "cancelled");
    assert.equal(frames.size + timers.size, 0);
  } finally {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  }
});

test("重连时把已保存的工具轮次整理成一个运行中消息且不重复正文", () => {
  const userMessage = message({
    id: "user-1",
    role: "user",
    content: "写一篇长文",
  });
  const assistantMessage = message({
    id: "assistant-1",
    role: "assistant",
    content: "好的，现在开始写。",
    processItems: [
      { id: "content-1", type: "content", content: "好的，现在开始写。" },
      {
        id: "tool-call-1",
        type: "tool",
        tool: tool({ status: "running", finishedAt: null }),
      },
    ],
    toolCalls: [tool({ status: "running", finishedAt: null })],
  });
  const toolMessage = message({
    id: "tool-result-1",
    role: "tool",
    content: JSON.stringify({
      arguments: { path: "chapter.md" },
      call_id: "call-1",
      ok: true,
      result: { written: true },
      tool: "write_text_file",
    }),
    toolCallId: "call-1",
  });

  const snapshot = prepareConversationStreamResume(
    [userMessage, assistantMessage, toolMessage],
    "fallback-assistant",
    5000,
  );

  assert.equal(snapshot.checkpointMessageId, "tool-result-1");
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.assistantMessage.content, "");
  assert.deepEqual(
    snapshot.assistantMessage.processItems
      .filter((item) => item.type === "content")
      .map((item) => item.content),
    ["好的，现在开始写。"],
  );
  const resumedTool = snapshot.assistantMessage.processItems.find(
    (item) => item.type === "tool",
  );
  assert.equal(resumedTool.tool.status, "done");
  assert.equal(snapshot.assistantMessage.toolCalls[0].status, "done");
});

test("只有用户消息尚未产生持久化轮次时从流开头恢复", () => {
  const snapshot = prepareConversationStreamResume([
    message({ id: "user-only", role: "user", content: "继续" }),
  ], "assistant-new", 6000);

  assert.equal(snapshot.checkpointMessageId, null);
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.assistantMessage.id, "assistant-new");
});

test("重连时继续追加尚未跨过正文或工具边界的同一段思考", () => {
  const snapshot = prepareConversationStreamResume([
    message({ id: "user-thinking", role: "user", content: "继续分析" }),
    message({
      id: "assistant-thinking",
      thinkingContent: "搜索语",
      processItems: [{
        id: "thinking-partial",
        type: "thinking",
        content: "搜索语",
        status: "done",
        startedAt: 1000,
        finishedAt: 1100,
      }],
    }),
  ], "assistant-thinking-resumed", 2000);

  assert.equal(snapshot.assistantMessage.processItems.length, 1);
  assert.equal(snapshot.assistantMessage.processItems[0].type, "thinking");
  assert.equal(snapshot.assistantMessage.processItems[0].status, "running");
  assert.equal(snapshot.assistantMessage.processItems[0].finishedAt, null);

  let messages = snapshot.messages;
  const accumulator = createChatStreamAccumulator({
    assistantId: snapshot.assistantMessage.id,
    initialMessage: snapshot.assistantMessage,
    isSessionPresented: () => false,
    onUsage: () => undefined,
    sessionId: "session-thinking-resume",
    streamProjectId: "project-thinking-resume",
    streamingEnabled: false,
    updateSessionMessages: (_projectId, _sessionId, updater) => {
      messages = updater(messages);
    },
  });

  accumulator.handleEvent({ kind: "thinking_delta", content: "句和结果" });
  accumulator.flushNow();

  const thinkingItems = messages.at(-1).processItems.filter(
    (item) => item.type === "thinking",
  );
  assert.equal(thinkingItems.length, 1);
  assert.equal(thinkingItems[0].content, "搜索语句和结果");
});

test("重连不会跨过正文或工具边界合并原本独立的思考", () => {
  const snapshot = prepareConversationStreamResume([
    message({ id: "user-boundary", role: "user", content: "继续执行" }),
    message({
      id: "assistant-boundary",
      content: "准备调用工具",
      processItems: [
        {
          id: "thinking-before-tool",
          type: "thinking",
          content: "先分析",
          status: "done",
          startedAt: 1000,
          finishedAt: 1100,
        },
        { id: "content-before-tool", type: "content", content: "准备调用工具" },
        { id: "tool-boundary", type: "tool", tool: tool({ status: "done" }) },
      ],
      toolCalls: [tool({ status: "done" })],
    }),
  ], "assistant-boundary-resumed", 2000);

  const thinking = snapshot.assistantMessage.processItems.find(
    (item) => item.type === "thinking",
  );
  assert.equal(thinking.status, "done");
});

test("保存点失效改为完整重放时以本轮已保存进度为基线", () => {
  const snapshot = prepareConversationStreamFullReplay([
    message({ id: "user-old", role: "user", content: "旧问题" }),
    message({ id: "assistant-old", role: "assistant", content: "旧回答" }),
    message({ id: "user-current", role: "user", content: "当前问题" }),
    message({ id: "assistant-partial", role: "assistant", content: "当前部分回答" }),
  ], "assistant-replay", 6500);

  assert.deepEqual(
    snapshot.messages.map((item) => item.id),
    ["user-old", "assistant-old", "user-current", "assistant-partial"],
  );
  assert.equal(snapshot.assistantMessage.content, "");
  assert.deepEqual(
    snapshot.assistantMessage.processItems
      .filter((item) => item.type === "content")
      .map((item) => item.content),
    ["当前部分回答"],
  );
  assert.equal(snapshot.checkpointMessageId, null);
});

test("多轮工具结果在跨项目恢复时合并为一个连续助手轮次", () => {
  const messages = [message({ id: "user-multi", role: "user", content: "执行两步" })];
  for (const [index, content] of [[1, "第一步"], [2, "第二步"]]) {
    const callId = `call-${index}`;
    const toolItem = tool({
      id: `tool-${callId}`,
      callId,
      name: `tool_${index}`,
      status: "running",
    });
    messages.push(message({
      id: `assistant-${index}`,
      role: "assistant",
      content,
      processItems: [
        { id: `content-${index}`, type: "content", content },
        { id: toolItem.id, type: "tool", tool: toolItem },
      ],
      toolCalls: [toolItem],
    }));
    messages.push(message({
      id: `tool-result-${index}`,
      role: "tool",
      content: JSON.stringify({
        arguments: {},
        call_id: callId,
        ok: true,
        result: { index },
        tool: `tool_${index}`,
      }),
      toolCallId: callId,
    }));
  }

  const snapshot = prepareConversationStreamResume(
    messages,
    "fallback-multi",
    7000,
  );

  assert.equal(snapshot.messages.length, 2);
  assert.deepEqual(
    snapshot.assistantMessage.processItems
      .filter((item) => item.type === "content")
      .map((item) => item.content),
    ["第一步", "第二步"],
  );
  assert.deepEqual(
    snapshot.assistantMessage.toolCalls.map((item) => item.status),
    ["done", "done"],
  );
});

test("关闭流式显示时工具边界仍会保存前段正文并在结束时补上后段正文", () => {
  let messages = [message({
    id: "assistant-live",
    role: "assistant",
    status: "running",
  })];
  const accumulator = createChatStreamAccumulator({
    assistantId: "assistant-live",
    isSessionPresented: () => false,
    onUsage: () => undefined,
    sessionId: "session-a",
    streamProjectId: "project-a",
    streamingEnabled: false,
    updateSessionMessages: (projectId, sessionId, updater) => {
      assert.equal(projectId, "project-a");
      assert.equal(sessionId, "session-a");
      messages = updater(messages);
    },
  });

  accumulator.handleEvent({ kind: "delta", content: "工具前正文" });
  assert.equal(messages[0].content, "");

  accumulator.handleEvent({
    kind: "tool_call",
    tool_call: {
      call_id: "call-live",
      name: "write_text_file",
      arguments: "{}",
    },
  });
  assert.deepEqual(
    messages[0].processItems
      .filter((item) => item.type === "content")
      .map((item) => item.content),
    ["工具前正文"],
  );
  assert.equal(messages[0].toolCalls[0].status, "running");

  accumulator.handleEvent({
    kind: "tool_result",
    tool_result: {
      call_id: "call-live",
      name: "write_text_file",
      arguments: "{}",
      ok: true,
      content: "完成",
    },
  });
  assert.equal(messages[0].toolCalls[0].status, "done");

  accumulator.handleEvent({ kind: "delta", content: "工具后正文" });
  assert.equal(messages[0].content, "");
  accumulator.flushNow();
  assert.equal(messages[0].content, "工具后正文");
});

test("上游重试只撤销未提交片段并保留已经完成的工具轮次", () => {
  let messages = [message({
    id: "assistant-retry",
    role: "assistant",
    status: "running",
  })];
  const accumulator = createChatStreamAccumulator({
    assistantId: "assistant-retry",
    isSessionPresented: () => false,
    onUsage: () => undefined,
    sessionId: "session-retry",
    streamProjectId: "project-retry",
    streamingEnabled: false,
    updateSessionMessages: (_projectId, _sessionId, updater) => {
      messages = updater(messages);
    },
  });

  accumulator.handleEvent({ kind: "delta", content: "已提交工具前正文" });
  accumulator.handleEvent({
    kind: "tool_call",
    tool_call: {
      call_id: "call-committed",
      name: "write_text_file",
      arguments: "{}",
    },
  });
  accumulator.handleEvent({
    kind: "tool_result",
    tool_result: {
      call_id: "call-committed",
      name: "write_text_file",
      arguments: "{}",
      ok: true,
      content: "完成",
    },
  });
  accumulator.handleEvent({ kind: "delta", content: "断流前残片" });
  accumulator.handleEvent({ kind: "thinking_delta", content: "未提交思考" });
  accumulator.handleEvent({
    kind: "retry_reset",
    error: "上游请求失败",
    retry_at: 1797147090,
    attempt_index: 2,
    attempt_count: 2,
  });

  assert.equal(messages.length, 1);
  const failure = messages[0].processItems.at(-1).message;
  assert.equal(failure.role, "error");
  assert.equal(failure.content, "上游请求失败");
  assert.equal(failure.runAttemptFailure.attempt_index, 1);
  assert.equal(failure.runAttemptFailure.attempt_count, 2);
  assert.deepEqual(messages[0].processItems.map((item) => item.type), [
    "content", "tool", "attempt_failure",
  ]);
  assert.equal(messages[0].content, "");
  assert.equal(messages[0].thinkingContent, "");
  assert.deepEqual(
    messages[0].processItems
      .filter((item) => item.type === "content")
      .map((item) => item.content),
    ["已提交工具前正文"],
  );
  assert.equal(messages[0].toolCalls.length, 1);
  assert.equal(messages[0].toolCalls[0].callId, "call-committed");
  assert.equal(messages[0].toolCalls[0].status, "done");
  assert.deepEqual(messages[0].retryStatus, {
    error: "上游请求失败",
    errorCode: null,
    retryAt: 1797147090,
    attemptIndex: 2,
    attemptCount: 2,
  });

  const localTime = new Date(1797147090 * 1000).toLocaleString(undefined, { hour12: false });
  assert.equal(formatChatRetryNotice(messages[0].retryStatus), `预计 ${localTime} 开始第 2/2 次尝试`);
  accumulator.handleEvent({ kind: "model_response_started" });
  assert.equal(formatChatRetryNotice(messages[0].retryStatus), "正在进行第 2/2 次尝试");
  accumulator.handleEvent({ kind: "thinking_delta", content: "第二次尝试开始输出" });
  accumulator.flushNow();
  assert.equal(messages[0].retryStatus, null);
  assert.deepEqual(messages[0].processItems.map((item) => item.type), [
    "content", "tool", "attempt_failure", "thinking",
  ]);
  accumulator.handleEvent({ kind: "retry_reset", error: "再次失败", attempt_index: 3, attempt_count: 3 });
  assert.deepEqual(messages[0].processItems.map((item) => item.type), [
    "content", "tool", "attempt_failure", "attempt_failure",
  ]);
  accumulator.finalizeCancelled();
  assert.equal(messages[0].retryStatus, null);
  assert.equal(messages[0].processItems.filter((item) => item.type === "attempt_failure").length, 2);
});

test("重连恢复时失败记录留在工具轮次之后且不进入正文", () => {
  const failure = message({
    id: "failure", role: "error", content: "ConnectTimeout",
    runAttemptFailure: { event_id: 1, error_message: "ConnectTimeout", attempt_index: 1, attempt_count: 2 },
  });
  const snapshot = prepareConversationStreamResume([
    message({ id: "user", role: "user", content: "测试" }),
    message({ id: "previous", processItems: [{ id: "finished", type: "tool", tool: tool({ status: "done" }) }] }),
    failure,
    message({ id: "next", content: "重试后正文" }),
  ], "fallback");
  assert.deepEqual(snapshot.assistantMessage.processItems.map((item) => item.type), [
    "tool", "notification", "content",
  ]);
  assert.equal(snapshot.assistantMessage.content, "");
  assert.equal(snapshot.assistantMessage.processItems[1].message, failure);
});

test("重试动画的实际渲染顺序是已完成工具、失败记录、重试提示", async () => {
  const { ChatMessageItem } = await vite.ssrLoadModule("/src/features/ai-panel/ui/ChatMessageItem.tsx");
  const { ChatProcessFoldProvider } = await vite.ssrLoadModule("/src/features/ai-panel/model/chatProcessFoldState.tsx");
  const failure = message({
    id: "failed-attempt", role: "error", content: "ConnectTimeout",
    runAttemptFailure: { attempt_index: 1, attempt_count: 2 },
  });
  const html = renderToStaticMarkup(createElement(ChatProcessFoldProvider, { sessionKey: "test-session" }, createElement(ChatMessageItem, {
    foldTurnId: "test-user", foldThinkingOffset: 0,
    autoCollapseAssistantProcess: false, clockTick: 4000, expandedUserMessageIds: new Set(),
    interactions: { localFileActions: {}, projectId: null, resolveLocalFileReference: () => null },
    isLastMessage: true, isSessionStreaming: true, modelSwitchModelId: null,
    message: message({
      status: "running",
      retryStatus: { error: "ConnectTimeout", errorCode: "upstream_connection_error", attemptIndex: 2, attemptCount: 2 },
      processItems: [
        { id: "completed", type: "tool", tool: tool({ status: "done", finishedAt: 3000 }) },
        { id: "failed-attempt", type: "attempt_failure", message: failure },
      ],
    }),
  })));
  const toolPosition = html.indexOf("write_text_file");
  const failurePosition = html.indexOf("ConnectTimeout");
  const retryPosition = html.indexOf("chat-msg__upstream-retry");
  assert.ok(toolPosition >= 0 && failurePosition > toolPosition && retryPosition > failurePosition);
});

test("上游重试和刷新后的最终失败使用同一尝试次数语义", () => {
  assert.equal(
    formatChatRetryNotice({
      error: "上游供应商返回 402：Insufficient Balance",
      errorCode: "upstream_insufficient_balance",
      attemptIndex: 2,
      attemptCount: 2,
    }),
    "等待第 2/2 次尝试",
  );

  const [failureMessage] = mapConversationMessages([], [{
    run_id: "run-retry-failure",
    session_id: "session-retry",
    user_message_id: "user-retry",
    status: "error",
    error_code: "upstream_insufficient_balance",
    error_message: "上游供应商返回 402：Insufficient Balance",
    attempt_count: 2,
    started_at: "2026-08-20T02:27:03Z",
    settled_at: "2026-08-20T02:27:05Z",
  }]);

  assert.equal(failureMessage.role, "error");
  assert.equal(failureMessage.runOutcome.attempt_count, 2);
  assert.equal(
    formatChatRunFailureNotice(failureMessage),
    "请求失败（共尝试 2 次）：上游供应商返回 402：Insufficient Balance",
  );

  const attemptMessages = mapConversationMessages([], [failureMessage.runOutcome], [
    {
      event_id: 11,
      run_id: "run-retry-failure",
      session_id: "session-retry",
      user_message_id: "user-retry",
      error_code: "connection_failed",
      error_message: "第一次连接失败",
      attempt_index: 1,
      attempt_count: 2,
      occurred_at: "2026-08-20T02:27:04Z",
    },
    {
      event_id: 12,
      run_id: "run-retry-failure",
      session_id: "session-retry",
      user_message_id: "user-retry",
      error_code: "upstream_insufficient_balance",
      error_message: "余额不足",
      attempt_index: 2,
      attempt_count: 2,
      occurred_at: "2026-08-20T02:27:05Z",
    },
  ]);
  assert.equal(attemptMessages.length, 2);
  assert.deepEqual(
    attemptMessages.map(formatChatRunFailureNotice),
    [
      "第 1/2 次请求失败：第一次连接失败",
      "第 2/2 次请求失败：余额不足",
    ],
  );
  assert.equal(buildChatDisplayMessages(attemptMessages).length, 2);
  assert.equal(attemptMessages[0].runOutcome, undefined);
  assert.equal(attemptMessages[1].runOutcome.run_id, "run-retry-failure");
});

test("重试期间取消或最终失败都会结束活动重试提示", () => {
  for (const terminal of ["cancelled", "error"]) {
    let messages = [message({
      id: `assistant-retry-${terminal}`,
      role: "assistant",
      status: "running",
    })];
    const accumulator = createChatStreamAccumulator({
      assistantId: messages[0].id,
      isSessionPresented: () => false,
      onUsage: () => undefined,
      sessionId: `session-retry-${terminal}`,
      streamProjectId: "project-retry-terminal",
      streamingEnabled: false,
      updateSessionMessages: (_projectId, _sessionId, updater) => {
        messages = updater(messages);
      },
    });

    accumulator.handleEvent({
      kind: "retry_reset",
      attempt_index: 2,
      attempt_count: 2,
    });
    assert.notEqual(messages[1].retryStatus, null);

    if (terminal === "cancelled") {
      accumulator.finalizeCancelled();
    } else {
      accumulator.handleEvent({ kind: "error", error: "仍然失败" });
    }
    const activeAssistant = messages.find((item) => item.role === "assistant");
    assert.equal(activeAssistant?.retryStatus ?? null, null);
  }
});

test("运行中的已保存工具轮次不会因为普通 done 消息被误判失败", () => {
  const runningTool = tool({ status: "running", finishedAt: null });
  const displayMessages = buildChatDisplayMessages([
    message({
      id: "assistant-tool-round",
      content: "准备调用工具",
      processItems: [
        { id: "content-tool-round", type: "content", content: "准备调用工具" },
        { id: runningTool.id, type: "tool", tool: runningTool },
      ],
      toolCalls: [runningTool],
    }),
    message({
      id: "assistant-next-round",
      content: "继续处理",
    }),
  ], { runtimeStatus: "running" });

  assert.equal(displayMessages.length, 1);
  assert.equal(displayMessages[0].toolCalls[0].status, "running");
});

test("会话已停止时没有结果的工具调用显示为已取消而不是永久调用中", () => {
  const runningTool = tool({ status: "running", finishedAt: null });
  const displayMessages = buildChatDisplayMessages([
    message({
      id: "assistant-cancelled-tool",
      content: "准备调用工具",
      processItems: [
        { id: "content-cancelled-tool", type: "content", content: "准备调用工具" },
        { id: runningTool.id, type: "tool", tool: runningTool },
      ],
      toolCalls: [runningTool],
    }),
  ], { runtimeStatus: "idle" });

  assert.equal(displayMessages[0].toolCalls[0].status, "cancelled");
  assert.equal(
    displayMessages[0].processItems.find((item) => item.type === "tool").tool.status,
    "cancelled",
  );
});

test("空正文的取消终态会合并同一回合的工具过程并保留用量", () => {
  const runningTool = tool({ status: "running", finishedAt: null });
  const usage = {
    prompt_tokens: 120,
    completion_tokens: 8,
    total_tokens: 128,
  };
  const displayMessages = buildChatDisplayMessages([
    message({
      id: "assistant-tool-round",
      content: "",
      processItems: [
        {
          id: "thinking-tool-round",
          type: "thinking",
          content: "准备执行工具。",
          status: "done",
          startedAt: 1000,
          finishedAt: 1500,
        },
        { id: runningTool.id, type: "tool", tool: runningTool },
      ],
      toolCalls: [runningTool],
    }),
    message({
      id: "assistant-cancelled-terminal",
      content: "",
      status: "cancelled",
      usage,
      createdAt: 3000,
      updatedAt: 3000,
    }),
  ], { runtimeStatus: "idle" });

  assert.equal(displayMessages.length, 1);
  assert.equal(displayMessages[0].id, "assistant-cancelled-terminal");
  assert.equal(displayMessages[0].status, "cancelled");
  assert.deepEqual(displayMessages[0].usage, usage);
  assert.equal(displayMessages[0].toolCalls[0].status, "cancelled");
  assert.equal(
    displayMessages[0].processItems.find((item) => item.type === "tool").tool.status,
    "cancelled",
  );
});

test("同一用户回合的多次模型调用显示累计用量且保留最后上下文长度", () => {
  const displayMessages = buildChatDisplayMessages([
    message({ id: "user-usage-turn", role: "user", content: "读取文件后回答" }),
    message({
      id: "assistant-usage-tool-round",
      content: "先读取文件。",
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_cache_hit_tokens: 80,
        prompt_cache_miss_tokens: 20,
        reasoning_tokens: 5,
      },
      contextTokens: 100,
    }),
    message({
      id: "assistant-usage-final-round",
      content: "这是最终答案。",
      usage: {
        prompt_tokens: 200,
        completion_tokens: 30,
        total_tokens: 230,
        prompt_cache_hit_tokens: 150,
        prompt_cache_miss_tokens: 50,
        reasoning_tokens: 10,
      },
      contextTokens: 200,
    }),
  ], { runtimeStatus: "idle" });

  assert.equal(displayMessages.length, 2);
  assert.equal(displayMessages[1].id, "assistant-usage-final-round");
  assert.deepEqual(displayMessages[1].usage, {
    prompt_tokens: 300,
    completion_tokens: 50,
    total_tokens: 350,
    prompt_cache_hit_tokens: 230,
    prompt_cache_miss_tokens: 70,
    reasoning_tokens: 15,
  });
  assert.equal(displayMessages[1].contextTokens, 200);
});

test("下一条用户消息已开始时会合并前一轮没有独立取消终态的工具过程", () => {
  const firstTool = tool({
    id: "tool-first-closed-turn",
    callId: "call-first-closed-turn",
    name: "wait",
    status: "done",
    finishedAt: 2000,
  });
  const secondTool = tool({
    id: "tool-second-closed-turn",
    callId: "call-second-closed-turn",
    name: "list_sessions",
    status: "done",
    finishedAt: 3000,
  });
  const displayMessages = buildChatDisplayMessages([
    message({ id: "user-closed-turn", role: "user", content: "并发处理" }),
    message({
      id: "assistant-first-closed-turn",
      content: "开始并发处理。",
      processItems: [
        {
          id: "thinking-first-closed-turn",
          type: "thinking",
          content: "准备并发任务。",
          status: "done",
          startedAt: 1000,
          finishedAt: 1500,
        },
        { id: firstTool.id, type: "tool", tool: firstTool },
      ],
      toolCalls: [firstTool],
    }),
    message({
      id: "assistant-second-closed-turn",
      content: "",
      processItems: [{ id: secondTool.id, type: "tool", tool: secondTool }],
      toolCalls: [secondTool],
    }),
    message({
      id: "assistant-empty-closed-turn",
      content: "",
      processItems: [],
      toolCalls: [],
    }),
    message({ id: "user-next-turn", role: "user", content: "检查已有状态" }),
  ], { runtimeStatus: "running" });

  assert.equal(displayMessages.length, 3);
  assert.deepEqual(
    displayMessages.map((item) => item.id),
    ["user-closed-turn", "assistant-empty-closed-turn", "user-next-turn"],
  );
  assert.deepEqual(
    displayMessages[1].toolCalls.map((item) => item.id),
    [firstTool.id, secondTool.id],
  );
});

test("流式错误会移除未提交的工具过程并显示本次失败", () => {
  let messages = [message({
    id: "assistant-error-tool",
    status: "running",
  })];
  const accumulator = createChatStreamAccumulator({
    assistantId: "assistant-error-tool",
    isSessionPresented: () => false,
    onUsage: () => undefined,
    sessionId: "session-error",
    streamProjectId: "project-error",
    streamingEnabled: true,
    updateSessionMessages: (_projectId, _sessionId, updater) => {
      messages = updater(messages);
    },
  });

  accumulator.handleEvent({
    kind: "tool_call",
    tool_call: {
      call_id: "call-error",
      name: "write_text_file",
      arguments: "{}",
    },
  });
  accumulator.handleEvent({ kind: "error", error: "工具执行中断" });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "error");
  assert.equal(messages[0].content, "工具执行中断");
  assert.equal(messages[0].runAttemptFailure.attempt_index, 1);
});

test("主动暂停会结束思考和工具计时并保留已取得的统计", () => {
  let messages = [message({
    id: "assistant-cancelled",
    status: "running",
    isThinkingExpanded: true,
    thinkingStartedAt: 1000,
  })];
  const accumulator = createChatStreamAccumulator({
    assistantId: "assistant-cancelled",
    isSessionPresented: () => false,
    onUsage: () => undefined,
    sessionId: "session-cancelled",
    streamProjectId: "project-cancelled",
    streamingEnabled: false,
    updateSessionMessages: (_projectId, _sessionId, updater) => {
      messages = updater(messages);
    },
  });

  accumulator.handleEvent({ kind: "thinking_delta", content: "正在分析" });
  accumulator.handleEvent({
    kind: "tool_call",
    tool_call: {
      call_id: "call-cancelled",
      name: "read_file",
      arguments: "{}",
    },
  });
  accumulator.handleEvent({
    kind: "usage",
    usage: {
      prompt_tokens: 120,
      completion_tokens: 8,
      total_tokens: 128,
    },
  });
  accumulator.finalizeCancelled();

  assert.equal(messages[0].status, "cancelled");
  assert.equal(messages[0].isThinkingExpanded, false);
  assert.notEqual(messages[0].thinkingFinishedAt, null);
  assert.equal(messages[0].processItems[0].status, "done");
  assert.equal(messages[0].toolCalls[0].status, "cancelled");
  assert.notEqual(messages[0].toolCalls[0].finishedAt, null);
  assert.equal(messages[0].usage.total_tokens, 128);
});

test("流事件序号按项目和会话隔离并忽略同一会话的重复事件", async () => {
  const state = {
    claimed: { current: new Set() },
    processed: { current: new Map() },
    queues: { current: new Map() },
  };
  const processed = [];
  const apply = (sessionKey, sequence) => processSequencedChatStreamEvent(
    sessionKey,
    { kind: "delta", content: sessionKey, run_sequence: sequence },
    state,
    () => processed.push(`${sessionKey}:${sequence}`),
  );

  await apply("project-a:session-1", 1);
  await apply("project-a:session-1", 1);
  await apply("project-a:session-2", 1);
  await apply("project-b:session-1", 1);

  assert.deepEqual(processed, [
    "project-a:session-1:1",
    "project-a:session-2:1",
    "project-b:session-1:1",
  ]);
});

test("会话列表刷新保护同项目所有流式会话且不串到其它项目", () => {
  const responseStates = {
    "session-a": sessionState("idle"),
    "session-b": sessionState("running"),
  };
  const previousStates = {
    "session-a": sessionState("running"),
    "session-b": sessionState("idle"),
  };

  const merged = mergeStreamingRuntimeStatuses(
    "project-a",
    responseStates,
    previousStates,
    new Set([
      "project-a:session-a",
      "project-b:session-b",
    ]),
  );

  assert.equal(merged["session-a"].runtime_status, "running");
  assert.equal(merged["session-b"].runtime_status, "running");
});

function message(overrides) {
  return {
    id: "message",
    role: "assistant",
    content: "",
    thinkingContent: "",
    status: "done",
    usage: null,
    isThinkingExpanded: false,
    thinkingStartedAt: null,
    thinkingFinishedAt: null,
    processItems: [],
    toolCalls: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function tool(overrides) {
  return {
    id: "tool-call-1",
    callId: "call-1",
    name: "write_text_file",
    arguments: JSON.stringify({ path: "chapter.md" }),
    result: "",
    error: "",
    ok: null,
    status: "running",
    startedAt: 2000,
    finishedAt: null,
    ...overrides,
  };
}

function sessionState(runtimeStatus) {
  return {
    runtime_status: runtimeStatus,
    draft: "",
    references: [],
    updated_at: "2026-07-10T00:00:00Z",
  };
}


test("分页从长工具回合中间开始时仍恢复已保存过程，不产生重复回复", () => {
  const assistant = message({ id: "partial-assistant", role: "assistant", content: "已处理到这里。",
    processItems: [{ id: "partial-content", type: "content", content: "已处理到这里。" }] });
  for (const prepare of [prepareConversationStreamResume, prepareConversationStreamFullReplay]) {
    const snapshot = prepare([assistant], "fallback", 5000);
    assert.equal(snapshot.messages.length, 1);
    assert.equal(snapshot.assistantMessage.id, "partial-assistant");
    assert.ok(snapshot.assistantMessage.processItems.some((item) => item.type === "content" && item.content === "已处理到这里。"));
    assert.equal(snapshot.assistantMessage.status, "running");
  }
});
