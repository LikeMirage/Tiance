import type { OutputFormat, Session } from "../../../entities/terminal/model/terminal";
import { selectedTerminal, type TerminalController, type ToolCaller } from "../../terminal/model/terminalController";
import type { ClientToolRegistration } from "./clientToolBridge";
import { clientToolFailure, clientToolSuccess, parseClientToolArguments, readRequiredString,
  type JsonRecord } from "./conversationClientToolValues";

export const TERMINAL_CAPABILITY = Object.freeze({ name: "terminal.manager", version: 3 });
const keys = {
  Enter: "\r", Tab: "\t", Escape: "\x1b", Backspace: "\x7f", "Ctrl+C": "\x03", "Ctrl+D": "\x04",
  ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowLeft: "\x1b[D", ArrowRight: "\x1b[C",
};
const pageFields = ["wait_ms", "limit_bytes", "format"];
const returnFields = ["return_mode", ...pageFields];
const fields: Record<string, string[]> = {
  list: [], create: returnFields, run_file: ["path", "args", ...returnFields], show: [], hide: [],
  focus: ["terminal_id"], stop: ["terminal_id"], close: ["terminal_id"], status: ["terminal_id"],
  interrupt: ["terminal_id", ...returnFields], send: ["terminal_id", "text", "enter", ...returnFields],
  send_key: ["terminal_id", "key", ...returnFields], read: ["terminal_id", "offset", ...pageFields],
};

