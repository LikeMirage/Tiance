import type { ProjectOverviewItem } from "../../entities/project/model/project";
import { fetchJson } from "../http/httpClient";
import { createProjectHoverPrefetch } from "./projectHoverPrefetch";
import { listenProjectConversationUpdated } from "../../entities/llm-chat/model/projectConversationEvents";
import { subscribeGatewayAuthenticationRequired } from "../security/gatewayAuthenticationEvents";

export async function getProjectOverview(
  projectId: string,
  init?: Pick<RequestInit, "signal">,
) {
  const started = Date.now();
  const item = await fetchJson<ProjectOverviewItem>(
    `/api/projects/${encodeURIComponent(projectId)}/overview`,
    { signal: init?.signal },
  );
  if (!init?.signal?.aborted) rememberOverviewSnapshot(item, started);
  return item;
}

const overviewPrefetch = createProjectHoverPrefetch((id, signal) => getProjectOverview(id, { signal }));
const previews = new Map<string, { item: ProjectOverviewItem; started: number; invalidated: number }>();
const opening = new Map<string, Promise<ProjectOverviewItem>>();
const freshMs = 10_000;
let clearedAt = -1;

if (typeof window !== "undefined") {
  listenProjectConversationUpdated(({ projectId, kind }) => {
    const entry = previews.get(projectId);
    if (entry && (kind === "structure" || kind === "runtime")) entry.invalidated = Date.now();
  });
  subscribeGatewayAuthenticationRequired(() => {
    previews.clear();
    opening.clear();
    clearedAt = Date.now();
  });
}

export function prefetchProjectOverview(id: string) {
  if (!freshPreview(id)) overviewPrefetch.prepare(id);
}

function freshPreview(id: string) {
  const entry = previews.get(id);
  return entry && entry.invalidated < entry.started && Date.now() - entry.started < freshMs ? entry.item : null;
}

export function rememberOverviewSnapshot(item: ProjectOverviewItem, started: number) {
  const id = item.project.project_id;
  const previous = previews.get(id);
  if (clearedAt >= started || (previous && previous.started > started)) return;
  previews.delete(id);
  previews.set(id, { item, started, invalidated: previous?.invalidated ?? -1 });
  if (previews.size > 512) previews.delete(previews.keys().next().value!);
}
export function getOverviewSelectionPreview(projectId: string | null) {
  return projectId ? previews.get(projectId)?.item ?? null : null;
}

export async function loadInitialProjectOverview(id: string, signal: AbortSignal, sessionId?: string | null) {
  signal.throwIfAborted();
  const cached = freshPreview(id);
  if (cached && (!sessionId || cached.sessions.some(session => session.session_id === sessionId))) return cached;
  let request = opening.get(id);
  if (!request) {
    // A rapid A → B → A can unmount the first tree before its response arrives.
    // Let that bounded read finish for the next observer of the same project.
    const timeout = AbortSignal.timeout(30_000);
    request = overviewPrefetch.take(id, timeout).then(prepared => {
      if (prepared && (!sessionId || prepared.sessions.some(session => session.session_id === sessionId))) return prepared;
      return getProjectOverview(id, { signal: timeout });
    }).finally(() => {
      if (opening.get(id) === request) opening.delete(id);
    });
    opening.set(id, request);
  }
  const item = await request;
  signal.throwIfAborted();
  return item;
}
