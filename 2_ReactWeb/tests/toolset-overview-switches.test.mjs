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

test("快速切换分类时旧列表和晚到的统计不能覆盖当前看板", async (t) => {
  const vite = await createServer({ logLevel: "silent", server: { middlewareMode: true } });
  t.after(() => vite.close());
  const { ToolsetOverview } = await vite.ssrLoadModule("/src/features/toolset-overview/ui/ToolsetOverview.tsx");
  const { useToolFolders } = await vite.ssrLoadModule("/src/features/tool-catalog/model/useToolFolders.ts");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const [, category, kind] = new URL(url).pathname.match(/\/categories\/([^/]+)\/(projects|call-record-summary)$/);
    const response = Promise.withResolvers();
    requests.push({ category, kind, signal: init.signal, respond: response.resolve });
    return response.promise;
  });
  const latest = (category, kind) => requests.findLast((request) =>
    request.category === category && request.kind === kind,
  );
  const folder = (category) => ({
    category_id: category,
    project_id: "tool-" + category,
    name: "工具 " + category,
    runtime_settings: { enabled: true, dynamic: false, parallel: true },
  });
  const sendFolders = (category) => latest(category, "projects").respond(
    Response.json({ items: [folder(category)], count: 1 }),
  );
  const sendStats = (category, count) => latest(category, "call-record-summary").respond(
    Response.json({
      category_id: category,
      items: [{ project_id: folder(category).project_id, call_count: count, success_count: count }],
    }),
  );
  let visibleToolsetId;
  function Board({ category }) {
    const folders = useToolFolders(category, { readonly: false });
    visibleToolsetId = folders.displayedToolsetId;
    return createElement(ToolsetOverview, {
      folders: folders.items,
      state: folders.state,
      readonly: folders.readonly,
      error: folders.error,
      toolset: { category_id: folders.displayedToolsetId ?? category, name: category },
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  await act(async () => { renderer = create(createElement(Board, { category: "a" })); });
  t.after(async () => { await act(async () => renderer.unmount()); });
  const select = (category) => act(async () => renderer.update(createElement(Board, { category })));
  const cards = () => renderer.root.findAllByType("h3").map((heading) => heading.children.join(""));
  const contents = () => JSON.stringify(renderer.toJSON());

  await act(async () => sendFolders("a"));
  assert.deepEqual(cards(), ["工具 a"]);
  assert.doesNotMatch(contents(), /正在读取调用统计/);
  await act(async () => sendStats("a", 17));
  assert.match(contents(), /"17"/);

  await select("b");
  assert.equal(visibleToolsetId, "b");
  assert.deepEqual(cards(), []);
  assert.equal(latest("b", "call-record-summary"), undefined);
  await select("c");
  assert.equal(visibleToolsetId, "c");
  assert.ok(latest("b", "projects").signal.aborted);
  await act(async () => sendFolders("c"));
  await act(async () => sendFolders("b"));
  assert.deepEqual(cards(), ["工具 c"]);

  await select("a");
  assert.equal(visibleToolsetId, "a");
  assert.deepEqual(cards(), ["工具 a"]);
  assert.match(contents(), /"17"/);
  assert.ok(latest("c", "call-record-summary").signal.aborted);
  await act(async () => sendStats("c", 99));
  assert.deepEqual(cards(), ["工具 a"]);
  assert.match(contents(), /"17"/);
  assert.doesNotMatch(contents(), /正在读取调用统计|"99"/);
});
