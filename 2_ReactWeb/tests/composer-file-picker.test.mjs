import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import React, { act, createElement, useRef } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

const vite = await createServer({ appType: "custom", logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)), server: { middlewareMode: true },
  plugins: [{ name: "picker-test-environment", enforce: "pre", transform(source, id) {
    if (id.endsWith("/ServerDirectoryPicker.tsx"))
      return source.replace('import { createPortal } from "react-dom";', "const createPortal = child => child;");
    if (id.endsWith("/I18nProvider.tsx")) return "const t = key => key; export const useI18n = () => ({ t }); export const I18nProvider = () => null;";
    if (id.endsWith("/serverDirectoryBrowser.ts")) return "export const listServerDirectories = (...args) => globalThis.browsePickerDirectory(...args);";
  } }],
});
after(() => vite.close());
const { ServerDirectoryPicker } = await vite.ssrLoadModule("/src/features/server-directory-picker/ui/ServerDirectoryPicker.tsx");
const { useChatComposerReferences } = await vite.ssrLoadModule("/src/features/ai-panel/model/useChatComposerReferences.ts");

test("explorer highlights the requested file, navigates folders and opens a file in the current editor", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.document = { body: {} };
  globalThis.window = new EventTarget();
  const path = "C:/docs/notes.txt";
  const listing = { path: "C:/docs", parent_path: "C:/", roots: [], selected_path: path,
    directories: [{ name: "child", path: "C:/docs/child" }], files: [{ name: "notes.txt", path }] };
  const opened = [];
  let closed = 0, root;
  const childFile = "C:/docs/child/second.txt";
  globalThis.browsePickerDirectory = async (directory, signal, files) => {
    assert.equal(directory, "C:/docs/child");
    assert.equal(files, true);
    return { path: directory, parent_path: "C:/docs", roots: [], directories: [],
      files: [{ name: "second.txt", path: childFile }] };
  };
  try {
    await act(async () => { root = create(createElement(ServerDirectoryPicker, {
      mode: "explore", locate: async () => listing,
      onOpenFile: async file => { opened.push(file); }, onCancel: () => { closed++; },
    })); });
    assert.equal(root.root.findByProps({ title: path }).props["aria-pressed"], true);
    assert.equal(root.root.findByProps({ className: "server-directory-picker__selected-path" }).props.value, path);
    await act(async () => root.root.findByProps({ title: "C:/docs/child" }).props.onClick());
    assert.equal(root.root.findByProps({ className: "server-directory-picker__primary" }).props.disabled, true);
    await act(async () => root.root.findByProps({ title: childFile }).props.onDoubleClick());
    assert.deepEqual(opened, [childFile]);
    assert.equal(closed, 1);
  } finally {
    if (root) await act(async () => root.unmount());
    delete globalThis.browsePickerDirectory;
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("composer picks host files across directories on web, discards stale selections and uses the native desktop picker", async () => {
  const refs = [];
  const project = { name: "项目文件.md", path: "C:/project/项目文件.md" };
  const external = { name: "another.txt", path: "D:/another.txt" };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.document = { body: {} };
  globalThis.window = new EventTarget();
  globalThis.browsePickerDirectory = async (path, signal, includeFiles) => {
    assert.equal(includeFiles, true);
    assert.equal(signal.aborted, false);
    return { path, parent_path: null, directories: [], roots: [{ name: "D:", path: "D:/" }],
      files: path === "C:/project" ? [project] : [external] };
  };
  let composer, root;
  function Harness({ session }) {
    const activeSessionIdRef = useRef(session);
    activeSessionIdRef.current = session;
    composer = useChatComposerReferences({ projectId: "p", projectRootPath: "C:/project",
      activeProjectIdRef: useRef("p"), activeSessionId: session, activeSessionIdRef,
      showChatView() {}, onReferenceProjectFile: f => refs.push(f), onReferenceExternalPath: f => refs.push(f) });
    return composer.isServerFilePickerOpen && createElement(ServerDirectoryPicker, { mode: "files", initialPath: "C:/project",
      onCancel: composer.closeServerFilePicker, onSelect: composer.selectServerFiles });
  }
  try {
    await act(async () => { root = create(createElement(Harness, { session: "one" })); });
    const open = () => act(async () => composer.handleSelectExternalFiles());
    const check = () => act(async () => root.root.findByType("label").findByType("input").props.onChange());
    const confirm = () => root.root.findByProps({ className: "server-directory-picker__primary" });
    await open();
    assert.equal(confirm().props.disabled, true);
    await check();
    await act(async () => root.root.findByProps({ title: "D:/" }).props.onClick());
    await check();
    await act(async () => confirm().props.onClick());
    assert.equal(composer.isServerFilePickerOpen, false);
    assert.deepEqual(refs, [{ kind: "file", name: project.name, projectId: "p", path: project.name }, { ...external, kind: "file" }]);
    await open();
    await check();
    await act(async () => composer.closeServerFilePicker());
    assert.equal(refs.length, 2);
    await open();
    const staleConfirm = composer.selectServerFiles;
    await act(async () => root.update(createElement(Harness, { session: "two" })));
    await act(async () => staleConfirm([project]));
    assert.equal(refs.length, 2);
    assert.equal(composer.isServerFilePickerOpen, false);
    window.pywebview = { api: { select_external_files: async () => [{ ...external, kind: "file" }] } };
    await open();
    assert.equal(composer.isServerFilePickerOpen, false);
    assert.equal(refs.length, 3);
  } finally {
    if (root) await act(async () => root.unmount());
    delete globalThis.browsePickerDirectory;
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
