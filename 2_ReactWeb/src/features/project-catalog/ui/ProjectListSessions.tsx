import { useRef, useState } from "react";
import { MoveChildSessionMenu } from "../../project-category-overview/ui/MoveChildSessionMenu";
import { ContextMenu, type ContextMenuPosition } from "../../../shared/ui/context-menu";
import { useI18n } from "../../../shared/i18n";
import { EdgeScrollArea } from "../../../shared/ui/edge-scrollbar";
import { SlidingRows } from "../../../shared/ui/sliding-content/SlidingRows";
import { useProjectConversationOverview } from "../../project-category-overview/model/useProjectConversationOverview";
import { useProjectOverviewSessionTree } from "../../project-category-overview/model/useProjectOverviewSessionTree";
import { ProjectOverviewSessionTreeList } from "../../project-category-overview/ui/ProjectOverviewSessionTree";
import "../../project-category-overview/ui/project-category-overview-cards.css";

type ProjectListSessionsProps = {
  projectId: string;
  activeSessionId: string | null;
  selectActiveSession?: boolean;
  onSelectSession: (projectId: string, sessionId: string) => Promise<boolean>;
};

export function ProjectListSessions({ projectId, activeSessionId, selectActiveSession, onSelectSession }: ProjectListSessionsProps) {
  const { t } = useI18n();
  const rows = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<(ContextMenuPosition & { sessionId: string }) | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const { overview, error, loadOverview, liveUsageBySessionKey } =
    useProjectConversationOverview(projectId, true, activeSessionId);
  const { sessionTree } = useProjectOverviewSessionTree(overview, liveUsageBySessionKey);
  return (
    <EdgeScrollArea frameClassName="project-list-panel__sessions" className="project-list-panel__session-viewport"
      scrollbarSide="left" aria-label={t("projectOverview.card.sessionsAria")} aria-busy={!overview && !error}>
      <div ref={rows} className="project-category-overview__session-rows">
        {moveError && <div className="project-list-panel__action-error" role="alert">{moveError}</div>}
        {error && (
          <div className="project-list-panel__action-error" role="alert">
            {error} <button type="button" className="project-list-panel__status-action" onClick={() => void loadOverview()}>{t("common.actions.retry")}</button>
          </div>
        )}
        <SlidingRows expanded={Boolean(overview)}>
          {sessionTree.roots.length ? (
            <ProjectOverviewSessionTreeList
              projectId={projectId}
              activeSessionId={activeSessionId}
              selectActiveSession={selectActiveSession}
              tree={sessionTree}
              onOpenSessionContextMenu={(session, position) => {
                if (!sessionTree.folderBySession.has(session.session_id)) return false;
                setMenu({ ...position, sessionId: session.session_id });
              }}
              onSelectSession={sessionId => void onSelectSession(projectId, sessionId)}
            />
          ) : <div className="project-category-overview__empty-session">{t("projectOverview.card.emptySessions")}</div>}
        </SlidingRows>
        {menu && overview && <ContextMenu position={menu} portalTarget={rows.current?.closest<HTMLDialogElement>("dialog[open]")} onClose={() => setMenu(null)}>
          <MoveChildSessionMenu projectId={projectId} sessionId={menu.sessionId} relations={overview.session_relations}
            onClose={() => setMenu(null)} onError={setMoveError} />
        </ContextMenu>}
      </div>
    </EdgeScrollArea>
  );
}
