import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/features/file-workspace/model/fileWorkspaceBrowserTreeModel.ts", import.meta.url), "utf8");
const tree = {};
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
runInThisContext("(function(require, exports) {" + code + "\n})")(() => ({}), tree);

const folder = name => ({ name, path: name, kind: "folder", children: [] });
const names = list => list.map(node => node.name);
const folders = [".git", ".Tiance", "1_自建", "01_副本", "2_资料", "10_平台", "19_规划", "20_采购"];
const files = ["1.txt", "报告2-3.txt", "报告2-10.txt", "报告10-1.txt",
  "报告9007199254740992.txt", "报告9007199254740993.txt"];

test("directory and nested search results sort by complete numbers, folders first", () => {
  const entries = files.map(name => ({ ...folder(name), kind: "file" })).reverse();
  const root = tree.mapFileWorkspaceNodes([...entries, ...folders.map(folder).reverse()]);
  assert.deepEqual(names(root), [...folders, ...files]);
  const [parent] = tree.mapFileWorkspaceNodes([{ ...folder("A"), children: entries }]);
  assert.deepEqual(names(parent.children), files);
});

test("create, rename and external changes retain the same order", () => {
  const node = name => tree.mapFileWorkspaceNode(folder(name));
  let nodes = tree.mapFileWorkspaceNodes(["10_x", "1_x"].map(folder));
  nodes = tree.insertNode(nodes, null, node("3_x"));
  nodes = tree.upsertNode(nodes, node("20_x"));
  nodes = tree.replaceNode(nodes, "3_x", node("2_x"));
  assert.deepEqual(names(nodes), ["1_x", "2_x", "10_x", "20_x"]);
});
