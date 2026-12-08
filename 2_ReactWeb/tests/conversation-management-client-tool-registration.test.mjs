import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  clientToolRequest,
  conversationBranchNode,
  conversationMessage,
  conversationHistoryLocator,
  conversationSession,
  installClientToolTestGlobals,
  installFetchRouter,
  messagePage,
  sessionListResponse,
  usageSummary,
} from "./helpers/conversationClientToolRegistrationFixtures.mjs";

const vite = await createServer({
  appType: "custom",
  logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true },
});
const {
  createConversationManagementClientToolRegistration,
} = await vite.ssrLoadModule(
  "/src/features/client-tools/model/conversationManagementClientTool.ts",
);
let restoreGlobals;

before(() => {
  restoreGlobals = installClientToolTestGlobals();
});

after(async () => {
  restoreGlobals();
  await vite.close();
});

test("会话列表默认只返回调用会话的上下级关系和实时摘要", async () => {
  installFetchRouter(({ method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations/summaries")) {
      const response = sessionListResponse();
      response.items[0].title = "实时标题";
      return response;
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const result = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: { action: "list_sessions" },
  }));

  assert.equal(result.ok, true, result.error);
  assert.equal(result.content.active_session_id, "session-a");
  assert.equal(result.content.caller_session_id, "caller-session");
  assert.equal(result.content.scope, "related");
  assert.equal(result.content.relation_depth, null);
  assert.equal(result.content.count, 1);
  assert.deepEqual(result.content.sessions[0], {
    session_id: "session-a",
    title: "实时标题",
    runtime_status: "idle",
    parent_session_id: null, group: "root", depth: 0, display_number: 1,
    relation_kind: "root", function_type: null, created_by: "user", child_count: 1,
  });
});

test("会话列表可显式查看项目全部会话", async () => {
  installFetchRouter(({ method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations/summaries")) {
      return sessionListResponse();
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const result = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    sessionId: null,
    arguments: { action: "list_sessions", scope: "all" },
  }));

  assert.equal(result.ok, true, result.error);
  assert.equal(result.content.caller_session_id, null);
  assert.equal(result.content.scope, "all");
  assert.equal(result.content.count, 2);
  assert.deepEqual(
    result.content.sessions.map((session) => session.session_id),
    ["session-a", "caller-session"],
  );
});

test("会话列表关系深度分别限制父级链和自己的下级树", async () => {
  installFetchRouter(({ method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations/summaries")) {
      return relatedSessionTreeResponse();
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const directResult = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: {
      action: "list_sessions",
      relation_depth: 1,
    },
  }));
  const unlimitedResult = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: { action: "list_sessions" },
  }));

  assert.equal(directResult.ok, true, directResult.error);
  assert.deepEqual(
    directResult.content.sessions.map((session) => session.session_id),
    ["session-a", "child-session"],
  );
  assert.equal(directResult.content.relation_depth, 1);

  assert.equal(unlimitedResult.ok, true, unlimitedResult.error);
  assert.deepEqual(
    unlimitedResult.content.sessions.map((session) => session.session_id),
    ["grandparent-session", "session-a", "child-session", "grandchild-session"],
  );
});

test("会话属性返回详细配置和关系来源", async () => {
  installFetchRouter(({ method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations")) {
      const response = sessionListResponse();
      response.items[0].title = "实时父会话";
      return response;
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const result = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: {
      action: "get_session_info",
      session_id: "caller-session",
    },
  }));

  assert.equal(result.ok, true, result.error);
  assert.equal(result.content.session.session_id, "caller-session");
  assert.equal(result.content.relationship.relation_kind, "child");
  assert.equal(result.content.relationship.created_by, "ai");
  assert.deepEqual(result.content.relationship.parent_session, {
    session_id: "session-a",
    title: "实时父会话",
  });
});

