import { ArrowLeft, FloppyDisk, PencilSimple } from "@phosphor-icons/react";
import { lazy, useEffect, useMemo, useRef, useState } from "react";
import type { DocumentFileSourceRuntime } from "../../../features/document-tabs/model/documentFileSources";
import { buildWorkspaceFileTab, hydrateWorkspaceFileTab } from "../../../features/document-tabs/model/documentFileTabs";
import { resolveDocumentPreview } from "../../../features/document-tabs/model/documentPreviewResolver";
import { createMarkdownAssetUrlResolver } from "../../../features/document-editor-canvas/model/markdownPreviewAssets";
import { EditorLazyBoundary } from "../../../features/document-editor-canvas/ui/EditorContentBoundary";
import type { FileWorkspaceBrowserNode } from "../../../features/file-workspace/model/fileWorkspaceBrowserTreeModel";
import { LazyMarkdownPreview } from "../../../features/markdown-preview/ui/LazyMarkdownPreview";
import { useI18n } from "../../../shared/i18n";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";

const CodeEditor = lazy(() => import("../../../features/editor/ui/CodeEditor").then(module => ({ default: module.CodeEditor })));
const AssetPreview = lazy(() => import("../../../features/document-editor-canvas/ui/DocumentAssetPreviewContent").then(module => ({ default: module.DocumentAssetPreviewContent })));
const nativeTextMenu = () => {};

export function CompactFilePreview({ node, source, writable, onClose }: {
  node: FileWorkspaceBrowserNode; source: DocumentFileSourceRuntime; writable: boolean; onClose: () => void;
}) {
  const { t } = useI18n();
  const initial = useMemo(() => buildWorkspaceFileTab(node, source.source, node.path, resolveDocumentPreview(node)), [node, source]);
  const resolveAssetUrl = useMemo(() => createMarkdownAssetUrlResolver(initial), [initial]);
  const [tab, setTab] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const saveCommand = useRef<(() => void) | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    if (initial.kind !== "text") return;
    const controller = new AbortController();
    setError("");
    void source.getApi().readTextFile(node.path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setTab(hydrateWorkspaceFileTab(initial, source.source, node.path, result));
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [attempt, initial, node.path, source]);

  useEffect(() => {
    if (!dirty) return;
    const preventLeave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", preventLeave);
    return () => window.removeEventListener("beforeunload", preventLeave);
  }, [dirty]);

  async function save(content: string) {
    if (inFlight.current || !writable || !editing) return;
    inFlight.current = true;
    setSaving(true); setError("");
    try {
      const saved = await source.getApi().saveTextFile(node.path, content, { expectedMtimeMs: tab.mtimeMs });
      source.publishSavedNode?.(saved);
      setTab(current => ({ ...current, content, savedContent: content, mtimeMs: saved.mtime_ms ?? null }));
      setDirty(false); setEditing(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setSaving(false); }
  }
  return <section className="compact-file-preview">
    <header className="compact-files__header">
      <button type="button" disabled={saving} aria-label={t("fileWorkspace.backToFiles")}
        onClick={() => dirty ? setConfirmLeave(true) : onClose()}><ArrowLeft size={20} /></button>
      <h2>{node.name}</h2>
      {writable && tab.kind === "text" && tab.textContentLoaded && (editing
        ? <button type="button" aria-label={t("common.actions.save")} disabled={saving} onClick={() => saveCommand.current?.()}><FloppyDisk size={19} /></button>
        : <button type="button" aria-label={t("common.actions.edit")} onClick={() => setEditing(true)}><PencilSimple size={19} /></button>)}
    </header>
    {error && <div role="alert" className="ai-panel__inline-error">{error}
      {!tab.textContentLoaded && <button type="button" onClick={() => setAttempt(current => current + 1)}>{t("common.actions.retry")}</button>}
    </div>}
    <div className="compact-file-preview__body" inert={saving}>
      <EditorLazyBoundary resetKey={tab.id}>
        {tab.kind !== "text" ? <AssetPreview activeTab={tab} allowExtract={writable} onRenderedTextContextMenu={nativeTextMenu} />
          : !tab.textContentLoaded ? (!error && <p role="status">{t("fileWorkspace.loading")}</p>)
          : editing ? <CodeEditor value={tab.content} languageId={tab.languageId} saveCommandRef={saveCommand}
              onDirty={() => setDirty(true)} onChange={content => {
                setDirty(content !== tab.savedContent);
                setTab(current => current.content === content ? current : { ...current, content });
              }} onSave={save} readOnly={saving} />
          : tab.languageId === "markdown" ? <div className="compact-file-preview__reading"><LazyMarkdownPreview
              content={tab.content} renderStrategy="progressive" resolveAssetUrl={resolveAssetUrl} /></div>
          : <pre className="compact-file-preview__reading">{tab.content}</pre>}
      </EditorLazyBoundary>
    </div>
    {confirmLeave && <ConfirmModal danger title={t("fileWorkspace.backToFiles")} message={t("fileWorkspace.discardDraft")}
      confirmLabel={t("fileWorkspace.discard")} cancelLabel={t("common.actions.cancel")}
      onCancel={() => setConfirmLeave(false)} onConfirm={onClose} />}
  </section>;
}
