/* Local-only IndexedDB storage. No network upload APIs are used. */
(function () {
  const DB_NAME = "hjs-arcade-local";
  const DB_VERSION = 1;
  const STORES = ["games", "saves", "settings"];
  let dbPromise;

  function openDb() {
    if (!window.indexedDB) return Promise.reject(new Error("IndexedDB غير متاح في هذا المتصفح."));
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          STORES.forEach(name => { if (!db.objectStoreNames.contains(name)) db.createObjectStore(name); });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("تعذر فتح التخزين المحلي."));
        req.onblocked = () => reject(new Error("أغلق النسخة الأخرى من التطبيق ثم أعد المحاولة."));
      });
    }
    return dbPromise;
  }

  async function request(storeName, mode, operation) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let req;
      try { req = operation(store); } catch (err) { reject(err); return; }
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || tx.error || new Error("تعذر الوصول إلى البيانات المحلية."));
      tx.onabort = () => reject(tx.error || new Error("أُلغيت عملية التخزين."));
    });
  }

  const api = {
    get: (store, key) => request(store, "readonly", s => s.get(key)),
    set: (store, key, value) => request(store, "readwrite", s => s.put(value, key)),
    del: (store, key) => request(store, "readwrite", s => s.delete(key)),
    all: (store) => request(store, "readonly", s => s.getAll()),
    keys: (store) => request(store, "readonly", s => s.getAllKeys()),
    async has(store, key) { return (await api.get(store, key)) !== undefined; }
  };
  window.HJSStore = api;
})();
