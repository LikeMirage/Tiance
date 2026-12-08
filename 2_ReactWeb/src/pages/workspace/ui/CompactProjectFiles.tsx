import { ArrowClockwise, Chats, ChatCircleText, DownloadSimple, FolderOpen, List, MagnifyingGlass, Trash, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Project } from "../../../entities/project/model/project";
import type { ProjectFileDragData } from "../../../entities/project/model/projectFileDragData";
import { createProjectDocumentSource, createToolFolderDocumentSource, type DocumentFileSourceRuntime } from "../../../features/document-tabs/model/documentFileSources";
import { resolveDocumentPreview } from "../../../features/document-tabs/model/documentPreviewResolver";
import type { FileWorkspaceBrowserNode } from "../../../features/file-workspace/model/fileWorkspaceBrowserTreeModel";
import type { UseFileWorkspaceBrowserResult } from "../../../features/file-workspace/model/fileWorkspaceBrowserTypes";
import { FileWorkspaceTree } from "../../../features/file-workspace/ui/FileWorkspaceTree";
import { useProjectBrowserController } from "../../../features/project-browser/model/useProjectBrowserController";
import { useToolFolderBrowserController } from "../../../features/tool-browser/model/useToolFolderBrowserController";
import { downloadBrowserFile } from "../../../services/editor/fileAssetUrls";
import { getToolsets } from "../../../services/tools/getToolsets";
import { useI18n } from "../../../shared/i18n";
import { LoadingStrip } from "../../../shared/ui/loading-strip";

import { CompactFilePreview } from "./CompactFilePreview";

type Props = {
  project: Project;
  visible: boolean;
  onNavigation: () => void;
  onChat: () => void;
  onReference?: (file: ProjectFileDragData) => void;
};

export default function CompactProjectFiles(props: Props) {
  const [visited, setVisited] = useState(false);
  useEffect(() => { if (props.visible) setVisited(true); }, [props.visible]);
  if (!props.visible && !visited) return null;
  return props.project.project_kind === "tool" ? <ToolFiles {...props} /> : <ProjectFiles {...props} />;
}

function ProjectFiles(props: Props) {
  const id = props.project.project_id;
  const browser = useProjectBrowserController(id);
  const source = useMemo(() => createProjectDocumentSource(id), [id]);
  return <Files {...props} source={source} browser={browser} writable />;
}

function ToolFiles(props: Props) {
  const { category_id, project_id, name } = props.project;
  const browser = useToolFolderBrowserController(category_id, project_id);
  const source = useMemo(() => createToolFolderDocumentSource(category_id, project_id, name, project_id), [category_id, project_id, name]);
  const [writable, setWritable] = useState(false);
  useEffect(() => {
    if (!props.visible) { setWritable(false); return; }
    let current = true;
    void getToolsets().then(({ items }) => {
      if (current) setWritable(items.some(item => item.category_id === category_id && !item.readonly));
    }).catch(() => { if (current) setWritable(false); });
    return () => { current = false; };
  }, [category_id, props.visible]);
  return <Files {...props} source={source} browser={browser} writable={writable} />;
}

