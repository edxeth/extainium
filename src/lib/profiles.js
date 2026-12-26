// Extension profiles & pinned quick-toggles.
// Stored locally in chrome.storage.local; zero new manifest permissions.

export const PROFILES_KEY = "extensionProfiles";
export const PINNED_KEY = "pinnedExtensions";
export const MAX_PROFILES = 25;
export const MAX_PROFILE_NAME = 48;

const ID_RE = /^[a-p]{32}$/;

const cleanSpacing = (name) => name.trim().replace(/\s+/g, " ");

export function normalizeProfileName(name) {
  const s = cleanSpacing(String(name || ""));
  if (!s) throw new Error("profile name is required");
  if (s.length > MAX_PROFILE_NAME) throw new Error(`profile name is longer than ${MAX_PROFILE_NAME} characters`);
  return s;
}

class InvalidProfile extends Error {
  code = "INVALID_PROFILE";
}

function checkProfile(p, operation) {
  if (!p || typeof p !== "object") throw new InvalidProfile(`${operation}: ${JSON.stringify(p)} is not a profile`);
  if (typeof p.name !== "string" || !p.name || p.name.length > MAX_PROFILE_NAME || cleanSpacing(p.name) !== p.name) {
    throw new InvalidProfile(`${operation}: ${JSON.stringify(p.name)} is not a profile name`);
  }
  if (!Array.isArray(p.enabledIds)) throw new InvalidProfile(`${operation}: the enabled IDs of "${p.name}" are not a list`);
  for (const id of p.enabledIds) {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new InvalidProfile(`${operation}: ${JSON.stringify(id)} is not an extension ID`);
  }
  if (!Number.isFinite(p.updatedAt)) throw new InvalidProfile(`${operation}: the update time of "${p.name}" is not a number`);
}

// The stored profiles by name. A malformed value throws instead of being
// dropped or repaired: a save would then delete what was dropped, and applying
// a shortened ID list would disable extensions the profile keeps enabled.
export async function listProfiles() {
  const data = await chrome.storage.local.get(PROFILES_KEY);
  if (!(PROFILES_KEY in data)) return [];
  const raw = data[PROFILES_KEY];
  if (!Array.isArray(raw)) throw new InvalidProfile("read profiles: the stored profiles are not a list");
  if (raw.length > MAX_PROFILES) throw new InvalidProfile(`read profiles: ${raw.length} exceeds the limit of ${MAX_PROFILES}`);
  const names = new Set();
  for (const [i, p] of raw.entries()) {
    checkProfile(p, `read profiles: stored profile ${i + 1}`);
    const key = p.name.toLowerCase();
    if (names.has(key)) throw new InvalidProfile(`read profiles: duplicate profile "${p.name}"`);
    names.add(key);
  }
  return raw
    .map((p) => ({ name: p.name, enabledIds: [...new Set(p.enabledIds)], updatedAt: p.updatedAt }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveProfileRecord(name, enabledIds, now = Date.now()) {
  const cleanName = normalizeProfileName(name);
  checkProfile({ name: cleanName, enabledIds, updatedAt: now }, `save profile "${cleanName}"`);
  const cleanIds = [...new Set(enabledIds)].sort();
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
