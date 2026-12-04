import { documentDisplayPath } from "../../../entities/editor/model/documentFilePath";
import { createUuid } from "../../../shared/model/createUuid";
import { writeWorkspaceViewCache } from "../../../shared/model/workspaceViewCache";
import { editorBrowser, watchBackgroundWebLocations } from "../../../shared/desktop/editorBrowser";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  DocumentFileSource,
  DocumentTab,
  EditorTabId,
  WorkspaceTabEntry,
} from "../../../entities/editor/model/editorDocument";
import type { EditorReferenceViewerPayload } from "../../../entities/editor/model/editorReference";
import type { ExplorerNode } from "../../../entities/explorer-node/model/explorerNode";
import {
  createProjectDocumentSource,
  type DocumentFileSourceRuntime,
  getProjectDocumentSourceKey,
  isProjectFileSource,
} from "./documentFileSources";
import { buildStandaloneFileTab, buildWorkspaceFileTab, hydrateWorkspaceFileTab } from "./documentFileTabs";
import { resolveDocumentPreview } from "./documentPreviewResolver";
import {
  getPathName,
  getTabFilePath,
  getTabSourceKey,
  isPinnedDocumentTab,
  tabCloseBlockReason,
  isProjectConversationOverviewTab,
  isToolDashboardTabForSource,
  isWorkspacePathAffected,
  makeStandaloneTabId,
  makeTabId,
  normalizeWorkspacePath,
  resolveRenamedTabId,
} from "./documentTabUtils";
import { HttpRequestError } from "../../../services/http/httpClient";
import { readWorkspaceAfterWrites, saveBackgroundWebLocation } from "../../../services/project/saveProjectWorkspaceState";
import { getProjectWorkspaceState } from "../../../services/project/getProjectWorkspaceState";
import {
  buildToolDashboardTab,
  doesToolDashboardViewNeedContent,
  getToolDashboardViewFromTab,
  invalidateLoadedToolDashboardTab,
  isToolCatalogMetadataPath,
  makeToolDashboardTabId,
  publishToolCatalogMetadataChange,
  readToolDashboardContent,
  saveToolDashboardContent,
  TOOL_MANIFEST_FILE,
  type ToolDashboardView,
} from "./documentToolDashboardTabs";
import { useDocumentTabFileSync } from "./useDocumentTabFileSync";
import { useDocumentTabRestore } from "./useDocumentTabRestore";
import { createHomeTab, createWebTab, isOverviewEditorTab, isWebHomeTab, readOverviewTabs, restoreWorkspaceTabEntries, snapshotWorkspaceTabs, webKey, webTabTitle } from "./workspaceTabEntries";
import { useDocumentReveal } from "./useDocumentReveal";
import {
  markDocumentTextContentAccessed,
  pruneDocumentTextContentCache,
} from "./documentTextContentCache";
import {
  buildVirtualConversationBranchesTab,
  buildVirtualConversationDataTab,
  buildVirtualHtmlPreviewTab,
  buildVirtualMemoryDashboardTab,
  buildVirtualProjectConversationOverviewTab,
  buildVirtualProjectKnowledgeContentTab,
  buildVirtualProjectRoleConfigurationTab,
  buildVirtualProjectThemeConfigurationTab,
  buildVirtualReferenceViewerTab,
} from "./documentVirtualTabs";

