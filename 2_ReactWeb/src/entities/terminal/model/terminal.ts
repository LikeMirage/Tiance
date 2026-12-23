export type Phase = "starting" | "compiling" | "running" | "draining" | "stopping" | "stopped" | "exited" | "failed";

export type Session = {
  id: string;
  run_id: string;
  project_id: string;
  owner_session_id: string | null;
  title: string;
  cwd: string;
  source: string | null;
  step: number;
  commands: string[][];
  pid: number | null;
  phase: Phase;
  error: string | null;
  exit_code: number | null;
  size: number;
};

export type Program = { path: string; digest: string; executable: string; args?: string[] };
export type OutputFormat = "plain" | "utf8-vt";
export type Inventory = { tools: Record<string, string[]>; sessions: Session[] };

export function isFinished(item: Session) {
  return ["exited", "failed", "stopped"].includes(item.phase);
}

const phases: Record<Phase, string> = {
  starting: "准备中", compiling: "编译中", running: "运行中", draining: "接收剩余输出",
  stopping: "停止中", stopped: "已停止", exited: "已退出", failed: "运行出错",
};

export function describe(item: Session) {
  if (item.phase === "exited" && item.step + 1 < item.commands.length) {
    return "编译失败 · " + item.exit_code;
  }
  return phases[item.phase] + (item.exit_code === null ? "" : " · " + item.exit_code);
}
