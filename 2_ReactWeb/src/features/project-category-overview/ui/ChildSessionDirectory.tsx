import { CaretRight, Check, NotePencil, Plus, X } from "@phosphor-icons/react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type { ChildSessionFolder } from "../../../entities/llm-chat/model/conversation";
import { dispatchProjectConversationUpdated } from "../../../entities/llm-chat/model/projectConversationEvents";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";
import { ContextMenu, ContextMenuItem, type ContextMenuPosition } from "../../../shared/ui/context-menu";
import { createChildSessionFolder, deleteChildSessionFolder, previewChildFolderDeletion, renameChildSessionFolder } from "../../../services/project/createProjectConversation";
import { useI18n } from "../../../shared/i18n";
import { SlidingRows } from "../../../shared/ui/sliding-content/SlidingRows";
import { createDefaultConversation } from "../../ai-panel/model/createDefaultConversation";
import type { ProjectOverviewSessionGroup, ProjectOverviewSessionTreeNode } from "../model/projectOverviewSessionTree";
import { EmptySessionGroup, SessionGroupHeader, sessionGroupIndent } from "./SessionGroupHeader";

export type ExpandableSessionGroup = ProjectOverviewSessionGroup | `folder:${string}`;
export const folderGroup = (id: string): ExpandableSessionGroup => `folder:${id}`;
export const sessionGroupKey = (sessionId: string, group: ExpandableSessionGroup) => `${sessionId}:${group}`;

type DirectoryProps = {
  projectId: string;
  owner: ProjectOverviewSessionTreeNode;
  depth: number;
  expandedGroupKeys: ReadonlySet<string>;
  onToggle: (sessionId: string, group: ExpandableSessionGroup) => void;
  onSelectSession: (sessionId: string) => void;
  renderSession: (node: ProjectOverviewSessionTreeNode, depth: number) => ReactNode;
};

export function ChildSessionDirectory(props: DirectoryProps) {
  const { owner, depth, renderSession } = props;
  const members = useMemo(() => {
    const groups = new Map<string, ProjectOverviewSessionTreeNode[]>();
    for (const child of owner.childrenByGroup.child) {
      const id = child.folderId;
      if (!id) continue;
      const siblings = groups.get(id);
      if (siblings) siblings.push(child);
      else groups.set(id, [child]);
    }
    return groups;
  }, [owner]);
  return <DirectoryRow {...props} folder={null} empty={!owner.childFolders.length}>
    {() => <>
      {owner.childFolders.map(folder => {
        const sessions = members.get(folder.folder_id) ?? [];
        return <DirectoryRow {...props} depth={depth + 1} key={folder.folder_id} folder={folder} empty={!sessions.length}>
          {() => sessions.map(child => renderSession(child, depth + 1))}
        </DirectoryRow>;
      })}
    </>}
  </DirectoryRow>;
}

type RowProps = Omit<DirectoryProps, "renderSession"> & {
  folder: ChildSessionFolder | null;
  empty: boolean;
  children: () => ReactNode;
};

