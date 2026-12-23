import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ToolFolder } from "../../../entities/tool/model/toolset";
import { dispatchProjectCatalogChanged } from "../../../entities/project/model/projectCatalogEvents";
import {
  publishToolCatalogChange,
  subscribeToolCatalogChanges,
} from "../../../entities/tool/model/toolCatalogEvents";
import { createToolFolder as createToolFolderRequest } from "../../../services/tools/createToolFolder";
import { deleteToolFolder as deleteToolFolderRequest } from "../../../services/tools/deleteToolFolder";
import { getToolFolders } from "../../../services/tools/getToolFolders";
import { moveToolFolderToToolset as moveToolFolderToToolsetRequest } from "../../../services/tools/moveToolFolderToToolset";
import { revealToolFolder as revealToolFolderRequest } from "../../../services/tools/revealToolFolder";
import { renameToolFolder as renameToolFolderRequest } from "../../../services/tools/renameToolFolder";

type LoadState = "idle" | "loading" | "ready" | "error";

type ToolFolderCacheEntry = {
  items?: ToolFolder[];
  error?: string | null;
};

const EMPTY_FOLDERS: ToolFolder[] = [];

export type UseToolFoldersResult = {
  clearPendingRenameFolder: () => void;
  collapseFolder: () => void;
  createToolFolder: () => Promise<ToolFolder>;
  deleteToolFolder: (folderId: string) => Promise<void>;
  displayedToolsetId: string | null;
  error: string | null;
  expandedFolder: ToolFolder | null;
  expandedFolderId: string | null;
  expandFolder: (folderId: string) => void;
  selectedFolder: ToolFolder | null;
  selectedFolderId: string | null;
  selectFolder: (folderId: string) => void;
  isCreatingToolFolder: boolean;
  items: ToolFolder[];
  pendingRenameFolderId: string | null;
  reload: () => void;
  moveToolFolderToToolset: (folderId: string, targetToolsetId: string) => Promise<ToolFolder>;
  renameToolFolder: (folderId: string, name: string) => Promise<void>;
  revealToolFolder: (folderId: string) => Promise<void>;
  readonly: boolean;
  state: LoadState;
};

