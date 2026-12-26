// Extension state in chrome.storage.local:
//   "pageButtonAddToChrome"  true for the optional store action, absent when off (page-button.js)
//   "repo:owner/name"  tracked repo record (see newRecord)
//   "repo:cws:<id>", "repo:url:<id>"  tracked extension of the Chrome Web
//                      Store or of a self-hosted update URL (newSourceRecord)
//   "repo:gitlab:<host>/<path>", "repo:forgejo:<host>/<owner>/<repo>"  tracked
//                      GitLab or Forgejo project (newForgeRecord)
//   "repo:custom:<https URL>"  tracked package or JSON URL (newCustomSourceRecord)
//   "installBlocked"   { at, hint: "flag", extensionId }: a desktop
//                      install the browser most likely refused (manager.js environment)
//   "installWorkedAt"  time of the last install the browser's evidence resolved; an
//                      older refusal candidate cannot set installBlocked (manager.js judgeRefusal)
//   "selfOptOut"       time the user removed Extainium's own record; trackSelf
//                      never tracks it again (manager.js removeRepo, trackSelf)
//   "lastCheck"        { at, updates } of the last checkAll (older ones also
//                      hold errors, no longer read)
//   "key:<repo key>"   base64 PKCS#8 RSA signing key for zip assets (GitHub,
//                      forge and custom URL records); written
//                      once, kept when the repo is no longer tracked (retained
//                      key), deleted only together with an uninstall
//   "keydelete:owner/name"  { at }: the repo's key is deleted once no pending
//                      install signed with it remains (removeRepo with uninstall)
//   "filekey:<extension ID>"  base64 PKCS#8 key of a zip installed from a file
//                      without a repo; written once, moved to "key:" when tracked
//   "install:<token>"  a CRX handed to the browser, until its install is
//                      confirmed and its downloaded copy deleted (manager.js)
//   "securityReports"  { [extension ID]: report } of the last confirmed build
//                      (scanner.js, manager.js "Security reports")
//   "settings"         { githubToken, vtApiKey, theme, observedScheme, minReleaseAgeDays, checkIntervalHours }
//   "schema"           storage format version (SCHEMA)
// Every read-modify-write runs inside withStateLock, a Web Lock shared by the
// service worker and the extension pages, so no write is based on a stale read.
// Every user or background operation that changes state (manager.js) runs as a
// whole inside withOpLock, a second Web Lock, so operations never interleave.

import { base64Decode, extensionIdFromSpki, importSigningKey } from "./crx.js";
import { NOTES_MAX_LENGTH, deriveTemplate, parseRepo, validateTemplate, VERSION_TOKEN } from "./releases.js";
import { decryptPayload, isEncryptedEnvelope, validateWebDavUrl } from "./crypto-sync.js";
import { checkMinReleaseAge } from "./hold.js";
import { forgeKey, isForgeSource, isReleaseSource, parseForgeKey, parseForgeInput } from "./forges.js";
import { parseCustomSourceInput } from "./custom-source.js";

export const REPO_PREFIX = "repo:";
export const KEY_PREFIX = "key:";
export const INSTALL_PREFIX = "install:";
export const KEY_DELETE_PREFIX = "keydelete:";
export const FILE_KEY_PREFIX = "filekey:";
export const SCHEMA = 2;
export const BACKUP_FORMAT = "extainium-backup";
export const BACKUP_VERSION = 6;
const LOCK_NAME = "extainium-state";
const OP_LOCK_NAME = "extainium-op";

// The key of a record: "owner/name" (lowercase) for GitHub records (no
// source field, or source "github"), "cws:<id>" and "url:<id>" for the
// store and update-URL records, "gitlab:<host>/<path>" and
// "forgejo:<host>/<owner>/<repo>" (lowercase, forges.js forgeKey) for forge
// projects. GitHub names never hold ":", so the kinds never collide.
export const repoKey = (r) => (r.source === "cws" ? `cws:${r.id}` : r.source === "updateUrl" ? `url:${r.id}`
  : r.source === "customUrl" ? `custom:${r.url}` : isForgeSource(r.source) ? forgeKey(r) : `${r.owner}/${r.repo}`.toLowerCase());
export const sourceOf = (r) => r.source || "github";

// Runs fn() while holding the state lock in this browser profile.
export function withStateLock(fn) {
  return navigator.locks.request(LOCK_NAME, () => fn());
}

// Runs fn() while holding the operation lock in this browser profile: one
// operation at a time across the service worker and the extension pages. The
// browser releases the lock when the context holding it goes away. Not
// re-entrant: code inside an operation calls other operations' internals,
// never withOpLock again (that would wait for itself). When another operation
// holds the lock, onWait() is called before waiting; a function it returns is
// called once the lock is granted.
export async function withOpLock(fn, onWait = null) {
  let ran = false;
  const result = await navigator.locks.request(OP_LOCK_NAME, { ifAvailable: true }, (lock) => {
    if (!lock) return null;
    ran = true;
    return fn();
  });
  if (ran) return result;
  const granted = onWait ? onWait() : null;
  return navigator.locks.request(OP_LOCK_NAME, () => {
    if (typeof granted === "function") granted();
    return fn();
  });
}