export function useDocumentTabs(projectId: string | null, group = "projects", workspaceRoot = "") {
  const [initial] = useState(() => restoreWorkspaceTabEntries(
    projectId === null ? readOverviewTabs(group) : [], [], [], projectId, group, true,
  ));
  const [tabs, setTabs] = useState<DocumentTab[]>(initial.tabs);
  const [activeTabId, setActiveTabId] = useState<EditorTabId | null>(initial.savedActiveId);
  const webTabsOnEntry = useRef<{ keys: Set<string>; activeId: string | null } | null>({
    keys: new Set(initial.tabs.map(webKey)), activeId: initial.savedActiveId,
  });
  const tabsRef = useRef(tabs);
  const webTabIds = useRef(new Set<string>());
  // Tab UUIDs are never reused. A stale workspace read must not reopen a locally closed page.
  const closedWebTabIds = useRef(new Set<string>());
  const currentProject = useRef(projectId);
  const currentRoot = useRef(workspaceRoot);
  const parkedTabs = useRef(new Map<string | null, { tabs: DocumentTab[]; activeId: EditorTabId | null; root: string }>());
  const activeTabIdRef = useRef(activeTabId);
  const restoreRequestIdRef = useRef(0);
  const fileLoadRequestIdsRef = useRef(new Map<EditorTabId, number>());
  const loadedToolDashboardTabIdsRef = useRef(new Set<EditorTabId>());

  useLayoutEffect(() => {
    const retained = new Set(tabs.filter(tab => tab.kind === "web" && !isWebHomeTab(tab)).map(tab => tab.id));
    for (const workspace of parkedTabs.current.values()) {
      for (const tab of workspace.tabs) if (tab.kind === "web" && !isWebHomeTab(tab)) retained.add(tab.id);
    }
    for (const id of webTabIds.current) {
      if (!retained.has(id)) {
        closedWebTabIds.current.add(id);
        void editorBrowser.close(id);
      }
    }
    webTabIds.current = retained;
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => () => {
    for (const id of webTabIds.current) void editorBrowser.close(id);
  }, []);

  useLayoutEffect(() => {
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);

  useLayoutEffect(() => {
    if (currentProject.current === projectId) {
      currentRoot.current = workspaceRoot;
      return;
    }
    const parked = parkedTabs.current;
    const retained = tabsRef.current.filter(isOverviewEditorTab);
    if (retained.length) {
      parked.set(currentProject.current, {
        tabs: retained,
        root: currentRoot.current,
        activeId: retained.find(tab => tab.id === activeTabIdRef.current)?.id ?? null,
      });
    }
    let returning = parked.get(projectId);
    if (!returning && projectId === null) {
      const overview = restoreWorkspaceTabEntries(readOverviewTabs(group), [], [], null, group, true);
      returning = { tabs: overview.tabs, activeId: overview.savedActiveId, root: "" };
    }
    parked.delete(projectId);
    currentProject.current = projectId;
    currentRoot.current = workspaceRoot;
    restoreRequestIdRef.current += 1;
    fileLoadRequestIdsRef.current.clear();
    tabsRef.current = [...tabsRef.current.filter(tab => !isOverviewEditorTab(tab)), ...(returning?.tabs ?? [createHomeTab(projectId, group)])];
    activeTabIdRef.current = returning?.activeId ?? null;
    webTabsOnEntry.current = {
      keys: new Set(returning?.tabs.filter(tab => tab.kind === "web").map(webKey)), activeId: activeTabIdRef.current,
    };
    setTabs(tabsRef.current);
    setActiveTabId(activeTabIdRef.current);
  }, [group, projectId, workspaceRoot]);

  useLayoutEffect(() => {
    if (projectId !== null || tabs !== tabsRef.current) return;
    try {
      const entries = snapshotWorkspaceTabs(tabs, activeTabId, null, () => null);
      writeWorkspaceViewCache(`tiance.overview-tabs.${group}`, JSON.stringify(entries));
    } catch { /* Storage may be unavailable in a private browser. */ }
  }, [projectId, tabs, activeTabId, group]);

  const replaceWorkspaceFiles = useCallback((files: DocumentTab[], activeFileId: EditorTabId | null, entries?: WorkspaceTabEntry[]) => {
    const webTabs = tabsRef.current.filter(tab => tab.kind === "web");
    const scope = currentProject.current;
    const entry = entries === undefined ? null : webTabsOnEntry.current;
    const liveKeys = new Set(webTabs.map(webKey));
    // Respect tabs closed locally while disk state was loading.
    const saved = (entries ?? []).filter(tab => tab.kind !== "web" || !entry?.keys.has(tab.id) || liveKeys.has(tab.id));
    const { tabs: nextTabs, savedActiveId } = restoreWorkspaceTabEntries(saved, files, webTabs, scope, group, Boolean(entry));
    if (entries !== undefined) webTabsOnEntry.current = null;
    const activeWebId = entry && activeTabIdRef.current === entry.activeId
      ? savedActiveId : webTabs.find(tab => tab.id === activeTabIdRef.current)?.id ?? null;
    tabsRef.current = nextTabs;
    activeTabIdRef.current = activeWebId ?? activeFileId;
    setTabs(nextTabs);
    setActiveTabId(activeTabIdRef.current);
    return activeWebId;
  }, [group]);

  const resetWorkspaceFiles = useCallback(() => {
    restoreRequestIdRef.current += 1;
    fileLoadRequestIdsRef.current.clear();
    if (currentProject.current === null) {
      const overviewTabs = tabsRef.current.filter(tab => tab.projectId === null && isOverviewEditorTab(tab));
      const active = overviewTabs.find(tab => tab.id === activeTabIdRef.current)?.id ?? null;
      tabsRef.current = overviewTabs;
      activeTabIdRef.current = active;
      setTabs(overviewTabs);
      setActiveTabId(active);
    } else {
      replaceWorkspaceFiles([], null);
    }
  }, [replaceWorkspaceFiles]);

  const getSnapshot = useCallback(() => ({
    activeTabId: activeTabIdRef.current,
    tabs: tabsRef.current,
  }), []);

  const findOpenWebPage = useCallback((owner: string, key: string) => {
    const current = currentProject.current === owner;
    const parked = current ? undefined : parkedTabs.current.get(owner);
    const candidates = current ? tabsRef.current : parked?.tabs;
    const tab = candidates?.find(item => item.kind === "web" && item.projectId === owner &&
      webKey(item) === key && item.displayPath && !isWebHomeTab(item));
    return tab ? { id: tab.id, url: tab.displayPath, root: current ? currentRoot.current : parked!.root } : null;
  }, []);

  const restoreBackgroundWebPage = useCallback(async (owner: string, key: string, signal: AbortSignal) => {
    if ((currentProject.current === owner && !webTabsOnEntry.current) || findOpenWebPage(owner, key)) return;
    // open_url on a background project records the tab in its workspace before a WebView exists.
    const state = await readWorkspaceAfterWrites(owner);
    const entry = state.open_tabs?.find(item => item.kind === "web" && item.id === key);
    if (entry?.kind !== "web" || !entry.url) return;
    signal.throwIfAborted();
    const tab = createWebTab(owner, group, entry);
    if (isWebHomeTab(tab) || closedWebTabIds.current.has(tab.id)) return;
    const root = (currentProject.current === owner ? currentRoot.current : parkedTabs.current.get(owner)?.root)
      || state.root_path || (await getProjectWorkspaceState(owner)).root_path;
    signal.throwIfAborted();
    if (!root) throw new Error("无法取得目标网页所属的工作区目录。");
    if (closedWebTabIds.current.has(tab.id) || findOpenWebPage(owner, key)) return;
    if (currentProject.current === owner) {
      if (!webTabsOnEntry.current || tabsRef.current.some(item => item.id === tab.id)) return;
      currentRoot.current = root;
      tabsRef.current = [...tabsRef.current, tab];
      setTabs(tabsRef.current);
      return;
    }
    const workspace = parkedTabs.current.get(owner) ?? { tabs: [createHomeTab(owner, group)], activeId: null, root };
    if (workspace.tabs.some(tab => tab.kind === "web" && webKey(tab) === key)) return;
    workspace.tabs.push(tab);
    workspace.root = root;
    parkedTabs.current.set(owner, workspace);
    webTabIds.current.add(tab.id);
  }, [findOpenWebPage, group]);

  const {
    refreshTabContent,
    registerFileSource,
    renameWorkspacePath,
    resolveFileSourceRuntime,
  } = useDocumentTabFileSync({
    activeTabIdRef,
    fileLoadRequestIdsRef,
    setActiveTabId,
    setTabs,
    tabs,
    tabsRef,
  });

  const {
    restoreTabs,
    restoreWorkspaceTabs,
  } = useDocumentTabRestore({
    registerFileSource,
    restoreRequestIdRef,
    replaceWorkspaceFiles,
  });
  const openWorkspaceFile = useCallback(async (
    node: ExplorerNode,
    sourceRuntime: DocumentFileSourceRuntime,
    options?: { filePath?: string | null },
  ) => {
    const preview = resolveDocumentPreview(node);

    const runtime = registerFileSource(sourceRuntime);
    const filePath = normalizeWorkspacePath(options?.filePath ?? node.path);
    if (!filePath) return;

    const tabId = makeTabId(runtime.source.key, filePath);
    const existing = tabsRef.current.find((tab) => tab.id === tabId);
    if (existing) {
      activeTabIdRef.current = tabId;
      setActiveTabId(tabId);
      const nextTabs = tabsRef.current.map((tab) =>
        tab.id === tabId ? markDocumentTextContentAccessed(tab) : tab,
      );
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      if (existing.kind === "text" && existing.saveState !== "saving") {
        void refreshTabContent(tabId, runtime, filePath, "keep");
      }
      return;
    }

    const newTab = buildWorkspaceFileTab(node, runtime.source, filePath, preview);
    const nextTabs = [...tabsRef.current, newTab];
    tabsRef.current = nextTabs;
    activeTabIdRef.current = tabId;
    setTabs(nextTabs);
    setActiveTabId(tabId);

    if (preview.kind === "text") {
      await refreshTabContent(tabId, runtime, filePath);
    }
  }, [refreshTabContent, registerFileSource]);

  const openNode = useCallback(async (
    node: ExplorerNode,
    options?: {
      filePath?: string | null;
      fileSource?: DocumentFileSourceRuntime | null;
      projectId?: string | null;
      projectFilePath?: string | null;
    },
  ) => {
    if (options?.fileSource) {
      await openWorkspaceFile(node, options.fileSource, {
        filePath: options.filePath ?? options.projectFilePath ?? node.path,
      });
      return;
    }

    const projectId = options?.projectId ?? null;
    if (projectId) {
      await openWorkspaceFile(node, createProjectDocumentSource(projectId), {
        filePath: options?.projectFilePath ?? options?.filePath ?? node.path,
      });
      return;
    }

    const preview = resolveDocumentPreview(node);
    if (preview.kind !== "text") return;
    const filePath = normalizeWorkspacePath(options?.filePath ?? node.path);
    if (!filePath) return;
    const tabId = makeStandaloneTabId(filePath);
    const existing = tabsRef.current.find((tab) => tab.id === tabId);
    if (existing) {
      activeTabIdRef.current = tabId;
      setActiveTabId(tabId);
      const nextTabs = tabsRef.current.map((tab) =>
        tab.id === tabId ? markDocumentTextContentAccessed(tab) : tab,
      );
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      return;
    }
    const newTab = buildStandaloneFileTab(node, filePath, preview);
    const nextTabs = [...tabsRef.current, newTab];
    tabsRef.current = nextTabs;
    activeTabIdRef.current = tabId;
    setTabs(nextTabs);
    setActiveTabId(tabId);
  }, [openWorkspaceFile]);

  const toggleTabLock = useCallback((tabId: EditorTabId) => {
    const tab = tabsRef.current.find(item => item.id === tabId);
    if (!tab || isPinnedDocumentTab(tab)) return;
    const next = tabsRef.current.map(item => item === tab ? { ...item, locked: !tab.locked } : item);
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const closeTab = useCallback((tabId: EditorTabId) => {
    const currentTabs = tabsRef.current;
    const idx = currentTabs.findIndex((tab) => tab.id === tabId);
    if (idx < 0 || tabCloseBlockReason(currentTabs[idx])) return;
    const nextTabs = currentTabs.filter((tab) => tab.id !== tabId);
    fileLoadRequestIdsRef.current.delete(tabId);
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    if (activeTabIdRef.current === tabId) {
      const nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null;
      activeTabIdRef.current = nextActive;
      setActiveTabId(nextActive);
    }
  }, []);

  const releaseClosedWebTabs = useCallback((owner: string, keys: string[]) => {
    const workspace = parkedTabs.current.get(owner);
    const ids = new Set(keys.map(key => `web:${group}:${owner}:${key}`));
    if (workspace) {
      workspace.tabs = workspace.tabs.filter(tab => !ids.has(tab.id));
      if (workspace.activeId && ids.has(workspace.activeId)) workspace.activeId = null;
    }
    for (const id of ids) {
      if (owner === currentProject.current) {
        const live = tabsRef.current.find(tab => tab.id === id);
        if (live && tabCloseBlockReason(live)) continue;
        closeTab(id);
      }
      closedWebTabIds.current.add(id);
      if (webTabIds.current.delete(id)) void editorBrowser.close(id);
    }
  }, [closeTab, group]);

  const closeTabs = useCallback((keepId?: EditorTabId, webOnly = false) => {
    const current = tabsRef.current;
    if (keepId && !current.some(tab => tab.id === keepId)) return;
    if (!keepId && !webOnly) restoreRequestIdRef.current += 1;
    const remaining = current.filter(tab => {
      if (tab.id === keepId || tabCloseBlockReason(tab) || (webOnly && tab.kind !== "web")) return true;
      fileLoadRequestIdsRef.current.delete(tab.id);
      return false;
    });
    const active = keepId ?? (remaining.some(tab => tab.id === activeTabIdRef.current)
      ? activeTabIdRef.current : remaining[0]?.id ?? null);
    tabsRef.current = remaining;
    activeTabIdRef.current = active;
    setTabs(remaining);
    setActiveTabId(active);
  }, []);

  const closeOtherTabs = useCallback((id: EditorTabId, webOnly = false) => closeTabs(id, webOnly), [closeTabs]);
  const closeAllTabs = useCallback((options?: { webOnly?: boolean }) => closeTabs(undefined, options?.webOnly), [closeTabs]);

  const loadToolDashboardTabContent = useCallback(async (
    runtime: DocumentFileSourceRuntime,
    tabId: EditorTabId,
    view: ToolDashboardView,
    options: { force?: boolean } = {},
  ) => {
    if (!doesToolDashboardViewNeedContent(view)) return;
    const current = tabsRef.current.find((tab) => tab.id === tabId);
    if (current?.isDirty) return;
    if (!current && !options.force) return;
    if (!options.force && loadedToolDashboardTabIdsRef.current.has(tabId)) return;

    const requestId = (fileLoadRequestIdsRef.current.get(tabId) ?? 0) + 1;
    fileLoadRequestIdsRef.current.set(tabId, requestId);
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === tabId
          ? { ...tab, saveState: "saving" as const, saveError: null }
          : tab,
      ),
    );

    try {
      const content = await readToolDashboardContent(runtime, view);
      if (fileLoadRequestIdsRef.current.get(tabId) !== requestId) return;
      loadedToolDashboardTabIdsRef.current.add(tabId);
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
              ...tab,
              content,
              savedContent: content,
              textContentAccessedAt: Date.now(),
              textContentLoaded: true,
              isDirty: false,
              isMissing: false,
              mtimeMs: null,
              saveState: "idle" as const,
              saveError: null,
            }
            : tab,
        ),
      );
    } catch (err) {
      if (fileLoadRequestIdsRef.current.get(tabId) !== requestId) return;
      loadedToolDashboardTabIdsRef.current.delete(tabId);
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
              ...tab,
              saveState: "error" as const,
              saveError: err instanceof Error ? err.message : "读取工具看板失败。",
            }
            : tab,
        ),
      );
    }
  }, []);

  const selectTab = useCallback((tabId: EditorTabId | null) => {
    if (tabId === null) {
      activeTabIdRef.current = null;
      setActiveTabId(null);
      return;
    }
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab) return;
    activeTabIdRef.current = tabId;
    setActiveTabId(tabId);
    const nextTabs = tabsRef.current.map((item) =>
      item.id === tabId ? markDocumentTextContentAccessed(item) : item,
    );
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    if (!isPinnedDocumentTab(tab)) return;
    const runtime = resolveFileSourceRuntime(tab.fileSource);
    if (!runtime) return;
    void loadToolDashboardTabContent(runtime, tabId, getToolDashboardViewFromTab(tab));
  }, [loadToolDashboardTabContent, resolveFileSourceRuntime]);

  const renameProjectPath = useCallback((
    projectId: string,
    previousPath: string,
    nextPath: string,
  ) => {
    renameWorkspacePath(getProjectDocumentSourceKey(projectId), previousPath, nextPath);
  }, [renameWorkspacePath]);

  const { revealProjectFile, revealReference } = useDocumentReveal({ getSnapshot, openNode, selectTab, tabs, activeTabId, setTabs });

  const openWebTab = useCallback((url: string, projectId: string | null) => {
    const tab = createWebTab(projectId, group, { kind: "web", id: createUuid(), url, title: "", active: true });
    const id = tab.id;
    tabsRef.current = [...tabsRef.current, tab];
    activeTabIdRef.current = id;
    setTabs(tabsRef.current);
    setActiveTabId(id);
    return id;
  }, [group]);

  const updateWebTab = useCallback((id: string, url: string, title: string, favicon?: string) => {
    setTabs(previous => previous.map(tab => {
      if (tab.id !== id || isWebHomeTab(tab)) return tab;
      const nextTitle = webTabTitle(url, title);
      if (url) {
        const nextIcon = favicon ?? (tab.displayPath === url ? tab.favicon : undefined);
        return { ...tab, displayPath: url, title: nextTitle, favicon: nextIcon || undefined, webHomeReturnPage: undefined };
      }
      if (!tab.displayPath) return tab;
      return {
        ...tab, displayPath: "", title: nextTitle, favicon: undefined,
        webHomeReturnPage: { url: tab.displayPath, title: tab.title, favicon: tab.favicon },
      };
    }));
  }, []);

  useEffect(() => watchBackgroundWebLocations((id, state) => {
    const prefix = `web:${group}:`;
    if (!id.startsWith(prefix) || !state.url) return;
    const owner = id.slice(prefix.length, id.lastIndexOf(":")) || null;
    const parked = parkedTabs.current.get(owner);
    const local = owner === currentProject.current;
    const tab = (local ? tabsRef.current : parked?.tabs)?.find(item => item.id === id);
    if (!tab?.displayPath || isWebHomeTab(tab)) return;
    const title = webTabTitle(state.url, state.title);
    const favicon = state.favicon || undefined;
    if (tab.displayPath === state.url && tab.title === title && tab.favicon === favicon) return;
    if (local) {
      updateWebTab(id, state.url, state.title, state.favicon);
    } else if (parked) {
      parked.tabs = parked.tabs.map(item => item !== tab ? item : { ...tab, displayPath: state.url, title, favicon });
      if (owner) void saveBackgroundWebLocation(owner, webKey(tab), state.url, title, favicon)
        .catch(error => console.warn("后台网页地址保存失败", error));
    }
  }), [group, updateWebTab]);

  const openVirtualHtmlPreview = useCallback((html: string, options?: { projectId?: string | null }) => {
    const newTab = buildVirtualHtmlPreviewTab(html, {
      projectId: options?.projectId ?? null,
    });
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  }, []);

  const openVirtualMemoryDashboard = useCallback((
    scope: "global" | "project",
    options?: { projectId?: string | null },
  ) => {
    const newTab = buildVirtualMemoryDashboardTab({
      projectId: options?.projectId ?? null,
      scope,
    });
    const existing = tabsRef.current.find((tab) => tab.id === newTab.id);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  }, []);

  const openVirtualConversationBranches = useCallback((projectId: string) => {
    const newTab = buildVirtualConversationBranchesTab({ projectId });
    const existing = tabsRef.current.find((tab) => tab.id === newTab.id);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  }, []);

  const openVirtualConversationData = useCallback((options: {
    content: string;
    fileName: string;
    projectId: string;
    revisionMs: number;
    sessionId: string | null;
    totalCount?: number | null;
    page?: number | null;
    pageSize?: number | null;
    totalPages?: number | null;
    hasPrevious?: boolean;
    hasNext?: boolean;
  }) => {
    const newTab = buildVirtualConversationDataTab(options);
    const existing = tabsRef.current.find((tab) => tab.id === newTab.id);
    if (existing) {
      setTabs((current) => current.map((tab) => (
        tab.id === newTab.id ? { ...newTab, locked: tab.locked } : tab
      )));
      setActiveTabId(existing.id);
      return;
    }
    setTabs((current) => [...current, newTab]);
    setActiveTabId(newTab.id);
  }, []);

  const ensureProjectConversationOverview = useCallback((
    projectId: string,
    options: { activate?: boolean } = {},
  ) => {
    const overviewTab = buildVirtualProjectConversationOverviewTab(projectId);
    setTabs((prev) => prev.some(tab => tab.id === overviewTab.id) ? prev : [
      overviewTab,
      ...prev,
    ]);
    if (options.activate) {
      setActiveTabId(overviewTab.id);
    }
  }, []);

  const ensureProjectMemoryDashboard = useCallback((projectId: string, activate: boolean) => {
    const memoryTab = buildVirtualMemoryDashboardTab({ projectId, scope: "project" });
    setTabs((prev) => {
      if (prev.some(tab => tab.id === memoryTab.id)) return prev;
      const index = prev.findIndex(tab => tab.projectId === projectId && isProjectConversationOverviewTab(tab)) + 1;
      return [...prev.slice(0, index), memoryTab, ...prev.slice(index)];
    });
    if (activate) setActiveTabId(memoryTab.id);
  }, []);

  const ensureProjectKnowledgeContent = useCallback((
    projectId: string,
    options: { activate?: boolean } = {},
  ) => {
    const contentTab = buildVirtualProjectKnowledgeContentTab(projectId);
    setTabs((prev) => [
      contentTab,
      ...prev.filter((tab) => tab.id !== contentTab.id),
    ]);
    if (options.activate) {
      setActiveTabId(contentTab.id);
    }
  }, []);

  const ensureProjectRoleConfiguration = useCallback((
    projectId: string,
    options: { activate?: boolean } = {},
  ) => {
    const configurationTab = buildVirtualProjectRoleConfigurationTab(projectId);
    setTabs((prev) => [
      configurationTab,
      ...prev.filter((tab) => tab.id !== configurationTab.id),
    ]);
    if (options.activate) {
      setActiveTabId(configurationTab.id);
    }
  }, []);

  const ensureProjectThemeConfiguration = useCallback((
    projectId: string,
    options: { activate?: boolean } = {},
  ) => {
    const configurationTab = buildVirtualProjectThemeConfigurationTab(projectId);
    setTabs((prev) => [
      configurationTab,
      ...prev.filter((tab) => tab.id !== configurationTab.id),
    ]);
    if (options.activate) {
      setActiveTabId(configurationTab.id);
    }
  }, []);

  const openVirtualReferenceViewer = useCallback((
    payload: EditorReferenceViewerPayload,
    options?: { projectId?: string | null; resolution?: DocumentTab["referenceResolution"] },
  ) => {
    const newTab = buildVirtualReferenceViewerTab(payload, {
      projectId: options?.projectId ?? null,
    });
    newTab.referenceResolution = options?.resolution;
    const existing = tabsRef.current.find((tab) => tab.id === newTab.id);
    if (existing) {
      setTabs((current) => current.map(tab => tab.id === newTab.id ? { ...newTab, locked: tab.locked } : tab));
      setActiveTabId(existing.id);
      return;
    }
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  }, []);

  const openToolDashboard = useCallback(async (
    sourceRuntime: DocumentFileSourceRuntime,
    options?: {
      activeView?: ToolDashboardView | null;
      title?: string | null;
    },
  ) => {
    const runtime = registerFileSource(sourceRuntime);
    const basicsTabId = makeToolDashboardTabId(runtime.source.key, "basics");
    const permissionsTabId = makeToolDashboardTabId(runtime.source.key, "permissions");
    const examplesTabId = makeToolDashboardTabId(runtime.source.key, "examples");
    const dependenciesTabId = makeToolDashboardTabId(runtime.source.key, "dependencies");
    const callRecordsTabId = makeToolDashboardTabId(runtime.source.key, "callRecords");
    const obsoleteInjectionTabId = `${runtime.source.key}:__tool_dashboard_injection__` as EditorTabId;
    const obsoleteReturnsTabId = `${runtime.source.key}:__tool_dashboard_returns__` as EditorTabId;
    const title = options?.title ?? runtime.source.label ?? "工具";

    setTabs((prev) => {
      const existingBasics = prev.find((tab) => tab.id === basicsTabId);
      const existingPermissions = prev.find((tab) => tab.id === permissionsTabId);
      const existingExamples = prev.find((tab) => tab.id === examplesTabId);
      const existingDependencies = prev.find((tab) => tab.id === dependenciesTabId);
      const existingCallRecords = prev.find((tab) => tab.id === callRecordsTabId);
      const basicsTab = buildToolDashboardTab(runtime.source, title, "basics", existingBasics);
      const permissionsTab = buildToolDashboardTab(runtime.source, title, "permissions", existingPermissions);
      const examplesTab = buildToolDashboardTab(runtime.source, title, "examples", existingExamples);
      const dependenciesTab = buildToolDashboardTab(runtime.source, title, "dependencies", existingDependencies);
      const callRecordsTab = buildToolDashboardTab(runtime.source, title, "callRecords", existingCallRecords);
      const remaining = prev.filter((tab) =>
        tab.id !== basicsTabId &&
        tab.id !== permissionsTabId &&
        tab.id !== examplesTabId &&
        tab.id !== dependenciesTabId &&
        tab.id !== callRecordsTabId &&
        tab.id !== obsoleteInjectionTabId &&
        tab.id !== obsoleteReturnsTabId
      );
      const sourceIndex = remaining.findIndex((tab) => tab.fileSource?.key === runtime.source.key);
      if (sourceIndex < 0) {
        return [basicsTab, permissionsTab, examplesTab, dependenciesTab, callRecordsTab, ...remaining];
      }
      return [
        ...remaining.slice(0, sourceIndex),
        basicsTab,
        permissionsTab,
        examplesTab,
        dependenciesTab,
        callRecordsTab,
        ...remaining.slice(sourceIndex),
      ];
    });
    const activeView = options?.activeView === undefined ? "basics" : options.activeView;
    if (activeView) {
      const activeTabId = makeToolDashboardTabId(runtime.source.key, activeView);
      setActiveTabId(activeTabId);
      void loadToolDashboardTabContent(runtime, activeTabId, activeView, { force: true });
    }
  }, [loadToolDashboardTabContent, registerFileSource]);

  const updateTabContent = useCallback((tabId: EditorTabId, content: string) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === tabId
          ? {
            ...tab,
            content,
            isDirty: content !== tab.savedContent,
            saveState: "idle" as const,
            saveError: null,
            textContentAccessedAt: Date.now(),
            textContentLoaded: true,
          }
          : tab,
      ),
    );
  }, []);

  const markTabDirty = useCallback((tabId: EditorTabId) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === tabId && !tab.isDirty
          ? { ...tab, isDirty: true, saveState: "idle" as const, saveError: null }
          : tab,
      ),
    );
  }, []);

  const discardTabChanges = useCallback(async (tabId: EditorTabId) => {
    const current = tabsRef.current.find((tab) => tab.id === tabId);
    if (!current || !current.isDirty) return true;

    const nextTabs = tabsRef.current.map((tab) =>
      tab.id === tabId
        ? {
            ...tab,
            content: tab.savedContent,
            isDirty: false,
            externalChange: null,
            saveState: "idle" as const,
            saveError: null,
          }
        : tab,
    );
    tabsRef.current = nextTabs;
    setTabs(nextTabs);

    const runtime = resolveFileSourceRuntime(current.fileSource);
    const filePath = normalizeWorkspacePath(getTabFilePath(current) ?? "");
    if (current.kind === "text" && !isPinnedDocumentTab(current) && runtime && filePath) {
      await refreshTabContent(tabId, runtime, filePath);
    }
    return true;
  }, [refreshTabContent, resolveFileSourceRuntime]);

  const markTabMissing = useCallback((tabId: EditorTabId) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === tabId
          ? {
            ...tab,
            isMissing: true,
            saveState: tab.saveState === "saving" ? "saving" : "error",
            saveError: "找不到文件，请检查路径或确认文件是否已移动、删除。",
          }
          : tab,
      ),
    );
  }, []);

  const saveTab = useCallback(async (tabId: EditorTabId, contentSnapshot?: string) => {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    const runtime = tab ? resolveFileSourceRuntime(tab.fileSource) : null;
    const isPinned = isPinnedDocumentTab(tab);
    const sourceKey = isPinned ? getTabSourceKey(tab) : null;
    const filePath = normalizeWorkspacePath(
      getTabFilePath(tab) ?? (isPinned ? TOOL_MANIFEST_FILE : ""),
    );
    if (!tab || tab.kind !== "text" || !runtime || !filePath) return false;
    if (!tab.textContentLoaded) {
      void refreshTabContent(tab.id, runtime, filePath);
      return false;
    }
    const savedSnapshot = contentSnapshot ?? tab.content;

    setTabs((prev) =>
      prev.map((item) =>
        item.id === tabId
          ? {
            ...item,
            content: savedSnapshot,
            isDirty: savedSnapshot !== item.savedContent,
            saveState: "saving" as const,
            saveError: null,
            textContentAccessedAt: Date.now(),
            textContentLoaded: true,
          }
          : item,
      ),
    );

    try {
      const api = runtime.getApi();
      const savedNodes = isPinned
        ? await saveToolDashboardContent(runtime, savedSnapshot, getToolDashboardViewFromTab(tab))
        : [await api.saveTextFile(filePath, savedSnapshot, { expectedMtimeMs: tab.mtimeMs })];
      for (const node of savedNodes) {
        runtime.publishSavedNode?.(node);
      }
      const primaryNode = savedNodes.find((item) => normalizeWorkspacePath(item.path) === filePath) ?? savedNodes[0];
      const savedFilePath = normalizeWorkspacePath(primaryNode.path || filePath);
      const savedMtimeMs = typeof primaryNode.mtime_ms === "number" ? primaryNode.mtime_ms : null;
      if (isPinned) {
        loadedToolDashboardTabIdsRef.current.add(tabId);
      }
      if (isPinned || isToolCatalogMetadataPath(filePath)) {
        publishToolCatalogMetadataChange(runtime.source);
      }
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? {
              ...item,
              content: item.content === savedSnapshot ? savedSnapshot : item.content,
              displayPath: isPinnedDocumentTab(item) ? item.displayPath : documentDisplayPath(item.fileSource, savedFilePath),
              filePath: isPinnedDocumentTab(item) ? item.filePath : savedFilePath,
              projectFilePath: isProjectFileSource(item.fileSource, item.projectId)
                ? savedFilePath
                : item.projectFilePath,
              savedContent: savedSnapshot,
              textContentAccessedAt: Date.now(),
              textContentLoaded: true,
              assetVersion: null,
              mtimeMs: savedMtimeMs,
              isDirty: item.content !== savedSnapshot,
              isMissing: false,
              externalChange: null,
              saveState: item.content === savedSnapshot ? "saved" as const : "idle" as const,
              saveError: null,
            }
            : sourceKey && isPinned && isToolDashboardTabForSource(item, sourceKey) && !item.isDirty
              ? invalidateLoadedToolDashboardTab(item, loadedToolDashboardTabIdsRef.current)
            : item,
        ),
      );
      return true;
    } catch (err) {
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? { ...item, saveState: "error" as const, saveError: err instanceof Error ? err.message : "保存失败" }
            : item,
        ),
      );
      return false;
    }
  }, [refreshTabContent, resolveFileSourceRuntime]);

  const overwriteExternalChange = useCallback(async (tabId: EditorTabId) => {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    const runtime = tab ? resolveFileSourceRuntime(tab.fileSource) : null;
    const filePath = normalizeWorkspacePath(getTabFilePath(tab) ?? "");
    if (!tab || tab.kind !== "text" || !runtime || !filePath || !tab.externalChange) return false;

    const contentSnapshot = tab.content;
    setTabs((prev) =>
      prev.map((item) =>
        item.id === tabId
          ? { ...item, saveState: "saving" as const, saveError: null }
          : item,
      ),
    );

    try {
      const savedNode = await runtime.getApi().saveTextFile(filePath, contentSnapshot, {
        expectedMtimeMs: tab.externalChange.mtimeMs,
      });
      runtime.publishSavedNode?.(savedNode);
      const savedFilePath = normalizeWorkspacePath(savedNode.path || filePath);
      const savedMtimeMs = typeof savedNode.mtime_ms === "number" ? savedNode.mtime_ms : null;
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? {
              ...item,
              content: item.content === contentSnapshot ? contentSnapshot : item.content,
              displayPath: documentDisplayPath(item.fileSource, savedFilePath),
              filePath: savedFilePath,
              projectFilePath: isProjectFileSource(item.fileSource, item.projectId)
                ? savedFilePath
                : item.projectFilePath,
              savedContent: contentSnapshot,
              textContentAccessedAt: Date.now(),
              textContentLoaded: true,
              assetVersion: null,
              mtimeMs: savedMtimeMs,
              isDirty: item.content !== contentSnapshot,
              isMissing: false,
              externalChange: null,
              saveState: item.content === contentSnapshot ? "saved" as const : "idle" as const,
              saveError: null,
            }
            : item,
        ),
      );
      return true;
    } catch (err) {
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? {
              ...item,
              saveState: "error" as const,
              saveError: err instanceof Error ? err.message : "覆盖保存失败",
            }
            : item,
        ),
      );
      return false;
    }
  }, [resolveFileSourceRuntime]);

  const saveTabAs = useCallback(async (tabId: EditorTabId, targetPathInput: string) => {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    const runtime = tab ? resolveFileSourceRuntime(tab.fileSource) : null;
    const targetPath = normalizeWorkspacePath(targetPathInput);
    if (!tab || tab.kind !== "text" || !runtime || !targetPath) return false;
    if (!tab.textContentLoaded) {
      const filePath = normalizeWorkspacePath(getTabFilePath(tab) ?? "");
      if (filePath) {
        void refreshTabContent(tab.id, runtime, filePath);
      }
      return false;
    }

    setTabs((prev) =>
      prev.map((item) =>
        item.id === tabId
          ? { ...item, saveState: "saving" as const, saveError: null }
          : item,
      ),
    );

    try {
      try {
        await runtime.getApi().readTextFile(targetPath);
        throw new Error("目标文件已存在，请换一个另存路径。");
      } catch (err) {
        if (!(err instanceof HttpRequestError && err.status === 404)) {
          throw err;
        }
      }

      const contentSnapshot = tab.content;
      const savedNode = await runtime.getApi().saveTextFile(targetPath, contentSnapshot);
      runtime.publishSavedNode?.(savedNode);
      const savedFilePath = normalizeWorkspacePath(savedNode.path || targetPath);
      const savedMtimeMs = typeof savedNode.mtime_ms === "number" ? savedNode.mtime_ms : null;
      const nextTabId = makeTabId(runtime.source.key, savedFilePath);
      fileLoadRequestIdsRef.current.delete(tabId);
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? {
              ...item,
              id: nextTabId,
              title: getPathName(savedFilePath),
              displayPath: documentDisplayPath(item.fileSource, savedFilePath),
              filePath: savedFilePath,
              projectFilePath: isProjectFileSource(item.fileSource, item.projectId)
                ? savedFilePath
                : item.projectFilePath,
              content: item.content === contentSnapshot ? contentSnapshot : item.content,
              savedContent: contentSnapshot,
              textContentAccessedAt: Date.now(),
              textContentLoaded: true,
              assetVersion: null,
              mtimeMs: savedMtimeMs,
              isDirty: item.content !== contentSnapshot,
              isMissing: false,
              externalChange: null,
              saveState: item.content === contentSnapshot ? "saved" as const : "idle" as const,
              saveError: null,
            }
            : item,
        ),
      );
      if (activeTabIdRef.current === tabId) {
        activeTabIdRef.current = nextTabId;
        setActiveTabId(nextTabId);
      }
      return true;
    } catch (err) {
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? {
              ...item,
              saveState: "error" as const,
              saveError: err instanceof Error ? err.message : "另存失败",
            }
            : item,
        ),
      );
      return false;
    }
  }, [activeTabIdRef, fileLoadRequestIdsRef, refreshTabContent, resolveFileSourceRuntime]);

  const saveActiveTab = useCallback(async () => {
    const id = activeTabIdRef.current;
    if (!id) return false;
    return saveTab(id);
  }, [saveTab]);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? null,
    [activeTabId, tabs],
  );

  useEffect(() => {
    if (!activeTab || activeTab.kind !== "text" || activeTab.textContentLoaded) return;
    if (activeTab.isDirty || activeTab.saveState === "saving") return;

    const runtime = resolveFileSourceRuntime(activeTab.fileSource);
    const filePath = normalizeWorkspacePath(getTabFilePath(activeTab) ?? "");
    if (!runtime || !filePath) return;
    void refreshTabContent(activeTab.id, runtime, filePath, "keep");
  }, [
    activeTab?.filePath,
    activeTab?.fileSource,
    activeTab?.id,
    activeTab?.isDirty,
    activeTab?.kind,
    activeTab?.projectFilePath,
    activeTab?.saveState,
    activeTab?.textContentLoaded,
    refreshTabContent,
    resolveFileSourceRuntime,
  ]);

  useEffect(() => {
    setTabs((prev) => pruneDocumentTextContentCache(prev, activeTabId));
  }, [activeTabId, tabs]);

  return useMemo(() => ({
    activeTab,
    activeTabId,
    closeAllTabs,
    closeOtherTabs,
    closeTab,
    toggleTabLock,
    releaseClosedWebTabs,
    discardTabChanges,
    ensureProjectConversationOverview,
    ensureProjectMemoryDashboard,
    ensureProjectKnowledgeContent,
    ensureProjectRoleConfiguration,
    ensureProjectThemeConfiguration,
    getSnapshot,
    findOpenWebPage,
    restoreBackgroundWebPage,
    markTabDirty,
    markTabMissing,
    openNode,
    openToolDashboard,
    openVirtualConversationBranches,
    openVirtualConversationData,
    openVirtualHtmlPreview,
    openWebTab,
    updateWebTab,
    openVirtualMemoryDashboard,
    openVirtualReferenceViewer,
    openWorkspaceFile,
    renameProjectPath,
    renameWorkspacePath,
    resetWorkspaceFiles,
    restoreTabs,
    restoreWorkspaceTabs,
    saveActiveTab,
    revealProjectFile,
    revealReference,
    saveTab,
    saveTabAs,
    selectTab,
    overwriteExternalChange,
    tabs,
    updateTabContent,
  }), [
    activeTab,
    activeTabId,
    closeAllTabs,
    closeOtherTabs,
    closeTab,
    toggleTabLock,
    releaseClosedWebTabs,
    discardTabChanges,
    ensureProjectConversationOverview,
    ensureProjectMemoryDashboard,
    ensureProjectKnowledgeContent,
    ensureProjectRoleConfiguration,
    ensureProjectThemeConfiguration,
    getSnapshot,
    findOpenWebPage,
    restoreBackgroundWebPage,
    markTabDirty,
    markTabMissing,
    openNode,
    openToolDashboard,
    openVirtualConversationBranches,
    openVirtualConversationData,
    openVirtualHtmlPreview,
    openWebTab,
    updateWebTab,
    openVirtualMemoryDashboard,
    openVirtualReferenceViewer,
    openWorkspaceFile,
    renameProjectPath,
    renameWorkspacePath,
    resetWorkspaceFiles,
    restoreTabs,
    restoreWorkspaceTabs,
    saveActiveTab,
    revealProjectFile,
    revealReference,
    saveTab,
    saveTabAs,
    selectTab,
    overwriteExternalChange,
    tabs,
    updateTabContent,
  ]);
}
