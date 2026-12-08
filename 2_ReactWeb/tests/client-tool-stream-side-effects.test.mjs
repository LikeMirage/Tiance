import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  appType: "custom",
  logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true },
});
const { processChatStreamEventSideEffects } = await vite.ssrLoadModule(
  "/src/features/conversation-runtime/model/chatStreamEventSideEffects.ts",
);

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith("/claim")) {
    return new Response(JSON.stringify({
      acquired: true,
      claim_id: `claim-${url}`,
      lease_duration_seconds: 30,
      resumed: false,
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.endsWith("/result")) {
    return new Response(JSON.stringify({ accepted: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  throw new Error(`Unexpected request: ${url}`);
};

after(async () => {
  globalThis.fetch = originalFetch;
  await vite.close();
});

test("多个客户端工具请求不会互相阻塞事件流", async () => {
  let executeCount = 0;
  let releaseExecution;
  const blocked = new Promise((resolve) => {
    releaseExecution = resolve;
  });
  const executor = async () => {
    executeCount += 1;
    await blocked;
    return { ok: true };
  };

  await processChatStreamEventSideEffects(clientToolEvent("request-1"), executor);
  await processChatStreamEventSideEffects(clientToolEvent("request-2"), executor);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(executeCount, 2);
  releaseExecution();
  await new Promise((resolve) => setImmediate(resolve));
});

test("TianceWeb 展示工具请求时不领取桌面会话工具", async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  let claims = 0;
  try {
    globalThis.window = { location: { hostname: "w-" + "a".repeat(32) + ".tiance.app" } };
    globalThis.fetch = (...args) => { claims++; return previousFetch(...args); };
    const event = clientToolEvent("phone-observer");
    Object.assign(event.client_tool_request, {
      project_id: "project", session_id: "parent",
      client_capability: { name: "conversation.interaction", min_version: 1 },
    });
    await processChatStreamEventSideEffects(event, async () => ({ ok: true }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(claims, 0);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
});

function clientToolEvent(requestId) {
  return {
    kind: "client_tool_request",
    client_tool_request: {
      request_id: requestId,
      call_id: `call-${requestId}`,
      name: "generic_client_tool",
      arguments: "{}",
      timeout_seconds: 60,
    },
  };
}
