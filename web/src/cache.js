// Opt-in IndexedDB cache for parsed heart-rate streams, so a multi-GB
// Apple Health zip only has to be scanned once. Stores the parsed samples
// (a few MB), not the original file. Everything stays on this device;
// the UI exposes a "clear stored data" control.

const DB = 'whoops-cache';
const STORE = 'hr';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export const cacheGet = (key) => tx('readonly', (s) => s.get(key)).catch(() => undefined);
export const cacheSet = (key, value) =>
  tx('readwrite', (s) => s.put(value, key)).catch(() => undefined);
export const cacheClear = () => tx('readwrite', (s) => s.clear()).catch(() => undefined);
export const cacheCount = () => tx('readonly', (s) => s.count()).catch(() => 0);
