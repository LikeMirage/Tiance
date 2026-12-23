import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  appType: "custom", logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)), server: { middlewareMode: true, watch: null },
});
after(() => vite.close());
const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
const { TerminalController } = await load("features/terminal/model/terminalController");
const { createTerminalClientToolRegistration } = await load("features/client-tools/model/terminalClientTool");
const { createClientToolRegistry } = await load("features/client-tools/model/clientToolBridge");
const { terminalApi } = await load("services/terminal/api");

function mockEnvironment(t, getItem) {
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem } });
  t.after(() => storage ? Object.defineProperty(globalThis, "localStorage", storage) : delete globalThis.localStorage);
}

function setup(t) {
  const user = { id: "user", owner_session_id: null, phase: "running", project_id: "p", run_id: "u" };
  const owned = { ...user, id: "mine", owner_session_id: "chat", run_id: "m" };
  const other = { ...user, id: "theirs", owner_session_id: "other", run_id: "o" };
  const sessions = [user, other, owned];
  const tools = { ".py": ["python.exe"], ".c": ["cc.exe"] };
  t.mock.method(terminalApi, "inventory", async () => ({ sessions, tools }));
  const editor = { tab: null, tabs: [], editor: null, save: assert.fail };
  const controller = new TerminalController("p", () => editor);
  controller.activate(true);
  const registration = createTerminalClientToolRegistration(() => controller);
  const registry = createClientToolRegistry([registration]);
  const call = (args, overrides = {}, signal = new AbortController().signal) => registry.execute({
    name: "renamed-tool", project_id: "p", session_id: "chat", request_id: crypto.randomUUID().replaceAll("-", ""),
    client_capability: { name: "terminal.manager", min_version: 3 }, model_context: { desktop_origin: true },
    arguments: JSON.stringify(args), ...overrides,
  }, { signal });
  return { sessions, controller, editor, call, owned, tools };
}

test("requires trusted desktop source, active project and session; excludes user and sibling terminals", async t => {
  const { call, controller } = setup(t);
  for (const bad of [{ model_context: {} }, { project_id: "elsewhere" }, { session_id: "" }, { request_id: "" },
    { request_id: "-" + crypto.randomUUID() }]) {
    assert.equal((await call({ action: "list" }, bad)).ok, false);
  }
  assert.equal(terminalApi.inventory.mock.callCount(), 0);
  const listed = await call({ action: "list" });
  assert.deepEqual(listed.content.terminals.map(t => t.terminal_id), ["mine"]);
  for (const id of ["user", "theirs", undefined]) {
    assert.equal((await call({ action: "focus", terminal_id: id })).ok, false);
  }
  assert.equal((await call({ action: "read", terminal_id: "mine" })).ok, false);
  assert.equal((await call({ action: "list", session_id: "other" })).ok, false);
  controller.activate(false);
  assert.equal((await call({ action: "create" })).ok, false);
});

test("background input preserves focus, whitespace and order; no replay on transport failure", async t => {
  const { call, controller, owned } = setup(t);
  await controller.refresh();
  controller.select("user");
  const ticket = controller.snapshot().focusTicket;
  const received = [];
  t.mock.method(terminalApi, "input", async (target, owner, request, text) => {
    assert.equal(target.id, "mine");
    assert.equal(owner, "chat");
    received.push(text);
    if (received.length === 1) {
      await new Promise(resolve => setTimeout(resolve, 15));
      throw new Error("uncertain");
    }
    return { ...owned, output_offset: 30 };
  });
  const input = args => call({ terminal_id: "mine", ...args });
  const result = await Promise.all([input({ action: "send", text: " 中文 ", enter: true }),
    input({ action: "send_key", key: "Enter" }), input({ action: "interrupt" })]);
  assert.deepEqual(result.map(r => r.ok), [false, true, true]);
  assert.deepEqual(received, [" 中文 \r", "\r", "\x03"]);
  assert.equal(controller.snapshot().selected, "user");
  assert.equal(controller.snapshot().focusTicket, ticket);
  await input({ action: "focus" });
  assert.equal(controller.snapshot().selected, "mine");
  const abort = new AbortController();
  abort.abort();
  assert.equal((await call({ action: "interrupt", terminal_id: "mine" }, {}, abort.signal)).ok, false);
  assert.equal(received.length, 3);
});