test("会话管理 registration 返回真实状态、消息与保底路径", async () => {
  installFetchRouter(({ method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations")) {
      return sessionListResponse();
    }
    if (method === "GET" && url.pathname.endsWith("/messages")) {
      assert.ok(Number(url.searchParams.get("limit")) > 0);
      return messagePage([
        conversationMessage("user-1", "user", "问题"),
        conversationMessage("assistant-1", "assistant", "回答"),
      ]);
    }
    if (method === "GET" && url.pathname.endsWith("/usage-summary")) {
      return usageSummary();
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const result = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: {
      action: "get_session",
      session_id: "session-a",
      message_depth: 1,
      message_format: "content_only",
    },
  }));

  assert.equal(result.ok, true, result.error);
  assert.equal(result.content.session_id, "session-a");
  assert.equal(result.content.title, "测试会话");
  assert.equal(Object.hasOwn(result.content, "session"), false);
  assert.equal(result.content.runtime_status, "idle");
  assert.equal(result.content.message_depth, 1);
  assert.equal(result.content.message_format, "content_only");
  assert.deepEqual(result.content.history_locator, conversationHistoryLocator("session-a"));
  assert.deepEqual(result.content.messages, [{
    user: { message_id: "user-1", role: "user", content: "问题" },
    reply: { message_id: "assistant-1", role: "assistant", content: "回答" },
  }]);
  assert.equal(result.content.usage.total_tokens, 18);
});

test("创建子会话只提交显式覆盖项并由后端继承父配置", async () => {
  let createBody = null;
  installFetchRouter(async ({ init, method, url }) => {
    if (url.pathname.endsWith("/conversations") && method === "GET") {
      return sessionListResponse();
    }
    if (url.pathname.endsWith("/conversations") && method === "POST") {
      createBody = JSON.parse(String(init.body));
      return conversationSession({
        session_id: "session-child",
        sequence_number: 2,
        title: createBody.title,
      });
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const result = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    sessionId: "session-a",
    arguments: {
      action: "create_session", folder_name: "工作组",
      configuration: { title: "子会话" },
    },
  }));

  assert.equal(result.ok, true);
  assert.equal(createBody.activate, false);
  assert.equal(createBody.created_by, "ai");
  assert.equal(createBody.parent_session_id, "session-a");
  assert.equal(createBody.folder_name, "工作组");
  assert.equal(createBody.title, "子会话");
  assert.equal(Object.hasOwn(createBody, "provider_id"), false);
  assert.equal(Object.hasOwn(createBody, "model_id"), false);
  assert.equal(Object.hasOwn(createBody, "reasoning_mode"), false);
  assert.equal(Object.hasOwn(createBody, "settings"), false);
  assert.equal(result.content.session.session_id, "session-child");
  assert.deepEqual(result.content.history_locator, conversationHistoryLocator("session-child"));
});

test("目标会话操作失败时仍保留会话身份与消息路径", async () => {
  installFetchRouter(({ method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations")) {
      return sessionListResponse();
    }
    if (method === "PATCH" && url.pathname.endsWith("/conversations/session-a")) {
      return Response.json(
        { error: { code: "write_failed", message: "会话配置写入失败。" } },
        { status: 500 },
      );
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const registration = createManagementRegistration();

  const result = await registration.execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: {
      action: "configure_session",
      session_id: "session-a",
      configuration: { title: "新标题" },
    },
  }));

  assert.equal(result.ok, false);
  assert.equal(result.content.project_id, "project-a");
  assert.equal(result.content.session_id, "session-a");
  assert.deepEqual(result.content.history_locator, conversationHistoryLocator("session-a"));
  assert.match(result.error, /配置写入失败/);
});

test("配置会话可关闭自动命名，显式 false 经请求和配置回读保持不变", async () => {
  let savedSettings;
  installFetchRouter(({ init, method, url }) => {
    if (method === "GET" && url.pathname.endsWith("/conversations")) {
      return sessionListResponse();
    }
    if (method === "PATCH" && url.pathname.endsWith("/conversations/session-a")) {
      savedSettings = JSON.parse(String(init.body)).settings;
      const session = conversationSession();
      return { ...session, settings: { ...session.settings, ...savedSettings } };
    }
    throw new Error(`未处理的测试请求：${method} ${url}`);
  });
  const result = await createManagementRegistration().execute(clientToolRequest({
    name: "manage_ai_conversations",
    arguments: {
      action: "configure_session",
      session_id: "session-a",
      configuration: { settings: { automatic_naming_enabled: false } },
    },
  }));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(savedSettings, { automatic_naming_enabled: false });
  assert.equal(result.content.session.configuration.settings.automatic_naming_enabled, false);
});

