import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectNavigationOptions } from "../../../entities/project/model/project";
import type { EditorReferenceViewerPayload } from "../../../entities/editor/model/editorReference";
import { referenceOriginalFile } from "../../../entities/editor/model/referenceNavigation";
import { ChatPanel } from "../../../features/ai-panel/ui/ChatPanel";
import type { UseProjectCatalogResult } from "../../../features/project-catalog/model/useProjectCatalog";
import { saveProjectCodeBlock } from "../../../features/document-editor-canvas/model/saveProjectCodeBlock";
import type { CodeBlockSavePayload } from "../../../features/markdown-preview/model/codeBlockFile";
import { showBrowserExplorer } from "../../../services/desktop/browserFileExplorer";
import { androidNavigation } from "../../../services/desktop/androidNavigation";
import { useI18n } from "../../../shared/i18n";
import type { AppThemeControl } from "../../../shared/theme";
import { useFollowingSelection } from "../../../services/workspace/sharedWorkspaceSelection";
import { useWorkspaceConversationSelection } from "../model/useWorkspaceConversationSelection";
import { useWorkspaceEditorReferences } from "../model/useWorkspaceEditorReferences";
import { CompactSessionNavigator } from "./CompactSessionNavigator";
import CompactProjectFiles from "./CompactProjectFiles";
import "./compact-workspace.css";

export default function CompactWorkspace({ catalog, themeControl }: { catalog: UseProjectCatalogResult; themeControl: AppThemeControl }) {
  const { t } = useI18n();
  useLayoutEffect(() => {
    const navigation = androidNavigation();
    navigation?.postMessage("workspace");
    return () => navigation?.postMessage("entry");
  }, []);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const openNavigation = useCallback(() => setNavigationOpen(true), []);
  const closeNavigation = useCallback(() => setNavigationOpen(false), []);
  const openFiles = useCallback(() => setShowFiles(true), []);
  const openChat = useCallback(() => setShowFiles(false), []);
  const project = catalog.selectedProject;
  const projectId = project?.project_id ?? null;
  const filesVisible = showFiles && Boolean(project);
  const selectProject = useCallback((id: string, options?: ProjectNavigationOptions) => {
    catalog.selectProject(id, options?.sessionId);
  }, [catalog.selectProject]);
  const following = useFollowingSelection();
  useEffect(() => {
    if (following?.project_id && catalog.state === "ready" && following.project_id !== projectId &&
        catalog.items.some(item => item.project_id === following.project_id)) {
      catalog.selectProject(following.project_id, following.session_id, true);
    }
  }, [following, catalog.state, catalog.items, catalog.selectProject, projectId]);
  const selection = useWorkspaceConversationSelection({
    projectId, selectedSessionId: catalog.selectedSessionId,
    onConfirmProjectSession: catalog.confirmSessionSelection,
    onSelectProject: selectProject, onExpandProject: selectProject,
  });
  const sessionId = selection.visibleChatSession?.sessionId ?? null;
  const refs = useWorkspaceEditorReferences({ projectId, sessionId });
  const referenceCatalog = useMemo(() => ({
    categories: catalog.categories, projects: catalog.items, error: catalog.error, isLoading: catalog.state === "loading",
  }), [catalog.categories, catalog.items, catalog.error, catalog.state]);
  const saveCode = useMemo(() => projectId
    ? ({ code, language }: CodeBlockSavePayload) => saveProjectCodeBlock(projectId, code, language)
    : undefined, [projectId]);
  const openFile = useCallback((path: string) => {
    if (projectId) showBrowserExplorer({ kind: "project", project_id: projectId, path });
  }, [projectId]);
  const openReference = useCallback((payload: EditorReferenceViewerPayload) => {
    const file = referenceOriginalFile(payload);
    const owner = file.projectId ?? projectId;
    if (file.source === "external_path") showBrowserExplorer({ kind: "local", path: file.filePath });
    else if (owner) showBrowserExplorer({ kind: "project", project_id: owner, path: file.filePath });
  }, [projectId]);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const element = workspace.current;
    if (!viewport || !element) return;
    const fitKeyboard = () => {
      if (viewport.scale !== 1) return;
      element.style.setProperty("--compact-viewport-height", `${viewport.height}px`);
      element.style.setProperty("--compact-viewport-top", `${viewport.offsetTop}px`);
    };
    fitKeyboard();
    viewport.addEventListener("resize", fitKeyboard);
    viewport.addEventListener("scroll", fitKeyboard);
    return () => {
      viewport.removeEventListener("resize", fitKeyboard);
      viewport.removeEventListener("scroll", fitKeyboard);
    };
  }, []);

  return <div ref={workspace} className="compact-workspace">
    {catalog.error && <div role="alert" className="ai-panel__inline-error">
      {catalog.error}<button type="button" onClick={catalog.reload}>{t("common.actions.retry")}</button>
    </div>}
    <div className="compact-workspace__chat" hidden={filesVisible}>
      <ChatPanel
        isActive={!filesVisible} keepSessionSelectionActive={filesVisible} isChatCovered={navigationOpen}
        projectId={projectId} projectRootPath={project?.root_path} projectFilesVisible={false}
        preferredSessionId={catalog.selectedSessionId} projectReferenceCatalog={referenceCatalog}
        sessionSelectionRequest={selection.chatSessionSelectionRequest} sessionSelectionError={selection.sessionSelectionError}
        onActiveSessionChange={selection.handleChatActiveSessionChange} onSessionSelectionResult={selection.handleChatSessionSelectionResult}
        references={refs.references} onDraftReferencesChange={refs.handleDraftReferencesChange} onClearReferences={refs.handleClearReferences}
        onReferenceProjectFile={refs.handleReferenceProjectFile} onReferenceExternalPath={refs.handleReferenceExternalPath}
        onRemoveFileReference={refs.handleRemoveFileReference} onRemoveImageReference={refs.handleRemoveImageReference}
        onRemoveTextReference={refs.handleRemoveTextReference}
        onSaveCodeBlock={saveCode} onOpenProjectFile={openFile} onOpenReference={openReference}
        onOpenSessionNavigator={openNavigation} onOpenConversationOverview={openNavigation}
        onOpenProjectFiles={project ? openFiles : undefined}
      />
    </div>
    {project && <CompactProjectFiles key={project.project_id} project={project} visible={filesVisible}
      onNavigation={openNavigation} onChat={openChat} onReference={sessionId ? refs.handleReferenceProjectFile : undefined} />}
    {navigationOpen && <CompactSessionNavigator catalog={catalog} themeControl={themeControl} activeSessionId={sessionId} onClose={closeNavigation}
      onSelectFileProject={showFiles ? id => { if (id !== projectId) catalog.selectProject(id); } : undefined}
      onSelectSession={(id, sid) => {
        openChat();
        if (id === projectId && sid === sessionId) return Promise.resolve(true);
        return selection.handleSelectOverviewSession(id, sid);
      }}
      onCreateSession={id => { openChat(); return selection.handleCreateOverviewSession(id); }} />}
  </div>;
}
