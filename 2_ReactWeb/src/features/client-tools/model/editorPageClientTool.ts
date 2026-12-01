import { getProjectFileContent } from "../../../services/project/getProjectFileContent";
import { prepareEditorWebPage, runEditorPageStep, type OpenEditorWebPage } from "../../../shared/desktop/editorBrowser";
import type { ClientToolRegistration } from "./clientToolBridge";
import { clientToolFailure, clientToolSuccess, isJsonRecord, parseClientToolArguments, readRequiredString } from "./conversationClientToolValues";

type Args = Record<string, unknown>;
const busyTabs = new Set<string>();

// Each installed tool owns its vocabulary and recipes. Bindings copy argument values as data.
export function resolvePageRecipe(document: unknown, action: string, args: Args): Args[] {
  if (!isJsonRecord(document) || document.version !== 1 || !isJsonRecord(document.actions) ||
      !Object.hasOwn(document.actions, action)) throw new Error("工具包没有定义这个网页操作。");
  const steps = document.actions[action];
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 8) throw new Error("网页操作须包含 1 至 8 步。");
  return steps.map(step => {
    if (!isJsonRecord(step) || typeof step.op !== "string" || (step.bind !== undefined && !isJsonRecord(step.bind)))
      throw new Error("网页工具包的动作定义无效。");
    if (step.defaults !== undefined && !isJsonRecord(step.defaults)) throw new Error("网页动作的默认参数无效。");
    const bindings: [string, unknown][] = [];
    for (const [key, source] of Object.entries(step.bind ?? {})) {
      if (key === "op" || typeof source !== "string") throw new Error("网页动作的参数绑定无效。");
      if (Object.hasOwn(args, source)) bindings.push([key, args[source]]);
    }
    return { ...step.defaults, ...Object.fromEntries(bindings), op: step.op };
  });
}

export function createEditorPageClientToolRegistration(
  findOpenPage: (projectId: string, tabId: string) => OpenEditorWebPage | null,
  restoreBackgroundPage: (projectId: string, tabId: string, signal: AbortSignal) => Promise<void>,
  version = 2,
): ClientToolRegistration {
  return { capability: { name: "editor.web.page", version }, async execute(request, { signal }) {
    const results: unknown[] = [];
    let locked = "";
    try {
      const args = parseClientToolArguments(request.arguments);
      const tabId = readRequiredString(args, "tab_id");
      const project = readRequiredString(request, "project_id");
      const tool = readRequiredString(request, "tool_project_id");
      const action = readRequiredString(args, "action");
      function target() {
        signal.throwIfAborted();
        const tab = findOpenPage(project, tabId);
        if (!tab) throw new Error("此窗口中没有调用方项目的这个已打开网页，标签可能已关闭。");
        return tab;
      }
      if (!findOpenPage(project, tabId)) await restoreBackgroundPage(project, tabId, signal);
      const id = target().id;
      if (busyTabs.has(id)) throw new Error("此标签正在执行另一项网页操作。");
      busyTabs.add(id);
      locked = id;
      const file = await getProjectFileContent(tool, "assets/browser-actions.json", { signal });
      const steps = resolvePageRecipe(JSON.parse(file.content), action, args);
      await prepareEditorWebPage(target);
      const targetId = () => target().id;
      for (const step of steps) {
        const checking = step.op === "check";
        const deadline = Date.now() + (checking ? 8000 : 4500);
        const retryCodes = checking
          ? ["PAGE_NOT_READY", "TAB_COVERED", "PAGE_CHANGED", "PAGE_INTERRUPTED", "CONDITION_PENDING"]
          : ["PAGE_NOT_READY", "TAB_COVERED"];
        let result = await runEditorPageStep(targetId, step);
        // A condition probe is read-only. A dispatched click or fill must never be replayed.
        while (!result.ok && retryCodes.includes(result.code ?? "") && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, checking ? 300 : 150));
          result = await runEditorPageStep(targetId, step);
        }
        if (result.code === "CONDITION_PENDING") result = { ok: false, code: "WAIT_TIMEOUT", error: "等待超时，尚未观察到指定条件。" };
        if (!result.ok) return { ok: false, error: result.error ?? "网页操作失败。", content: {
          action, tab_id: tabId, results, failed_step: results.length + 1, code: result.code,
        } };
        results.push(result);
      }
      return clientToolSuccess({ action, tab_id: tabId, results });
    } catch (error) {
      return clientToolFailure(error, { results, failed_step: results.length + 1 });
    } finally {
      if (locked) busyTabs.delete(locked);
    }
  } };
}
