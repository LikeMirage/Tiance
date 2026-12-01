import type { ProjectOverviewItem } from "../../entities/project/model/project";
import { fetchJson } from "../http/httpClient";
import { createProjectHoverPrefetch } from "./projectHoverPrefetch";

export function getProjectOverview(
  projectId: string,
  init?: Pick<RequestInit, "signal">,
) {
  return fetchJson<ProjectOverviewItem>(
    `/api/projects/${encodeURIComponent(projectId)}/overview`,
    { signal: init?.signal },
  );
}

const overviewPrefetch = createProjectHoverPrefetch((id, signal) => getProjectOverview(id, { signal }));
export const prefetchProjectOverview = overviewPrefetch.prepare;

// The clicked overview card already has the tree. Use it for first paint while the sidebar refreshes.
let selectionPreview: { item: ProjectOverviewItem; expires: number } | null = null;
export function rememberOverviewSelection(item: ProjectOverviewItem) {
  selectionPreview = { item, expires: Date.now() + 3_000 };
}
export function getOverviewSelectionPreview(projectId: string | null) {
  return selectionPreview && selectionPreview.expires > Date.now() && selectionPreview.item.project.project_id === projectId
    ? selectionPreview.item : null;
}

export async function loadInitialProjectOverview(id: string, signal: AbortSignal, sessionId?: string | null) {
  const prepared = await overviewPrefetch.take(id, signal);
  signal.throwIfAborted();
  if (prepared && (!sessionId || prepared.sessions.some(session => session.session_id === sessionId))) return prepared;
  return getProjectOverview(id, { signal });
}
