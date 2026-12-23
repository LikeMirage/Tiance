import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

test("所有集共用项目总览布局，只保存一个值，旧缓存不会覆盖数据库", async (t) => {
  const vite = await createServer({
    appType: "custom", logLevel: "silent", publicDir: false,
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { useProjectCardLayout } = await vite.ssrLoadModule(
    "/src/features/project-category-overview/model/useProjectCardLayout.ts",
  );
  const { applyWorkspaceLayoutUpdate } = await vite.ssrLoadModule(
    "/src/entities/workspace/model/workspaceLayoutPreferences.ts",
  );
  const { getWorkspaceLayoutPreferences, saveWorkspaceLayoutPreferences, readLegacyProjectLayout, clearLegacyProjectLayouts } =
    await vite.ssrLoadModule("/src/services/workspace/workspaceLayoutPreferences.ts");

  const values = new Map([
    ["tiance.projectOverview.layout.programs", "cards"],
    ["tiance.projectOverview.layout.reports", "grid"],
    ["other", "keep"],
  ]);
  globalThis.document = new EventTarget();
  globalThis.window = Object.assign(new EventTarget(), {
    pywebview: { api: {} }, location: new URL("http://127.0.0.1/"),
    localStorage: {
      get length() { return values.size; },
      key: i => [...values.keys()][i],
      getItem: key => values.get(key) ?? null,
      removeItem: key => values.delete(key),
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const writes = [];
  let stored = null;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new URL(url).pathname, "/api/workspace/layout-preferences");
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      writes.push(payload);
      stored = payload.project_overview_layout;
    }
    return Response.json({ project_overview_layout: stored });
  });

  let renderer;
  t.after(async () => {
    await act(async () => renderer?.unmount());
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  const initial = await getWorkspaceLayoutPreferences();
  assert.equal(initial.projectOverviewLayout, null);
  assert.equal(readLegacyProjectLayout(["programs", "reports"]), "cards");
  assert.equal(readLegacyProjectLayout(["reports", "programs"]), "grid");
  const legacy = readLegacyProjectLayout(["programs", "reports"]);
  const saved = await saveWorkspaceLayoutPreferences({ projectOverviewLayout: legacy });
  clearLegacyProjectLayouts();
  assert.deepEqual([...values], [["other", "keep"]]);
  assert.equal(saved.projectOverviewLayout, "cards");

  const boards = new Map();
  const kinds = ["project", "knowledge", "experience", "tool", "role", "theme", "provider"];
  function Board({ kind, layout, onChange }) {
    boards.set(kind, useProjectCardLayout(layout, onChange));
    return null;
  }
  function Workspace() {
    const [prefs, setPrefs] = useState(saved);
    const onChange = update => {
      setPrefs(previous => applyWorkspaceLayoutUpdate(previous, update));
      void saveWorkspaceLayoutPreferences(update);
    };
    return kinds.map(kind => createElement(Board, {
      key: kind, kind, layout: prefs.projectOverviewLayout, onChange,
    }));
  }
  await act(async () => { renderer = create(createElement(Workspace)); });
  assert.equal(boards.size, kinds.length);
  let cards = true;
  for (const kind of kinds) {
    assert.ok([...boards.values()].every(board => board.cardLayout === cards));
    await act(async () => boards.get(kind).toggleLayout());
    cards = !cards;
    assert.ok([...boards.values()].every(board => board.cardLayout === cards));
    assert.deepEqual(writes.at(-1), { project_overview_layout: cards ? "cards" : "grid" });
  }
  assert.equal(writes.length, 1 + kinds.length);
  assert.deepEqual([...values], [["other", "keep"]]);
  Object.defineProperty(window, "localStorage", { get() { throw new Error("disabled"); } });
  assert.equal(readLegacyProjectLayout(["programs"]), null);
  assert.equal((await getWorkspaceLayoutPreferences()).projectOverviewLayout, "grid");
});