// Record: { owner, repo, template, includePrereleases, extensionId,
//   installed: { tag, digest, version } | null  (confirmed by management.onInstalled),
//   identityChange: { from, to, tag, asset } | null  (relink waiting for confirmation),
//   releases, pages, feed, checkedCriteria, fullCheckAt, checkedAt, error, addedAt,
//   latestNotes: { tag, text } | null  (releaseNotes of the release latestFor
//     selected at the last full check; absent in older records),
//   paused: true | false  (Pause updates: no update is offered; absent = false) }
// releases and pages are the release cache of the last full check (API, at
// fullCheckAt); feed ({ entries: [[id, updated], ...] }: every releases.atom
// entry it saw, or null; records of older versions hold { newest } and get a
// full check) and checkedCriteria ({ template, includePrereleases } it used)
// decide whether the next check needs the API.
export function newRecord(owner, repo) {
  return {
    owner,
    repo,
    template: null,
    includePrereleases: false,
    extensionId: null,
    installed: null,
    identityChange: null,
    releases: null,
    pages: null,
    feed: null,
    checkedCriteria: null,
    fullCheckAt: null,
    checkedAt: null,
    error: null,
    addedAt: Date.now(),
  };
}

// Record of an extension tracked through its own update server, the CWS
// (source "cws") or the manifest's update_url (source "updateUrl"):
// { source, id, extensionId (= id), updateUrl (updateUrl only), name (best
//   known name, from management or the CRX manifest, or null),
//   installed: { tag: null, digest, version } | null  (confirmed installs),
//   latest: { version, codebase, size, hash } | null  (last check's newest
//   build; size and hash null when the server announced none; codebase null
//   when a self-hosted server answered "noupdate" for the installed version),
//   unavailable: { malware } | null  (the server offers no build to this browser),
//   redirectOrigins: [origin pattern]  (the origins the last fetch's redirect
//     lacked a host permission for, [] after a fetch that answered; absent in
//     older records; not in backups),
//   identityChange: null, checkedAt, error, addedAt,
//   latestSeen: { version, at } | null  (when a check first found latest's
//     version; the minimum release age counts from at; absent in older records),
//   paused: true | false  (as for GitHub records; absent = false) }
export function newSourceRecord(source, id, { updateUrl = null, name = null, installed = null, addedAt = Date.now() } = {}) {
  return {
    source,
    id,
    extensionId: id,
    ...(source === "updateUrl" ? { updateUrl } : {}),
    name,
    installed,
    latest: null,
    unavailable: null,
    redirectOrigins: [],
    identityChange: null,
    checkedAt: null,
    error: null,
    addedAt,
  };
}

// Record of a GitLab or Forgejo project (forges.js): { source: "gitlab" |
// "forgejo", host, path (as parseForgeInput gives it), template,
// includePrereleases, extensionId, installed, identityChange, releases,
// pages ([{ url, next, count }] of the last check), redirectOrigins (as
// newSourceRecord's; not in backups), checkedAt, error, addedAt }: newRecord's
// release fields without GitHub's feed and ETag cache.
export function newForgeRecord(source, host, path, { addedAt = Date.now() } = {}) {
  if (!isForgeSource(source)) throw new Error(`new forge record: not a forge source: ${JSON.stringify(source)}`);
  return {
    source,
    host,
    path,
    template: null,
    includePrereleases: false,
    extensionId: null,
    installed: null,
    identityChange: null,
    releases: null,
    pages: null,
    redirectOrigins: [],
    checkedAt: null,
    error: null,
    addedAt,
  };
}

export function newCustomSourceRecord(url, { mode = "json", name = null, versionPath = null, urlPath = null, addedAt = Date.now() } = {}) {
  return {
    source: "customUrl",
    url,
    mode,
    name,
    versionPath,
    urlPath,
    template: null,
    includePrereleases: false,
    trackRolling: true,
    extensionId: null,
    installed: null,
    identityChange: null,
    releases: null,
    redirectOrigins: [],
    checkedAt: null,
    error: null,
    addedAt,
  };
}

async function byPrefix(prefix) {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith(prefix));
}

// Reads; safe without the lock.

export async function listRepos() {
  return (await byPrefix(REPO_PREFIX)).map(([, v]) => v).sort((a, b) => repoKey(a).localeCompare(repoKey(b)));
}

export async function findRepo(key) {
  const k = REPO_PREFIX + key;
  return (await chrome.storage.local.get(k))[k] || null;
}

export async function getRepo(key) {
  const record = await findRepo(key);
  if (!record) throw new Error(`get tracked repo: "${key}" is not tracked`);
  return record;
}

export async function getSigningKey(key) {
  const k = KEY_PREFIX + key;
  return (await chrome.storage.local.get(k))[k] || null;
}

// { "owner/name": base64 PKCS#8 } of every stored key, tracked or retained.
export async function listSigningKeys() {
  return Object.fromEntries((await byPrefix(KEY_PREFIX)).map(([k, v]) => [k.slice(KEY_PREFIX.length), v]));
}

export async function listInstalls() {
  return (await byPrefix(INSTALL_PREFIX)).map(([, v]) => v);
}

// Repo keys whose signing key waits for deletion.
export async function listKeyDeletions() {
  return (await byPrefix(KEY_DELETE_PREFIX)).map(([k]) => k.slice(KEY_DELETE_PREFIX.length));
}

export async function getFileKey(extensionId) {
  const k = FILE_KEY_PREFIX + extensionId;
  return (await chrome.storage.local.get(k))[k] || null;
}

// { "<extension ID>": base64 PKCS#8 } of every file key.
export async function listFileKeys() {
  return Object.fromEntries((await byPrefix(FILE_KEY_PREFIX)).map(([k, v]) => [k.slice(FILE_KEY_PREFIX.length), v]));
}

// Writes; call only inside withStateLock.

export function putRepo(record) {
  return chrome.storage.local.set({ [REPO_PREFIX + repoKey(record)]: record });
}

