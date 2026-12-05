import type { ProjectFileKind } from "./project";
import type { EditorFileReference } from "../../editor/model/editorReference";

export const PROJECT_FILE_DRAG_MIME_TYPE = "application/x-tiance-project-file";

export type ProjectFileDragData = {
  projectId: string;
  path: string;
  name: string;
  kind: ProjectFileKind;
};

export type ProjectFileReferenceRequest = ProjectFileDragData & {
  requestId: number;
};

export function createProjectFileReference(file: ProjectFileDragData): EditorFileReference {
  return {
    id: `file-ref-${Date.now()}-${Math.random().toString(16).slice(2)}`, source: "project_file",
    projectId: file.projectId, kind: file.kind, fileName: file.name, filePath: file.path, displayPath: file.path,
  };
}

export function serializeProjectFileDragData(data: ProjectFileDragData): string {
  return JSON.stringify(data);
}

export function parseProjectFileDragData(raw: string): ProjectFileDragData | null {
  if (!raw.trim()) return null;
  try {
    const payload = JSON.parse(raw) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    const record = payload as Record<string, unknown>;
    if (
      typeof record.projectId !== "string" ||
      typeof record.path !== "string" ||
      typeof record.name !== "string" ||
      (record.kind !== "file" && record.kind !== "folder")
    ) {
      return null;
    }
    return {
      projectId: record.projectId,
      path: record.path,
      name: record.name,
      kind: record.kind,
    };
  } catch {
    return null;
  }
}
