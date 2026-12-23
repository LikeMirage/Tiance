import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  ProjectFileDragData,
  ProjectFileReferenceRequest,
} from "../../../entities/project/model/projectFileDragData";
import type {
  EditorExternalPathReferenceRequest,
  EditorReferenceViewerPayload,
} from "../../../entities/editor/model/editorReference";
import type { ConversationMessageReferences } from "../../../entities/llm-chat/model/chatCompletion";
import type { ConversationSession } from "../../../entities/llm-chat/model/conversation";
import { buildConversationSessionTree } from "../../../entities/llm-chat/model/conversationSessionTree";
import { stopChatCompletionStream } from "../../../services/llm/stopChatCompletionStream";
import { HttpRequestError } from "../../../services/http/httpClient";
import { useComposerResize } from "../model/useComposerResize";
import {
  getLastMessageContextMeasurement,
  type ChatMessage,
} from "../model/chatMessage";
import { useChatStreamControllers } from "../model/useChatStreamControllers";
import { useChatModelOptions } from "../model/useChatModelOptions";
import { useThinkingAutoScroll } from "../model/useThinkingAutoScroll";
import { useBodyAutoScroll } from "../model/useBodyAutoScroll";
import { useConversationNavigation } from "../model/useConversationNavigation";
import type { UserMessageNavigationItem } from "../model/userMessageNavigation";
import { useConversationUsage } from "../model/useConversationUsage";
import { useSessionMessages } from "../model/useSessionMessages";
import { useSessionSettingsEditor } from "../model/useSessionSettingsEditor";
import { useChatGeneration } from "../model/useChatGeneration";
import { useDetachedConversationStream } from "../model/useDetachedConversationStream";
import { shareWorkspaceSelection } from "../../../services/workspace/sharedWorkspaceSelection";
import { useConversationSessions } from "../model/useConversationSessions";
import { useConversationReasoning } from "../model/useConversationReasoning";
import { useChatConversationCreator } from "../model/useChatConversationCreator";
import { useChatExternalSessionSelection } from "../model/useChatExternalSessionSelection";
import { useChatPanelMessageInteractions } from "../model/useChatPanelMessageInteractions";
import { useConversationBranching } from "../model/useConversationBranching";
import type { MessageVariantTarget } from "../model/conversationMessageVariants";
import { useChatPanelModelSelection } from "../model/useChatPanelModelSelection";
import { useChatInjectionPreviewDraft } from "../model/useChatInjectionPreviewDraft";
import { fromConversationDraftReferences } from "../model/conversationDraftReferences";
import { useChatDraftReferences } from "../model/useChatDraftReferences";
import { useChatPanelClientToolRegistry } from "../model/useChatPanelClientToolRegistry";
import { useChatComposerReferences } from "../model/useChatComposerReferences";
import { useChatLocalFileLinks } from "../model/useChatLocalFileLinks";
import {
  useActiveSessionLiveReload,
  useActiveSessionMessagesLoader,
  useStreamingClockTick,
} from "../model/useChatPanelLifecycleEffects";
import type {
  ChatPanelSessionSelectionRequest,
  ChatPanelSessionSelectionResult,
} from "../model/chatSessionSelectionRequest";
import { resolveSessionSettings } from "../model/sessionSettings";
import { buildSessionKey } from "../model/sessionKey";
import type { CodeBlockSavePayload } from "../../markdown-preview/model/codeBlockFile";
import type { ClientToolRegistration } from "../../client-tools/model/clientToolBridge";
import type { ConversationExportRequest } from "../../conversation-export/model/conversationExport";
import { ConversationExportDialog } from "../../conversation-export/ui/ConversationExportDialog";
import { ServerDirectoryPicker } from "../../server-directory-picker/ui/ServerDirectoryPicker";
import {
  isNotFoundRequestError,
} from "../model/chatPanelRequestErrors";
import { ChatComposer } from "./ChatComposer";
import { useSpeechInput } from "../model/useSpeechInput";
import type { ChatProjectReferenceCatalog } from "./ChatComposerTypes";
import { ChatHeader, type ChatPanelView } from "./ChatHeader";
import { ChatPanelBodyFrame } from "./ChatPanelBodyFrame";
import { ChatPanelErrorNotice } from "./ChatPanelErrorNotice";
import type { ConversationDataFileName } from "./ChatDataDashboardPanel";
import { ChatSettingsTabs } from "./ChatSettingsTabs";
import type { ChatSettingsPanel } from "./ChatSettingsView";

