import { env } from "../../shared/config/env";
import { localFileEndpoint } from "./localEditorFiles";

export function projectAssetUrl(projectId: string, path: string) {
  return `${env.apiBaseUrl}/api/projects/${encodeURIComponent(projectId)}/files/asset?path=${encodeURIComponent(path)}`;
}

export function toolFolderAssetUrl(toolsetId: string, folderId: string, path: string) {
  return `${env.apiBaseUrl}/api/tools/categories/${encodeURIComponent(toolsetId)}/projects/${encodeURIComponent(folderId)}/files/asset?path=${encodeURIComponent(path)}`;
}

export function localAssetUrl(path: string) {
  return `${env.apiBaseUrl}${localFileEndpoint(path, "asset")}`;
}

export function downloadBrowserFile(assetUrl: string, filename: string) {
  const url = new URL(assetUrl, window.location.href);
  url.searchParams.set("download", "1");
  const link = document.createElement("a");
  link.href = url.href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}
