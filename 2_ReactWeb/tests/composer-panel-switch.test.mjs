import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("composer panels stop compression checks when switching views", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    appType: "custom", logLevel: "silent", server: { middlewareMode: true, watch: null },
    plugins: [{ name: "composer-panel-test", enforce: "pre", transform(code, id) {
      if (id.endsWith("/I18nProvider.tsx")) return "export const useI18n = () => ({ t: key => key }); export const I18nProvider = () => null;";
      if (id.endsWith("/EmbeddedPanel.tsx")) return code.replace('import { createPortal } from "react-dom";', "const createPortal = child => child;");
      if (id.endsWith("/conversationCompaction.ts")) return `
        export const readCompaction = async (...args) => {
          globalThis.compactionReadSignal = args[3];
          return { status: "ready", remaining_tokens: 23000 };
        };
        export const startCompaction = () => { throw Error("Unexpected compression request"); };`;
    } }],
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = Object.assign(new EventTarget(), { location: new URL("http://localhost"), setTimeout, clearTimeout });
  let tree;
  try {
    const { ChatComposer } = await vite.ssrLoadModule("/src/features/ai-panel/ui/ChatComposer.tsx");
    const composer = (sessionId = "s") => createElement(ChatComposer, {
      input: { projectId: "p", draft: "draft", onDeviceFiles: async () => {} },
      modelPicker: { activeSession: sessionId ? { session_id: sessionId } : null, models: [], onReload: async () => {} },
      layout: { height: 200 }, reasoning: { isVisible: true, activeMode: "high", options: [] },
      usage: { contextTokens: 123000, scopeOptions: [] }, generation: { isStreaming: false },
      userMessageHistory: { sessionId: "s", projectId: "p", messages: [], navigation: { items: [] } },
      conversationActions: { exportRequest: { scope: "conversation", sessionTitle: "Session", sessionId: "s", projectId: "p", initialDirectory: "" } },
    });
    await act(async () => {
      tree = create(composer(), { createNodeMock: node => node.props.className === "ai-panel__composer-panel-slot" ? {} : null });
    });
    const click = className => act(async () => tree.root.findByProps({ className }).props.onClick());
    const dialogs = () => tree.root.findAllByProps({ role: "dialog" }).map(node => node.props["aria-label"]);
    assert.equal(tree.root.findByProps({ "aria-label": "拍照" }).type, "button");
    const button = label => tree.root.findAllByType("button").find(node => node.props["aria-label"] === label);
    for (const label of ["aiPanel.usage.aria", "选择会话模型", "aiPanel.header.exportConversation", "用户消息列表", "aiPanel.basicSettings.reasoningDepth"]) {
      await click("ai-panel__usage-trigger");
      await click("ai-panel__compact-trigger");
      assert.deepEqual(dialogs(), ["aiPanel.compaction.title"]);
      const read = globalThis.compactionReadSignal;
      assert.equal(read.aborted, false);
      await act(async () => button(label).props.onClick());
      assert.equal(read.aborted, true, "compression must unmount and stop its status checks");
      const active = tree.root.findAllByProps({ role: "dialog" });
      assert.deepEqual(active.map(node => node.props.id), [button(label).props["aria-controls"]], label);
      await click("embedded-panel__close");
      assert.deepEqual(dialogs(), []);
    }
    const draft = tree.root.findByType("textarea");
    await act(async () => tree.update(composer("s2")));
    assert.deepEqual(dialogs(), []);
    assert.equal(tree.root.findByType("textarea"), draft);
    assert.equal(draft.props.value, "draft");
  } finally {
    if (tree) await act(async () => tree.unmount());
    delete globalThis.compactionReadSignal;
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    await vite.close();
  }
});