export function removeRepoRecord(key) {
  return chrome.storage.local.remove(REPO_PREFIX + key);
}

// Writes key unless one is stored. Returns the stored key (which wins on a conflict).
export async function putSigningKeyIfAbsent(key, pkcs8) {
  const current = await getSigningKey(key);
  if (current) return current;
  await chrome.storage.local.set({ [KEY_PREFIX + key]: pkcs8 });
  return pkcs8;
}

export function removeSigningKey(key) {
  return chrome.storage.local.remove(KEY_PREFIX + key);
}

export function markKeyForDeletion(key) {
  return chrome.storage.local.set({ [KEY_DELETE_PREFIX + key]: { at: Date.now() } });
}

export function removeKeyDeletion(key) {
  return chrome.storage.local.remove(KEY_DELETE_PREFIX + key);
}

// Writes a file key unless one is stored for the ID. Returns the stored key.
export async function putFileKeyIfAbsent(extensionId, pkcs8) {
  const current = await getFileKey(extensionId);
  if (current) return current;
  await chrome.storage.local.set({ [FILE_KEY_PREFIX + extensionId]: pkcs8 });
  return pkcs8;
}

export function removeFileKey(extensionId) {
  return chrome.storage.local.remove(FILE_KEY_PREFIX + extensionId);
}

export function putInstall(entry) {
  return chrome.storage.local.set({ [INSTALL_PREFIX + entry.token]: entry });
}

export function removeInstall(token) {
  return chrome.storage.local.remove(INSTALL_PREFIX + token);
}

// Locked conveniences.

// Applies fn(record) -> record to a tracked repo atomically. Returns the result.
export function updateRepo(key, fn) {
  return withStateLock(async () => {
    const next = fn(await getRepo(key));
    await putRepo(next);
    return next;
  });
}

export function patchRepo(key, patch) {
  return updateRepo(key, (r) => ({ ...r, ...patch }));
}

// minReleaseAgeDays: an update younger than this many days is not offered
// yet (hold.js; 0 = off).
// theme: "system" | "light" | "dark", the colour scheme the UI uses.
// observedScheme: "light" | "dark" | null, what prefers-color-scheme reported
// in the options page (a tab); the popup, whose own report can differ, uses it
// while theme is "system".
export const CHECK_INTERVAL_HOURS = [0, 1, 3, 6, 12, 24, 48, 168];

// The supported interval that hours is: one of CHECK_INTERVAL_HOURS or its
// decimal text ("6", as a select gives it). Throws naming any other value;
// nothing is coerced, so null, "" and [6] are no interval.
export function checkCheckIntervalHours(hours) {
  const supported = CHECK_INTERVAL_HOURS.find((h) => h === hours || String(h) === hours);
  if (supported === undefined) {
    const error = new RangeError(`check interval must be one of ${CHECK_INTERVAL_HOURS.join(", ")} hours: ${show(hours)}`);
    error.code = "INVALID_CHECK_INTERVAL";
    throw error;
  }
  return supported;
}

export const MAX_TAGS_PER_RECORD = 10;
export const MAX_TAG_LENGTH = 32;

// tags trimmed, lowercase, without blanks and duplicates. Throws when a tag is
// then longer than MAX_TAG_LENGTH or more than MAX_TAGS_PER_RECORD are left.
export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = new Set();
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().toLowerCase();
    if (tag.length > MAX_TAG_LENGTH) throw new RangeError(`tags: a tag is longer than ${MAX_TAG_LENGTH} characters: ${show(tag)}`);
    if (tag) out.add(tag);
  }
  if (out.size > MAX_TAGS_PER_RECORD) throw new RangeError(`tags: more than ${MAX_TAGS_PER_RECORD} different tags: ${out.size}`);
  return [...out];
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { githubToken: "", vtApiKey: "", forgeTokens: {}, theme: "system", observedScheme: null, minReleaseAgeDays: 0, checkIntervalHours: 6, ...settings };
}

export function setSettings(patch) {
  return withStateLock(async () => {
    await chrome.storage.local.set({ settings: { ...(await getSettings()), ...patch } });
  });
}

export const DEFAULT_SYNC_CONFIG = {
  provider: "gist",
  gistId: "",
  webdavUrl: "",
  webdavUser: "",
  lastSyncAt: null,
  lastSyncAction: null,
};

export async function getSyncConfig() {
  const { syncConfig } = await chrome.storage.local.get("syncConfig");
  return { ...DEFAULT_SYNC_CONFIG, ...(syncConfig || {}) };
}

export function setSyncConfig(patch) {
  return withStateLock(async () => {
    const syncConfig = { ...(await getSyncConfig()), ...patch };
    if (syncConfig.provider === "webdav" || syncConfig.webdavUrl) {
      syncConfig.webdavUrl = validateWebDavUrl(syncConfig.webdavUrl);
    }
    await chrome.storage.local.set({ syncConfig });
  });
}

export const THEMES = ["system", "light", "dark"];
const SCHEMES = ["light", "dark"];

// { theme, observedScheme, scheme }: scheme is the scheme to show, "light" or
// "dark", or null when theme is "system" and no scheme was observed yet.
export async function getTheme() {
  const { theme, observedScheme } = await getSettings();
  return { theme, observedScheme, scheme: theme === "system" ? observedScheme : theme };
}

export async function setTheme(theme) {
  if (!THEMES.includes(theme)) throw new Error(`set theme: not one of ${THEMES.join(", ")}: ${JSON.stringify(theme)}`);
  return setSettings({ theme });
}