test("ack is immediate; output waits from the pre-write cursor, never the inventory or post-write size", async t => {
  const { call, owned } = setup(t);
  const send = (args, overrides) => call({ action: "send", terminal_id: "mine", text: "echo hello", enter: true, ...args }, overrides);
  t.mock.method(terminalApi, "input", async () => ({ ...owned, size: 355, output_offset: 350 }));
  t.mock.method(terminalApi, "read", async (item, owner, offset, limit, signal, waitMs, format) => {
    assert.equal(item.id, "mine");
    assert.equal(owner, "chat");
    assert.equal(offset, 350);
    assert.equal(limit, 8192);
    assert.equal(waitMs, 2000);
    return { offset, wait_ms: waitMs, format, next_offset: 355, output: "hello", phase: "exited", exit_code: 3,
      complete: true, wait_reason: "finished" };
  });
  const legacy = { client_capability: { name: "terminal.manager", min_version: 2 } };
  for (const ack of [await send({}, legacy), await send({ return_mode: "ack" })]) {
    assert.equal(ack.content.return_mode, "ack");
    assert.equal(ack.content.sent, true);
    assert.equal(ack.content.output_offset, 350);
    assert.equal("output" in ack.content, false);
  }
  assert.equal(terminalApi.read.mock.callCount(), 0);
  const result = await send({});
  assert.equal(result.ok, true, result.error);
  assert.equal(result.content.return_mode, "output");
  assert.equal(result.content.format, "plain");
  assert.equal(result.content.output, "hello");
  assert.equal(result.content.next_offset, 355);
  assert.equal(result.content.exit_code, 3);
  assert.equal(result.content.phase, "exited");
  assert.equal(terminalApi.input.mock.callCount(), 3);
  assert.equal(terminalApi.read.mock.callCount(), 1);
  assert.equal((await send({format: "utf8-vt"})).content.format, "utf8-vt");
  assert.equal((await send({return_mode: "output"}, legacy)).content.format, "utf8-vt");
});

test("reject invalid return options before any side effect", async t => {
  const { call } = setup(t);
  for (const args of [
    { format: "bad" }, { format: "plain", return_mode: "ack" },
    { return_mode: "fast" }, { return_mode: null }, { return_mode: "ack", wait_ms: 20 },
    { return_mode: "output", limit_bytes: 3 }, { return_mode: "output", wait_ms: 15001 },
    { return_mode: "output", wait_ms: -1 }, { return_mode: "output", wait_ms: "1" },
  ]) {
    assert.equal((await call({ action: "send", terminal_id: "mine", text: "abc", ...args })).ok, false);
  }
  assert.equal((await call({ action: "close", terminal_id: "mine", return_mode: "output" })).ok, false);
  for (const args of [null, "--key", [42], ["a\0b"]]) {
    assert.equal((await call({ action: "run_file", path: "run.py", args })).ok, false);
  }
  assert.equal(terminalApi.inventory.mock.callCount(), 0);
});

test("interrupt can pass a pending output read; read failure retains delivery evidence without resending", async t => {
  const { call, owned } = setup(t);
  const started = Promise.withResolvers();
  const wait = Promise.withResolvers();
  t.mock.method(terminalApi, "input", async () => ({ ...owned, output_offset: 100 }));
  t.mock.method(terminalApi, "read", async () => { started.resolve(); return wait.promise; });
  const sending = call({ action: "send_key", key: "Enter", terminal_id: "mine", return_mode: "output" });
  await started.promise;
  const interrupt = await call({ action: "interrupt", terminal_id: "mine" });
  assert.equal(interrupt.content.sent, true);
  wait.reject(new Error("connection dropped"));
  const failed = await sending;
  assert.equal(failed.ok, false);
  assert.equal(failed.content.sent, true);
  assert.equal(failed.content.output_offset, 100);
  assert.match(failed.error, /不要重复提交/);
  assert.equal(terminalApi.input.mock.callCount(), 2);
});

