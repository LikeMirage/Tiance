import type {
  ChildSessionFolder,
  ConversationSession,
  ConversationSessionSettings,
} from "../../entities/llm-chat/model/conversation";
import type { DsLlmReasoningMode } from "../../entities/llm-runtime/model/generationParams";
import { fetchJson, fetchNoContent } from "../http/httpClient";

export type CreateProjectConversationInput = {
  activate?: boolean;
  created_by?: "user" | "ai";
  title?: string | null;
  provider_id?: string | null;
  model_id?: string | null;
  folder_id?: string | null;
  folder_name?: string;
  parent_session_id?: string | null;
  reasoning_mode?: DsLlmReasoningMode | null;
  role_project_id?: string | null;
  settings?: Partial<ConversationSessionSettings> | null;
};

function foldersPath(projectId: string, sessionId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(sessionId)}/child-folders`;
}

export function createChildSessionFolder(projectId: string, sessionId: string, name?: string, signal?: AbortSignal) {
  return fetchJson<ChildSessionFolder>(foldersPath(projectId, sessionId), { method: "POST", body: JSON.stringify({ name }), signal });
}

export function listChildSessionFolders(projectId: string, ownerId: string, signal?: AbortSignal) {
  return fetchJson<{ folders: (ChildSessionFolder & { child_count: number })[] }>(foldersPath(projectId, ownerId),
    { cache: "no-store", signal });
}

export function moveChildSessions(projectId: string, ownerId: string, folderId: string, sessionIds: string[], signal?: AbortSignal) {
  return fetchJson<{ moved_session_ids: string[] }>(
    `${foldersPath(projectId, ownerId)}/${encodeURIComponent(folderId)}/move`,
    { method: "POST", body: JSON.stringify({ session_ids: sessionIds }), signal });
}

export function renameChildSessionFolder(projectId: string, sessionId: string, folderId: string, name: string, signal?: AbortSignal) {
  return fetchJson<ChildSessionFolder>(`${foldersPath(projectId, sessionId)}/${encodeURIComponent(folderId)}`,
    { method: "PATCH", body: JSON.stringify({ name }), signal });
}

export function previewChildFolderDeletion(projectId: string, sessionId: string, folderId: string, signal?: AbortSignal) {
  return fetchJson<{ session_ids: string[] }>(
    `${foldersPath(projectId, sessionId)}/${encodeURIComponent(folderId)}/deletion-preview`, { cache: "no-store", signal });
}

export function deleteChildSessionFolder(projectId: string, sessionId: string, folderId: string, sessionIds: string[], protectedId?: string, signal?: AbortSignal) {
  return fetchNoContent(`${foldersPath(projectId, sessionId)}/${encodeURIComponent(folderId)}`,
    { method: "DELETE", body: JSON.stringify({ session_ids: sessionIds, protected_session_id: protectedId }), signal });
}

export function createProjectConversation(
  projectId: string,
  input: CreateProjectConversationInput = {},
) {
  return fetchJson<ConversationSession>(
    `/api/projects/${encodeURIComponent(projectId)}/conversations`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}
