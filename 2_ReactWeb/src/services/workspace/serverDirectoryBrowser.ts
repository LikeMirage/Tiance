import { fetchJson } from "../http/httpClient";

export type ServerDirectoryEntry = {
  name: string;
  path: string;
};

export type ServerDirectoryListing = {
  path: string;
  parent_path: string | null;
  roots: ServerDirectoryEntry[];
  directories: ServerDirectoryEntry[];
  files?: ServerDirectoryEntry[];
  selected_path?: string | null;
};

export function listServerDirectories(path?: string, signal?: AbortSignal, includeFiles = false) {
  const query = new URLSearchParams();
  if (path?.trim()) query.set("path", path.trim());
  if (includeFiles) query.set("include_files", "true");
  return fetchJson<ServerDirectoryListing>(`/api/workspace/directories${query.size ? "?" + query : ""}`, { signal });
}
