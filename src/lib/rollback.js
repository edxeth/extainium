// IndexedDB rollback cache for verified CRX builds (last MAX_CACHED_PER_REPO
// builds per tracked repoKey). Falls back to an in-memory Map when indexedDB
// is unavailable (e.g., Node unit tests). Zero new manifest permissions.

export const ROLLBACK_DB_NAME = "extainium-rollback-cache";
export const ROLLBACK_STORE = "builds";
export const MAX_CACHED_PER_REPO = 2;
export const MAX_CACHE_BYTES_PER_ENTRY = 64 * 1024 * 1024;

let memoryStore = new Map();

export function resetRollbackMemoryStore() {
  memoryStore = new Map();
}

const hasIndexedDb = () => typeof indexedDB !== "undefined" && indexedDB !== null;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ROLLBACK_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ROLLBACK_STORE)) {
        const store = db.createObjectStore(ROLLBACK_STORE, { keyPath: "id" });
        store.createIndex("byRepo", "repoKey", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open rollback IndexedDB"));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction error"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB request error"));
  });
}

const stripBytes = ({ bytes, ...meta }) => meta;

// Saves a verified CRX build for repoKey, deduplicating by repoKey+crxHash and
// pruning oldest entries beyond MAX_CACHED_PER_REPO.
export async function saveRollbackBuild({ repoKey, extensionId, version, tag = null, digest = null, crxHash, bytes, cachedAt = Date.now() }) {
  if (!repoKey || !crxHash || !bytes) return null;
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.byteLength === 0 || buf.byteLength > MAX_CACHE_BYTES_PER_ENTRY) return null;
  const id = `${repoKey}::${crxHash}`;
  const entry = {
    id,
    repoKey,
    extensionId: extensionId || null,
    version: version || null,
    tag: tag || null,
    digest: digest || null,
    crxHash,
    cachedAt,
    size: buf.byteLength,
    bytes: buf.slice(),
  };

  if (!hasIndexedDb()) {
    memoryStore.set(id, entry);
    const forRepo = [...memoryStore.values()]
      .filter((e) => e.repoKey === repoKey)
      .sort((a, b) => b.cachedAt - a.cachedAt);
    for (const stale of forRepo.slice(MAX_CACHED_PER_REPO)) memoryStore.delete(stale.id);
    return stripBytes(entry);
  }

  const db = await openDb();
  try {
    const tx = db.transaction(ROLLBACK_STORE, "readwrite");
    const store = tx.objectStore(ROLLBACK_STORE);
    store.put(entry);
    const existing = await reqPromise(store.index("byRepo").getAll(repoKey));
    const sorted = existing.sort((a, b) => b.cachedAt - a.cachedAt);
    for (const stale of sorted.slice(MAX_CACHED_PER_REPO)) {
      if (stale.id !== id) store.delete(stale.id);
    }
    await txDone(tx);
    return stripBytes(entry);
  } finally {
    db.close();
  }
}

// Lists cached builds (metadata only, newest first). When repoKey is provided,
// returns only builds for that repoKey.
export async function listRollbackBuilds(repoKey = null) {
  if (!hasIndexedDb()) {
    return [...memoryStore.values()]
      .filter((e) => !repoKey || e.repoKey === repoKey)
      .sort((a, b) => b.cachedAt - a.cachedAt)
      .map(stripBytes);
  }
  const db = await openDb();
  try {
    const tx = db.transaction(ROLLBACK_STORE, "readonly");
    const store = tx.objectStore(ROLLBACK_STORE);
    const rows = repoKey
      ? await reqPromise(store.index("byRepo").getAll(repoKey))
      : await reqPromise(store.getAll());
    return rows.sort((a, b) => b.cachedAt - a.cachedAt).map(stripBytes);
  } finally {
    db.close();
  }
}

// Fetches a single cached build including its Uint8Array bytes, or null.
export async function getRollbackBuild(id) {
  if (!id) return null;
  if (!hasIndexedDb()) {
    const e = memoryStore.get(id);
    return e ? { ...e, bytes: e.bytes.slice() } : null;
  }
  const db = await openDb();
  try {
    const tx = db.transaction(ROLLBACK_STORE, "readonly");
    const row = await reqPromise(tx.objectStore(ROLLBACK_STORE).get(id));
    if (!row) return null;
    return { ...row, bytes: row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes) };
  } finally {
    db.close();
  }
}

// Deletes all cached builds for repoKey.
export async function deleteRollbackBuildsForRepo(repoKey) {
  if (!repoKey) return;
  if (!hasIndexedDb()) {
    for (const [id, e] of memoryStore) {
      if (e.repoKey === repoKey) memoryStore.delete(id);
    }
    return;
  }
  const db = await openDb();
  try {
    const tx = db.transaction(ROLLBACK_STORE, "readwrite");
    const store = tx.objectStore(ROLLBACK_STORE);
    const rows = await reqPromise(store.index("byRepo").getAll(repoKey));
    for (const row of rows) store.delete(row.id);
    await txDone(tx);
  } finally {
    db.close();
  }
}

// Clears the entire rollback cache.
export async function clearAllRollbackBuilds() {
  if (!hasIndexedDb()) {
    memoryStore.clear();
    return;
  }
  const db = await openDb();
  try {
    const tx = db.transaction(ROLLBACK_STORE, "readwrite");
    tx.objectStore(ROLLBACK_STORE).clear();
    await txDone(tx);
  } finally {
    db.close();
  }
}
