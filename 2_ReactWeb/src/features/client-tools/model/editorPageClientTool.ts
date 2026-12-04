import { getProjectFileContent } from "../../../services/project/getProjectFileContent";
import { prepareEditorWebPage, readEditorDownloads, runEditorPageStep, type OpenEditorWebPage } from "../../../shared/desktop/editorBrowser";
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
      const downloadBaseline = steps.some(step => step.op === "wait_download") ? await readEditorDownloads() : [];
      const downloadKeys = new Set(downloadBaseline.map(item => `${item.path}|${item.completedAt}`));
      for (const step of steps) {
        if (step.op === "read_downloads") {
          results.push({ ok: true, downloads: await readEditorDownloads(), attribution: "shared_browser_profile" });
          continue;
        }
        if (step.op === "wait_download") {
          const timeoutMs = typeof step.timeout_ms === "number" && Number.isSafeInteger(step.timeout_ms)
            ? Math.max(250, Math.min(120000, step.timeout_ms)) : 30000;
          const pollMs = typeof step.poll_interval_ms === "number" && Number.isSafeInteger(step.poll_interval_ms)
            ? Math.max(50, Math.min(1000, step.poll_interval_ms)) : 250;
          const expectedName = typeof step.expected_name === "string" ? step.expected_name.trim().toLowerCase() : "";
          const deadline = Date.now() + timeoutMs;
          let downloadResult: unknown = null;
          while (Date.now() < deadline) {
            signal.throwIfAborted();
            const currentDownloads = await readEditorDownloads();
            const candidates = currentDownloads.filter(item => !downloadKeys.has(`${item.path}|${item.completedAt}`));
            const matches = expectedName
              ? candidates.filter(item => item.name.toLowerCase().includes(expectedName))
              : candidates;
            if (matches.length) {
              downloadResult = {
                ok: true,
                downloads: matches,
                attribution: "shared_browser_profile",
                target_name_matched: Boolean(expectedName),
              };
              break;
            }
            await new Promise(resolve => setTimeout(resolve, pollMs));
          }
          if (!downloadResult) {
            return { ok: false, error: "点击已完成，但在等待期限内没有观察到新下载记录。请检查下载记录，不要重复点击。",
              content: { action, tab_id: tabId, results, failed_step: results.length + 1,
                code: "DOWNLOAD_NOT_OBSERVED", action_dispatched: true } };
          }
          results.push(downloadResult);
          continue;
        }
        const checking = step.op === "check";
        const requestedTimeout = typeof step.timeout_ms === "number" && Number.isSafeInteger(step.timeout_ms)
          ? Math.max(250, Math.min(120000, step.timeout_ms))
          : (checking ? 8000 : 6000);
        const deadline = Date.now() + requestedTimeout;
        const pollInterval = typeof step.poll_interval_ms === "number" && Number.isSafeInteger(step.poll_interval_ms)
          ? Math.max(50, Math.min(1000, step.poll_interval_ms))
          : (checking ? 250 : 150);
        const retryCodes = checking
          ? ["PAGE_NOT_READY", "TAB_COVERED", "PAGE_CHANGED", "PAGE_INTERRUPTED", "CONDITION_PENDING"]
          : ["PAGE_NOT_READY", "TAB_COVERED"];
        let result = await runEditorPageStep(targetId, step);
        // Only read-only probes are polled. A dispatched action is never replayed.
        while (!result.ok && retryCodes.includes(result.code ?? "") && Date.now() < deadline) {
          signal.throwIfAborted();
          await new Promise(resolve => setTimeout(resolve, pollInterval));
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
