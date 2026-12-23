// 编辑器领域类型
import type { DocumentRevealRequest } from "./documentReveal";
import type { ReferenceOpenResolution } from "./editorReference";

export type EditorTabId = string;

export type WorkspaceTabEntry =
  | { kind: "file"; path: string; locked?: boolean }
  | { kind: "web"; id: string; url: string; title: string; favicon?: string | null; active: boolean; locked?: boolean };

export type DocumentLanguage = "javascript" | "typescript" | "python" | "c" | "html" | "css" | "json" | "markdown" | "plaintext";

export type EditorSnapshot = { tabId: EditorTabId; read: () => string };

export type DocumentFileSource = {
  key: string;
  kind: "project" | "tool-dashboard" | "tool-folder" | "toolset" | "local";
  id: string;
  label?: string | null;
  projectId?: string | null;
};

export type DocumentTab = {
  /** Transient renderer command; never persisted with workspace tab paths. */
  revealRequest?: DocumentRevealRequest;
  referenceResolution?: ReferenceOpenResolution;
  referenceOrigin?: import("./editorReference").EditorReferenceViewerPayload;
  id: EditorTabId;
  title: string;
  displayPath: string;
  kind: "text" | "image" | "video" | "pdf" | "office" | "database" | "archive" | "unsupported" | "web";
  /** Live page behind the local homepage, available until the tab is closed. */
  webHomeReturnPage?: { url: string; title: string; favicon?: string };
  favicon?: string;
  languageId: DocumentLanguage;
  content: string;
  savedContent: string;
  textContentAccessedAt: number | null;
  textContentLoaded: boolean;
  textContentUnavailable?: {
    reason: "too_large";
    sizeBytes: number;
    limitBytes: number;
  } | null;
  locked?: boolean;
  isDirty: boolean;
  isMissing: boolean;
  saveState: "idle" | "saving" | "saved" | "error";
  saveError: string | null;
  fileSource: DocumentFileSource | null;
  filePath: string | null;
  projectId: string | null;
  projectFilePath: string | null;
  assetVersion: number | null;
  mtimeMs: number | null;
  externalChange:
    | {
      kind: "conflict";
      detectedAt: number;
      filePath: string;
      mtimeMs: number | null;
    }
    | null;
  conversationDataView?: {
    fileName: string;
    sessionId: string | null;
    page: number;
    pageSize: number;
    totalCount: number;
    totalPages: number;
    hasPrevious: boolean;
    hasNext: boolean;
  } | null;
};

export type WorkspaceState = {
  project_id: string;
  expanded_paths: string[];
  open_file_paths: string[];
  active_file_path: string | null;
  active_dashboard: "conversation_overview" | "project_memory" | "knowledge_content" | "role_configuration" | "theme_configuration" | null;
};

export type WorkspaceStateSaveRequest = {
  expanded_paths: string[];
  open_file_paths: string[];
  active_file_path: string | null;
  active_dashboard: WorkspaceState["active_dashboard"];
};
