import { useEffect, useMemo, useState } from "react";

import type {
  ToolCallRecordSummaryItem,
  ToolCallRecordSummaryResponse,
} from "../../../entities/tool/model/toolCallRecord";
import { getToolsetCallRecordSummary } from "../../../services/tools/toolCallRecords";

type ToolsetCallRecordSummaryState = {
  error: string | null;
  itemsByFolderId: Map<string, ToolCallRecordSummaryItem>;
};

export function useToolsetCallRecordSummary(
  toolsetId: string | null,
  {
    isActive = true,
  }: {
    isActive?: boolean;
  } = {},
): ToolsetCallRecordSummaryState {
  const [summaries, setSummaries] = useState(() => new Map<string, ToolCallRecordSummaryResponse>());
  const [failure, setFailure] = useState<{ toolsetId: string; message: string } | null>(null);

  useEffect(() => {
    if (!toolsetId || !isActive) return;
    const controller = new AbortController();
    setFailure((current) => current?.toolsetId === toolsetId ? null : current);

    void getToolsetCallRecordSummary(toolsetId, { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted || response.category_id !== toolsetId) return;
        setSummaries((current) => new Map(current).set(toolsetId, response));
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setFailure({
          toolsetId,
          message: requestError instanceof Error ? requestError.message : "工具调用统计读取失败。",
        });
      });

    return () => {
      controller.abort();
    };
  }, [isActive, toolsetId]);

  const currentSummary = toolsetId ? summaries.get(toolsetId) : undefined;
  const itemsByFolderId = useMemo(
    () => new Map((currentSummary?.items ?? []).map((item) => [item.project_id, item])),
    [currentSummary],
  );

  return {
    error: failure?.toolsetId === toolsetId ? failure.message : null,
    itemsByFolderId,
  };
}
