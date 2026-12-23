import { EdgeScrollArea } from "@/shared/ui/edge-scrollbar";
import { ArrowClockwise, Cards } from "@phosphor-icons/react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";

import type {
  Project,
  ProjectCategory,
  ProjectOverviewItem,
} from "../../../entities/project/model/project";
import type { ProjectOverviewLayout, WorkspaceLayoutPreferenceUpdate } from "../../../entities/workspace/model/workspaceLayoutPreferences";
import { LoadingStrip } from "../../../shared/ui/loading-strip";
import { OptionSelect, type OptionSelectItem } from "../../../shared/ui/option-select/OptionSelect";
import { useI18n } from "../../../shared/i18n";
import { useProjectCategoryOverview } from "../model/useProjectCategoryOverview";
import { useProjectCardLayout } from "../model/useProjectCardLayout";
import { useProjectOverviewSessionActions } from "../model/useProjectOverviewSessionActions";
import { ProjectOverviewCard } from "./ProjectOverviewCard";
import { ProjectOverviewSessionContextMenu } from "./ProjectOverviewSessionContextMenu";
import { ProjectConversationDeleteModal } from "./ProjectConversationDeleteModal";

import { ProjectOverviewHeaderSearch } from "./ProjectOverviewHeaderSearch";

import "./project-category-overview.css";

