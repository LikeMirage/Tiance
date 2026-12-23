import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const vite = await createServer({
  appType: "custom",
  logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true },
  plugins: [{
    name: "session-tree-test-translations",
    enforce: "pre",
    transform(_code, id) {
      if (id.replaceAll("\\", "/").endsWith("/src/shared/i18n/index.ts")) {
        return "export const useI18n = () => ({ t: key => key });";
      }
    },
  }],
});
const {
  buildProjectOverviewSessionTree,
  collectSessionAncestorIds,
} = await vite.ssrLoadModule(
  "/src/features/project-category-overview/model/projectOverviewSessionTree.ts",
);
const { buildConversationSessionTree } = await vite.ssrLoadModule(
  "/src/entities/llm-chat/model/conversationSessionTree.ts",
);
const { SessionDisplayTitle } = await vite.ssrLoadModule(
  "/src/features/ai-panel/ui/SessionDisplayTitle.tsx",
);
const { ProjectOverviewSessionTreeList } = await vite.ssrLoadModule(
  "/src/features/project-category-overview/ui/ProjectOverviewSessionTree.tsx",
);

after(async () => {
  await vite.close();
});

test("项目卡片按明确关系类型构造任意深度层级", () => {
  const sessions = [
    session("ai-grandchild", 4),
    session("ai-child", 3),
    session("branch-child", 2),
    session("root", 1),
  ];
  const relations = [
    relation("node-root", "root", null, null, "root", "user", "empty"),
    relation(
      "node-branch",
      "branch-child",
      "node-root",
      "root",
      "fork",
      "ai",
      "fork",
    ),
    relation(
      "node-ai",
      "ai-child",
      "node-root",
      "root",
      "child",
      "user",
      "empty",
    ),
    relation(
      "node-ai-grandchild",
      "ai-grandchild",
      "node-ai",
      "ai-child",
      "child",
      "ai",
      "empty",
    ),
  ];

  const tree = buildProjectOverviewSessionTree(sessions, relations);

  assert.deepEqual(
    tree.roots.map((node) => node.session.session_id),
    ["root"],
  );
  assert.deepEqual(
    tree.roots[0].childrenByGroup.branch.map((node) => node.session.session_id),
    ["branch-child"],
  );
  assert.deepEqual(
    tree.roots[0].childrenByGroup.child.map((node) => node.session.session_id),
    ["ai-child"],
  );
  assert.deepEqual(
    tree.roots[0].childrenByGroup.child[0].childrenByGroup.child.map(
      (node) => node.session.session_id,
    ),
    ["ai-grandchild"],
  );
  assert.deepEqual(
    collectSessionAncestorIds(
      "ai-grandchild",
      tree.parentSessionIdBySession,
    ),
    ["ai-child", "root"],
  );
});

test("删除中间会话后仍沿明确父会话关系连接最近存活祖先", () => {
  const sessions = [
    session("root", 1),
    session("grandchild", 3),
  ];
  const relations = [
    relation("node-root", "root", null, null, "root", "user", "empty"),
    {
      ...relation(
        "node-deleted",
        "deleted-child",
        "node-root",
        "root",
        "child",
        "ai",
        "empty",
      ),
      deleted_at: "2026-07-28T01:00:00Z",
    },
    relation(
      "node-grandchild",
      "grandchild",
      "node-deleted",
      "deleted-child",
      "child",
      "ai",
      "empty",
    ),
  ];

  const tree = buildProjectOverviewSessionTree(sessions, relations);

  assert.deepEqual(
    tree.roots[0].childrenByGroup.child.map((node) => node.session.session_id),
    ["grandchild"],
  );
});

