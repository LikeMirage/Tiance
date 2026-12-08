import { flushConversationDrafts, invalidateConversationDrafts } from "./sharedConversationDraft";
import { receiveWorkspaceSelection } from "../workspace/sharedWorkspaceSelection";
import { getWorkspaceLastOpened } from "../workspace/workspaceLastOpened";
import { env } from "../../shared/config/env";
import { conversationRuntime } from "../../entities/llm-chat/model/conversationRuntime";
import { watchEventSocket } from "../http/watchEventSocket";
import { dispatchProjectCatalogChanged } from "../../entities/project/model/projectCatalogEvents";
import { dispatchProjectConversationUpdated } from "../../entities/llm-chat/model/projectConversationEvents";

export function watchWorkspaceCatalogChanges(projectIds: () => string[], onInitialRevision?: (revision: string) => void) {
  let firstReady = true;
  const onHidden = () => { if (document.hidden) flushConversationDrafts(); };
  document.addEventListener("visibilitychange", onHidden);
  const stopRuntime = watchEventSocket(`${env.apiBaseUrl}/api/projects/runtime-events`, {
    onMessage(data) {
      try { conversationRuntime.receive(JSON.parse(data)); } catch { /* Ignore malformed events. */ }
    },
  });
  const stopCatalog = watchEventSocket(`${env.apiBaseUrl}/api/projects/catalog-events`, {
    onMessage(data) {
      let event;
      try { event = JSON.parse(data); } catch { return; }
      if (event?.kind !== "ready" && event?.kind !== "changed") return;
      receiveWorkspaceSelection(event.selection);
      if (event.kind === "ready" && !firstReady && !event.selection) {
        void getWorkspaceLastOpened().then(saved => receiveWorkspaceSelection({ ...saved, origin: "restore", session_id: null })).catch(() => undefined);
      }
      if (event.refresh_drafts || (event.kind === "ready" && !firstReady)) invalidateConversationDrafts();
      else if (event.drafts) invalidateConversationDrafts(event.drafts);
      const reset = event.kind === "ready" || event.reset === true;
      if (event.kind === "ready" && firstReady && onInitialRevision && typeof event.catalog_revision === "string") {
        onInitialRevision(event.catalog_revision);
      } else if (reset || event.catalog === true) {
        dispatchProjectCatalogChanged();
      }
      if (event.kind === "ready") firstReady = false;
      const ids = reset ? projectIds() : Array.isArray(event.projects) ? event.projects : [];
      for (const projectId of new Set(ids)) {
        if (typeof projectId === "string") dispatchProjectConversationUpdated({
          kind: "structure", projectId, source: "server",
        });
      }
    },
  });
  return () => { stopRuntime(); stopCatalog(); document.removeEventListener("visibilitychange", onHidden); };
}