type ProjectCategoryOverviewProps = {
  categories: ProjectCategory[];
  categoryId: string | null;
  isActive?: boolean;
  layout: ProjectOverviewLayout | null;
  onLayoutPreferenceChange: (update: WorkspaceLayoutPreferenceUpdate) => void;
  maximizedProjectId: string | null;
  onCreateSession: (projectId: string) => Promise<void>;
  onEnterSession: (projectId: string, sessionId: string) => Promise<boolean>;
  onMaximizedProjectChange: (projectId: string | null) => void;
  onMaximizedProjectFollow: (projectId: string) => void;
  onOpenConversationBranches: (projectId: string, sessionId: string | null) => Promise<void>;
  onPrepareProject?: (projectId: string) => void;
  onRevealProject: (projectId: string) => Promise<void>;
  onSelectCategory: (categoryId: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => Promise<boolean>;
  orderedProjects: Project[];
  refreshKey: string;
  visibleSession: { projectId: string; sessionId: string | null } | null;
};

type ProjectCategoryOption = OptionSelectItem<string>;

export const ProjectCategoryOverview = memo(function ProjectCategoryOverview({
  categories,
  categoryId,
  isActive = true,
  layout,
  onLayoutPreferenceChange,
  maximizedProjectId,
  onCreateSession,
  onEnterSession,
  onMaximizedProjectChange,
  onMaximizedProjectFollow,
  onOpenConversationBranches,
  onPrepareProject,
  onRevealProject,
  onSelectCategory,
  onSelectSession,
  orderedProjects,
  refreshKey,
  visibleSession,
}: ProjectCategoryOverviewProps) {
  const { t } = useI18n();
  const [creatingProjectId, setCreatingProjectId] = useState<string | null>(null);
  const [openUsageProjectId, setOpenUsageProjectId] = useState<string | null>(null);
  const {
    error,
    liveUsageBySessionKey,
    loadOverview,
    overview,
    projects,
    state,
    updateActiveSession,
  } = useProjectCategoryOverview({
    categoryId,
    isActive,
    orderedProjects,
    refreshKey,
  });
  const {
    cancelDeleteSession,
    cancelRenameSession,
    confirmDeleteSession,
    confirmRenameSession,
    contextMenuSession,
    deletingSession,
    openSessionContextMenu,
    renamingSession,
    requestDeleteSession,
    requestRenameSession,
    sessionActionBusy,
    sessionActionError,
    setSessionActionError,
    sessionContextMenu,
    setSessionContextMenu,
    toggleSessionPinned,
  } = useProjectOverviewSessionActions({
    loadOverview,
    onSelectSession,
    projects,
    t,
    updateActiveSession,
    visibleSession,
  });
  const isOverviewLoadingVisible = state === "loading";
  const projectIdsKey = projects.map((item) => item.project.project_id).join("|");

  useEffect(() => {
    if (!isActive || !maximizedProjectId) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onMaximizedProjectChange(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isActive, maximizedProjectId, onMaximizedProjectChange]);

  useEffect(() => {
    const selectedProjectId = visibleSession?.projectId ?? null;
    if (
      !isActive
      || !maximizedProjectId
      || !selectedProjectId
      || selectedProjectId === maximizedProjectId
      || !projects.some((item) => item.project.project_id === selectedProjectId && !item.root_unavailable)
    ) {
      return;
    }
    setOpenUsageProjectId(null);
    // Following selection only updates the layout; it must not navigate again.
    onMaximizedProjectFollow(selectedProjectId);
  }, [
    isActive,
    maximizedProjectId,
    onMaximizedProjectFollow,
    projectIdsKey,
    projects,
    visibleSession?.projectId,
  ]);

  useEffect(() => {
    if (
      state === "ready"
      && maximizedProjectId
      && !projects.some((item) => item.project.project_id === maximizedProjectId && !item.root_unavailable)
    ) {
      onMaximizedProjectChange(null);
    }
  }, [
    maximizedProjectId,
    onMaximizedProjectChange,
    projectIdsKey,
    projects,
    state,
  ]);

  const categoryOptions = useMemo<ProjectCategoryOption[]>(
    () => categories.map((category) => ({
      label: category.name,
      value: category.category_id,
    })),
    [categories],
  );
  const selectedCategoryKind = categories.find(
    (category) => category.category_id === categoryId,
  )?.category_kind;
  const overviewKind = selectedCategoryKind ?? categories[0]?.category_kind ?? "project";
  const { cardLayout, gridRef, toggleLayout } = useProjectCardLayout(
    layout,
    onLayoutPreferenceChange,
  );

  const handleCreateSession = useCallback(async (projectId: string) => {
    if (creatingProjectId) return;
    setCreatingProjectId(projectId);
    try {
      await onCreateSession(projectId);
      await loadOverview("refresh");
    } finally {
      setCreatingProjectId((current) => current === projectId ? null : current);
    }
  }, [creatingProjectId, loadOverview, onCreateSession]);

  const handleSelectSession = useCallback(async (projectId: string, sessionId: string) => {
    if (await onSelectSession(projectId, sessionId)) {
      updateActiveSession(projectId, sessionId);
    }
  }, [onSelectSession, updateActiveSession]);

  const handleEnterSession = useCallback(async (projectId: string, sessionId: string) => {
    if (await onEnterSession(projectId, sessionId)) {
      updateActiveSession(projectId, sessionId);
    }
  }, [onEnterSession, updateActiveSession]);

  const handleSelectCategory = useCallback((nextCategoryId: string) => {
    if (nextCategoryId === categoryId) return;
    onSelectCategory(nextCategoryId);
  }, [categoryId, onSelectCategory]);

  if (!categoryId) {
    return (
      <div className="project-category-overview__status">
        {t(
          overviewKind === "role"
            ? "projectOverview.noRoleCategory"
            : "projectOverview.noCategory",
        )}
      </div>
    );
  }

  if (isOverviewLoadingVisible) {
    return (
      <LoadingStrip
        ariaLabel={t("projectOverview.loadingAria")}
        className="project-category-overview__loading"
        mode="fill"
        visual="ring"
      />
    );
  }

  if (state === "error") {
    return (
      <div className="project-category-overview__status project-category-overview__status--error">
        <span>
          {error ?? t(
            overviewKind === "role"
              ? "projectOverview.roleLoadFailed"
              : "projectOverview.loadFailed",
          )}
        </span>
        <button type="button" onClick={() => void loadOverview()}>
          {t("common.actions.retry")}
        </button>
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="project-category-overview__status">
        {t(
          overviewKind === "role"
            ? "projectOverview.emptyRoleCategory"
            : "projectOverview.emptyCategory",
        )}
      </div>
    );
  }

  const maximizedProject = maximizedProjectId
    ? projects.find((item) => item.project.project_id === maximizedProjectId) ?? null
    : null;
  const canSwitchLayout = !maximizedProject;

  const renderProjectCard = (project: ProjectOverviewItem) => project.root_unavailable ? (
    <article className="project-category-overview__card" key={project.project.project_id}>
      <header className="project-category-overview__card-header">
        <h3 className="project-category-overview__project-name" title={project.project.name}>
          {project.project.name}
        </h3>
        <button
          className="project-category-overview__card-action"
          type="button"
          aria-label={t("common.actions.retry")}
          title={t("common.actions.retry")}
          onClick={() => void loadOverview()}
        >
          <ArrowClockwise size={14} aria-hidden="true" />
        </button>
      </header>
      <div className="project-category-overview__missing-folder">
        <span>{t("projectOverview.card.folderUnavailable")}</span>
        <span title={project.project.root_path}>{project.project.root_path}</span>
      </div>
    </article>
  ) : (
    <ProjectOverviewCard
      key={project.project.project_id}
      cardLayout={canSwitchLayout && cardLayout}
      creating={creatingProjectId === project.project.project_id}
      isMaximized={maximizedProjectId === project.project.project_id}
      item={project}
      onCreateSession={handleCreateSession}
      onEnterSession={handleEnterSession}
      onOpenSessionContextMenu={openSessionContextMenu}
      onOpenConversationBranches={onOpenConversationBranches}
      onPrepareProject={onPrepareProject}
      onRevealProject={onRevealProject}
      onSelectSession={handleSelectSession}
      onCancelSessionRename={cancelRenameSession}
      onCommitSessionRename={confirmRenameSession}
      onToggleUsage={() => {
        setOpenUsageProjectId((current) =>
          current === project.project.project_id ? null : project.project.project_id,
        );
      }}
      onToggleMaximized={() => {
        setOpenUsageProjectId(null);
        onMaximizedProjectChange(
          maximizedProjectId === project.project.project_id
            ? null
            : project.project.project_id,
        );
      }}
      onCloseUsage={() => {
        setOpenUsageProjectId((current) =>
          current === project.project.project_id ? null : current,
        );
      }}
      liveUsageBySessionKey={liveUsageBySessionKey}
      renameError={
        renamingSession?.projectId === project.project.project_id
          ? sessionActionError
          : null
      }
      renamingSessionId={
        renamingSession?.projectId === project.project.project_id
          ? renamingSession.sessionId
          : null
      }
      renamingSessionBusy={sessionActionBusy}
      usageOpen={openUsageProjectId === project.project.project_id}
      visibleSession={visibleSession}
    />
  );

  return (
    <section
      className={[
        "project-category-overview",
        maximizedProject
          ? "project-category-overview--project-maximized"
          : "",
      ].filter(Boolean).join(" ")}
      aria-label={t(
        overviewKind === "role"
          ? "projectOverview.roleSectionAria"
          : "projectOverview.sectionAria", {
        category: overview.category_name,
        },
      )}
    >
      <header className="project-category-overview__header">
        <div className="project-category-overview__header-main">
          <OptionSelect
            ariaLabel={t(
              overviewKind === "role"
                ? "projectOverview.switchRoleCategory"
                : "projectOverview.switchCategory",
            )}
            className="project-category-overview__category-select"
            onChange={handleSelectCategory}
            options={categoryOptions}
            value={overview.category_id}
            variant="integrated-overlay"
          />
          <p className="project-category-overview__summary">
            {t(overviewKind === "role"
              ? "projectOverview.roleCount"
              : "projectOverview.projectCount", {
              count: overview.project_count,
            })}
          </p>
        </div>
        <ProjectOverviewHeaderSearch
          activeCount={overview.active_session_count}
          idleCount={overview.idle_session_count}
          errorCount={overview.error_session_count}
        />
      </header>

      {sessionActionError && !renamingSession && !deletingSession ? (
        <p
          className="project-category-overview__session-action-error"
          role="alert"
        >
          {sessionActionError}
        </p>
      ) : null}

      {projects.length > 0 ? (
        <EdgeScrollArea
          viewportRef={gridRef}
          frameClassName="project-category-overview__grid-frame"
          data-layout={canSwitchLayout ? (cardLayout ? "cards" : "grid") : undefined}
          className={[
            "project-category-overview__grid",
            maximizedProject
              ? "project-category-overview__grid--project-maximized"
              : "project-category-overview__grid--grid",
          ].join(" ")}
        >
          {maximizedProject
            ? renderProjectCard(maximizedProject)
            : projects.map(renderProjectCard)}
        </EdgeScrollArea>
      ) : (
        <div className="project-category-overview__empty-category">
          {t(
            overviewKind === "role"
              ? "projectOverview.emptyRoleCategory"
              : "projectOverview.emptyCategory",
          )}
        </div>
      )}
      {canSwitchLayout ? (
        <button
          type="button"
          className="project-category-overview__layout-toggle"
          aria-pressed={cardLayout}
          aria-label={t("projectOverview.cardLayout")}
          title={t(cardLayout ? "projectOverview.switchToGrid" : "projectOverview.switchToCards")}
          onClick={toggleLayout}
        >
          <Cards size={19} weight={cardLayout ? "duotone" : "regular"} aria-hidden="true" />
        </button>
      ) : null}
      {isActive && sessionContextMenu && contextMenuSession ? (
        <ProjectOverviewSessionContextMenu
          relations={projects.find(item => item.project.project_id === sessionContextMenu.projectId)?.session_relations ?? []}
          busy={sessionActionBusy}
          contextMenu={sessionContextMenu}
          onClose={() => setSessionContextMenu(null)}
          onError={setSessionActionError}
          onRequestDelete={requestDeleteSession}
          onRequestRename={requestRenameSession}
          onTogglePinned={(projectId, session) => {
            void toggleSessionPinned(projectId, session);
          }}
          session={contextMenuSession}
        />
      ) : null}
      {isActive && deletingSession ? (
        <ProjectConversationDeleteModal
          busy={sessionActionBusy}
          error={sessionActionError}
          onCancel={cancelDeleteSession}
          onConfirm={(sessionIds) => void confirmDeleteSession(sessionIds)}
          projectId={deletingSession.projectId}
          sessionId={deletingSession.sessionId}
          title={deletingSession.title}
        />
      ) : null}
    </section>
  );
});
