import { useCallback, useMemo, useRef } from "react";
import type { MutableRefObject } from "react";

import {
  ConversationDraftProtectionStore,
  type ConversationDraftRequestSnapshot as FieldSnapshot,
} from "./conversationDraftProtectionStore";
import type { ConversationSessionState } from "../../../entities/llm-chat/model/conversation";
import {
  saveProjectConversationState,
  type SaveProjectConversationStateInput,
} from "../../../services/project/saveProjectConversationState";

type ConversationDraftRequestSnapshot = { draft: FieldSnapshot; references: FieldSnapshot };

export type ConversationSessionStatePatch = Partial<Pick<
  ConversationSessionState,
  "draft" | "references" | "runtime_status"
>>;

type UseConversationStatePersistenceInput = {
  unavailableProjectIdRef: MutableRefObject<string | null>;
};

export function useConversationStatePersistence({
  unavailableProjectIdRef,
}: UseConversationStatePersistenceInput) {
  const saveQueuesRef = useRef(new Map<string, Promise<void>>());
  const draftProtectionStore = useMemo(() => new ConversationDraftProtectionStore("draft"), []);
  const referenceProtection = useMemo(() => new ConversationDraftProtectionStore("references"), []);

  const saveConversationState = useCallback((
    projectId: string,
    input: SaveProjectConversationStateInput,
  ) => {
    const previous = saveQueuesRef.current.get(projectId) ?? Promise.resolve();
    const request = previous.catch(() => undefined).then(async () => {
      if (unavailableProjectIdRef.current === projectId) return;
      // 这里的 404 也可能只是会话已失效；项目存在性由会话列表读取统一确认。
      await saveProjectConversationState(projectId, input);
    });
    saveQueuesRef.current.set(projectId, request);
    void request.finally(() => {
      if (saveQueuesRef.current.get(projectId) === request) {
        saveQueuesRef.current.delete(projectId);
      }
    }).catch(() => undefined);
    return request;
  }, [unavailableProjectIdRef]);

  // Detail reads already in flight must not overwrite edits received while loading.
  const noteDraft = useCallback((projectId: string, sessionId: string, draft: string) => {
    draftProtectionStore.rememberPendingDraft(projectId, sessionId, draft);
    draftProtectionStore.clearPendingDraft(projectId, sessionId, draft);
  }, [draftProtectionStore]);

  const forgetDraft = useCallback((projectId: string, sessionId: string) => {
    draftProtectionStore.forgetDraft(projectId, sessionId);
    referenceProtection.forgetDraft(projectId, sessionId);
  }, [draftProtectionStore, referenceProtection]);

  const clearProjectDrafts = useCallback((projectId: string) => {
    draftProtectionStore.clearProject(projectId);
    referenceProtection.clearProject(projectId);
  }, [draftProtectionStore, referenceProtection]);

  const snapshotDraftRequest = useCallback((projectId: string) => ({
    draft: draftProtectionStore.snapshotRequest(projectId),
    references: referenceProtection.snapshotRequest(projectId),
  }), [draftProtectionStore, referenceProtection]);

  const releaseDraftRequest = useCallback((
    projectId: string,
    snapshot: ConversationDraftRequestSnapshot,
  ) => {
    draftProtectionStore.releaseRequest(projectId, snapshot.draft);
    referenceProtection.releaseRequest(projectId, snapshot.references);
  }, [draftProtectionStore, referenceProtection]);

  const mergeProtectedDrafts = useCallback((
    projectId: string,
    states: Record<string, ConversationSessionState>,
    requestSnapshot?: ConversationDraftRequestSnapshot,
  ) => {
    const drafts = draftProtectionStore.mergeProtectedDrafts(projectId, states, requestSnapshot?.draft);
    return referenceProtection.mergeProtectedDrafts(projectId, drafts, requestSnapshot?.references);
  }, [draftProtectionStore, referenceProtection]);

  const persistSessionState = useCallback((
    projectId: string,
    sessionId: string,
    patch: Omit<ConversationSessionStatePatch, "draft">,
  ) => {
    const input: SaveProjectConversationStateInput = {};
    if (patch.runtime_status !== undefined) {
      input.session_runtime_statuses = { [sessionId]: patch.runtime_status };
    }
    if (patch.references !== undefined) {
      referenceProtection.rememberPendingDraft(projectId, sessionId, patch.references);
      input.session_references = { [sessionId]: patch.references };
    }
    void saveConversationState(projectId, {
      ...input,
    }).then(() => {
      if (patch.references !== undefined) referenceProtection.clearPendingDraft(projectId, sessionId, patch.references);
    }).catch(() => undefined);
  }, [referenceProtection, saveConversationState]);

  return {
    clearProjectDrafts,
    forgetDraft,
    mergeProtectedDrafts,
    persistSessionState,
    releaseDraftRequest,
    noteDraft,
    saveConversationState,
    snapshotDraftRequest,
  };
}