function DirectoryRow(props: RowProps) {
  const { t } = useI18n();
  const { owner, projectId, depth, folder, expandedGroupKeys, onToggle } = props;
  const parentId = owner.session.session_id;
  const id = folder?.folder_id ?? null;
  const group = id ? folderGroup(id) : "child";
  const expanded = expandedGroupKeys.has(sessionGroupKey(parentId, group));
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<ContextMenuPosition | null>(null);
  const [deletion, setDeletion] = useState<string[] | null>(null);
  const label = folder?.name ?? t("projectOverview.card.childSessionGroup");

  async function perform(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function notifyChanged() {
    dispatchProjectConversationUpdated({ kind: "structure", projectId, sessionId: parentId });
  }

  async function remove(sessionIds: string[]) {
    if (!folder) return;
    setDeletion(null);
    await deleteChildSessionFolder(projectId, parentId, folder.folder_id, sessionIds);
    notifyChanged();
  }

  function requestDelete() {
    setMenu(null);
    if (!folder) return;
    void perform(async () => {
      const { session_ids } = await previewChildFolderDeletion(projectId, parentId, folder.folder_id);
      if (session_ids.length) setDeletion(session_ids);
      else await remove([]);
    });
  }

  const portalTarget = row.current?.closest<HTMLDialogElement>("dialog[open]") ?? undefined;
  return <>
    <div ref={row} className="child-session-directory__row" role="group" aria-label={label}
      onContextMenu={event => {
        if (!folder || name !== null) return;
        event.preventDefault();
        event.stopPropagation();
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenu({ x: event.clientX || bounds.left, y: event.clientY || bounds.bottom });
      }}>
      {name !== null && folder ? <form className="project-category-overview__session-group child-session-directory__form"
        style={sessionGroupIndent(depth)} data-expanded={expanded}
        onSubmit={event => {
          event.preventDefault();
          if (!name.trim()) return;
          void perform(async () => {
            await renameChildSessionFolder(projectId, parentId, folder.folder_id, name.trim());
            setName(null);
            notifyChanged();
          });
        }}>
        <CaretRight className="child-session-directory__rename-caret" size={12} weight="bold" aria-hidden="true" />
        <input autoFocus size={10} onFocus={event => event.currentTarget.select()}
          aria-label={t("projectOverview.card.childFolderName")} value={name} disabled={busy}
          onChange={event => setName(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === "Enter") event.preventDefault();
            } else if (event.key === "Escape") { event.stopPropagation(); setName(null); setError(""); }
          }} />
        <button type="submit" className="project-category-overview__card-action" disabled={busy || !name.trim()}
          aria-label={t("common.actions.confirm")} title={t("common.actions.confirm")}><Check size={14} /></button>
        <button type="button" className="project-category-overview__card-action" disabled={busy}
          aria-label={t("common.actions.cancel")} title={t("common.actions.cancel")} onClick={() => { setName(null); setError(""); }}><X size={14} /></button>
      </form> : <>
        <SessionGroupHeader label={label} depth={depth} count={folder ? undefined : owner.childrenByGroup.child.length}
          expanded={expanded} onToggle={() => onToggle(parentId, group)} />
        {folder ? <button type="button" className="project-category-overview__card-action"
          aria-label={t("projectOverview.card.newChildSession")} title={t("projectOverview.card.newChildSession")}
          disabled={busy} onClick={() => void perform(async () => {
            const session = await createDefaultConversation(projectId, { parent_session_id: parentId, folder_id: folder.folder_id });
            props.onSelectSession(session.session_id);
          })}><NotePencil size={15} /></button>
        : <button type="button" className="project-category-overview__card-action"
          aria-label={t("projectOverview.card.newChildFolder")} title={t("projectOverview.card.newChildFolder")}
          disabled={busy} onClick={() => {
            if (!expanded) onToggle(parentId, group);
            void perform(async () => { await createChildSessionFolder(projectId, parentId); notifyChanged(); });
          }}><Plus size={14} /></button>}
      </>}
    </div>
    {menu && folder && <ContextMenu position={menu} portalTarget={portalTarget} onClose={() => setMenu(null)}>
      <ContextMenuItem disabled={busy} onSelect={() => { setMenu(null); setName(folder.name); setError(""); }}>
        {t("common.actions.rename")}
      </ContextMenuItem>
      <ContextMenuItem danger disabled={busy} onSelect={requestDelete}>{t("common.actions.delete")}</ContextMenuItem>
    </ContextMenu>}
    {deletion && <ConfirmModal danger portalTarget={portalTarget}
      title={t("projectOverview.card.deleteChildFolder", { name: label })}
      message={t("projectOverview.card.deleteChildFolderContents", { count: deletion.length })}
      cancelLabel={t("common.actions.cancel")} confirmLabel={t("common.actions.delete")}
      onCancel={() => setDeletion(null)} onConfirm={() => void perform(() => remove(deletion))} />}
    {error && <div role="alert" className="child-session-directory__error">{error}</div>}
    <SlidingRows expanded={expanded}>
      {() => <>{props.children()}{props.empty && <EmptySessionGroup depth={depth} />}</>}
    </SlidingRows>
  </>;
}
