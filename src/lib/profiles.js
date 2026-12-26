// Extension profiles & pinned quick-toggles.
// Stored locally in chrome.storage.local; zero new manifest permissions.

export const PROFILES_KEY = "extensionProfiles";
export const PINNED_KEY = "pinnedExtensions";
export const MAX_PROFILES = 25;
export const MAX_PROFILE_NAME = 48;

export function normalizeProfileName(name) {
  const s = String(name || "").trim().replace(/\s+/g, " ");
  if (!s) throw new Error("profile name is required");
  if (s.length > MAX_PROFILE_NAME) throw new Error(`profile name is longer than ${MAX_PROFILE_NAME} characters`);
  return s;
}

export async function listProfiles() {
  const data = await chrome.storage.local.get(PROFILES_KEY);
  const raw = Array.isArray(data[PROFILES_KEY]) ? data[PROFILES_KEY] : [];
  return raw
    .filter((p) => p && typeof p.name === "string" && Array.isArray(p.enabledIds))
    .map((p) => ({
      name: p.name,
      enabledIds: [...new Set(p.enabledIds.filter((id) => typeof id === "string" && id))],
      updatedAt: Number.isFinite(p.updatedAt) ? p.updatedAt : 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveProfileRecord(name, enabledIds, now = Date.now()) {
  const cleanName = normalizeProfileName(name);
  const cleanIds = [...new Set((enabledIds || []).filter((id) => typeof id === "string" && id))].sort();
  const list = await listProfiles();
  const idx = list.findIndex((p) => p.name.toLowerCase() === cleanName.toLowerCase());
  const entry = { name: cleanName, enabledIds: cleanIds, updatedAt: now };
  if (idx >= 0) {
    list[idx] = entry;
  } else {
    if (list.length >= MAX_PROFILES) throw new Error(`at most ${MAX_PROFILES} profiles can be saved`);
    list.push(entry);
  }
  await chrome.storage.local.set({ [PROFILES_KEY]: list });
  return entry;
}

export async function deleteProfileRecord(name) {
  const cleanName = String(name || "").trim().toLowerCase();
  const list = await listProfiles();
  const next = list.filter((p) => p.name.toLowerCase() !== cleanName);
  await chrome.storage.local.set({ [PROFILES_KEY]: next });
  return next.length !== list.length;
}

// Computes which extensions should be enabled or disabled to match a profile.
// Never disables selfId or extensions with mayDisable === false.
export function diffProfile(profile, installedExts, selfId = null) {
  const want = new Set(profile && Array.isArray(profile.enabledIds) ? profile.enabledIds : []);
  const toEnable = [];
  const toDisable = [];
  const skipped = [];
  for (const ext of installedExts || []) {
    if (!ext || !ext.id || ext.id === selfId) continue;
    const shouldEnable = want.has(ext.id);
    if (shouldEnable && !ext.enabled) {
      toEnable.push(ext.id);
    } else if (!shouldEnable && ext.enabled) {
      if (ext.mayDisable === false) skipped.push(ext.id);
      else toDisable.push(ext.id);
    }
  }
  return { toEnable, toDisable, skipped };
}

export async function listPinned() {
  const data = await chrome.storage.local.get(PINNED_KEY);
  const raw = Array.isArray(data[PINNED_KEY]) ? data[PINNED_KEY] : [];
  return [...new Set(raw.filter((id) => typeof id === "string" && id))];
}

export async function togglePinnedId(extensionId) {
  const id = String(extensionId || "").trim();
  if (!id) throw new Error("extension ID is required");
  const list = await listPinned();
  const has = list.includes(id);
  const next = has ? list.filter((x) => x !== id) : [...list, id];
  await chrome.storage.local.set({ [PINNED_KEY]: next });
  return { pinned: !has, list: next };
}
