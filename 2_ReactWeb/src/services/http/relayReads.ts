// Reserve tunnel capacity for scripts, streams and user actions.
const maxReads = 5;
let activeReads = 0;
const waiting = new Set<() => void>();

export function isTianceWebOrigin(): boolean {
  return typeof window !== "undefined" && /^w-[0-9a-f]{32}\.tiance\.app$/i.test(window.location?.hostname ?? "");
}

export function isRelayRead(init: RequestInit): boolean {
  return (init.method ?? "GET").toUpperCase() === "GET" && isTianceWebOrigin();
}

export async function withRelayReadSlot<T>(read: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
  signal?.throwIfAborted();
  if (activeReads < maxReads) {
    activeReads++;
  } else {
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        waiting.delete(grant);
        reject(signal?.reason);
      };
      waiting.add(grant);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  try {
    signal?.throwIfAborted();
    return await read();
  } finally {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    } else {
      activeReads--;
    }
  }
}

export async function fetchRelayRead(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, init);
    if (attempt >= 2 || ![429, 502, 503, 504].includes(response.status)) return response;
    const header = response.headers.get("Retry-After");
    const minimum = header === null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (minimum > 5000) return response;
    await response.body?.cancel();
    const delay = Math.max(500 * 2 ** attempt, minimum || 0) + Math.random() * 250;
    await new Promise<void>((resolve, reject) => {
      const signal = init.signal;
      signal?.throwIfAborted();
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, delay);
      const abort = () => { clearTimeout(timer); reject(signal?.reason); };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
}
