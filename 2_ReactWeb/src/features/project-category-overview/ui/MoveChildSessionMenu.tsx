import { ArrowRight } from "@phosphor-icons/react";
import type { ConversationBranchNode } from "../../../entities/llm-chat/model/conversation";
import { dispatchProjectConversationUpdated } from "../../../entities/llm-chat/model/projectConversationEvents";
import { moveChildSessions } from "../../../services/project/createProjectConversation";
import { useI18n } from "../../../shared/i18n";
import { ContextMenuItem, ContextMenuSubmenu } from "../../../shared/ui/context-menu";

export function MoveChildSessionMenu({ projectId, sessionId, relations, onClose, onError, busy }: {
  projectId: string; sessionId: string; relations: readonly ConversationBranchNode[]; busy?: boolean;
  onClose: () => void; onError: (message: string | null) => void;
}) {
  const { t } = useI18n();
  const child = relations.find(node => node.session_id === sessionId && !node.deleted_at);
  if (child?.relation_kind !== "child" || !child.parent_session_id || !child.folder_id) return null;
  const owner = relations.find(node => node.session_id === child.parent_session_id && !node.deleted_at);
  if (!owner) return null;
  const targets = (owner.child_folders ?? []).filter(folder => folder.folder_id !== child.folder_id);
  async function move(ownerId: string, folderId: string) {
    onClose();
    onError(null);
    try {
      await moveChildSessions(projectId, ownerId, folderId, [sessionId]);
      dispatchProjectConversationUpdated({ kind: "structure", projectId, sessionId: ownerId });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }
  return <ContextMenuSubmenu disabled={busy || !targets.length} icon={<ArrowRight size={16} />} label={t("projectList.context.moveTo")}>
    {targets.map(folder => <ContextMenuItem key={folder.folder_id} onSelect={() => void move(owner.session_id, folder.folder_id)}>
      {folder.name}
    </ContextMenuItem>)}
  </ContextMenuSubmenu>;
}
