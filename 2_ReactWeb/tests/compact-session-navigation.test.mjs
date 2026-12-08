import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import ts from "typescript";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
// Exercise the real drawer, replacing the independently tested server-backed tree.
function SessionTree() { return null; }
const injected = {
  "@phosphor-icons/react": { CaretRight: "svg", CaretDown: "svg", NotePencil: "svg", SignOut: "svg", X: "svg" },
  "../../../services/http/relayReads": { isTianceWebOrigin: () => false },
  "../../../services/desktop/androidNavigation": { androidNavigation: () => undefined },
  "../../../services/security/gatewaySecurity": { logoutGateway: async () => {} },
  "../../../shared/i18n": { useI18n: () => ({ t: key => key }) },
  "../../../shared/ui/edge-scrollbar": { EdgeScrollArea: ({ children }) => children },
  "../../../features/project-catalog/ui/ProjectListSessions": { ProjectListSessions: SessionTree },
  "../../../widgets/hover-sidebar/ui/hoverSidebarIcons": { HoverSidebarIcon: () => null },
  "../../../widgets/hover-sidebar/ui/HoverSidebarThemeSelector": { HoverSidebarThemeSelector: () => null },
};
function load(path) {
  const url = new URL(path, import.meta.url);
  const source = ts.transpileModule(readFileSync(url, "utf8"), {
    fileName: url.pathname, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", source)(name => injected[name] ?? require(name), module, module.exports);
  return module.exports;
}
injected["../../../services/http/httpClient"] = {};
injected["../../../services/project/saveProjectOrder"] = {};
injected["../../../widgets/hover-sidebar/model/sidebarItems"] = load("../src/widgets/hover-sidebar/model/sidebarItems.ts");
injected["../model/useWorkspaceProjectCollections"] = load("../src/pages/workspace/model/useWorkspaceProjectCollections.ts");
injected["../../../features/project-catalog/model/projectCatalogHelpers"] = load("../src/features/project-catalog/model/projectCatalogHelpers.ts");
const { CompactSessionNavigator } = load("../src/pages/workspace/ui/CompactSessionNavigator.tsx");

test("file navigation commits a project with one tap, while the current session still opens chat", async () => {
  const events = [];
  const catalog = {
    selectedCategoryId: "a", selectedProjectId: "first", state: "ready",
    categories: [{ category_kind: "project", category_id: "a", name: "A" }],
    items: ["first", "second"].map(id => ({ category_id: "a", project_id: id, name: id })),
  };
  let view;
  await act(async () => { view = create(createElement(CompactSessionNavigator, {
    catalog, activeSessionId: "child", onClose: () => events.push("close"),
    onSelectFileProject: id => events.push(id),
    onSelectSession: async (id, sid) => { events.push([id, sid]); return true; },
  }), { createNodeMock: node => node.type === "dialog" ? { showModal() {}, close() {}, querySelectorAll: () => [] } : null }); });
  try {
    await act(async () => view.root.findAllByProps({ className: "compact-navigator__project" })[1].props.onClick());
    assert.deepEqual(events.splice(0), ["second", "close"]);
    await act(async () => view.root.findByType(SessionTree).props.onSelectSession("first", "child"));
    assert.deepEqual(events, ["close", ["first", "child"]]);
  } finally { await act(async () => view.unmount()); }
});

test("browsing a second collection never selects a conversation; reopening reveals the actual child", async () => {
  const catalog = {
    selectedCategoryId: "a", selectedProjectId: "first", state: "ready",
    categories: [{ category_kind: "project", category_id: "a", name: "A" }, { category_kind: "tool", category_id: "b", name: "B" }],
    items: [{ category_id: "a", project_id: "first", name: "First" }, { category_id: "b", project_id: "second", name: "Second" }],
  };
  const calls = [];
  let closes = 0;
  const element = createElement(CompactSessionNavigator, {
    catalog, activeSessionId: "child", onClose: () => { closes++; },
    onSelectSession: async (...args) => { calls.push(args); return true; },
  });
  const options = { createNodeMock: node => node.type === "dialog" ? {
    showModal() {}, close() {}, querySelectorAll: () => [],
  } : null };
  let view;
  const mount = () => act(async () => { view = create(element, options); });
  const tree = () => view.root.findByType(SessionTree).props;
  await mount();
  try {
    assert.equal(tree().activeSessionId, "child");
    const tools = view.root.findAllByType("button").find(b =>
      b.findAllByType("span").some(span => span.children.includes("sidebar.sections.tools")));
    await act(async () => tools.props.onClick());
    assert.equal(tree().projectId, "second");
    assert.equal(tree().activeSessionId, null);
    assert.deepEqual(calls, []);
    assert.equal(closes, 0);
    await act(async () => tree().onSelectSession("second", "target"));
    assert.deepEqual(calls, [["second", "target"]]);
    assert.equal(closes, 1);
    await act(async () => view.unmount());
    await mount();
    assert.equal(tree().projectId, "first");
    assert.equal(tree().activeSessionId, "child");
    await act(async () => tree().onSelectSession("first", "child"));
    assert.equal(closes, 2);
    assert.equal(calls.length, 1);
  } finally { await act(async () => view.unmount()); }
});
