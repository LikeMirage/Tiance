import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/features/ai-panel/model/chatTurnPin.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const api = {};
runInThisContext("(function(exports) {" + code + "\n})")(api);

const messages = ["user", "assistant", "user", "assistant", "user", "assistant"].map((role, index) => ({ role, id: "m" + index }));
const box = (top, height = 20) => ({ getBoundingClientRect: () => ({ top, bottom: top + height }) });
function row(index, top, height = 21) {
  const isUser = messages[index].role === "user";
  const toggle = !isUser && box(top);
  const prompt = isUser && { ...box(top, height + 42), querySelector: () => ({ offsetHeight: height }) };
  return {
    ...box(top), dataset: { chatRow: String(index) }, toggle,
    querySelector: selector => selector === ".chat-msg--user" ? prompt : toggle,
  };
}
const read = (...children) => api.readPinnedTurn(messages, { children }, 100, 37);

test("short messages stick at the edge, keeping the in-flow toggle until it reaches the prompt", () => {
  assert.equal(read(row(0, 108), row(1, 185)).visible, false);
  const edge = read(row(0, 99), row(1, 176));
  assert.equal(edge.visible, true);
  assert.equal(edge.process, null);
  const assistant = row(1, 140);
  assert.equal(read(row(0, 60), assistant).process, assistant.toggle);
});

test("expanded prompts scroll freely before the preview appears", () => {
  assert.equal(read(row(0, 30, 600), row(1, 690)).visible, false);
  assert.equal(read(row(0, -520, 600), row(1, 140)).visible, true);
});

test("virtual reply retains its own prompt and control, including when scrolling back from a later turn", () => {
  const earlier = row(1, -650);
  const later = row(3, -420);
  const live = row(5, 5000);
  assert.equal(read(later, live).user, messages[2]);
  const current = read(earlier, row(2, 143), live);
  assert.equal(current.user, messages[0]);
  assert.equal(current.process, earlier.toggle);
  assert.equal(current.nextTop, 43);
  assert.equal(read(earlier, row(2, 108), live).visible, false);
  assert.equal(read(earlier, row(2, 108.4), live).visible, false);
  assert.equal(read(earlier, row(2, 98), row(3, 175), live).process, null);
  assert.equal(read(live).visible, false);
});

test("no phantom control without a process header, or a prompt for a partial history page", () => {
  const plain = { ...row(1, -50), querySelector: () => null };
  assert.equal(read(plain).process, null);
  assert.equal(api.readPinnedTurn([{ role: "assistant" }], { children: [row(0, -300)] }, 100, 37).visible, false);
});

test("a page beginning mid-reply only borrows the matching indexed prompt until the original loads", () => {
  const items = [{ userMessageId: "m0", assistantMessageId: "m1", userPreview: "上一页的问题" }];
  const partial = messages.slice(1);
  const prompt = api.indexedPrompt(partial, items);
  assert.deepEqual(prompt, { id: "m0", content: "上一页的问题" });
  assert.equal(api.indexedPrompt(messages, items), undefined);
  assert.equal(api.indexedPrompt(partial, [{ ...items[0], assistantMessageId: "m3" }]), undefined);
  const reply = { ...row(1, -200), dataset: { chatRow: "0" } };
  const pin = api.readPinnedTurn(partial, { children: [reply] }, 100, 37, prompt);
  assert.equal(pin.user, prompt);
  assert.equal(pin.process, reply.toggle);
  assert.equal(pin.visible, true);
});
