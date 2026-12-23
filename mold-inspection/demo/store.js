// The demo's stand-in server is always reachable, so unsent work only needs to live in memory.
const table = () => {
  const m = new Map();
  return { all: async () => [...m.values()], get: async (id) => m.get(id), put: async (v) => { m.set(v.id, v); }, delete: async (id) => { m.delete(id); } };
};
export const drafts = table();
export const queuedPhotos = table();
