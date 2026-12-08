import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

const vite = await createServer({
  appType: "custom", logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)), server: { middlewareMode: true },
  plugins: [{ name: "project-drag-test", enforce: "pre", transform(code, id) {
    const path = id.replaceAll("\\", "/");
    if (path.endsWith("/src/shared/i18n/index.ts")) {
      return 'const t = key => key; export const useI18n = () => ({ language: "zh-CN", t });';
    }
    if (path.endsWith("/EmbeddedPanel.tsx")) {
      return code.replace('import { createPortal } from "react-dom";',
        "const createPortal = (children: any, _target: any) => children;");
    }
  } }],
});
const { useProjectCategoryOverview } = await vite.ssrLoadModule("/src/features/project-category-overview/model/useProjectCategoryOverview.ts");
const { prefetchProjectOverview } = await vite.ssrLoadModule("/src/services/project/getProjectOverview.ts");
const { ProjectListPanel } = await vite.ssrLoadModule("/src/features/project-catalog/ui/ProjectListPanel.tsx");
const { ChatComposerAddMenu } = await vite.ssrLoadModule("/src/features/ai-panel/ui/ChatComposerAddMenu.tsx");
const { useWorkspaceEditorReferences } = await vite.ssrLoadModule("/src/pages/workspace/model/useWorkspaceEditorReferences.ts");
const drop = await vite.ssrLoadModule("/src/features/ai-panel/ui/chatComposerDrop.ts");
const drag = await vite.ssrLoadModule("/src/entities/project/model/projectDragData.ts");
const projects = ["a", "b", "c"].map(id => ({ project_id: id, name: `项目 ${id}`,
  root_path: `C:\\工作区\\${id}`, category_id: "category", project_kind: "project",
  created_at: "2026-11-10T08:00:00Z", updated_at: "2026-11-10T08:00:00Z", sort_order: 0 }));
const categories = [{ category_id: "category", name: "日常项目", category_kind: "project" }];
const previous = {};
// Each scenario starts after the previous scenario's in-memory previews expire.
let scenarioTime = Date.now();
beforeEach(t => {
  scenarioTime += 60_000;
  t.mock.method(Date, "now", () => scenarioTime);
});
before(() => {
  for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) previous[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  const window = Object.assign(new EventTarget(), { innerWidth: 1200, innerHeight: 900, setTimeout, clearTimeout });
  const document = Object.assign(new EventTarget(), { body: {} });
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
});
after(async () => {
  for (const [key, descriptor] of Object.entries(previous)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  }
  await vite.close();
});
const createNodeMock = () => ({ style: {}, clientHeight: 0, scrollHeight: 0, scrollTop: 0,
  focus() {}, closest() { return null; }, contains() { return false; },
  getBoundingClientRect: () => ({ left: 20, top: 300, height: 20, width: 200 }),
  addEventListener() {}, removeEventListener() {} });

function transfer() {
  const values = new Map();
  return { effectAllowed: "uninitialized", dropEffect: "none", get types() { return [...values.keys()]; },
    setData: (type, value) => values.set(type, value), getData: type => values.get(type) ?? "" };
}
function event(dataTransfer) {
  return { dataTransfer, clientY: 400, preventDefault() {}, stopPropagation() {} };
}
const projectArticle = (view, id) => view.root.findAllByType("article").find(node =>
  node.findByProps({ className: "catalog-list-entry__name" }).children.join("") === `项目 ${id}`);

async function listHarness(failSave = false, onSelectSession, selectProject = () => true) {
  const saves = [], selections = [], previews = [];
  let view, current, selectFromElsewhere;
  function Harness() {
    const [items, setItems] = React.useState(projects);
    const [selectedProjectId, setSelectedProjectId] = React.useState("b");
    const [selectedSessionId, setSelectedSessionId] = React.useState(null);
    selectFromElsewhere = (id, sessionId = null) => {
      setSelectedProjectId(id);
      setSelectedSessionId(sessionId);
    };
    current = items.map(item => item.project_id);
    const reorder = ids => setItems(old => ids.map(id => old.find(item => item.project_id === id)));
    const catalog = {
      categories, items, selectedCategoryProjects: items, selectedCategoryId: "category",
      selectedProjectId, selectedSessionId, state: "ready", error: null,
      selectProject: async id => {
        selections.push(id);
        if (await selectProject(id) === false) return false;
        selectFromElsewhere(id);
        return true;
      }, expandProject: id => selections.push(id),
      previewProjectOrder: ids => { previews.push(ids.slice()); reorder(ids); },
      persistProjectOrder: async ids => { saves.push(ids); if (failSave) throw new Error("保存失败"); reorder(ids); },
      getReorderedProjectIds: (source, target, position) => {
        const ids = items.map(item => item.project_id).filter(id => id !== source);
        ids.splice(ids.indexOf(target) + (position === "after" ? 1 : 0), 0, source); return ids;
      },
    };
    return React.createElement(ProjectListPanel, { projectCatalog: catalog, searchKeyword: "", onSelectSession });
  }
  await act(async () => { view = create(React.createElement(Harness), { createNodeMock }); });
  return { view, saves, selections, previews, order: () => current, selectFromElsewhere,
    close: () => act(async () => { view.unmount(); }) };
}

