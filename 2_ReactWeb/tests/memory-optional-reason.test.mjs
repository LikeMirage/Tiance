import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

test("memory editors allow blank reasons and still require delete confirmation", async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)), appType: "custom", logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
    plugins: [{
      name: "memory-test-translations", enforce: "pre",
      transform(_, id) {
        if (id.replaceAll("\\", "/").endsWith("/src/shared/i18n/index.ts")) {
          return "const t = key => key; export const useI18n = () => ({ t });";
        }
      },
    }],
  });
  t.after(() => vite.close());
  const { GlobalMemorySettingsPanel } = await vite.ssrLoadModule("/src/features/global-memory-settings/ui/GlobalMemorySettingsPanel.tsx");
  const { MemoryManagementDashboard } = await vite.ssrLoadModule("/src/features/project-memory/ui/MemoryManagementDashboard.tsx");
  const writes = [];
  const record = {
    id: "test", content: "original", keywords: [], events: [], source: "manual", status: "active",
    created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z", event_count: 1,
  };
  t.mock.method(globalThis, "fetch", async (_, options) => {
    if (options?.method === "POST") {
      writes.push(JSON.parse(options.body));
      return Response.json({});
    }
    return Response.json({ items: [record], total_count: 1, page: 1, page_size: 50, total_pages: 1 });
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = Object.assign(new EventTarget(), { clearTimeout, setTimeout, location: new URL("http://127.0.0.1/") });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });

  for (const Panel of [GlobalMemorySettingsPanel, MemoryManagementDashboard]) {
    writes.length = 0;
    let view;
    await act(async () => { view = create(React.createElement(Panel, { projectId: "test" })); });
    const button = key => view.root.findAllByType("button").find(
      node => node.props["aria-label"] === key || node.children.includes(key),
    );
    const click = async key => {
      const node = button(key);
      assert.ok(node && !node.props.disabled, key);
      await act(async () => node.props.onClick());
    };
    const type = async (input, value) => act(async () => input.props.onChange({ target: { value } }));
    try {
      assert.equal(button("common.actions.add").props.disabled, true);
      await type(view.root.findByType("textarea"), "new");
      await click("common.actions.add");
      await click("common.actions.edit");
      await type(view.root.findAllByType("textarea").find(n => n.props.value === "original"), "edited");
      await click("common.actions.save");
      await click("common.actions.delete");
      assert.deepEqual(writes.map(row => row.operation), ["add", "update"]);
      await click("aiPanel.memoryDashboard.confirmDelete");
      assert.deepEqual(writes.map(row => row.operation), ["add", "update", "delete"]);
      assert.ok(writes.every(row => !("reason" in row)));
      await type(view.root.findByType("textarea"), "with reason");
      await type(view.root.findByProps({ placeholder: "aiPanel.memoryDashboard.reasonPlaceholder" }), "  example  ");
      await click("common.actions.add");
      assert.equal(writes[3].reason, "example");
    } finally {
      await act(async () => view.unmount());
    }
  }
});
