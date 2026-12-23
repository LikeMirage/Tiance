import { isFinished, type Inventory, type OutputFormat, type Session } from "../../../entities/terminal/model/terminal";
import { terminalApi } from "../../../services/terminal/api";
import { projectProgram, type EditorContext } from "../../program-runner/model/projectProgram";

export type ToolCaller = { owner: string; requestId: string; signal: AbortSignal };
type State = Inventory & {
  selected: string;
  visible: boolean;
  opened: boolean;
  busy: boolean;
  focusTicket: number;
  error: string;
};

export function selectedTerminal(state: State) {
  return state.sessions.find(s => s.id === state.selected) ?? state.sessions.at(-1);
}

// The view and the client tool operate on the same project instance. Only an
// explicit focus request may move the keyboard away from the user's editor.
export class TerminalController {
  private state: State = { tools: {}, sessions: [], selected: "", visible: false, opened: false,
    busy: false, focusTicket: 0, error: "" };
  private listeners = new Set<() => void>();
  private revision = 0;
  private activation = 0;
  private active = false;
  private pending = Promise.resolve();
  private dimensions = { cols: 100, rows: 28 };

  constructor(readonly projectId: string, private editor: () => EditorContext) {}

  snapshot = () => this.state;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  activate(active: boolean) {
    this.active = active;
    this.activation++;
    this.revision++;
  }
  // The outer dynamic executor can submit several actions concurrently. Preserve
  // arrival order even if two inventory calls would have finished out of order.
  enqueue<T>(caller: ToolCaller, operation: () => Promise<T>): Promise<T> {
    const activation = this.activation;
    const result = this.pending.then(() => {
      this.check(caller, activation);
      return operation();
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }
  private check(caller?: ToolCaller, activation = this.activation) {
    caller?.signal.throwIfAborted();
    if (!this.active || activation !== this.activation) throw new Error("终端所属项目未在当前工作区激活。");
  }
  private patch(fields: Partial<State>) {
    this.state = { ...this.state, ...fields };
    this.listeners.forEach(notify => notify());
  }
  fail = (reason: unknown) => {
    this.patch({ error: reason instanceof Error ? reason.message : String(reason), opened: true, visible: true });
  };
  size = (value: { cols: number; rows: number }) => { this.dimensions = value; };
  update = (item: Session) => {
    if (item.project_id !== this.projectId) return;
    this.patch({ sessions: this.state.sessions.map(s =>
      s.id === item.id && s.run_id === item.run_id && !isFinished(s) ? item : s) });
  };

  async refresh(caller?: ToolCaller) {
    this.check(caller);
    const activation = this.activation;
    const ticket = ++this.revision;
    const result = await terminalApi.inventory(this.projectId, caller?.signal);
    this.check(caller, activation);
    const previous = new Map(this.state.sessions.map(s => [s.id, s]));
    const sessions = result.sessions.map(s => {
      const old = previous.get(s.id);
      return old && old.run_id === s.run_id && isFinished(old) ? old : s;
    });
    if (ticket === this.revision) this.patch({ tools: result.tools, sessions, ...(!caller && { error: "" }) });
    return sessions.filter(s => s.project_id === this.projectId && (!caller || s.owner_session_id === caller.owner));
  }

  show(focus = false) {
    this.check();
    this.patch({ visible: true, opened: true, focusTicket: focus ? this.state.focusTicket + 1 : 0 });
  }
  hide = () => { this.patch({ visible: false, focusTicket: 0 }); };
  select = (id: string) => {
    this.check();
    if (!this.state.sessions.some(s => s.id === id)) throw new Error("终端已关闭。");
    this.patch({ selected: id, visible: true, opened: true, focusTicket: this.state.focusTicket + 1 });
  };

  async launch(path: string | null, caller?: ToolCaller, { restore = false, args }: { restore?: boolean; args?: string[] } = {}) {
    this.check(caller);
    if (this.state.busy) throw new Error("正在启动其他终端，请稍后重试。");
    const activation = this.activation;
    this.patch({ busy: true, error: "" });
    if (!caller) this.show(true);
    try {
      if (restore || !Object.keys(this.state.tools).length) {
        const existing = await this.refresh(caller);
        if (restore && existing.length) return;
        this.check(caller, activation);
      }
      const program = path === null ? null :
        await projectProgram(this.projectId, path, this.editor, this.state.tools, caller?.signal);
      const plan = program && args ? { ...program, args } : program;
      this.check(caller, activation);
      const id = caller?.requestId ?? crypto.randomUUID();
      let session: Session | undefined;
      try {
        session = await terminalApi.launch(this.projectId, plan, id, this.dimensions, caller?.owner, caller?.signal);
      } catch (reason) {
        // A response can disappear after spawn. Recover the exact identity, never POST twice.
        this.check(caller, activation);
        session = (await this.refresh(caller)).find(item => item.id === id);
        if (!session) throw reason;
      }
      this.check(caller, activation);
      if (session.id !== id || session.project_id !== this.projectId ||
          (session.owner_session_id ?? null) !== (caller?.owner ?? null)) throw new Error("终端身份不匹配。");
      const current = selectedTerminal(this.state);
      this.revision++;
      const sessions = [...this.state.sessions.filter(s => s.id !== id), session];
      this.patch({ sessions, selected: caller && current ? current.id : id });
      if (!caller) this.select(id);
      else if (!current) this.show();
      return session;
    } finally {
      this.patch({ busy: false });
    }
  }

  async toggle() {
    if (this.state.visible) this.hide();
    else if (this.state.opened && selectedTerminal(this.state)) this.show(true);
    else await this.launch(null, undefined, { restore: true });
  }

  async stop(item: Session, caller?: ToolCaller) {
    this.check(caller);
    const state = await terminalApi.stop(item, caller?.owner, caller?.signal);
    this.update(state);
    return state;
  }
  async close(item: Session, caller?: ToolCaller) {
    this.check(caller);
    await terminalApi.remove(item, caller?.owner, caller?.signal);
    this.revision++;
    this.patch({ sessions: this.state.sessions.filter(s => s.id !== item.id), focusTicket: 0 });
  }
  async send(item: Session, text: string, caller: ToolCaller) {
    this.check(caller);
    const { output_offset, ...state } = await terminalApi.input(item, caller.owner, caller.requestId, text, caller.signal);
    this.update(state);
    return { state, outputOffset: output_offset };
  }
  read(item: Session, offset: number, limit: number, caller: ToolCaller, waitMs: number, format: OutputFormat) {
    this.check(caller);
    return terminalApi.read(item, caller.owner, offset, limit, caller.signal, waitMs, format);
  }
}