test("创建和复刻必须声明分组，删除必须确认，参数错误时不会发请求", async () => {
  let requests = 0;
  installFetchRouter(() => { requests++; throw new Error("意外请求"); });
  const tool = createManagementRegistration();
  for (const [args, expected] of [
    [{ action: "create_session" }, /folder_name/],
    [{ action: "clone_session", folder_name: " " }, /folder_name/],
    [{ action: "move_sessions", folder_id: "f", session_id: "s", session_ids: ["s"] }, /只能选一个/],
    [{ action: "delete_folder", folder_id: "f" }, /confirm=true/],
    [{ action: "delete_folder", folder_id: "f", confirm: true }, /confirmed_session_ids/],
  ]) {
    const result = await tool.execute(clientToolRequest({ name: "manage_ai_conversations", arguments: args }));
    assert.equal(result.ok, false);
    assert.match(result.error, expected);
  }
  const canceled = await tool.execute(clientToolRequest({ name: "manage_ai_conversations",
    arguments: { action: "delete_folder", folder_id: "f", confirmed_session_ids: [], confirm: true },
  }), { signal: AbortSignal.abort() });
  assert.equal(canceled.ok, false);
  assert.equal(requests, 0);
});

test("分组管理通过所属会话操作，删除回传完整预览并保护调用者", async () => {
  const tool = createManagementRegistration();
  const folder = { folder_id: "f", name: "审阅" };
  const requests = [];
  installFetchRouter(({ method, url, init }) => {
    const body = init.body ? JSON.parse(init.body) : null;
    const path = url.pathname.split("/conversations/")[1];
    requests.push([method, path, body]);
    if (path.endsWith("/move")) return { moved_session_ids: body.session_ids };
    if (path.endsWith("/deletion-preview")) return { session_ids: ["s", "child"] };
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "GET") return { folders: [{ ...folder, child_count: 0 }] };
    return { ...folder, name: body.name };
  });
  async function act(action, fields = {}) {
    const result = await tool.execute(clientToolRequest({ name: "manage_ai_conversations", arguments: { action, ...fields } }));
    assert.equal(result.ok, true, result.error);
    return result.content;
  }
  assert.equal((await act("list_folders")).folders[0].child_count, 0);
  assert.equal((await act("create_folder", { folder_name: "审阅" })).folder_id, "f");
  const target = { owner_session_id: "owner", folder_id: "f" };
  assert.deepEqual((await act("move_sessions", { ...target, session_ids: ["s", "other", "s"] })).moved_session_ids, ["s", "other"]);
  assert.equal((await act("move_sessions", { ...target, session_id: "s" })).count, 1);
  assert.equal((await act("rename_folder", { ...target, folder_name: "终稿" })).folder_name, "终稿");
  const preview = await act("preview_delete_folder", target);
  assert.equal((await act("delete_folder", { ...target, confirmed_session_ids: preview.session_ids, confirm: true })).count, 2);
  assert.deepEqual(requests, [
    ["GET", "caller-session/child-folders", null],
    ["POST", "caller-session/child-folders", { name: "审阅" }],
    ["POST", "owner/child-folders/f/move", { session_ids: ["s", "other"] }],
    ["POST", "owner/child-folders/f/move", { session_ids: ["s"] }],
    ["PATCH", "owner/child-folders/f", { name: "终稿" }],
    ["GET", "owner/child-folders/f/deletion-preview", null],
    ["DELETE", "owner/child-folders/f", { session_ids: ["s", "child"], protected_session_id: "caller-session" }],
  ]);
});

