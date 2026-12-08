import { lazy, useMemo } from "react";
import type { MouseEvent } from "react";

import type { DocumentTab } from "../../../entities/editor/model/editorDocument";
import {
  createEditorWorkspaceFileReference,
  getEditorDocumentPath,
  type EditorWorkspaceFileReference,
} from "../../../entities/editor/model/editorWorkspaceFileReference";
import type {
  EditorPdfPageImageReferenceRequest,
  EditorPresentationSlideImageReferenceRequest,
  EditorSpreadsheetRangeImageReferenceRequest,
  EditorTextReferenceSource,
} from "../../../entities/editor/model/editorReference";
import { createDocumentExternalFileActions } from "../model/documentExternalFileActions";
import { resolveDocumentAssetUrl } from "../model/documentAssetUrls";
import { buildEditorContentResetKey, EditorLazyBoundary } from "./EditorContentBoundary";
import { FilePreviewGate } from "../../file-preview/ui/FilePreviewGate";
import type { FilePreviewInspection } from "../../file-preview/model/filePreview";

const ArchivePreview = lazy(() => import("../../archive-preview/ArchivePreview").then(module => ({ default: module.ArchivePreview })));
const DatabasePreview = lazy(() =>
  import("../../database-preview/ui/DatabasePreview").then((module) => ({ default: module.DatabasePreview })),
);
const ImagePreview = lazy(() =>
  import("./ImagePreview").then((module) => ({ default: module.ImagePreview })),
);
const PdfPreview = lazy(() =>
  import("../../pdf-preview/ui/PdfPreview").then((module) => ({ default: module.PdfPreview })),
);
const OfficePreview = lazy(() =>
  import("../../office-preview/ui/OfficePreview").then((module) => ({ default: module.OfficePreview })),
);
const VideoPreview = lazy(() =>
  import("./VideoPreview").then((module) => ({ default: module.VideoPreview })),
);

export function isDocumentAssetPreviewKind(kind: DocumentTab["kind"]) {
  return kind === "image"
    || kind === "video"
    || kind === "pdf"
    || kind === "archive"
    || kind === "database"
    || kind === "office";
}

export function DocumentAssetPreviewContent(props: DocumentAssetPreviewProps) {
  const src = resolveDocumentAssetUrl(props.activeTab);
  if (!src) return <div className="doc-editor__empty">文件来源无效，无法预览。</div>;
  if (props.activeTab.kind === "archive") {
    return <EditorLazyBoundary resetKey={buildEditorContentResetKey(props.activeTab)}>
      <ArchivePreview key={src} src={src} fileName={props.activeTab.title} allowExtract={props.allowExtract} onMissing={props.onMissing} />
    </EditorLazyBoundary>;
  }
  return (
    <FilePreviewGate key={props.activeTab.id} src={src} tab={props.activeTab} onMissing={props.onMissing}>
      {(inspection, checkedSrc) => <PreparedDocumentAssetPreview {...props} inspection={inspection} assetSrc={checkedSrc} />}
    </FilePreviewGate>
  );
}

type DocumentAssetPreviewProps = {
  activeTab: DocumentTab;
  allowExtract?: boolean;
  onCreatePdfPageImageReference?: (request: EditorPdfPageImageReferenceRequest) => Promise<void>;
  onCreatePresentationSlideImageReference?: (request: EditorPresentationSlideImageReferenceRequest) => Promise<void>;
  onCreateSpreadsheetRangeImageReference?: (request: EditorSpreadsheetRangeImageReferenceRequest) => Promise<void>;
  onMissing?: () => void;
  onReferenceWorkspaceFile?: (file: EditorWorkspaceFileReference) => void;
  onRenderedTextContextMenu: (event: MouseEvent<HTMLElement>, source: EditorTextReferenceSource) => void;
};