test("功能会话按明确功能类型归入独立分类", () => {
  const sessions = [
    session("root", 1),
    session("naming", 2),
    session("compaction", 3),
    session("project-memory", 4),
    session("global-memory", 5),
  ];
  const relations = [
    relation("node-root", "root", null, null, "root", "user", "empty"),
    {
      ...relation(
        "node-naming",
        "naming",
        "node-root",
        "root",
        "functional",
        "system",
        "copy",
      ),
      function_type: "automatic_naming",
    },
    {
      ...relation(
        "node-compaction",
        "compaction",
        "node-root",
        "root",
        "functional",
        "system",
        "copy",
      ),
      function_type: "memory_compaction",
    },
    {
      ...relation(
        "node-project-memory",
        "project-memory",
        "node-root",
        "root",
        "functional",
        "system",
        "copy",
      ),
      function_type: "project_memory_management",
    },
    {
      ...relation(
        "node-global-memory",
        "global-memory",
        "node-root",
        "root",
        "functional",
        "system",
        "copy",
      ),
      function_type: "global_memory_management",
    },
  ];

  const tree = buildProjectOverviewSessionTree(sessions, relations);
  const root = tree.roots[0];

  assert.deepEqual(
    root.childrenByGroup.automaticNaming.map((node) => node.session.session_id),
    ["naming"],
  );
  assert.deepEqual(
    root.childrenByGroup.memoryCompaction.map((node) => node.session.session_id),
    ["compaction"],
  );
  assert.deepEqual(
    root.childrenByGroup.projectMemoryManagement.map(
      (node) => node.session.session_id,
    ),
    ["project-memory"],
  );
  assert.deepEqual(
    root.childrenByGroup.globalMemoryManagement.map(
      (node) => node.session.session_id,
    ),
    ["global-memory"],
  );
});

function groupedFixture() {
  const sessions = [session("old-root", 1), session("new-root", 115)];
  const relations = [
    relation("node-old-root", "old-root", null, null, "root", "user", "empty"),
    relation("node-new-root", "new-root", null, null, "root", "user", "empty"),
  ];
  const add = (id, parent, sequence, kind, functionType = null) => {
    sessions.push(session(id, sequence));
    relations.push({ ...relation(`node-${id}`, id, `node-${parent}`, parent, kind, "system", "empty"),
      function_type: functionType, sibling_index: sequence });
  };
  for (const [index, type] of ["automatic_naming", "memory_compaction", "project_memory_management", "global_memory_management"].entries()) {
    add(`${type}-old`, "old-root", 10 + index * 10, "functional", type);
    add(`${type}-new`, "old-root", 11 + index * 10, "functional", type);
  }
  add("fork-old", "old-root", 49, "fork");
  add("fork-new", "old-root", 107, "fork");
  add("child-old", "old-root", 52, "child");
  add("child-new", "old-root", 53, "child");
  add("other-compaction", "new-root", 116, "functional", "memory_compaction");
  add("deep-compaction", "child-new", 117, "functional", "memory_compaction");
  add("deeper-child", "deep-compaction", 118, "child");
  return { sessions, relations, add };
}

test("root sessions, direct children and each of the four functional categories number independently at any depth", () => {
  const { sessions, relations } = groupedFixture();
  const tree = buildConversationSessionTree([...sessions].reverse(), relations);
  const numbers = tree.displaySequenceBySession;
  assert.equal(numbers.get("old-root"), 1);
  assert.equal(numbers.get("new-root"), 2);
  for (const type of ["automatic_naming", "memory_compaction", "project_memory_management", "global_memory_management"]) {
    assert.equal(numbers.get(`${type}-old`), 1);
    assert.equal(numbers.get(`${type}-new`), 2);
  }
  assert.equal(numbers.get("fork-old"), 1);
  assert.equal(numbers.get("fork-new"), 2);
  assert.equal(numbers.get("child-old"), 1);
  assert.equal(numbers.get("child-new"), 2);
  for (const id of ["other-compaction", "deep-compaction", "deeper-child"]) assert.equal(numbers.get(id), 1);
  assert.deepEqual(tree.roots.map(node => node.session.session_id), ["new-root", "old-root"]);
});

test("adding a functional session only advances its own category, never roots or another parent's category", () => {
  const fixture = groupedFixture();
  const before = buildConversationSessionTree(fixture.sessions, fixture.relations).displaySequenceBySession;
  fixture.add("next-compaction", "old-root", 119, "functional", "memory_compaction");
  const after = buildConversationSessionTree(fixture.sessions, fixture.relations).displaySequenceBySession;
  for (const [id, number] of before) assert.equal(after.get(id), number);
  assert.equal(after.get("next-compaction"), 3);
});