test("再次单击当前项目只收起，取消切换和多选不触发展开", async t => {
  const reads = [];
  t.mock.method(globalThis, "fetch", async url => {
    reads.push(String(url));
    return Response.json({ project: projects[0], sessions: [], session_relations: [] });
  });
  const list = await listHarness(false, undefined, async id => id !== "c");
  const buttons = id => projectArticle(list.view, id).findAllByType("button");
  const click = (id, modifiers = {}) => act(async () => buttons(id)[0].props.onClick({ detail: 1, ...modifiers }));
  const expanded = id => buttons(id).at(-1).props["aria-expanded"];
  try {
    await click("a");
    assert.equal(expanded("a"), true);
    await click("a");
    assert.equal(expanded("a"), false);
    assert.equal(reads.length, 1);
    await click("c");
    await click("b", { ctrlKey: true });
    assert.equal(expanded("c"), false);
    assert.equal(expanded("b"), false);
    assert.equal(expanded("a"), false);
    assert.deepEqual(list.selections, ["a", "c"]);
  } finally { await list.close(); }
});

test("只收回自动展开的项目；手动展开跨切换、列表重挂载保留，手动收起后移出缓存", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const project = projects.find(item => String(url).endsWith(`/${item.project_id}/overview`));
    return Response.json({ project, sessions: [], session_relations: [] });
  });
  let list = await listHarness();
  const buttons = id => projectArticle(list.view, id).findAllByType("button");
  const choose = id => act(async () => buttons(id)[0].props.onClick({ detail: 1 }));
  const toggle = id => act(async () => buttons(id).at(-1).props.onClick());
  const open = () => projects.map(p => p.project_id).filter(id => buttons(id).at(-1).props["aria-expanded"]);
  try {
    await choose("a");
    await toggle("c");
    await choose("b");
    assert.deepEqual(open(), ["b", "c"]);
    await choose("c");
    assert.deepEqual(open(), ["b"]);
    assert.deepEqual(list.selections, ["a", "b"], "单击已展开的非当前项目只收起");
    await toggle("c");
    await choose("a");
    await act(async () => list.selectFromElsewhere("b"));
    assert.deepEqual(open(), ["c"]);
    await list.close();
    list = await listHarness();
    assert.deepEqual(open(), ["c"]);
    await toggle("c");
    await list.close();
    list = await listHarness();
    assert.deepEqual(open(), []);
  } finally { await list.close(); }
});

test("展开非当前项目及其会话层级只读总览，点击子会话才请求切换", async t => {
  const reads = [], selected = [];
  t.mock.method(globalThis, "fetch", async url => {
    reads.push(String(url));
    const sessions = ["parent", "child"].map((id, i) => ({
      session_id: id, title: id, sequence_number: i + 1, runtime_status: "idle",
      usage: { total_tokens: 0 },
    }));
    return Response.json({ project: projects[0], sessions, session_relations: [
      { session_id: "parent", branch_id: "p", relation_kind: "root", child_folders: [{folder_id: "f", name: "翻译"}], deleted_at: null },
      { session_id: "child", branch_id: "c", parent_branch_id: "p", parent_session_id: "parent", relation_kind: "child", folder_id: "f", deleted_at: null },
    ] });
  });
  const list = await listHarness(false, async (...args) => { selected.push(args); return true; });
  try {
    const projectArrow = () => projectArticle(list.view, "a").findAllByType("button").at(-1);
    const sessionArrow = () => list.view.root.findByProps({ className: "project-category-overview__session-toggle" });
    assert.deepEqual(reads, []);
    await act(async () => projectArrow().props.onClick());
    assert.equal(projectArrow().props["aria-expanded"], true);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /\/api\/projects\/a\/overview$/);
    await act(async () => sessionArrow().props.onClick());
    assert.equal(sessionArrow().props["aria-expanded"], true);
    const group = list.view.root.findAllByType("button").find(button =>
      button.findAllByProps({ children: "projectOverview.card.childSessionGroup" }).length > 0);
    await act(async () => group.props.onClick());
    const folder = list.view.root.findAllByType("button").find(button =>
      button.findAllByProps({ children: "翻译" }).length > 0);
    await act(async () => folder.props.onClick());
    assert.deepEqual(selected, []);
    assert.deepEqual(list.selections, []);
    const child = list.view.root.findAllByType("button").find(button =>
      button.findAllByProps({ className: "project-category-overview__session-title-text", children: "child" }).length > 0);
    await act(async () => child.props.onClick());
    assert.deepEqual(selected, [["a", "child"]]);
    await act(async () => projectArrow().props.onClick());
    assert.equal(projectArrow().props["aria-expanded"], false);
    assert.equal(list.view.root.findAllByProps({ className: "project-category-overview__session-toggle" }).length, 0);
    assert.deepEqual(list.selections, []);
  } finally { await list.close(); }
});

