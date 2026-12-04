export type ExplorerTarget =
  | { kind: "local"; path: string }
  | { kind: "project"; project_id: string; path: string }
  | { kind: "tool"; category_id: string; project_id: string; path: string }
  | { kind: "provider"; provider_id: string };

type ExplorerRequest = { id: number; target: ExplorerTarget };
type OpenFile = (path: string) => Promise<void>;
const listeners = new Set<() => void>();
let sequence = 0;
let request: ExplorerRequest | null = null;
let openFile: OpenFile | undefined;

function notify() {
  for (const listener of listeners) listener();
}
export function subscribeExplorer(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const currentExplorerRequest = () => request;
export const currentExplorerFileOpener = () => openFile;

export function showBrowserExplorer(target: ExplorerTarget) {
  request = { id: ++sequence, target };
  notify();
}
export function closeBrowserExplorer(id: number) {
  if (request?.id !== id) return;
  request = null;
  notify();
}
export function registerExplorerFileOpener(opener: OpenFile) {
  openFile = opener;
  notify();
  return () => {
    if (openFile !== opener) return;
    openFile = undefined;
    notify();
  };
}
