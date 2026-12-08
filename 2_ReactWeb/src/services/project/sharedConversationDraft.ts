import { fetchJson, HttpRequestError } from "../http/httpClient";
import { workspacePageId } from "../workspace/sharedWorkspaceSelection";

function changedRange(base: string, edited: string) {
  let start = 0;
  let end = base.length;
  let tail = edited.length;
  while (start < end && start < tail && base[start] === edited[start]) start++;
  while (end > start && tail > start && base[end - 1] === edited[tail - 1]) { end--; tail--; }
  // Two different emoji can share one UTF-16 surrogate. Keep the whole character.
  if (start > 0 && /[\uD800-\uDBFF]/.test(base[start - 1])) start--;
  if (end < base.length && /[\uDC00-\uDFFF]/.test(base[end])) { end++; tail++; }
  return { start, end, text: edited.slice(start, tail) };
}

// Edits at different positions compose. Preserve both versions of an overlapping
// replacement so an unseen edit on the other device cannot silently disappear.
export function mergeDraft(base: string, local: string, remote: string): string {
  if (local === remote || base === remote) return local;
  if (base === local) return remote;
  const a = changedRange(base, local);
  const b = changedRange(base, remote);
  if (!local) return b.text;
  if (!remote) return a.text;
  if (b.end <= a.start) return base.slice(0, b.start) + b.text + base.slice(b.end, a.start) + a.text + base.slice(a.end);
  if (a.end <= b.start) return base.slice(0, a.start) + a.text + base.slice(a.end, b.start) + b.text + base.slice(b.end);
  return remote + "\n" + local;
}

type Observer = (value: string) => void;
const entries = new Map<string, DraftEntry>();
function draftKey(projectId: string, sessionId: string) { return JSON.stringify([projectId, sessionId]); }

class DraftEntry {
  readonly observers = new Set<Observer>();
  private saved: string;
  value: string;
  private timer?: ReturnType<typeof setTimeout>;
  private busy = false;
  private refresh = false;
  private retryMs = 500;

  constructor(readonly projectId: string, readonly sessionId: string, initial: string) {
    this.saved = this.value = initial;
  }

  edit(value: string, immediate: boolean) {
    this.assign(value);
    this.schedule(immediate ? 0 : 300);
  }

  invalidate() {
    this.refresh = true;
    this.schedule(0);
  }

  flush() {
    clearTimeout(this.timer);
    void this.sync();
  }

  private assign(value: string) {
    if (value === this.value) return;
    this.value = value;
    this.observers.forEach(observer => observer(value));
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    if (!this.busy) this.timer = setTimeout(() => void this.sync(), delay);
  }

  private async sync() {
    if (this.busy) return;
    this.busy = true;
    let delay = 0;
    const url = `/api/projects/${encodeURIComponent(this.projectId)}/conversations/${encodeURIComponent(this.sessionId)}/draft`;
    try {
      if (this.value !== this.saved) {
        const base = this.saved;
        const sent = this.value;
        const body = JSON.stringify({ base, draft: sent, origin: workspacePageId });
        const result = await fetchJson<{ draft: string; applied: boolean }>(url, {
          method: "PUT", body,
          keepalive: document.visibilityState === "hidden" && new Blob([body]).size < 60000,
        });
        this.saved = result.draft;
        if (!result.applied) this.assign(mergeDraft(base, this.value, result.draft));
      } else if (this.refresh && this.observers.size) {
        this.refresh = false;
        const { draft } = await fetchJson<{ draft: string }>(url, { cache: "no-store" });
        const merged = mergeDraft(this.saved, this.value, draft);
        this.saved = draft;
        this.assign(merged);
      }
      this.retryMs = 500;
    } catch (error) {
      if (error instanceof HttpRequestError && error.status === 404 && !this.observers.size) {
        entries.delete(draftKey(this.projectId, this.sessionId));
        return;
      }
      this.refresh = true;
      delay = this.retryMs;
      this.retryMs = Math.min(15000, delay * 2);
    } finally { this.busy = false; }
    if (this.value !== this.saved || (this.refresh && this.observers.size)) this.schedule(delay);
    else if (!this.observers.size) entries.delete(draftKey(this.projectId, this.sessionId));
  }
}

function entryFor(projectId: string, sessionId: string, initial: string) {
  const key = draftKey(projectId, sessionId);
  let entry = entries.get(key);
  if (!entry) {
    entry = new DraftEntry(projectId, sessionId, initial);
    entries.set(key, entry);
  }
  return entry;
}

export function editConversationDraft(projectId: string, sessionId: string, base: string, next: string, immediate = false) {
  const entry = entryFor(projectId, sessionId, base);
  entry.edit(mergeDraft(base, next, entry.value), immediate);
  return entry.value;
}

export function observeConversationDraft(projectId: string, sessionId: string, initial: string, observer: Observer) {
  const entry = entryFor(projectId, sessionId, initial);
  entry.observers.add(observer);
  observer(entry.value);
  entry.invalidate();
  return () => {
    entry.observers.delete(observer);
    entry.flush();
  };
}

export function invalidateConversationDrafts(drafts?: Record<string, Record<string, string | null>>) {
  for (const entry of entries.values()) {
    const sessions = drafts?.[entry.projectId];
    if (!drafts || (sessions && entry.sessionId in sessions && sessions[entry.sessionId] !== workspacePageId)) entry.invalidate();
  }
}

export function flushConversationDrafts() {
  entries.forEach(entry => entry.flush());
}
