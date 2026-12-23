import type { DocumentTab, EditorSnapshot } from "../../../entities/editor/model/editorDocument";
import { getProjectFileContent } from "../../../services/project/getProjectFileContent";
import { prepareRun, runnable, sourceDigest, type SaveTab } from "./prepareRun";

export type EditorContext = {
  tab: DocumentTab | null;
  tabs: DocumentTab[];
  editor: EditorSnapshot | null;
  save: SaveTab;
};

export function environmentKey(project: string, suffix: string) {
  return "tiance.runner:" + project + ":" + suffix;
}

export function programEnvironment(project: string, suffix: string, tools: Record<string, string[]>) {
  return localStorage.getItem(environmentKey(project, suffix)) || tools[suffix]?.[0];
}

export class MissingEnvironment extends Error {
  constructor(readonly suffix: string) {
    super("未检测到运行环境，请在编辑区右上角选择可执行文件。");
  }
}

function pathKey(path: string) {
  return path.replaceAll("\\", "/").toLowerCase();
}

export async function projectProgram(project: string, path: string, getEditor: () => EditorContext,
  tools: Record<string, string[]>, signal?: AbortSignal) {
  const suffix = path.toLowerCase().match(/\.(py|c)$/)?.[0];
  if (!suffix || /[:\0]/.test(path) || path.split(/[/\\]/).some(s => !s || s === "." || s === "..")) {
    throw new Error("请指定项目内 .py 或 .c 源文件的相对路径。");
  }
  const executable = programEnvironment(project, suffix, tools);
  if (!executable) throw new MissingEnvironment(suffix);
  const current = getEditor();
  const matches = (tab: DocumentTab | null) =>
    !!tab && runnable(tab, project) && pathKey(tab.projectFilePath!) === pathKey(path);
  if (current.tab && matches(current.tab)) {
    return prepareRun(project, current.tab, current.editor, current.save, executable);
  }
  const open = current.tabs.find(matches);
  if (open) {
    // An inactive editor has already committed its document to the tab model on blur.
    return prepareRun(project, open, { tabId: open.id, read: () => open.content }, current.save, executable);
  }
  const disk = await getProjectFileContent(project, path, { signal });
  if (disk.project_id !== project || pathKey(disk.path) !== pathKey(path)) throw new Error("文件身份不匹配。");
  const digest = await sourceDigest(disk.content);
  if (getEditor().tabs.some(matches)) throw new Error("准备运行期间文件已在编辑器打开，请确认内容后重试。");
  return { path, executable, digest };
}
