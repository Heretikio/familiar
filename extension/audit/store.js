// Session audit: storage.
//
// Two implementations of one small interface:
//   idbStore()     IndexedDB database "familiar-audit" (version 1), shared by the
//                  service worker and the options page (same extension origin).
//   memoryStore()  plain Maps, for node tests.
//
// Stores and keys (a data interface, see docs):
//   streams   keyPath "streamId"           one rrweb recording of one document
//   chunks    keyPath ["streamId", "seq"]  one batch of events sent by the page
//   sessions  keyPath "sessionId"          one MCP client session
//
// Nothing here touches indexedDB (or any browser global) at import time, so the
// pure read helpers can be imported in node.

export const DB_NAME = "familiar-audit";
export const DB_VERSION = 1;
const STREAMS = "streams";
const CHUNKS = "chunks";
const SESSIONS = "sessions";

function bySeq(a, b) {
  return a.seq - b.seq;
}

/** IndexedDB-backed store. `factory` defaults to the global indexedDB, read lazily. */
export function idbStore(factory) {
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    const idb = factory || globalThis.indexedDB;
    if (!idb) return Promise.reject(new Error("IndexedDB is not available here"));
    dbPromise = new Promise((resolve, reject) => {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STREAMS)) db.createObjectStore(STREAMS, { keyPath: "streamId" });
        if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS, { keyPath: ["streamId", "seq"] });
        if (!db.objectStoreNames.contains(SESSIONS)) db.createObjectStore(SESSIONS, { keyPath: "sessionId" });
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another context upgrading or deleting the database closes ours; open
        // again on next use instead of holding a dead handle.
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error("could not open the audit database"));
      };
      req.onblocked = () => {
        // Leave the request pending; it completes once the other tab closes.
      };
    });
    return dbPromise;
  }

  /**
   * Run `body(stores, setResult)` inside one transaction and resolve with the
   * value passed to setResult once the transaction commits.
   */
  async function run(names, mode, body) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let result;
      const tx = db.transaction(names, mode);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error("audit database transaction failed"));
      tx.onabort = () => reject(tx.error || new Error("audit database transaction aborted"));
      const stores = {};
      for (const n of names) stores[n] = tx.objectStore(n);
      body(stores, (v) => {
        result = v;
      });
    });
  }

  function get(name, key) {
    return run([name], "readonly", (s, set) => {
      const r = s[name].get(key);
      r.onsuccess = () => set(r.result ?? null);
    });
  }

  function all(name) {
    return run([name], "readonly", (s, set) => {
      const r = s[name].getAll();
      r.onsuccess = () => set(r.result || []);
    });
  }

  function put(name, value) {
    return run([name], "readwrite", (s) => {
      s[name].put(value);
    });
  }

  function chunkRange(streamId) {
    const KR = globalThis.IDBKeyRange;
    return KR.bound([streamId, -Infinity], [streamId, Infinity]);
  }

  return {
    kind: "indexeddb",
    getStream: (id) => get(STREAMS, id),
    putStream: (rec) => put(STREAMS, rec),
    allStreams: () => all(STREAMS),
    /** Store one batch and the updated stream record atomically. */
    saveBatch: (stream, chunk) =>
      run([STREAMS, CHUNKS], "readwrite", (s) => {
        s[CHUNKS].put(chunk);
        s[STREAMS].put(stream);
      }),
    chunksOf: (streamId) =>
      run([CHUNKS], "readonly", (s, set) => {
        const r = s[CHUNKS].getAll(chunkRange(streamId));
        r.onsuccess = () => set((r.result || []).slice().sort(bySeq));
      }),
    /** Delete a stream record and every chunk it owns. */
    deleteStream: (streamId) =>
      run([STREAMS, CHUNKS], "readwrite", (s) => {
        s[CHUNKS].delete(chunkRange(streamId));
        s[STREAMS].delete(streamId);
      }),
    getSession: (id) => get(SESSIONS, id),
    putSession: (rec) => put(SESSIONS, rec),
    allSessions: () => all(SESSIONS),
    deleteSessionRecord: (id) =>
      run([SESSIONS], "readwrite", (s) => {
        s[SESSIONS].delete(id);
      })
  };
}

/** In-memory store with the same interface. Values are copied like IndexedDB would. */
export function memoryStore() {
  const streams = new Map();
  const chunks = new Map(); // `${streamId}\u0000${seq}` -> chunk
  const sessions = new Map();
  const copy = (v) => (v == null ? null : structuredClone(v));
  const chunkKey = (id, seq) => `${id}\u0000${seq}`;
  const tick = () => Promise.resolve();

  return {
    kind: "memory",
    streams,
    chunks,
    sessions,
    async getStream(id) {
      await tick();
      return copy(streams.get(id));
    },
    async putStream(rec) {
      await tick();
      streams.set(rec.streamId, copy(rec));
    },
    async allStreams() {
      await tick();
      return [...streams.values()].map(copy);
    },
    async saveBatch(stream, chunk) {
      await tick();
      chunks.set(chunkKey(chunk.streamId, chunk.seq), copy(chunk));
      streams.set(stream.streamId, copy(stream));
    },
    async chunksOf(streamId) {
      await tick();
      return [...chunks.values()].filter((c) => c.streamId === streamId).map(copy).sort(bySeq);
    },
    async deleteStream(streamId) {
      await tick();
      for (const [k, c] of chunks) if (c.streamId === streamId) chunks.delete(k);
      streams.delete(streamId);
    },
    async getSession(id) {
      await tick();
      return copy(sessions.get(id));
    },
    async putSession(rec) {
      await tick();
      sessions.set(rec.sessionId, copy(rec));
    },
    async allSessions() {
      await tick();
      return [...sessions.values()].map(copy);
    },
    async deleteSessionRecord(id) {
      await tick();
      sessions.delete(id);
    }
  };
}

let shared = null;

/** The store every caller uses unless told otherwise (IndexedDB, opened on first use). */
export function defaultStore() {
  if (!shared) shared = idbStore();
  return shared;
}

/** Replace the shared store (tests). Pass null to go back to IndexedDB. */
export function setDefaultStore(store) {
  shared = store || null;
}
