import { useEffect, useMemo, useState } from "react";

import type {
  ToolCallRecordSummaryItem,
  ToolCallRecordSummaryResponse,
} from "../../../entities/tool/model/toolCallRecord";
import { getToolsetCallRecordSummary } from "../../../services/tools/toolCallRecords";

type ToolsetCallRecordSummaryState = {
  error: string | null;
  itemsByFolderId: Map<string, ToolCallRecordSummaryItem>;
  summary: ToolCallRecordSummaryResponse | null;
  state: "idle" | "loading" | "ready" | "error";
};

export function useToolsetCallRecordSummary(
  toolsetId: string | null,
  {
    isActive = true,
  }: {
    isActive?: boolean;
  } = {},
): ToolsetCallRecordSummaryState {
  const [summary, setSummary] = useState<ToolCallRecordSummaryResponse | null>(null);
  const [state, setState] = useState<ToolsetCallRecordSummaryState["state"]>("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!toolsetId) {
      setSummary(null);
      setState("idle");
      setError(null);
      return;
    }
    if (!isActive) {
      return;
    }

    const controller = new AbortController();
    setState("loading");
    setError(null);

    getToolsetCallRecordSummary(toolsetId, { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        setSummary(response);
        setState("ready");
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setSummary(null);
        setState("error");
        setError(requestError instanceof Error ? requestError.message : "工具调用统计读取失败。");
      });

    return () => {
      controller.abort();
    };
  }, [isActive, toolsetId]);

  const currentSummary = summary?.category_id === toolsetId ? summary : null;
  const itemsByFolderId = useMemo(
    () => new Map((currentSummary?.items ?? []).map((item) => [item.project_id, item])),
    [currentSummary],
  );

  return {
    error,
    itemsByFolderId,
    summary: currentSummary,
    state,
  };
}
