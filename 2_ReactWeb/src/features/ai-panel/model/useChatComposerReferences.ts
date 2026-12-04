import { useCallback, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";

import type { EditorExternalPathReferenceRequest } from "../../../entities/editor/model/editorReference";
import type {
  ProjectFileDragData,
  ProjectFileReferenceRequest,
} from "../../../entities/project/model/projectFileDragData";
import { uploadConversationImageAttachment } from "../../../services/project/uploadConversationImageAttachment";
import { uploadProjectUserFile } from "../../../services/project/uploadProjectUserFile";
import type { DesktopPathEntry } from "../../../shared/types/desktopShell";
import { readDesktopClipboardPathEntries } from "../../desktop-shell/model/desktopClipboard";
import {
  DesktopFilePickerUnavailableError,
  selectDesktopFiles,
} from "../../desktop-shell/model/desktopFilePicker";
import type { DesktopFileDropEvent } from "../../desktop-shell/model/desktopFileDropBridge";
import {
  filePathEntries,
  resolveComposerPathReference,
} from "./composerPathReferences";

type UseChatComposerReferencesInput = {
  activeProjectIdRef: MutableRefObject<string | null>;
  activeSessionId: string | null;
  activeSessionIdRef: MutableRefObject<string | null>;
  onReferenceExternalPath?: (reference: EditorExternalPathReferenceRequest) => void;
  onReferenceProjectFile?: (file: ProjectFileDragData) => void;
  projectFileReferenceRequest?: ProjectFileReferenceRequest | null;
  projectId: string | null;
  projectRootPath: string;
  showChatView: () => void;
};

type ChatComposerUploadStatus = {
  kind: "error" | "idle" | "saving";
  message: string | null;
};

const IDLE_UPLOAD_STATUS: ChatComposerUploadStatus = { kind: "idle", message: null };

export function useChatComposerReferences({
  activeProjectIdRef,
  activeSessionId,
  activeSessionIdRef,
  onReferenceExternalPath,
  onReferenceProjectFile,
  projectFileReferenceRequest,
  projectId,
  projectRootPath,
  showChatView,
}: UseChatComposerReferencesInput) {
  const [uploadStatus, setUploadStatus] = useState<ChatComposerUploadStatus>(IDLE_UPLOAD_STATUS);
  const [filePickerRequestId, setFilePickerRequestId] = useState<number | null>(null);
  const previousProjectIdRef = useRef(projectId);
  const uploadRequestIdRef = useRef(0);
  const deviceUpload = useRef<AbortController | null>(null);
  useEffect(() => () => deviceUpload.current?.abort(), [projectId, activeSessionId]);
  const previousUploadSessionIdRef = useRef<string | null>(null);
  const handledProjectFileReferenceRequestIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (previousProjectIdRef.current === projectId) return;
    previousProjectIdRef.current = projectId;
    uploadRequestIdRef.current += 1;
    setFilePickerRequestId(null);
    setUploadStatus(IDLE_UPLOAD_STATUS);
    showChatView();
  }, [projectId, showChatView]);

  useEffect(() => {
    if (previousUploadSessionIdRef.current === activeSessionId) return;
    previousUploadSessionIdRef.current = activeSessionId;
    uploadRequestIdRef.current += 1;
    setFilePickerRequestId(null);
    setUploadStatus(IDLE_UPLOAD_STATUS);
  }, [activeSessionId]);

  const referencePathEntries = useCallback((entries: DesktopPathEntry[]) => {
    if (!projectId) return 0;
    let referencedCount = 0;
    for (const entry of entries) {
      const resolved = resolveComposerPathReference(entry, projectId, projectRootPath);
      if (!resolved) continue;
      if (resolved.kind === "project") {
        onReferenceProjectFile?.(resolved.reference);
      } else {
        onReferenceExternalPath?.(resolved.reference);
      }
      referencedCount += 1;
    }
    return referencedCount;
  }, [onReferenceExternalPath, onReferenceProjectFile, projectId, projectRootPath]);

  const handlePasteFiles = useCallback(async (files: File[]) => {
    const requestId = uploadRequestIdRef.current + 1;
    uploadRequestIdRef.current = requestId;
    const startedSessionId = activeSessionId;
    if (!projectId) {
      setUploadStatus({ kind: "error", message: "当前没有可建立引用的项目。" });
      return;
    }
    if (!startedSessionId) {
      setUploadStatus({ kind: "error", message: "当前没有可保存附件的会话。" });
      return;
    }
    setUploadStatus({ kind: "saving", message: null });
    try {
      const clipboardEntries = await readDesktopClipboardPathEntries();
      if (
        uploadRequestIdRef.current !== requestId ||
        activeProjectIdRef.current !== projectId ||
        activeSessionIdRef.current !== startedSessionId
      ) return;
      const pathEntries = clipboardEntries.length > 0
        ? clipboardEntries
        : filePathEntries(files);
      if (pathEntries.length > 0) {
        const referencedCount = referencePathEntries(pathEntries);
        setUploadStatus(referencedCount === pathEntries.length
          ? IDLE_UPLOAD_STATUS
          : { kind: "error", message: "部分文件路径无效，未能建立引用。" });
        return;
      }

      const imageFiles = files.filter((file) => file.type.startsWith("image/"));
      if (imageFiles.length === 0 || imageFiles.length !== files.length) {
        setUploadStatus({
          kind: "error",
          message: "无法读取所粘贴文件的本机路径，未建立引用。",
        });
        return;
      }
      for (const file of imageFiles) {
        const uploaded = await uploadConversationImageAttachment(projectId, startedSessionId, file);
        if (
          uploadRequestIdRef.current !== requestId ||
          activeProjectIdRef.current !== projectId ||
          activeSessionIdRef.current !== startedSessionId
        ) return;
        onReferenceProjectFile?.({
          projectId,
          path: uploaded.path,
          name: uploaded.name,
          kind: "file",
        });
      }
      if (
        uploadRequestIdRef.current !== requestId ||
        activeSessionIdRef.current !== startedSessionId
      ) return;
      setUploadStatus(IDLE_UPLOAD_STATUS);
    } catch (error) {
      if (
        uploadRequestIdRef.current !== requestId ||
        activeSessionIdRef.current !== startedSessionId
      ) return;
      setUploadStatus({
        kind: "error",
        message: error instanceof Error ? error.message : "处理粘贴引用失败。",
      });
    }
  }, [
    activeProjectIdRef,
    activeSessionId,
    activeSessionIdRef,
    onReferenceProjectFile,
    projectId,
    referencePathEntries,
  ]);

  const handleDeviceFiles = useCallback(async (files: File[]) => {
    if (!files.length || !projectId || !activeSessionId || !onReferenceProjectFile ||
        activeProjectIdRef.current !== projectId || activeSessionIdRef.current !== activeSessionId) return;
    deviceUpload.current?.abort();
    const controller = new AbortController();
    deviceUpload.current = controller;
    const requestId = ++uploadRequestIdRef.current;
    const isCurrent = () => !controller.signal.aborted && uploadRequestIdRef.current === requestId &&
      activeProjectIdRef.current === projectId && activeSessionIdRef.current === activeSessionId;
    const errors: string[] = [];
    for (const file of files) {
      if (!isCurrent()) return;
      setUploadStatus({ kind: "saving", message: `正在上传 ${file.name}…` });
      try {
        const uploaded = await uploadProjectUserFile(projectId, file, { signal: controller.signal });
        if (!isCurrent()) return;
        onReferenceProjectFile({ projectId, kind: "file", path: uploaded.path, name: uploaded.original_filename });
      } catch (error) {
        errors.push(`${file.name}：${error instanceof Error ? error.message : "上传失败"}`);
      }
    }
    if (isCurrent()) {
      deviceUpload.current = null;
      setUploadStatus(errors.length ? { kind: "error", message: errors.join("；") } : IDLE_UPLOAD_STATUS);
    }
  }, [projectId, activeSessionId, activeProjectIdRef, activeSessionIdRef, onReferenceProjectFile]);

  const handleSelectExternalFiles = useCallback(async () => {
    const requestId = uploadRequestIdRef.current + 1;
    uploadRequestIdRef.current = requestId;
    if (!projectId) {
      setUploadStatus({ kind: "error", message: "当前没有可建立引用的项目。" });
      return;
    }

    try {
      const entries = await selectDesktopFiles();
      if (
        uploadRequestIdRef.current !== requestId
        || activeProjectIdRef.current !== projectId
        || activeSessionIdRef.current !== activeSessionId
      ) return;
      if (entries.length === 0) {
        setUploadStatus(IDLE_UPLOAD_STATUS);
        return;
      }
      const referencedCount = referencePathEntries(entries);
      setUploadStatus(referencedCount === entries.length
        ? IDLE_UPLOAD_STATUS
        : { kind: "error", message: "部分文件路径无效，未能建立引用。" });
    } catch (error) {
      if (
        uploadRequestIdRef.current !== requestId
        || activeProjectIdRef.current !== projectId
        || activeSessionIdRef.current !== activeSessionId
      ) return;
      if (error instanceof DesktopFilePickerUnavailableError) {
        setUploadStatus(IDLE_UPLOAD_STATUS);
        setFilePickerRequestId(requestId);
      } else {
        setUploadStatus({ kind: "error", message: "选择文件失败，未能建立引用。" });
      }
    }
  }, [activeProjectIdRef, activeSessionId, activeSessionIdRef, projectId, referencePathEntries]);

  const closeServerFilePicker = () => setFilePickerRequestId(null);
  const selectServerFiles = (files: Pick<DesktopPathEntry, "path" | "name">[]) => {
    closeServerFilePicker();
    if (filePickerRequestId !== uploadRequestIdRef.current || activeProjectIdRef.current !== projectId
      || activeSessionIdRef.current !== activeSessionId) return;
    const count = referencePathEntries(files.map(file => ({ ...file, kind: "file" })));
    setUploadStatus(count === files.length ? IDLE_UPLOAD_STATUS : { kind: "error", message: "部分文件路径无效，未能建立引用。" });
  };

  const handleDropProjectFile = useCallback((file: ProjectFileDragData) => {
    const requestId = uploadRequestIdRef.current + 1;
    uploadRequestIdRef.current = requestId;
    if (!projectId || file.projectId !== projectId) {
      setUploadStatus({ kind: "error", message: "只能拖入当前项目里的文件。" });
      return;
    }
    if (uploadRequestIdRef.current !== requestId) return;
    onReferenceProjectFile?.(file);
    setUploadStatus(IDLE_UPLOAD_STATUS);
  }, [onReferenceProjectFile, projectId]);

  const handleDropExternalPaths = useCallback((entries: EditorExternalPathReferenceRequest[]) => {
    if (entries.length === 0) return;
    uploadRequestIdRef.current += 1;
    const referencedCount = referencePathEntries(entries);
    setUploadStatus(referencedCount === entries.length
      ? IDLE_UPLOAD_STATUS
      : { kind: "error", message: "部分路径无效，未能建立引用。" });
  }, [referencePathEntries]);

  const handleExternalFileDrop = useCallback((event: DesktopFileDropEvent) => {
    if (event.kind === "resolved") {
      handleDropExternalPaths(event.entries);
      return;
    }
    setUploadStatus({
      kind: "error",
      message: "桌面壳未能读取所拖入文件的本机路径，未建立引用。",
    });
  }, [handleDropExternalPaths]);

  useEffect(() => {
    if (!projectFileReferenceRequest) return;
    if (
      handledProjectFileReferenceRequestIdRef.current ===
      projectFileReferenceRequest.requestId
    ) return;
    handledProjectFileReferenceRequestIdRef.current = projectFileReferenceRequest.requestId;
    showChatView();
    handleDropProjectFile(projectFileReferenceRequest);
  }, [handleDropProjectFile, projectFileReferenceRequest, showChatView]);

  return {
    isServerFilePickerOpen: filePickerRequestId !== null,
    closeServerFilePicker,
    selectServerFiles,
    handleDropExternalPaths,
    handleDropProjectFile,
    handleExternalFileDrop,
    handlePasteFiles,
    handleDeviceFiles,
    handleSelectExternalFiles,
    uploadStatus,
  };
}
