// VectorForge - penyimpanan proyek lokal (IndexedDB)
const DB_NAME = 'vectorforge';
const STORE = 'projects';
const VERSION = 1;

let dbp = null;
function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('updatedAt', 'updatedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(mode) {
  const db = await openDB();
  return db.transaction(STORE, mode).objectStore(STORE);
}

export async function saveProject(project) {
  const store = await tx('readwrite');
  project.updatedAt = Date.now();
  if (!project.createdAt) project.createdAt = project.updatedAt;
  return new Promise((res, rej) => {
    const r = store.put(project);
    r.onsuccess = () => res(project.id);
    r.onerror = () => rej(r.error);
  });
}

export async function getProject(id) {
  const store = await tx('readonly');
  return new Promise((res, rej) => {
    const r = store.get(id);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export async function listProjects() {
  const store = await tx('readonly');
  return new Promise((res, rej) => {
    const r = store.getAll();
    r.onsuccess = () => res((r.result || []).sort((a, b) => b.updatedAt - a.updatedAt));
    r.onerror = () => rej(r.error);
  });
}

export async function deleteProject(id) {
  const store = await tx('readwrite');
  return new Promise((res, rej) => {
    const r = store.delete(id);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

export async function clearProjects() {
  const store = await tx('readwrite');
  return new Promise((res, rej) => {
    const r = store.clear();
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}
