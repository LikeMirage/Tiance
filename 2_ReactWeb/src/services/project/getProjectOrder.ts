import { fetchJson } from "../http/httpClient";

export type ProjectOrderResponse = {
  catalog_revision?: string;
  count: number;
  project_ids: string[];
};

export function getProjectOrder() {
  return fetchJson<ProjectOrderResponse>("/api/projects/order", { priority: "high" });
}
