import { dispatchProjectConversationUpdated } from "../../../entities/llm-chat/model/projectConversationEvents";
import { createProjectConversation } from "../../../services/project/createProjectConversation";

export async function createDefaultConversation(
  projectId: string,
  target?: { parent_session_id: string; folder_id: string },
) {
  const session = await createProjectConversation(projectId, target);
  dispatchProjectConversationUpdated({
    kind: "structure",
    projectId,
    sessionId: session.session_id,
  });
  return session;
}