// Records the scheme a tab's matchMedia reports. Writes only on a change, so
// pages that re-render on storage changes are not woken on every load.
export async function recordObservedScheme(scheme) {
  if (!SCHEMES.includes(scheme)) throw new Error(`record observed scheme: not light or dark: ${JSON.stringify(scheme)}`);
  if ((await getSettings()).observedScheme === scheme) return false;
  await setSettings({ observedScheme: scheme });
  return true;
}

// ---- Stored format 0.1 (no schema key) -> SCHEMA 2 ----

// The version sub-pattern of Extainium 0.1's derivePattern (commit 1cd36e3).
const OLD_VERSION_PATTERN = "\\d+(?:\\.\\d+)*(?:-?(?:alpha|beta|pre|rc|a|b)\\.?\\d+)?";
const REGEX_SPECIAL = ".*+?^${}()|[]\\";

// Converts a 0.1 regex pattern to a template when it is literal text,
// derivePattern's version part ("<VER>" as written in notes), ".*" wildcards
// and optional anchors. Returns null for anything else; never compiles it.
export function patternToTemplate(pattern) {
  if (typeof pattern !== "string") return null;
  let body = pattern;
  const anchoredStart = body.startsWith("^");
  if (anchoredStart) body = body.slice(1);
  const anchoredEnd = body.endsWith("$") && !body.endsWith("\\$");
  if (anchoredEnd) body = body.slice(0, -1);
  let out = anchoredStart ? "" : "*";
  for (let i = 0; i < body.length; ) {
    if (body.startsWith(OLD_VERSION_PATTERN, i)) {
      out += VERSION_TOKEN;
      i += OLD_VERSION_PATTERN.length;
    } else if (body.startsWith("<VER>", i)) {
      out += VERSION_TOKEN;
      i += 5;
    } else if (body.startsWith(".*", i)) {
      out += "*";
      i += 2;
    } else if (body[i] === "\\") {
      const c = body[i + 1];
      if (c === undefined || !REGEX_SPECIAL.includes(c) || c === "*" || c === "{" || c === "}") return null;
      out += c;
      i += 2;
    } else if (REGEX_SPECIAL.includes(body[i])) {
      return null;
    } else {
      out += body[i++];
    }
  }
  if (!anchoredEnd) out += "*";
  try {
    return validateTemplate(out.replace(/\*+/g, "*"));
  } catch {
    return null;
  }
}

const CONVERT_HINT = "choose the asset again";

// Template for a stored or imported 0.1 record: converted from its pattern, or
// derived from the asset it installed (found by digest in its release cache).
function templateFromOld(record) {
  if (record.pattern == null) return { template: null, error: null };
  const converted = patternToTemplate(record.pattern);
  if (converted) return { template: converted, error: null };
  const digest = record.installed && record.installed.digest;
  for (const rel of Array.isArray(record.releases) ? record.releases : []) {
    const asset = digest && (rel.assets || []).find((a) => a.digest === digest);
    if (!asset) continue;
    // A name that gives no valid template (e.g. over the length limit) leaves
    // this record to be chosen again; it must not stop the migration.
    try {
      return { template: deriveTemplate(asset.name, rel.tag), error: null };
    } catch {
      break;
    }
  }
  return {
    template: null,
    error: `The asset pattern ${JSON.stringify(record.pattern)} could not be converted to a file name template; ${CONVERT_HINT}.`,
  };
}

// Brings stored state to SCHEMA. Idempotent; runs under the lock.
export function migrateStorage() {
  return withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    if (all.schema === SCHEMA) return false;
    if (all.schema !== undefined) throw new Error(`migrate storage: unknown schema ${JSON.stringify(all.schema)}`);
    const writes = {};
    const removes = ["pendingDownloads"];
    for (const [k, old] of Object.entries(all)) {
      if (!k.startsWith(REPO_PREFIX)) continue;
      const { pattern, keyPkcs8, etag, ...rest } = old;
      const { template, error } = templateFromOld(old);
      if (keyPkcs8 && !all[KEY_PREFIX + repoKey(old)]) writes[KEY_PREFIX + repoKey(old)] = keyPkcs8;
      writes[k] = { ...newRecord(old.owner, old.repo), ...rest, template, identityChange: null, pages: null, error: error || rest.error || null };
    }
    // 0.1 tracked CRX copies as { [downloadId]: { extensionId, at } }.
    for (const [downloadId, e] of Object.entries(all.pendingDownloads || {})) {
      const token = `migrated-${downloadId}`;
      writes[INSTALL_PREFIX + token] = {
        token, repoKey: null, extensionId: e.extensionId, version: null, installed: null,
        downloadId: Number(downloadId), downloadDone: true, at: e.at, confirmedAt: null, fileGone: false, removeError: null,
      };
    }
    writes.schema = SCHEMA;
    await chrome.storage.local.set(writes);
    await chrome.storage.local.remove(removes);
    return true;
  });
}

// ---- Backups ----

