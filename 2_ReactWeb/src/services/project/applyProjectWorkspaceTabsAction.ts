import type { WorkspaceTabEntry } from "../../entities/editor/model/editorDocument";
import { fetchJson } from "../http/httpClient";
import type { WorkspaceStateResponse } from "./getProjectWorkspaceState";
import { queueWorkspaceStateRequest } from "./saveProjectWorkspaceState";

export type ProjectWorkspaceTabsAction =
  | "list_tabs"
  | "open_file"
  | "open_url"
  | "focus_web"
  | "focus_file"
  | "close_clean_tabs"
  | "close_others_clean";

export type ProjectWorkspaceTabsActionResponse = WorkspaceStateResponse & {
  action: ProjectWorkspaceTabsAction;
  closed_file_paths: string[];
  closed_tabs: WorkspaceTabEntry[];
  skipped_locked: WorkspaceTabEntry[];
  skipped_pinned: WorkspaceTabEntry[];
  missing_file_paths: string[];
};

export function applyProjectWorkspaceTabsAction(
  projectId: string,
  payload: {
    action: ProjectWorkspaceTabsAction;
    path?: string;
    paths?: string[];
    url?: string;
    tab_id?: string;
    web_tab_ids?: string[];
  },
) {
  const closing = payload.action === "close_clean_tabs" || payload.action === "close_others_clean";
  return queueWorkspaceStateRequest(projectId, () => fetchJson<ProjectWorkspaceTabsActionResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/workspace-state/editor-tabs${closing ? "/v2" : ""}`,
    { method: "POST", body: JSON.stringify(payload) },
  ));
}
