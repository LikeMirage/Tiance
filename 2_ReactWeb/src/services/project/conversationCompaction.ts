import { fetchJson } from "../http/httpClient";

export type CompactionMode = "async" | "blocking";
export type CompactionState = {
  status: "idle" | "ready" | "running" | "disabled" | "not_needed";
  remaining_tokens?: number | null;
};

function path(projectId: string, sessionId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(sessionId)}/compaction`;
}

export function readCompaction(projectId: string, sessionId: string, detail: boolean, signal: AbortSignal) {
  return fetchJson<CompactionState>(`${path(projectId, sessionId)}?detail=${detail}`, { signal });
}

export function startCompaction(projectId: string, sessionId: string, mode: CompactionMode) {
  return fetchJson<CompactionState>(path(projectId, sessionId), {
    method: "POST", body: JSON.stringify({ mode }),
  });
}