// Backup of the configuration (no release caches), every repo signing key,
// retained ones included, and the file keys ({ "<extension ID>": pkcs8 }).
// Version 4 adds sources: the CWS and update-URL records
// [{ source, id, updateUrl (updateUrl only), name, installed, addedAt }].
// Repos, sources and forges carry lastAccess (manager.js, the access of the
// package last handed off) when the record has one; older backups lack it.
// Optional in version 4 (older versions ignore them): paused: true on a
// paused record (repos and sources), latestNotes { tag, text } on a GitHub
// record, latestSeen { version, at } on a source record, tags (also an empty
// list, so an import can clear them) on any record that has the field, and
// settings { minReleaseAgeDays, checkIntervalHours } when settings is given
// (checkIntervalHours absent in older backups).
// Version 5 adds forges: the GitLab and Forgejo records [{ source, host,
// path, template, includePrereleases, extensionId, installed, addedAt, and
// the optional paused, latestNotes and lastAccess as on repos }]; their
// signing keys are in keys under their record keys. A backup is version 5
// only when it holds a forge record or a forge signing key (one kept after
// its record was removed), else version 4 without forges, so
// Extainium versions that read 1-4 still import it.
// Version 6 adds customSources: the custom URL records [{ url, name,
// versionPath, urlPath, and the fields of forges after path }] (mode follows
// from url); their signing keys are in keys under their record keys. A backup
// is version 6 only when it holds a custom URL record or the signing key of
// one (also one kept after its record was removed).
// Optional in every version (older versions ignore them): trackRolling on
// release records (GitHub, forge, custom URL), which this version always
// writes, also false, and installed.publishedAt (installedOf).
// Cached notes are optional. Never truncate their tag: that could attach them
// to a different build. The installed tag is kept separately, in full.
const NOTES_TAG_MAX = 256;

export function makeBackup(records, keys, now = new Date(), fileKeys = {}, settings = null) {
  const paused = (r) => (r.paused ? { paused: true } : {});
  const tagsOf = (r) => (Array.isArray(r.tags) ? { tags: normalizeTags(r.tags) } : {});
  const releaseFields = (r) => ({
    template: r.template,
    includePrereleases: r.includePrereleases,
    extensionId: r.extensionId,
    installed: installedOf(r),
    addedAt: r.addedAt,
    trackRolling: !!r.trackRolling,
    ...tagsOf(r),
    ...paused(r),
    ...(r.latestNotes && r.latestNotes.tag.length <= NOTES_TAG_MAX ? { latestNotes: { tag: r.latestNotes.tag, text: r.latestNotes.text } } : {}),
    ...lastAccessOf(r),
  });
  const forges = records.filter((r) => isForgeSource(r.source));
  const customs = records.filter((r) => r.source === "customUrl");
  // A retained signing key (its record removed) needs its version too.
  const v6 = customs.length > 0 || Object.keys(keys).some(isCustomKey);
  const v5 = v6 || forges.length > 0 || Object.keys(keys).some((k) => parseForgeKey(k));
  return {
    format: BACKUP_FORMAT,
    version: v6 ? BACKUP_VERSION : v5 ? 5 : 4,
    exportedAt: now.toISOString(),
    repos: records.filter((r) => sourceOf(r) === "github").map((r) => ({ owner: r.owner, repo: r.repo, ...releaseFields(r) })),
    ...(v5 ? { forges: forges.map((r) => ({ source: r.source, host: r.host, path: r.path, ...releaseFields(r) })) } : {}),
    ...(v6 ? { customSources: customs.map((r) => ({ url: r.url, name: r.name, versionPath: r.versionPath, urlPath: r.urlPath, ...releaseFields(r) })) } : {}),
    sources: records.filter((r) => !isReleaseSource(r.source)).map((r) => ({
      source: r.source,
      id: r.id,
      ...(r.source === "updateUrl" ? { updateUrl: r.updateUrl } : {}),
      name: r.name,
      installed: installedOf(r),
      addedAt: r.addedAt,
      ...paused(r),
      ...(r.latestSeen ? { latestSeen: { version: r.latestSeen.version, at: r.latestSeen.at } } : {}),
      ...tagsOf(r),
      ...lastAccessOf(r),
    })),
    keys,
    fileKeys,
    ...(settings ? {
      settings: {
        minReleaseAgeDays: settings.minReleaseAgeDays,
        ...(settings.checkIntervalHours !== undefined ? { checkIntervalHours: settings.checkIntervalHours } : {}),
      },
    } : {}),
  };
}

const ID_RE = /^[a-p]{32}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const isDigest = (v) => typeof v === "string" && DIGEST_RE.test(v);
// A publish date that updateState (releases.js) can compare.
const isDate = (v) => typeof v === "string" && v.length <= 64 && Number.isFinite(Date.parse(v));
const show = (v) => (JSON.stringify(v) ?? String(v)).slice(0, 80);

async function checkKey(where, b64) {
  if (typeof b64 !== "string" || !BASE64_RE.test(b64)) {
    // Never include key material in an error or log line.
    const what = typeof b64 === "string" ? `${b64.length} characters` : typeof b64;
    throw new Error(`${where}: key is not base64 (${what})`);
  }
  const { spki } = await importSigningKey(base64Decode(b64)).catch((e) => {
    throw new Error(`${where}: key does not import (${e.message})`);
  });
  return extensionIdFromSpki(spki);
}

// True for the record key of a custom URL record, as repoKey writes it.
function isCustomKey(k) {
  try {
    const parsed = parseCustomSourceInput(k);
    return !!parsed && repoKey(parsed) === k;
  } catch {
    return false; // "custom:" with no https URL
  }
}

// installed of record r for a backup: { tag, digest, version, publishedAt?
// (the publish date of an installed rolling build) } or null. A digest that is
// not SHA-256 and a date that is none (a custom URL's JSON may name any text)
// compare with nothing and are left out: checkInstalled would refuse the
// whole backup for them.
function installedOf({ installed }) {
  if (!installed) return null;
  const { tag, digest, version, publishedAt } = installed;
  return { tag, digest: isDigest(digest) ? digest : null, version, ...(isDate(publishedAt) ? { publishedAt } : {}) };
}

