import type { ChatMessage } from "./chatMessage";

export type HistoryPage = { before: string | null; after: string | null; revision: number; reset: number; reconcile: boolean };
type Entry = { key: string; page: HistoryPage; messages: ChatMessage[]; used: number };

// IndexedDB is already isolated by the relay origin. The marker only opts in
// to local storage. Access is always checked by the normal session endpoint.
export function usesAndroidHistory() {
  return typeof navigator !== "undefined" && / TianceAndroid\/1(?: |$)/.test(navigator.userAgent) &&
    /^w-[a-f0-9]{32}\.tiance\.app$/.test(location.hostname) && location.protocol === "https:";
}

let opening: Promise<IDBDatabase> | undefined;
function database() {
  return opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("tiance-android-history-v1", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("sessions", { keyPath: "key" }).createIndex("used", "used");
    };
    req.onerror = () => { opening = undefined; reject(req.error); };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
  });
}

export async function readAndroidHistory(key: string): Promise<Entry | undefined> {
  try {
    const db = await database();
    return await new Promise<Entry | undefined>((resolve, reject) => {
      const store = db.transaction("sessions", "readwrite").objectStore("sessions");
      const req = store.get(key);
      req.onsuccess = () => {
        const entry: Entry | undefined = req.result;
        if (entry) store.put({ ...entry, used: Date.now() });
        resolve(entry);
      };
      req.onerror = () => reject(req.error);
    });
  } catch { return undefined; }
}

// Bound the cache to the most recently viewed sessions. Large histories keep
// a tail ending at the durable cursor and can page backward normally.
export async function saveAndroidHistory(key: string, page: HistoryPage, messages: ChatMessage[]) {
  if (page.reconcile || page.revision < 0 || !messages.length) return;
  try {
    const db = await database();
    let start = messages.length, size = 0;
    while (start > 0) {
      const length = JSON.stringify(messages[start - 1]).length;
      if (size + length > 2_000_000) break;
      size += length; start--;
    }
    if (start > 0) while (start < messages.length && messages[start].role !== "user") start++;
    if (start === messages.length) return;
    const store = db.transaction("sessions", "readwrite").objectStore("sessions");
    const prior = store.get(key);
    prior.onsuccess = () => {
      if (prior.result?.page.revision > page.revision) return;
      store.put({ key, page: start ? { ...page, before: messages[start].id } : page,
        messages: messages.slice(start), used: Date.now() } satisfies Entry);
      const count = store.count();
      count.onsuccess = () => {
        let excess = count.result - 12;
        if (excess <= 0) return;
        const cursor = store.index("used").openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (row && excess-- > 0) { row.delete(); row.continue(); }
        };
      };
    };
  } catch { /* Disk storage is optional. Live history remains authoritative. */ }
}
