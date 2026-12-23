import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  appType: "custom", logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)), server: { middlewareMode: true, watch: null },
});
after(() => vite.close());
const load = (p) => vite.ssrLoadModule("/src/" + p + ".ts");
const { runnable, prepareRun } = await load("features/program-runner/model/prepareRun");
const { resolveDocumentPreview } = await load("features/document-tabs/model/documentPreviewResolver");
const { terminalApi } = await load("services/terminal/api");
const { connectTerminal } = await load("services/terminal/socket");
const { terminalTheme, followTerminalTheme } = await load("features/terminal/ui/terminalTheme");
const { applyColorPickerValue, toOpaqueHex } = await load("shared/theme/themeColorValue");
const tab = { id: "A", kind: "text", fileSource: { kind: "project", id: "p1" }, projectId: "p1",
  content: "old", savedContent: "old", textContentLoaded: true, projectFilePath: "示例.py" };

test("xterm uses the editor palette and preserves background RGB for transparent surfaces", () => {
  const values = { "--editor-foreground": "#1f2937", "--editor-background": "#fff",
    "--app-background-base": "rgb(240, 246, 252)", "--color-text-selection-bg": "rgba(37, 99, 235, 0.72)" };
  const read = () => terminalTheme({ getPropertyValue: name => values[name] ?? name });
  const palette = read();
  assert.equal(palette.foreground, "#1f2937");
  assert.equal(palette.background, "#ffffff00");
  assert.equal(palette.cursor, "--color-accent");
  assert.equal(palette.selectionBackground, values["--color-text-selection-bg"]);
  assert.equal(palette.selectionForeground, "--color-text-selection-text");
  assert.deepEqual([palette.red, palette.green, palette.yellow], ["--color-danger", "--color-success", "--color-warning"]);
  values["--editor-background"] = "transparent";
  assert.equal(read().background, "#f0f6fc00");
  values["--editor-background"] = "rgba(26, 12, 16, 0.65)";
  assert.equal(read().background, "#1a0c1000");
});

test("live edits update the existing terminal only for relevant tokens and detach on dispose", t => {
  const root = {};
  let notify, disposed = false, foreground = "#1f2937";
  const globals = {
    document: { documentElement: root },
    getComputedStyle: () => ({ getPropertyValue: key => key === "--editor-foreground" ? foreground : "#fff" }),
    MutationObserver: class {
      constructor(fn) { notify = fn; }
      observe(target, opts) { assert.equal(target, root); assert.ok(opts.attributeFilter.includes("style")); }
      disconnect() { disposed = true; }
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  const options = { theme: terminalTheme(getComputedStyle(root)) };
  const initial = options.theme;
  const dispose = followTerminalTheme({ options });
  notify();
  assert.equal(options.theme, initial);
  foreground = "#d7d7d7";
  notify();
  assert.equal(options.theme.foreground, foreground);
  dispose();
  assert.equal(disposed, true);
});

test("the shared theme color conversion keeps alpha when editing color picker values", () => {
  assert.equal(toOpaqueHex("rgba(250, 253, 255, 0.6)"), "#fafdff");
  assert.equal(applyColorPickerValue("rgba(250, 253, 255, 0.6)", "#123abc"), "rgba(18, 58, 188, 0.6)");
});

test("C and headers can be edited, only project .py and .c sources run", () => {
  for (const name of ["x.c", "x.h", "x.C"]) {
    assert.equal(resolveDocumentPreview({ name, kind: "file" }).languageId, "c");
  }
  assert.equal(runnable({ ...tab, projectFilePath: "x.C" }, "p1").label, "编译运行");
  for (const projectFilePath of ["x.h", "x.cpp", "x.pyw", "x.py.txt"]) {
    assert.equal(runnable({ ...tab, projectFilePath }, "p1"), null);
  }
  assert.equal(runnable(tab, "p2"), null);
  assert.equal(runnable({ ...tab, fileSource: { kind: "local" } }, "p1"), null);
});

test("capture immediately, wait for save, never switch targets", async () => {
  let resolve, done = false;
  const saved = [];
  const editor = { tabId: "A", read: () => "print('刚刚输入')" };
  const promise = prepareRun("p1", tab, editor, (id, value) => {
    saved.push({ id, value });
    return new Promise(r => resolve = r);
  }, "python.exe").then(value => { done = true; return value; });
  editor.tabId = "B";
  await Promise.resolve();
  assert.equal(done, false);
  assert.deepEqual(saved, [{ id: "A", value: "print('刚刚输入')" }]);
  resolve(true);
  const plan = await promise;
  assert.equal(plan.path, "示例.py");
  assert.equal(plan.digest.length, 64);
});

test("a failed save, missing editor or external conflict cannot produce a launch", async () => {
  const editor = { tabId: "A", read: () => "new" };
  await assert.rejects(prepareRun("p1", tab, editor, async () => false, "py"), /保存/);
  await assert.rejects(prepareRun("p1", tab, null, async () => true, "py"), /就绪/);
  await assert.rejects(prepareRun("p1", { ...tab, externalChange: {} }, editor, assert.fail, "py"), /冲突/);
});

test("ack only after display consumption, reconnect resumes bytes without re-sending input", async t => {
  const state = { project_id: "p1", id: "s", run_id: "r", phase: "running" };
  const frames = [], offsets = [], notices = [];
  let ws, consume;
  t.mock.method(terminalApi, "socket", (_, offset) => {
    offsets.push(offset);
    ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: d => frames.push(d), close: () => {} };
    return ws;
  });
  const conn = connectTerminal(state, { write: (_, cb) => consume = cb, status: () => {}, notice: m => notices.push(m) });
  try {
    ws.onmessage({ data: JSON.stringify(state) });
    conn.input("字");
    ws.onmessage({ data: new Uint8Array(9).buffer });
    assert.equal(frames.length, 1);
    consume();
    assert.deepEqual(JSON.parse(frames[1]), { type: "ack", offset: 9 });
    ws.onmessage({ data: new Uint8Array(2).buffer });
    ws.readyState = WebSocket.CLOSED;
    ws.onclose({ code: 1006 });
    consume();
    await new Promise(r => setTimeout(r, 1350));
    assert.deepEqual(offsets, [0, 11]);
    assert.equal(frames.length, 2);
    conn.resize(130, 35);
    assert.equal(frames.length, 2);
    ws.onmessage({ data: JSON.stringify({ ...state, project_id: "p2" }) });
    assert.equal(frames.length, 2);
    assert.match(notices.at(-1), /身份/);
  } finally { conn.dispose(); }
});

test("an unopened, closed or unidentified terminal cannot consume input or output", t => {
  let ws;
  const notices = [];
  const state = { project_id: "p1", id: "s", run_id: "r", phase: "running" };
  t.mock.method(terminalApi, "socket", () => {
    ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: assert.fail, close() {} };
    return ws;
  });
  const sink = { write: assert.fail, status: assert.fail, notice: msg => notices.push(msg) };
  const first = connectTerminal(state, sink);
  first.input("x");
  assert.match(notices.at(-1), /未发送/);
  ws.onmessage({ data: new Uint8Array(3).buffer });
  assert.match(notices.at(-1), /身份/);
  first.dispose();
  const closed = connectTerminal(state, sink);
  ws.onclose({ code: 1000 });
  assert.match(notices.at(-1), /关闭/);
  closed.dispose();
});