test("deleting a sibling closes the gap only in that category without rewriting stored numbers or titles", () => {
  const { sessions, relations } = groupedFixture();
  const before = buildConversationSessionTree(sessions, relations).displaySequenceBySession;
  const remaining = sessions.filter(item => item.session_id !== "memory_compaction-old");
  const source = JSON.stringify({ sessions, relations });
  sessions.forEach(Object.freeze);
  relations.forEach(Object.freeze);
  const after = buildConversationSessionTree(remaining, relations).displaySequenceBySession;
  assert.equal(after.has("memory_compaction-old"), false);
  assert.equal(after.get("memory_compaction-new"), 1);
  for (const [id, number] of before) {
    if (!id.startsWith("memory_compaction-")) assert.equal(after.get(id), number);
  }
  assert.equal(JSON.stringify({ sessions, relations }), source);
});

test("pinning and display order do not renumber sessions; chronological order wins over project-wide numbers", () => {
  const { sessions, relations } = groupedFixture();
  const before = buildConversationSessionTree(sessions, relations).displaySequenceBySession;
  const shuffled = [...sessions].reverse().map(item => ({ ...item, pinned: item.session_id.endsWith("old") }));
  const after = buildConversationSessionTree(shuffled, relations).displaySequenceBySession;
  for (const [id, number] of before) assert.equal(after.get(id), number);
  const chronology = buildConversationSessionTree([
    { ...session("earlier", 900), created_at: "2026-07-28T01:00:00Z" },
    { ...session("later", 2), created_at: "2026-07-28T02:00:00Z" },
  ], []).displaySequenceBySession;
  assert.equal(chronology.get("earlier"), 1);
  assert.equal(chronology.get("later"), 2);
});

test("deleting a parent uses the same nearest visible ancestor grouping as the tree", () => {
  const { sessions, relations, add } = groupedFixture();
  add("promoted-child", "child-old", 120, "child");
  const remaining = sessions.filter(item => item.session_id !== "child-old");
  const deletedRelations = relations.map(item => item.session_id === "child-old"
    ? { ...item, deleted_at: "2026-10-30T00:00:00Z" } : item);
  const tree = buildConversationSessionTree(remaining, deletedRelations);
  assert.equal(tree.parentSessionIdBySession.get("promoted-child"), "old-root");
  assert.equal(tree.displaySequenceBySession.get("child-new"), 1);
  assert.equal(tree.displaySequenceBySession.get("promoted-child"), 2);
  assert.equal(tree.displaySequenceBySession.get("deep-compaction"), 1);
});

