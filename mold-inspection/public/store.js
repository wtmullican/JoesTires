// Unsent work, kept in the browser's own database so it survives a dead signal,
// a closed tab, or a phone restart.
const open = new Promise((resolve, reject) => {
  const req = indexedDB.open('mold-inspection', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('drafts', { keyPath: 'id' });
    req.result.createObjectStore('photos', { keyPath: 'id' });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
open.catch(() => {}); // Reported by whichever call needs it.

async function run(store, mode, fn) {
  const db = await open;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const table = (name) => ({
  all: () => run(name, 'readonly', (s) => s.getAll()),
  get: (id) => run(name, 'readonly', (s) => s.get(id)),
  put: (value) => run(name, 'readwrite', (s) => s.put(value)),
  delete: (id) => run(name, 'readwrite', (s) => s.delete(id)),
});
export const drafts = table('drafts');
export const queuedPhotos = table('photos');
