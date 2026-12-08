// Reserve tunnel capacity for scripts, streams and user actions.
const maxReads = 5;
let activeReads = 0;
const waiting = new Set<() => void>();
const interactive = new Set<() => void>();
let consecutiveInteractive = 0;

export function isTianceWebOrigin(): boolean {
  return typeof window !== "undefined" && /^w-[0-9a-f]{32}\.tiance\.app$/i.test(window.location?.hostname ?? "");
}

export function isRelayRead(init: RequestInit): boolean {
  return (init.method ?? "GET").toUpperCase() === "GET" && isTianceWebOrigin();
}

export async function withRelayReadSlot<T>(read: () => Promise<T>, signal?: AbortSignal | null, priority?: RequestInit["priority"]): Promise<T> {
  signal?.throwIfAborted();
  if (activeReads < maxReads) {
    activeReads++;
  } else {
    await new Promise<void>((resolve, reject) => {
      const queue = priority === "high" ? interactive : waiting;
      const grant = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        queue.delete(grant);
        reject(signal?.reason);
      };
      queue.add(grant);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  try {
    signal?.throwIfAborted();
    return await read();
  } finally {
    // Give queued visible reads the next slots, while allowing one ordinary
    // read through after a full batch under continuous interaction.
    const preferInteractive = interactive.size > 0 && (!waiting.size || consecutiveInteractive < maxReads);
    const queue = preferInteractive ? interactive : waiting;
    consecutiveInteractive = preferInteractive && waiting.size ? consecutiveInteractive + 1 : 0;
    const next = queue.values().next().value;
    if (next) {
      queue.delete(next);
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