type Props = {
  projectReferenceCatalog?: ChatProjectReferenceCatalog;
  onOpenSessionNavigator?: () => void;
  onOpenProjectFiles?: () => void;
  projectId: string | null;
  activeConversationDataFile?: ConversationDataFileName | null;
  clientToolRegistrations?: readonly ClientToolRegistration[];
  serveMobileDesktopBridge?: boolean;
  composerInitialHeight?: number;
  isActive?: boolean;
  keepSessionSelectionActive?: boolean;
  isChatCovered?: boolean;
  isImageReferenceUploadPending?: boolean;
  references?: ConversationMessageReferences;
  onActiveUserMessageChange?: (
    projectId: string,
    sessionId: string,
    messageId: string | null,
  ) => void;
  onActiveSessionChange?: (projectId: string, sessionId: string | null) => void;
  onSessionSelectionResult?: (result: ChatPanelSessionSelectionResult) => void;
  onComposerHeightCommit?: (height: number) => void;
  onOpenConversationDataFile?: (sessionId: string, fileName: ConversationDataFileName) => void;
  onOpenConversationBranches?: () => void;
  onOpenConversationOverview?: () => void;
  onOpenReference?: (payload: EditorReferenceViewerPayload) => void;
  onOpenProjectFile?: (path: string, line: number | null) => Promise<void> | void;
  onPreviewHtmlCode?: (html: string) => void;
  onReferenceProjectFile?: (file: ProjectFileDragData) => void;
  onReferenceExternalPath?: (reference: EditorExternalPathReferenceRequest) => void;
  onClearReferences?: () => void;
  onDraftReferencesChange?: (references: ConversationMessageReferences) => void;
  onRemoveFileReference?: (referenceId: string) => void;
  onRemoveImageReference?: (referenceId: string) => void;
  onRemoveTextReference?: (referenceId: string) => void;
  onSaveCodeBlock?: (payload: CodeBlockSavePayload) => Promise<string>;
  onSelectExportDirectory?: () => Promise<string | null>;
  preferredSessionId?: string | null;
  projectFileReferenceRequest?: ProjectFileReferenceRequest | null;
  projectRootPath?: string;
  projectFilesVisible?: boolean;
  sessionSelectionError?: string | null;
  sessionSelectionRequest?: ChatPanelSessionSelectionRequest | null;
};

const EMPTY_CLIENT_TOOL_REGISTRATIONS: readonly ClientToolRegistration[] = [];

