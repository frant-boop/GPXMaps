const DB_NAME = 'ridgeline-offline-db';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('routes')) {
        db.createObjectStore('routes', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('regions')) {
        db.createObjectStore('regions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function runTx(storeName, mode, operation) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = operation(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const db = {
  getAllRoutes: () => runTx('routes', 'readonly', (s) => s.getAll()),
  saveRoute: (route) => runTx('routes', 'readwrite', (s) => s.put(route)),
  deleteRoute: (id) => runTx('routes', 'readwrite', (s) => s.delete(id)),

  getAllRegions: () => runTx('regions', 'readonly', (s) => s.getAll()),
  saveRegion: (region) => runTx('regions', 'readwrite', (s) => s.put(region)),
  deleteRegion: (id) => runTx('regions', 'readwrite', (s) => s.delete(id)),

  async getSetting(key, fallback = null) {
    try {
      const row = await runTx('settings', 'readonly', (s) => s.get(key));
      return row ? row.value : fallback;
    } catch {
      return fallback;
    }
  },
  setSetting: (key, value) => runTx('settings', 'readwrite', (s) => s.put({ key, value })),

  async getAllSettings() {
    try {
      const rows = await runTx('settings', 'readonly', (s) => s.getAll());
      const out = {};
      for (const r of rows) out[r.key] = r.value;
      return out;
    } catch {
      return {};
    }
  }
};
