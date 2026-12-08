import { useSyncExternalStore } from "react";
import { createUuid } from "../../shared/model/createUuid";
import { saveWorkspaceLastOpened, type WorkspaceLastOpenedResponse } from "./workspaceLastOpened";

export const workspacePageId = createUuid();
type Selection = Pick<WorkspaceLastOpenedResponse, "project_id" | "updated_at"> & { session_id: string | null; origin: string };
const listeners = new Set<() => void>();
let following: Selection | null = null;
let lastSavedAt = "";
let pendingLocal = 0;
let deferred: Selection | null = null;
let resolvingProject: string | null = null;

function setFollowing(selection: Selection | null) {
  if (following === selection) return;
  following = selection;
  listeners.forEach(notify => notify());
}

export function receiveWorkspaceSelection(selection?: Selection | null) {
  if (!selection?.project_id || !selection.origin || !selection.updated_at || selection.updated_at < lastSavedAt) return;
  if (selection.updated_at === lastSavedAt && following?.origin !== "restore") return;
  if (pendingLocal) {
    if (!deferred?.updated_at || deferred.updated_at < selection.updated_at) deferred = selection;
    return;
  }
  lastSavedAt = selection.updated_at;
  if (selection.origin !== workspacePageId) resolvingProject = null;
  setFollowing(selection.origin === workspacePageId ? null : selection);
}

export function shareWorkspaceSelection(projectId: string, sessionId: string | null) {
  resolvingProject = sessionId ? null : projectId;
  setFollowing(null);
  pendingLocal++;
  void saveWorkspaceLastOpened({ project_id: projectId, session_id: sessionId, origin: workspacePageId })
    .then(saved => receiveWorkspaceSelection({ ...saved, session_id: sessionId, origin: workspacePageId }), () => undefined).finally(() => {
      if (--pendingLocal === 0) {
        const latest = deferred;
        deferred = null;
        receiveWorkspaceSelection(latest);
      }
    });
}

export function confirmSharedProject(projectId: string, sessionId: string | null) {
  if (resolvingProject === projectId && sessionId) shareWorkspaceSelection(projectId, sessionId);
}

export const getFollowingSelection = () => following;
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export function useFollowingSelection() {
  return useSyncExternalStore(subscribe, getFollowingSelection);
}
