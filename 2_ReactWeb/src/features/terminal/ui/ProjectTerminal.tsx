import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CaretDown, Play, Stop, TerminalWindow } from "@phosphor-icons/react";
import type { DocumentTab, EditorSnapshot } from "../../../entities/editor/model/editorDocument";
import { isFinished } from "../../../entities/terminal/model/terminal";
import { RunEnvironment } from "../../program-runner/ui/RunEnvironment";
import { runnable, type SaveTab } from "../../program-runner/model/prepareRun";
import { environmentKey, MissingEnvironment, programEnvironment } from "../../program-runner/model/projectProgram";
import { TerminalController, selectedTerminal } from "../model/terminalController";
import { TerminalDock } from "./TerminalDock";
import "./terminal.css";

type Props = {
  active: boolean;
  projectId: string;
  tab: DocumentTab | null;
  tabs: DocumentTab[];
  editor: RefObject<EditorSnapshot | null>;
  save: SaveTab;
  dock: HTMLElement | null;
  controllerRef?: Ref<TerminalController>;
};

export function ProjectTerminal({ active, projectId, tab, tabs, editor, save, dock, controllerRef }: Props) {
  const context = useRef({ tab, tabs, editor, save });
  useLayoutEffect(() => { context.current = { tab, tabs, editor, save }; });
  const controller = useMemo(() => new TerminalController(projectId, () => ({
    ...context.current, editor: context.current.editor.current,
  })), [projectId]);
  useImperativeHandle(controllerRef, () => controller, [controller]);
  useLayoutEffect(() => {
    controller.activate(active);
    return () => controller.activate(false);
  }, [controller, active]);
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const { tools, sessions, visible, opened, busy, error } = state;
  const current = selectedTerminal(state);
  const [setting, setSetting] = useState<string | null>(null);
  const file = runnable(tab, projectId);
  const running = !!file && current?.source === file.path && !isFinished(current);
  const executable = file && programEnvironment(projectId, file.suffix, tools);
  const needsInventory = Boolean(file) || opened;

  useEffect(() => {
    if (!active || !needsInventory || controller.snapshot().busy) return;
    let disposed = false;
    void controller.refresh().catch(reason => { if (!disposed) controller.fail(reason); });
    return () => { disposed = true; };
  }, [active, controller, needsInventory]);

  useEffect(() => {
    if (!active) return;
    function keyDown(event: KeyboardEvent) {
      if (event.ctrlKey && event.code === "Backquote" && !event.repeat && !event.defaultPrevented) {
        event.preventDefault();
        void controller.toggle().catch(controller.fail);
      }
    }
    window.addEventListener("keydown", keyDown, true);
    return () => window.removeEventListener("keydown", keyDown, true);
  }, [controller, active]);

  function run(path: string) {
    void controller.launch(path).catch(reason => {
      if (reason instanceof MissingEnvironment) setSetting(reason.suffix);
      else controller.fail(reason);
    });
  }

  return <>
    <div className="tc-runbar">
      {file && <>
        <button className="tc-runbar__run" type="button"
          disabled={busy || (running ? current.phase === "stopping" : !tools[file.suffix] && !error)}
          title={running ? "停止当前程序" : file.label + " " + file.path + " · " + (executable || "设置运行环境")}
          onClick={() => running ? void controller.stop(current).catch(controller.fail) : run(file.path)}>
          {running ? <Stop weight="fill" /> : <Play weight="fill" />}
          {running ? "停止" : file.label}
        </button>
        <button type="button" title="选择运行环境" onClick={() => setSetting(file.suffix)}>
          <CaretDown size={13} />
        </button>
      </>}
      <button type="button" aria-expanded={visible} title="集成终端 (Ctrl + 反引号)" onClick={() => void controller.toggle().catch(controller.fail)}>
        <TerminalWindow size={18} />
      </button>
    </div>
    {setting && active && <RunEnvironment key={setting} suffix={setting} configured={localStorage.getItem(environmentKey(projectId, setting)) ?? ""}
      choices={tools[setting] ?? []} onCancel={() => setSetting(null)}
      onSave={path => {
        if (path) localStorage.setItem(environmentKey(projectId, setting), path);
        else localStorage.removeItem(environmentKey(projectId, setting));
        setSetting(null);
      }} />}
    {dock && opened && createPortal(
      <TerminalDock visible={visible && active} sessions={sessions} error={error} busy={busy} current={current}
        focusTicket={state.focusTicket} hide={controller.hide} select={controller.select}
        create={() => void controller.launch(null).catch(controller.fail)}
        refresh={() => void controller.refresh().catch(controller.fail)}
        stop={item => void controller.stop(item).catch(controller.fail)}
        remove={item => void controller.close(item).catch(controller.fail)}
        status={controller.update} size={controller.size} />,
      dock,
    )}
  </>;
}
