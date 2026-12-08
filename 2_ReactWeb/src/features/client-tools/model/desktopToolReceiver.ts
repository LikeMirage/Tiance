import type { ChatClientToolRequestEvent } from "../../../entities/llm-chat/model/chatCompletion";
import { watchEventSocket } from "../../../services/http/watchEventSocket";
import { env } from "../../../shared/config/env";
import type { ClientToolRegistry } from "./clientToolBridge";
import { getClientToolExecutorId } from "./clientToolExecutionSession";
import { cancelClientToolRequest, runClientToolRequestOnce } from "./clientToolRequestSingleFlight";

type Panel = {
  registry: ClientToolRegistry;
  active: boolean;
  projectId: string | null;
};

// Several retained workspace panels can share one native window and executor.
const panels = new Set<Panel>();
let subscription: { versions: string; close: () => void } | null = null;

export function registerDesktopToolPanel(panel: Panel) {
  panels.add(panel);
  queueMicrotask(syncSubscription);
  return () => {
    panels.delete(panel);
    queueMicrotask(syncSubscription);
  };
}

function syncSubscription() {
  const capabilities = new Map<string, number>();
  for (const { registry } of panels) {
    for (const { name, version } of registry.capabilities) {
      capabilities.set(name, Math.max(capabilities.get(name) ?? 0, version));
    }
  }
  const versions = JSON.stringify(Object.fromEntries([...capabilities].sort(([a], [b]) => a.localeCompare(b))));
  if (subscription?.versions === versions) return;
  subscription?.close();
  subscription = null;
  if (!capabilities.size) return;
  const query = new URLSearchParams({ executor_id: getClientToolExecutorId(), capabilities: versions });
  const retry = new Map<string, ChatClientToolRequestEvent>();
  const deliver = (request: ChatClientToolRequestEvent) => {
    const required = request.client_capability;
    if (!required) return;
    const eligible = [...panels].filter(({ registry }) => registry.capabilities.some(
      capability => capability.name === required.name && capability.version >= required.min_version,
    ));
    const panel = eligible.find(p => p.active && p.projectId === request.project_id)
      ?? eligible.find(p => p.active) ?? eligible.find(p => p.projectId === request.project_id) ?? eligible[0];
    if (panel) {
      retry.delete(request.request_id);
      void runClientToolRequestOnce(request, panel.registry.execute).catch(() => {
        retry.set(request.request_id, request);
      });
    }
  };
  const close = watchEventSocket(`${env.apiBaseUrl}/api/llm/client-tools/desktop-events?${query}`, {
    onMessage(data) {
      const event = JSON.parse(data);
      if (event.kind === "client_tool_request") deliver(event.client_tool_request);
      if (event.kind === "client_tool_request_cancelled") {
        retry.delete(event.request_id);
        cancelClientToolRequest(event.request_id);
      }
      if (event.kind === "heartbeat") {
        for (const request of [...retry.values()]) deliver(request);
      }
    },
    onDisconnect() { retry.clear(); }, // Reconnect replays pending requests from the backend.
  });
  subscription = { versions, close };
}
