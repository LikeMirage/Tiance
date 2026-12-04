// A web visit may take place on a shared computer. Keep view metadata that can
// contain file names, URLs or error details only for the lifetime of that page.
const pageValues = new Map<string, string>();

export function readWorkspaceViewCache(key: string): string | null {
  if (window.pywebview?.api) return window.localStorage.getItem(key);
  return pageValues.get(key) ?? null;
}

export function writeWorkspaceViewCache(key: string, value: string): void {
  if (window.pywebview?.api) window.localStorage.setItem(key, value);
  else pageValues.set(key, value);
}
