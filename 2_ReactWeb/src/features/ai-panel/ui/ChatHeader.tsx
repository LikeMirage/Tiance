import {
  GearSix,
  FolderOpen,
  List,
  NotePencil,
} from "@phosphor-icons/react";

import type { ConversationSession } from "../../../entities/llm-chat/model/conversation";
import { useI18n } from "../../../shared/i18n";
import { SessionDisplayTitle } from "./SessionDisplayTitle";

export type ChatPanelView = "chat" | "settings";

type Props = {
  activeSession: ConversationSession | null;
  displaySequence: number | null;
  activeView: ChatPanelView;
  canCreateConversation: boolean;
  isLoadingSession: boolean;
  onCreateConversation: () => void;
  onShowChat: () => void;
  onOpenSessionNavigator?: () => void;
  onOpenProjectFiles?: () => void;
  onToggleSettings: () => void;
};

export function ChatHeader({
  activeSession,
  displaySequence,
  activeView,
  canCreateConversation,
  isLoadingSession,
  onCreateConversation,
  onShowChat,
  onOpenSessionNavigator,
  onOpenProjectFiles,
  onToggleSettings,
}: Props) {
  const { t } = useI18n();
  const title = activeSession
    ? <SessionDisplayTitle session={activeSession} displaySequence={displaySequence} />
    : isLoadingSession
      ? ""
      : t("aiPanel.header.noSession");

  return (
    <header className="ai-panel__header">
      {onOpenSessionNavigator && <button type="button" className="ai-panel__action" onClick={onOpenSessionNavigator}
        aria-haspopup="dialog" aria-label={t("sidebar.sessionNavigator")}>
        <List size={20} aria-hidden="true" />
      </button>}
      {onOpenProjectFiles && <button type="button" className="ai-panel__action" onClick={onOpenProjectFiles}
        aria-label={t("fileWorkspace.files")}><FolderOpen size={19} aria-hidden="true" /></button>}
      <div className="ai-panel__title-group">
        <div className="ai-panel__title-copy">
          <h2 className="ai-panel__title">
            {activeView === "settings" ? (
              <button
                className="ai-panel__title-button"
                type="button"
                aria-label={t("aiPanel.header.backToChat")}
                title={t("aiPanel.header.backToChat")}
                onClick={onShowChat}
              >
                {title}
              </button>
            ) : onOpenSessionNavigator ? (
              <button className="ai-panel__title-button" type="button" aria-haspopup="dialog"
                onClick={onOpenSessionNavigator}>{title || t("sidebar.sessionNavigator")}</button>
            ) : (
              title
            )}
          </h2>
        </div>
      </div>
      <div className="ai-panel__actions" aria-label={t("aiPanel.header.actions")}>
        <button
          className={activeView === "settings" ? "ai-panel__action ai-panel__action--active" : "ai-panel__action"}
          type="button"
          aria-label={t("aiPanel.header.settings")}
          title={t("aiPanel.header.settings")}
          onClick={onToggleSettings}
        >
          <GearSix size={15} weight="regular" aria-hidden="true" />
        </button>
        <button
          className="ai-panel__action"
          type="button"
          aria-label={t("aiPanel.header.newConversation")}
          title={t("aiPanel.header.newConversation")}
          disabled={!canCreateConversation}
          onClick={onCreateConversation}
        >
          <NotePencil size={15} weight="regular" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
