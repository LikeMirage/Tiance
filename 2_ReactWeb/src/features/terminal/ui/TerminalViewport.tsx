import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { connectTerminal } from "../../../services/terminal/socket";
import type { Session } from "../../../entities/terminal/model/terminal";
import { followTerminalTheme, terminalTheme } from "./terminalTheme";

type Props = {
  focusTicket: number;
  visible: boolean;
  session: Session;
  onStatus: (s: Session) => void;
  onDimensions: (size: { cols: number; rows: number }) => void;
};

export function TerminalViewport({ visible, focusTicket, session, onStatus, onDimensions }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | null>(null);
  const [notice, setNotice] = useState("");
  const [generation, setGeneration] = useState(0);
  const callbacks = useRef({ onStatus, onDimensions });
  callbacks.current = { onStatus, onDimensions };

  useEffect(() => {
    const element = host.current!;
    const terminal = new Terminal({
      cursorBlink: true, fontSize: 14, fontFamily: 'Consolas, "Microsoft YaHei", monospace',
      scrollback: 10000, allowProposedApi: false, windowsPty: { backend: "conpty" },
      allowTransparency: true, minimumContrastRatio: 4.5,
      theme: terminalTheme(getComputedStyle(document.documentElement)),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const stopFollowingTheme = followTerminalTheme(terminal);
    instance.current = terminal;
    const connection = connectTerminal(session, {
      write: (chunk, done) => terminal.write(chunk, done),
      status: state => callbacks.current.onStatus(state),
      notice: setNotice,
    });
    const input = terminal.onData(data => connection.input(data));
    const resize = () => {
      if (element.clientWidth <= 0 || element.clientHeight <= 0) return;
      fit.fit();
      callbacks.current.onDimensions({ cols: terminal.cols, rows: terminal.rows });
      connection.resize(terminal.cols, terminal.rows);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => {
      instance.current = null;
      stopFollowingTheme();
      observer.disconnect();
      input.dispose();
      connection.dispose();
      terminal.dispose();
    };
  }, [session.id, session.run_id, generation]);

  useEffect(() => {
    if (visible && focusTicket) instance.current?.focus();
  }, [visible, session.id, session.run_id, generation, focusTicket]);

  return <>
    {notice && <div className="tc-terminal__notice" role="status">
      {notice} <button type="button" onClick={() => setGeneration(n => n + 1)}>重新连接</button>
    </div>}
    <div className="tc-terminal__viewport" ref={host} onKeyDown={e => e.stopPropagation()} />
  </>;
}
