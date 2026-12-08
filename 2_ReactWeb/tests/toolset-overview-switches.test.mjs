import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

test("工具列表到达即可操作开关，统计失败也不覆盖已保存的值", async (t) => {
  const vite = await createServer({ logLevel: "silent", server: { middlewareMode: true } });
  t.after(() => vite.close());
  const { ToolsetOverview } = await vite.ssrLoadModule("/src/features/toolset-overview/ui/ToolsetOverview.tsx");
  const { useToolFolders } = await vite.ssrLoadModule("/src/features/tool-catalog/model/useToolFolders.ts");
  const stats = Promise.withResolvers();
  const patch = Promise.withResolvers();
  const calls = [];
  const folder = { category_id: "c", project_id: "p", name: "文件读取",
    runtime_settings: { enabled: true, dynamic: false, parallel: true } };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/projects")) return Response.json({ items: [folder], count: 1 });
    if (path.endsWith("/call-record-summary")) return stats.promise;
    assert.ok(path.endsWith("/p/runtime-settings"));
    assert.deepEqual(JSON.parse(init.body), { dynamic: true });
    return patch.promise;
  });
  function Board() {
    const folders = useToolFolders("c", { readonly: false });
    return createElement(ToolsetOverview, {
      folders: folders.items, state: folders.state, readonly: folders.readonly,
      toolset: { category_id: "c", name: "文件" },
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  await act(async () => { renderer = create(createElement(Board)); });
  t.after(async () => { await act(async () => renderer.unmount()); });
  const switches = () => renderer.root.findAllByType("button").filter((el) => el.props.role === "switch");
  const checked = () => switches().map((el) => el.props["aria-checked"]);
  assert.deepEqual(checked(), [true, false, true]);
  assert.ok(switches().every(el => !el.props.disabled));
  await act(async () => switches()[1].props.onClick({ stopPropagation() {} }));
  assert.ok(switches().every(el => el.props.disabled));
  await act(async () => patch.resolve(Response.json({ ...folder.runtime_settings, dynamic: true })));
  await act(async () => stats.resolve(Response.json({ message: "statistics failed" }, { status: 500 })));
  assert.deepEqual(checked(), [true, true, true]);
  assert.ok(switches().every(el => !el.props.disabled));
  assert.equal(calls.filter(path => path.endsWith("/call-record-summary")).length, 1);
  assert.equal(calls.filter(path => path.endsWith("/projects")).length, 1);
});
