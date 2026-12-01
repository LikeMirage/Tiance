// Keep one speculative request per resource. Once claimed, only its consumer can cancel it.
export function createProjectHoverPrefetch<T>(load: (id: string, signal: AbortSignal) => Promise<T>) {
  let pending: {
    id: string;
    expires: number;
    controller: AbortController;
    result: Promise<T | null>;
  } | null = null;

  function prepare(id: string) {
    if (pending?.id === id && pending.expires > Date.now()) return;
    pending?.controller.abort();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    const result = load(id, controller.signal).catch(() => null).finally(() => clearTimeout(timeout));
    pending = { id, expires: Date.now() + 3_000, controller, result };
  }

  async function take(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (pending?.id !== id) return null;
    const entry = pending;
    pending = null;
    if (entry.expires <= Date.now()) {
      entry.controller.abort();
      return null;
    }
    const cancel = () => entry.controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    try { return await entry.result; }
    finally { signal?.removeEventListener("abort", cancel); }
  }
  return { prepare, take };
}
