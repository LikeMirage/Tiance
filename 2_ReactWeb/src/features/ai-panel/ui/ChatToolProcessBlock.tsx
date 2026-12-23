import { useMemo } from "react";
import { SlidingContent } from "../../../shared/ui/sliding-content/SlidingContent";
import { CaretDown, CaretRight } from "@phosphor-icons/react";

import { useChatProcessFolds } from "../model/chatProcessFoldState";
import { toolCallSummary } from "../model/toolCallSummary";
import { readToolProcessItemFromMessage } from "../model/chatMessage";
import { useProcessDetail } from "../model/useProcessDetail";
import { ProcessDetailStatus } from "./ProcessDetailStatus";

import type {
  ChatAssistantProcessItem,
  ChatToolProcessItem,
} from "../model/chatMessage";

export type ToolProcessEntry =
  | {
      id: string;
      type: "tool";
      tool: ChatToolProcessItem;
    }
  | Extract<ChatAssistantProcessItem, { type: "tool_preparing" }>;

export function toolProcessEntriesFromTools(items: ChatToolProcessItem[]): ToolProcessEntry[] {
  return items.map((tool) => ({
    id: tool.id,
    type: "tool" as const,
    tool,
  }));
}

export function toolGroupFoldKey(entries: ToolProcessEntry[]) {
  const first = entries[0];
  return `tool-group:${first?.type === "tool" ? first.tool.callId || first.tool.id : first?.id}`;
}

export function ToolProcessBlock({
  clockTick,
  entries,
  isExpanded: controlledExpanded,
  onToggleExpanded,
}: {
  clockTick: number;
  entries: ToolProcessEntry[];
  isExpanded?: boolean;
  onToggleExpanded?: () => void;
}) {
  const { states, setExpanded } = useChatProcessFolds();
  const foldKey = toolGroupFoldKey(entries);
  const isExpanded = controlledExpanded ?? states[foldKey] ?? false;
  const toggleExpanded = onToggleExpanded ?? (() => setExpanded(foldKey, !isExpanded));
  const toolSummary = useMemo(() => {
    const tools: ChatToolProcessItem[] = [];
    let preparingCount = 0;
    let preparingToolCount = 0;
    let runningCount = 0;
    let doneCount = 0;
    let errorCount = 0;
    let cancelledCount = 0;

    entries.forEach((entry) => {
      if (entry.type === "tool_preparing") {
        preparingCount += 1;
        return;
      }
      tools.push(entry.tool);
      if (entry.tool.status === "preparing") {
        preparingToolCount += 1;
      } else if (entry.tool.status === "running") {
        runningCount += 1;
      } else if (entry.tool.status === "done") {
        doneCount += 1;
      } else if (entry.tool.status === "error") {
        errorCount += 1;
      } else if (entry.tool.status === "cancelled") {
        cancelledCount += 1;
      }
    });

    return {
      cancelledCount,
      doneCount,
      errorCount,
      runningCount,
      tools,
      totalPreparingCount: preparingCount + preparingToolCount,
    };
  }, [entries]);
  const elapsedSeconds = resolveToolGroupElapsedSeconds(entries, clockTick);

  return (
    <section className="chat-msg__tools">
      <button
        className="chat-msg__tools-toggle"
        type="button"
        aria-expanded={isExpanded}
        onClick={toggleExpanded}
      >
        <span className="chat-msg__tools-caret" aria-hidden="true">
          {isExpanded ? (
            <CaretDown size={14} weight="bold" />
          ) : (
            <CaretRight size={14} weight="bold" />
          )}
        </span>
        <span className="chat-msg__tools-title">工具调用</span>
        <span className="chat-msg__tools-summary">
          {toolSummary.tools.length > 0 ? (
            <span className="chat-msg__tools-count">{toolSummary.tools.length} 个</span>
          ) : null}
          {toolSummary.doneCount > 0 ? (
            <span className="chat-msg__tools-status">完成 {toolSummary.doneCount}</span>
          ) : null}
          {toolSummary.errorCount > 0 ? (
            <span className="chat-msg__tools-status chat-msg__tools-status--error">
              失败 {toolSummary.errorCount}
            </span>
          ) : null}
          {toolSummary.cancelledCount > 0 ? (
            <span className="chat-msg__tools-status">
              已取消 {toolSummary.cancelledCount}
            </span>
          ) : null}
          {toolSummary.runningCount > 0 ? (
            <span className="chat-msg__tools-status chat-msg__tools-status--running">
              调用中 {toolSummary.runningCount}
            </span>
          ) : null}
          {toolSummary.totalPreparingCount > 0 ? (
            <span className="chat-msg__tools-status chat-msg__tools-status--running">
              准备中
            </span>
          ) : null}
          {elapsedSeconds !== null ? (
            <span className="chat-msg__tools-timer">
              {formatElapsedSeconds(elapsedSeconds)}
            </span>
          ) : null}
        </span>
      </button>
      <SlidingContent expanded={isExpanded}>
        <div className="chat-msg__tools-list">
          {entries.map((entry) => (
            entry.type === "tool_preparing" ? (
              <ToolPreparingRow
                key={entry.id}
                clockTick={clockTick}
                item={entry}
              />
            ) : (
              <ToolProcessCard
                key={entry.id}
                clockTick={clockTick}
                item={entry.tool}
              />
            )
          ))}
        </div>
      </SlidingContent>
    </section>
  );
}

