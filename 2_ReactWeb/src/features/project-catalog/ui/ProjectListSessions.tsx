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
  const { overview, error, loadOverview, liveUsageBySessionKey } =
    useProjectConversationOverview(projectId, true, activeSessionId);
  const { sessionTree } = useProjectOverviewSessionTree(overview, liveUsageBySessionKey);
  return (
    <EdgeScrollArea frameClassName="project-list-panel__sessions" className="project-list-panel__session-viewport"
      scrollbarSide="left" aria-label={t("projectOverview.card.sessionsAria")} aria-busy={!overview && !error}>
      <div className="project-category-overview__session-rows">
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
              onSelectSession={sessionId => void onSelectSession(projectId, sessionId)}
            />
          ) : <div className="project-category-overview__empty-session">{t("projectOverview.card.emptySessions")}</div>}
        </SlidingRows>
      </div>
    </EdgeScrollArea>
  );
}
