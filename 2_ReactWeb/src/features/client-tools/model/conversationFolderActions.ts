import { createChildSessionFolder, deleteChildSessionFolder, listChildSessionFolders, moveChildSessions, previewChildFolderDeletion,
  renameChildSessionFolder } from "../../../services/project/createProjectConversation";
import { dispatchProjectConversationUpdated } from "../../../entities/llm-chat/model/projectConversationEvents";
import { clientToolSuccess, readRequiredString, type JsonRecord } from "./conversationClientToolValues";

import { fetchJson } from "../../../services/http/httpClient";
import { getProjectConversationDetail } from "../../../services/project/getProjectConversationDetail";
import { buildChildConversationCreateInput, readConversationConfiguration, resolveCallerModel } from "./conversationConfiguration";

function childrenPath(projectId: string, owner: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(owner)}/child-sessions`;
}

type SessionIdentity = { session_id: string; title: string };
type SessionActivity = SessionIdentity & (
  { runtime_status: "running"; started_at: string; elapsed_seconds: number } |
  { runtime_status: "idle"; last_reply_completed_at: string | null } |
  { runtime_status: "error"; error_at: string | null }
);

export async function createGroupedSessions(projectId: string, owner: string, args: JsonRecord, signal?: AbortSignal) {
  const folderName = readRequiredString(args, "folder_name");
  const titles = args.titles;
  if (!Array.isArray(titles) || !titles.length || titles.some(title => typeof title !== "string" || !title.trim())) {
    throw new Error("titles 必须是非空的会话标题数组，每个标题都要填写。");
  }
  const config = readConversationConfiguration(args.configuration);
  if ("title" in config) throw new Error("批量创建使用 titles 指定各会话标题。");
  let shared = {};
  if (Object.keys(config).length) {
    const { session } = await getProjectConversationDetail(projectId, owner, signal);
    shared = await buildChildConversationCreateInput(session, resolveCallerModel(config, session));
  }
  signal?.throwIfAborted();
  const { sessions } = await fetchJson<{ sessions: SessionIdentity[] }>(childrenPath(projectId, owner), {
    method: "POST", signal, body: JSON.stringify({ folder_name: folderName, titles, configuration: shared }),
  });
  dispatchProjectConversationUpdated({ kind: "structure", projectId, sessionId: owner });
  return clientToolSuccess({ action: "create_sessions", project_id: projectId, owner_session_id: owner,
    folder_name: folderName, count: sessions.length, sessions });
}

export async function listGroupedSessions(projectId: string, caller: string | null, args: JsonRecord, signal?: AbortSignal) {
  if (args.folder_id !== undefined && args.folder_name !== undefined) throw new Error("folder_id 与 folder_name 只能选一个。");
  if ((args.scope !== undefined && args.scope !== "children") || args.relation_depth !== undefined ||
      args.session_ids !== undefined || (args.group !== undefined && args.group !== "child")) {
    throw new Error("按分组查询只返回该组的直属子会话，可用 runtime_status 筛选。");
  }
  if (args.session_id !== undefined && args.owner_session_id !== undefined && args.session_id !== args.owner_session_id) {
    throw new Error("分组只能属于一个父会话。");
  }
  const owner = args.owner_session_id !== undefined ? readRequiredString(args, "owner_session_id")
    : args.session_id !== undefined ? readRequiredString(args, "session_id") : caller;
  if (!owner) throw new Error("请指定分组所属会话的 session_id。");
  const status = args.runtime_status;
  if (status !== undefined && status !== "running" && status !== "idle" && status !== "error") {
    throw new Error("runtime_status 只支持 idle、running、error。");
  }
  const field = args.folder_id !== undefined ? "folder_id" : "folder_name";
  const query = new URLSearchParams({ [field]: readRequiredString(args, field) });
  const data = await fetchJson<{folder_id: string; folder_name: string; sessions: SessionActivity[]}>(
    `${childrenPath(projectId, owner)}?${query}`, { cache: "no-store", signal });
  const sessions = status ? data.sessions.filter(s => s.runtime_status === status) : data.sessions;
  return clientToolSuccess({ action: "list_sessions", project_id: projectId, owner_session_id: owner,
    folder_id: data.folder_id, folder_name: data.folder_name, count: sessions.length, sessions });
}

const folderActions = ["list_folders", "create_folder", "move_sessions", "rename_folder", "preview_delete_folder", "delete_folder"] as const;
type FolderAction = typeof folderActions[number];

export function isFolderAction(action: string): action is FolderAction {
  return folderActions.some(value => value === action);
}

function readIds(args: JsonRecord, key: string, allowEmpty = false): string[] {
  const ids = args[key];
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.some(id => typeof id !== "string" || !id.trim())) {
    throw new Error(`请在 ${key} 中提供明确的会话 ID 数组。`);
  }
  return [...new Set(ids.map((id: string) => id.trim()))];
}

export async function executeFolderAction(action: FolderAction, projectId: string, callerId: string, args: JsonRecord, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const owner = args.owner_session_id === undefined ? callerId : readRequiredString(args, "owner_session_id");
  const context = { action, project_id: projectId, owner_session_id: owner };
  if (action === "list_folders") {
    const { folders } = await listChildSessionFolders(projectId, owner, signal);
    return clientToolSuccess({ ...context, folders, count: folders.length });
  }
  if (action === "create_folder") {
    const folder = await createChildSessionFolder(projectId, owner, readRequiredString(args, "folder_name"), signal);
    dispatchProjectConversationUpdated({ kind: "structure", projectId, sessionId: owner });
    return clientToolSuccess({ ...context, folder_id: folder.folder_id, folder_name: folder.name });
  }
  const folderId = readRequiredString(args, "folder_id");
  const target = { ...context, folder_id: folderId };
  if (action === "preview_delete_folder") {
    const { session_ids } = await previewChildFolderDeletion(projectId, owner, folderId, signal);
    return clientToolSuccess({ ...target, session_ids, count: session_ids.length });
  }
  let result: JsonRecord;
  if (action === "move_sessions") {
    if (args.session_id !== undefined && args.session_ids !== undefined) throw new Error("session_id 与 session_ids 只能选一个。");
    const ids = args.session_id === undefined ? readIds(args, "session_ids") : [readRequiredString(args, "session_id")];
    const { moved_session_ids } = await moveChildSessions(projectId, owner, folderId, ids, signal);
    result = { moved_session_ids, count: moved_session_ids.length };
    if (!moved_session_ids.length) return clientToolSuccess({ ...target, ...result });
  } else if (action === "rename_folder") {
    const folder = await renameChildSessionFolder(projectId, owner, folderId, readRequiredString(args, "folder_name"), signal);
    result = { folder_name: folder.name };
  } else {
    if (args.confirm !== true) throw new Error("删除分组会删除组内会话和所有后代。请先预览，再传 confirm=true 和预览的完整 ID 数组。");
    const ids = readIds(args, "confirmed_session_ids", true);
    await deleteChildSessionFolder(projectId, owner, folderId, ids, callerId, signal);
    result = { deleted_session_ids: ids, count: ids.length };
  }
  dispatchProjectConversationUpdated({ kind: "structure", projectId, sessionId: owner });
  return clientToolSuccess({ ...target, ...result });
}
