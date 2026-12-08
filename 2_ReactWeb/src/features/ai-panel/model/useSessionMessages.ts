import { useCallback, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { registerRendererDiagnosticSource } from "@/shared/diagnostics/rendererDiagnostics";

import { CONVERSATION_TURN_PAGE_SIZE, getProjectConversationMessages } from "../../../services/project/getProjectConversationMessages";
import type { ChatMessage } from "./chatMessage";
import { mapConversationMessages } from "./chatMessage";
import { buildSessionKey } from "./sessionKey";
import { mergeLiveChatNotifications, reuseChatMessageRevisions } from "./chatNotifications";
import { completeHistoryTail, HistorySnapshotChangedError } from "./chatHistorySnapshot";
import { readAndroidHistory, saveAndroidHistory, usesAndroidHistory, type HistoryPage } from "./androidHistoryCache";
import { isTianceWebOrigin } from "../../../services/http/relayReads";

import { getConversationMessageState, type ConversationMessageState } from "../../../services/project/watchConversationChanges";
import type { ConversationMessageListResponse } from "../../../entities/llm-chat/model/conversation";

type ReloadSessionMessagesOptions = {
  older?: boolean;
  observedState?: ConversationMessageState;
  forceRefresh?: boolean;
  preserveLocalIfShorter?: boolean;
  signal?: AbortSignal;
  shouldApply?: () => boolean;
  shouldPreserveLocal?: () => boolean;
  /** Reconnect/reset reads replace transient fragments using a durable checkpoint. */
  authoritative?: boolean;
};

type UseSessionMessagesOptions = {
  activeProjectIdRef: MutableRefObject<string | null>;
  activeSessionIdRef: MutableRefObject<string | null>;
  isPresentationVisibleRef: MutableRefObject<boolean>;
};

type PruneSessionMessagesOptions = {
  activeProjectId: string | null;
  activeSessionId: string | null;
  retainedSessionKeys?: ReadonlySet<string>;
  streamingSessionKeys: Set<string>;
};

const maxRetainedInactiveSessionMessageCaches = 2;
const maxRetainedInactiveSessionMessageChars = 2_000_000;
const sessionMessagesRequestTimeoutMs = 12_000;

export function useSessionMessages({
  activeProjectIdRef,
  activeSessionIdRef,
  isPresentationVisibleRef,
}: UseSessionMessagesOptions) {
  const [sessionMessages, setSessionMessages] = useState<Record<string, ChatMessage[]>>({});
  const [loadingSessionKeys, setLoadingSessionKeys] = useState<Set<string>>(() => new Set());
  const sessionMessageSnapshotsRef = useRef<Record<string, ChatMessage[]>>({});
  // Share immutable message objects, but never reconcile persisted pages against
  // the UI's aggregate live reply (which may represent hundreds of saved rows).
  const durableMessagesRef = useRef<Record<string, ChatMessage[]>>({});
  const messageAccessedAtRef = useRef(new Map<string, number>());
  const historyPagesRef = useRef(new Map<string, HistoryPage>());
  const [historyPages, setHistoryPages] = useState<Record<string, HistoryPage>>({});
  const [messageLoadErrors, setMessageLoadErrors] = useState<Record<string, string>>({});
  const jobsRef = useRef(new Map<string, { promise: Promise<boolean>; queued: ReloadSessionMessagesOptions | null; older: boolean }>());
  const reloadControllersRef = useRef(new Map<string, AbortController>());

  useEffect(() => registerRendererDiagnosticSource(() => {
    // Logical sizes can overlap shared objects; actual memory comes from heap/process samples.
    const metrics = { cached_sessions: 0, cached_messages: 0, cached_chars: 0,
      durable_messages: 0, durable_chars: 0, process_items: 0, tool_items: 0,
      running_messages: 0, largest_session_chars: 0, history_requests: jobsRef.current.size };
    for (const messages of Object.values(sessionMessageSnapshotsRef.current)) {
      metrics.cached_sessions++;
      metrics.cached_messages += messages.length;
      const chars = countMessagesChars(messages);
      metrics.cached_chars += chars;
      metrics.largest_session_chars = Math.max(metrics.largest_session_chars, chars);
      for (const message of messages) {
        metrics.process_items += message.processItems?.length ?? 0;
        metrics.tool_items += message.toolCalls?.length ?? 0;
        for (const item of message.processItems ?? []) if (item.type === "tool") metrics.tool_items++;
        if (message.status === "running") metrics.running_messages++;
      }
    }
    for (const messages of Object.values(durableMessagesRef.current)) {
      metrics.durable_messages += messages.length;
      metrics.durable_chars += countMessagesChars(messages);
    }
    return metrics;
  }), []);

  useEffect(() => () => {
    for (const controller of reloadControllersRef.current.values()) {
      controller.abort();
    }
    reloadControllersRef.current.clear();
    jobsRef.current.clear();
  }, []);

  const isSessionMessagesPresented = useCallback((pid: string, sessionId: string) => (
    isPresentationVisibleRef.current &&
    activeProjectIdRef.current === pid &&
    activeSessionIdRef.current === sessionId
  ), [activeProjectIdRef, activeSessionIdRef, isPresentationVisibleRef]);

  const publishSessionMessages = useCallback((pid: string, sessionId: string) => {
    if (!isSessionMessagesPresented(pid, sessionId)) return false;
    const key = buildSessionKey(pid, sessionId);
    if (!Object.hasOwn(sessionMessageSnapshotsRef.current, key)) return false;
    const messages = sessionMessageSnapshotsRef.current[key];
    setSessionMessages((prev) => (
      prev[key] === messages ? prev : { ...prev, [key]: messages }
    ));
    return true;
  }, [isSessionMessagesPresented]);

  const markSessionMessagesAccessed = useCallback((pid: string, sessionId: string) => {
    messageAccessedAtRef.current.set(buildSessionKey(pid, sessionId), Date.now());
  }, []);

  const updateSessionMessages = useCallback((
    pid: string,
    sessionId: string,
    updater: (messages: ChatMessage[]) => ChatMessage[],
  ) => {
    const key = buildSessionKey(pid, sessionId);
    messageAccessedAtRef.current.set(key, Date.now());
    const currentMessages = sessionMessageSnapshotsRef.current[key] ?? [];
    const nextMessages = updater(currentMessages);
    if (nextMessages === currentMessages) return;
    sessionMessageSnapshotsRef.current[key] = nextMessages;
    // Local stream IDs are not persisted IDs. After any local update the next
    // idle read must reconcile the tail, not append a second copy of the reply.
    const page = historyPagesRef.current.get(key);
    if (page && !page.reconcile) {
      const dirtyPage = { ...page, reconcile: true };
      historyPagesRef.current.set(key, dirtyPage);
      setHistoryPages((prev) => ({ ...prev, [key]: dirtyPage }));
    }
    if (isSessionMessagesPresented(pid, sessionId)) {
      setSessionMessages((prev) => ({ ...prev, [key]: nextMessages }));
    }
  }, [isSessionMessagesPresented]);

  const replaceSessionMessages = useCallback((
    pid: string,
    sessionId: string,
    messages: ChatMessage[],
  ) => {
    const key = buildSessionKey(pid, sessionId);
    messageAccessedAtRef.current.set(key, Date.now());
    sessionMessageSnapshotsRef.current[key] = messages;
    if (isSessionMessagesPresented(pid, sessionId)) {
      setSessionMessages((prev) => ({ ...prev, [key]: messages }));
    }
  }, [isSessionMessagesPresented]);

  const reloadSessionMessages = useCallback((
    pid: string, sessionId: string, options: ReloadSessionMessagesOptions = {},
  ): Promise<boolean> => {
    const key = buildSessionKey(pid, sessionId);
    if (options.signal?.aborted) return Promise.resolve(false);
    const existing = jobsRef.current.get(key);
    if (existing) {
      // Coalesce invalidations without aborting a slow read. One trailing read
      // reconciles changes committed while the current snapshot was in flight.
      if (options.older) existing.older = true;
      else existing.queued = { ...existing.queued, ...options, older: false,
        // Mixed pending notifications get one current revision check on the server.
        observedState: existing.queued ? undefined : options.observedState,
        authoritative: existing.queued?.authoritative || options.authoritative };
      return waitForHistoryRead(existing.promise, options.signal);
    }
    const controller = new AbortController();
    reloadControllersRef.current.set(key, controller);
    const job = { promise: Promise.resolve(false), queued: null as ReloadSessionMessagesOptions | null, older: false };
    jobsRef.current.set(key, job);
    setLoadingSessionKeys((prev) => new Set(prev).add(key));
    setMessageLoadErrors((prev) => { const next = { ...prev }; delete next[key]; return next; });

    const read = async (request: ReloadSessionMessagesOptions) => {
      let previousPage = historyPagesRef.current.get(key);
      const nativeCache = usesAndroidHistory();
      const disk = nativeCache && !previousPage && !request.older && !request.authoritative
        ? await readAndroidHistory(key) : undefined;
      const current = sessionMessageSnapshotsRef.current[key] ?? [];
      const preservingLive = shouldPreserveLiveMessages(request, current);
      const deferProcess = isTianceWebOrigin() && !nativeCache;
      if (request.older && !previousPage?.before) return;
      // A socket-ready event can arrive during initial hydration. Use its revision
      // to confirm that same page without requesting the same state again.
      const state = disk ? await getConversationMessageState(pid, sessionId, controller.signal)
        : previousPage && !request.older ? request.observedState ?? await getConversationMessageState(pid, sessionId, controller.signal) : null;
      if (controller.signal.aborted) return;
      const checkpoint = disk && state && state.reset_revision === disk.page.reset && state.revision >= disk.page.revision
        ? disk : undefined;
      if (checkpoint) {
        previousPage = checkpoint.page;
        if (state!.revision === previousPage.revision && !preservingLive) {
          durableMessagesRef.current[key] = checkpoint.messages;
          sessionMessageSnapshotsRef.current[key] = checkpoint.messages;
          historyPagesRef.current.set(key, previousPage);
          setHistoryPages(prev => ({ ...prev, [key]: checkpoint.page }));
          publishSessionMessages(pid, sessionId);
          return;
        }
      }
      const reset = state !== null && state.reset_revision !== previousPage?.reset;
      if (!checkpoint && state && state.revision === previousPage?.revision && !reset && !request.authoritative &&
          !(previousPage.reconcile && !preservingLive)) return;
      let incremental = Boolean(previousPage?.after && !reset && !request.older && !request.authoritative &&
        !(previousPage?.reconcile && !preservingLive));
      let cursor = incremental ? previousPage!.after : null;
      do {
        let response: ConversationMessageListResponse;
        try {
          response = await getProjectConversationMessages(pid, sessionId, {
            deferProcess,
            turnLimit: CONVERSATION_TURN_PAGE_SIZE,
            beforeMessageId: request.older ? previousPage?.before : null,
            afterMessageId: cursor, signal: controller.signal,
          });
        } catch (error) {
          if (!(cursor || request.older) || !error || typeof error !== "object" ||
              !("status" in error) || ![400, 409].includes(Number(error.status))) throw error;
          response = await getProjectConversationMessages(pid, sessionId, {
            deferProcess, turnLimit: CONVERSATION_TURN_PAGE_SIZE, signal: controller.signal,
          });
          incremental = false;
          request = { ...request, older: false };
        }
        // A history replacement can commit between the state check and page read.
        if (previousPage && response.reset_revision !== previousPage.reset && (incremental || request.older)) {
          response = await getProjectConversationMessages(pid, sessionId, {
            deferProcess, turnLimit: CONVERSATION_TURN_PAGE_SIZE, signal: controller.signal,
          });
          incremental = false;
          request = { ...request, older: false };
        }
        if (incremental && !response.items.length) {
          response = await getProjectConversationMessages(pid, sessionId, {
            deferProcess, turnLimit: CONVERSATION_TURN_PAGE_SIZE, signal: controller.signal,
          });
          incremental = false;
        }
        if (controller.signal.aborted) return;
        if (!incremental && (!previousPage || response.reset_revision === previousPage.reset)) {
          const checkpoint = request.older ? null : previousPage?.after
            ?? (sessionMessageSnapshotsRef.current[key] ?? []).find((message) => message.role === "user")?.id
            ?? null;
          try {
            response = await completeHistoryTail(response, checkpoint, (before) =>
              getProjectConversationMessages(pid, sessionId, {
                deferProcess, beforeMessageId: before, turnLimit: CONVERSATION_TURN_PAGE_SIZE, signal: controller.signal,
              }), Boolean(request.older));
          } catch (error) {
            if (!(error instanceof HistorySnapshotChangedError)) throw error;
            // Start a fresh snapshot if a branch/history edit crossed this read.
            request = { ...request, older: false };
            continue;
          }
        }
        if (controller.signal.aborted) return;
        const nextMessages = mapConversationMessages(response.items, response.run_outcomes, response.run_attempt_failures, pid);
        const latest = sessionMessageSnapshotsRef.current[key] ?? [];
        const durable = durableMessagesRef.current[key] ?? checkpoint?.messages ?? [];
        const keepLive = shouldPreserveLiveMessages(request, latest);
        // A cursor read can start while streaming and finish after completion.
        // Re-evaluate the checkpoint before publishing: keep the visible reply
        // until a tail snapshot is ready, never publish live + persisted copies.
        if (incremental && !keepLive && historyPagesRef.current.get(key)?.reconcile) {
          incremental = false;
          cursor = null;
          continue;
        }
        const replaced = previousPage && (response.reset_revision ?? 0) !== previousPage.reset;
        const tailReplacement = !incremental && !request.older;
        const saved = reuseChatMessageRevisions(durable, mergeHistoryPage(durable, nextMessages, {
          older: Boolean(request.older), replace: Boolean(replaced) || !previousPage,
          tail: tailReplacement,
        }));
        durableMessagesRef.current[key] = saved;
        let merged = saved;
        if (keepLive && latest.length) merged = request.older
          ? mergeHistoryPage(latest, nextMessages, { older: true })
          : mergeLiveChatNotifications(latest, nextMessages);
        sessionMessageSnapshotsRef.current[key] = keepLive ? reuseChatMessageRevisions(latest, merged) : saved;
        messageAccessedAtRef.current.set(key, Date.now());
        const page = pageFromResponse(response);
        if (request.older) {
          page.after = previousPage!.after;
          // An older-page read is not an acknowledgement of newer messages.
          page.revision = previousPage!.revision;
          page.reconcile = historyPagesRef.current.get(key)?.reconcile ?? previousPage!.reconcile;
        } else if (previousPage && !replaced && (incremental || durable.some((m) => m.id === response.items[0]?.message_id))) {
          page.before = previousPage.before;
        }
        if (incremental && response.has_more) page.revision = previousPage?.revision ?? -1;
        page.reconcile ||= Boolean(keepLive);
        historyPagesRef.current.set(key, page);
        if (nativeCache && (!incremental || !response.has_more)) void saveAndroidHistory(key, page, saved);
        setHistoryPages((prev) => ({ ...prev, [key]: page }));
        publishSessionMessages(pid, sessionId);
        const nextCursor = response.next_after_message_id ?? response.items.at(-1)?.message_id ?? cursor;
        if (!incremental || !response.has_more || nextCursor === cursor) break;
        cursor = nextCursor;
      } while (!controller.signal.aborted);
    };

    job.promise = (async () => {
      let request: ReloadSessionMessagesOptions | null = options;
      try {
        while (request && !controller.signal.aborted) {
          const timeout = window.setTimeout(() => controller.abort(), sessionMessagesRequestTimeoutMs);
          try { await read(request); } finally { window.clearTimeout(timeout); }
          request = job.queued;
          job.queued = null;
          if (!request && job.older) {
            request = { older: true, forceRefresh: true };
            job.older = false;
          }
        }
        return !controller.signal.aborted;
      } catch (error) {
        if (jobsRef.current.get(key) === job) {
          setMessageLoadErrors((prev) => ({ ...prev, [key]: controller.signal.aborted
            ? "aiPanel.messageList.loadTimeout" : "aiPanel.messageList.loadFailed" }));
        }
        throw error;
      } finally {
        if (jobsRef.current.get(key) === job) {
          jobsRef.current.delete(key);
          reloadControllersRef.current.delete(key);
          setLoadingSessionKeys((prev) => { const next = new Set(prev); next.delete(key); return next; });
        }
      }
    })();
    return waitForHistoryRead(job.promise, options.signal);
  }, [publishSessionMessages]);

  const loadOlderSessionMessages = useCallback((pid: string, sessionId: string) =>
    reloadSessionMessages(pid, sessionId, { older: true, forceRefresh: true }), [reloadSessionMessages]);

  const pruneSessionMessages = useCallback((options: PruneSessionMessagesOptions) => {
    const snapshots = sessionMessageSnapshotsRef.current;
    const retainedKeys = new Set<string>();
    for (const key of options.streamingSessionKeys) {
      retainedKeys.add(key);
    }
    for (const key of options.retainedSessionKeys ?? []) {
      retainedKeys.add(key);
    }

    if (options.activeProjectId && options.activeSessionId) {
      retainedKeys.add(buildSessionKey(options.activeProjectId, options.activeSessionId));
    }

    const inactiveKeys = Object.keys(snapshots)
      .filter((key) => !retainedKeys.has(key))
      .sort((left, right) =>
        (messageAccessedAtRef.current.get(right) ?? 0) -
        (messageAccessedAtRef.current.get(left) ?? 0)
      );

    let retainedInactiveCaches = 0;
    let retainedInactiveChars = 0;
    for (const key of inactiveKeys) {
      const messages = snapshots[key] ?? [];
      const durable = durableMessagesRef.current[key];
      const charCount = countMessagesChars(messages)
        + (durable && durable !== messages ? countMessagesChars(durable) : 0);
      const canRetain =
        retainedInactiveCaches < maxRetainedInactiveSessionMessageCaches &&
        retainedInactiveChars + charCount <= maxRetainedInactiveSessionMessageChars;
      if (!canRetain) continue;

      retainedKeys.add(key);
      retainedInactiveCaches += 1;
      retainedInactiveChars += charCount;
    }

    let snapshotsChanged = false;
    const nextSnapshots: Record<string, ChatMessage[]> = {};
    for (const [key, messages] of Object.entries(snapshots)) {
      if (retainedKeys.has(key)) {
        nextSnapshots[key] = messages;
        continue;
      }
      snapshotsChanged = true;
      messageAccessedAtRef.current.delete(key);
      historyPagesRef.current.delete(key);
      delete durableMessagesRef.current[key];
      jobsRef.current.delete(key);
      reloadControllersRef.current.get(key)?.abort();
      reloadControllersRef.current.delete(key);
    }
    if (snapshotsChanged) {
      sessionMessageSnapshotsRef.current = nextSnapshots;
    }
    // Navigation may discard an in-flight first page before it has a snapshot.
    for (const [key, controller] of reloadControllersRef.current) {
      if (retainedKeys.has(key)) continue;
      jobsRef.current.delete(key);
      controller.abort();
      reloadControllersRef.current.delete(key);
      historyPagesRef.current.delete(key);
      delete durableMessagesRef.current[key];
    }
    setLoadingSessionKeys((prev) => {
      const next = new Set([...prev].filter((key) => retainedKeys.has(key)));
      return next.size === prev.size ? prev : next;
    });
    setHistoryPages((prev) => retainSessionRecords(prev, retainedKeys));
    setMessageLoadErrors((prev) => retainSessionRecords(prev, retainedKeys));

    setSessionMessages((prev) => {
      let changed = false;
      const next: Record<string, ChatMessage[]> = {};
      for (const [key, messages] of Object.entries(prev)) {
        if (retainedKeys.has(key)) {
          next[key] = messages;
          continue;
        }
        changed = true;
      }
      return changed ? next : prev;
    });
  }, []);

  return {
    markSessionMessagesAccessed,
    isSessionMessagesPresented,
    publishSessionMessages,
    pruneSessionMessages,
    reloadSessionMessages,
    replaceSessionMessages,
    sessionMessages,
    loadingSessionKeys,
    messageLoadErrors,
    historyPages,
    loadOlderSessionMessages,
    updateSessionMessages,
  };
}

function shouldPreserveLiveMessages(request: ReloadSessionMessagesOptions, messages: ChatMessage[]) {
  // Reconnection owns the durable checkpoint. A coalesced notification refresh
  // must not turn that replacement into a notice-only merge of stale live data.
  if (request.authoritative) return false;
  return request.shouldPreserveLocal?.() ?? messages.some(
    (message) => message.role === "assistant" && message.status === "running",
  );
}

function countMessagesChars(messages: ChatMessage[]) {
  let total = 0;
  for (const message of messages) {
    total += message.content.length;
    total += message.thinkingContent.length;
    for (const part of message.contentParts ?? []) {
      if (part.type === "text") {
        total += part.text.length;
      }
    }
    for (const item of message.processItems ?? []) {
      if (item.type === "thinking" || item.type === "content") {
        total += item.content.length;
      } else if (item.type === "tool") {
        total += item.tool.arguments.length;
        total += item.tool.result.length;
        total += item.tool.error.length;
      }
    }
    for (const tool of message.toolCalls ?? []) {
      total += tool.arguments.length;
      total += tool.result.length;
      total += tool.error.length;
    }
  }
  return total;
}

function pageFromResponse(response: ConversationMessageListResponse): HistoryPage {
  return { before: response.next_before_message_id, after: response.next_after_message_id ?? response.items.at(-1)?.message_id ?? null,
    revision: response.revision ?? 0, reset: response.reset_revision ?? 0, reconcile: false };
}

/** Cancel a caller's wait without cancelling the shared history read used by
 * other views. A stream attachment must not retain its lease behind that read. */
function waitForHistoryRead(read: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return read;
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    const abort = () => resolve(false);
    signal.addEventListener("abort", abort, { once: true });
    void read.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error) => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

export function mergeHistoryPage(current: ChatMessage[], incoming: ChatMessage[], options: {
  older?: boolean; replace?: boolean; tail?: boolean;
}) {
  if (options.replace) return incoming;
  let retained = current;
  if (options.tail && incoming.length) {
    const boundary = current.findIndex((message) => message.id === incoming[0].id);
    if (boundary >= 0) retained = current.slice(0, boundary);
    else retained = current.filter((message) => (message.createdAt ?? 0) < (incoming[0].createdAt ?? 0));
  }
  const merged = new Map<string, ChatMessage>();
  for (const message of options.older ? [...incoming, ...retained] : [...retained, ...incoming]) merged.set(message.id, message);
  return [...merged.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

function retainSessionRecords<T>(records: Record<string, T>, keys: ReadonlySet<string>) {
  const entries = Object.entries(records).filter(([key]) => keys.has(key));
  return entries.length === Object.keys(records).length ? records : Object.fromEntries(entries);
}
