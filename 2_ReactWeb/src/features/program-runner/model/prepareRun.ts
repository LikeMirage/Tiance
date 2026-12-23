import type { DocumentTab, EditorSnapshot } from "../../../entities/editor/model/editorDocument";
import type { Program } from "../../../entities/terminal/model/terminal";

export type SaveTab = (id: string, content?: string) => Promise<boolean>;

export function runnable(tab: DocumentTab | null, project: string) {
  if (tab?.kind !== "text" || tab.fileSource?.kind !== "project" ||
    tab.fileSource.id !== project || tab.projectId !== project || !tab.projectFilePath) return null;
  const path = tab.projectFilePath;
  const suffix = path.toLowerCase().match(/\.(py|c)$/)?.[0];
  if (!suffix) return null;
  return { path, suffix, label: suffix === ".c" ? "编译运行" : "运行" };
}

export async function sourceDigest(text: string) {
  const input = new TextEncoder().encode(text.replace(/\r\n?/g, "\n"));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export async function prepareRun(project: string, tab: DocumentTab, editor: EditorSnapshot | null,
  save: SaveTab, executable: string): Promise<Program> {
  const file = runnable(tab, project);
  if (!file || !editor || editor.tabId !== tab.id || !tab.textContentLoaded || tab.isMissing) {
    throw new Error("当前项目文件尚未就绪或已经移除。");
  }
  if (tab.externalChange || tab.saveState === "saving" || tab.saveState === "error") {
    throw new Error("文件正在保存或存在冲突，请先处理保存状态。");
  }
  // Take an immutable snapshot before the first await, including CodeMirror's pending change.
  const content = editor.read();
  if (content !== tab.savedContent && !await save(tab.id, content)) {
    throw new Error("文件未能保存，已取消运行。");
  }
  return { path: file.path, digest: await sourceDigest(content), executable };
}
