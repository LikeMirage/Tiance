import { useEffect, useState } from "react";
import { getDesktopShellApi } from "../../../features/desktop-shell/model/desktopShellStore";
import { useI18n } from "../../../shared/i18n";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";

type WorkspaceWindowCloseModalProps = {
  requestId?: string;
  error: string | null;
  isBusy: boolean;
  isExiting: boolean;
  isOpen: boolean;
  onCancel: () => void;
  onExit: () => void;
  onHideToTray: () => void;
};

export function WorkspaceWindowCloseModal({
  requestId,
  error,
  isBusy,
  isExiting,
  isOpen,
  onCancel,
  onExit,
  onHideToTray,
}: WorkspaceWindowCloseModalProps) {
  const { t } = useI18n();
  if (!isOpen) return null;

  return (
    <ConfirmModal
      dialogClassName="confirm-modal--square confirm-modal--window-close"
      cancelDisabled={isBusy}
      confirmDisabled={isBusy}
      confirmLabel={t("common.windowClosePrompt.hideToTray")}
      message={error ?? (isExiting ? "" : t("common.windowClosePrompt.message"))}
      onCancel={onCancel}
      onConfirm={onHideToTray}
      onSecondary={onExit}
      secondaryDanger
      secondaryDisabled={isBusy}
      secondaryLabel={t("common.windowClosePrompt.exit")}
      title={t(isExiting ? "common.windowClosePrompt.exiting" : "common.windowClosePrompt.title")}
      showActions={!isExiting}
    >
      {isExiting && <ExitProgress requestId={requestId} />}
    </ConfirmModal>
  );
}

const steps = ["workspace", "tasks", "gateway", "backend", "window"] as const;
const taskDetails = ["conversations", "background", "commits", "audit"] as const;

function ExitProgress({ requestId }: { requestId?: string }) {
  const { t } = useI18n();
  const [reportedStage, setStage] = useState("workspace");
  const detail = taskDetails.find(item => item === reportedStage);
  const stage = steps.find(item => item === reportedStage) ?? "tasks";
  useEffect(() => {
    const api = getDesktopShellApi();
    const readStage = api?.get_window_close_stage;
    if (!requestId || !readStage) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      try {
        const next = await readStage(requestId);
        if (active && next) setStage(next);
      } catch {
        // The native window may already be closing.
      } finally {
        if (active) timer = window.setTimeout(refresh, 200);
      }
    };
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [requestId]);

  return <ol className="window-close-steps" aria-live="polite">
    {steps.map((item, index) => (
      <li key={item} aria-current={item === stage ? "step" : undefined}>
        <span aria-hidden="true">{index < steps.indexOf(stage) ? "✓" : item === stage ? "●" : "○"}</span>
        {t(`common.windowClosePrompt.steps.${item === "tasks" && detail ? detail : item}`)}
      </li>
    ))}
  </ol>;
}
