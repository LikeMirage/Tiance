import { useEffect, useReducer, useState } from "react";
import { getProjectConversationMessage } from "../../../services/project/getProjectConversationMessage";
import { mapConversationMessages, type ChatMessage, type ProcessDetailSource } from "./chatMessage";

// A source belongs to one revision of a row in the in-memory history snapshot.
// Thinking and parallel calls from that row share the read and its lifetime.
const completed = new WeakMap<ProcessDetailSource, ChatMessage>();
type Read = { controller: AbortController; promise: Promise<ChatMessage>; readers: number };
const pending = new WeakMap<ProcessDetailSource, Read>();

function acquire(source: ProcessDetailSource): Read {
  const existing = pending.get(source);
  if (existing) {
    existing.readers++;
    return existing;
  }
  const controller = new AbortController();
  const promise = getProjectConversationMessage(source.projectId, source.sessionId, source.messageId, controller.signal)
    .then(row => {
      controller.signal.throwIfAborted();
      if (row.session_id !== source.sessionId || row.message_id !== source.messageId || row.updated_at !== source.updatedAt) {
        throw new Error("消息已变化，请重新载入会话。");
      }
      const [message] = mapConversationMessages([row]);
      completed.set(source, message);
      return message;
    }).finally(() => {
      if (pending.get(source)?.controller === controller) pending.delete(source);
    });
  const read = { controller, promise, readers: 1 };
  pending.set(source, read);
  return read;
}

export function useProcessDetail(source: ProcessDetailSource | undefined, expanded: boolean) {
  const [attempt, retry] = useReducer(value => value + 1, 0);
  const [state, setState] = useState<{ source: ProcessDetailSource; error?: string }>();
  const message = source && completed.get(source);
  useEffect(() => {
    if (!source || !expanded || completed.has(source)) return;
    let subscribed = true;
    const read = acquire(source);
    setState({ source });
    read.promise.then(() => {
      if (subscribed) setState({ source });
    }, error => {
      if (subscribed) setState({ source, error: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      subscribed = false;
      if (--read.readers === 0 && pending.get(source) === read) {
        pending.delete(source);
        read.controller.abort();
      }
    };
  }, [source, expanded, attempt]);
  return { message, error: state?.source === source ? state?.error : undefined, retry };
}
