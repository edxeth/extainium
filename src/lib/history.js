// Persistent update and permission change history stored in chrome.storage.local
// as a bounded ring buffer (newest first).

export const HISTORY_KEY = "updateHistory";
export const MAX_HISTORY_ENTRIES = 200;

function normalizeEntry(entry) {
  return {
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    repoKey: entry.repoKey || null,
    extensionId: entry.extensionId || null,
    name: entry.name || entry.repoKey || entry.extensionId || "Unknown",
    action: entry.action || "update", // "install" | "update" | "rollback" | "uninstall"
    fromVersion: entry.fromVersion ?? null,
    toVersion: entry.toVersion ?? null,
    tag: entry.tag ?? null,
    addedPermissions: Array.isArray(entry.addedPermissions) ? entry.addedPermissions : [],
    addedHosts: Array.isArray(entry.addedHosts) ? entry.addedHosts : [],
    addedScripts: Array.isArray(entry.addedScripts) ? entry.addedScripts : [],
    removedPermissions: Array.isArray(entry.removedPermissions) ? entry.removedPermissions : [],
    removedHosts: Array.isArray(entry.removedHosts) ? entry.removedHosts : [],
    removedScripts: Array.isArray(entry.removedScripts) ? entry.removedScripts : [],
  };
}

// Appends an entry inside an existing state lock (no nested lock).
export async function appendHistoryLocked(entry) {
  const data = await chrome.storage.local.get(HISTORY_KEY);
  const list = Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
  const next = [normalizeEntry(entry), ...list].slice(0, MAX_HISTORY_ENTRIES);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
  return next[0];
}

// Reads history entries (newest first), optionally filtered by repoKey.
export async function listHistory(repoKey = null) {
  const data = await chrome.storage.local.get(HISTORY_KEY);
  const list = Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
  return repoKey ? list.filter((e) => e.repoKey === repoKey) : list;
}

// Clears all history entries.
export async function clearHistoryLocked() {
  await chrome.storage.local.remove(HISTORY_KEY);
}