test("批量创建只提交一次，保留顺序与同名标题的各自 ID；按组查询复用直属成员状态", async () => {
  const tool = createManagementRegistration();
  const calls = [];
  async function act(args) {
    return tool.execute(clientToolRequest({ name: "manage_ai_conversations", arguments: args }));
  }
  const identities = [{ title: "译稿", session_id: "one" }, { title: "译稿", session_id: "two" }];
  installFetchRouter(({ method, init, url }) => {
    calls.push([method, url.pathname, url.search, init.body && JSON.parse(init.body)]);
    if (url.pathname.endsWith("/child-sessions") && method === "POST") return { sessions: identities };
    if (url.pathname.endsWith("/child-sessions")) return { folder_id: "f", folder_name: "甲 & 乙", sessions: [
      { ...identities[0], runtime_status: "idle", last_reply_completed_at: null },
      { ...identities[1], runtime_status: "running", started_at: "2026-01-01T00:00:00Z", elapsed_seconds: 80 },
    ] };
    throw new Error("意外请求");
  });
  const bad = await act({ action: "create_sessions", folder_name: "甲", titles: ["一", "  "] });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 0);
  const created = await act({ action: "create_sessions", folder_name: "甲 & 乙", titles: ["译稿","译稿"] });
  assert.equal(created.ok, true, created.error);
  assert.deepEqual(created.content.sessions, identities);
  assert.deepEqual(calls[0], ["POST","/api/projects/project-a/conversations/caller-session/child-sessions","",
    { folder_name: "甲 & 乙", titles: ["译稿","译稿"], configuration: {} }]);
  const queried = await act({ action: "list_sessions", folder_name: "甲 & 乙", owner_session_id: "parent", runtime_status: "running" });
  assert.equal(queried.ok, true, queried.error);
  assert.equal(queried.content.count, 1);
  assert.equal(queried.content.sessions[0].elapsed_seconds, 80);
  assert.equal(new URLSearchParams(calls[1][2]).get("folder_name"), "甲 & 乙");
  assert.ok(calls[1][1].endsWith("/parent/child-sessions"));
  const ambiguous = await act({ action: "list_sessions", folder_name: "x", folder_id: "id" });
  assert.equal(ambiguous.ok, false);
  assert.equal(calls.length, 2);
});

function createManagementRegistration(overrides = {}) {
  return createConversationManagementClientToolRegistration({
    showSession: async () => undefined,
    ...overrides,
  });
}

function relatedSessionTreeResponse() {
  const response = sessionListResponse();
  response.items = [
    conversationSession({
      session_id: "grandparent-session",
      sequence_number: 1,
      title: "上两级会话",
    }),
    conversationSession({
      session_id: "session-a",
      sequence_number: 2,
      title: "直接父会话",
    }),
    conversationSession({
      session_id: "sibling-session",
      sequence_number: 3,
      title: "同级会话",
    }),
    conversationSession({
      session_id: "caller-session",
      sequence_number: 4,
      title: "调用会话",
    }),
    conversationSession({
      session_id: "child-session",
      sequence_number: 5,
      title: "直接子会话",
    }),
    conversationSession({
      session_id: "grandchild-session",
      sequence_number: 6,
      title: "下两级会话",
    }),
    conversationSession({
      session_id: "unrelated-session",
      sequence_number: 7,
      title: "无关会话",
    }),
  ];
  response.count = response.items.length;
  response.branch_nodes = [
    conversationBranchNode({
      branch_id: "branch-grandparent",
      tree_id: "tree-related",
      session_id: "grandparent-session",
    }),
    conversationBranchNode({
      branch_id: "branch-a",
      tree_id: "tree-related",
      session_id: "session-a",
      parent_branch_id: "branch-grandparent",
      parent_session_id: "grandparent-session",
      relation_kind: "child",
    }),
    conversationBranchNode({
      branch_id: "branch-sibling",
      tree_id: "tree-related",
      session_id: "sibling-session",
      parent_branch_id: "branch-a",
      parent_session_id: "session-a",
      relation_kind: "child",
    }),
    conversationBranchNode({
      branch_id: "branch-caller",
      tree_id: "tree-related",
      session_id: "caller-session",
      parent_branch_id: "branch-a",
      parent_session_id: "session-a",
      relation_kind: "child",
    }),
    conversationBranchNode({
      branch_id: "branch-child",
      tree_id: "tree-related",
      session_id: "child-session",
      parent_branch_id: "branch-caller",
      parent_session_id: "caller-session",
      relation_kind: "fork",
    }),
    conversationBranchNode({
      branch_id: "branch-grandchild",
      tree_id: "tree-related",
      session_id: "grandchild-session",
      parent_branch_id: "branch-child",
      parent_session_id: "child-session",
      relation_kind: "child",
    }),
    conversationBranchNode({
      branch_id: "branch-unrelated",
      tree_id: "tree-unrelated",
      session_id: "unrelated-session",
    }),
  ];
  return response;
}