function PreparedDocumentAssetPreview({
  activeTab,
  onCreatePdfPageImageReference,
  onCreatePresentationSlideImageReference,
  onCreateSpreadsheetRangeImageReference,
  onMissing,
  onReferenceWorkspaceFile,
  onRenderedTextContextMenu,
  inspection,
  assetSrc,
}: DocumentAssetPreviewProps & { inspection: FilePreviewInspection; assetSrc: string }) {
  const databaseSource = useMemo(() => activeTab.fileSource?.kind === "local"
    ? { kind: "local" as const }
    : activeTab.projectId ? { kind: "project" as const, projectId: activeTab.projectId } : null,
  [activeTab.fileSource?.kind, activeTab.projectId]);
  const boundaryKey = buildEditorContentResetKey(activeTab);
  const externalFileActions = createDocumentExternalFileActions(activeTab);
  const sourceFilePath = getEditorDocumentPath(activeTab);
  const workspaceFileReference = createEditorWorkspaceFileReference(activeTab);


  if (activeTab.kind === "image") {
    return (
      <EditorLazyBoundary resetKey={boundaryKey}>
        <ImagePreview
          displayPath={activeTab.displayPath}
          fileName={activeTab.title}
          onReferenceImage={onReferenceWorkspaceFile && workspaceFileReference
            ? () => onReferenceWorkspaceFile(workspaceFileReference)
            : null}
          src={assetSrc}
        />
      </EditorLazyBoundary>
    );
  }

  if (activeTab.kind === "video") {
    return (
      <EditorLazyBoundary resetKey={boundaryKey}>
        <VideoPreview
          displayPath={activeTab.displayPath}
          fileName={activeTab.title}
          src={assetSrc}
        />
      </EditorLazyBoundary>
    );
  }

  if (activeTab.kind === "pdf") {
    return (
      <EditorLazyBoundary resetKey={boundaryKey}>
        <PdfPreview
          displayPath={activeTab.displayPath}
          fileName={activeTab.title}
          onCreatePageImageReference={onCreatePdfPageImageReference
            ? (payload) => onCreatePdfPageImageReference({
              file: payload.file,
              pageNumber: payload.pageNumber,
              projectId: activeTab.projectId,
              sourceDisplayPath: payload.sourceDisplayPath,
              sourceFileName: payload.sourceFileName,
              sourceFilePath,
            })
            : null}
          onRevealFile={externalFileActions.revealFile}
          onMissing={onMissing}
          src={assetSrc}
        />
      </EditorLazyBoundary>
    );
  }

  if (activeTab.kind === "database") {
    return (
      <EditorLazyBoundary resetKey={boundaryKey}>
        <DatabasePreview
          displayPath={activeTab.displayPath}
          fileName={activeTab.title}
          path={sourceFilePath}
          databaseSource={databaseSource}
          refreshKey={activeTab.assetVersion ?? activeTab.mtimeMs}
        />
      </EditorLazyBoundary>
    );
  }

  if (activeTab.kind === "office") {
    return (
      <div
        className="doc-editor__reference-surface"
        onContextMenu={(event) => onRenderedTextContextMenu(event, "office")}
      >
        <EditorLazyBoundary resetKey={boundaryKey}>
          <OfficePreview
            inspection={inspection}
            displayPath={activeTab.displayPath}
            fileName={activeTab.title}
            onCreatePresentationSlideImageReference={onCreatePresentationSlideImageReference
              ? (payload) => onCreatePresentationSlideImageReference({
                file: payload.file,
                projectId: activeTab.projectId,
                slideNumber: payload.slideNumber,
                sourceDisplayPath: payload.sourceDisplayPath,
                sourceFileName: payload.sourceFileName,
                sourceFilePath,
              })
              : null}
            onCreateSpreadsheetRangeImageReference={onCreateSpreadsheetRangeImageReference
              ? (payload) => onCreateSpreadsheetRangeImageReference({
                cells: payload.cells,
                file: payload.file,
                projectId: activeTab.projectId,
                rangeAddress: payload.rangeAddress,
                sheetName: payload.sheetName,
                sourceDisplayPath: payload.sourceDisplayPath,
                sourceFileName: payload.sourceFileName,
                sourceFilePath,
              })
              : null}
            onOpenNativeFile={externalFileActions.openNativeFile}
            onRevealFile={externalFileActions.revealFile}
            onMissing={onMissing}
            src={assetSrc}
          />
        </EditorLazyBoundary>
      </div>
    );
  }

  return null;
}