// installed of a backup record: null/absent or { tag, digest, version, publishedAt? }. Throws naming where.
function checkInstalled(where, inst) {
  if (inst === null || inst === undefined) return null;
  const ok = typeof inst === "object" && !Array.isArray(inst)
    && (inst.tag === null || typeof inst.tag === "string")
    && (inst.digest === null || isDigest(inst.digest))
    && typeof inst.version === "string" && inst.version.length <= 64
    && (inst.publishedAt === undefined || isDate(inst.publishedAt));
  if (!ok) throw new Error(`${where}: installed is not null or { tag, digest, version, publishedAt }: ${show(inst)}`);
  return { tag: inst.tag, digest: inst.digest, version: inst.version, ...(inst.publishedAt === undefined ? {} : { publishedAt: inst.publishedAt }) };
}

// { paused: true } for a backup record with paused true, {} for false or none. Throws naming where.
function checkPaused(where, paused) {
  if (paused !== undefined && typeof paused !== "boolean") throw new Error(`${where}: paused is not true/false: ${show(paused)}`);
  return paused ? { paused: true } : {};
}

// { trackRolling } of a backup release record, {} when absent (a backup from
// before the setting, which says nothing about it). Throws naming where.
function checkTrackRolling(where, trackRolling) {
  if (trackRolling === undefined) return {};
  if (typeof trackRolling !== "boolean") throw new Error(`${where}: trackRolling is not true/false: ${show(trackRolling)}`);
  return { trackRolling };
}

// latestSeen of a backup source record: absent, or { version, at }. Throws naming where.
function checkLatestSeen(where, seen) {
  if (seen === undefined) return {};
  const ok = seen && typeof seen === "object" && !Array.isArray(seen)
    && typeof seen.version === "string" && seen.version.length <= 64 && Number.isFinite(seen.at);
  if (!ok) throw new Error(`${where}: latestSeen is not { version, at }: ${show(seen)}`);
  return { latestSeen: { version: seen.version, at: seen.at } };
}

const lastAccessOf = (r) => (r.lastAccess ? { lastAccess: r.lastAccess } : {});

// lastAccess of a backup record: { lastAccess } of an object { extensionId,
// version, permissions: [text], hosts: [text], scripts?: [text] }, or {} when
// absent or null. Lists have no length limit: a package may ask for any
// number of sites, and the backup must take back what it wrote. scripts is
// absent in lastAccess of the first form (manager.js does not trust those).
// Throws naming where.
function checkLastAccess(where, a) {
  if (a === null || a === undefined) return {};
  const texts = (list) => Array.isArray(list) && list.every((x) => typeof x === "string");
  const ok = typeof a === "object" && !Array.isArray(a) && typeof a.extensionId === "string" && ID_RE.test(a.extensionId)
    && typeof a.version === "string" && a.version.length <= 64 && texts(a.permissions) && texts(a.hosts)
    && (a.scripts === undefined || texts(a.scripts));
  if (!ok) throw new Error(`${where}: lastAccess is not null or { extensionId, version, permissions, hosts, scripts }: ${show(a)}`);
  return { lastAccess: { extensionId: a.extensionId, version: a.version, permissions: [...a.permissions], hosts: [...a.hosts], ...(a.scripts ? { scripts: [...a.scripts] } : {}) } };
}

// latestNotes of a backup GitHub or forge record: absent, or { tag, text (null or at
// most NOTES_MAX_LENGTH characters) }. Throws naming where.
function checkLatestNotes(where, notes) {
  if (notes === undefined) return {};
  const ok = notes && typeof notes === "object" && !Array.isArray(notes)
    && typeof notes.tag === "string" && notes.tag.length <= NOTES_TAG_MAX
    && (notes.text === null || (typeof notes.text === "string" && notes.text.length <= NOTES_MAX_LENGTH));
  if (!ok) throw new Error(`${where}: latestNotes is not { tag, text }: ${show(notes)}`);
  return { latestNotes: { tag: notes.tag, text: notes.text } };
}

// tags of a backup record: {} when absent, else { tags } normalized. Throws naming where.
function checkTags(where, tags) {
  if (tags === undefined) return {};
  if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string")) {
    throw new Error(`${where}: tags is not a list of strings: ${show(tags)}`);
  }
  try {
    return { tags: normalizeTags(tags) };
  } catch (e) {
    throw new Error(`${where}: ${e.message}`);
  }
}

// The fields that forge and custom URL records of a backup share, checked, as record fields. Throws naming where.
function checkReleaseFields(where, r) {
  if (typeof r.includePrereleases !== "boolean") throw new Error(`${where}: includePrereleases is not true/false: ${show(r.includePrereleases)}`);
  if (r.extensionId !== null && !(typeof r.extensionId === "string" && ID_RE.test(r.extensionId))) {
    throw new Error(`${where}: extensionId is not null or 32 letters a-p: ${show(r.extensionId)}`);
  }
  if (r.template !== null) {
    try {
      validateTemplate(r.template);
    } catch (e) {
      throw new Error(`${where}: template: ${e.message}`);
    }
  }
  if (r.addedAt !== undefined && !Number.isFinite(r.addedAt)) throw new Error(`${where}: addedAt is not a number: ${show(r.addedAt)}`);
  return {
    template: r.template,
    includePrereleases: r.includePrereleases,
    extensionId: r.extensionId,
    installed: checkInstalled(where, r.installed),
    addedAt: r.addedAt ?? Date.now(),
    ...checkTrackRolling(where, r.trackRolling),
    ...checkTags(where, r.tags),
    ...checkPaused(where, r.paused),
    ...checkLatestNotes(where, r.latestNotes),
    ...checkLastAccess(where, r.lastAccess),
  };
}

