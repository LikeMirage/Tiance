import {
  ArrowClockwise,
  ArrowSquareOut,
  CaretDown,
  CaretRight,
  ChatCircleText,
  ClipboardText,
  Copy,
  DownloadSimple,
  FilePlus,
  FolderOpen,
  FolderPlus,
  PencilSimple,
  Scissors,
  Trash,
} from "@phosphor-icons/react";
import { flushSync } from "react-dom";
import { downloadBrowserFile } from "../../../services/editor/fileAssetUrls";

import type { FileWorkspaceBrowserNode } from "../model/fileWorkspaceBrowserTreeModel";
import { getParentWorkspacePath } from "../model/fileWorkspaceBrowserTreeModel";
import type { UseFileWorkspaceBrowserResult } from "../model/fileWorkspaceBrowserTypes";
import { useI18n } from "../../../shared/i18n";
import { ContextMenu, ContextMenuItem, ContextMenuSeparator } from "../../../shared/ui/context-menu";
import {
  copyToClipboard,
  getActionNodeIds,
  pasteClipboard,
} from "./fileWorkspaceTreeActions";
import type {
  FileWorkspaceClipboardState,
  FileWorkspaceContextMenuState,
} from "./fileWorkspaceTreeUiTypes";

type ContextMenuSetter = (state: FileWorkspaceContextMenuState) => void;
type ClipboardSetter = (state: FileWorkspaceClipboardState) => void;
type CopyNodesToSystemClipboard = (nodes: FileWorkspaceBrowserNode[]) => Promise<string[] | null>;
type ResolveSystemClipboardPaste = (
  clipboard: FileWorkspaceClipboardState,
) => Promise<"internal" | "handled">;

function closeContextMenuNow(setContextMenu: ContextMenuSetter) {
  flushSync(() => {
    setContextMenu(null);
  });
}

function runContextMenuAction(
  setContextMenu: ContextMenuSetter,
  action: () => void,
) {
  closeContextMenuNow(setContextMenu);
  action();
}

export function FileWorkspaceRootContextMenu({
  browser,
  clipboard,
  contextMenu,
  onCreateFile,
  onCreateFolder,
  setClipboard,
  setContextMenu,
  resolveSystemClipboardPaste,
}: {
  browser: UseFileWorkspaceBrowserResult;
  clipboard: FileWorkspaceClipboardState;
  contextMenu: Extract<FileWorkspaceContextMenuState, { mode: "root" }>;
  onCreateFile: (parentId?: string) => void;
  onCreateFolder: (parentId?: string) => void;
  setClipboard: ClipboardSetter;
  setContextMenu: ContextMenuSetter;
  resolveSystemClipboardPaste?: ResolveSystemClipboardPaste;
}) {
  const { t } = useI18n();
  const closeMenu = () => closeContextMenuNow(setContextMenu);

  return (
    <ContextMenu withIcons onClose={closeMenu} position={{ x: contextMenu.x, y: contextMenu.y }}>
      <ContextMenuItem
        icon={<FilePlus size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          onCreateFile(undefined);
        })}
      >
        {t("fileWorkspace.context.createFile")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<FolderPlus size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          onCreateFolder(undefined);
        })}
      >
        {t("fileWorkspace.context.createFolder")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem
        icon={<ClipboardText size={16} />}
        disabled={!clipboard && !resolveSystemClipboardPaste}
        onSelect={() => {
          if (!clipboard && !resolveSystemClipboardPaste) {
            return;
          }
          runContextMenuAction(setContextMenu, () => {
            void pasteClipboard(browser, clipboard, null, setClipboard, resolveSystemClipboardPaste).catch(
              () => undefined,
            );
          });
        }}
      >
        {t("fileWorkspace.context.paste")}
      </ContextMenuItem>
      {clipboard ? (
        <ContextMenuItem
          onSelect={() => runContextMenuAction(setContextMenu, () => {
            setClipboard(null);
          })}
        >
          {t("fileWorkspace.context.clearClipboard")}
        </ContextMenuItem>
      ) : null}
      <ContextMenuSeparator />
      <ContextMenuItem
        icon={<ArrowClockwise size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          browser.refreshTree();
        })}
      >
        {t("common.actions.refresh")}
      </ContextMenuItem>
    </ContextMenu>
  );
}

