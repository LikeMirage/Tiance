import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import "./workspace-layout.css";

import { useDocumentTabs } from "../../../features/document-tabs/model/useDocumentTabs";
import {
  closeDesktopShell,
  hideDesktopShellToTray,
} from "../../../features/desktop-shell/model/desktopShellStore";
import { useDesktopShell } from "../../../features/desktop-shell/model/useDesktopShell";
import {
  observeDesktopCloseRequest,
  requestDesktopWindowClose,
  type DesktopCloseRequest,
} from "../../../features/desktop-shell/model/desktopCloseRequest";
import { useProviderCatalog } from "../../../features/provider-catalog/model/useProviderCatalog";
import { emitLlmModelCatalogChanged } from "../../../entities/llm-provider/model/modelCatalogEvents";
import { useToolCatalog } from "../../../features/tool-catalog/model/useToolCatalog";
import { useToolFolders } from "../../../features/tool-catalog/model/useToolFolders";
import { useToolFolderBrowser } from "../../../features/tool-browser/model/useToolFolderBrowser";
import type { FunctionalModelSettingsSectionId } from "../../../features/functional-model-settings/model/functionalModelSections";
import { useFunctionalModelSectionSelection } from "../../../features/functional-model-settings/model/useFunctionalModelSectionSelection";
import { HoverSidebar } from "../../../widgets/hover-sidebar/ui/HoverSidebar";
import type {
  HoverSidebarSectionId,
  HoverSidebarTransitionDirection,
} from "../../../widgets/hover-sidebar/model/sidebarSections";
import { WindowTitlebar } from "../../../widgets/window-titlebar/ui/WindowTitlebar";
import { useProviderModelDiscovery } from "../../../features/provider-model-discovery/model/useProviderModelDiscovery";
import type { UseProjectCatalogResult } from "../../../features/project-catalog/model/useProjectCatalog";
import type {
  ProjectFileDragData,
  ProjectFileReferenceRequest,
} from "../../../entities/project/model/projectFileDragData";
import type {
  WorkspaceLayoutPreferences,
  WorkspaceLayoutPreferenceUpdate,
} from "../../../entities/workspace/model/workspaceLayoutPreferences";
import {
  applyWorkspaceLayoutUpdate,
  normalizeWorkspaceLayoutPreferences,
  normalizeWorkspaceLayoutPreferenceUpdate,
} from "../../../entities/workspace/model/workspaceLayoutPreferences";
import { prefetchConversationSummaries } from "../../../services/project/getProjectConversationSummaries";
import type { ProjectNavigationOptions } from "../../../entities/project/model/project";
import { useProviderConfigState } from "../../../features/provider-config/model/useProviderConfigState";
import { useSidePanelLayout } from "../model/useSidePanelLayout";
import { collectToolEntryFilePaths } from "../model/toolEntryFiles";
import { useProjectWorkspaceTabsPersistence } from "../model/useProjectWorkspaceTabsPersistence";
import { finishWorkspaceWrites } from "../../../services/project/saveProjectWorkspaceState";
import { useToolWorkspacePersistence } from "../model/useToolWorkspacePersistence";
import { useWorkspaceUnsavedChangesGuard } from "../model/useWorkspaceUnsavedChangesGuard";
import {
  getWorkspaceProjectKind,
  useWorkspaceProjectCollections,
} from "../model/useWorkspaceProjectCollections";
import {
  buildHoverProjectCatalog,
  buildHoverThemeCatalog,
  buildSidePanelProjectCatalog,
} from "../model/workspaceProjectCatalogAdapters";
import type { WorkspaceSettingsSectionId } from "../model/workspaceSettingsSections";
import { markFrontendStartup } from "../../../shared/model/startup-timing/startupTiming";
import { useI18n } from "../../../shared/i18n";
import { getFollowingSelection, shareWorkspaceSelection, useFollowingSelection } from "../../../services/workspace/sharedWorkspaceSelection";
import { WorkspaceNavigationProvider } from "../../../shared/model/workspaceNavigation";
import { ReferenceProjectNavigationContext } from "../../../entities/editor/model/referenceProjectNavigation";
import type { ReferenceProject } from "../../../entities/editor/model/editorReference";
import type { AppThemeControl } from "../../../shared/theme";
import { clearLegacyProjectLayouts, readLegacyProjectLayout, saveWorkspaceLayoutPreferences } from "../../../services/workspace/workspaceLayoutPreferences";
import { WorkspaceCanvasPanel } from "./WorkspaceCanvasPanel";
import { WorkspaceSidePanel } from "./WorkspaceSidePanel";
import { useWorkspaceStatusPath } from "./WorkspaceStatusPath";
import { WorkspaceUnsavedChangesModal } from "./WorkspaceUnsavedChangesModal";
import { WorkspaceWindowCloseModal } from "./WorkspaceWindowCloseModal";

type WorkspacePageProps = {
  projectCatalog: UseProjectCatalogResult;
  initialLayoutPreferences: WorkspaceLayoutPreferences | null;
  pendingLayout?: Promise<WorkspaceLayoutPreferences | null>;
  themeControl: AppThemeControl;
};

const projectSections: Record<string, HoverSidebarSectionId> = {
  project: "overview", knowledge: "knowledge", experience: "experience",
  role: "roles", theme: "themes", provider: "models", tool: "tools",
};