export function ChatPanelController({
  projectReferenceCatalog,
  onOpenSessionNavigator,
  onOpenProjectFiles,
  projectId,
  activeConversationDataFile,
  clientToolRegistrations = EMPTY_CLIENT_TOOL_REGISTRATIONS,
  serveMobileDesktopBridge = false,
  composerInitialHeight,
  isActive = true,
  keepSessionSelectionActive = false,
  isChatCovered = false,
  isImageReferenceUploadPending = false,
  references = [],
  onActiveUserMessageChange,
  onActiveSessionChange,
  onSessionSelectionResult,
  onComposerHeightCommit,
  onOpenConversationDataFile,
  onOpenConversationBranches,
  onOpenConversationOverview,
  onOpenReference,
  onOpenProjectFile,
  onPreviewHtmlCode,
  onReferenceExternalPath,
  onReferenceProjectFile,
  onClearReferences,
  onDraftReferencesChange,
  onRemoveFileReference,
  onRemoveImageReference,
  onRemoveTextReference,
  onSaveCodeBlock,
  onSelectExportDirectory,
  preferredSessionId = null,
  projectFileReferenceRequest,
  projectRootPath = "",
  projectFilesVisible = true,
  sessionSelectionError = null,
  sessionSelectionRequest,
}: Props) {
  const [activeView, setActiveView] = useState<ChatPanelView>("chat");
  const [stopError, setStopError] = useState<{ sessionKey: string; message: string } | null>(null);
  const [localFileActionError, setLocalFileActionError] = useState<string | null>(null);
  const latestReferencesRef = useRef(references);
  latestReferencesRef.current = references;
  const [exportRequest, setExportRequest] = useState<ConversationExportRequest | null>(null);
  const isChatPresentationVisibleRef = useRef(isActive);
  isChatPresentationVisibleRef.current = isActive && activeView === "chat";
  const [activeSettingsPanel, setActiveSettingsPanel] = useState<ChatSettingsPanel>("basic");
  const variantNavigationRequestIdRef = useRef(0);
  const [variantNavigationRequest, setVariantNavigationRequest] = useState<{
    behavior: ScrollBehavior;
    messageId: string;
    requestId: number;
    sessionKey: string;
  } | null>(null);
  const showChatView = useCallback(() => setActiveView("chat"), []);
  const queueMessageNavigation = useCallback((sessionId: string, messageId: string, behavior: ScrollBehavior = "auto") => {
    if (!projectId) return;
    variantNavigationRequestIdRef.current += 1;
    setVariantNavigationRequest({
      behavior,
      messageId,
      requestId: variantNavigationRequestIdRef.current,
      sessionKey: buildSessionKey(projectId, sessionId),
    });
  }, [projectId]);
  const {
    error: modelLoadError,
    isLoading: isModelLoading,
    models,
    reloadModels,
    selectedModel,
    setSelectedModel,
  } = useChatModelOptions();
  const {
    composerHeight,
    handleResizeStart,
    isResizing,
  } = useComposerResize({
    initialHeight: composerInitialHeight,
    onHeightCommit: onComposerHeightCommit,
  });
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const activeSessionIdRef = useRef<string | null>(null);
  const processedStreamEventSequencesRef = useRef(new Map<string, number>());
  const claimedStreamEventSequencesRef = useRef(new Set<string>());
  const queuedStreamEventSequencesRef = useRef(new Map<string, Promise<void>>());
  const streamEventSequenceState = useMemo(() => ({
    claimed: claimedStreamEventSequencesRef,
    processed: processedStreamEventSequencesRef,
    queues: queuedStreamEventSequencesRef,
  }), []);
  const handledSessionSelectionRequestIdRef = useRef<number | null>(null);
  const stoppingSessionKeysRef = useRef(new Set<string>());
  const [stoppingSessionKeys, setStoppingSessionKeys] = useState<Set<string>>(() => new Set());
  const {
    abortProjectStreams,
    abortSessionStream,
    createSessionStreamController,
    releaseSessionStreamController,
  } = useChatStreamControllers();
  const {
    isSessionMessagesPresented,
    markSessionMessagesAccessed,
    publishSessionMessages,
    pruneSessionMessages,
    reloadSessionMessages,
    replaceSessionMessages,
    sessionMessages,
    loadingSessionKeys,
    messageLoadErrors,
    historyPages,
    loadOlderSessionMessages,
    updateSessionMessages,
  } = useSessionMessages({
    activeProjectIdRef,
    activeSessionIdRef,
    isPresentationVisibleRef: isChatPresentationVisibleRef,
  });
  const {
    activateSession,
    applyForkResult,
    activeSessionId,
    branchNodes,
    draft,
    editDraft,
    isLoadingSessions,
    isSessionStreaming,
    markConversationProjectUnavailable,
    markSessionStreaming,
    messageVariants,
    publishCurrentDraftSnapshot,
    reloadSessions,
    hasProjectRevision,
    reloadSessionsForSelection,
    retryLoadSessions,
    saveConversationState,
    saveSessionState,
    restoreUnsentInput,
    appendSessionFileReference,
    settledDraft,
    sessionStates,
    sessionLoadError,
    sessions,
    setActiveSessionId,
    setDraft,
    setSessionRuntimeStatus,
    setSessionStates,
    setSessions,
    streamingSessionKeys,
    unmarkSessionStreaming,
    unavailableProjectIdRef,
  } = useConversationSessions({
    abortProjectStreams,
    activeProjectIdRef,
    activeSessionIdRef,
    isActive: isActive || keepSessionSelectionActive,
    preferredSessionId,
    projectId,
    showChatView,
  });
  const {
    backgroundConversationRuns,
    clientToolCapabilities,
    clientToolExecutor: combinedClientToolExecutor,
  } = useChatPanelClientToolRegistry({
    isActive,
    projectId,
    serveMobileDesktopBridge,
    activateSession,
    activeProjectIdRef,
    clientToolRegistrations,
    reloadSessionsForSelection,
    setSessionRuntimeStatus,
  });
  const activeSession = sessions.find((session) => session.session_id === activeSessionId && session.settings) ?? null;
  const speech = useSpeechInput(projectId, activeSessionId, (origin, file) => {
    if (onReferenceProjectFile && activeProjectIdRef.current === origin.projectId && activeSessionIdRef.current === origin.sessionId) {
      onReferenceProjectFile(file);
    } else {
      appendSessionFileReference(origin.sessionId, file);
    }
  }, isActive);
  const displaySequenceBySession = useMemo(
    () => buildConversationSessionTree(sessions, branchNodes).displaySequenceBySession,
    [sessions, branchNodes],
  );
  const handleRoleSessionUpdated = useCallback((updatedSession: ConversationSession) => {
    setSessions((current) => current.map((session) =>
      session.session_id === updatedSession.session_id ? updatedSession : session
    ));
  }, [setSessions]);
  const openAssistantMessageExport = useCallback((message: ChatMessage) => {
    if (!activeSession || !projectId) return;
    setExportRequest({
      initialDirectory: projectRootPath,
      messageId: message.id,
      projectId,
      scope: "message",
      sessionId: activeSession.session_id,
      sessionTitle: activeSession.title,
    });
  }, [activeSession, projectId, projectRootPath]);
  useEffect(() => {
    if (!exportRequest) return;
    if (exportRequest.projectId !== projectId || exportRequest.sessionId !== activeSessionId) {
      setExportRequest(null);
    }
  }, [activeSessionId, exportRequest, projectId]);
  const canStartConversation = Boolean(
    activeSession || (!activeSessionId && !isLoadingSessions && !sessionLoadError),
  );
  const activeSessionSettings = useMemo(
    () => resolveSessionSettings(activeSession),
    [activeSession],
  );

  const {
    handleDropExternalPaths,
    handleDropProjectFile,
    handleExternalFileDrop,
    handlePasteFiles,
    handleDeviceFiles,
    handleSelectExternalFiles,
    isServerFilePickerOpen,
    closeServerFilePicker,
    selectServerFiles,
    uploadStatus,
  } = useChatComposerReferences({
    activeProjectIdRef,
    activeSessionId,
    activeSessionIdRef,
    onReferenceExternalPath,
    onReferenceProjectFile,
    projectFileReferenceRequest,
    projectId,
    projectRootPath,
    showChatView,
  });

  const pendingExternalSessionSelection =
    sessionSelectionRequest &&
    handledSessionSelectionRequestIdRef.current !== sessionSelectionRequest.requestId
      ? sessionSelectionRequest
      : null;

  useEffect(() => {
    if (!projectId || isLoadingSessions) return;
    if (
      pendingExternalSessionSelection &&
      (
        projectId !== pendingExternalSessionSelection.projectId ||
        activeSessionId !== pendingExternalSessionSelection.sessionId
      )
    ) {
      return;
    }
    onActiveSessionChange?.(projectId, activeSessionId);
  }, [
    activeSessionId,
    isLoadingSessions,
    onActiveSessionChange,
    pendingExternalSessionSelection?.requestId,
    pendingExternalSessionSelection?.sessionId,
    projectId,
  ]);

  useChatExternalSessionSelection({
    activateSession,
    activeSessionId,
    handledRequestIdRef: handledSessionSelectionRequestIdRef,
    onResult: onSessionSelectionResult,
    onNavigateToMessage: queueMessageNavigation,
    projectId,
    request: sessionSelectionRequest,
    reloadSessions: reloadSessionsForSelection,
    sessions,
    showChatView,
  });

  const {
    activeModel,
    activeReasoningMode,
    reasoningOptions,
    runtimeCapabilities,
    shouldShowReasoningControl,
    supportedReasoningModes,
    updateActiveReasoningMode,
  } = useConversationReasoning({
    activeProjectIdRef,
    activeSession,
    activeSessionId,
    isModelLoading,
    models,
    projectId,
    reloadSessions,
    selectedModel,
    setSessions,
  });
  const activeSessionKey = projectId && activeSessionId ? buildSessionKey(projectId, activeSessionId) : null;
  // An explicit selection already identifies the history while settings and draft load.
  // Publication and live subscriptions still follow the confirmed active session.
  const historySessionId = sessionSelectionRequest && sessionSelectionRequest.projectId === projectId
    ? sessionSelectionRequest.sessionId : activeSessionId;
  const isStreamPresentationVisible = isActive && activeView === "chat";
  const isActiveSessionStreaming = activeSessionKey ? streamingSessionKeys.has(activeSessionKey) : false;
  const supportsImageInput = runtimeCapabilities?.inputModalities.includes("image") ?? false;
  useLayoutEffect(() => {
    if (!projectId || !activeSessionId) {
      return;
    }
    markSessionMessagesAccessed(projectId, activeSessionId);
    publishSessionMessages(projectId, activeSessionId);
  }, [
    activeSessionId,
    isStreamPresentationVisible,
    markSessionMessagesAccessed,
    projectId,
    publishSessionMessages,
  ]);
  const isModelPickerDisabled = isModelLoading;
  const messages = activeSessionKey ? sessionMessages[activeSessionKey] ?? [] : [];
  const contextMeasurement = useMemo(
    () => getLastMessageContextMeasurement(messages),
    [messages],
  );
  const activeSessionState = activeSessionId ? sessionStates[activeSessionId] : null;
  const saveSessionReferences = useCallback((
    targetProjectId: string,
    targetSessionId: string,
    nextReferences: ConversationMessageReferences,
  ) => {
    saveSessionState(targetProjectId, targetSessionId, { references: nextReferences });
  }, [saveSessionState]);
  useChatDraftReferences({
    activeProjectIdRef,
    activeSessionId,
    activeSessionIdRef,
    activeSessionState,
    onDraftReferencesChange,
    projectId,
    references,
    saveSessionReferences,
  });
  const isActiveSessionBusy =
    isActiveSessionStreaming || activeSessionState?.runtime_status === "running"
    || Boolean(activeSessionKey && stoppingSessionKeys.has(activeSessionKey));
  const navigateToMessageVariant = useCallback((target: MessageVariantTarget) => {
    queueMessageNavigation(target.sessionId, target.messageId);
  }, [queueMessageNavigation]);
  const isActiveSessionRunningPresentation =
    isStreamPresentationVisible && isActiveSessionBusy;
  useEffect(() => {
    const retainedSessionKeys = new Set([
      ...processedStreamEventSequencesRef.current.keys(),
    ]);
    if (projectId && historySessionId) retainedSessionKeys.add(buildSessionKey(projectId, historySessionId));
    pruneSessionMessages({
      activeProjectId: projectId,
      activeSessionId,
      retainedSessionKeys,
      streamingSessionKeys,
    });
  }, [
    activeSessionId,
    historySessionId,
    projectId,
    pruneSessionMessages,
    streamingSessionKeys,
  ]);

  const clockTick = useStreamingClockTick(isActiveSessionRunningPresentation);
  useChatInjectionPreviewDraft({
    activeModel,
    activeReasoningMode,
    activeSessionId,
    activeSessionSettings,
    references,
    isActiveSessionStreaming: isActiveSessionBusy,
    projectId,
    settledDraft,
    supportsImageInput,
    historyRevision: activeSessionKey ? historyPages[activeSessionKey]?.revision ?? null : null,
    roleProjectId: activeSession?.role_project_id ?? null,
  });
  const {
    activateBottomButton,
    bodyRef,
    handleBodyScroll,
    handleScrollbarScroll,
    isBottomFollowLocked,
    isFollowingBottom,
    pauseForUserScroll,
    isSessionSettling,
    pauseAutoScrollForNavigation,
    preserveCurrentView,
    viewRestoreRequest,
    onViewRestoreHandled,
    syncAfterContentReady,
  } = useBodyAutoScroll({
    activeSessionKey,
    isChatViewActive: activeView === "chat",
    navigationTargetSessionKey: variantNavigationRequest?.sessionKey ?? null,
  });
  const historyPage = activeSessionKey ? historyPages[activeSessionKey] : undefined;
  const historyError = activeSessionKey ? messageLoadErrors[activeSessionKey] : undefined;
  const userMessageNavigation = useConversationNavigation({
    projectId,
    // The first history page supplies the revision. A failed history read still allows navigation.
    sessionId: historyPage || historyError ? activeSessionId : null,
    revision: historyPage?.revision ?? null,
    resetRevision: historyPage?.reset ?? null,
    running: isActiveSessionRunningPresentation, messages,
  });
  const locateUserMessage = useCallback((messageId: string) => {
    if (!activeSessionId) return;
    pauseAutoScrollForNavigation();
    queueMessageNavigation(activeSessionId, messageId, "smooth");
  }, [activeSessionId, pauseAutoScrollForNavigation, queueMessageNavigation]);
  const selectUserMessage = useCallback((item: UserMessageNavigationItem) => {
    locateUserMessage(item.userMessageId);
  }, [locateUserMessage]);
  const handleExternalNavigationHandled = useCallback((requestId: number) => {
    setVariantNavigationRequest((current) => (
      current?.requestId === requestId ? null : current
    ));
  }, []);
  useLayoutEffect(() => {
    if (activeView !== "settings") return;
    bodyRef.current?.scrollTo({ left: 0, top: 0, behavior: "auto" });
  }, [activeSettingsPanel, activeView, bodyRef]);
  const {
    handleThinkingContentScroll,
    handleThinkingContentWheel,
    pauseThinkingAutoScroll,
    setThinkingContentRef,
  } = useThinkingAutoScroll(pauseForUserScroll);
  const {
    branchError,
    forkUserMessage,
    getVariantNavigation,
  } = useConversationBranching({
    activeSessionId,
    applyForkResult,
    isActiveSessionBusy,
    messageVariants,
    onActivateSession: async sid => {
      const selected = await activateSession(sid);
      if (selected && projectId) shareWorkspaceSelection(projectId, sid);
      return selected;
    },
    onDraftReferencesChange: (references) => {
      onDraftReferencesChange?.(fromConversationDraftReferences(references));
    },
    onNavigateToVariant: navigateToMessageVariant,
    projectId,
    reloadSessionMessages,
    sessions,
  });
  const localFileLinks = useChatLocalFileLinks({
    projectFilesVisible: isActive && projectFilesVisible,
    onError: setLocalFileActionError,
    onOpenProjectFile,
    projectId,
    projectRootPath,
    sessionId: activeSessionId,
  });
  const {
    expandedUserMessageIds,
    messageInteractions,
  } = useChatPanelMessageInteractions({
    handleThinkingContentScroll,
    handleThinkingContentWheel,
    onOpenReference,
    onPreviewHtmlCode,
    onSaveCodeBlock,
    localFileActions: localFileLinks.actions,
    resolveLocalFileReference: localFileLinks.resolveReference,
    pauseThinkingAutoScroll,
    projectId,
    setThinkingContentRef,
    getVariantNavigation,
    onExportAssistantMessage: openAssistantMessageExport,
    onForkUserMessage: (message) => {
      void forkUserMessage(message);
    },
  });
  const {
    reloadSessionUsageSummary,
    selectedUsage,
    sessionUsage,
    setUsageScopeKey,
    usageScopeKey,
    usageScopeOptions,
  } = useConversationUsage({
    activeProjectIdRef,
    activeSessionId,
    activeSessionKey,
    isActive,
    projectId,
  });
  const {
    saveActiveSessionTitle,
    saveActiveSystemPrompt,
    saveErrorMessage,
    sessionTitleDraft,
    setSessionTitleDraft,
    setSystemPromptDraft,
    systemPromptDraft,
    updateActiveSessionSettings,
  } = useSessionSettingsEditor({
    activeProjectIdRef,
    activeSession,
    activeSessionId,
    activeSessionSettings,
    projectId,
    reloadSessions,
    setSessions,
  });

  useActiveSessionMessagesLoader({
    activeSessionId: historySessionId,
    isActive,
    isSessionStreaming,
    isNotFoundRequestError,
    projectId,
    reloadSessionMessages,
    reloadSessions,
  });

  useActiveSessionLiveReload({
    activeSessionId,
    hasProjectRevision,
    isActive,
    isSessionStreaming,
    isNotFoundRequestError,
    projectId,
    reloadSessionMessages,
    reloadSessions,
  });

  useDetachedConversationStream({
    activeSessionId,
    activeSessionKey,
    clientToolExecutor: combinedClientToolExecutor,
    createSessionStreamController,
    releaseSessionStreamController,
    isActive: isStreamPresentationVisible,
    isSessionMessagesPresented,
    markSessionStreaming,
    projectId,
    reloadSessionMessages,
    reloadSessionUsageSummary,
    reloadSessions,
    runtimeStatus: activeSessionState?.runtime_status ?? null,
    streamEventSequenceState,
    streamingEnabled: activeSessionSettings.streaming_enabled,
    streamingSessionKeys,
    setSessionRuntimeStatus,
    unmarkSessionStreaming,
    updateSessionMessages,
  });


  const restoreRejectedInput = useCallback((pid: string, sessionId: string, text: string, refs: ConversationMessageReferences) => {
    const isCurrent = activeProjectIdRef.current === pid && activeSessionIdRef.current === sessionId;
    const recoveredRefs = restoreUnsentInput(pid, sessionId, text, refs,
      isCurrent ? latestReferencesRef.current : undefined);
    if (isCurrent) {
      latestReferencesRef.current = recoveredRefs;
      onDraftReferencesChange?.(recoveredRefs);
    }
  }, [activeProjectIdRef, activeSessionIdRef, onDraftReferencesChange, restoreUnsentInput]);

  const { send, sendError } = useChatGeneration({
    activeModel,
    activeProjectIdRef,
    activeSessionId,
    activeSessionIdRef,
    canStartConversation,
    clientToolExecutor: combinedClientToolExecutor,
    clientToolCapabilities,
    clearReferences: onClearReferences ?? (() => undefined),
    restoreUnsentInput: restoreRejectedInput,
    createSessionStreamController,
    draft,
    references,
    isActiveSessionBusy,
    stoppingSessionKeysRef,
    isSessionMessagesPresented,
    isNotFoundRequestError,
    markSessionStreaming,
    markConversationProjectUnavailable,
    models,
    projectId,
    releaseSessionStreamController,
    reloadSessionMessages,
    reloadSessionUsageSummary,
    reloadSessions,
    saveSessionState,
    preserveCurrentView,
    publishCurrentDraftSnapshot,
    sessions,
    setActiveSessionId,
    setDraft,
    setSessionRuntimeStatus,
    setSessionStates,
    setSessions,
    streamEventSequenceState,
    showChatView,
    supportsImageInput,
    unmarkSessionStreaming,
    updateSessionMessages,
    unavailableProjectIdRef,
  });

  const stopActiveGeneration = useCallback(() => {
    if (!projectId || !activeSessionId || !activeSessionKey) return;
    if (stoppingSessionKeysRef.current.has(activeSessionKey)) return;
    setStopError(null);
    stoppingSessionKeysRef.current.add(activeSessionKey);
    setStoppingSessionKeys(new Set(stoppingSessionKeysRef.current));
    preserveCurrentView();
    abortSessionStream(activeSessionKey);
    void (async () => {
      try {
        await stopChatCompletionStream(projectId, activeSessionId);
        setSessionRuntimeStatus(projectId, activeSessionId, "idle");
        void reloadSessionMessages(projectId, activeSessionId, {
          forceRefresh: true,
          shouldPreserveLocal: () => isSessionStreaming(activeSessionKey),
        }).catch(() => false);
        void reloadSessions(projectId).catch(() => undefined);
      } catch (error) {
        if (error instanceof HttpRequestError && error.code === "conversation_stop_settlement_failed") {
          // The server confirmed the task ended, but saving failed. Show that
          // failure without keeping a nonexistent task in the running state.
          setSessionRuntimeStatus(projectId, activeSessionId, "error");
        }
        setStopError({ sessionKey: activeSessionKey, message: error instanceof Error ? error.message : "停止任务失败，请重试。" });
        void reloadSessions(projectId).catch(() => undefined);
      } finally {
        stoppingSessionKeysRef.current.delete(activeSessionKey);
        setStoppingSessionKeys(new Set(stoppingSessionKeysRef.current));
      }
    })();
  }, [
    abortSessionStream,
    setSessionRuntimeStatus,
    activeSessionId,
    activeSessionKey,
    isSessionStreaming,
    projectId,
    preserveCurrentView,
    reloadSessionMessages,
    reloadSessions,
  ]);

  const {
    createConversationError,
    createNewConversation,
    isCreatingConversation,
  } = useChatConversationCreator({
    activeProjectIdRef,
    activeSessionIdRef,
    isNotFoundRequestError,
    markConversationProjectUnavailable,
    projectId,
    replaceSessionMessages,
    saveConversationState,
    setActiveSessionId,
    setDraft,
    setSessionStates,
    setSessions,
    showChatView,
  });

  const selectModel = useChatPanelModelSelection({
    activeProjectIdRef,
    activeSessionId,
    projectId,
    reloadSessions,
    setSelectedModel,
    setSessions,
  });
  const hasComposerMessageContent = Boolean(
    draft.trim() ||
      references.length,
  );
  const isImageUploadPending = uploadStatus.kind === "saving" || isImageReferenceUploadPending;
  const composerUploadStatus = isImageReferenceUploadPending && uploadStatus.kind === "idle"
    ? { kind: "saving" as const, message: null }
    : uploadStatus;
  const handleActiveUserMessageChange = useCallback((messageId: string | null) => {
    if (projectId && activeSessionId) {
      onActiveUserMessageChange?.(projectId, activeSessionId, messageId);
    }
  }, [activeSessionId, onActiveUserMessageChange, projectId]);

  return (
    <>
      <ChatHeader
        onOpenSessionNavigator={onOpenSessionNavigator}
        onOpenProjectFiles={onOpenProjectFiles}
        activeSession={activeSession}
        displaySequence={activeSessionId ? displaySequenceBySession.get(activeSessionId) ?? null : null}
        activeView={activeView}
        canCreateConversation={Boolean(
          projectId && !isLoadingSessions && !sessionLoadError && !isCreatingConversation
        )}
        isLoadingSession={Boolean(projectId && isLoadingSessions && !activeSession)}
        onCreateConversation={createNewConversation}
        onShowChat={() => setActiveView("chat")}
        onToggleSettings={() => {
          if (activeView === "settings") {
            setActiveView("chat");
            return;
          }
          if (activeView === "chat") {
            preserveCurrentView();
          }
          setActiveSettingsPanel("basic");
          setActiveView("settings");
        }}
      />

      <ChatPanelErrorNotice message={createConversationError} scopeKey={activeSessionKey ?? projectId} />
      <ChatPanelErrorNotice message={sessionLoadError} scopeKey={projectId} onRetry={retryLoadSessions} />
      <ChatPanelErrorNotice message={sessionSelectionError} scopeKey={activeSessionKey ?? projectId} />
      <ChatPanelErrorNotice message={branchError} scopeKey={activeSessionKey ?? projectId} />
      <ChatPanelErrorNotice message={stopError?.sessionKey === activeSessionKey ? stopError.message : null} scopeKey={activeSessionKey ?? projectId} />
      <ChatPanelErrorNotice message={sendError} scopeKey={activeSessionKey ?? projectId} autoDismiss={false} />
      <ChatPanelErrorNotice message={localFileActionError} scopeKey={activeSessionKey ?? projectId} />

      {activeView === "settings" && (
        <ChatSettingsTabs
          activePanel={activeSettingsPanel}
          onClose={showChatView}
          onSelectPanel={setActiveSettingsPanel}
        />
      )}

      <ChatPanelBodyFrame
        unreadReplyId={isStreamPresentationVisible && !isChatCovered ? activeSessionState?.unread_reply_id : null}
        navigation={userMessageNavigation}
        onSelectUserMessage={selectUserMessage}
        isFollowingBottom={isFollowingBottom}
        activeSessionKey={activeSessionKey}
        activeView={activeView}
        bodyRef={bodyRef}
        externalNavigationRequest={variantNavigationRequest}
        viewRestoreRequest={viewRestoreRequest}
        isMessageNavigationTrackingEnabled={
          !isSessionSettling && variantNavigationRequest === null
        }
        onActiveUserMessageChange={handleActiveUserMessageChange}
        onExternalNavigationHandled={handleExternalNavigationHandled}
        onViewRestoreHandled={onViewRestoreHandled}
        onContentReady={syncAfterContentReady}
        onBodyScroll={handleBodyScroll}
        onUserScroll={handleScrollbarScroll}
        chat={{
          autoCollapseAssistantProcess: activeSessionSettings.auto_collapse_assistant_process,
          onLocateUser: locateUserMessage,
          clockTick,
          expandedUserMessageIds,
          interactions: messageInteractions,
          isActiveSessionStreaming: isActiveSessionRunningPresentation,
          isLoadingSession: Boolean(
            (projectId && isLoadingSessions && !activeSession) ||
            (activeSessionKey && loadingSessionKeys.has(activeSessionKey))
          ),
          messages,
          isHistoryReady: Boolean(activeSessionKey && historyPages[activeSessionKey]),
          loadError: historyError,
          hasOlderMessages: Boolean(activeSessionKey && historyPages[activeSessionKey]?.before),
          onLoadOlder: () => projectId && activeSessionId
            ? loadOlderSessionMessages(projectId, activeSessionId) : Promise.resolve(false),
          onRetryLoad: () => {
            if (projectId && activeSessionId) void reloadSessionMessages(projectId, activeSessionId, { forceRefresh: true }).catch(() => undefined);
          },
          runtimeStatus: isActiveSessionStreaming
            ? "running"
            : activeSessionState?.runtime_status ?? null,
          scrollParentRef: bodyRef,
        }}
        settings={{
          activeReasoningMode,
          activeConversationDataFile,
          activeSession,
          activeSettingsPanel,
          activeSessionSettings,
          projectId,
          onOpenConversationDataFile,
          onRoleSessionUpdated: handleRoleSessionUpdated,
          onSaveSessionTitle: saveActiveSessionTitle,
          onSaveSystemPrompt: saveActiveSystemPrompt,
          saveErrorMessage,
          onSessionTitleDraftChange: setSessionTitleDraft,
          onSystemPromptDraftChange: setSystemPromptDraft,
          onUpdateReasoningMode: updateActiveReasoningMode,
          onUpdateSessionSettings: updateActiveSessionSettings,
          reasoningOptions,
          sessionTitleDraft,
          shouldShowReasoningControl,
          systemPromptDraft,
        }}
      />

      {activeView === "chat" ? (
        <ChatComposer
          speech={speech}
          userMessageHistory={projectId && activeSessionId ? {
            projectId, sessionId: activeSessionId, messages,
            resetRevision: activeSessionKey ? historyPages[activeSessionKey]?.reset ?? null : null,
            navigation: userMessageNavigation, onLocate: selectUserMessage,
          } : undefined}
          conversationActions={{
            exportRequest: activeSession && projectId ? {
              initialDirectory: projectRootPath, messageId: null, projectId,
              scope: "conversation", sessionId: activeSession.session_id, sessionTitle: activeSession.title,
            } : null,
            onSelectDirectory: onSelectExportDirectory,
            onOpenOverview: projectId ? onOpenConversationOverview : undefined,
            onOpenBranches: projectId ? onOpenConversationBranches : undefined,
          }}
          isBottomFollowLocked={isBottomFollowLocked}
          onScrollToBottom={activateBottomButton}
          generation={{
            isStreaming: isActiveSessionBusy,
            onStop: stopActiveGeneration,
          }}
          input={{
            canSend: Boolean(
              hasComposerMessageContent &&
              activeModel &&
              projectId &&
              !isActiveSessionBusy &&
              !isImageUploadPending &&
              canStartConversation
            ),
            draft,
            externalFileDropScopeKey: projectId && activeSessionId
              ? `${projectId}:${activeSessionId}`
              : null,
            references,
            projectId,
            projectReferenceCatalog,
            onReferenceExternalPath: projectId ? onReferenceExternalPath : undefined,
            onDraftChange: editDraft,
            onExternalFileDrop: handleExternalFileDrop,
            onDropProjectFile: handleDropProjectFile,
            onOpenReference,
            onPasteFiles: handlePasteFiles,
            onDeviceFiles: isActive && activeSessionId && onReferenceProjectFile ? handleDeviceFiles : undefined,
            onSelectExternalFiles: handleSelectExternalFiles,
            onRemoveFileReference,
            onRemoveImageReference,
            onRemoveTextReference,
            onSend: () => {
              if (isImageUploadPending) return;
              void send();
            },
            uploadStatus: composerUploadStatus,
          }}
          layout={{
            height: composerHeight,
            isResizing,
            onResizeStart: handleResizeStart,
          }}
          modelPicker={{
            activeModel,
            activeSession,
            isDisabled: isModelPickerDisabled,
            isLoading: isModelLoading,
            loadError: modelLoadError,
            models,
            onReload: reloadModels,
            onSelect: selectModel,
          }}
          reasoning={{
            activeMode: activeReasoningMode,
            isVisible: shouldShowReasoningControl,
            onChange: updateActiveReasoningMode,
            options: reasoningOptions,
          }}
          usage={{
            contextTokens: contextMeasurement.tokens,
            contextTokensEstimated: contextMeasurement.estimated,
            onSelectScope: setUsageScopeKey,
            scopeKey: usageScopeKey,
            scopeOptions: usageScopeOptions,
            selected: selectedUsage,
            session: sessionUsage,
          }}
        />
      ) : null}
      {isServerFilePickerOpen && (
        <ServerDirectoryPicker mode="files" initialPath={projectRootPath || undefined}
          onSelect={selectServerFiles} onCancel={closeServerFilePicker} />
      )}
      {exportRequest ? (
        <ConversationExportDialog
          key={`${exportRequest.sessionId}:${exportRequest.messageId ?? "conversation"}`}
          request={exportRequest}
          onClose={() => setExportRequest(null)}
          onSelectDirectory={onSelectExportDirectory}
        />
      ) : null}
    </>
  );
}