export function FileWorkspaceSelectionContextMenu({
  browser,
  contextMenu,
  setClipboard,
  setContextMenu,
  setPendingDeleteNodeIds,
  copyNodesToSystemClipboard,
}: {
  browser: UseFileWorkspaceBrowserResult;
  contextMenu: Extract<FileWorkspaceContextMenuState, { mode: "selection" }>;
  setClipboard: ClipboardSetter;
  setContextMenu: ContextMenuSetter;
  setPendingDeleteNodeIds: (nodeIds: string[] | null) => void;
  copyNodesToSystemClipboard?: CopyNodesToSystemClipboard;
}) {
  const { t } = useI18n();
  const closeMenu = () => closeContextMenuNow(setContextMenu);
  const nodeIds = getActionNodeIds(browser, contextMenu.nodeIds);
  const selectedCount = nodeIds.length;

  return (
    <ContextMenu withIcons onClose={closeMenu} position={{ x: contextMenu.x, y: contextMenu.y }}>
      <ContextMenuItem
        icon={<Copy size={16} />}
        disabled={selectedCount === 0}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          copyToClipboard(browser, nodeIds, setClipboard, copyNodesToSystemClipboard);
        })}
      >
        {t("fileWorkspace.context.copyItems", { count: selectedCount })}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<Scissors size={16} />}
        disabled={selectedCount === 0}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          setClipboard({ mode: "cut", nodeIds });
        })}
      >
        {t("fileWorkspace.context.cutItems", { count: selectedCount })}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem
        icon={<ArrowClockwise size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          browser.refreshTree();
        })}
      >
        {t("common.actions.refresh")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<Trash size={16} />}
        danger
        disabled={selectedCount === 0}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          setPendingDeleteNodeIds(nodeIds);
        })}
      >
        {t("fileWorkspace.context.deleteItems", { count: selectedCount })}
      </ContextMenuItem>
    </ContextMenu>
  );
}