// The CWS and update-URL records of a version 4 backup, as records.
function parseSources(list, seen) {
  if (!Array.isArray(list)) throw new Error("import backup: sources is not a list");
  return list.map((s, i) => {
    let where = `import backup: sources #${i + 1}`;
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error(`${where}: not an object: ${show(s)}`);
    if (s.source !== "cws" && s.source !== "updateUrl") throw new Error(`${where}: source is not "cws" or "updateUrl": ${show(s.source)}`);
    if (typeof s.id !== "string" || !ID_RE.test(s.id)) throw new Error(`${where}: id is not 32 letters a-p: ${show(s.id)}`);
    const key = repoKey(s);
    where += ` (${key})`;
    if (seen.has(key)) throw new Error(`${where}: listed twice`);
    seen.add(key);
    let updateUrl = null;
    if (s.source === "updateUrl") {
      let u = null;
      try {
        u = typeof s.updateUrl === "string" && s.updateUrl.length <= 2048 ? new URL(s.updateUrl) : null;
      } catch {
        u = null;
      }
      if (!u || u.protocol !== "https:") throw new Error(`${where}: updateUrl is not an https URL: ${show(s.updateUrl)}`);
      updateUrl = s.updateUrl;
    }
    if (s.name !== null && s.name !== undefined && !(typeof s.name === "string" && s.name.length <= 200)) {
      throw new Error(`${where}: name is not null or a text of at most 200 characters: ${show(s.name)}`);
    }
    if (s.addedAt !== undefined && !Number.isFinite(s.addedAt)) throw new Error(`${where}: addedAt is not a number: ${show(s.addedAt)}`);
    return {
      ...newSourceRecord(s.source, s.id, {
        updateUrl, name: s.name ?? null, installed: checkInstalled(where, s.installed), addedAt: s.addedAt ?? Date.now(),
      }),
      ...checkPaused(where, s.paused),
      ...checkLatestSeen(where, s.latestSeen),
      ...checkTags(where, s.tags),
      ...checkLastAccess(where, s.lastAccess),
    };
  });
}

// The GitLab and Forgejo records of a version 5 backup, as records.
function parseForges(list, seen) {
  if (!Array.isArray(list)) throw new Error("import backup: forges is not a list");
  return list.map((f, i) => {
    let where = `import backup: forges #${i + 1}`;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw new Error(`${where}: not an object: ${show(f)}`);
    if (!isForgeSource(f.source)) throw new Error(`${where}: source is not "gitlab" or "forgejo": ${show(f.source)}`);
    let parsed = null;
    try {
      parsed = typeof f.host === "string" && typeof f.path === "string" ? parseForgeInput(`${f.source}:https://${f.host}/${f.path}`) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.host !== f.host || parsed.path !== f.path) throw new Error(`${where}: host and path are not a ${f.source} project: ${show([f.host, f.path])}`);
    const key = repoKey(f);
    where += ` (${key})`;
    if (seen.has(key)) throw new Error(`${where}: listed twice`);
    seen.add(key);
    return { ...newForgeRecord(f.source, f.host, f.path), ...checkReleaseFields(where, f) };
  });
}

// The custom URL records of a version 6 backup, as records.
function parseCustomSources(list, seen) {
  if (!Array.isArray(list)) throw new Error("import backup: customSources is not a list");
  return list.map((c, i) => {
    let where = `import backup: customSources #${i + 1}`;
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error(`${where}: not an object: ${show(c)}`);
    let parsed = null;
    try {
      parsed = typeof c.url === "string" ? parseCustomSourceInput(`custom:${c.url}`) : null;
    } catch {
      parsed = null;
    }
    // The value stays out of the error: a URL can hold a password.
    if (!parsed || parsed.url !== c.url) throw new Error(`${where}: url is not an https URL in normal form without user name and password`);
    const key = repoKey(parsed);
    where += ` (${key})`;
    if (seen.has(key)) throw new Error(`${where}: listed twice`);
    seen.add(key);
    for (const f of ["name", "versionPath", "urlPath"]) {
      if (c[f] !== null && !(typeof c[f] === "string" && c[f].length <= 200)) throw new Error(`${where}: ${f} is not null or a text of at most 200 characters: ${show(c[f])}`);
    }
    return {
      ...newCustomSourceRecord(parsed.url, { mode: parsed.mode, name: c.name, versionPath: c.versionPath, urlPath: c.urlPath }),
      ...checkReleaseFields(where, c),
    };
  });
}

function backupJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`import backup: not JSON (${e.message})`);
  }
}

