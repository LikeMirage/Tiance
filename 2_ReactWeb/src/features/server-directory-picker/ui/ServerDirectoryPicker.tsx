import {
  ArrowRight,
  ArrowUp,
  DownloadSimple,
  File,
  Folder,
  HardDrive,
  X,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createPortal } from "react-dom";
import { HttpRequestError } from "../../../services/http/httpClient";
import { downloadBrowserFile, localAssetUrl } from "../../../services/editor/fileAssetUrls";
import { ContextMenu, ContextMenuItem } from "../../../shared/ui/context-menu";

import {
  listServerDirectories,
  type ServerDirectoryEntry,
  type ServerDirectoryListing,
} from "../../../services/workspace/serverDirectoryBrowser";
import { useI18n } from "../../../shared/i18n";
import "./server-directory-picker.css";

type ServerDirectoryPickerProps = {
  onCancel: () => void;
  initialPath?: string;
} & (
  | { mode?: "directory"; onSelect: (path: string) => Promise<void> }
  | { mode: "files"; onSelect: (files: ServerDirectoryEntry[]) => void }
  | { mode: "explore"; locate: (signal: AbortSignal) => Promise<ServerDirectoryListing>;
      onOpenFile?: (path: string) => Promise<void> }
);

export function ServerDirectoryPicker(props: ServerDirectoryPickerProps) {
  const { onCancel, initialPath } = props;
  const filesMode = props.mode === "files";
  const explore = props.mode === "explore";
  const locate = explore ? props.locate : undefined;
  const { t } = useI18n();
  const [listing, setListing] = useState<ServerDirectoryListing | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Map<string, ServerDirectoryEntry>>(() => new Map());
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const revealedRow = useRef<HTMLButtonElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const [fileMenu, setFileMenu] = useState<{ file: ServerDirectoryEntry; x: number; y: number } | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  const loadDirectory = useCallback(async (path?: string) => {
    requestRef.current?.abort();
    setFileMenu(null);
    const request = new AbortController();
    requestRef.current = request;
    setIsLoading(true);
    setError(null);
    try {
      const nextListing = locate && path === undefined
        ? await locate(request.signal)
        : await listServerDirectories(path, request.signal, filesMode || explore);
      if (request.signal.aborted || requestRef.current !== request) return;
      setListing(nextListing);
      setActiveFile(nextListing.selected_path ?? null);
      setPathInput(nextListing.path);
      if ((filesMode || explore) && !Array.isArray(nextListing.files)) setError(t("workspace.directoryPicker.updateRequired"));
    } catch (loadError) {
      if (request.signal.aborted) return;
      if (locate && path === undefined && loadError instanceof HttpRequestError
        && loadError.status === 404 && loadError.message === "Not Found") {
        setError(t("workspace.directoryPicker.updateRequired"));
      } else {
        setError(loadError instanceof Error ? loadError.message : t("workspace.directoryPicker.loadFailed"));
      }
    } finally {
      if (requestRef.current === request) {
        setIsLoading(false);
      }
    }
  }, [filesMode, explore, locate, t]);

  useEffect(() => {
    if (listing?.selected_path) revealedRow.current?.scrollIntoView({ block: "nearest" });
  }, [listing]);

  useEffect(() => {
    void loadDirectory(initialPath);
    return () => requestRef.current?.abort();
  }, [initialPath, loadDirectory]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !fileMenu && !isSubmitting) onCancel();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [fileMenu, isSubmitting, onCancel]);

  const handlePathSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (pathInput.trim()) void loadDirectory(pathInput);
  };

  const openFile = async (path: string) => {
    if (props.mode !== "explore" || !props.onOpenFile || isLoading || isSubmitting) return;
    setIsSubmitting(true);
    setError(null);
    try {
      await props.onOpenFile(path);
      onCancel();
    } catch (openError) {
      setError(openError instanceof Error ? openError.message : t("workspace.directoryPicker.openFailed"));
      setIsSubmitting(false);
    }
  };

  const handleSelect = async () => {
    if (!listing || isLoading || isSubmitting) return;
    if (props.mode === "explore") {
      if (activeFile) await openFile(activeFile);
      return;
    }
    if (props.mode === "files") {
      if (selectedFiles.size) props.onSelect(Array.from(selectedFiles.values()));
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      await props.onSelect(listing.path);
    } catch (selectError) {
      setError(selectError instanceof Error ? selectError.message : t("workspace.directoryPicker.importFailed"));
      setIsSubmitting(false);
    }
  };

  return createPortal(
    <div ref={backdrop} className="server-directory-picker__backdrop" role="presentation">
      <section
        className="server-directory-picker"
        role="dialog"
        aria-modal="true"
        aria-labelledby="server-directory-picker-title"
      >
        <header className="server-directory-picker__header">
          <h3 id="server-directory-picker-title">{t(explore ? "workspace.directoryPicker.explorerTitle"
            : filesMode ? "workspace.directoryPicker.filesTitle" : "workspace.directoryPicker.title")}</h3>
          <button
            type="button"
            aria-label={t("common.actions.close")}
            disabled={isSubmitting}
            onClick={onCancel}
          >
            <X size={17} />
          </button>
        </header>

        <form className="server-directory-picker__path" onSubmit={handlePathSubmit}>
          <input
            aria-label={t("workspace.directoryPicker.pathLabel")}
            value={pathInput}
            disabled={isSubmitting}
            placeholder={t("workspace.directoryPicker.pathPlaceholder")}
            onChange={(event) => setPathInput(event.target.value)}
          />
          <button
            type="submit"
            aria-label={t("workspace.directoryPicker.go")}
            title={t("workspace.directoryPicker.go")}
            disabled={isLoading || isSubmitting || !pathInput.trim()}
          >
            <ArrowRight size={16} weight="bold" />
          </button>
        </form>

        <div className="server-directory-picker__body">
          <nav className="server-directory-picker__roots" aria-label={t("workspace.directoryPicker.roots")}>
            {listing?.roots.map((root) => (
              <button
                type="button"
                key={root.path}
                title={root.path}
                disabled={isSubmitting}
                onClick={() => void loadDirectory(root.path)}
              >
                <HardDrive size={16} />
                <span>{root.name}</span>
              </button>
            ))}
          </nav>

          <div className="server-directory-picker__directory-pane">
            {listing?.parent_path ? (
              <button
                className="server-directory-picker__directory server-directory-picker__parent"
                type="button"
                disabled={isLoading || isSubmitting}
                onClick={() => void loadDirectory(listing.parent_path ?? undefined)}
              >
                <ArrowUp size={16} />
                <span>{t("workspace.directoryPicker.parent")}</span>
              </button>
            ) : null}
            <div className="server-directory-picker__directories">
              {!isLoading && !error && listing?.directories.length === 0 && ((!filesMode && !explore) || listing.files?.length === 0) ? (
                <p className="server-directory-picker__empty">{t(filesMode || explore ? "workspace.directoryPicker.emptyDirectory" : "workspace.directoryPicker.empty")}</p>
              ) : null}
              {listing?.directories.map((directory) => (
                <button
                  className="server-directory-picker__directory"
                  type="button"
                  key={directory.path}
                  title={directory.path}
                  disabled={isLoading || isSubmitting}
                  onClick={() => void loadDirectory(directory.path)}
                >
                  <Folder size={16} weight="fill" />
                  <span>{directory.name}</span>
                </button>
              ))}
              {filesMode && listing?.files?.map((file) => (
                <label className="server-directory-picker__directory" key={file.path} title={file.path}>
                  <input type="checkbox" checked={selectedFiles.has(file.path)} disabled={isLoading}
                    onChange={() => setSelectedFiles((previous) => {
                      const next = new Map(previous);
                      if (next.has(file.path)) next.delete(file.path);
                      else next.set(file.path, file);
                      return next;
                    })}
                  />
                  <File size={16} />
                  <span>{file.name}</span>
                </label>
              ))}
              {explore && listing?.files?.map(file => (
                <button className="server-directory-picker__directory" type="button" key={file.path}
                  ref={file.path === listing.selected_path ? revealedRow : undefined}
                  title={file.path} aria-pressed={activeFile === file.path} disabled={isLoading || isSubmitting}
                  onClick={() => setActiveFile(file.path)} onDoubleClick={() => void openFile(file.path)}
                  onContextMenu={event => {
                    if (window.pywebview?.api) return;
                    event.preventDefault();
                    setActiveFile(file.path);
                    setFileMenu({ file, x: event.clientX, y: event.clientY });
                  }}
                  onKeyDown={event => {
                    if (event.key === "Enter" && props.onOpenFile) { event.preventDefault(); void openFile(file.path); }
                  }}>
                  <File size={16} /><span>{file.name}</span>
                </button>
              ))}
              {isLoading ? (
                <p className="server-directory-picker__empty">{t("common.status.loading")}</p>
              ) : null}
            </div>
          </div>
        </div>

        <footer className="server-directory-picker__footer">
          <div className="server-directory-picker__selection">
            {explore ? <input className="server-directory-picker__selected-path" readOnly
              aria-label={t("workspace.directoryPicker.location")} value={activeFile ?? listing?.path ?? ""}
              onFocus={event => event.currentTarget.select()} /> : filesMode ? <span>{t("workspace.directoryPicker.fileCount", { count: selectedFiles.size })}</span> : <>
              <span>{t("workspace.directoryPicker.selected")}</span>
              <strong title={listing?.path}>{listing?.path ?? "—"}</strong>
            </>}
          </div>
          {error ? <p role="alert">{error}</p> : null}
          <div className="server-directory-picker__actions">
            <button type="button" disabled={isSubmitting} onClick={onCancel}>
              {t(explore ? "common.actions.close" : "common.actions.cancel")}
            </button>
            {(!explore || props.onOpenFile) && <button
              className="server-directory-picker__primary"
              type="button"
              disabled={!listing || isLoading || isSubmitting || (filesMode && selectedFiles.size === 0) || (explore && !activeFile)}
              onClick={() => void handleSelect()}
            >
              {explore ? t("workspace.directoryPicker.openInEditor") : isSubmitting
                ? t("workspace.directoryPicker.importing")
                : t(filesMode ? "workspace.directoryPicker.addFiles" : "workspace.directoryPicker.import")}
            </button>}
          </div>
        </footer>
        {fileMenu && (
          <ContextMenu withIcons portalTarget={backdrop.current} position={fileMenu} onClose={() => setFileMenu(null)}>
            <ContextMenuItem icon={<DownloadSimple size={16} />} activation="click" onSelect={() => {
              downloadBrowserFile(localAssetUrl(fileMenu.file.path), fileMenu.file.name);
              setFileMenu(null);
            }}>
              {t("fileWorkspace.context.download")}
            </ContextMenuItem>
          </ContextMenu>
        )}
      </section>
    </div>,
    document.body,
  );
}
