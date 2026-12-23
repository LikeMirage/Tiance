import { useCallback, useEffect, useMemo, useRef } from "react";
import type { MutableRefObject } from "react";

import type { ConversationRuntimeStatus } from "../../../entities/llm-chat/model/conversation";
import type { ChatClientCapability } from "../../../entities/llm-chat/model/chatCompletion";
import {
  createClientToolRegistry,
  type ClientToolRegistry,
  type ClientToolExecutor,
  type ClientToolRegistration,
} from "../../client-tools/model/clientToolBridge";
import { getConversationBackgroundRunRegistry } from "../../client-tools/model/conversationBackgroundRun";
import { createConversationInteractionClientToolRegistration } from "../../client-tools/model/conversationInteractionClientTool";
import { createConversationManagementClientToolRegistration } from "../../client-tools/model/conversationManagementClientTool";
import { createToolProjectClientToolRegistration } from "../../client-tools/model/toolProjectClientTool";
import { createRoleProjectClientToolRegistration } from "../../client-tools/model/roleProjectClientTool";
import type { ConversationSessionsReloadResult } from "./useConversationSessions";
import { useMobileDesktopBridge } from "../../mobile-access/model/useMobileDesktopBridge";
import { useDesktopShell } from "../../desktop-shell/model/useDesktopShell";
import { registerDesktopToolPanel } from "../../client-tools/model/desktopToolReceiver";

type UseChatPanelClientToolRegistryInput = {
  isActive: boolean;
  projectId: string | null;
  serveMobileDesktopBridge: boolean;
  activateSession: (sessionId: string) => void;
  activeProjectIdRef: MutableRefObject<string | null>;
  clientToolRegistrations: readonly ClientToolRegistration[];
  reloadSessionsForSelection: (
    projectId: string,
    sessionId: string,
  ) => Promise<ConversationSessionsReloadResult>;
  setSessionRuntimeStatus: (
    projectId: string,
    sessionId: string,
    runtimeStatus: ConversationRuntimeStatus,
  ) => void;
};

export function useChatPanelClientToolRegistry({
  isActive,
  projectId,
  serveMobileDesktopBridge,
  activateSession,
  activeProjectIdRef,
  clientToolRegistrations,
  reloadSessionsForSelection,
  setSessionRuntimeStatus,
}: UseChatPanelClientToolRegistryInput) {
  const backgroundConversationRuns = getConversationBackgroundRunRegistry();
  const combinedClientToolExecutorRef = useRef<ClientToolExecutor | null>(null);
  const combinedClientToolCapabilitiesRef = useRef<readonly ChatClientCapability[]>([]);
  const relayCapabilities = useRef<readonly ChatClientCapability[]>([]);
  const showSession = useCallback(async (
    requestedProjectId: string,
    sessionId: string,
  ) => {
    if (requestedProjectId !== activeProjectIdRef.current) {
      throw new Error("只能在当前打开的项目中显示会话。");
    }
    const result = await reloadSessionsForSelection(requestedProjectId, sessionId);
    if (result.status === "failed") {
      throw new Error(result.message ?? "会话列表刷新失败。");
    }
    if (!result.sessionIds.has(sessionId)) {
      throw new Error(`会话不存在：${sessionId}`);
    }
    activateSession(sessionId);
  }, [activateSession, activeProjectIdRef, reloadSessionsForSelection]);

  const clientToolRegistry: ClientToolRegistry = useMemo(() => createClientToolRegistry([
    ...clientToolRegistrations,
    createToolProjectClientToolRegistration(),
    createRoleProjectClientToolRegistration(),
    createConversationManagementClientToolRegistration({
      showSession,
    }),
    createConversationInteractionClientToolRegistration({
      backgroundRuns: backgroundConversationRuns,
      getClientToolExecutor: () => combinedClientToolExecutorRef.current,
      getClientCapabilities: desktop => desktop ? combinedClientToolCapabilitiesRef.current : relayCapabilities.current,
      onSessionRuntimeStatusChanged: setSessionRuntimeStatus,
    }),
  ]), [
    activeProjectIdRef,
    backgroundConversationRuns,
    clientToolRegistrations,
    setSessionRuntimeStatus,
    showSession,
  ]);
  combinedClientToolExecutorRef.current = clientToolRegistry.execute;
  combinedClientToolCapabilitiesRef.current = clientToolRegistry.capabilities;
  relayCapabilities.current = clientToolRegistry.capabilities.filter(capability =>
    !clientToolRegistrations.some(r => r.desktopOnly && r.capability.name === capability.name));
  const { state: { available: nativeDesktop } } = useDesktopShell();
  useEffect(() => {
    if (nativeDesktop) return registerDesktopToolPanel({ active: isActive, projectId, registry: clientToolRegistry });
  }, [nativeDesktop, isActive, projectId, clientToolRegistry]);
  useMobileDesktopBridge(combinedClientToolExecutorRef, relayCapabilities, serveMobileDesktopBridge);

  return {
    backgroundConversationRuns,
    clientToolCapabilities: clientToolRegistry.capabilities,
    clientToolExecutor: clientToolRegistry.execute,
  };
}