// Validates a backup (format 1, 2, 3, 4, 5 or 6) against the full schema and returns
// { repos: [records without caches: GitHub, (version 4) the store and
//   update-URL sources, (version 5) the GitLab and Forgejo projects,
//   (version 6) the custom URL sources],
//   keys: { "<repo key>": pkcs8 }, fileKeys: { "<extension ID>": pkcs8 }, warnings: [],
//   settings: { minReleaseAgeDays, checkIntervalHours? } or null when the backup has none }.
// Version 3 adds fileKeys; each must derive the ID it is filed under.
// Version 4 adds sources, version 5 forges, version 6 customSources (makeBackup).
// Throws "import backup: ..." naming the entry, field and value on the first problem.
export async function parseBackup(text, passphrase) {
  const file = backupJson(text);
  const data = isEncryptedEnvelope(file) ? backupJson(await decryptPayload(file, passphrase)) : file;
  if (!data || typeof data !== "object" || data.format !== BACKUP_FORMAT || ![1, 2, 3, 4, 5, 6].includes(data.version)) {
    throw new Error(`import backup: not an ${BACKUP_FORMAT} version 1, 2, 3, 4, 5 or 6 file`);
  }
  if (!Array.isArray(data.repos)) throw new Error("import backup: repos is not a list");
  const keys = {};
  const fileKeys = {};
  const warnings = [];
  if (data.version >= 3) {
    if (!data.fileKeys || typeof data.fileKeys !== "object" || Array.isArray(data.fileKeys)) throw new Error("import backup: fileKeys is not an object");
    for (const [id, b64] of Object.entries(data.fileKeys)) {
      const derived = await checkKey(`import backup: fileKeys["${id}"]`, b64);
      if (derived !== id) throw new Error(`import backup: fileKeys["${id}"]: the key is the key of extension ${derived}`);
      fileKeys[id] = b64;
    }
  }
  if (data.version >= 2) {
    if (!data.keys || typeof data.keys !== "object" || Array.isArray(data.keys)) throw new Error("import backup: keys is not an object");
    for (const [k, b64] of Object.entries(data.keys)) {
      const [owner, repo] = k.split("/");
      try {
        // Version 5: also the key of a forge record; version 6: of a custom URL record.
        const other = (data.version >= 5 && parseForgeKey(k)) || (data.version >= 6 && isCustomKey(k));
        if (!other && repoKey(parseRepo(`${owner}/${repo}`)) !== k) throw new Error("not lowercase owner/repo");
      } catch {
        throw new Error(`import backup: keys: invalid repo name ${show(k)}`);
      }
      await checkKey(`import backup: keys["${k}"]`, b64);
      keys[k] = b64;
    }
  }
  const repos = [];
  const seen = new Set();
  for (const [i, r] of data.repos.entries()) {
    let where = `import backup: repo #${i + 1}`;
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(`${where}: not an object: ${show(r)}`);
    for (const f of ["owner", "repo"]) {
      if (typeof r[f] !== "string" || !/^[A-Za-z0-9_.-]+$/.test(r[f])) throw new Error(`${where}: ${f} is not a GitHub name: ${show(r[f])}`);
    }
    const key = repoKey(r);
    where += ` (${key})`;
    if (seen.has(key)) throw new Error(`${where}: listed twice`);
    seen.add(key);
    if (typeof r.includePrereleases !== "boolean") throw new Error(`${where}: includePrereleases is not true/false: ${show(r.includePrereleases)}`);
    if (r.extensionId !== null && !(typeof r.extensionId === "string" && ID_RE.test(r.extensionId))) {
      throw new Error(`${where}: extensionId is not null or 32 letters a-p: ${show(r.extensionId)}`);
    }
    const installed = checkInstalled(where, r.installed);
    const rolling = checkTrackRolling(where, r.trackRolling);
    const paused = checkPaused(where, r.paused);
    const latestNotes = checkLatestNotes(where, r.latestNotes);
    if (r.addedAt !== undefined && !Number.isFinite(r.addedAt)) throw new Error(`${where}: addedAt is not a number: ${show(r.addedAt)}`);
    let template;
    if (data.version >= 2) {
      template = r.template;
      if (template !== null) {
        try {
          validateTemplate(template);
        } catch (e) {
          throw new Error(`${where}: template: ${e.message}`);
        }
      }
    } else {
      if (r.pattern !== null && r.pattern !== undefined && typeof r.pattern !== "string") throw new Error(`${where}: pattern is not a string: ${show(r.pattern)}`);
      template = r.pattern == null ? null : patternToTemplate(r.pattern);
      if (r.pattern != null && !template) warnings.push(`${key}: the asset pattern ${show(r.pattern)} could not be converted; ${CONVERT_HINT}`);
      if (r.keyPkcs8 !== null && r.keyPkcs8 !== undefined) {
        if (typeof r.keyPkcs8 !== "string") throw new Error(`${where}: keyPkcs8 is not a string: ${show(r.keyPkcs8)}`);
        await checkKey(`${where}: keyPkcs8`, r.keyPkcs8);
        keys[key] = r.keyPkcs8;
      }
    }
    repos.push({
      ...newRecord(r.owner, r.repo),
      template,
      includePrereleases: r.includePrereleases,
      extensionId: r.extensionId,
      installed,
      addedAt: r.addedAt ?? Date.now(),
      ...rolling,
      ...paused,
      ...latestNotes,
      ...checkTags(where, r.tags),
      ...checkLastAccess(where, r.lastAccess),
    });
  }
  if (data.version >= 4) repos.push(...parseSources(data.sources, seen));
  if (data.version >= 5) repos.push(...parseForges(data.forges, seen));
  if (data.version >= 6) repos.push(...parseCustomSources(data.customSources, seen));
  // A key need not derive the repo's extension ID: a retained zip key stays
  // after an explicit switch to the author's CRX. A pairing that does not fit
  // the installed extension ends in an identity change at the next link.
  let settings = null;
  if (data.settings !== undefined) {
    if (!data.settings || typeof data.settings !== "object" || Array.isArray(data.settings)) throw new Error(`import backup: settings is not an object: ${show(data.settings)}`);
    try {
      settings = { minReleaseAgeDays: checkMinReleaseAge(data.settings.minReleaseAgeDays) };
    } catch (e) {
      throw new Error(`import backup: settings.minReleaseAgeDays: ${e.message}`);
    }
    if (data.settings.checkIntervalHours !== undefined) {
      try {
        settings.checkIntervalHours = checkCheckIntervalHours(data.settings.checkIntervalHours);
      } catch (e) {
        throw new Error(`import backup: settings.checkIntervalHours: ${e.message}`);
      }
    }
  }
  return { repos, keys, fileKeys, warnings, settings };
}
