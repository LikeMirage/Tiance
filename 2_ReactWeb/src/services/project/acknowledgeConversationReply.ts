import { fetchJson } from "../http/httpClient";

export function acknowledgeConversationReply(projectId: string, sessionId: string, messageId: string) {
  return fetchJson<boolean>(
    `/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(sessionId)}/read-reply`,
    { method: "POST", body: JSON.stringify({ message_id: messageId }) },
  );
}
