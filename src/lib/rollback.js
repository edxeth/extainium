// IndexedDB rollback cache for verified CRX builds (last MAX_CACHED_PER_REPO
// builds per tracked repoKey). Falls back to an in-memory Map when indexedDB
// is unavailable (e.g., Node unit tests). Zero new manifest permissions.

export const ROLLBACK_DB_NAME = "extainium-rollback-cache";
export const ROLLBACK_STORE = "builds";
export const MAX_CACHED_PER_REPO = 2;
export const MAX_CACHE_BYTES_PER_ENTRY = 64 * 1024 * 1024;

// Keep v1 builds intact. Update their small metadata copies atomically with
// the payloads, so listing and pruning never clone CRX bytes.
const METADATA = "metadata";
const STORES = [ROLLBACK_STORE, METADATA];

let memoryStore = new Map();

export function resetRollbackMemoryStore() {
  memoryStore = new Map();
}

const hasIndexedDb = () => typeof indexedDB !== "undefined" && indexedDB !== null;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ROLLBACK_DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      const metadata = db.createObjectStore(METADATA, { keyPath: "id" });
      metadata.createIndex("byRepo", "repoKey");
      if (!db.objectStoreNames.contains(ROLLBACK_STORE)) {
        db.createObjectStore(ROLLBACK_STORE, { keyPath: "id" });
        return;
      }
      const builds = req.transaction.objectStore(ROLLBACK_STORE);
      builds.deleteIndex("byRepo");
      const rows = builds.openCursor();
      rows.onsuccess = () => {
        const cursor = rows.result;
        if (!cursor) return;
        metadata.add(stripBytes(cursor.value));
        cursor.continue();
      };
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

// The ids of one repo's builds ({ id, crxHash, cachedAt }) to delete after
// savedId was saved: of MAX_CACHED_PER_REPO places the saved build takes the
// first, the build with keepCrxHash (when cached) the next, the newest others the rest.
function staleBuildIds(builds, savedId, keepCrxHash) {
  const rank = (b) => (b.id === savedId ? 0 : b.crxHash === keepCrxHash ? 1 : 2);
  return [...builds].sort((a, b) => rank(a) - rank(b) || b.cachedAt - a.cachedAt).slice(MAX_CACHED_PER_REPO).map((b) => b.id);
}

// Saves a verified CRX build for repoKey, deduplicating by repoKey+crxHash and
// pruning entries beyond MAX_CACHED_PER_REPO (staleBuildIds). keepCrxHash: the
// crxHash of the build the browser runs, which a mere attempt must not evict,
// or null when it is not known.
export async function saveRollbackBuild({ repoKey, extensionId, version, tag = null, digest = null, publishedAt, crxHash, bytes, cachedAt = Date.now(), keepCrxHash = null }) {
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
    ...(publishedAt ? { publishedAt } : {}),
    crxHash,
    cachedAt,
    size: buf.byteLength,
    bytes: buf.slice(),
  };

  if (!hasIndexedDb()) {
    memoryStore.set(id, entry);
    const forRepo = [...memoryStore.values()].filter((e) => e.repoKey === repoKey);
    for (const stale of staleBuildIds(forRepo, id, keepCrxHash)) memoryStore.delete(stale);
    return stripBytes(entry);
  }

  const db = await openDb();
  try {
    const tx = db.transaction(STORES, "readwrite");
    const store = tx.objectStore(ROLLBACK_STORE);
    const metadata = tx.objectStore(METADATA);
    store.put(entry);
    metadata.put(stripBytes(entry));
    const existing = await reqPromise(metadata.index("byRepo").getAll(repoKey));
    for (const stale of staleBuildIds(existing, id, keepCrxHash)) {
      store.delete(stale);
      metadata.delete(stale);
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
    const tx = db.transaction(METADATA, "readonly");
    const store = tx.objectStore(METADATA);
    const rows = repoKey
      ? await reqPromise(store.index("byRepo").getAll(repoKey))
      : await reqPromise(store.getAll());
    return rows.sort((a, b) => b.cachedAt - a.cachedAt);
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
    const tx = db.transaction(STORES, "readwrite");
    const store = tx.objectStore(ROLLBACK_STORE);
    const metadata = tx.objectStore(METADATA);
    const ids = await reqPromise(metadata.index("byRepo").getAllKeys(repoKey));
    for (const id of ids) {
      store.delete(id);
      metadata.delete(id);
    }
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
    const tx = db.transaction(STORES, "readwrite");
    tx.objectStore(ROLLBACK_STORE).clear();
    tx.objectStore(METADATA).clear();
    await txDone(tx);
  } finally {
    db.close();
  }
}
