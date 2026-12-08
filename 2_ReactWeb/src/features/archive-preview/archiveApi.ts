import { fetchJson } from "../../services/http/httpClient";
import { previewEndpoint } from "../file-preview/model/filePreview";

export type ArchiveEntry = {
  path: string; directory: boolean; size: number; modified: string; encrypted: boolean; link: boolean;
};
export type ArchivePage = { version: string; total: number; entry_count: number; items: ArchiveEntry[] };

export function archiveUrl(src: string, operation: string, params: Record<string, string | number>) {
  const url = new URL(previewEndpoint(src, "/archive" + operation));
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.toString();
}

export type ArchiveSort = "name" | "size" | "modified";

export function readDirectory(src: string, folder: string, query: string, offset: number, limit: number,
  sort: ArchiveSort, descending: boolean, signal: AbortSignal) {
  return fetchJson<ArchivePage>(archiveUrl(src, "", { folder, query, offset, limit, sort, descending: Number(descending) }), { signal });
}

export function verifyArchive(src: string, version: string) {
  return fetchJson<{ verified: boolean }>(archiveUrl(src, "/test", { version }), { method: "POST" });
}

export function extractArchive(src: string, version: string, folder: string, members: string[] | null) {
  return fetchJson<{ files: number; destination: string }>(archiveUrl(src, "/extract", { version }), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder_name: folder, members }),
  });
}

export function repackArchive(src: string, version: string, name: string, members: string[] | null) {
  return fetchJson<{ destination: string }>(archiveUrl(src, "/repack", { version }), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder_name: name, members }),
  });
}

export function sizeLabel(size: number) {
  if (size < 1024) return size + " B";
  const exponent = Math.min(3, Math.floor(Math.log(size) / Math.log(1024)));
  return Number((size / 1024 ** exponent).toFixed(1)) + " " + ["B", "KiB", "MiB", "GiB"][exponent];
}