test("overview rows and chat title share the local number while API session data retains its original number", () => {
  const { sessions, relations } = groupedFixture();
  const tree = buildProjectOverviewSessionTree([...sessions].reverse(), relations);
  const root = sessions.find(item => item.session_id === "new-root");
  const title = renderToStaticMarkup(createElement(SessionDisplayTitle, {
    session: root, displaySequence: tree.displaySequenceBySession.get(root.session_id),
  }));
  assert.match(title, /session-title-index">2<\/span>/);
  assert.doesNotMatch(title, />115</);
  const rows = renderToStaticMarkup(createElement(ProjectOverviewSessionTreeList, {
    tree, activeSessionId: null, renamingSessionId: null,
  }));
  assert.deepEqual([...rows.matchAll(/session-sequence">(\d+)<\/span>/g)].map(match => Number(match[1])), [2, 1]);
  assert.equal(root.sequence_number, 115);
  const pending = renderToStaticMarkup(createElement(SessionDisplayTitle, { session: root, displaySequence: null }));
  assert.doesNotMatch(pending, /session-title-index/);
});

test("选中子会话后可以直接收起上级，刷新用量保留折叠状态", async t => {
  const { sessions, relations } = groupedFixture();
  const renderTree = () => createElement(ProjectOverviewSessionTreeList, {
    projectId: "project", activeSessionId: "deeper-child",
    onSelectSession: () => assert.fail("展开或收起不应切换会话"),
    tree: buildProjectOverviewSessionTree(sessions, relations),
  });
  let view;
  await act(async () => { view = create(renderTree()); });
  t.after(async () => { await act(async () => view.unmount()); });
  const parentArrow = () => view.root.findAllByType("div").find(row =>
    row.props.className?.split(" ").includes("project-category-overview__session") &&
    row.findAllByProps({ children: "old-root" }).length > 0
  ).findByProps({ className: "project-category-overview__session-toggle" });
  assert.equal(parentArrow().props["aria-expanded"], true);
  await act(async () => parentArrow().props.onClick());
  await act(async () => view.update(renderTree()));
  assert.equal(parentArrow().props["aria-expanded"], false);
});

test("子会话组可以建文件夹，文件夹只能建会话，并自动展开到新会话", async t => {
  const sessions = [session("root", 1)];
  const owner = relation("owner", "root", null, null, "root", "user", "empty");
  const relations = [owner];
  const requests = [];
  const selected = [];
  const events = [];
  const browser = new EventTarget();
  browser.location = new URL("http://localhost");
  browser.addEventListener("tiance:project-conversation-updated", e => events.push(e.detail));
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  globalThis.window = browser;
  // Early requests register the desktop startup listener on both targets.
  globalThis.document = new EventTarget();
  t.after(() => { if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument; });
  t.after(() => { if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow; });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([new URL(url).pathname, JSON.parse(options.body)]);
    return Response.json(requests.length === 1 ? { folder_id: "proof", name: "校对" } : { session_id: "child" });
  });
  const renderTree = activeSessionId => createElement(ProjectOverviewSessionTreeList, {
    projectId: "project", activeSessionId, onSelectSession: id => selected.push(id),
    tree: buildProjectOverviewSessionTree(sessions, relations),
  });
  let view;
  await act(async () => { view = create(renderTree(null)); });
  t.after(async () => { await act(async () => view.unmount()); });
  await act(async () => view.root.findByProps({ className: "project-category-overview__session-toggle" }).props.onClick());
  const action = (row, key) => row.findByProps({ "aria-label": "projectOverview.card." + key });
  assert.equal(view.root.findAllByProps({ "aria-label": "projectOverview.card.newChildSession" }).length, 0);
  await act(async () => action(view.root, "newChildFolder").props.onClick());
  assert.equal(view.root.findAllByType("input").length, 0);
  assert.deepEqual(requests[0], ["/api/projects/project/conversations/root/child-folders", {}]);
  assert.deepEqual(selected, []);
  assert.equal(events[0].kind, "structure");
  owner.child_folders = [{ folder_id: "proof", name: "校对" }];
  await act(async () => view.update(renderTree(null)));
  const folderRow = () => view.root.findAllByProps({ className: "child-session-directory__row" })
    .find(row => row.findAllByProps({ children: "校对" }).length);
  assert.equal(folderRow().findAllByProps({ "aria-label": "projectOverview.card.newChildFolder" }).length, 0);
  await act(async () => action(folderRow(), "newChildSession").props.onClick());
  assert.deepEqual(requests[1], ["/api/projects/project/conversations", { parent_session_id: "root", folder_id: "proof" }]);
  assert.deepEqual(selected, ["child"]);
  sessions.push(session("child", 2));
  relations.push({ ...relation("member", "child", "owner", "root", "child", "user", "empty"), folder_id: "proof" });
  await act(async () => view.update(renderTree("child")));
  assert.equal(folderRow().findByProps({ className: "project-category-overview__session-group" }).props["aria-expanded"], true);
  assert.equal(view.root.findAllByProps({ children: "child" }).length, 1);
});

function session(sessionId, sequenceNumber) {
  return {
    session_id: sessionId,
    sequence_number: sequenceNumber,
    title: sessionId,
    runtime_status: "idle",
    provider_id: null,
    model_id: null,
    message_count: 0,
    created_at: "2026-07-28T00:00:00Z",
    updated_at: "2026-07-28T00:00:00Z",
    pinned: false,
    usage: {},
    displayUsage: { total_tokens: 0 },
  };
}

function relation(
  branchId,
  sessionId,
  parentBranchId,
  parentSessionId,
  relationKind,
  createdBy,
  historyMode,
) {
  return {
    branch_id: branchId,
    tree_id: `tree-${sessionId}`,
    session_id: sessionId,
    parent_branch_id: parentBranchId,
    parent_session_id: parentSessionId,
    relation_kind: relationKind,
    function_type: null,
    created_by: createdBy,
    history_mode: historyMode,
    source_message_id: null,
    sibling_index: 0,
    created_at: "2026-07-28T00:00:00Z",
    deleted_at: null,
  };
}