function ToolPreparingRow({
  clockTick,
  item,
}: {
  clockTick: number;
  item: Extract<ChatAssistantProcessItem, { type: "tool_preparing" }>;
}) {
  const elapsedSeconds = resolveToolPreparingElapsedSeconds(item, clockTick);
  return (
    <article className="chat-msg__tool-card chat-msg__tool-card--preparing">
      <div className="chat-msg__tool-head chat-msg__tool-head--static">
        <span className="chat-msg__tool-caret" aria-hidden="true">
          <CaretRight size={14} weight="bold" />
        </span>
        <span className="chat-msg__tool-name">正在准备工具调用</span>
        <span className="chat-msg__tool-meta">
          {elapsedSeconds !== null ? (
            <span className="chat-msg__tool-timer">
              {formatElapsedSeconds(elapsedSeconds)}
            </span>
          ) : null}
          <span className="chat-msg__tool-status chat-msg__tool-status--running">准备中</span>
        </span>
      </div>
    </article>
  );
}

export function ToolProcessCard({
  clockTick,
  item,
}: {
  clockTick: number;
  item: ChatToolProcessItem;
}) {
  const { states, setExpanded } = useChatProcessFolds();
  const foldKey = `tool:${item.callId || item.id}`;
  const isExpanded = states[foldKey] ?? false;
  const detail = useProcessDetail(item.detailSource, isExpanded);
  const full = detail.message?.role === "tool" ? readToolProcessItemFromMessage(detail.message)
    : detail.message?.toolCalls?.find(call => call.id === item.id);
  const payload = full ?? item;
  const result = payload.error || payload.result;
  const elapsedSeconds = resolveToolProcessElapsedSeconds(item, clockTick);
  const summary = item.title ?? toolCallSummary(item);

  return (
    <article className="chat-msg__tool-card">
      <div className="chat-msg__tool-head chat-msg__tool-head--button">
        <button
          className="chat-msg__tool-head-main"
          type="button"
          aria-expanded={isExpanded}
          onClick={() => setExpanded(foldKey, !isExpanded)}
        >
          <span className="chat-msg__tool-caret" aria-hidden="true">
            {isExpanded ? (
              <CaretDown size={14} weight="bold" />
            ) : (
              <CaretRight size={14} weight="bold" />
            )}
          </span>
          <span className="chat-msg__tool-name" title={summary || undefined}>{summary || item.name || "tool"}</span>
        </button>
        <span className="chat-msg__tool-meta">
          <span
            className={[
              "chat-msg__tool-status",
              item.status === "error" ? "chat-msg__tool-status--error" : "",
              item.status === "running" || item.status === "preparing"
                ? "chat-msg__tool-status--running"
                : "",
            ].filter(Boolean).join(" ")}
          >
            {item.status === "preparing"
              ? "准备中"
              : item.status === "running"
                ? "调用中"
                : item.status === "error"
                  ? "失败"
                  : item.status === "cancelled"
                    ? "已取消"
                    : "完成"}
          </span>
          {elapsedSeconds !== null ? (
            <span className="chat-msg__tool-timer">
              {formatElapsedSeconds(elapsedSeconds)}
            </span>
          ) : null}
        </span>
      </div>
      <SlidingContent expanded={isExpanded}>
        <>
          {item.detailSource && !detail.message ? <ProcessDetailStatus error={detail.error} retry={detail.retry} /> : null}
          {summary && item.name ? <ToolProcessPayload label="工具" value={item.name} /> : null}
          {payload.arguments ? (
            <ToolProcessPayload label="参数" value={payload.arguments} />
          ) : null}
          {result ? (
            <ToolProcessPayload
              label={payload.error ? "错误" : "结果"}
              tone={payload.error ? "error" : "normal"}
              value={result}
            />
          ) : null}
        </>
      </SlidingContent>
    </article>
  );
}