test("shared run_file snapshots the active editor, saves once and recovers a lost launch response by id", async t => {
  const { call, sessions, controller, editor } = setup(t);
  mockEnvironment(t, key => key === "tiance.runner:p:.py" ? "project/python.exe" : null);
  const saved = [];
  editor.tab = { id: "t", projectId: "p", kind: "text", fileSource: { kind: "project", id: "p" },
    projectFilePath: "run.py", savedContent: "old", textContentLoaded: true };
  editor.editor = { tabId: "t", read: () => "print(4)" };
  editor.tabs = [editor.tab];
  editor.save = async (...args) => { saved.push(args); return true; };
  await controller.refresh();
  controller.select("user");
  t.mock.method(terminalApi, "launch", async (project, plan, id, size, owner) => {
    assert.equal(plan.executable, "project/python.exe");
    assert.equal(plan.path, "run.py");
    assert.deepEqual(plan.args, ["a b", "", " 中文 "]);
    sessions.push({ id, project_id: project, owner_session_id: owner, phase: "running" });
    throw new Error("response lost");
  });
  t.mock.method(terminalApi, "read", async (item, owner, offset, limit, signal, waitMs) => {
    assert.equal(offset, 0);
    assert.equal(limit, 16);
    assert.equal(waitMs, 5000);
    return { offset, wait_ms: waitMs, format: "plain", output: "4", phase: "exited", exit_code: 0, complete: true };
  });
  const result = await call({ action: "run_file", path: "run.py", args: ["a b", "", " 中文 "], limit_bytes: 16, wait_ms: 5000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.content.created, true);
  assert.equal(result.content.output, "4");
  assert.equal(result.content.terminal_id, sessions.at(-1).id);
  assert.deepEqual(saved, [["t", "print(4)"]]);
  assert.equal(controller.snapshot().selected, "user");
  assert.equal((await call({ action: "run_file", path: "../out.py" })).ok, false);
  assert.equal((await call({ action: "run_file", path: " run.py" })).ok, false);
  editor.save = async () => { controller.activate(false); return true; };
  assert.equal((await call({ action: "run_file", path: "run.py" })).ok, false);
  assert.equal(terminalApi.launch.mock.callCount(), 1);
});

test("unopened file uses the project document, never a tab opened while the read was pending", async t => {
  const { call, editor } = setup(t);
  mockEnvironment(t, () => null);
  const path = "src/示例.c";
  const content = "int main(void) { return 0; }\r\n";
  let openDuringRead = false;
  t.mock.method(globalThis, "fetch", async url => {
    assert.ok(url.endsWith("/api/projects/p/files/content?path=" + encodeURIComponent(path)));
    if (openDuringRead) editor.tabs.push({ projectId: "p", kind: "text", projectFilePath: path,
      fileSource: { kind: "project", id: "p" } });
    return Response.json({ project_id: "p", path, content });
  });
  const launches = [];
  t.mock.method(terminalApi, "launch", async (project, plan, id, size, owner) => {
    launches.push(plan);
    return { id, project_id: project, owner_session_id: owner, phase: "compiling" };
  });
  const args = { action: "run_file", path, return_mode: "ack" };
  const started = await call(args);
  assert.equal(started.ok, true, started.error);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content.replace("\r\n", "\n")));
  assert.deepEqual(launches, [{ path, executable: "cc.exe", digest: Buffer.from(digest).toString("hex") }]);
  openDuringRead = true;
  assert.equal((await call(args)).ok, false);
  assert.equal(launches.length, 1);
});