test("总览切到子会话时，接管悬浮预加载并展开选中路径，等待期间没有加载文字", async t => {
  const reads = [];
  let finish;
  t.mock.method(globalThis, "fetch", async url => {
    const project = projects.find(item => String(url).endsWith(`/${item.project_id}/overview`));
    reads.push(project.project_id);
    if (project.project_id !== "b") return Response.json({ project, sessions: [], session_relations: [] });
    await new Promise(resolve => { finish = resolve; });
    return Response.json({ project, sessions: ["parent", "child"].map((id, index) => ({
      session_id: id, title: id, sequence_number: index + 1, runtime_status: "idle", usage: {},
    })), session_relations: [
      { session_id: "parent", relation_kind: "root", child_folders: [{folder_id: "f", name: "翻译"}], deleted_at: null },
      { session_id: "child", parent_session_id: "parent", relation_kind: "child", folder_id: "f", deleted_at: null },
    ] });
  });
  const list = await listHarness();
  const article = id => projectArticle(list.view, id);
  const arrow = id => article(id).findAllByType("button").at(-1);
  try {
    await act(async () => article("a").findAllByType("button")[0].props.onClick({ detail: 1 }));
    await act(async () => arrow("c").props.onClick());
    await act(async () => { article("b").props.onPointerEnter(); article("b").props.onFocusCapture(); });
    await act(async () => list.selectFromElsewhere("b", "child"));
    assert.deepEqual(projects.map(p => arrow(p.project_id).props["aria-expanded"]), [false, true, true]);
    assert.equal(list.view.root.findAllByProps({ children: "projectOverview.loadingAria" }).length, 0);
    await act(async () => finish());
    const active = list.view.root.findByProps({ "aria-current": "true" });
    assert.equal(active.findByProps({ className: "project-category-overview__session-title-text" }).children.join(""), "child");
    const parentRow = list.view.root.findAllByType("div").find(row =>
      row.props.className?.split(" ").includes("project-category-overview__session") &&
      row.findAllByProps({ className: "project-category-overview__session-title-text", children: "parent" }).length);
    assert.equal(parentRow.findByProps({ className: "project-category-overview__session-toggle" }).props["aria-expanded"], true);
    assert.match(active.parent.props.className, /session--nested/);
    assert.deepEqual(reads, ["a", "c", "b"]);
  } finally {
    await act(async () => arrow("c").props.onClick());
    await list.close();
  }
});

test("经过其他项目再拖进会话，只添加引用，顺序恢复且不切换项目", async () => {
  const list = await listHarness();
  try {
    const data = transfer();
    await act(async () => { projectArticle(list.view, "a").props.onDragStart(event(data)); });
    assert.equal(data.effectAllowed, "copyMove");
    assert.equal(data.getData("text/plain"), "");
    await act(async () => { projectArticle(list.view, "b").props.onDragOver(event(data)); });
    assert.deepEqual(list.order(), ["b", "a", "c"]);
    const references = [];
    const input = { projectId: "b", onReferenceExternalPath: value => references.push(value),
      onDropProjectFile: () => assert.fail("跨项目引用不能误走当前项目文件入口") };
    assert.equal(drop.hasChatComposerReferenceDrag(event(data), input), true);
    assert.equal(drop.handleChatComposerReferenceDrop(event(data), input), true);
    data.dropEffect = "copy";
    await act(async () => { projectArticle(list.view, "a").props.onDragEnd(event(data)); });
    assert.deepEqual(references, [{ kind: "folder", name: "项目 a（Tiance 项目）", path: "C:/工作区/a" }]);
    assert.deepEqual(list.order(), ["a", "b", "c"]);
    assert.deepEqual(list.saves, []);
    assert.deepEqual(list.selections, []);
  } finally { await list.close(); }
});