export function FileWorkspaceNodeContextMenu({
  browser,
  clipboard,
  contextMenu,
  isExpanded,
  node,
  onCreateFile,
  onCreateFolder,
  onOpenFile,
  onReferenceNode,
  onRenameStart,
  setClipboard,
  setContextMenu,
  setPendingDeleteNodeIds,
  copyNodesToSystemClipboard,
  resolveSystemClipboardPaste,
}: {
  browser: UseFileWorkspaceBrowserResult;
  clipboard: FileWorkspaceClipboardState;
  contextMenu: Extract<FileWorkspaceContextMenuState, { mode: "node" }>;
  isExpanded: boolean;
  node: FileWorkspaceBrowserNode;
  onCreateFile: (parentId?: string) => void;
  onCreateFolder: (parentId?: string) => void;
  onOpenFile?: (node: FileWorkspaceBrowserNode) => void;
  onReferenceNode?: (node: FileWorkspaceBrowserNode) => void;
  onRenameStart: (nodeId: string) => void;
  setClipboard: ClipboardSetter;
  setContextMenu: ContextMenuSetter;
  setPendingDeleteNodeIds: (nodeIds: string[] | null) => void;
  copyNodesToSystemClipboard?: CopyNodesToSystemClipboard;
  resolveSystemClipboardPaste?: ResolveSystemClipboardPaste;
}) {
  const { t } = useI18n();
  const closeMenu = () => closeContextMenuNow(setContextMenu);
  const targetParentNodeId = resolveNodeContextTargetParentId(node);
  const downloadUrl = node.kind === "file" && !node.isPendingCreate && !window.pywebview?.api
    ? browser.assetUrl?.(node.path) : undefined;

  return (
    <ContextMenu withIcons onClose={closeMenu} position={{ x: contextMenu.x, y: contextMenu.y }}>
      {node.kind === "file" ? (
        <ContextMenuItem
          icon={<ArrowSquareOut size={16} />}
          onSelect={() => runContextMenuAction(setContextMenu, () => {
            onOpenFile?.(node);
          })}
        >
          {t("fileWorkspace.context.open")}
        </ContextMenuItem>
      ) : null}
      {downloadUrl && (
        <ContextMenuItem icon={<DownloadSimple size={16} />} activation="click"
          onSelect={() => runContextMenuAction(setContextMenu, () => downloadBrowserFile(downloadUrl, node.name))}>
          {t("fileWorkspace.context.download")}
        </ContextMenuItem>
      )}
      {onReferenceNode ? (
        <ContextMenuItem
          icon={<ChatCircleText size={16} />}
          onSelect={() => runContextMenuAction(setContextMenu, () => {
            onReferenceNode(node);
          })}
        >
          {t("fileWorkspace.context.referenceToChat")}
        </ContextMenuItem>
      ) : null}
      {node.kind === "folder" ? (
        <ContextMenuItem
          icon={isExpanded ? <CaretDown size={16} /> : <CaretRight size={16} />}
          onSelect={() => runContextMenuAction(setContextMenu, () => {
            browser.toggleNode(node.id);
          })}
        >
          {isExpanded ? t("fileWorkspace.context.collapse") : t("fileWorkspace.context.expand")}
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem
        icon={<FilePlus size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          onCreateFile(targetParentNodeId ?? undefined);
        })}
      >
        {t("fileWorkspace.context.createFile")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<FolderPlus size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          onCreateFolder(targetParentNodeId ?? undefined);
        })}
      >
        {t("fileWorkspace.context.createFolder")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem
        icon={<FolderOpen size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          void browser.revealNode(node.id).catch(() => undefined);
        })}
      >
        {t("fileWorkspace.context.reveal")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<Copy size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          copyToClipboard(browser, [node.id], setClipboard, copyNodesToSystemClipboard);
        })}
      >
        {t("fileWorkspace.context.copy")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<Scissors size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          setClipboard({ mode: "cut", nodeIds: [node.id] });
        })}
      >
        {t("fileWorkspace.context.cut")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<ClipboardText size={16} />}
        disabled={!clipboard && !resolveSystemClipboardPaste}
        onSelect={() => {
          if (!clipboard && !resolveSystemClipboardPaste) {
            return;
          }
          runContextMenuAction(setContextMenu, () => {
            void pasteClipboard(
              browser,
              clipboard,
              targetParentNodeId,
              setClipboard,
              resolveSystemClipboardPaste,
            ).catch(
              () => undefined,
            );
          });
        }}
      >
        {t("fileWorkspace.context.paste")}
      </ContextMenuItem>
      {clipboard ? (
        <ContextMenuItem
          onSelect={() => runContextMenuAction(setContextMenu, () => {
            setClipboard(null);
          })}
        >
          {t("fileWorkspace.context.clearClipboard")}
        </ContextMenuItem>
      ) : null}
      <ContextMenuSeparator />
      <ContextMenuItem
        icon={<PencilSimple size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          onRenameStart(node.id);
        })}
      >
        {t("common.actions.rename")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<ArrowClockwise size={16} />}
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          browser.refreshTree();
        })}
      >
        {t("common.actions.refresh")}
      </ContextMenuItem>
      <ContextMenuItem
        icon={<Trash size={16} />}
        danger
        onSelect={() => runContextMenuAction(setContextMenu, () => {
          setPendingDeleteNodeIds([node.id]);
        })}
      >
        {t("common.actions.delete")}
      </ContextMenuItem>
    </ContextMenu>
  );
}

function resolveNodeContextTargetParentId(node: FileWorkspaceBrowserNode) {
  if (node.kind === "folder") {
    return node.id;
  }
  return getParentWorkspacePath(node.path);
}