function ToolProcessPayload({
  label,
  tone = "normal",
  value,
}: {
  label: string;
  tone?: "normal" | "error";
  value: string;
}) {
  const formattedValue = useMemo(() => formatToolPayload(value), [value]);

  return (
    <div className="chat-msg__tool-payload">
      <div className="chat-msg__tool-payload-label">{label}</div>
      <pre
        className={[
          "chat-msg__tool-pre",
          tone === "error" ? "chat-msg__tool-pre--error" : "",
        ].filter(Boolean).join(" ")}
      >
        {formattedValue}
      </pre>
    </div>
  );
}

export function formatToolPayload(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

function resolveToolPreparingElapsedSeconds(
  item: Extract<ChatAssistantProcessItem, { type: "tool_preparing" }>,
  clockTick: number,
) {
  if (!clockTick) return null;
  return Math.max(0, Math.floor((clockTick - item.startedAt) / 1000));
}

function resolveToolProcessElapsedSeconds(
  item: ChatToolProcessItem,
  clockTick: number,
) {
  if (item.startedAt === null) return null;
  const end = item.finishedAt ?? clockTick;
  if (!end) return null;
  return Math.max(0, Math.floor((end - item.startedAt) / 1000));
}

export function resolveToolGroupElapsedSeconds(
  entries: ToolProcessEntry[],
  clockTick: number,
) {
  const starts: number[] = [];
  const ends: number[] = [];
  let hasActiveEntry = false;

  entries.forEach((entry) => {
    if (entry.type === "tool_preparing") {
      starts.push(entry.startedAt);
      hasActiveEntry = true;
      return;
    }
    if (entry.tool.startedAt !== null) {
      starts.push(entry.tool.startedAt);
    }
    if (
      entry.tool.status === "preparing" ||
      entry.tool.status === "running" ||
      entry.tool.finishedAt === null
    ) {
      hasActiveEntry = true;
      return;
    }
    ends.push(entry.tool.finishedAt);
  });

  if (starts.length === 0) return null;
  const start = Math.min(...starts);
  const end = hasActiveEntry
    ? clockTick
    : ends.length > 0
      ? Math.max(...ends)
      : start;
  if (!end) return null;
  return Math.max(0, Math.floor((end - start) / 1000));
}

export function formatElapsedSeconds(seconds: number) {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  const secondsText = String(remainingSeconds).padStart(2, "0");
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${secondsText}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remainingMinutes = totalMinutes % 60;
  return `${hours}h ${String(remainingMinutes).padStart(2, "0")}m ${secondsText}s`;
}