test("只有在原列表内落下才保存，随后取消拖拽也不会沿用上次落点", async () => {
  const list = await listHarness();
  try {
    const data = transfer();
    await act(async () => { projectArticle(list.view, "a").props.onDragStart(event(data)); });
    await act(async () => { projectArticle(list.view, "b").props.onDragOver(event(data)); });
    await act(async () => { list.view.root.findByType("nav").props.onDrop(event(data)); });
    await act(async () => { projectArticle(list.view, "a").props.onDragEnd(event(data)); });
    assert.deepEqual(list.saves, [["b", "a", "c"]]);
    assert.deepEqual(list.order(), ["b", "a", "c"]);
    await act(async () => { projectArticle(list.view, "b").props.onDragStart(event(data)); });
    await act(async () => { projectArticle(list.view, "c").props.onDragOver(event(data)); });
    // Even if the last drag-over advertised "move", Escape has no list drop.
    data.dropEffect = "move";
    await act(async () => { projectArticle(list.view, "b").props.onDragEnd(event(data)); });
    assert.deepEqual(list.order(), ["b", "a", "c"]);
    assert.equal(list.saves.length, 1);
  } finally { await list.close(); }
});

test("列表排序保存失败恢复原顺序并显示错误", async () => {
  const list = await listHarness(true);
  try {
    const data = transfer();
    await act(async () => { projectArticle(list.view, "a").props.onDragStart(event(data)); });
    await act(async () => { projectArticle(list.view, "b").props.onDragOver(event(data)); });
    await act(async () => { list.view.root.findByType("nav").props.onDrop(event(data)); });
    await act(async () => { projectArticle(list.view, "a").props.onDragEnd(event(data)); });
    assert.deepEqual(list.order(), ["a", "b", "c"]);
    assert.equal(list.view.root.findByProps({ role: "alert" }).children.join(""), "保存失败");
  } finally { await list.close(); }
});

test("添加项目默认定位当前集和分类，切换集后同名分类和项目独立筛选", async () => {
  const knowledge = { ...projects[0], project_id: "note", project_kind: "knowledge",
    category_id: "notes", name: "资料", root_path: "C:\\工作区\\资料" };
  const catalog = {
    categories: [...categories,
      { category_id: "empty", name: "档案", category_kind: "knowledge" },
      { category_id: "notes", name: categories[0].name, category_kind: "knowledge" }],
    projects: [...projects, knowledge], isLoading: false, error: null,
  };
  let view;
  try {
    await act(async () => {
      view = create(React.createElement(ChatComposerAddMenu, { isOpen: true, panelContainer: document.body,
        onOpenChange() {}, onSelectFiles: async () => {}, projectId: "note", projectCatalog: catalog }), { createNodeMock });
    });
    await act(async () => { view.root.findAllByProps({ role: "tab" })[2].props.onClick(); });
    const selector = label => view.root.findByProps({ ariaLabel: label }).props;
    const change = (label, value) => act(async () => { selector(label).onChange(value); });
    const categoryIds = () => selector("项目分类").options.map(option => option.value);
    const listed = () => view.root.findByProps({ role: "tabpanel" }).findAllByType("button").map(node => node.props.title);

    assert.equal(selector("选择集").value, "knowledge");
    assert.deepEqual(categoryIds(), ["empty", "notes"]);
    assert.equal(selector("项目分类").value, "notes");
    assert.deepEqual(listed(), [knowledge.root_path]);
    await change("项目分类", "empty");
    assert.equal(view.root.findByProps({ role: "status" }).children.join(""), "此分类暂无项目");
    await change("选择集", "project");
    assert.deepEqual(categoryIds(), ["category"]);
    assert.deepEqual(listed(), projects.map(project => project.root_path));
    await change("选择集", "theme");
    assert.equal(selector("项目分类").disabled, true);
    assert.deepEqual(listed(), []);
    assert.equal(view.root.findByProps({ role: "status" }).children.join(""), "此集暂无分类");
    await change("选择集", "knowledge");
    assert.equal(selector("项目分类").value, "notes");
    assert.deepEqual(listed(), [knowledge.root_path]);
  } finally { if (view) await act(async () => { view.unmount(); }); }
});

