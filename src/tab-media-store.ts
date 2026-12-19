import { importDesktopTabMedia, isDesktop } from "./desktop-media";

const prefix = "tab-media:";
const storeName = "assets";
const files = new Map<string, { blob: Blob; objectUrl?: string }>();

async function withStore(mode: IDBTransactionMode, update: (store: IDBObjectStore) => void) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("nodesdevil-tab-media", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Could not access tab media."));
      try { update(transaction.objectStore(storeName)); }
      catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  } finally {
    database.close();
  }
}

export function resolveTabMedia(url: string) {
  const entry = files.get(url);
  return entry ? entry.objectUrl ??= URL.createObjectURL(entry.blob) : url;
}

export async function restoreTabMedia(urls: Iterable<string>) {
  const keys = new Set([...urls].filter(url => url.startsWith(prefix) && !files.has(url)));
  if (!keys.size) return;
  await withStore("readonly", store => {
    for (const key of keys) {
      const request = store.get(key);
      request.onsuccess = () => {
        if (request.result instanceof Blob) files.set(key, { blob: request.result });
      };
    }
  });
}

export async function storeTabMedia(assets: AsyncIterable<File>) {
  if (isDesktop) return importDesktopTabMedia(assets);
  const added = new Map<string, { blob: Blob }>();
  for await (const blob of assets) added.set(prefix + crypto.randomUUID(), { blob });
  if (added.size) {
    await withStore("readwrite", store => {
      for (const [url, { blob }] of added) store.add(blob, url);
    });
    for (const [url, entry] of added) files.set(url, entry);
  }
  return [...added.keys()];
}
