import { env } from "../../shared/config/env";
import { fetchJson } from "../http/httpClient";
import type { Inventory, OutputFormat, Program, Session } from "../../entities/terminal/model/terminal";

const root = "/api/terminals";
function endpoint(session: Session, action: string, owner?: string) {
  const query = new URLSearchParams({ project_id: session.project_id });
  if (owner !== undefined) query.set("owner_session_id", owner);
  return root + "/" + encodeURIComponent(session.id) + action + "?" + query;
}

export const terminalApi = {
  inventory: (projectId: string, signal?: AbortSignal) => fetchJson<Inventory>(
    root + "?project_id=" + encodeURIComponent(projectId), { cache: "no-store", signal }),
  launch: (projectId: string, program: Program | null, requestId: string, dimensions: { cols: number; rows: number },
    owner?: string, signal?: AbortSignal) =>
    fetchJson<Session>(root, {
      method: "POST", signal,
      body: JSON.stringify({ request_id: requestId, project_id: projectId, owner_session_id: owner, program, ...dimensions }),
    }),
  stop: (session: Session, owner?: string, signal?: AbortSignal) =>
    fetchJson<Session>(endpoint(session, "/stop", owner), { method: "POST", signal }),
  remove: (session: Session, owner?: string, signal?: AbortSignal) =>
    fetchJson(endpoint(session, "", owner), { method: "DELETE", signal }),
  input: (session: Session, owner: string, requestId: string, text: string, signal: AbortSignal) =>
    fetchJson<Session & { output_offset: number }>(endpoint(session, "/input"), { method: "POST", signal,
      body: JSON.stringify({ owner_session_id: owner, request_id: requestId, text }) }),
  read: (session: Session, owner: string, offset: number, limit: number, signal: AbortSignal, waitMs: number, format: OutputFormat) =>
    fetchJson<Record<string, unknown>>(endpoint(session, "/read", owner)
      + "&offset=" + offset + "&limit_bytes=" + limit + "&wait_ms=" + waitMs + "&format=" + format,
      { cache: "no-store", signal }),
  output: (session: Session) => env.apiBaseUrl + endpoint(session, "/output"),
  socket(session: Session, offset: number) {
    const url = new URL(env.apiBaseUrl + endpoint(session, "/stream"));
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("offset", String(offset));
    return new WebSocket(url);
  },
};
