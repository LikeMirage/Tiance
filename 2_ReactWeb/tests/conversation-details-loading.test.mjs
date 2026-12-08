import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as React from "react";
import { act, create } from "react-test-renderer";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval };
let requests = [], saves = [], lists = [], renderer, value, props;
let serverChangeListener;
const draftSaves = [];
const draftObservers = new Map();
const mocks = {
  react: React,
  "../../../services/workspace/sharedWorkspaceSelection": { shareWorkspaceSelection() {} },
  "../../../services/project/sharedConversationDraft": {
    observeConversationDraft(pid, sid, initial, listener) {
      draftObservers.set(pid + sid, listener);
      listener(initial);
      return () => draftObservers.delete(pid + sid);
    },
    editConversationDraft(pid, sid, base, next) {
      draftSaves.push({ pid, sid, base, next });
      draftObservers.get(pid + sid)?.(next);
      return next;
    },
  },
  "./chatPanelRequestErrors": { isNotFoundRequestError: () => false },
  "../../../entities/llm-chat/model/projectConversationEvents": { dispatchProjectConversationUpdated() {},
    listenProjectConversationUpdated(listener) { serverChangeListener = listener; return () => { serverChangeListener = null; }; } },
  "../../../services/project/saveProjectConversationState": {
    async saveProjectConversationState(pid, input) { saves.push({ pid, input }); },
  },
  "../../../services/project/getProjectConversationDetail": {
    getProjectConversationDetail(pid, sid, signal) {
      return new Promise((resolve, reject) => {
        requests.push({ pid, sid, signal, resolve, reject });
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    },
  },
  "../../../services/project/getProjectConversationSummaries": {
    loadSelectedConversationList(pid, selectedId, states, _signal, usePrefetch) {
      return new Promise((resolve, reject) => lists.push({ pid, selectedId, states, usePrefetch, resolve, reject }));
    },
  },
};
const modules = new Map();
function load(filename) {
  if (modules.has(filename)) return modules.get(filename);
  const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInThisContext(`(function(require,module,exports){${source}\n})`, { filename })(
    (name) => {
      if (name in mocks) return mocks[name];
      assert.ok(name.startsWith("."), name);
      return load(path.resolve(path.dirname(filename), `${name}.ts`));
    }, module, module.exports);
  modules.set(filename, module.exports);
  return module.exports;
}
const { useConversationSessions } = load(fileURLToPath(new URL(
  "../src/features/ai-panel/model/useConversationSessions.ts", import.meta.url,
)));
const session = (id, full = true) => ({ session_id: id, title: id, updated_at: "now",
  ...(full ? { settings: { system_prompt: `prompt-${id}` } } : {}) });
const state = (draft) => ({ draft, runtime_status: "idle", updated_at: "now", references: [] });
function response(id = "a") { return { project_id: "p", revision: 1, active_session_id: id,
  items: [session("a", id === "a"), session("b", id === "b"), session("c", id === "c")],
  session_states: { a: state(id === "a" ? "draft-a" : ""), b: state(id === "b" ? "draft-b" : ""), c: state("") },
  branch_nodes: [], message_variants: [] }; }
function detail(id) { return { project_id: "p", revision: 2, session: session(id), state: state(`draft-${id}`) }; }
const { useChatExternalSessionSelection } = load(fileURLToPath(new URL(
  "../src/features/ai-panel/model/useChatExternalSessionSelection.ts", import.meta.url,
)));
function Harness(options) {
  value = useConversationSessions(options);
  useChatExternalSessionSelection({
    ...options,
    sessions: value.sessions,
    activeSessionId: value.activeSessionId,
    activateSession: value.activateSession,
    handledRequestIdRef: React.useRef(null),
    reloadSessions: value.reloadSessionsForSelection,
  });
  return null;
}
async function setup(preferredSessionId = null, loaded = response()) {
  requests = []; saves = []; lists = [];
  props = { projectId: "p", preferredSessionId, activeProjectIdRef: { current: null }, activeSessionIdRef: { current: null },
    abortProjectStreams() {}, showChatView() {} };
  await act(async () => { renderer = create(React.createElement(Harness, props)); });
  await act(async () => { lists[0]?.resolve(loaded); });
}
afterEach(async () => { if (renderer) await act(async () => renderer.unmount()); renderer = null; });

test('录音引用回到原会话且保留两端的草稿和已有引用', async () => {
  await setup();
  const file = { projectId: 'p', path: '.Tiance/conversation_references/files/录音.webm', name: '录音.webm', kind: 'file' };
  const existing = { type: 'file', reference: { id: 'existing', filePath: '保留.md' } };
  await act(async () => value.saveSessionState('p', 'a', { references: [existing] }));
  await act(async () => { void value.activateSession('b'); });
  await act(async () => { requests.at(-1).resolve(detail('b')); });
  await act(async () => value.editDraft('正在输入 b'));
  await act(async () => { void value.activateSession('a'); });
  await act(async () => value.appendSessionFileReference('a', file));
  assert.equal(value.draft, '正在输入 b');
  assert.equal(value.sessionStates.a.draft, 'draft-a');
  assert.deepEqual(value.sessionStates.b.references, []);
  await act(async () => { requests.at(-1).resolve(detail('a')); });
  assert.equal(value.draft, 'draft-a');
  assert.deepEqual(value.sessionStates.a.references.map(item => item.reference.filePath), ['保留.md', file.path]);
  assert.equal(value.sessionStates.a.references[1].reference.source, 'project_file');
});

test("手机新会话通知刷新列表，保留桌面会话和未发送草稿，不回写手机选择", async () => {
  await setup();
  await act(async () => value.editDraft("desktop typing"));
  const saveCount = saves.length;
  await act(async () => serverChangeListener({ source: "server", kind: "structure", projectId: "p" }));
  const refreshed = response("b");
  refreshed.items.push(session("phone-new", false));
  await act(async () => lists.at(-1).resolve(refreshed));
  assert.equal(value.activeSessionId, "a");
  assert.equal(value.draft, "desktop typing");
  assert.ok(value.sessions.some(s => s.session_id === "phone-new"));
  assert.equal(saves.length, saveCount);
  const count = lists.length;
  await act(async () => {
    serverChangeListener({ source: "server", kind: "structure", projectId: "other" });
    serverChangeListener({ kind: "structure", projectId: "p" });
  });
  assert.equal(lists.length, count, "other projects and local events must not cause a reload loop");
});

test("stale remembered session resolves against the actual list without losing the selected draft", async () => {
  await setup("removed-session");
  assert.equal(value.activeSessionId, "a");
  assert.equal(value.draft, "draft-a");
  assert.equal(requests.some(request => request.sid === "removed-session"), false);
});

test("selection hydrates settings and draft before switching; summaries never overwrite an unloaded draft", async () => {
  await setup();
  await act(async () => { void value.activateSession("b"); });
  assert.equal(value.activeSessionId, "a");
  assert.equal(value.draft, "draft-a");
  assert.equal(saves.some(({ input }) => input.session_drafts?.b === ""), false);
  await act(async () => { requests[0].resolve(detail("b")); });
  assert.equal(value.activeSessionId, "b");
  assert.equal(value.draft, "draft-b");
  assert.equal(value.sessions.find((item) => item.session_id === "b").settings.system_prompt, "prompt-b");
});

test("rapid selection cancels older detail and keeps the latest selected draft", async () => {
  await setup();
  await act(async () => { void value.activateSession("b"); });
  await act(async () => { void value.activateSession("c"); });
  assert.equal(requests[0].signal.aborted, true);
  await act(async () => { requests[1].resolve(detail("c")); requests[0].resolve(detail("b")); });
  assert.equal(value.activeSessionId, "c");
  assert.equal(value.draft, "draft-c");
});

test("a pending list refresh cannot replace newly selected details with a summary", async () => {
  await setup();
  await act(async () => { void value.reloadSessions("p"); void value.activateSession("b"); });
  await act(async () => { requests[0].resolve(detail("b")); });
  await act(async () => { lists[1].resolve(response("a")); });
  assert.equal(value.activeSessionId, "b");
  assert.equal(value.draft, "draft-b");
  assert.equal(lists[2].selectedId, "b");
  await act(async () => { lists[2].resolve(response("b")); });
  assert.equal(value.sessions.find((item) => item.session_id === "b").settings.system_prompt, "prompt-b");
});

test("failure leaves previous session intact and never writes an empty draft for the target", async () => {
  await setup();
  await act(async () => { void value.activateSession("b"); });
  await act(async () => { requests[0].reject(new Error("offline")); });
  assert.equal(value.activeSessionId, "a");
  assert.equal(value.sessionLoadError, "offline");
  assert.equal(saves.some(({ input }) => Object.hasOwn(input.session_drafts ?? {}, "b")), false);
  assert.equal(saves.some(({ input }) => input.active_session_id === "b"), false);
});

test("ordinary project entry restores its own active conversation without a global session hint", async () => {
  await setup(null, response("b"));
  assert.equal(lists[0].selectedId, null);
  assert.equal(value.activeSessionId, "b");
  assert.equal(value.draft, "draft-b");
  assert.equal(saves.some(({ input }) => input.active_session_id), false);
});

test("explicit overview target selected during initial loading is persisted in that project", async () => {
  await setup("b", response("b"));
  assert.equal(lists[0].selectedId, "b");
  assert.equal(value.activeSessionId, "b");
  assert.ok(saves.some(({ pid, input }) => pid === "p" && input.active_session_id === "b"));
  await act(async () => renderer.unmount());
  renderer = null;
  await setup(null, response("b"));
  assert.equal(value.activeSessionId, "b");
  assert.equal(value.draft, "draft-b");
});

test("navigation joins a pending list read; only a server change triggers a trailing refresh", async () => {
  await setup();
  const select = () => value.reloadSessionsForSelection("p", "b");
  const first = select();
  const joined = select();
  assert.equal(lists.length, 2);
  await act(async () => { lists[1].resolve(response()); assert.equal(await joined, await first); });
  assert.equal(lists.length, 2);
  const second = select();
  await act(async () => {
    serverChangeListener({ source: "server", kind: "structure", projectId: "p" });
    serverChangeListener({ source: "server", kind: "structure", projectId: "p" });
    const joined = select();
    lists[2].resolve(response()); assert.equal(await joined, await second);
  });
  assert.equal(lists.length, 4);
  await act(async () => lists[3].resolve(response()));
});

async function selectFromCard(projectId, sessionId, results) {
  await act(async () => renderer.update(React.createElement(Harness, {
    ...props, projectId, preferredSessionId: sessionId,
    request: { projectId, sessionId, requestId: 1 },
    onResult: result => results.push(result),
  })));
}

test("creating from the current project card checks membership after the hover snapshot", async () => {
  await setup();
  const results = [];
  await selectFromCard("p", "new", results);
  const list = lists.at(-1);
  const current = response();
  current.items.push(session("new", false));
  await act(async () => list.resolve(list.usePrefetch ? response() : current));
  assert.deepEqual(results, []);
  assert.equal(requests.at(-1)?.sid, "new");
  await act(async () => requests.at(-1).resolve(detail("new")));
  assert.equal(value.activeSessionId, "new");
});

test("creating from a different project card while its earlier list is loading waits for current membership", async () => {
  await setup();
  const results = [];
  await act(async () => renderer.update(React.createElement(Harness, { ...props, projectId: "q" })));
  const earlier = lists.at(-1);
  await selectFromCard("q", "new", results);
  assert.equal(lists.length, 2);
  await act(async () => earlier.resolve({ ...response(), project_id: "q" }));
  assert.deepEqual(results, []);
  assert.equal(lists.length, 3);
  assert.equal(lists[2].usePrefetch, false);
  const current = { ...response(), project_id: "q" };
  current.items.push(session("new", false));
  await act(async () => lists[2].resolve(current));
  assert.equal(requests.at(-1)?.sid, "new");
  await act(async () => requests.at(-1).resolve({ ...detail("new"), project_id: "q" }));
  assert.equal(value.activeSessionId, "new");
});

test("a session missing from the fresh list still reports the correct fallback", async () => {
  await setup();
  const results = [];
  await selectFromCard("p", "deleted", results);
  await act(async () => lists.at(-1).resolve(response()));
  assert.deepEqual(results.map(({ status, activeSessionId }) => [status, activeSessionId]), [["missing", "a"]]);
  assert.equal(lists.length, 2);
  assert.equal(requests.length, 0);
});

test("late initial response from a previous project cannot persist its selection into the new project", async () => {
  await setup();
  await act(async () => renderer.update(React.createElement(Harness, { ...props, projectId: "q", preferredSessionId: "b" })));
  const pending = lists.find(item => item.pid === "q");
  await act(async () => renderer.update(React.createElement(Harness, { ...props, projectId: "r" })));
  await act(async () => pending.resolve({ ...response("b"), project_id: "q" }));
  assert.equal(saves.some(({ input }) => input.active_session_id === "b"), false);
  assert.equal(value.activeSessionId, null);
});

test("rejected input recovery preserves new typing and references and persists the combined draft", async () => {
  await setup();
  const ref = (id) => ({ type: "file", reference: { id } });
  await act(async () => { value.editDraft("new typing"); });
  await act(async () => {
    const references = value.restoreUnsentInput("p", "a", "rejected message", [ref("old"), ref("shared")], [ref("shared"), ref("new")]);
    assert.deepEqual(references.map(item => item.reference.id), ["old", "shared", "new"]);
    value.publishCurrentDraftSnapshot("p", "a");
  });
  assert.equal(value.draft, "rejected message\n\nnew typing");
  assert.equal(value.settledDraft.draft, value.draft, "finally cannot publish a stale empty draft");
  assert.equal(draftSaves.at(-1).next, value.draft);
  assert.deepEqual(saves.at(-1).input.session_references.a.map(item => item.reference.id), ["old", "shared", "new"]);
});

test("rejected input is saved to its original session without replacing the newly selected composer", async () => {
  await setup();
  await act(async () => { value.editDraft(""); value.saveSessionState("p", "a", { draft: "", references: [] }); });
  await act(async () => { void value.activateSession("b"); });
  await act(async () => { requests[0].resolve(detail("b")); });
  await act(async () => { value.restoreUnsentInput("p", "a", "unsent", []); });
  assert.equal(value.draft, "draft-b");
  assert.equal(value.activeSessionId, "b");
  assert.equal(draftSaves.at(-1).next, "unsent");
  assert.equal(value.sessionStates.a.draft, "unsent");
});