export function useToolFolders(
  toolsetId: string | null,
  options: {
    readonly: boolean;
  },
): UseToolFoldersResult {
  const sourceIdRef = useRef(`tool-folders:${Math.random().toString(36).slice(2)}`);
  const displayedToolsetId = toolsetId;
  const displayedReadonly = options.readonly;
  const [cache, setCache] = useState(() => new Map<string, ToolFolderCacheEntry>());
  const [requestKey, setRequestKey] = useState(0);
  const [isCreatingToolFolder, setIsCreatingToolFolder] = useState(false);
  const [pendingRenameFolderId, setPendingRenameFolderId] = useState<string | null>(null);
  const [requestedExpandedFolderId, setExpandedFolderId] = useState<string | null>(null);
  const [requestedSelectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const displayedToolsetIdRef = useRef(toolsetId);
  const pendingLoadRef = useRef<{ toolsetId: string; controller: AbortController } | null>(null);

  const currentEntry = toolsetId ? cache.get(toolsetId) : undefined;
  const items = currentEntry?.items ?? EMPTY_FOLDERS;
  const error = currentEntry?.error ?? null;
  const state: LoadState = !toolsetId ? "idle" : currentEntry?.items ? "ready" : error ? "error" : "loading";

  useLayoutEffect(() => {
    displayedToolsetIdRef.current = toolsetId;
  }, [toolsetId]);

  const updateCacheEntry = useCallback((
    id: string,
    update: (entry: ToolFolderCacheEntry | undefined) => ToolFolderCacheEntry | undefined,
  ) => {
    setCache((current) => {
      const before = current.get(id);
      const after = update(before);
      if (after === before) return current;
      const next = new Map(current);
      if (after) next.set(id, after);
      else next.delete(id);
      return next;
    });
  }, []);
  const updateItems = useCallback((id: string, update: (items: ToolFolder[]) => ToolFolder[]) => {
    updateCacheEntry(id, (entry) => entry?.items ? { ...entry, items: update(entry.items) } : entry);
  }, [updateCacheEntry]);
  const setError = useCallback((nextError: string | null) => {
    if (!toolsetId) return;
    updateCacheEntry(toolsetId, (entry) =>
      (entry?.error ?? null) === nextError ? entry : { ...entry, error: nextError },
    );
  }, [toolsetId, updateCacheEntry]);
  const reload = useCallback(() => {
    pendingLoadRef.current?.controller.abort();
    setRequestKey((current) => current + 1);
  }, []);

  useEffect(() => {
    if (!toolsetId) return;
    const controller = new AbortController();
    const request = { toolsetId, controller };
    pendingLoadRef.current = request;
    setError(null);

    void getToolFolders(toolsetId, { signal: controller.signal })
      .then((response) => {
        if (!controller.signal.aborted) {
          updateCacheEntry(toolsetId, () => ({ items: response.items }));
        }
      })
      .catch((loadError: unknown) => {
        if (!controller.signal.aborted) {
          setError(loadError instanceof Error ? loadError.message : "工具载入失败。");
        }
      })
      .finally(() => {
        if (pendingLoadRef.current === request) pendingLoadRef.current = null;
      });

    return () => {
      controller.abort();
      if (pendingLoadRef.current === request) pendingLoadRef.current = null;
    };
  }, [requestKey, setError, toolsetId, updateCacheEntry]);

  useEffect(() => {
    if (toolsetId && !currentEntry?.items) return;
    setExpandedFolderId((current) =>
      items.some((folder) => folder.project_id === current) ? current : null,
    );
    setSelectedFolderId((current) =>
      items.some((folder) => folder.project_id === current) ? current : items[0]?.project_id ?? null,
    );
  }, [currentEntry?.items, items, toolsetId]);

  useEffect(() =>
    subscribeToolCatalogChanges((change) => {
      if (change.kind !== "folders" && change.kind !== "metadata") return;
      const activeId = displayedToolsetIdRef.current;
      if (change.sourceId === sourceIdRef.current) {
        if (change.toolsetId === activeId) reload();
        return;
      }
      if (change.kind === "metadata" && change.toolsetId && change.folderId && change.runtimeSettings) {
        const { toolsetId, folderId, runtimeSettings } = change;
        updateItems(toolsetId, (folders) => folders.map((folder) =>
          folder.project_id === folderId ? { ...folder, runtime_settings: runtimeSettings } : folder,
        ));
        if (pendingLoadRef.current?.toolsetId === toolsetId) reload();
        return;
      }
      if (change.toolsetId) {
        if (change.toolsetId === activeId) reload();
        else updateCacheEntry(change.toolsetId, () => undefined);
      } else {
        setCache((current) => {
          const active = activeId ? current.get(activeId) : undefined;
          return activeId && active ? new Map([[activeId, active]]) : new Map();
        });
        reload();
      }
    }),
  [reload, updateCacheEntry, updateItems]);

  const clearPendingRenameFolder = useCallback(() => setPendingRenameFolderId(null), []);
  const createToolFolder = useCallback(async () => {
    if (!displayedToolsetId || displayedReadonly) {
      const message = "当前工具分类不能新增工具。";
      setError(message);
      throw new Error(message);
    }
    setIsCreatingToolFolder(true);
    setError(null);
    try {
      const created = await createToolFolderRequest(displayedToolsetId);
      updateItems(displayedToolsetId, (current) => [
        ...current.filter((item) => item.project_id !== created.project_id),
        created,
      ]);
      if (displayedToolsetIdRef.current === displayedToolsetId) {
        setPendingRenameFolderId(created.project_id);
        setSelectedFolderId(created.project_id);
      }
      publishToolCatalogChange({
        folderId: created.project_id,
        kind: "folders",
        sourceId: sourceIdRef.current,
        toolsetId: displayedToolsetId,
      });
      dispatchProjectCatalogChanged();
      return created;
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "工具创建失败。");
      throw createError;
    } finally {
      setIsCreatingToolFolder(false);
    }
  }, [displayedReadonly, displayedToolsetId, setError, updateItems]);

  const deleteToolFolder = useCallback(async (folderId: string) => {
    if (!displayedToolsetId) {
      const message = "请先选择工具分类。";
      setError(message);
      throw new Error(message);
    }
    if (displayedReadonly) {
      const message = "当前工具分类不能删除工具。";
      setError(message);
      throw new Error(message);
    }
    setError(null);
    try {
      await deleteToolFolderRequest(displayedToolsetId, folderId);
      updateItems(displayedToolsetId, (current) =>
        current.filter((item) => item.project_id !== folderId),
      );
      setExpandedFolderId((current) => current === folderId ? null : current);
      setSelectedFolderId((current) => current === folderId ? null : current);
      publishToolCatalogChange({
        folderId,
        kind: "folders",
        sourceId: sourceIdRef.current,
        toolsetId: displayedToolsetId,
      });
      dispatchProjectCatalogChanged();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "工具删除失败。");
      throw deleteError;
    }
  }, [displayedReadonly, displayedToolsetId, setError, updateItems]);

  const collapseFolder = useCallback(() => setExpandedFolderId(null), []);
  const expandFolder = useCallback((folderId: string) => {
    setSelectedFolderId(folderId);
    setExpandedFolderId((current) => current === folderId ? current : folderId);
  }, []);
  const selectFolder = useCallback((folderId: string) => {
    setSelectedFolderId((current) => current === folderId ? current : folderId);
  }, []);
  const moveToolFolderToToolset = useCallback(async (
    folderId: string,
    targetToolsetId: string,
  ) => {
    if (!displayedToolsetId) {
      const message = "请先选择工具分类。";
      setError(message);
      throw new Error(message);
    }
    if (displayedReadonly) {
      const message = "当前工具分类不能移动工具。";
      setError(message);
      throw new Error(message);
    }
    setError(null);
    try {
      const moved = await moveToolFolderToToolsetRequest(
        displayedToolsetId,
        folderId,
        targetToolsetId,
      );
      updateItems(displayedToolsetId, (current) =>
        current.filter((item) => item.project_id !== folderId),
      );
      updateItems(targetToolsetId, (current) => [
        ...current.filter((item) => item.project_id !== folderId),
        moved,
      ]);
      setExpandedFolderId((current) => current === folderId ? null : current);
      setSelectedFolderId((current) => current === folderId ? null : current);
      publishToolCatalogChange({
        folderId,
        kind: "folders",
        sourceId: sourceIdRef.current,
        toolsetId: displayedToolsetId,
      });
      publishToolCatalogChange({
        folderId: moved.project_id,
        kind: "folders",
        sourceId: sourceIdRef.current,
        toolsetId: targetToolsetId,
      });
      dispatchProjectCatalogChanged();
      return moved;
    } catch (moveError) {
      setError(moveError instanceof Error ? moveError.message : "工具移动失败。");
      throw moveError;
    }
  }, [displayedReadonly, displayedToolsetId, setError, updateItems]);

  const renameToolFolder = useCallback(async (folderId: string, name: string) => {
    if (!displayedToolsetId) {
      const message = "请先选择工具分类。";
      setError(message);
      throw new Error(message);
    }
    if (displayedReadonly) {
      const message = "当前工具分类不能重命名工具。";
      setError(message);
      throw new Error(message);
    }
    const normalizedName = name.trim();
    if (!normalizedName) {
      const message = "工具名称不能为空。";
      setError(message);
      throw new Error(message);
    }
    setError(null);
    try {
      const updated = await renameToolFolderRequest(displayedToolsetId, folderId, normalizedName);
      updateItems(displayedToolsetId, (current) =>
        current.map((item) => item.project_id === folderId ? updated : item),
      );
      publishToolCatalogChange({
        folderId,
        kind: "folders",
        sourceId: sourceIdRef.current,
        toolsetId: displayedToolsetId,
      });
      dispatchProjectCatalogChanged();
    } catch (renameError) {
      setError(renameError instanceof Error ? renameError.message : "工具重命名失败。");
      throw renameError;
    }
  }, [displayedReadonly, displayedToolsetId, setError, updateItems]);

  const revealToolFolder = useCallback(async (folderId: string) => {
    if (!displayedToolsetId) {
      const message = "请先选择工具分类。";
      setError(message);
      throw new Error(message);
    }
    setError(null);
    try {
      await revealToolFolderRequest(displayedToolsetId, folderId);
    } catch (revealError) {
      setError(revealError instanceof Error ? revealError.message : "工具打开失败。");
      throw revealError;
    }
  }, [displayedToolsetId, setError]);

  const expandedFolder = useMemo(
    () => items.find((item) => item.project_id === requestedExpandedFolderId) ?? null,
    [items, requestedExpandedFolderId],
  );
  const selectedFolder = useMemo(
    () => items.find((item) => item.project_id === requestedSelectedFolderId) ?? items[0] ?? null,
    [items, requestedSelectedFolderId],
  );

  return useMemo(() => ({
    clearPendingRenameFolder,
    collapseFolder,
    createToolFolder,
    deleteToolFolder,
    displayedToolsetId,
    error,
    expandedFolder,
    expandedFolderId: expandedFolder?.project_id ?? null,
    expandFolder,
    selectedFolder,
    selectedFolderId: selectedFolder?.project_id ?? null,
    selectFolder,
    isCreatingToolFolder,
    items,
    pendingRenameFolderId,
    reload,
    moveToolFolderToToolset,
    renameToolFolder,
    revealToolFolder,
    readonly: displayedReadonly,
    state,
  }), [
    clearPendingRenameFolder,
    collapseFolder,
    createToolFolder,
    deleteToolFolder,
    displayedReadonly,
    displayedToolsetId,
    error,
    expandedFolder,
    expandFolder,
    selectedFolder,
    selectFolder,
    isCreatingToolFolder,
    items,
    moveToolFolderToToolset,
    pendingRenameFolderId,
    reload,
    renameToolFolder,
    revealToolFolder,
    state,
  ]);
}
