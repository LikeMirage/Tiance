import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({ root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom", logLevel: "silent", server: { middlewareMode: true } });
after(() => vite.close());
const { createEditorPageClientToolRegistration } = await vite.ssrLoadModule("/src/features/client-tools/model/editorPageClientTool.ts");
const spec = await readFile(new URL("../../Data/tools/9cab85d2-9b37-467b-9dea-36b9bacfc8e1/assets/browser-actions.json", import.meta.url), "utf8");

function setup(t, onStep) {
  const tab = { projectId: "project", id: "web:project:project:123", kind: "web", displayPath: "https://example.test/" };
  const current = { tab, selectedFile: null, selectedProject: "project" };
  const steps = [];
  const windowBefore = globalThis.window;
  const documentBefore = globalThis.document;
  globalThis.document = new EventTarget();
  globalThis.window = Object.assign(new EventTarget(), { pywebview: { api: { editor_web_prepare: async id => assert.equal(id, tab.id), editor_web_step_v4: async (id, step) => {
    assert.equal(id, tab.id);
    steps.push(step);
    return onStep?.(current, step) ?? { ok: true };
  } } } });
  t.after(() => {
    if (windowBefore) globalThis.window = windowBefore; else delete globalThis.window;
    if (documentBefore) globalThis.document = documentBefore; else delete globalThis.document;
  });
  t.mock.method(globalThis, "fetch", async url => {
    assert.match(url, /\/api\/projects\/tool-package\/files\/content\?path=assets%2Fbrowser-actions.json$/);
    return Response.json({ content: spec });
  });
  const registration = createEditorPageClientToolRegistration((owner, key) => {
    if (current.tab?.projectId !== owner || key !== "123") return null;
    return { id: current.tab.id, url: current.tab.displayPath, root: "C:/work" };
  }, async () => {}, 4);
  const call = (extra = {}, project = "project") => registration.execute({
    name: "renamed-tool", tool_project_id: "tool-package", project_id: project,
    arguments: JSON.stringify({ action: "fill_and_click", tab_id: "123", ref: "field", text: "hello", button_ref: "submit", ...extra }),
  }, { signal: new AbortController().signal });
  return { call, steps };
}

test("tool package composes two primitives and binds independent element references", async t => {
  const { call, steps } = setup(t);
  assert.equal((await call()).ok, true);
  assert.deepEqual(steps, [{ op: "fill", ref: "field", text: "hello" }, { op: "click", ref: "submit" }]);
});

test("a project mismatch never dispatches and closing the target mid-recipe preserves partial results", async t => {
  const { call, steps } = setup(t, current => { current.tab = null; });
  assert.equal((await call({}, "other")).ok, false);
  assert.equal(steps.length, 0);
  const result = await call();
  assert.equal(result.ok, false);
  assert.equal(result.content.failed_step, 2);
  assert.equal(result.content.results.length, 1);
  assert.equal(steps.length, 1);
});

test("selecting a file in another project leaves both steps addressed to the original page", async t => {
  const { call, steps } = setup(t, current => {
    current.selectedProject = "other";
    current.selectedFile = "notes.md";
  });
  const result = await call();
  assert.equal(result.ok, true);
  assert.deepEqual(steps.map(step => step.op), ["fill", "click"]);
});

test("unknown click outcome is returned once and never replayed", async t => {
  const { call, steps } = setup(t, () => ({ ok: false, code: "OUTCOME_UNKNOWN", error: "interrupted" }));
  const result = await call({ action: "click" });
  assert.equal(result.content.code, "OUTCOME_UNKNOWN");
  assert.equal(steps.length, 1);
});

test("overview uses a bounded main-content excerpt and a short control list", async t => {
  const { call, steps } = setup(t);
  assert.equal((await call({ action: "overview" })).ok, true);
  assert.deepEqual(steps, [{ op: "snapshot", text_limit: 600, limit: 6, scope: "main", frame_scope: "all" }]);
});

test("click-and-wait polls just the condition and returns no intermediate observations", async t => {
  let probes = 0;
  const { call, steps } = setup(t, (_, step) => {
    if (step.op === "check" && !probes++) return { ok: false, code: "CONDITION_PENDING" };
    return { ok: true };
  });
  const result = await call({ action: "click_and_wait", condition: "text_present", query: "已保存" });
  assert.equal(result.ok, true);
  assert.deepEqual(steps.map(step => step.op), ["click", "check", "check"]);
  assert.equal(result.content.results.length, 2);
});