function requestUuid(id: string) {
  if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return id.toLowerCase();
  if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error("缺少有效的前端请求身份。");
  return id.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function describe(item: Session) {
  return { terminal_id: item.id, run_id: item.run_id, title: item.title, cwd: item.cwd,
    source: item.source, commands: item.commands, step: item.step, phase: item.phase, pid: item.pid,
    exit_code: item.exit_code, total_bytes: item.size, error: item.error };
}

function inputFor(action: string, args: JsonRecord) {
  if (action === "interrupt") return keys["Ctrl+C"];
  if (action === "send_key") {
    const key = readRequiredString(args, "key");
    if (!Object.hasOwn(keys, key)) throw new Error("不支持的终端按键。");
    return keys[key as keyof typeof keys];
  }
  if (typeof args.text !== "string" || !args.text.length) throw new Error("send 需要非空 text，单独回车请用 send_key。");
  if (args.enter !== undefined && typeof args.enter !== "boolean") throw new Error("enter 必须是布尔值。");
  return args.text + (args.enter ? "\r" : "");
}

type PageOptions = { limit: number; waitMs: number; format: OutputFormat };
type Dispatch = { content: JsonRecord; page?: PageOptions & { item: Session; offset: number } };

function pageOptions(action: string, args: JsonRecord, version: number): PageOptions | undefined {
  // Older tool packages promise ack and raw VT when the caller omits options.
  const wantsOutput = version >= 3 && (action === "send" || action === "run_file");
  const { return_mode: mode = wantsOutput ? "output" : "ack", format = version >= 3 ? "plain" : "utf8-vt" } = args;
  if (mode !== "ack" && mode !== "output") throw new Error("return_mode 必须是 ack 或 output。");
  if (action !== "read" && mode === "ack") {
    if (pageFields.some(field => args[field] !== undefined)) {
      throw new Error("等待时间、格式和读取长度仅适用于 output 模式或 read 操作。");
    }
    return;
  }
  const { wait_ms = action === "read" ? 0 : 2000, limit_bytes = 8192 } = args;
  if (typeof wait_ms !== "number" || !Number.isInteger(wait_ms) || wait_ms < 0 || wait_ms > 15000) {
    throw new Error("wait_ms 必须是 0 至 15000 的整数。");
  }
  if (typeof limit_bytes !== "number" || !Number.isInteger(limit_bytes) || limit_bytes < 4 || limit_bytes > 65536) {
    throw new Error("limit_bytes 必须是 4 至 65536 的整数。");
  }
  if (format !== "plain" && format !== "utf8-vt") throw new Error("format 必须是 plain 或 utf8-vt。");
  return { waitMs: wait_ms, limit: limit_bytes, format };
}

function receipt(item: Session, options: PageOptions | undefined, kind: "created" | "sent", offset: number): Dispatch {
  const content = { ...describe(item), return_mode: options ? "output" : "ack", output_offset: offset,
    [kind]: true };
  return { content, page: options && { ...options, item, offset } };
}

async function operate(controller: TerminalController, caller: ToolCaller, action: string, args: JsonRecord,
  version: number): Promise<Dispatch> {
  if (!Object.hasOwn(fields, action)) throw new Error("未知的终端操作。");
  for (const key of Object.keys(args)) {
    if (key !== "action" && key !== "call_summary" && !fields[action].includes(key)) throw new Error("当前操作不接受参数 " + key);
  }
  const options = pageOptions(action, args, version);
  const argv = args.args;
  if (argv !== undefined && (!Array.isArray(argv) || argv.some(arg => typeof arg !== "string" || arg.includes("\0")))) {
    throw new Error("args 必须是字符串数组，参数不能包含空字符。");
  }
  const sessions = await controller.refresh(caller);
  caller.signal.throwIfAborted();
  switch (action) {
    case "list": {
      const state = controller.snapshot();
      return { content: { visible: state.visible, terminals: sessions.map(s => ({
        ...describe(s), selected: selectedTerminal(state)?.id === s.id,
      })) } };
    }
    case "create":
    case "run_file": {
      const path = action === "create" ? null : readRequiredString(args, "path");
      if (path !== null && path !== args.path) throw new Error("文件路径前后有空白，请确认目标文件。");
      const item = await controller.launch(path, caller, { args: argv });
      if (!item) throw new Error("未创建终端。");
      return receipt(item, options, "created", 0);
    }
    case "show": controller.show(); return { content: { visible: true } };
    case "hide": controller.hide(); return { content: { visible: false } };
  }

  const id = readRequiredString(args, "terminal_id");
  const item = sessions.find(s => s.id === id);
  if (!item) throw new Error("当前会话没有这个终端，请先 list。");
  switch (action) {
    case "status": return { content: describe(item) };
    case "focus": controller.select(id); return { content: { terminal_id: id, selected: true } };
    case "read": {
      const { offset } = args;
      if (!options || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error("read 需要非负整数字节位置 offset。");
      }
      return { content: { terminal_id: id, run_id: item.run_id }, page: { ...options, item, offset } };
    }
    case "stop": return { content: describe(await controller.stop(item, caller)) };
    case "close": await controller.close(item, caller); return { content: { terminal_id: id, closed: true } };
    case "send":
    case "send_key":
    case "interrupt": {
      const { state, outputOffset } = await controller.send(item, inputFor(action, args), caller);
      return receipt(state, options, "sent", outputOffset);
    }
    default: throw new Error("未知的终端操作。");
  }
}

export function createTerminalClientToolRegistration(getController: () => TerminalController | null): ClientToolRegistration {
  return {
    capability: TERMINAL_CAPABILITY, desktopOnly: true,
    async execute(request, { signal }) {
      let action = "";
      try {
        const controller = getController();
        if (!controller || !request.project_id || request.project_id !== controller.projectId) {
          throw new Error("终端项目未打开或请求的项目不匹配。");
        }
        if (!request.session_id?.trim()) throw new Error("缺少终端所属的会话身份。");
        const caller = { owner: request.session_id, requestId: requestUuid(request.request_id), signal };
        const args = parseClientToolArguments(request.arguments);
        action = readRequiredString(args, "action");
        const version = request.client_capability?.min_version;
        if (!version) throw new Error("缺少终端能力版本。");
        const { content, page } = await controller.enqueue(caller, () => operate(controller, caller, action, args, version));
        if (!page) return clientToolSuccess({ action, ...content });
        // Only serialize submissions. An output wait must not hold up interrupt, stop or another terminal.
        try {
          if (!Number.isSafeInteger(page.offset) || page.offset < 0) throw new Error("终端未提供有效的输出起点。");
          const data = await controller.read(page.item, page.offset, page.limit, caller, page.waitMs, page.format);
          if (data.offset !== page.offset || data.wait_ms !== page.waitMs || data.format !== page.format ||
              typeof data.output !== "string") {
            throw new Error("终端返回的输出范围、格式或等待参数不匹配。");
          }
          return clientToolSuccess({ action, ...content, ...data });
        } catch (error) {
          if (action === "read") throw error;
          const reason = error instanceof Error ? error.message : String(error);
          return clientToolFailure(new Error("操作已提交，读取输出失败，请用 read 续读，不要重复提交。" + reason),
            { action, ...content });
        }
      } catch (error) {
        return clientToolFailure(error, { action });
      }
    },
  };
}