export function WorkspacePage({
  projectCatalog,
  initialLayoutPreferences,
  pendingLayout,
  themeControl,
}: WorkspacePageProps) {
  const { t } = useI18n();
  const { canHideToTray, state: shellState } = useDesktopShell();
  const [activeSection, setActiveSection] =
    useState<HoverSidebarSectionId>("overview");
  const [isWindowClosePromptOpen, setIsWindowClosePromptOpen] = useState(false);
  const [isWindowCloseActionPending, setIsWindowCloseActionPending] = useState(false);
  const [isExiting, setIsExiting] = useState(false);
  const exitRequestedRef = useRef(false);
  const desktopCloseRequestRef = useRef<DesktopCloseRequest | null>(null);
  const [windowCloseError, setWindowCloseError] = useState<string | null>(null);
  const [layoutPreferences, setLayoutPreferences] = useState(() =>
    normalizeWorkspaceLayoutPreferences(initialLayoutPreferences),
  );
  const editsDuringLayoutLoad = useRef<WorkspaceLayoutPreferenceUpdate[] | null>(pendingLayout ? [] : null);
  useEffect(() => {
    if (!pendingLayout) return;
    let active = true;
    void pendingLayout.then(saved => {
      if (!active) return;
      const edits = editsDuringLayoutLoad.current ?? [];
      editsDuringLayoutLoad.current = null;
      if (saved) setLayoutPreferences(edits.reduce(applyWorkspaceLayoutUpdate, saved));
    });
    return () => { active = false; };
  }, [pendingLayout]);
  const functionalModelSectionSelection = useFunctionalModelSectionSelection(true);
  const [activeSettingsSectionId, setActiveSettingsSectionId] =
    useState<WorkspaceSettingsSectionId>("software-update");
  const [sidePanelTransitionDirection, setSidePanelTransitionDirection] =
    useState<HoverSidebarTransitionDirection>("down");
  const projectFileReferenceRequestIdRef = useRef(0);
  const layoutPreferenceSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [projectFileReferenceRequest, setProjectFileReferenceRequest] =
    useState<ProjectFileReferenceRequest | null>(null);
  const initialCatalogsReadyLoggedRef = useRef(false);
  const initialWorkspaceSettledLoggedRef = useRef(false);
  const projectReferenceCatalog = useMemo(() => ({
    categories: projectCatalog.categories,
    projects: projectCatalog.items,
    isLoading: projectCatalog.state === "loading",
    error: projectCatalog.error,
  }), [projectCatalog.categories, projectCatalog.items, projectCatalog.state, projectCatalog.error]);
  const projectCollections = useWorkspaceProjectCollections(projectCatalog);
  const {
    categories: projectCategories,
    expandedProject: projectExpandedProject,
    projects: ordinaryProjects,
    selectedCategoryId: projectSelectedCategoryId,
    selectedProject: projectSelectedProject,
    selectedSessionId: projectSelectedSessionId,
  } = projectCollections.collections.project;
  const {
    categories: knowledgeProjectCategories,
    expandedProject: knowledgeExpandedProject,
    projects: knowledgeProjects,
    selectedCategoryId: knowledgeSelectedCategoryId,
    selectedProject: knowledgeSelectedProject,
    selectedSessionId: knowledgeSelectedSessionId,
  } = projectCollections.collections.knowledge;
  const {
    categories: experienceProjectCategories,
    expandedProject: experienceExpandedProject,
    projects: experienceProjects,
    selectedCategoryId: experienceSelectedCategoryId,
    selectedProject: experienceSelectedProject,
    selectedSessionId: experienceSelectedSessionId,
  } = projectCollections.collections.experience;
  const {
    categories: roleProjectCategories,
    expandedProject: roleExpandedProject,
    projects: roleProjects,
    selectedCategoryId: roleSelectedCategoryId,
    selectedProject: roleSelectedProject,
    selectedSessionId: roleSelectedSessionId,
  } = projectCollections.collections.role;
  const {
    categories: themeProjectCategories,
    expandedProject: themeExpandedProject,
    projects: themeProjects,
    selectedCategoryId: themeSelectedCategoryId,
    selectedProject: themeSelectedProject,
    selectedSessionId: themeSelectedSessionId,
  } = projectCollections.collections.theme;
  const {
    categories: providerProjectCategories,
    expandedProject: providerExpandedProject,
    projects: providerProjects,
    selectedCategoryId: providerSelectedCategoryId,
    selectedProject: providerSelectedProject,
    selectedSessionId: providerSelectedSessionId,
  } = projectCollections.collections.provider;
  const [pendingCreatedProviderId, setPendingCreatedProviderId] = useState<string | null>(null);
  const providerCatalog = useProviderCatalog(setPendingCreatedProviderId);
  const toolCatalog = useToolCatalog();
  const providerConfigState = useProviderConfigState(
    providerCatalog.items,
    providerCatalog.selectedProviderId,
  );
  const providerModelDiscovery = useProviderModelDiscovery(providerCatalog.selectedProviderId);

  useEffect(() => {
    const project = projectCatalog.selectedProject;
    if (pendingCreatedProviderId || activeSection !== "models" || project?.project_kind !== "provider") return;
    const providerId = getProviderIdFromProject(project.root_path);
    if (providerId && providerCatalog.items.some((item) => item.provider_id === providerId)
      && providerCatalog.selectedProviderId !== providerId) {
      providerCatalog.selectProvider(providerId);
    }
  }, [
    activeSection,
    pendingCreatedProviderId,
    projectCatalog.selectedProject,
    providerCatalog.items,
    providerCatalog.selectedProviderId,
    providerCatalog.selectProvider,
  ]);
  const handleLayoutPreferenceChange = useCallback((update: WorkspaceLayoutPreferenceUpdate) => {
    const normalizedUpdate = normalizeWorkspaceLayoutPreferenceUpdate(update);
    if (Object.keys(normalizedUpdate).length === 0) {
      return;
    }

    editsDuringLayoutLoad.current?.push(normalizedUpdate);
    setLayoutPreferences((current) => applyWorkspaceLayoutUpdate(current, normalizedUpdate));
    layoutPreferenceSaveQueueRef.current = layoutPreferenceSaveQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        const saved = await saveWorkspaceLayoutPreferences(normalizedUpdate);
        if (normalizedUpdate.projectOverviewLayout && saved.projectOverviewLayout === normalizedUpdate.projectOverviewLayout) {
          clearLegacyProjectLayouts();
        }
      })
      .catch((error) => {
        console.warn("Failed to save workspace layout preferences.", error);
      });
  }, []);
  const checkedLegacyLayout = useRef(false);
  useLayoutEffect(() => {
    if (checkedLegacyLayout.current || !shellState.available || !initialLayoutPreferences || !projectCategories.length) return;
    checkedLegacyLayout.current = true;
    if (initialLayoutPreferences.projectOverviewLayout) {
      clearLegacyProjectLayouts();
      return;
    }
    if (layoutPreferences.projectOverviewLayout) return;
    const ids = projectCategories.map(category => category.category_id);
    if (projectSelectedCategoryId) ids.unshift(projectSelectedCategoryId);
    const layout = readLegacyProjectLayout(ids);
    if (layout) handleLayoutPreferenceChange({ projectOverviewLayout: layout });
  }, [handleLayoutPreferenceChange, initialLayoutPreferences, layoutPreferences.projectOverviewLayout,
    projectCategories, projectSelectedCategoryId, shellState.available]);

  const sidePanelLayout = useSidePanelLayout({
    initialWidth: layoutPreferences.sidePanelWidth,
    onWidthCommit: (sidePanelWidth) => {
      handleLayoutPreferenceChange({ sidePanelWidth });
    },
  });
  const projectDocumentTabs = useDocumentTabs(projectCatalog.selectedProjectId, "projects", projectCatalog.selectedProject?.root_path);
  const {
    modal: unsavedChangesModal,
    requestTransition: requestUnsavedTransition,
  } = useWorkspaceUnsavedChangesGuard();
  const toolFolders = useToolFolders(
    toolCatalog.selectedToolset?.category_id ?? null,
    {
      readonly: !canModifyToolFolders(toolCatalog.selectedToolset),
    },
  );
  const toolDocumentTabs = useDocumentTabs(toolFolders.selectedFolder?.project_id ?? null, "tools", toolFolders.selectedFolder?.root_path);
  const toolBrowser = useToolFolderBrowser(
    toolFolders.displayedToolsetId,
    toolFolders.expandedFolderId,
  );
  const handlePrepareProject = useCallback((projectId: string) => {
    prefetchConversationSummaries(projectId);
  }, []);
  const handleExpandProject = useCallback(async (
    projectId: string,
    options: ProjectNavigationOptions = {},
  ) => {
    const expand = () => {
      projectCatalog.expandProject(projectId, options.sessionId ?? null);
    };
    if (projectId === projectCatalog.selectedProjectId) {
      expand();
      return true;
    }
    return requestUnsavedTransition(
      [projectDocumentTabs],
      "switch",
      expand,
    );
  }, [
    projectCatalog.expandProject,
    projectCatalog.selectedProjectId,
    projectDocumentTabs,
    requestUnsavedTransition,
  ]);
  const handleOpenProvider = useCallback((providerId: string) => {
    const providerProject = providerProjects.find(
      (project) => getProviderIdFromProject(project.root_path) === providerId,
    );
    if (!providerProject) {
      projectCatalog.reload();
      return;
    }
    void requestUnsavedTransition([projectDocumentTabs], "switch", () => {
      providerCatalog.selectProvider(providerId);
      projectCatalog.expandProject(providerProject.project_id);
    });
  }, [
    requestUnsavedTransition,
    projectDocumentTabs,
    projectCatalog.reload,
    projectCatalog.expandProject,
    providerCatalog.selectProvider,
    providerProjects,
  ]);
  const handleSelectProvider = useCallback((providerId: string) => {
    const project = providerProjects.find((item) => getProviderIdFromProject(item.root_path) === providerId);
    if (!project) { projectCatalog.reload(); return; }
    if (project.project_id === projectCatalog.selectedProjectId) return;
    void requestUnsavedTransition([projectDocumentTabs], "switch", () => {
      providerCatalog.selectProvider(providerId);
      projectCatalog.selectProject(project.project_id);
    });
  }, [providerProjects, projectCatalog.reload, projectCatalog.selectProject,
    projectCatalog.selectedProjectId, providerCatalog.selectProvider, projectDocumentTabs, requestUnsavedTransition]);
  const guardedProviderCatalog = { ...providerCatalog, selectProvider: handleSelectProvider };
  useEffect(() => {
    if (!pendingCreatedProviderId || !providerProjects.some(
      (project) => getProviderIdFromProject(project.root_path) === pendingCreatedProviderId,
    )) return;
    // Creation registers the folder first. Selecting it uses the same document
    // guard after the refreshed project catalog contains its identity.
    handleSelectProvider(pendingCreatedProviderId);
    setPendingCreatedProviderId(null);
  }, [handleSelectProvider, pendingCreatedProviderId, providerProjects]);
  const handleSelectProject = useCallback(async (
    projectId: string,
    options: ProjectNavigationOptions = {},
  ) => {
    const select = () => {
      projectCatalog.selectProject(projectId, options.sessionId ?? null);
    };
    if (projectId === projectCatalog.selectedProjectId) {
      select();
      return true;
    }
    return requestUnsavedTransition(
      [projectDocumentTabs],
      "switch",
      select,
    );
  }, [
    projectCatalog.selectProject,
    projectCatalog.selectedProjectId,
    projectDocumentTabs,
    requestUnsavedTransition,
  ]);
  const handleCollapseProject = useCallback(() => {
    return requestUnsavedTransition(
      [projectDocumentTabs],
      "return",
      projectCatalog.collapseProject,
    );
  }, [projectCatalog.collapseProject, projectDocumentTabs, requestUnsavedTransition]);
  const handleSelectProjectCategory = useCallback((categoryId: string) => {
    if (categoryId === projectCatalog.selectedCategoryId) return;
    const category = projectCatalog.categories.find(
      (item) => item.category_id === categoryId,
    );
    void requestUnsavedTransition(
      [projectDocumentTabs],
      "switch",
      () => projectCatalog.selectCategory(categoryId, {
        persistWorkspaceSelection: category?.category_kind === "project",
      }),
    );
  }, [
    projectCatalog.categories,
    projectCatalog.selectCategory,
    projectCatalog.selectedCategoryId,
    projectDocumentTabs,
    requestUnsavedTransition,
  ]);
  const handleJumpToImportConflictProject = useCallback(() => {
    void requestUnsavedTransition(
      [projectDocumentTabs],
      "switch",
      projectCatalog.jumpToImportConflictProject,
    );
  }, [
    projectCatalog.jumpToImportConflictProject,
    projectDocumentTabs,
    requestUnsavedTransition,
  ]);
  const requestApplicationExit = useCallback(() => {
    if (exitRequestedRef.current) return;
    exitRequestedRef.current = true;
    const closeRequest = desktopCloseRequestRef.current;
    void requestUnsavedTransition(
      [projectDocumentTabs, toolDocumentTabs],
      "exit",
      async () => {
        setIsExiting(true);
        setIsWindowCloseActionPending(true);
        setIsWindowClosePromptOpen(true);
        setWindowCloseError(null);
        try {
          if (!closeRequest) throw new Error("关闭请求已失效，请重新点击关闭按钮。");
          await finishWorkspaceWrites(layoutPreferenceSaveQueueRef.current);
          if (await closeDesktopShell(closeRequest.requestId) === false) {
            throw new Error("关闭请求已失效，请重新点击关闭按钮。");
          }
        } catch (error) {
          setWindowCloseError(error instanceof Error ? error.message : String(error));
          setIsExiting(false);
          setIsWindowCloseActionPending(false);
        }
      },
    ).finally(() => {
      exitRequestedRef.current = false;
      closeRequest?.cancel();
      if (desktopCloseRequestRef.current === closeRequest) desktopCloseRequestRef.current = null;
    });
  }, [projectDocumentTabs, requestUnsavedTransition, toolDocumentTabs]);
  const handleFrontendCloseRequest = useCallback(() => {
    if (unsavedChangesModal || exitRequestedRef.current || isWindowCloseActionPending) return;
    if (!canHideToTray) {
      requestApplicationExit();
      return;
    }
    setWindowCloseError(null);
    setIsWindowClosePromptOpen(true);
  }, [canHideToTray, isWindowCloseActionPending, requestApplicationExit, unsavedChangesModal]);
  const handleRequestCloseWindow = useCallback(() => {
    void requestDesktopWindowClose().then((handled) => {
      if (!handled) handleFrontendCloseRequest();
    }).catch(() => handleFrontendCloseRequest());
  }, [handleFrontendCloseRequest]);
  useEffect(() => {
    const handleNativeCloseRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ requestId?: string; intent?: string }>).detail;
      if (detail?.requestId) {
        if (desktopCloseRequestRef.current?.requestId === detail.requestId) return;
        desktopCloseRequestRef.current?.stop();
        const closeRequest = observeDesktopCloseRequest(detail.requestId);
        desktopCloseRequestRef.current = closeRequest;
        if (unsavedChangesModal || exitRequestedRef.current || isWindowCloseActionPending) {
          closeRequest.cancel();
          desktopCloseRequestRef.current = null;
          return;
        }
      }
      if (detail?.intent === "exit") requestApplicationExit();
      else handleFrontendCloseRequest();
    };
    window.addEventListener("tiance:window-close-requested", handleNativeCloseRequest);
    return () => {
      window.removeEventListener("tiance:window-close-requested", handleNativeCloseRequest);
    };
  }, [handleFrontendCloseRequest, isWindowCloseActionPending, requestApplicationExit, unsavedChangesModal]);
  useEffect(() => {
    desktopCloseRequestRef.current?.setState(
      unsavedChangesModal?.isBusy || isWindowCloseActionPending ? "saving" : "waiting",
    );
  }, [isWindowCloseActionPending, unsavedChangesModal?.isBusy]);
  useEffect(() => () => {
    // Unmount/error is not the user cancelling exit. Let the shell detect lost replies.
    desktopCloseRequestRef.current?.stop();
  }, []);
  const cancelDesktopCloseRequest = useCallback(() => {
    desktopCloseRequestRef.current?.cancel();
    desktopCloseRequestRef.current = null;
  }, []);
  const handleCancelWindowClose = useCallback(() => {
    if (isWindowCloseActionPending) return;
    setIsWindowClosePromptOpen(false);
    setWindowCloseError(null);
    cancelDesktopCloseRequest();
  }, [cancelDesktopCloseRequest, isWindowCloseActionPending]);
  const handleHideWindowToTray = useCallback(() => {
    if (isWindowCloseActionPending) return;
    setIsWindowCloseActionPending(true);
    setWindowCloseError(null);
    void hideDesktopShellToTray()
      .then((didHide) => {
        if (didHide) {
          setIsWindowClosePromptOpen(false);
          cancelDesktopCloseRequest();
          return;
        }
        setWindowCloseError(t("common.windowClosePrompt.trayUnavailable"));
      })
      .catch(() => {
        setWindowCloseError(t("common.windowClosePrompt.trayUnavailable"));
      })
      .finally(() => {
        setIsWindowCloseActionPending(false);
      });
  }, [cancelDesktopCloseRequest, isWindowCloseActionPending, t]);
  const handleExitWindow = useCallback(() => {
    if (isWindowCloseActionPending) return;
    setIsWindowClosePromptOpen(false);
    setWindowCloseError(null);
    if (!desktopCloseRequestRef.current) {
      // A previous request may have failed or been cancelled. Retry through the
      // coordinator instead of accidentally falling back to an unmonitored close.
      void requestDesktopWindowClose("exit").then((handled) => {
        if (!handled) requestApplicationExit();
      }).catch(() => requestApplicationExit());
      return;
    }
    requestApplicationExit();
  }, [
    isWindowCloseActionPending,
    requestApplicationExit,
  ]);
  const handleCollapseToolFolder = useCallback(() => {
    return requestUnsavedTransition(
      [toolDocumentTabs],
      "return",
      toolFolders.collapseFolder,
    );
  }, [requestUnsavedTransition, toolDocumentTabs, toolFolders.collapseFolder]);
  const handleOpenToolFolder = useCallback((folderId: string) => {
    if (folderId === toolFolders.expandedFolderId) return;
    void requestUnsavedTransition(
      [toolDocumentTabs],
      "switch",
      () => { toolFolders.expandFolder(folderId); shareWorkspaceSelection(folderId, null); },
    );
  }, [
    requestUnsavedTransition,
    toolDocumentTabs,
    toolFolders.expandFolder,
    toolFolders.expandedFolderId,
  ]);
  const handleSelectToolset = useCallback((toolsetId: string) => {
    if (toolsetId === toolCatalog.selectedToolsetId) return;
    void requestUnsavedTransition(
      [toolDocumentTabs],
      "switch",
      () => toolCatalog.selectToolset(toolsetId),
    );
  }, [
    requestUnsavedTransition,
    toolCatalog.selectToolset,
    toolCatalog.selectedToolsetId,
    toolDocumentTabs,
  ]);
  const handleSelectToolFolder = useCallback((folderId: string) => {
    toolFolders.selectFolder(folderId);
    shareWorkspaceSelection(folderId, null);
  }, [toolFolders.selectFolder]);
  const guardedToolFolders = useMemo(() => ({
    ...toolFolders,
    collapseFolder: handleCollapseToolFolder,
    expandFolder: handleOpenToolFolder,
    selectFolder: handleSelectToolFolder,
  }), [handleCollapseToolFolder, handleOpenToolFolder, handleSelectToolFolder, toolFolders]);
  const hoverSidebarProjectCatalog = useMemo(() => buildHoverProjectCatalog({
    catalog: projectCatalog,
    categories: projectCategories,
    createCategory: projectCatalog.createProjectCategory,
    kind: "project",
    selectedCategoryId: projectSelectedCategoryId,
    selectCategory: handleSelectProjectCategory,
  }), [projectCatalog, projectCategories, projectSelectedCategoryId, handleSelectProjectCategory]);
  const hoverSidebarToolCatalog = useMemo(() => ({
    clearPendingRenameToolset: toolCatalog.clearPendingRenameToolset,
    createToolset: toolCatalog.createToolset,
    deleteToolset: toolCatalog.deleteToolset,
    error: toolCatalog.error,
    isCreatingToolset: toolCatalog.isCreatingToolset,
    items: toolCatalog.items,
    pendingRenameToolsetId: toolCatalog.pendingRenameToolsetId,
    renameToolset: toolCatalog.renameToolset,
    selectedToolsetId: toolCatalog.selectedToolsetId,
    selectToolset: handleSelectToolset,
    state: toolCatalog.state,
  }), [
    toolCatalog.clearPendingRenameToolset,
    toolCatalog.createToolset,
    toolCatalog.deleteToolset,
    toolCatalog.error,
    toolCatalog.isCreatingToolset,
    toolCatalog.items,
    toolCatalog.pendingRenameToolsetId,
    toolCatalog.renameToolset,
    toolCatalog.selectedToolsetId,
    handleSelectToolset,
    toolCatalog.state,
  ]);
  const sidePanelProjectCatalog = useMemo(() => buildSidePanelProjectCatalog({
    catalog: projectCatalog,
    categories: projectCategories,
    collapseProject: handleCollapseProject,
    createProject: projectCatalog.createProject,
    duplicateImportConflict: projectCatalog.duplicateImportConflict,
    expandProject: handleExpandProject,
    selectProject: handleSelectProject,
    expandedProject: projectExpandedProject,
    items: ordinaryProjects,
    jumpToImportConflictProject: handleJumpToImportConflictProject,
    kind: "project",
    prepareProject: handlePrepareProject,
    selectedCategoryId: projectSelectedCategoryId,
    selectedProject: projectSelectedProject,
  }), [projectCatalog, projectCategories, handleCollapseProject, handleExpandProject, handleSelectProject, projectExpandedProject, ordinaryProjects, handleJumpToImportConflictProject, handlePrepareProject, projectSelectedCategoryId, projectSelectedProject]);
  const hoverSidebarKnowledgeCatalog = useMemo(() => buildHoverProjectCatalog({
    catalog: projectCatalog,
    categories: knowledgeProjectCategories,
    createCategory: projectCatalog.createKnowledgeProjectCategory,
    kind: "knowledge",
    selectedCategoryId: knowledgeSelectedCategoryId,
    selectCategory: handleSelectProjectCategory,
  }), [projectCatalog, knowledgeProjectCategories, knowledgeSelectedCategoryId, handleSelectProjectCategory]);
  const sidePanelKnowledgeProjectCatalog = useMemo(() => buildSidePanelProjectCatalog({
    catalog: projectCatalog,
    categories: knowledgeProjectCategories,
    collapseProject: handleCollapseProject,
    createProject: projectCatalog.createKnowledgeProject,
    duplicateImportConflict: null,
    expandProject: handleExpandProject,
    selectProject: handleSelectProject,
    expandedProject: knowledgeExpandedProject,
    items: knowledgeProjects,
    jumpToImportConflictProject: handleJumpToImportConflictProject,
    kind: "knowledge",
    prepareProject: handlePrepareProject,
    selectedCategoryId: knowledgeSelectedCategoryId,
    selectedProject: knowledgeSelectedProject,
  }), [projectCatalog, knowledgeProjectCategories, handleCollapseProject, handleExpandProject, handleSelectProject, knowledgeExpandedProject, knowledgeProjects, handleJumpToImportConflictProject, handlePrepareProject, knowledgeSelectedCategoryId, knowledgeSelectedProject]);
  const hoverSidebarExperienceCatalog = useMemo(() => buildHoverProjectCatalog({
    catalog: projectCatalog,
    categories: experienceProjectCategories,
    createCategory: projectCatalog.createExperienceProjectCategory,
    kind: "experience",
    selectedCategoryId: experienceSelectedCategoryId,
    selectCategory: handleSelectProjectCategory,
  }), [projectCatalog, experienceProjectCategories, experienceSelectedCategoryId, handleSelectProjectCategory]);
  const sidePanelExperienceProjectCatalog = useMemo(() => buildSidePanelProjectCatalog({
    catalog: projectCatalog,
    categories: experienceProjectCategories,
    collapseProject: handleCollapseProject,
    createProject: projectCatalog.createExperienceProject,
    duplicateImportConflict: null,
    expandProject: handleExpandProject,
    selectProject: handleSelectProject,
    expandedProject: experienceExpandedProject,
    items: experienceProjects,
    jumpToImportConflictProject: handleJumpToImportConflictProject,
    kind: "experience",
    prepareProject: handlePrepareProject,
    selectedCategoryId: experienceSelectedCategoryId,
    selectedProject: experienceSelectedProject,
  }), [projectCatalog, experienceProjectCategories, handleCollapseProject, handleExpandProject, handleSelectProject, experienceExpandedProject, experienceProjects, handleJumpToImportConflictProject, handlePrepareProject, experienceSelectedCategoryId, experienceSelectedProject]);
  const hoverSidebarRoleCatalog = useMemo(() => buildHoverProjectCatalog({
    catalog: projectCatalog,
    categories: roleProjectCategories,
    createCategory: projectCatalog.createRoleProjectCategory,
    kind: "role",
    selectedCategoryId: roleSelectedCategoryId,
    selectCategory: handleSelectProjectCategory,
  }), [projectCatalog, roleProjectCategories, roleSelectedCategoryId, handleSelectProjectCategory]);
  const sidePanelRoleProjectCatalog = useMemo(() => buildSidePanelProjectCatalog({
    catalog: projectCatalog,
    categories: roleProjectCategories,
    collapseProject: handleCollapseProject,
    createProject: projectCatalog.createRoleProject,
    duplicateImportConflict: null,
    expandProject: handleExpandProject,
    selectProject: handleSelectProject,
    expandedProject: roleExpandedProject,
    items: roleProjects,
    jumpToImportConflictProject: handleJumpToImportConflictProject,
    kind: "role",
    prepareProject: handlePrepareProject,
    selectedCategoryId: roleSelectedCategoryId,
    selectedProject: roleSelectedProject,
  }), [projectCatalog, roleProjectCategories, handleCollapseProject, handleExpandProject, handleSelectProject, roleExpandedProject, roleProjects, handleJumpToImportConflictProject, handlePrepareProject, roleSelectedCategoryId, roleSelectedProject]);
  const hoverSidebarThemeCatalog = useMemo(() => buildHoverThemeCatalog({
    catalog: projectCatalog,
    categories: themeProjectCategories,
    createCategory: projectCatalog.createThemeProjectCategory,
    items: themeProjects,
    kind: "theme",
    selectedCategoryId: themeSelectedCategoryId,
    selectCategory: handleSelectProjectCategory,
  }), [projectCatalog, themeProjectCategories, themeProjects, themeSelectedCategoryId, handleSelectProjectCategory]);
  const handleDeleteProviderCategory = useCallback(async (categoryId: string) => {
    await projectCatalog.deleteProjectCategory(categoryId);
    providerCatalog.reload();
    emitLlmModelCatalogChanged();
  }, [projectCatalog.deleteProjectCategory, providerCatalog.reload]);
  const hoverSidebarProviderCatalog = useMemo(() => buildHoverProjectCatalog({
    catalog: projectCatalog,
    categories: providerProjectCategories,
    createCategory: projectCatalog.createProviderProjectCategory,
    deleteCategory: handleDeleteProviderCategory,
    kind: "provider",
    selectedCategoryId: providerSelectedCategoryId,
    selectCategory: handleSelectProjectCategory,
  }), [projectCatalog, providerProjectCategories, providerSelectedCategoryId, handleSelectProjectCategory, handleDeleteProviderCategory]);
  const sidePanelThemeProjectCatalog = useMemo(() => buildSidePanelProjectCatalog({
    catalog: projectCatalog,
    categories: themeProjectCategories,
    collapseProject: handleCollapseProject,
    createProject: projectCatalog.createThemeProject,
    duplicateImportConflict: null,
    expandProject: handleExpandProject,
    selectProject: handleSelectProject,
    expandedProject: themeExpandedProject,
    items: themeProjects,
    jumpToImportConflictProject: handleJumpToImportConflictProject,
    kind: "theme",
    prepareProject: handlePrepareProject,
    selectedCategoryId: themeSelectedCategoryId,
    selectedProject: themeSelectedProject,
  }), [projectCatalog, themeProjectCategories, handleCollapseProject, handleExpandProject, handleSelectProject, themeExpandedProject, themeProjects, handleJumpToImportConflictProject, handlePrepareProject, themeSelectedCategoryId, themeSelectedProject]);
  const sidePanelProviderProjectCatalog = useMemo(() => buildSidePanelProjectCatalog({
    catalog: projectCatalog,
    categories: providerProjectCategories,
    collapseProject: handleCollapseProject,
    createProject: projectCatalog.createProject,
    duplicateImportConflict: null,
    expandProject: handleExpandProject,
    selectProject: handleSelectProject,
    expandedProject: providerExpandedProject,
    items: providerProjects,
    jumpToImportConflictProject: handleJumpToImportConflictProject,
    kind: "provider",
    prepareProject: handlePrepareProject,
    selectedCategoryId: providerSelectedCategoryId,
    selectedProject: providerSelectedProject,
  }), [projectCatalog, providerProjectCategories, handleCollapseProject, handleExpandProject, handleSelectProject, providerExpandedProject, providerProjects, handleJumpToImportConflictProject, handlePrepareProject, providerSelectedCategoryId, providerSelectedProject]);
  const sidePanelToolCatalog = useMemo(() => ({
    error: toolCatalog.error,
    items: toolCatalog.items,
    reload: toolCatalog.reload,
    selectedToolset: toolCatalog.selectedToolset,
    state: toolCatalog.state,
  }), [
    toolCatalog.error,
    toolCatalog.items,
    toolCatalog.reload,
    toolCatalog.selectedToolset,
    toolCatalog.state,
  ]);

  useEffect(() => {
    markFrontendStartup("frontend: WorkspacePage mounted");
  }, []);

  useEffect(() => {
    if (projectCatalog.state !== "loading") {
      markFrontendStartup(`frontend: project catalog ${projectCatalog.state}`);
    }
  }, [projectCatalog.state]);

  useEffect(() => {
    if (toolCatalog.state !== "loading") {
      markFrontendStartup(`frontend: tool catalog ${toolCatalog.state}`);
    }
  }, [toolCatalog.state]);

  useEffect(() => {
    if (providerCatalog.state !== "loading") {
      markFrontendStartup(`frontend: provider catalog ${providerCatalog.state}`);
    }
  }, [providerCatalog.state]);

  useEffect(() => {
    if (!providerConfigState.isLoading) {
      markFrontendStartup("frontend: provider configs ready");
    }
  }, [providerConfigState.isLoading]);

  useEffect(() => {
    if (
      initialWorkspaceSettledLoggedRef.current ||
      projectCatalog.state === "loading" ||
      toolCatalog.state === "loading" ||
      providerCatalog.state === "loading" ||
      (providerConfigState.isLoading && !providerConfigState.error)
    ) {
      return;
    }

    initialWorkspaceSettledLoggedRef.current = true;
    markFrontendStartup("frontend: workspace initial content settled");
  }, [
    projectCatalog.state,
    providerCatalog.state,
    providerConfigState.error,
    providerConfigState.isLoading,
    toolCatalog.state,
  ]);

  useEffect(() => {
    if (
      initialCatalogsReadyLoggedRef.current ||
      projectCatalog.state !== "ready" ||
      toolCatalog.state !== "ready" ||
      providerCatalog.state !== "ready" ||
      providerConfigState.isLoading
    ) {
      return;
    }

    initialCatalogsReadyLoggedRef.current = true;
    markFrontendStartup("frontend: workspace initial catalogs ready");
  }, [
    projectCatalog.state,
    providerCatalog.state,
    providerConfigState.isLoading,
    toolCatalog.state,
  ]);

  useEffect(() => {
    if (activeSection !== "tools") return undefined;

    const reloadToolFolders = () => toolFolders.reload();
    reloadToolFolders();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        reloadToolFolders();
      }
    };
    window.addEventListener("focus", reloadToolFolders);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("focus", reloadToolFolders);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [activeSection, toolFolders.reload]);

  // ---- Ctrl+S 全局保存 ----
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        if (e.target instanceof HTMLElement && e.target.closest(".cm-editor")) {
          return;
        }
        e.preventDefault();
        const activeTabs = activeSection === "tools" ? toolDocumentTabs : projectDocumentTabs;
        void activeTabs.saveActiveTab();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [activeSection, projectDocumentTabs, toolDocumentTabs]);

  // ---- 工作区状态持久化 ----
  const activeSectionPid = projectCatalog.selectedProjectId;
  const activeToolFolder = toolFolders.selectedFolder;
  const activeToolsetId = toolFolders.displayedToolsetId;
  const projectWorkspaceTabs = useProjectWorkspaceTabsPersistence({
    documentTabs: projectDocumentTabs,
    isKnowledgeProject: projectCatalog.selectedProject?.project_kind === "knowledge",
    isRoleProject: projectCatalog.selectedProject?.project_kind === "role",
    isThemeProject: projectCatalog.selectedProject?.project_kind === "theme",
    projectId: activeSectionPid,
  });
  const toolWorkspaceTabs = useToolWorkspacePersistence({
    activeToolFolder,
    folderExpanded: !!activeToolFolder && toolFolders.expandedFolderId === activeToolFolder.project_id,
    activeToolsetId,
    browser: toolBrowser,
    documentTabs: toolDocumentTabs,
  });
  const activeToolWorkspaceKey = toolWorkspaceTabs.activeWorkspaceKey;
  const toolEntryFilePaths = useMemo(
    () => collectToolEntryFilePaths(toolBrowser.treeData),
    [toolBrowser.treeData],
  );

  const handleSectionSelect = useCallback((
    sectionId: HoverSidebarSectionId,
    direction: HoverSidebarTransitionDirection,
    explicitCatalogItemId?: string,
  ) => {
    if (sectionId === activeSection) {
      return;
    }
    void requestUnsavedTransition(
      [projectDocumentTabs, toolDocumentTabs],
      "switch",
      () => {
        const projectKind = getWorkspaceProjectKind(sectionId);
        if (explicitCatalogItemId && sectionId === "tools") {
          toolCatalog.selectToolset(explicitCatalogItemId);
        } else if (explicitCatalogItemId && projectKind) {
          projectCatalog.selectCategory(explicitCatalogItemId, {
            persistWorkspaceSelection: projectKind === "project",
          });
        } else if (projectKind) {
          projectCollections.activate(projectKind);
        }
        setSidePanelTransitionDirection(direction);
        setActiveSection(sectionId);
      },
    );
  }, [
    activeSection,
    projectCollections.activate,
    projectDocumentTabs,
    requestUnsavedTransition,
    projectCatalog.selectCategory,
    toolCatalog.selectToolset,
    toolDocumentTabs,
  ]);
  const handleSelectFunctionalModelSection = useCallback((
    sectionId: FunctionalModelSettingsSectionId,
  ) => {
    setActiveSettingsSectionId(sectionId);
    functionalModelSectionSelection.selectSection(sectionId);
  }, [functionalModelSectionSelection]);
  const handleSelectDefaultRolesSettings = useCallback(() => {
    setActiveSettingsSectionId("default-roles");
  }, []);
  const handleSelectTokenEstimationSettings = useCallback(() => {
    setActiveSettingsSectionId("token-estimation");
  }, []);
  const handleSelectLanguageSettings = useCallback(() => {
    setActiveSettingsSectionId("language");
  }, []);
  const handleSelectSoftwareUpdateSettings = useCallback(() => {
    setActiveSettingsSectionId("software-update");
  }, []);
  const handleSelectAnnouncementSettings = useCallback(() => {
    setActiveSettingsSectionId("announcements");
  }, []);
  const handleSelectGithubSettings = useCallback(() => {
    setActiveSettingsSectionId("github");
  }, []);
  const handleSelectGlobalMemorySettings = useCallback(() => {
    setActiveSettingsSectionId("global-memory");
  }, []);
  const handleOpenGithubSettings = useCallback(() => {
    setActiveSettingsSectionId("github");
    handleSectionSelect("settings", "down");
  }, [handleSectionSelect]);
  const workspaceNavigation = useMemo(
    () => ({ openGithubSettings: handleOpenGithubSettings }),
    [handleOpenGithubSettings],
  );
  const handleOpenReferencedProject = useCallback(async (target: ReferenceProject) => {
    const section = projectSections[target.project_kind];
    if (!section) throw new Error("无法识别这个项目所属的项目集。");
    await requestUnsavedTransition([projectDocumentTabs, toolDocumentTabs], "switch", () => {
      if (target.project_kind === "tool") {
        toolCatalog.selectToolset(target.category_id);
        toolFolders.expandFolder(target.project_id);
        shareWorkspaceSelection(target.project_id, null);
      } else {
        projectCatalog.selectCategory(target.category_id, { persistWorkspaceSelection: target.project_kind === "project" });
        projectCatalog.expandProject(target.project_id);
      }
      setActiveSection(section);
    });
  }, [requestUnsavedTransition, projectDocumentTabs, toolDocumentTabs, toolCatalog.selectToolset,
    toolFolders.expandFolder, projectCatalog.selectCategory, projectCatalog.expandProject]);
  const following = useFollowingSelection();
  const followed = useRef<typeof following>(null);
  const guardInProgress = useRef(false);
  useEffect(() => {
    if (!following) { followed.current = null; return; }
    const target = projectCatalog.items.find(item => item.project_id === following.project_id);
    if (!target || followed.current === following || guardInProgress.current) return;
    const section = projectSections[target.project_kind];
    const currentProject = activeSection === "tools" ? toolFolders.selectedFolderId : projectCatalog.selectedProjectId;
    if (section === activeSection && currentProject === target.project_id) {
      followed.current = following;
      return;
    }
    guardInProgress.current = true;
    void requestUnsavedTransition([projectDocumentTabs, toolDocumentTabs], "switch", () => {
      const latest = getFollowingSelection();
      if (!latest?.project_id) return;
      const item = projectCatalog.items.find(project => project.project_id === latest.project_id);
      if (!item) return;
      if (item.project_kind === "tool") {
        toolCatalog.selectToolset(item.category_id);
        toolFolders.selectFolder(item.project_id);
      } else {
        projectCatalog.selectProject(item.project_id, latest.session_id, true);
      }
      setActiveSection(projectSections[item.project_kind]);
    }).finally(() => {
      followed.current = getFollowingSelection();
      guardInProgress.current = false;
    });
  }, [following, activeSection, projectCatalog.items, projectCatalog.selectedProjectId, projectCatalog.selectProject,
    requestUnsavedTransition, projectDocumentTabs, toolDocumentTabs, toolCatalog.selectToolset,
    toolFolders.selectedFolderId, toolFolders.selectFolder]);

  const handleSelectNetworkSettings = useCallback(() => {
    setActiveSettingsSectionId("network");
  }, []);
  const handleSelectAccessManagementSettings = useCallback(() => {
    setActiveSettingsSectionId("access-management");
  }, []);
  const handleReferenceProjectFile = useCallback((file: ProjectFileDragData) => {
    projectFileReferenceRequestIdRef.current += 1;
    setProjectFileReferenceRequest({
      ...file,
      requestId: projectFileReferenceRequestIdRef.current,
    });
  }, []);
  useWorkspaceStatusPath({
    section: activeSection,
    collections: projectCollections.collections,
    toolFolders,
    projectTab: projectDocumentTabs.activeTab,
    toolTab: toolDocumentTabs.activeTab,
    sidePanelWidth: sidePanelLayout.sidePanelWidth,
  });

  const workspaceBodyStyle = {
    "--workspace-side-panel-width": `${sidePanelLayout.sidePanelWidth}px`,
  } as CSSProperties;
  return (
    <ReferenceProjectNavigationContext.Provider value={handleOpenReferencedProject}>
    <WorkspaceNavigationProvider value={workspaceNavigation}>
      <main className="workspace-page" aria-label="workspace">
      <WindowTitlebar onRequestClose={handleRequestCloseWindow} />
      <section className="workspace-page__body" style={workspaceBodyStyle}>
        <HoverSidebar
          activeSection={activeSection}
          onSelectSection={handleSectionSelect}
          projectCatalog={hoverSidebarProjectCatalog}
          knowledgeCatalog={hoverSidebarKnowledgeCatalog}
          experienceCatalog={hoverSidebarExperienceCatalog}
          roleCatalog={hoverSidebarRoleCatalog}
          providerCatalog={hoverSidebarProviderCatalog}
          themeCatalog={hoverSidebarThemeCatalog}
          themeControl={themeControl}
          toolCatalog={hoverSidebarToolCatalog}
        />
        <WorkspaceSidePanel
          activeSection={activeSection}
          activeSettingsSectionId={activeSettingsSectionId}
          documentTabs={projectDocumentTabs}
          projectCatalog={sidePanelProjectCatalog}
          knowledgeProjectCatalog={sidePanelKnowledgeProjectCatalog}
          experienceProjectCatalog={sidePanelExperienceProjectCatalog}
          roleProjectCatalog={sidePanelRoleProjectCatalog}
          themeProjectCatalog={sidePanelThemeProjectCatalog}
          providerProjectCatalog={sidePanelProviderProjectCatalog}
          providerCatalog={guardedProviderCatalog}
          onOpenProvider={handleOpenProvider}
          toolCatalog={sidePanelToolCatalog}
          toolBrowser={toolBrowser}
          toolDocumentTabs={toolDocumentTabs}
          toolFolders={guardedToolFolders}
          isFunctionalModelGroupOpen={functionalModelSectionSelection.isSectionGroupOpen}
          sidePanelWidth={sidePanelLayout.sidePanelWidth}
          transitionDirection={sidePanelTransitionDirection}
          onReferenceProjectFile={handleReferenceProjectFile}
          onSelectFunctionalModelSection={handleSelectFunctionalModelSection}
          onSelectGithubSettings={handleSelectGithubSettings}
          onSelectGlobalMemorySettings={handleSelectGlobalMemorySettings}
          onSelectLanguageSettings={handleSelectLanguageSettings}
          onSelectSoftwareUpdateSettings={handleSelectSoftwareUpdateSettings}
          onSelectAnnouncementSettings={handleSelectAnnouncementSettings}
          onSelectNetworkSettings={handleSelectNetworkSettings}
          onSelectAccessManagementSettings={handleSelectAccessManagementSettings}
          onSelectDefaultRolesSettings={handleSelectDefaultRolesSettings}
          onSelectTokenEstimationSettings={handleSelectTokenEstimationSettings}
          onToggleFunctionalModelGroup={functionalModelSectionSelection.toggleSectionGroup}
        />
        <div
          className={
            sidePanelLayout.isPanelResizing
              ? "workspace-page__panel-resizer workspace-page__panel-resizer--active"
              : "workspace-page__panel-resizer"
          }
          role="separator"
          aria-label="调整左侧面板宽度"
          aria-orientation="vertical"
          onPointerDown={sidePanelLayout.handleResizeStart}
          onDoubleClick={sidePanelLayout.resetWidth}
        />
        <WorkspaceCanvasPanel
          projectReferenceCatalog={projectReferenceCatalog}
          activeSection={activeSection}
          activeFunctionalModelSectionId={functionalModelSectionSelection.activeSectionId}
          activeSettingsSectionId={activeSettingsSectionId}
          activeThemeId={themeControl.activeThemeId}
          isThemeLoading={themeControl.isLoading}
          activeToolWorkspaceKey={activeToolWorkspaceKey}
          waitForToolWorkspaceReady={toolWorkspaceTabs.waitForWorkspaceReady}
          layoutPreferences={layoutPreferences}
          projectWorkspaceError={projectWorkspaceTabs.error}
          projectFileReferenceRequest={projectFileReferenceRequest}
          projectDocumentTabs={projectDocumentTabs}
          isRenamingProvider={
            providerCatalog.renamingProviderId === providerCatalog.selectedProviderId
          }
          isUpdatingProviderProtocol={
            providerCatalog.updatingProviderProtocolId ===
            providerCatalog.selectedProviderId
          }
          onRenameProvider={providerCatalog.renameProvider}
          onExpandProject={handleExpandProject}
          onCollapseProject={handleCollapseProject}
          onConfirmProjectSession={projectCatalog.confirmSessionSelection}
          onApplyTheme={themeControl.onSelectTheme}
          onLayoutPreferenceChange={handleLayoutPreferenceChange}
          onPrepareProject={handlePrepareProject}
          onSelectProjectCategory={handleSelectProjectCategory}
          onSelectProject={handleSelectProject}
          onSelectFunctionalModelSection={handleSelectFunctionalModelSection}
          onOpenToolFolder={handleOpenToolFolder}
          onCollapseToolFolder={handleCollapseToolFolder}
          onSelectToolFolder={handleSelectToolFolder}
          onReloadToolFolders={toolFolders.reload}
          onRevealToolFolder={toolFolders.revealToolFolder}
          onSelectToolset={handleSelectToolset}
          onToolManifestSaved={toolFolders.reload}
          onUpdateProviderProtocol={providerCatalog.updateProviderProtocol}
          providerConfigState={providerConfigState}
          providerModelDiscovery={providerModelDiscovery}
          providerExpandedProjectId={providerExpandedProject?.project_id ?? null}
          providerProjectCategories={providerProjectCategories}
          providerProjects={providerProjects}
          providerSelectedCategoryId={providerSelectedCategoryId}
          providerSelectedProject={providerSelectedProject}
          providerSelectedSessionId={providerSelectedSessionId}
          expandedProjectId={projectExpandedProject?.project_id ?? null}
          projectCategories={projectCategories}
          projects={ordinaryProjects}
          knowledgeExpandedProjectId={knowledgeExpandedProject?.project_id ?? null}
          knowledgeProjectCategories={knowledgeProjectCategories}
          knowledgeProjects={knowledgeProjects}
          knowledgeSelectedCategoryId={knowledgeSelectedCategoryId}
          knowledgeSelectedProject={knowledgeSelectedProject}
          knowledgeSelectedSessionId={knowledgeSelectedSessionId}
          experienceExpandedProjectId={experienceExpandedProject?.project_id ?? null}
          experienceProjectCategories={experienceProjectCategories}
          experienceProjects={experienceProjects}
          experienceSelectedCategoryId={experienceSelectedCategoryId}
          experienceSelectedProject={experienceSelectedProject}
          experienceSelectedSessionId={experienceSelectedSessionId}
          roleExpandedProjectId={roleExpandedProject?.project_id ?? null}
          roleProjectCategories={roleProjectCategories}
          roleProjects={roleProjects}
          roleSelectedCategoryId={roleSelectedCategoryId}
          roleSelectedProject={roleSelectedProject}
          roleSelectedSessionId={roleSelectedSessionId}
          themeExpandedProjectId={themeExpandedProject?.project_id ?? null}
          themeProjectCategories={themeProjectCategories}
          themeProjects={themeProjects}
          themeSelectedCategoryId={themeSelectedCategoryId}
          themeSelectedProject={themeSelectedProject}
          themeSelectedSessionId={themeSelectedSessionId}
          selectedCategoryId={projectSelectedCategoryId}
          selectedProject={projectSelectedProject}
          selectedSessionId={projectSelectedSessionId}
          selectedProvider={providerCatalog.selectedProvider}
          selectedToolFolder={toolFolders.selectedFolder}
          expandedToolFolder={toolFolders.expandedFolder}
          selectedToolset={toolCatalog.selectedToolset}
          toolFolders={toolFolders.items}
          toolFoldersError={toolFolders.error}
          toolFoldersReadonly={toolFolders.readonly}
          toolFoldersState={toolFolders.state}
          toolDocumentTabs={toolDocumentTabs}
          toolEntryFilePaths={toolEntryFilePaths}
          toolsets={toolCatalog.items}
          toolWorkspaceError={toolWorkspaceTabs.error}
        />
      </section>
      <WorkspaceUnsavedChangesModal modal={isExiting ? null : unsavedChangesModal} />
      <WorkspaceWindowCloseModal
        requestId={desktopCloseRequestRef.current?.requestId}
        error={windowCloseError}
        isExiting={isExiting}
        isBusy={isWindowCloseActionPending}
        isOpen={isWindowClosePromptOpen}
        onCancel={handleCancelWindowClose}
        onExit={handleExitWindow}
        onHideToTray={handleHideWindowToTray}
      />
      </main>
    </WorkspaceNavigationProvider>
    </ReferenceProjectNavigationContext.Provider>
  );
}

function getProviderIdFromProject(rootPath: string) {
  return rootPath.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? null;
}

function canModifyToolFolders(toolset: ReturnType<typeof useToolCatalog>["selectedToolset"]) {
  if (!toolset) return false;
  return !toolset.readonly;
}