function Files({ project, visible, onNavigation, onChat, onReference, source, browser, writable }: Props & {
  source: DocumentFileSourceRuntime; browser: UseFileWorkspaceBrowserResult; writable: boolean;
}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<FileWorkspaceBrowserNode | null>(null);
  const [actions, setActions] = useState<FileWorkspaceBrowserNode | null>(null);
  const openFile = useCallback((node: FileWorkspaceBrowserNode) => {
    if (resolveDocumentPreview(node).kind === "unsupported") setActions(node);
    else setPreview(node);
  }, []);
  // Tool folders have no filesystem watcher. Reconcile their retained rows on return.
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current && (project.project_kind === "tool" || browser.errorMessage)) {
      browser.refreshTree();
    }
    wasVisible.current = visible;
  }, [visible, project.project_kind, browser.errorMessage, browser.refreshTree]);
  return <section className="compact-files" hidden={!visible} aria-label={t("fileWorkspace.files")}>
    <div className="compact-files__browse" hidden={Boolean(preview)}>
      <header className="compact-files__header">
        <button type="button" onClick={onNavigation} aria-haspopup="dialog" aria-label={t("sidebar.sessionNavigator")}><List size={20} /></button>
        <button type="button" onClick={onChat} aria-label={t("aiPanel.header.backToChat")}><Chats size={19} /></button>
        <h2>{project.name}</h2>
        <button type="button" onClick={browser.refreshTree} aria-label={t("common.actions.refresh")}><ArrowClockwise size={18} /></button>
      </header>
      <label className="compact-files__search"><MagnifyingGlass size={17} />
        <input type="search" value={browser.searchKeyword} onChange={event => browser.setSearchKeyword(event.target.value)}
          aria-label={t("common.actions.search")} placeholder={t("common.actions.search")} />
      </label>
      <div className="compact-files__tree" onKeyDownCapture={event => {
        if (!writable && (["F2", "Delete"].includes(event.key) || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v"))) {
          event.preventDefault(); event.stopPropagation();
        }
      }}>
        {browser.isLoading && !browser.treeData.length
          ? <LoadingStrip className="compact-files__loading" ariaLabel={t("fileWorkspace.loading")} label="" />
          : <FileWorkspaceTree browser={browser} onOpenFile={openFile} onShowNodeActions={setActions}
          onCreateFile={browser.createFile} onCreateFolder={browser.createFolder} onDeleteNode={browser.deleteNode}
          onRenameStart={browser.startInlineEdit} />}
      </div>
    </div>
    {actions && <FileActions node={actions} browser={browser} writable={writable}
      onClose={() => setActions(null)} onOpen={() => { setPreview(actions); setActions(null); }}
      onReference={onReference && (() => {
        onReference({ projectId: project.project_id, name: actions.name, path: actions.path, kind: actions.kind });
        setActions(null); onChat();
      })} />}
    {preview && <CompactFilePreview key={preview.path} node={preview} source={source} writable={writable} onClose={() => setPreview(null)} />}
  </section>;
}

function FileActions({ node, browser, writable, onOpen, onReference, onClose }: {
  node: FileWorkspaceBrowserNode; browser: UseFileWorkspaceBrowserResult; writable: boolean;
  onOpen: () => void; onReference?: () => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const download = node.kind === "file" && browser.assetUrl?.(node.path);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  async function remove() {
    setDeleting(true); setError("");
    try { await browser.deleteNode(node.id); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setDeleting(false); }
  }
  return <dialog ref={dialog} className="compact-file-sheet" aria-labelledby="compact-file-actions-title"
    onCancel={event => { event.preventDefault(); if (!deleting) onClose(); }}
    onClick={event => { if (!deleting && event.target === dialog.current && event.clientY < dialog.current.getBoundingClientRect().top) onClose(); }}>
    <header className="compact-files__header"><h2 id="compact-file-actions-title">{node.name}</h2>
      <button type="button" onClick={onClose} disabled={deleting} aria-label={t("common.actions.close")}><X size={18} /></button>
    </header>
    {confirming ? <>
      <p>{t("fileWorkspace.delete.single")}</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={deleting} onClick={() => setConfirming(false)}>{t("common.actions.cancel")}</button>
      <button className="compact-file-sheet__danger" type="button" disabled={deleting} onClick={() => void remove()}><Trash />{t("fileWorkspace.delete.title")}</button>
    </> : <>
      {resolveDocumentPreview(node).kind !== "unsupported" && <button type="button" onClick={onOpen}><FolderOpen />{t("common.actions.open")}</button>}
      {onReference && <button type="button" onClick={onReference}><ChatCircleText />{t("fileWorkspace.context.referenceToChat")}</button>}
      {download && <button type="button" onClick={() => { downloadBrowserFile(download, node.name); onClose(); }}><DownloadSimple />{t("fileWorkspace.context.download")}</button>}
      {writable && <button type="button" className="compact-file-sheet__danger" onClick={() => setConfirming(true)}><Trash />{t("common.actions.delete")}</button>}
    </>}
  </dialog>;
}
