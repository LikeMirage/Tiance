import type { ProjectFileRevealRequest } from "../../entities/project/model/project";
import { revealInFileExplorer } from "../desktop/fileExplorer";

export function revealProjectFile(projectId: string, payload: ProjectFileRevealRequest) {
  return revealInFileExplorer(
    `/api/projects/${encodeURIComponent(projectId)}/files/reveal`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    { kind: "project", project_id: projectId, path: payload.path },
  );
}
