// The recorder's IndexedDB buffer, shared by the offscreen document (writer)
// and the options page (reader). Both run on the extension's origin, so they
// see the same database.
//
// Name, version and store names are part of the on-disk interface: existing
// installs keep their recordings across updates.

export const DB_NAME = "familiar-recorder";
export const DB_VERSION = 3;
export const STORES = Object.freeze({
  sessions: { keyPath: "recording_id" },
  events: { keyPath: "seq", autoIncrement: true },
  audio: { keyPath: "seq", autoIncrement: true },
  cursor: { keyPath: "seq", autoIncrement: true },
  images: { keyPath: "seq", autoIncrement: true }
});

/** Open (and create or upgrade) the database. Resolves the IDBDatabase. */
export function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, opts] of Object.entries(STORES)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, opts);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("could not open the recorder database"));
    req.onblocked = () => reject(new Error("the recorder database is blocked by another open page"));
  });
}

function run(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let value;
    const req = fn(os);
    if (req) req.onsuccess = () => (value = req.result);
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error || new Error(`recorder database: ${store} failed`));
    tx.onabort = () => reject(tx.error || new Error(`recorder database: ${store} aborted`));
  });
}

export const add = (db, store, row) => run(db, store, "readwrite", (os) => os.add(row));
export const put = (db, store, row) => run(db, store, "readwrite", (os) => os.put(row));
export const get = (db, store, key) => run(db, store, "readonly", (os) => os.get(key));
export const getAll = (db, store) => run(db, store, "readonly", (os) => os.getAll()).then((v) => v || []);
export const clear = (db, store) => run(db, store, "readwrite", (os) => os.clear());
export const remove = (db, store, key) => run(db, store, "readwrite", (os) => os.delete(key));
