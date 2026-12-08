import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

const file = new URL("../src/services/project/sharedConversationDraft.ts", import.meta.url);
const js = ts.transpileModule(readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function page(fetchJson) {
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${js}\n})`, {
    setTimeout, clearTimeout, document: { visibilityState: "visible" },
  })((name) => name.endsWith("httpClient")
    ? { fetchJson, HttpRequestError: class extends Error {} }
    : { workspacePageId: "page" }, module, module.exports);
  return module.exports;
}
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

test("overlapping replacements preserve both versions, clearing sent text preserves concurrent additions", () => {
  const { mergeDraft } = page();
  assert.equal(mergeDraft("原文", "电脑改写", "手机改写"), "手机改写\n电脑改写");
  assert.equal(mergeDraft("提交", "", "提交以后再写"), "以后再写");
  assert.equal(mergeDraft("提交", "再加一行提交", ""), "再加一行");
  assert.equal(mergeDraft("🙂", "", "🙃"), "🙃");
});

test("a pending save followed by send finishes with an empty draft, including on session change", async () => {
  let finish;
  let stored = "";
  const writes = [];
  const state = page(async (_url, init) => {
    if (init.method !== "PUT") return { draft: stored };
    const { base, draft } = JSON.parse(init.body);
    assert.equal(base, stored);
    writes.push(draft);
    if (writes.length === 1) await new Promise(resolve => { finish = resolve; });
    stored = draft;
    return { applied: true, draft };
  });
  const stop = state.observeConversationDraft("p", "s", "", () => {});
  await tick();
  state.editConversationDraft("p", "s", "", "刚输入的字");
  state.flushConversationDrafts();
  state.editConversationDraft("p", "s", "刚输入的字", "", true);
  stop();
  finish();
  await tick();
  assert.deepEqual(writes, ["刚输入的字", ""]);
  assert.equal(stored, "");
});

test("a late refresh preserves new local edits, closing an untouched page never writes its old copy", async () => {
  let finish;
  let stored = "初稿。远端";
  const writes = [];
  const state = page(async (_url, init) => {
    if (init.method !== "PUT") return new Promise(resolve => { finish = () => resolve({ draft: stored }); });
    const { base, draft } = JSON.parse(init.body);
    assert.equal(base, stored);
    writes.push(draft);
    stored = draft;
    return { applied: true, draft };
  });
  let visible;
  const stop = state.observeConversationDraft("p", "s", "初稿", value => { visible = value; });
  await tick();
  state.editConversationDraft("p", "s", visible, "本机。初稿");
  finish();
  await tick();
  assert.equal(visible, "本机。初稿。远端");
  stop();
  const close = state.observeConversationDraft("p", "other", "旧值", () => {});
  close();
  await tick();
  assert.deepEqual(writes, ["本机。初稿。远端"]);
});
