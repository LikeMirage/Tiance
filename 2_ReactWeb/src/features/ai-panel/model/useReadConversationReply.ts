import { useEffect } from "react";
import { acknowledgeConversationReply } from "../../../services/project/acknowledgeConversationReply";

export function useReadConversationReply(projectId?: string | null, sessionId?: string, messageId?: string | null) {
  useEffect(() => {
    if (!projectId || !sessionId || !messageId) return;
    let submitted = false;
    let disposed = false;
    let retry: number | undefined;
    let delay = 2000;

    const acknowledge = () => {
      if (disposed || submitted || document.visibilityState !== "visible" || !document.hasFocus()) return;
      submitted = true;
      window.clearTimeout(retry);
      void acknowledgeConversationReply(projectId, sessionId, messageId).catch(() => {
        submitted = false;
        if (disposed) return;
        retry = window.setTimeout(acknowledge, delay);
        delay = Math.min(delay * 2, 60000);
      });
    };

    acknowledge();
    window.addEventListener("focus", acknowledge);
    window.addEventListener("online", acknowledge);
    document.addEventListener("visibilitychange", acknowledge);
    return () => {
      disposed = true;
      window.clearTimeout(retry);
      window.removeEventListener("focus", acknowledge);
      window.removeEventListener("online", acknowledge);
      document.removeEventListener("visibilitychange", acknowledge);
    };
  }, [projectId, sessionId, messageId]);
}
