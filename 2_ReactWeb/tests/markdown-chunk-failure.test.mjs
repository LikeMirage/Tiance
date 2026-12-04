import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

test("a failed Markdown chunk preserves the surrounding workspace and renders the source as text", async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)), appType: "custom", logLevel: "silent",
    server: { middlewareMode: true },
    plugins: [{ name: "offline-markdown", enforce: "pre",
      transform(_source, id) {
        if (id.replaceAll("\\", "/").endsWith("/ui/MarkdownPreview.tsx")) {
          return 'throw new TypeError("Failed to fetch dynamically imported module")';
        }
      },
    }],
  });
  t.after(() => vite.close());
  const { LazyMarkdownPreview } = await vite.ssrLoadModule("/src/features/markdown-preview/ui/LazyMarkdownPreview.tsx");
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => delete globalThis.IS_REACT_ACT_ENVIRONMENT);
  const content = "# hello\n<script>example</script>";
  let view;
  await act(async () => { view = create(React.createElement("main", null, React.createElement(LazyMarkdownPreview, {content}))); });
  try {
    const deadline = Date.now() + 5000;
    while (!view.root.findAllByType("pre").length && Date.now() < deadline) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    }
    assert.equal(view.root.findByType("main").findByType("pre").children.join(""), content);
    assert.equal(view.root.findAllByType("script").length, 0);
    let reloads = 0;
    globalThis.window = { location: { reload() { reloads++; } } };
    try {
      view.root.findByType("button").props.onClick();
      assert.equal(reloads, 1);
    } finally {
      delete globalThis.window;
    }
  } finally {
    await act(async () => view.unmount());
  }
});
