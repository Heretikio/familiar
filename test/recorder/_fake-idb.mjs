// In-memory IndexedDB with just what extension/recorder/db.js uses
// (open with upgrade, object stores with keyPath / autoIncrement, add, put,
// get, getAll, clear, delete, transaction oncomplete). Shared by the
// recorder tests.
export function fakeIndexedDB() {
  const dbs = new Map();
  const later = (fn) => setTimeout(fn, 0);
  return {
    open(name, version) {
      const req = {};
      later(() => {
        let db = dbs.get(name);
        const fresh = !db;
        if (!db) {
          const stores = new Map();
          db = {
            stores,
            objectStoreNames: { contains: (n) => stores.has(n) },
            createObjectStore(n, opts) {
              stores.set(n, { opts: opts || {}, rows: new Map(), next: 1 });
            },
            transaction(storeName, _mode) {
              const tx = {};
              const names = [].concat(storeName);
              for (const n of names) if (!stores.has(n)) throw Object.assign(new Error(`No objectStore named ${n}`), { name: "NotFoundError" });
              let pending = 0;
              const finish = () => later(() => pending === 0 && tx.oncomplete && tx.oncomplete());
              const op = (fn) => {
                const r = {};
                pending++;
                later(() => {
                  r.result = fn();
                  pending--;
                  if (r.onsuccess) r.onsuccess();
                  finish();
                });
                return r;
              };
              const clone = (v) => (v === undefined ? undefined : structuredClone(v));
              tx.objectStore = (name) => {
                const s = stores.get(name);
                if (!s || !names.includes(name)) throw Object.assign(new Error(`No objectStore named ${name}`), { name: "NotFoundError" });
                return {
                add: (row) =>
                  op(() => {
                    const v = clone(row);
                    let key = s.opts.keyPath ? v[s.opts.keyPath] : undefined;
                    if (key === undefined && s.opts.autoIncrement) {
                      key = s.next++;
                      v[s.opts.keyPath] = key;
                    }
                    s.rows.set(key, v);
                    return key;
                  }),
                put: (row) =>
                  op(() => {
                    const v = clone(row);
                    s.rows.set(v[s.opts.keyPath], v);
                    return v[s.opts.keyPath];
                  }),
                get: (key) => op(() => clone(s.rows.get(key))),
                getAll: () => op(() => [...s.rows.entries()].sort((a, b) => (a[0] > b[0] ? 1 : -1)).map(([, v]) => clone(v))),
                clear: () => op(() => s.rows.clear()),
                delete: (key) => op(() => s.rows.delete(key))
                };
              };
              return tx;
            }
          };
          dbs.set(name, db);
        }
        req.result = db;
        if (fresh && req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
    _dbs: dbs
  };
}