test("加号与拖入得到相同引用，并由已有引用状态统一去重", async () => {
  let view, editor;
  const calls = [];
  function Harness() {
    editor = useWorkspaceEditorReferences({ projectId: "b", sessionId: "session", documentTabs: {} });
    return React.createElement(ChatComposerAddMenu, { isOpen: true, panelContainer: document.body, onOpenChange() {}, onSelectFiles: async () => {},
      projectId: "b", projectCatalog: { categories, projects, isLoading: false, error: null },
      onReferenceExternalPath: value => { calls.push(value); editor.handleReferenceExternalPath(value); } });
  }
  try {
    await act(async () => { view = create(React.createElement(Harness), { createNodeMock }); });
    await act(async () => { view.root.findAllByProps({ role: "tab" })[2].props.onClick(); });
    await act(async () => { view.root.findByProps({ title: projects[0].root_path }).props.onClick(); });
    const data = transfer(); data.setData(drag.PROJECT_DRAG_MIME_TYPE, drag.serializeProjectDragData(projects[0]));
    await act(async () => { assert.equal(drop.handleChatComposerReferenceDrop(event(data), {
      onReferenceExternalPath: value => { calls.push(value); editor.handleReferenceExternalPath(value); },
    }), true); });
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(editor.references.length, 1);
    assert.equal(editor.references[0].reference.source, "external_path");
    assert.equal(editor.references[0].reference.fileName, "项目 a（Tiance 项目）");
  } finally { if (view) await act(async () => { view.unmount(); }); }
});

test("拒绝普通文本、非法拖拽数据和相对路径，无可用会话入口时不接受项目拖入", () => {
  const data = transfer(), calls = [];
  const input = { onReferenceExternalPath: value => calls.push(value) };
  data.setData("text/plain", "a");
  assert.equal(drop.hasChatComposerReferenceDrag(event(data), input), false);
  assert.equal(drop.handleChatComposerReferenceDrop(event(data), input), false);
  for (const value of ["bad json", "[]", "{}", JSON.stringify({ ...projects[0], root_path: "relative/path" })]) {
    data.setData(drag.PROJECT_DRAG_MIME_TYPE, value);
    assert.equal(drop.handleChatComposerReferenceDrop(event(data), input), false);
  }
  data.setData(drag.PROJECT_DRAG_MIME_TYPE, drag.serializeProjectDragData(projects[0]));
  assert.equal(drop.hasChatComposerReferenceDrag(event(data), {}), false);
  assert.equal(drop.handleChatComposerReferenceDrop(event(data), {}), false);
  assert.deepEqual(calls, []);
});

test("看板返回的会话树能直接在左栏展开，过期时保留列表直到刷新返回", async t => {
  const reads = [];
  const makeProject = title => ({ project: projects[1], active_count: 0, idle_count: 1, error_count: 0,
    sessions: [{ session_id: "via-board", title, runtime_status: "idle", usage: {} }], session_relations: [] });
  let tick = Date.now(), release;
  t.mock.method(Date, "now", () => tick);
  t.mock.method(globalThis, "fetch", async url => {
    reads.push(String(url));
    if (String(url).includes("/categories/")) return Response.json({ projects: [makeProject("Board")] });
    await new Promise(resolve => { release = resolve; });
    return Response.json(makeProject("Updated"));
  });
  function Board() {
    useProjectCategoryOverview({ categoryId: "category", orderedProjects: projects, refreshKey: "" });
    return null;
  }
  let board, list;
  try {
    await act(async () => { board = create(React.createElement(Board)); });
    await act(async () => { board.unmount(); });
    list = await listHarness();
    const toggle = () => act(async () => projectArticle(list.view, "b").findAllByType("button").at(-1).props.onClick());
    const titles = () => list.view.root.findAllByProps({ className: "project-category-overview__session-title-text" }).map(n => n.children.join(""));
    prefetchProjectOverview("b");
    await toggle();
    assert.ok(titles().includes("Board"));
    assert.equal(reads.length, 1);
    await toggle();
    tick += 12_000;
    await toggle();
    assert.ok(titles().includes("Board"));
    assert.equal(reads.length, 2);
    await act(async () => { release(); });
    assert.ok(titles().includes("Updated"));
    await toggle();
  } finally { if (list) await list.close(); }
});
