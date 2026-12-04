import { useCallback, useSyncExternalStore } from "react";
import {
  closeBrowserExplorer, currentExplorerFileOpener, currentExplorerRequest, subscribeExplorer,
} from "../../../services/desktop/browserFileExplorer";
import { fetchJson } from "../../../services/http/httpClient";
import type { ServerDirectoryListing } from "../../../services/workspace/serverDirectoryBrowser";
import { ServerDirectoryPicker } from "./ServerDirectoryPicker";

export function BrowserFileExplorer() {
  const request = useSyncExternalStore(subscribeExplorer, currentExplorerRequest);
  const openFile = useSyncExternalStore(subscribeExplorer, currentExplorerFileOpener);
  const locate = useCallback((signal: AbortSignal) =>
    fetchJson<ServerDirectoryListing>("/api/workspace/explorer/location", {
      method: "POST", body: JSON.stringify(request?.target), signal,
    }), [request]);
  if (!request) return null;
  return <ServerDirectoryPicker key={request.id} mode="explore" locate={locate}
    onOpenFile={openFile} onCancel={() => closeBrowserExplorer(request.id)} />;
}
