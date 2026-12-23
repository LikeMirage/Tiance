import { useEffect, useId, useRef, useState } from "react";
import { readCompaction, startCompaction, type CompactionMode, type CompactionState } from "../../../services/project/conversationCompaction";
import { useI18n } from "../../../shared/i18n";
import { EmbeddedPanel } from "../../../shared/ui/embedded-panel/EmbeddedPanel";
import { formatTokenCount } from "../model/usageSummary";

export function ChatCompactionPanel({ projectId, sessionId, panelContainer, onClose }: {
  projectId: string;
  sessionId: string;
  panelContainer: HTMLElement | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [state, setState] = useState<CompactionState>();
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (submitting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let wasRunning = false;
    async function read(detail: boolean) {
      try {
        let result = await readCompaction(projectId, sessionId, detail, controller.signal);
        if (wasRunning && result.status === "idle") {
          result = await readCompaction(projectId, sessionId, true, controller.signal);
        }
        if (controller.signal.aborted) return;
        if (result.status !== "idle") setState(result);
        wasRunning = result.status === "running";
        // Only an open picker checks for a task started from another device.
        timer = setTimeout(() => { void read(false); }, 3500);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
    void read(true);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [projectId, sessionId, refresh, submitting]);

  async function start(mode: CompactionMode) {
    if (pending.current || state?.status !== "ready") return;
    pending.current = true;
    setSubmitting(true);
    setError("");
    try {
      const result = await startCompaction(projectId, sessionId, mode);
      if (!mounted.current) return;
      if (result.status === "running") onClose();
      else setState(result);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      if (mounted.current) setSubmitting(false);
    }
  }

  const remaining = state?.remaining_tokens;
  let hint = t("common.status.loading");
  if (state?.status === "disabled") hint = t("aiPanel.compaction.disabled");
  else if (state?.status === "running" || submitting) hint = t("aiPanel.compaction.running");
  else if (remaining != null) hint = remaining > 0
    ? t("aiPanel.compaction.remaining", { count: formatTokenCount(remaining) })
    : t("aiPanel.compaction.reached");
  return <EmbeddedPanel id={id} container={panelContainer} onClose={onClose}
    className="ai-panel__compaction-panel"
    title={t("aiPanel.compaction.title")} ariaLabel={t("aiPanel.compaction.title")}
    headerContent={!error && <span className="ai-panel__compaction-hint" role="status">{hint}</span>}>
    <div className="ai-panel__compaction">
      <div className="ai-panel__compaction-choices">
        {error ? <>
          <p role="alert">{error}</p>
          <button type="button" onClick={() => { setError(""); setRefresh(value => value + 1); }}>
            {t("common.actions.retry")}
          </button>
        </> : <>
          {state?.status === "not_needed" && <p>{t("aiPanel.compaction.noHistory")}</p>}
          {(["async", "blocking"] as const).map(mode =>
            <button type="button" key={mode} disabled={submitting || state?.status !== "ready"} onClick={() => void start(mode)}>
              {t(mode === "async" ? "aiPanel.compaction.async" : "aiPanel.compaction.blocking")}
            </button>)}
        </>}
      </div>
    </div>
  </EmbeddedPanel>;
}
