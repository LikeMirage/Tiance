import { lazy, Suspense, useRef, useState } from "react";
import { ArrowLineDown, CaretDown, Plus, Stop, Trash, ArrowsClockwise } from "@phosphor-icons/react";
import { describe, isFinished, type Session } from "../../../entities/terminal/model/terminal";
import { terminalApi } from "../../../services/terminal/api";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";

const Viewport = lazy(() => import("./TerminalViewport").then(m => ({ default: m.TerminalViewport })));

type Props = {
  focusTicket: number;
  visible: boolean;
  sessions: Session[];
  current: Session | undefined;
  busy: boolean;
  error: string;
  hide: () => void;
  create: () => void;
  refresh: () => void;
  stop: (item: Session) => void;
  remove: (item: Session) => void;
  select: (id: string) => void;
  status: (item: Session) => void;
  size: (dimensions: { cols: number; rows: number }) => void;
};

export function TerminalDock(props: Props) {
  const { current, sessions, error, busy } = props;
  const [closing, setClosing] = useState<Session | null>(null);
  const [height, setHeight] = useState(260);
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const active = current && !isFinished(current);
  const resize = (value: number) => {
    const container = panel.current?.closest(".doc-editor")?.clientHeight;
    setHeight(Math.max(130, Math.min(value, (container ?? value + 90) - 90)));
  };
  return (
    <section className="tc-terminal" aria-label="集成终端" ref={panel}
      style={{ height, display: props.visible ? undefined : "none" }}>
      <div className="tc-terminal__resize" role="separator" aria-orientation="horizontal" aria-label="调整终端高度"
        tabIndex={0} onKeyDown={e => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            resize(height + (e.key === "ArrowUp" ? 24 : -24));
          }
        }}
        onDoubleClick={() => resize(260)}
        onPointerDown={e => {
          drag.current = { y: e.clientY, height: panel.current!.offsetHeight };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => { if (drag.current) resize(drag.current.height + drag.current.y - e.clientY); }}
        onLostPointerCapture={() => { drag.current = null; }} />
      <div className="tc-terminal__bar">
        <strong>终端</strong>
        <div className="tc-terminal__tabs">
          {sessions.map((s, i) =>
            <button key={s.id} type="button" aria-pressed={s === current} title={s.cwd + " · " + describe(s)}
              onClick={() => props.select(s.id)}>{i + 1} · {s.owner_session_id ? "AI · " : ""}{s.title}</button>)}
        </div>
        <button type="button" title="新建 PowerShell 终端" disabled={busy} onClick={props.create}><Plus /></button>
        <button type="button" title="刷新终端列表" disabled={busy} onClick={props.refresh}><ArrowsClockwise /></button>
        {active && <button type="button" title="终止本次进程及其子进程" disabled={current.phase === "stopping"}
          onClick={() => props.stop(current)}><Stop weight="fill" /></button>}
        {current && <a title="下载当前原始终端记录（包含 ANSI 控制符）" download="terminal-output.ansi"
          href={terminalApi.output(current)}><ArrowLineDown /></a>}
        {current && <button type="button" title="关闭终端并清除记录"
          onClick={() => setClosing(current)}><Trash /></button>}
        <button type="button" title="收起终端，保留会话" onClick={props.hide}><CaretDown /></button>
      </div>
      {error && <div role="alert" className="tc-terminal__notice">{error}</div>}
      {current ? <>
        <div className="tc-terminal__meta">
          <span className={current.phase === "failed" || current.exit_code ? "tc-terminal__bad" : ""}>
            {describe(current)}
          </span>
          <span title={current.cwd + " · " + current.commands.map(c => c.join(" ")).join(" → ")}>
            {current.cwd}　{current.commands[current.step]?.join(" ")}
          </span>
          <small title="视图回滚 1 万行。原始记录临时存盘，关闭该终端或退出天策时清除。">临时记录</small>
        </div>
        {current.error && <div role="alert" className="tc-terminal__notice">{current.error}</div>}
        <Suspense fallback={<div className="tc-terminal__empty">正在打开终端…</div>}>
          <Viewport key={current.id} visible={props.visible} focusTicket={props.focusTicket}
            session={current} onStatus={props.status} onDimensions={props.size} />
        </Suspense>
      </> : <div className="tc-terminal__empty">
        {busy ? "正在准备…" : <button type="button" onClick={props.create}>＋ 新建 PowerShell 终端</button>}
      </div>}
      {props.visible && closing && <ConfirmModal title={"关闭 " + closing.title + "？"}
        message={isFinished(closing) ? "关闭后将清除这次终端记录。" : "关闭将停止这个终端的进程及其子进程，并清除本次终端记录。"}
        danger confirmLabel="关闭终端" onCancel={() => setClosing(null)}
        onConfirm={() => { setClosing(null); props.remove(closing); }} />}
    </section>
  );
}
