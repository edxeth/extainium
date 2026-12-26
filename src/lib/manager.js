// Operations behind the UI and the background worker. Runs in extension pages
// and the service worker; installs (blob URLs) only work in pages.
// Every exported operation that changes state runs as a whole, one at a time
// across all contexts, under the operation lock (operation(), withOpLock in
// store.js), including its network calls and a hand-off's download up to its
// completion. Inside an operation, code calls internal functions (…Now),
// never an exported operation: the lock is not re-entrant. The event handlers
// (handleExtensionInstalled, reconcileInstalls, sweepDownloads) do not take it and must be
// correct while an operation runs. Every read-modify-write of stored state,
// in operations and handlers, runs under the short withStateLock.

import {
  base64Decode, base64Encode, extensionIdFromCrx, extensionIdFromSpki,
  generateSigningKey, importSigningKey, isCrx, packCrx3, verifyCrx, zipFromCrx,
} from "./crx.js";
import { normalizeExtensionZip, parseZip, readManifest, verifyZip } from "./zip.js";
import { MAX_RELEASE_PAGES, downloadAsset, downloadAssetHead, fetchReleaseFeed, fetchReleases } from "./github.js";
import {
  compareVersions, deriveTemplate, isPackageAsset, latestFor, matchAssets, parseRepo, sameVersion, selectRelease, updateState,
  validateTemplate, versionFromTag,
} from "./releases.js";
import {
  INSTALL_PREFIX, checkCheckIntervalHours, findRepo, getFileKey, getRepo, getSettings, getSigningKey, getSyncConfig, listFileKeys, listInstalls,
  listKeyDeletions, listRepos, listSigningKeys, makeBackup, markKeyForDeletion, migrateStorage, newCustomSourceRecord, newForgeRecord, newRecord,
  newSourceRecord, normalizeTags, parseBackup, patchRepo, putFileKeyIfAbsent, putInstall, putRepo, putSigningKeyIfAbsent, removeFileKey,
  removeInstall, removeKeyDeletion, removeRepoRecord, removeSigningKey, repoKey, setSettings, setSyncConfig as saveSyncConfig, sourceOf, updateRepo, withOpLock,
  withStateLock,
} from "./store.js";
import {
  decryptPayload, encryptPayload, pullFromGist, pullFromWebDav,
  pushToGist, pushToWebDav, requirePassphrase, syncOrigins, validateWebDavUrl,
} from "./crypto-sync.js";
import {
  CWS_ORIGINS, EDGE_UPDATE_URL, TITANIUM_HELPER_ID, cwsCheckBatches, edgeUpdatecheck, isCwsUpdateUrl, manifestName, originOf,
  parseSourceInput, parseUpdateManifest, readUpdatecheck, sourceNameHint, updateUrlCheckUrl,
} from "./sources.js";
import { installCrx } from "./install.js";
import { PAGE_STORE_ORIGINS } from "./pages.js";
import { fetchFrom, missingOriginsOf } from "./net.js";
import { checkMinReleaseAge, updateHold } from "./hold.js";
import { checkListEntry, makeShareList, parseShareList, planShareList } from "./sharelist.js";
import { accessDiff, accessIncrease, accessOf, accessOfInstalled, coversAccess, isEmptyAccess, mergeAccess } from "./access.js";
import { extractExpectedSha256, findChecksumAsset, sha256Hex, verifySha256 } from "./integrity.js";
import {
  clearAllRollbackBuilds, deleteRollbackBuildsForRepo, getRollbackBuild, listRollbackBuilds as listRollbackBuildsStore,
  saveRollbackBuild,
} from "./rollback.js";
import { appendHistoryLocked, clearHistoryLocked, listHistory } from "./history.js";
import { VT_ORIGIN, deleteSecurityReport, diffSecurityReports, getSecurityReport, listSecurityReports, lookupVirusTotal, saveSecurityReport, scanArchive, shouldGateSecurityReport } from "./scanner.js";
import { deleteProfileRecord, diffProfile, listPinned, listProfiles, saveProfileRecord, togglePinnedId } from "./profiles.js";
import {
  assetOrigin, downloadForgeAsset, fetchForgeReleases, forgeLabel, forgeName, forgeOrigins, forgeWebUrl, isForgeSource, isReleaseSource,
} from "./forges.js";
import { checkCustomSource, customSourceOrigins } from "./custom-source.js";

// Migrates stored state once per context before the first operation.
let migrated = null;
function ready() {
  migrated ??= migrateStorage().catch((e) => {
    migrated = null;
    throw e;
  });
  return migrated;
}

// The UI's wait notice for the next operation started (whenQueued).
let waitNotice = null;

// Hold a shared reservation while an Add waits for the operation lock and
// until it records its hosts. Cleanup takes this lock exclusively to revoke.
const ORIGIN_USE = "extainium-origin-use";

// Like whenQueued, scope this to the operation started synchronously by call.
// Capture the deadline before queuing, but check it inside the lock.
let nextDeadline;
export function runBeforeDeadline(deadline, call, ...args) {
  nextDeadline = deadline;
  try {
    return call(...args);
  } finally {
    nextDeadline = undefined;
  }
}

function operation(fn, reserveOrigins = false) {
  return (...args) => {
    const deadline = nextDeadline;
    nextDeadline = undefined;
    const onWait = waitNotice;
    waitNotice = null;
    const run = () => withOpLock(async () => {
      await ready();
      if (deadline !== undefined && Date.now() >= deadline) {
        throw Object.assign(new Error("Operation expired before starting"), { code: "OPERATION_EXPIRED" });
      }
      return fn(...args);
    }, onWait);
    if (!reserveOrigins) return run();
    // Request both locks in the same turn: awaiting the reservation first
    // would let a later operation enter the queue ahead of this one.
    const { promise: held, resolve: release } = Promise.withResolvers();
    const reservation = navigator.locks.request(ORIGIN_USE, { mode: "shared" }, () => held);
    const result = run().finally(release);
    return Promise.all([result, reservation]).then(([value]) => value);
  };
}

// Calls call(), which must start one operation synchronously; when that
// operation has to wait for another one (in any context), onWait() is called
// first, and a function it returns once the operation runs. Returns call()'s result.
export function whenQueued(onWait, call) {
  waitNotice = onWait;
  try {
    return call();
  } finally {
    waitNotice = null;
  }
}

const originOperation = (fn) => operation(fn, true);

async function installedExtensions() {
  const all = await chrome.management.getAll();
  return new Map(all.map((e) => [e.id, e]));
}

async function idOfKey(pkcs8) {
  return extensionIdFromSpki((await importSigningKey(base64Decode(pkcs8))).spki);
}

// The host permissions a record needs: the CWS hosts, or a self-hosted
// record's update URL host and the host of the build it announced last; and
// the destinations of the redirect that made its last fetch fail for want of
// a permission (record.redirectOrigins, see rememberOrigins). A GitHub
// record's hosts are required ones (manifest host_permissions): only its
// redirect destinations.
function neededOrigins(record) {
  const redirects = record.redirectOrigins || [];
  if (record.source === "customUrl") {
    const latest = record.template && record.releases ? latestFor(record) : null;
    const file = latest && latest.asset ? assetOrigin(latest.asset) : null;
    return [...new Set([...customSourceOrigins(record), ...(file ? [file] : []), ...redirects])];
  }
  if (isForgeSource(record.source)) return forgeNeededOrigins(record);
  if (sourceOf(record) === "github") return githubNeededOrigins(record);
  if (record.source === "cws") {
    const codebase = record.latest && record.latest.codebase ? [originOf(record.latest.codebase)] : [];
    return [...CWS_ORIGINS, ...codebase, ...redirects];
  }
  if (record.source !== "updateUrl") return [];
  return [originOf(record.updateUrl), ...(record.latest && record.latest.codebase ? [originOf(record.latest.codebase)] : []), ...redirects];
}

// Sets record key's redirectOrigins to the origins its last fetch needs, so
// the view asks for those only (needsOrigins): a fetchFrom failure's
// error.neededOrigins (net.js), [] after a fetch that answered. They are
// replaced, never added to, so an origin an earlier redirect needed is not
// asked for once the server stops redirecting there.
function rememberOrigins(key, origins) {
  return updateRepo(key, (r) => ({ ...r, redirectOrigins: origins }));
}

// state of a CWS or update-URL record: "not-offered" (its server offers no
// build to this browser), "unknown" (no successful check yet, or versions
// that do not compare), "not-installed", "update" or "current".
function sourceState(record, ext) {
  if (record.unavailable) return "not-offered";
  if (!record.latest) return "unknown";
  if (!ext) return "not-installed";
  const order = orderOrNull(record.latest.version, ext.version);
  if (order === null) return record.latest.version === ext.version ? "current" : "unknown";
  return order > 0 ? "update" : "current";
}

function orderOrNull(a, b) {
  try {
    return compareVersions(a, b);
  } catch {
    return null; // a version outside the grammar, e.g. "2024-01"
  }
}

// A GitHub record's hosts beyond the required ones: the host of the file its
// template selects in the latest release (GitHub's API names a github.com URL,
// a required host, but nothing checks that) and its last fetch's redirect
// destinations (redirectOrigins).
function githubNeededOrigins(record) {
  const latest = record.template && record.releases ? latestFor(record) : null;
  const file = latest && latest.asset ? assetOrigin(latest.asset) : null;
  return [...new Set([...(file ? [file] : []), ...(record.redirectOrigins || [])])];
}

// A GitLab or Forgejo record's hosts: its instance (API and release pages),
// the host of the file its template selects in the latest release, and its
// last fetch's redirect destinations (redirectOrigins).
function forgeNeededOrigins(record) {
  const latest = record.template && record.releases ? latestFor(record) : null;
  const file = latest && latest.asset ? assetOrigin(latest.asset) : null;
  return [...new Set([...forgeOrigins(record), ...(file ? [file] : []), ...(record.redirectOrigins || [])])];
}

const SOURCE_LABELS = { github: "GitHub", cws: "Chrome Web Store" };
const EDGE_LABEL = "Microsoft Edge Add-ons";
// "GitHub", "Chrome Web Store", "Microsoft Edge Add-ons" or the update URL's host.
const sourceLabelOf = (record) => {
  const source = sourceOf(record);
  if (source === "customUrl") return new URL(record.url).host;
  if (isForgeSource(source)) return forgeLabel(record);
  if (source === "updateUrl" && record.updateUrl === EDGE_UPDATE_URL) return EDGE_LABEL;
  return SOURCE_LABELS[source] || new URL(record.updateUrl).host;
};

// [{ key, record, latest, ext, state, hasKey, pendingInstall, source, title,
//   sourceLabel, sourceUrl, needsOrigins }] for the UI and the badge.
// state: updateState's states for GitHub records, sourceState's for the
// others, or "identity-change" while record.identityChange waits for
// confirmIdentityChange, or "not-applied" instead of "update" or
// "not-installed" while a hand-off of the latest build is pending after its
// prompt: the browser has not applied it yet, and whether it will is not known
// (see the hand-off entries); it still offers the install.
// pendingInstall: { version, tag, promptAt, noPrompt } of the newest pending hand-off
// (promptOrder: the newest prompt), or null; a prompted hand-off of the
// build the browser runs (record.installed) is none; promptAt is when its "Add
// extension?" prompt appeared (its download completed), null while it is
// still downloading; noPrompt: no "Add extension?" prompt held its download
// (readPromptHold), while no later hand-off of the record is in flight (its
// prompt may be open now).
// source: "github" | "gitlab" | "forgejo" | "cws" | "updateUrl"; GitLab and
// Forgejo records are release records as GitHub's (state, latest, canInstall,
// pendingInstall by tag); latest: latestFor(record) for
// release records, record.latest ({ version, codebase, size, hash } or null) for the
// others; title: the best known name; sourceLabel: "GitHub", "GitLab",
// "Codeberg", "Chrome Web Store", "Microsoft Edge Add-ons" or the update
// URL's or forge instance's host; sourceUrl: the repo or project page, the
// store page (CWS, Edge Add-ons) or the update URL; repoName: "owner/repo" or
// the forge project's path for release records, else null;
// needsOrigins: the host permissions (origin patterns) the record needs and
// the extension does not hold yet, [] when all are granted;
// canInstall: a downloadable build exists (GitHub: latest has an asset; CWS
// and update URL: latest has a codebase and the server offers a build; false
// after a self-hosted "noupdate", whose latest has codebase null). It says
// nothing about an identity change (state) or missing permissions.
// hold: null, or why an update is held back (hold.js updateHold): then state
// is "paused" (record.paused) or "waiting" ({ kind: "waiting", until }: younger
// than the minimum release age) instead of "update"; a held update counts
// nowhere as an update (badge, popup, Update all, the Updates section).
// notes: the release notes (releaseNotes text) of a release record's latest
// release, from record.latestNotes when it is of that release, else null.
// securityReport: the scan report of the build the browser runs, or null when
// that build is not known or was not scanned (runningReport).
// access: the access the installed extension holds (installedAccess), or null
// when it is not installed.
// The array also carries installBlocked: environment()'s installBlocked.
export async function trackedView() {
  await ready();
  const [records, exts, keys, installs, { installBlocked = null, runningCrx = {} }, { minReleaseAgeDays }, securityReports] = await Promise.all([
    listRepos(), installedExtensions(), listSigningKeys(), listInstalls(), chrome.storage.local.get(["installBlocked", "runningCrx"]), getSettings(), listSecurityReports(),
  ]);
  const now = Date.now();
  const views = await Promise.all(records.map(async (record) => {
    const key = repoKey(record);
    const source = sourceOf(record);
    const github = source === "github";
    const forge = isForgeSource(source);
    const custom = source === "customUrl";
    const releases = github || forge || custom;
    const edge = source === "updateUrl" && record.updateUrl === EDGE_UPDATE_URL;
    const latest = releases ? latestFor(record) : record.latest;
    const ext = (record.extensionId && exts.get(record.extensionId)) || null;
    let state = record.identityChange ? "identity-change" : releases ? updateState({ latest, installed: record.installed, trackRolling: !!record.trackRolling }, ext) : sourceState(record, ext);
    // After a browser start that may have applied another build of the running
    // version (buildUnknown), record.installed is only the last build
    // confirmed, no evidence of the running one: the latest is then current
    // only when its release is older than that confirmed release of the
    // running version (tag with tag, as updateState; a tag says nothing
    // against a manifest version).
    const unknownBuild = !!ext && buildUnknown(runningCrx[record.extensionId], ext);
    if (unknownBuild && state === "current" && releases) {
      const mine = record.installed && sameVersion(record.installed.version, ext.version) && record.installed.tag
        ? versionFromTag(record.installed.tag) : null;
      const v = versionFromTag(latest.tag);
      if (!(v && mine && orderOrNull(v, mine) < 0)) state = "update";
    }
    // A prompted hand-off of the build the browser runs has nothing left to
    // apply, whatever its prompt's answer: no pending install. That is its very
    // CRX (runsItsCrx) of the release record.installed names (another
    // release's hand-off of the same bytes stays Not applied yet until
    // evidence names that release, so the card never offers it as an
    // update), or the asset digest record.installed names, at the version the
    // browser reports (a tag alone names no build), unless the build it runs
    // is unknown (buildUnknown). Its entry stays until the
    // browser's evidence or a browser start ends it (its prompt may still be
    // open, or it was handed off after that evidence).
    const sameRelease = (i) => !!record.installed && (i.installed.tag ?? null) === (record.installed.tag ?? null);
    const runsBuild = (i) => i.downloadDone && ((sameRelease(i) && runsItsCrx(i, runningCrx[i.extensionId], ext))
      || (!unknownBuild && !!ext && sameVersion(ext.version, i.version) && i.installed.digest != null && isBuild(i.installed, record.installed)));
    const open = installs
      .filter((i) => i.repoKey === key && i.extensionId === record.extensionId && !i.confirmedAt && i.version && !runsBuild(i))
      .sort(promptOrder);
    const pending = open[0] || null;
    const pendingInstall = pending
      ? { version: pending.version, tag: pending.installed && pending.installed.tag, promptAt: pending.downloadDone ? promptTime(pending) : null,
        noPrompt: !!pending.noPrompt && !open.some((i) => !i.downloadDone) }
      : null;
    // The hold comes first: a pending hand-off of an update that is held now
    // (paused, or too young since) is not offered again; pendingInstall still explains it.
    const hold = state === "update"
      ? updateHold({ paused: !!record.paused, since: holdSince(record, latest, releases), minAgeDays: minReleaseAgeDays, now })
      : null;
    if (hold) state = hold.kind;
    if ((state === "update" || state === "not-installed") && open.some((i) => i.downloadDone && isLatestBuild(i.installed, latest, releases))) state = "not-applied";
    return {
      key, record, latest, ext, state, hold,
      notes: releases && latest && record.latestNotes && record.latestNotes.tag === latest.tag ? record.latestNotes.text : null,
      tags: Array.isArray(record.tags) ? record.tags : [],
      access: ext ? installedAccess(record, ext).access : null,
      hasKey: key in keys,
      pendingInstall,
      source,
      title: github ? (ext ? ext.name : record.repo) : forge ? (ext ? ext.name : forgeName(record)) : custom ? (ext ? ext.name : record.name || new URL(record.url).hostname) : (ext && ext.name) || record.name || record.id,
      sourceLabel: sourceLabelOf(record),
      repoName: github ? `${record.owner}/${record.repo}` : forge ? record.path : custom ? record.url : null,
      sourceUrl: github ? `https://github.com/${record.owner}/${record.repo}`
        : forge ? forgeWebUrl(record)
        : custom ? record.url
        : source === "cws" ? `https://chromewebstore.google.com/detail/${record.id}`
        : edge ? `https://microsoftedge.microsoft.com/addons/detail/${record.id}` : record.updateUrl,
      needsOrigins: await missingOriginsOf(neededOrigins(record)),
      canInstall: releases ? !!(latest && latest.asset) : !record.unavailable && !!(latest && latest.codebase),
      securityReport: runningReport(securityReports, runningCrx, ext),
    };
  }));
  views.installBlocked = installBlocked;
  return views;
}

// When the minimum release age of latest starts (ms), or null when not known:
// a release's publish date (GitHub, GitLab, Forgejo; null when the forge
// gave none: then nothing is held; a custom source that gives none: when a
// check first saw that build, firstSeenAt); for the other sources when a check first
// found that version (record.latestSeen). A record from before latestSeen
// (or whose latestSeen names another version) counts from its last check,
// which is never earlier than the first sighting, so the wait is never short.
function holdSince(record, latest, releases) {
  if (releases) return latest.release.publishedAt ? Date.parse(latest.release.publishedAt) : latest.release.firstSeenAt ?? null;
  const seen = record.latestSeen;
  if (seen && sameVersion(seen.version, latest.version)) return seen.at;
  return Number.isFinite(record.checkedAt) ? record.checkedAt : null;
}

// Throws when an install of record key's newest build (no release chosen)
// would hand off an update that is held back (trackedView's hold), decided
// inside the operation so a pause or setting queued before it counts.
async function refuseHeld(key) {
  const v = (await trackedView()).find((x) => x.key === key);
  if (!v || !v.hold) return;
  const version = v.latest && (v.latest.tag || v.latest.version);
  const e = v.hold.kind === "paused" ? new Error(`install ${key}: updates are paused`)
    : new Error(`install ${key}: ${version} is held back until ${new Date(v.hold.until).toISOString()} (minimum release age)`);
  e.held = true; // installUpdate: nothing to update (any more)
  throw e;
}

// ---- Browser environment ----

// The browser's full version ("158.0.8127.100"): the Chromium (or Google
// Chrome) brand of navigator.userAgentData's fullVersionList, else the user
// agent's Chrome/<version> (which user-agent reduction may shorten to x.0.0.0).
export async function browserVersion() {
  const uad = navigator.userAgentData;
  if (uad && typeof uad.getHighEntropyValues === "function") {
    const { fullVersionList = [] } = await uad.getHighEntropyValues(["fullVersionList"]);
    const brand = fullVersionList.find((b) => b.brand === "Chromium") || fullVersionList.find((b) => b.brand === "Google Chrome");
    if (brand && /^\d+(\.\d+){3}$/.test(brand.version)) return brand.version;
  }
  const ua = String(navigator.userAgent || "");
  const m = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(ua);
  if (!m) throw new Error(`read browser version: no Chrome/<version> in the user agent ${JSON.stringify(ua)}`);
  return m[1];
}

async function platformOf() {
  if (/Android/.test(String(navigator.userAgent || ""))) return "android";
  return (await chrome.runtime.getPlatformInfo()).os === "android" ? "android" : "desktop";
}

// True on desktop browsers other than Titanium: an off-store CRX installs
// there only with chrome://flags/#extension-mime-request-handling set to
// "Always prompt for install" (ungoogled-chromium's flag).
async function installNeedsFlag() {
  return (await platformOf()) === "desktop" && !(await installedExtensions()).has(TITANIUM_HELPER_ID);
}

// { platform: "android" | "desktop", browserVersion, installNeedsFlag,
//   installBlocked: { at, hint: "flag", extensionId } | null }.
// installBlocked: a desktop hand-off whose download completed within
// INSTALL_REFUSED_MS of the browser naming its file: no "Add extension?"
// prompt held it (or it was answered at once), so the flag may not be set to
// "Always prompt for install" (readPromptHold). Retracted by any later
// evidence that an install worked (an install event of that extension, or any
// install resolved by the browser's evidence), by a later download a prompt
// held, or by dismissInstallBlocked.
export async function environment() {
  await ready();
  const [platform, version, needsFlag, { installBlocked = null }] = await Promise.all([
    platformOf(), browserVersion(), installNeedsFlag(), chrome.storage.local.get("installBlocked"),
  ]);
  return { platform, browserVersion: version, installNeedsFlag: needsFlag, installBlocked };
}

// Forgets view.installBlocked (the UI's banner was dismissed).
export const dismissInstallBlocked = operation(() => withStateLock(() => chrome.storage.local.remove("installBlocked")));

// ---- Installed extensions ----

const BROWSER_INSTALL_TYPES = new Set(["admin", "sideload", "other"]);

// kind of an installed extension: "tracked" (trackedKey is the record that
// follows it), "browser" (installed by policy, another program or the
// browser, or Titanium's helper), "cws" (updates from the CWS), "selfUpdating"
// (another update URL) or "unmanaged" (no update URL).
function installedKind(ext, trackedKey) {
  if (trackedKey) return "tracked";
  if (BROWSER_INSTALL_TYPES.has(ext.installType) || ext.id === TITANIUM_HELPER_ID) return "browser";
  if (ext.updateUrl && isCwsUpdateUrl(ext.updateUrl)) return "cws";
  return ext.updateUrl ? "selfUpdating" : "unmanaged";
}

const isHttpsUrl = (url) => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

// How an untracked extension of kind can be tracked: "cws", "updateUrl"
// (an https update URL), "github" (linked to a repo) or null.
function canTrackOf(ext, kind) {
  if (kind === "cws") return "cws";
  if (kind === "selfUpdating") return isHttpsUrl(ext.updateUrl) ? "updateUrl" : "github";
  return kind === "unmanaged" ? "github" : null;
}

// Which record follows each extension: Map(extension ID -> record key).
const trackedByOf = (records) => new Map(records.filter((r) => r.extensionId).map((r) => [r.extensionId, repoKey(r)]));

// How installed extension ext stands with the stored records (trackedByOf's):
// the part of its installedOverview entry that canBulkTrack reads, and its kind.
function trackingOf(ext, trackedBy) {
  const trackedKey = trackedBy.get(ext.id) || null;
  const kind = installedKind(ext, trackedKey);
  return { id: ext.id, kind, trackedKey, canTrack: canTrackOf(ext, kind) };
}

// True when trackAllUnmanaged tracks x (an installedOverview entry): not
// tracked yet, with an update server of its own (the CWS or an https update
// URL), and not Extainium itself. The list offers these, and the operation
// checks the selected ones again with the same rule.
export function canBulkTrack(x) {
  return x.id !== chrome.runtime.id && !x.trackedKey && (x.canTrack === "cws" || x.canTrack === "updateUrl");
}

// The largest icon chrome.management lists, or null.
const bestIcon = (ext) => [...(ext.icons || [])].sort((a, b) => b.size - a.size)[0]?.url || null;

// Every installed extension: [{ id, name, version, enabled, icon, installType,
// updateUrl, kind, trackedKey, canTrack, needsOrigins, updateHost }], sorted
// by name. kind: installedKind's; trackedKey: the record that follows it, or
// null; canTrack: canTrackOf's; needsOrigins: the host permissions that
// tracking it needs and the extension does not hold yet (request them before
// trackInstalled); updateHost: the update URL's host, or null.
export async function installedOverview() {
  await ready();
  const [records, all] = await Promise.all([listRepos(), chrome.management.getAll()]);
  const trackedBy = trackedByOf(records);
  const rows = await Promise.all(all.map(async (ext) => {
    const { kind, trackedKey, canTrack } = trackingOf(ext, trackedBy);
    const needed = canTrack === "cws" ? CWS_ORIGINS : canTrack === "updateUrl" ? [originOf(ext.updateUrl)] : [];
    let updateHost = null;
    try {
      updateHost = ext.updateUrl ? new URL(ext.updateUrl).host : null;
    } catch {
      updateHost = null; // not a URL: shown without a host
    }
    return {
      id: ext.id, name: ext.name, version: ext.version, enabled: ext.enabled, icon: bestIcon(ext),
      installType: ext.installType || null, updateUrl: ext.updateUrl || null,
      mayDisable: ext.mayDisable !== false,
      disabledReason: ext.disabledReason || null,
      optionsUrl: ext.optionsUrl || null,
      homepageUrl: ext.homepageUrl || null,
      kind, trackedKey, canTrack, needsOrigins: await missingOriginsOf(needed), updateHost,
    };
  }));
  return rows.sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.id.localeCompare(b.id));
}

// True when installed ({ tag, digest, version } of a hand-off) is the latest
// build: a release record's (GitHub, GitLab, Forgejo) by tag, and by digest
// when both are known; the other sources by version.
function isLatestBuild(installed, latest, releases) {
  if (!latest || !installed) return false;
  if (!releases) return sameVersion(installed.version, latest.version);
  if (installed.tag !== latest.tag) return false;
  const digest = latest.asset && latest.asset.digest;
  return !digest || !installed.digest || installed.digest === digest;
}

// The state of the hand-off token returned (installFile's token): "confirmed"
// (by the browser's evidence, or pending while the browser runs its very CRX:
// runsItsCrx), "pending" (not applied yet, whatever happened
// at the prompt), "no-prompt" (pending, and no prompt held its download:
// readPromptHold's noPrompt) or null once the
// entry is gone or ended (resolved together with another build of its
// version, or ruled out, see the hand-off entries).
export async function handOffState(token) {
  await ready();
  const e = await getInstall(token);
  if (!e) return null;
  if (e.confirmedAt) return "confirmed";
  if (!e.version) return null;
  if (await runsCrxNow(e)) return "confirmed";
  return e.noPrompt ? "no-prompt" : "pending";
}

// The badge background: the UI accent, --accent in style.css (light scheme,
// oklch(0.5 0.19 259)) as sRGB hex, the only form setBadgeBackgroundColor takes.
export const BADGE_COLOR = "#055bcc";

// Alarm at the end of the soonest minimum-release-age wait (just after it),
// so the badge counts that update then (background.js calls refreshBadge).
export const HOLD_ALARM = "hold-ends";

// Refreshes run one at a time across contexts (Web Lock BADGE_LOCK, never
// held while taking another lock: ready() runs first), so a refresh that read
// an older view cannot overwrite the badge or alarm of a newer one.
const BADGE_LOCK = "extainium-badge";

export async function refreshBadge() {
  await ready();
  return navigator.locks.request(BADGE_LOCK, refreshBadgeLocked);
}

async function refreshBadgeLocked() {
  const view = await trackedView();
  const n = view.filter((v) => v.state === "update").length;
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await chrome.action.setBadgeText({ text: n ? String(n) : "" });
  const ends = view.filter((v) => v.state === "waiting").map((v) => v.hold.until);
  if (ends.length) await chrome.alarms.create(HOLD_ALARM, { when: Math.min(...ends) + 1000 });
  return n;
}

// True when releases hold what the record needs: a release its template
// selects, or, before an asset is chosen, a release with a .crx/.zip asset.
function hasEligible(record, releases) {
  if (record.template) return selectRelease(releases, record.template, record.includePrereleases) !== null;
  return releases.some((r) => (record.includePrereleases || !r.prerelease) && r.assets.some((a) => isPackageAsset(a.name)));
}

// The page cache of the last check as fetchReleases expects it. A cache from
// before releases carried updatedAt is not reused, so the next full check
// stores it and the feed can stand in for the API again.
// Nor is a cache without the notes of the release the record selects
// (record.latestNotes: older records, a selection that moved to a cached
// page), so the release bodies are read again once.
function cachedPages(record) {
  if (!record.pages || !record.releases || record.releases.some((r) => !r.updatedAt)) return null;
  const latest = latestFor(record);
  if (latest && !(record.latestNotes && record.latestNotes.tag === latest.tag)) return null;
  let at = 0;
  return record.pages.map(({ count, ...p }) => {
    const releases = record.releases.slice(at, at + count);
    at += count;
    return { ...p, releases };
  });
}

// The releases.atom of owner/repo: { entries, needed }. entries: null when the
// feed is unavailable or not understood (any failure: the check then uses the
// API); needed: the origins its failed fetch names (a redirect to a host
// without a permission), which the check remembers with the API's.
async function readFeed(record) {
  try {
    return { entries: await fetchReleaseFeed(record.owner, record.repo), needed: [] };
  } catch (e) {
    return { entries: null, needed: e.neededOrigins || [] };
  }
}

const criteriaOf = (r) => ({ template: r.template, includePrereleases: r.includePrereleases });
const sameCriteria = (a, b) => !!a && !!b && a.template === b.template && a.includePrereleases === b.includePrereleases;
// A full API check is due at least this often, whatever the feed shows.
export const FULL_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// The stored form of a feed: every entry's id and updated time, in feed order.
const feedSnapshot = (feed) => ({ entries: feed.map((e) => [e.id, e.updated]) });
const sameSnapshot = (a, b) => !!a && !!b && Array.isArray(a.entries) && JSON.stringify(a.entries) === JSON.stringify(b.entries);
// The tag of a feed entry: GitHub's ids are tag:github.com,2008:Repository/<repo id>/<tag>.
const feedTag = (id) => (/^tag:github\.com,2008:Repository\/\d+\/(.+)$/.exec(id) || [])[1] ?? null;

// True when the feed shows that the API would select what the cache selects:
// the feed is exactly the one the last full check saw (every entry's id and
// updated time; any added, removed or changed entry needs the API), and the
// release selected last time is in it with the updated time the API reported
// for it. Also requires a cache, unchanged selection criteria and a full check
// within FULL_CHECK_MAX_AGE_MS. (The feed holds only the newest 10 releases
// and tags; a selected release outside it always needs the API.)
function feedCovers(record, feed, now) {
  if (!feed || !record.feed || !record.releases || !record.pages) return false;
  if (!sameCriteria(record.checkedCriteria, criteriaOf(record))) return false;
  if (!(now - record.fullCheckAt < FULL_CHECK_MAX_AGE_MS)) return false;
  const latest = latestFor(record);
  if (!latest) return false;
  // Notes of the selected release missing (an older record): the API reads them.
  if (!(record.latestNotes && record.latestNotes.tag === latest.tag)) return false;
  const entry = feed.find((e) => feedTag(e.id) === latest.tag);
  const updated = Date.parse(latest.release.updatedAt);
  if (!entry || Number.isNaN(updated) || Date.parse(entry.updated) !== updated) return false;
  return sameSnapshot(feedSnapshot(feed), record.feed);
}

// Checks a repo for new releases. The releases API (rate-limited) is called
// unless the repo's releases.atom feed (not rate-limited) covers the release
// selected last time (feedCovers). The feed is read before the API, so a
// release published in between shows as a newer entry next time. As a forge
// check, redirectOrigins become the origins this check's fetches name: the
// feed's (a redirect to a host without a permission; the API is read then)
// and, when the API fails, its error's ([] for any failure after an answer).
export const checkRepo = operation(checkRepoNow);

async function checkRepoNow(key) {
  const record = await getRepo(key);
  if (record.source === "customUrl") return checkCustomNow(key, record);
  if (isForgeSource(record.source)) return checkForgeNow(key, record);
  if (sourceOf(record) !== "github") {
    const error = (await checkSourcesNow([record])).get(key);
    if (error) throw error;
    return getRepo(key);
  }
  const { githubToken } = await getSettings();
  const checkedAt = Date.now();
  const { entries: feed, needed: feedNeeds } = await readFeed(record);
  if (feedCovers(record, feed, checkedAt)) return patchRepo(key, { error: null, checkedAt, redirectOrigins: feedNeeds });
  let res;
  try {
    res = await fetchReleases(record.owner, record.repo, {
      token: githubToken,
      cache: cachedPages(record),
      enough: (releases) => hasEligible(record, releases),
    });
  } catch (e) {
    await patchRepo(key, { error: e.message, checkedAt });
    await rememberOrigins(key, [...new Set([...feedNeeds, ...(e.neededOrigins || [])])]);
    throw e;
  }
  if (res.rate) await chrome.storage.local.set({ rateLimit: res.rate });
  return patchReleaseRecord(key, {
    latestNotes: notesOf(record, res.releases),
    releases: res.releases.map(({ notes, ...r }) => r),
    pages: res.pages.map(({ releases, ...p }) => ({ ...p, count: releases.length })),
    feed: feed && feedSnapshot(feed),
    checkedCriteria: criteriaOf(record),
    fullCheckAt: checkedAt,
    redirectOrigins: feedNeeds,
    error: null,
    checkedAt,
  });
}

// The latestNotes to store after a full check that read releases: the notes
// of the release latestFor selects, from a freshly read page (whose releases
// carry notes); a release from a page reused on 304 keeps the stored notes
// when they are of that release. null when nothing is selected or known.
// Before a file is chosen (no template) nothing is selected: the notes of the
// release the Add preview offers files of (previewReleaseOf) are kept, the
// one a chosen file usually selects; relink reads them again otherwise.
function notesOf(record, releases) {
  const latest = latestFor({ ...record, releases });
  const release = latest ? latest.release : !record.template ? previewReleaseOf(releases) : null;
  if (!release) return null;
  if (Object.hasOwn(release, "notes")) return { tag: release.tag, text: release.notes };
  return record.latestNotes && record.latestNotes.tag === release.tag ? record.latestNotes : null;
}

// A failed permission check does not replace the last fetch's redirect origins.
function missingHostError(missing, prefix = "") {
  return Object.assign(new Error(`${prefix}no host permission for ${missing.join(", ")}`), {
    neededOrigins: missing, beforeFetch: true,
  });
}

// Checks a GitLab or Forgejo record: reads its release pages up to the first
// that holds what it needs (hasEligible), as a GitHub check does, without
// GitHub's feed and ETag cache (one API request per page, anonymous). Needs
// the host permission of its instance (forgeOrigins). Stores the releases or
// the error; the origins a failed fetch names (a redirect without a host
// permission) replace redirectOrigins, [] after an answer.
async function checkForgeNow(key, record) {
  const checkedAt = Date.now();
  const { forgeTokens = {} } = await getSettings();
  const token = forgeTokens[record.host] || "";
  let res;
  try {
    const missing = await missingOriginsOf(forgeOrigins(record));
    if (missing.length) throw missingHostError(missing, `check ${key}: `);
    res = await fetchForgeReleases(record, { enough: (releases) => hasEligible(record, releases), maxPages: MAX_RELEASE_PAGES, token });
  } catch (e) {
    await patchRepo(key, { error: e.message, checkedAt });
    if (!e.beforeFetch && e.neededOrigins) await rememberOrigins(key, e.neededOrigins);
    throw e;
  }
  return patchReleaseRecord(key, {
    // As a GitHub check: only the selected release's notes are kept (notesOf).
    latestNotes: notesOf(record, res.releases),
    releases: res.releases.map(({ notes, ...r }) => r),
    pages: res.pages.map(({ releases, ...p }) => ({ ...p, count: releases.length })),
    redirectOrigins: [],
    error: null,
    checkedAt,
  });
}

// The file name template of a custom record after a check announced release:
// its own while it selects the announced file, else one derived from that
// file's name. A custom source announces exactly one file, so a new name
// (another version scheme, a build hash) is a new name of the same file.
function customTemplate(record, release) {
  if (record.template && matchAssets(release, record.template).length) return record.template;
  return deriveTemplate(release.assets[0].name, release.tag);
}

// When a check at time now first saw the build release names (tag and
// digest): the stored sighting while the last check found that build, else now.
function customFirstSeen(record, release, now) {
  const last = record.releases && record.releases[0];
  const same = last && last.tag === release.tag && last.assets[0].digest === release.assets[0].digest;
  return same && Number.isFinite(last.firstSeenAt) ? last.firstSeenAt : now;
}

// Checks a custom source: stores the one release it announces, with
// firstSeenAt (ms, customFirstSeen), and the template that selects its file;
// or the error, as a forge check does.
async function checkCustomNow(key, record) {
  const checkedAt = Date.now();
  let res;
  let template;
  try {
    const missing = await missingOriginsOf(customSourceOrigins(record));
    if (missing.length) throw Object.assign(new Error(`check ${key}: no host permission for ${missing.join(", ")}`), { neededOrigins: missing });
    res = await checkCustomSource(record);
    template = customTemplate(record, res.releases[0]);
  } catch (e) {
    await patchRepo(key, { error: e.message, checkedAt });
    if (e.neededOrigins) await rememberOrigins(key, e.neededOrigins);
    throw e;
  }
  const seenAt = Date.now(); // when the answer arrived, not when the check started
  return patchReleaseRecord(key, {
    latestNotes: notesOf({ ...record, template }, res.releases),
    releases: res.releases.map(({ notes, ...r }) => ({ ...r, firstSeenAt: customFirstSeen(record, r, seenAt) })),
    template,
    redirectOrigins: [],
    error: null,
    checkedAt,
  });
}

// A release file of record key (asset: { name, url, ... }; head: the first
// 64 KiB), through fetchFrom: GitHub's with downloadAsset / downloadAssetHead
// (fetchFrom refuses a file URL that is not https or whose host has no
// permission, naming it, before any request); a forge record's first asking for no host
// the extension lacks: without the file host's permission it throws naming it
// (error.neededOrigins) and remembers it (redirectOrigins). Both remember the
// origins a failed fetch names, [] after an answer, so the card asks for them.
// A forge record's token goes only to files on its own instance (downloadForgeAsset).
async function assetBytes(key, record, asset, { head = false } = {}) {
  if (!isForgeSource(record.source) && record.source !== "customUrl") {
    return rememberingOrigins(key, () => (head ? downloadAssetHead(asset) : downloadAsset(asset)));
  }
  const { forgeTokens = {} } = await getSettings();
  const token = isForgeSource(record.source) ? (forgeTokens[record.host] || "") : "";
  const origin = assetOrigin(asset);
  const missing = origin ? await missingOriginsOf([origin]) : [];
  if (missing.length) {
    await rememberOrigins(key, missing);
    throw Object.assign(new Error(`download ${asset.name}: no host permission for ${missing.join(", ")}`), { neededOrigins: missing });
  }
  return rememberingOrigins(key, () => downloadForgeAsset(asset, { head, source: record.source, host: record.host, token }));
}

// download()'s bytes; record key's redirectOrigins become the origins its
// failure names (error.neededOrigins), [] after an answer.
async function rememberingOrigins(key, download) {
  try {
    const bytes = await download();
    await rememberOrigins(key, []); // the fetch answered: no redirect needs a host now
    return bytes;
  } catch (e) {
    await rememberOrigins(key, e.neededOrigins || []);
    throw e;
  }
}

// Checks every repo; one failure does not stop the others. Returns { updates,
// errors }. Stores lastCheck { at, updates }; the errors stay on the records
// (record.error), from which the UI counts them (ui-logic.js checkErrorCount).
export const checkAll = operation(checkAllNow);

async function checkAllNow() {
  const errors = [];
  const records = await listRepos();
  for (const r of records.filter((x) => isReleaseSource(x.source))) {
    try {
      await checkRepoNow(repoKey(r));
    } catch (e) {
      errors.push(e.message);
    }
  }
  for (const error of (await checkSourcesNow(records.filter((x) => !isReleaseSource(x.source)))).values()) {
    if (error) errors.push(error.message);
  }
  const updates = await refreshBadge();
  await chrome.storage.local.set({ lastCheck: { at: Date.now(), updates } });
  return { updates, errors };
}

// ---- Checks of CWS and update-URL records ----

const CHECK_FETCH = { credentials: "omit", cache: "no-store" };

// What a successful check found: { latest, unavailable } as a record stores
// them: the newest build, or, after "noupdate", that none is offered.
// installedVersion: the version the request named (v=), for which "noupdate"
// means "up to date"; null when it named 0.0.0.0.
function foundOf(result, installedVersion) {
  if (result.kind === "update") return { latest: result.latest, unavailable: null };
  if (installedVersion) {
    return {
      latest: { version: installedVersion, codebase: null, size: null, hash: null },
      unavailable: result.malware ? { malware: true } : null,
    };
  }
  return { latest: null, unavailable: { malware: result.malware } };
}

// Checks CWS and update-URL records (querySources) and stores each result:
// what was found, or the error. One failure does not stop the others.
// Returns Map(key -> Error or null). Only the message is persisted.
async function checkSourcesNow(records) {
  const results = new Map();
  const checkedAt = Date.now();
  // Each result is stored as it arrives, so a slow server holds back no other record's.
  await querySources(records, async (key, answer) => {
    if (answer.found) {
      // Seen when this answer arrived, not when the check started (a slow server would shorten the wait).
      const seenAt = Date.now();
      await updateRepo(key, (r) => ({
        ...r, ...answer.found, latestSeen: seenOf(r, answer.found.latest, seenAt), error: null, checkedAt, redirectOrigins: [],
      }));
      results.set(key, null);
      return;
    }
    const error = `check ${key}: ${answer.error.message}`;
    results.set(key, Object.assign(new Error(error, { cause: answer.error }), {
      neededOrigins: answer.error.neededOrigins,
    }));
    // An older record's stored version keeps its last successful sighting
    // bound (holdSince), which this failed check must not move.
    await updateRepo(key, (r) => ({ ...r, latestSeen: legacySeen(r, Date.now()), error, checkedAt }));
    // The origins a fetch failure names (error.neededOrigins), or none after
    // an answer, replace the remembered ones; a failure before any fetch leaves them.
    const origins = answer.error.neededOrigins || (answer.fetched ? [] : null);
    if (!answer.error.beforeFetch && origins) await rememberOrigins(key, origins);
  });
  return results;
}

// latestSeen of record r that a failed check stores: unchanged, except that
// an older record without one gets its stored latest as seen at its last check.
function legacySeen(r, now) {
  if (r.latestSeen || !r.latest) return r.latestSeen ?? null;
  return { version: r.latest.version, at: Number.isFinite(r.checkedAt) ? r.checkedAt : now };
}

// The latestSeen of record r after a check found latest at time now: kept
// while latest is the version it names; for an older record without one, the
// version its stored latest already had was seen at its last check
// (r.checkedAt, so the wait is never shorter than the setting); a new version
// is seen now. Without a latest (nothing offered) the last one is kept.
function seenOf(r, latest, now) {
  if (!latest) return r.latestSeen ?? null;
  if (r.latestSeen && sameVersion(r.latestSeen.version, latest.version)) return r.latestSeen;
  if (!r.latestSeen && r.latest && sameVersion(r.latest.version, latest.version) && Number.isFinite(r.checkedAt)) {
    return { version: latest.version, at: r.checkedAt };
  }
  return { version: latest.version, at: now };
}

// Asks the update servers about CWS and update-URL sources (records, or the
// record a preview would add: source, id, updateUrl) and writes nothing: all
// CWS sources in batched requests (cwsCheckBatches), each update-URL source
// with its own request, sending the installed version when there is one. One
// failure does not stop the others. Returns Map(repoKey -> { found } (foundOf)
// or { error, fetched }: the failure, and whether the server answered).
// onResult(key, answer) is awaited for each source as soon as its answer is
// read, before the next request.
// checkSourcesNow and previewAdd both read the servers through this, so a
// preview shows what the first check will store.
async function querySources(records, onResult = async () => {}) {
  const results = new Map();
  const settle = async (key, answer) => {
    results.set(key, answer);
    await onResult(key, answer);
  };
  const fail = (key, error, fetched = false) => settle(key, { error, fetched });
  const cws = records.filter((r) => r.source === "cws");
  if (cws.length) {
    let batches;
    let setupError;
    try {
      const missing = await missingOriginsOf([CWS_ORIGINS[0]]);
      if (missing.length) throw missingHostError(missing);
      batches = cwsCheckBatches(cws.map((r) => r.id), await browserVersion());
    } catch (e) {
      setupError = e;
    }
    if (setupError) {
      // Permission and browser version lookups are shared by all CWS checks.
      for (const r of cws) await fail(repoKey(r), setupError);
    } else {
      for (const batch of batches) {
        let apps = null;
        let batchError = null;
        let fetched = false;
        try {
          const res = await fetchFrom(batch.url, CHECK_FETCH);
          fetched = true;
          apps = parseUpdateManifest(await res.text()).apps;
          const extra = apps.find((a) => !batch.ids.includes(a.appid));
          if (extra) throw new Error(`the update server's answer lists extension ${JSON.stringify(extra.appid)}, which was not asked for`);
        } catch (e) {
          batchError = e;
        }
        for (const id of batch.ids) {
          const key = repoKey({ source: "cws", id });
          try {
            if (batchError) throw batchError;
            const app = apps.find((a) => a.appid === id);
            if (!app) throw new Error("the update server's answer has no entry for this extension");
            await settle(key, { found: foundOf(readUpdatecheck(app, { needHashAndSize: true }), null) });
          } catch (e) {
            await fail(key, e, fetched);
          }
        }
      }
    }
  }
  for (const record of records.filter((r) => r.source === "updateUrl")) {
    const key = repoKey(record);
    let fetched = false;
    try {
      const missing = await missingOriginsOf([originOf(record.updateUrl)]);
      if (missing.length) throw missingHostError(missing);
      const ext = (await installedExtensions()).get(record.id);
      const version = ext ? ext.version : null;
      const url = updateUrlCheckUrl(record.updateUrl, record.id, version || "0.0.0.0");
      const res = await fetchFrom(url, CHECK_FETCH);
      fetched = true;
      const { apps } = parseUpdateManifest(await res.text());
      const app = apps.find((a) => a.appid === record.id);
      // Microsoft's update service answers error-unknownApplication for an ID it does not list.
      if (!app || app.status === "error-unknownApplication") throw new Error(`${new URL(record.updateUrl).host} lists no update for this extension`);
      await settle(key, { found: foundOf(readUpdatecheck(edgeUpdatecheck(app, record.updateUrl)), version) });
    } catch (e) {
      await fail(key, e, fetched);
    }
  }
  return results;
}

// Adds a record and runs its first check. When that fails, the record is
// removed again, unless it still needs host permissions (needsOrigins: a
// missing permission or a redirect to a host without one) and
// keepForPermissions is set: then it stays with its error, so the UI can
// request them in a gesture and check again. The error is thrown in both
// cases, with error.neededOrigins: the host permissions the record still
// needs. The record must not follow an extension another record follows.
async function addSourceRecordNow(record, what, { keepForPermissions = true } = {}) {
  const key = repoKey(record);
  await withStateLock(async () => {
    for (const r of await listRepos()) {
      if (repoKey(r) === key) throw new Error(`${what}: ${key} is already tracked`);
      if (record.extensionId && r.extensionId === record.extensionId) throw new Error(`${what}: extension ${record.extensionId} is already tracked as ${repoKey(r)}`);
    }
    await putRepo(record);
  });
  try {
    await checkRepoNow(key);
  } catch (e) {
    await withStateLock(async () => {
      const r = await findRepo(key);
      e.neededOrigins = r ? await missingOriginsOf(neededOrigins(r)) : [];
      if (r && (!keepForPermissions || !e.neededOrigins.length)) await removeRepoRecord(key);
    });
    await refreshBadge();
    throw e;
  }
  await refreshBadge();
  return key;
}

// The record addRepo creates for a CWS or update-URL input (parseSourceInput's
// result); ext: the installed extension with that ID, or null; hint: the
// input's name hint (sourceNameHint), or null. Its name is the installed
// extension's, else the hint (trackedView shows the installed name first anyway).
function sourceRecordOf(parsed, ext, hint = null) {
  const name = (ext && ext.name) || hint || null;
  return parsed.source === "cws" ? newSourceRecord("cws", parsed.id, { name })
    : newSourceRecord("updateUrl", parsed.id, { updateUrl: parsed.updateUrl, name });
}

// input: owner/repo, a GitHub URL, a GitLab or Codeberg link (or a prefixed
// self-hosted one), a CWS or Edge Add-ons link or an extension ID (parseSourceInput).
// A GitLab or Forgejo project needs its instance's host permission (forgeOrigins).
// A CWS item needs the CWS_ORIGINS host permissions, an Edge item its update
// service's host (the first check fails without them).
// assetChoice: { name, tag } of a release asset of a GitHub repo or forge project (the Add
// preview's choice), or null (any other value, also false, 0 or "", is
// refused before anything is written): the template is derived from it and set in the
// same operation, right after the first check; when that fails, the repo is
// not tracked.
export const addRepo = originOperation(async (input, assetChoice = null) => {
  const parsed = parseSourceInput(input);
  if (parsed.source === "cws" || parsed.source === "updateUrl") {
    if (assetChoice !== null) throw new Error(`add repo: ${input} is not a GitHub repo, so it has no release asset to choose`);
    // Confirmed from the preview: a failure tracks nothing; its neededOrigins
    // let the preview ask for a host that became necessary since.
    const ext = (await installedExtensions()).get(parsed.id) || null;
    return addSourceRecordNow(sourceRecordOf(parsed, ext, sourceNameHint(input)), "add repo", { keepForPermissions: false });
  }
  const fresh = parsed.source === "customUrl"
    ? newCustomSourceRecord(parsed.url, { mode: parsed.mode })
    : isForgeSource(parsed.source) ? newForgeRecord(parsed.source, parsed.host, parsed.path)
    : newRecord(parsed.owner, parsed.repo);
  const key = repoKey(fresh);
  let template = null;
  if (assetChoice !== null) {
    if (typeof assetChoice !== "object" || typeof assetChoice.name !== "string" || typeof assetChoice.tag !== "string") {
      throw new Error(`add repo: the asset choice for ${key} is not { name, tag }: ${JSON.stringify(assetChoice)}`);
    }
    template = deriveTemplate(assetChoice.name, assetChoice.tag);
    validateTemplate(template);
  }
  const hadKey = !!(await getSigningKey(key));
  await withStateLock(async () => {
    if (await findRepo(key)) throw new Error(`add repo: ${key} is already tracked`);
    await putRepo(fresh);
  });
  // The chosen file must still be in its release, and the template must
  // select one file to link, else the add fails as a whole: then a signing
  // key this add generated (for a .zip) goes with the record.
  const choose = async () => {
    const record = await setTemplateNow(key, template);
    const release = (record.releases || []).find((r) => r.tag === assetChoice.tag);
    if (!release || !release.assets.some((a) => a.name === assetChoice.name)) {
      throw new Error(`add repo: release ${assetChoice.tag} of ${key} has no file ${JSON.stringify(assetChoice.name)}`);
    }
    const latest = latestFor(record);
    if (!latest || !latest.asset || !record.extensionId) {
      throw new Error(`add repo: the file name template ${template} of ${key} does not select exactly one file to install`);
    }
  };
  await checkNewRepo(key, hadKey ? null : () => removeSigningKey(key), template && choose);
  return key;
});

// Newest stable release with a package asset, else the newest stable release
// with any asset, else null: the release the Add preview offers assets of
// (as the asset picker does for a record without pre-releases).
function previewReleaseOf(releases) {
  const stable = releases
    .filter((r) => !r.prerelease)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  return stable.find((r) => r.assets.some((a) => isPackageAsset(a.name)))
    || stable.find((r) => r.assets.length)
    || null;
}

// What addRepo(input) would track, looked up without writing any state (it
// is not an operation and takes no lock). Returns one of:
// - { kind: "existing", key }: the repo, or a record of the extension ID, is tracked already;
// - { kind: "source", key, source: "cws" | "updateUrl", id, sourceLabel,
//   name (only when not installed and the link names it: sourceNameHint's
//   display hint, the record's name once added),
//   installed: { name, version, icon } | null, needsOrigins, latest: {
//   version, size } | null, unavailable: { malware } | null, state }: the
//   update server's answer read as the first check reads it (querySources);
//   state: trackedView's state for it. needsOrigins: the host permissions to
//   request first (the update host, or a redirect's destination), [] once
//   the server was asked; while not empty, nothing was asked, and latest and
//   unavailable are null;
// - { kind: "github", key, owner, repo, needsOrigins, release: { tag,
//   publishedAt, htmlUrl, prerelease, assets: [{ name, size, package }] } |
//   null } (previewReleaseOf); needsOrigins: a redirect's destination without
//   a permission, then release is null; else [];
// - { kind: "forge", key, source: "gitlab" | "forgejo", host, path, title,
//   sourceLabel, sourceUrl, needsOrigins, release (as for GitHub) }: a
//   GitLab or Forgejo project; needsOrigins: the host permissions to request
//   first (its instance, or a redirect's destination); while not empty,
//   nothing was asked and release is null;
// - { kind: "customUrl", key, url, mode, title (the host), sourceLabel,
//   sourceUrl, needsOrigins, release (as for GitHub) }: a custom source;
//   needsOrigins as for a forge project.
// Other failures throw "preview <key>: <cause>".
export async function previewAdd(input) {
  await ready();
  const parsed = parseSourceInput(input);
  const records = await listRepos();
  if (parsed.source === "github") {
    const { owner, repo } = parsed;
    const key = repoKey({ owner, repo });
    if (records.some((r) => repoKey(r) === key)) return { kind: "existing", key };
    const { githubToken } = await getSettings();
    let res;
    try {
      res = await fetchReleases(owner, repo, { token: githubToken, enough: (releases) => releases.some((r) => !r.prerelease && r.assets.some((a) => isPackageAsset(a.name))) });
    } catch (e) {
      // A redirect to a host without a permission: the preview asks for it, as a forge preview does.
      if (e.neededOrigins && e.neededOrigins.length) return { kind: "github", key, owner, repo, needsOrigins: e.neededOrigins, release: null };
      throw e;
    }
    const release = previewReleaseOf(res.releases);
    return {
      kind: "github", key, owner, repo, needsOrigins: [],
      release: release && {
        tag: release.tag, publishedAt: release.publishedAt, htmlUrl: release.htmlUrl, prerelease: release.prerelease,
        assets: release.assets.map((a) => ({ name: a.name, size: a.size, package: isPackageAsset(a.name) })),
      },
    };
  }
  if (isForgeSource(parsed.source)) return previewForge(parsed, records);
  if (parsed.source === "customUrl") {
    const record = newCustomSourceRecord(parsed.url, { mode: parsed.mode });
    const key = repoKey(record);
    if (records.some((r) => repoKey(r) === key)) return { kind: "existing", key };
    const origins = customSourceOrigins(record);
    const preview = { kind: "customUrl", key, url: parsed.url, mode: parsed.mode, title: new URL(parsed.url).hostname, sourceLabel: new URL(parsed.url).host, sourceUrl: parsed.url, needsOrigins: await missingOriginsOf(origins), release: null };
    if (preview.needsOrigins.length) return preview;
    let res;
    try {
      res = await checkCustomSource(record);
    } catch (e) {
      // A redirect to a host without a permission: the preview asks for it.
      if (e.neededOrigins && e.neededOrigins.length) return { ...preview, needsOrigins: e.neededOrigins };
      throw e;
    }
    const release = previewReleaseOf(res.releases);
    return { ...preview, release: release && { tag: release.tag, publishedAt: release.publishedAt, htmlUrl: release.htmlUrl, prerelease: false, assets: release.assets.map((a) => ({ name: a.name, size: a.size, package: isPackageAsset(a.name) })) } };
  }
  const ext = (await installedExtensions()).get(parsed.id) || null;
  const hint = ext ? null : sourceNameHint(input);
  const record = sourceRecordOf(parsed, ext, hint);
  const key = repoKey(record);
  const found = records.find((r) => repoKey(r) === key || r.extensionId === parsed.id);
  if (found) return { kind: "existing", key: repoKey(found) };
  const preview = {
    kind: "source", key, source: record.source, id: record.id, sourceLabel: sourceLabelOf(record), ...(hint ? { name: hint } : {}),
    installed: ext ? { name: ext.name, version: ext.version, icon: bestIcon(ext) } : null,
    needsOrigins: await missingOriginsOf(neededOrigins(record)),
    latest: null, unavailable: null, state: sourceState(record, ext),
  };
  if (preview.needsOrigins.length) return preview;
  const answer = (await querySources([record])).get(key);
  if (answer.error && answer.error.neededOrigins && answer.error.neededOrigins.length) {
    return { ...preview, needsOrigins: answer.error.neededOrigins };
  }
  if (answer.error) throw new Error(`preview ${key}: ${answer.error.message}`);
  const { latest, unavailable } = answer.found;
  return {
    ...preview,
    latest: latest && { version: latest.version, size: latest.size ?? null },
    unavailable: unavailable && { malware: !!unavailable.malware },
    state: sourceState(answer.found, ext),
  };
}

// previewAdd of a GitLab or Forgejo project (parseForgeInput's result): the
// release list read as its first check reads it (fetchForgeReleases).
async function previewForge(parsed, records) {
  const record = newForgeRecord(parsed.source, parsed.host, parsed.path);
  const key = repoKey(record);
  if (records.some((r) => repoKey(r) === key)) return { kind: "existing", key };
  const preview = {
    kind: "forge", key, source: record.source, host: record.host, path: record.path,
    title: forgeName(record), sourceLabel: sourceLabelOf(record), sourceUrl: forgeWebUrl(record),
    needsOrigins: await missingOriginsOf(forgeOrigins(record)), release: null,
  };
  if (preview.needsOrigins.length) return preview;
  const { forgeTokens = {} } = await getSettings();
  const token = forgeTokens[parsed.host] || "";
  let res;
  try {
    res = await fetchForgeReleases(record, { enough: (releases) => releases.some((r) => !r.prerelease && r.assets.some((a) => isPackageAsset(a.name))), token });
  } catch (e) {
    if (e.neededOrigins && e.neededOrigins.length) return { ...preview, needsOrigins: e.neededOrigins };
    throw e;
  }
  const release = previewReleaseOf(res.releases);
  return {
    ...preview,
    release: release && {
      tag: release.tag, publishedAt: release.publishedAt, htmlUrl: release.htmlUrl, prerelease: release.prerelease,
      assets: release.assets.map((a) => ({ name: a.name, size: a.size, package: isPackageAsset(a.name) })),
    },
  };
}

// First check of a record just created, then after() when given; when either
// fails, the record is removed again, and undo() runs in the same locked step.
async function checkNewRepo(key, undo = null, after = null) {
  try {
    await checkRepoNow(key);
    if (after) await after();
  } catch (e) {
    await withStateLock(async () => {
      await removeRepoRecord(key);
      if (undo) await undo();
    });
    throw e;
  }
}

// ---- Shareable list (sharelist.js) ----

// The list of the tracked records (makeShareList): { text, omitted }.
// Sources, templates, pre-release settings and names; no keys, token,
// installed state or caches. An operation that writes nothing: it waits for a
// running add, whose record may still be provisional (rolled back on
// failure, its template set after the first check), and reads records, keys
// and tokens in one locked snapshot. The GitHub token, every forge token and
// every signing and file key are secrets no entry may carry (makeShareList
// omits such an entry, naming only its key, and ignores an empty token). The
// name is the installed extension's, else the record's.
const listExport = operation(async () => {
  const exts = await installedExtensions();
  const nameOf = (r) => (r.extensionId && exts.has(r.extensionId) ? exts.get(r.extensionId).name : r.name) || null;
  const { records, secrets } = await withStateLock(async () => {
    const { githubToken, vtApiKey, forgeTokens = {} } = await getSettings();
    return {
      records: await listRepos(),
      secrets: [githubToken, vtApiKey, ...Object.values(forgeTokens), ...Object.values(await listSigningKeys()), ...Object.values(await listFileKeys())],
    };
  });
  const { list, omitted } = makeShareList(records, { nameOf, secrets });
  return { text: JSON.stringify(list, null, 2), omitted };
});

// The list file's text (listExport).
export async function exportList() {
  return (await listExport()).text;
}

// Saves the list to Downloads as filename: saveBackup's result and omitted
// (listExport: the keys of the records left out, and why).
export async function saveList(filename) {
  const { text, omitted } = await listExport();
  return { ...(await saveText(filename, text, "list")), omitted };
}

// The record a list entry other than GitHub's becomes; ext: the installed
// extension of its ID, or null. A list's name is not stored: the list may
// come from anyone, and the record shows the browser's name once installed.
function listRecordOf(entry, ext) {
  if (isForgeSource(entry.source)) return { ...newForgeRecord(entry.source, entry.host, entry.path), includePrereleases: entry.includePrereleases };
  const name = ext ? ext.name : null;
  return entry.source === "cws" ? newSourceRecord("cws", entry.id, { name })
    : newSourceRecord("updateUrl", entry.id, { updateUrl: entry.updateUrl, name });
}

// What importing list text (parseShareList) would do here, without writing
// anything: planShareList's items, each with needsOrigins: the host
// permissions an entry to add needs and lacks (request them before
// addListEntry: a forge entry its instance's host, a store entry its update
// service's), [] for the others and for GitHub entries. An operation that
// writes nothing, so a running add's provisional record is not read as tracked.
export const previewList = operation(async (text) => {
  const items = planShareList(parseShareList(text), await listRepos());
  return Promise.all(items.map(async (item) => ({
    ...item,
    needsOrigins: item.status === "add" && item.entry.source !== "github" ? await missingOriginsOf(neededOrigins(listRecordOf(item.entry, null))) : [],
  })));
});

// Adds one list entry (previewList's entry) as addRepo adds its input: one
// record per extension ID, a first check, and nothing tracked when that
// fails (the error's neededOrigins name hosts still missing). A GitHub or
// GitLab / Forgejo entry takes the list's pre-release setting and file name
// template (set after the first check, as a chosen asset; a template that
// selects no file now stays, and the card says so); a forge entry needs its
// instance's host first (forgeOrigins), else it fails naming it before
// anything is written. Returns the record key.
// wanted(): asked once the operation holds the lock; false (the import was
// closed while this add waited) adds nothing and returns null.
export const addListEntry = originOperation(async (input, wanted = () => true) => {
  if (!wanted()) return null;
  let entry;
  try {
    entry = checkListEntry(input);
  } catch (e) {
    throw new Error(`add list entry: ${e.message}`);
  }
  if (entry.source === "cws" || entry.source === "updateUrl") {
    return addSourceRecordNow(listRecordOf(entry, (await installedExtensions()).get(entry.id) || null), "add repo", { keepForPermissions: false });
  }
  const record = isForgeSource(entry.source) ? listRecordOf(entry, null) : { ...newRecord(entry.owner, entry.repo), includePrereleases: entry.includePrereleases };
  const key = repoKey(record);
  const hadKey = !!(await getSigningKey(key));
  await withStateLock(async () => {
    if (await findRepo(key)) throw new Error(`add repo: ${key} is already tracked`);
    if (isForgeSource(entry.source)) {
      const missing = await missingOriginsOf(forgeOrigins(record));
      if (missing.length) throw Object.assign(new Error(`add repo: ${key}: no host permission for ${missing.join(", ")}`), { neededOrigins: missing });
    }
    await putRepo(record);
  });
  await checkNewRepo(key, hadKey ? null : () => removeSigningKey(key), entry.template && (() => setTemplateNow(key, entry.template)));
  return key;
});

// The repo's signing key; a new one is generated and stored on first use.
async function ensureSigningKey(key) {
  const existing = await getSigningKey(key);
  if (existing) return existing;
  const fresh = base64Encode((await generateSigningKey()).pkcs8);
  return withStateLock(() => putSigningKeyIfAbsent(key, fresh));
}

// Links the record to the extension ID its current asset installs as: the
// CRX author's key for .crx, the repo's own key for .zip. When the record is
// linked to an installed extension with another ID, it is not relinked;
// record.identityChange { from, to, tag, asset } waits for confirmIdentityChange.
async function link(key) {
  const record = await linkNow(key);
  await refreshBadge();
  return record;
}

async function linkNow(key) {
  const record = await getRepo(key);
  const latest = latestFor(record);
  if (!latest || !latest.asset) return record;
  const isCrxAsset = /\.crx$/i.test(latest.asset.name);
  const newId = isCrxAsset ? await extensionIdFromCrx(await assetBytes(key, record, latest.asset, { head: true })) : await idOfKey(await ensureSigningKey(key));
  const exts = await installedExtensions();
  return withStateLock(async () => {
    await refuseTrackedLocked(`link ${key}`, key, newId);
    const r = await getRepo(key);
    const next = r.extensionId && r.extensionId !== newId && exts.has(r.extensionId)
      ? { ...r, identityChange: { from: r.extensionId, to: newId, tag: latest.tag, asset: latest.asset.name } }
      : { ...r, extensionId: newId, identityChange: null };
    await putRepo(next);
    return next;
  });
}

// One record per extension ID, inside withStateLock: throws "<what>: extension
// <id> is already tracked as <other>" (error.trackedKey: other) when a record
// other than key follows id.
async function refuseTrackedLocked(what, key, id) {
  const other = (await listRepos()).find((o) => repoKey(o) !== key && o.extensionId === id);
  if (other) throw Object.assign(new Error(`${what}: extension ${id} is already tracked as ${repoKey(other)}`), { trackedKey: repoKey(other) });
}

// Accepts a pending identity change: the repo now tracks the new extension ID.
// Refused, with the change left pending, while another record follows that ID
// (it may have been tracked since the change was found).
export const confirmIdentityChange = operation(async (key) => {
  const record = await withStateLock(async () => {
    const r = await getRepo(key);
    if (!r.identityChange) throw new Error(`confirm identity change of ${key}: no identity change is pending`);
    await refuseTrackedLocked(`confirm identity change of ${key}`, key, r.identityChange.to);
    const next = { ...r, extensionId: r.identityChange.to, identityChange: null };
    await putRepo(next);
    return next;
  });
  await refreshBadge();
  return record;
});

// template: asset file name template (releases.js), e.g. "ext-{version}.zip".
export const setTemplate = operation(setTemplateNow);

// Throws unless key is a release record: GitHub, GitLab or Forgejo
// (templates and pre-releases apply to releases only).
async function requireGithub(key, what) {
  if (!isReleaseSource((await getRepo(key)).source)) throw new Error(`${what}: ${key} is not a GitHub repo`);
}

async function setTemplateNow(key, template) {
  await requireGithub(key, `set template of ${key}`);
  validateTemplate(template);
  const before = (await getRepo(key)).template;
  // A new template replaces whatever made the old one fail (e.g. a migration error).
  await patchRepo(key, { template, error: null });
  try {
    return await relink(key);
  } catch (e) {
    // e.g. the new file installs as an extension another record follows
    await patchRepo(key, { template: before });
    throw e;
  }
}

// Links after a change of the selection criteria. When the cached releases
// hold nothing the new criteria select and the last check stopped before the
// last page, further pages are fetched first, as a check would.
async function relink(key) {
  const r = await getRepo(key);
  const truncated = r.pages && r.pages.length && r.pages.length < MAX_RELEASE_PAGES && r.pages.at(-1).next;
  if (r.releases && truncated && !hasEligible(r, r.releases)) await checkRepoNow(key);
  await readSelectedNotes(key);
  return link(key);
}

// After a selection change: when the notes of the release now selected are
// not stored, a check reads the releases again (cachedPages reuses no cache
// then). The notes are optional: when that check fails, the selection stands
// and the record keeps the error and check time it had (the change cleared a
// stale error, which must not come back as a failed check); the next check
// reads them (feedCovers sends it to the API while they are missing).
async function readSelectedNotes(key) {
  const r = await getRepo(key);
  const latest = latestFor(r);
  if (!latest || (r.latestNotes && r.latestNotes.tag === latest.tag)) return;
  try {
    await checkRepoNow(key);
  } catch {
    await updateRepo(key, (now) => ({ ...now, error: r.error, checkedAt: r.checkedAt }));
  }
}

export const chooseAsset = operation((key, assetName, tag) => setTemplateNow(key, deriveTemplate(assetName, tag)));

export const setPrereleases = operation(async (key, includePrereleases) => {
  if (typeof includePrereleases !== "boolean") throw new Error(`set pre-releases of ${key}: not true/false: ${includePrereleases}`);
  await requireGithub(key, `set pre-releases of ${key}`);
  const before = (await getRepo(key)).includePrereleases;
  await patchRepo(key, { includePrereleases });
  try {
    return await relink(key);
  } catch (e) {
    // as in setTemplateNow: e.g. the release now selected installs as an extension another record follows
    await patchRepo(key, { includePrereleases: before });
    throw e;
  }
});

// Older installs have no publication date. Use the first observed matching
// release as a baseline, either on opt-in or after the first successful check.
function patchReleaseRecord(key, patch) {
  return updateRepo(key, (record) => {
    const next = { ...record, ...patch };
    const installed = next.installed;
    if (!next.trackRolling || !installed?.tag || installed.publishedAt) return next;
    const latest = latestFor(next);
    if (latest?.asset && latest.tag === installed.tag && Number.isFinite(Date.parse(latest.release.publishedAt))) {
      next.installed = { ...installed, publishedAt: latest.release.publishedAt };
    }
    return next;
  });
}

export const setTrackRolling = operation(async (key, trackRolling) => {
  if (typeof trackRolling !== "boolean") throw new Error(`set rolling tag tracking of ${key}: not true/false: ${trackRolling}`);
  await requireGithub(key, `set rolling tag tracking of ${key}`);
  const r = await patchReleaseRecord(key, { trackRolling });
  await refreshBadge();
  return r;
});

export const setForgeToken = operation(async (host, token) => {
  const h = String(host || "").trim().toLowerCase();
  if (!h) throw new Error("set forge token: host is required");
  if (h === "__proto__" || h === "constructor" || h === "prototype" || /[\s/]/.test(h)) {
    throw new Error(`set forge token: invalid host "${h}"`);
  }
  const { forgeTokens = {} } = await getSettings();
  const next = Object.assign(Object.create(null), forgeTokens);
  const t = String(token || "").trim();
  if (t) next[h] = t;
  else delete next[h];
  await setSettings({ forgeTokens: next });
});

// ---- Hand-off to the browser and download cleanup ----
// Each CRX handed to the browser gets an "install:<token>" entry:
//   { token, repoKey|null, extensionId, version|null, installed: {tag, digest, version},
//     crxHash, fromVersion|null, signedWith|null, downloadId|null, blobUrl|null?, startedAt|null,
//     downloadDone, promptAt|null, promptFrom?, promptTo?, promptSeq?, at, confirmedAt|null, fileGone, removeError|null,
//     targetAt?, noPrompt?, securityReport? }
// version: the manifest version while the entry is pending; null once it ended
// without being confirmed (failed, detached, or resolved by another entry).
// crxHash (sha256 hex of the CRX) names the build the entry stands for.
// access: the access its manifest asks for (access.js accessOf), recorded as
// the record's lastAccess once the browser's evidence confirms it
// (settleInstalled); entries of older versions lack it.
// securityReport: the scan of its CRX while it is pending (see "Security
// reports"); entries of older versions lack it.
// startedAt: when download() returned the download ID (a download the sweep
// adopted: the browser's start time).
// blobUrl: the blob URL the download starts from, recorded before it starts
// (entries of older versions lack it).
// fromVersion: the extension's installed version at the hand-off (null: not
// installed), moved on to the version each later install evidence reports
// (settleInstalled): a later version change is evidence for this entry only
// when it is a change from fromVersion. Entries of older versions lack it.
// downloadDone: the hand-off download completed, so the browser shows its
// "Add extension?" prompt; promptAt: when that was (the browser's completion
// time; null before; entries of older versions lack it and count from at).
// promptFrom, promptTo: the earliest and the latest time the prompt can have
// appeared (promptBounds): both the download's end time from the browser when
// it reports one, else from the hand-off's start to the time Extainium saw
// the completion. These, not promptAt (taken once the state lock is free),
// order prompts (newestPrompts). Entries stored before them lack them: their
// order is unknown.
// promptSeq: the order in which hand-offs saw their own downloads complete
// (1, 2, ...): those completions are serialized by the operation lock, so it
// orders such prompts even at the same end time. A completion the service
// worker (noteDownloadChanged) or the sweep recorded first has none (its
// promptFrom and promptTo are the browser's end time).
// targetAt: the earliest time the hand-off's page (installCrx onTarget) or the
// service worker (noteDownloadChanged) saw the browser name the download's file
// (namedAt); absent when neither did.
// noPrompt: on desktop, no "Add extension?" prompt held the download
// (readPromptHold). Entries of earlier versions may carry refusalCandidate
// instead, which the sweep drops.
// signedWith names the repo whose stored signing key signed the CRX, while the
// install may still use that key (cleared once it is confirmed or ended); a
// key removeRepo marked for deletion stays until no entry holds it
// (holdsKey): while the install is in flight (no download ID yet, or
// downloading), and then PENDING_GRACE_MS from promptAt.
//
// What happened at the prompt is never inferred: Chromium's installer deletes
// the downloaded copy when the prompt is accepted, also when it then delays the
// update of a running extension until its processes are gone or the browser
// restarts, and also when the install fails; a dismissed prompt leaves it;
// anyone may delete it; and the browser's file checks are throttled
// (crx_installer.cc CleanupTempFiles, downloads_api.cc). So the copy is only
// Extainium's to delete, never evidence (owner decision, 2026-11-24): every
// pending entry after its prompt is in one neutral state (trackedView's
// "not-applied") until the browser's evidence resolves it:
// - management.onInstalled with the ID and version (handleExtensionInstalled),
//   or a start of Extainium itself after its own update (confirmOwnInstall);
// - a reported version that changed since the hand-off (fromVersion), read at
//   the browser's start and by the periodic comparison (reconcileInstalls).
// The evidence names a version, not a build: when the pending entries of that
// version that may be what it installed are one CRX (crxHash), that build is
// committed (record.installed), else only the version (tag and digest null;
// the check then compares by version), never a guessed tag or digest
// (settleInstalled). A later hand-off never ends an earlier
// one. A pending entry also ends when the evidence rules it out: its extension
// runs a newer version, was uninstalled since the hand-off, or the browser
// started after its prompt without applying it (Chromium applies pending
// updates while it starts). Only then is it forgotten; there is no expiry by
// time, as an accepted update may wait for days until the browser restarts.
//
// A hand-off runs inside its operation up to its download's completion, so the
// next hand-off starts only after that. An entry stays in flight after its
// operation only when its page went away meanwhile (the browser then releases
// the operation lock). The service worker records the end of a hand-off's
// download as soon as the browser reports it (noteDownloadChanged), whichever
// page started it and whether it is still open; the sweep is the fallback.
// With a download ID, the sweep reads the download's end
// from the browser. Without one, the sweep looks for a download from the
// entry's blob URL (blobUrl, unique per hand-off): the browser keeps a
// download that reached it before the page died, so one found is adopted (its
// ID recorded) and followed like any other. When none is found, the blob URL
// died with that page, so no download can start any more: after
// NO_DOWNLOAD_ID_MS the entry counts as failed and releases its key hold
// (holdsKey, sweepDownloads). An entry still
// in flight is resolved by an install event only when no entry of that version
// was prompted (Chromium may report the install before download() returns).
// The downloaded copy is deleted after the confirmation, or PENDING_GRACE_MS
// after promptAt, and only once the download has finished. Only downloads
// Extainium started are ever deleted.
export const PENDING_GRACE_MS = 2 * 60 * 1000;
export const SWEEP_ALARM = "sweep-downloads";
// How long an entry without a download ID stays in flight (see above). A live
// hand-off gets its ID from download() within moments; this only bounds
// entries whose page went away before that.
export const NO_DOWNLOAD_ID_MS = 10 * 60 * 1000;
// A desktop hand-off whose download completes this soon after the browser
// named its file was not held by an "Add extension?" prompt: Chromium
// completes the download only once the installer is done, after the prompt's
// answer (download_item_impl.cc ShouldOpenDownload / DelayedDownloadOpened,
// chrome_download_manager_delegate.cc OnInstallerDone). Measured on
// ungoogled-chromium 158: a refusal or a plain-file save completes within
// milliseconds of the file being named; a person needs longer to read and
// answer the prompt.
export const INSTALL_REFUSED_MS = 1000;

const getInstall = async (token) => (await chrome.storage.local.get(INSTALL_PREFIX + token))[INSTALL_PREFIX + token] || null;

// Deletes the entry's downloaded file and its download-list item; inside the lock.
// A download still in progress is left alone (erase would cancel it). The item
// is erased only once its file is gone or the download was interrupted (erase
// deletes the partial file). Keeps the entry with removeError when the file
// could not be deleted. What it finds says nothing about the install.
// quiet: a failure is not recorded as removeError (a retry follows).
async function deleteCopy(entry, { quiet = false } = {}) {
  const id = entry.downloadId;
  try {
    const [item] = await chrome.downloads.search({ id });
    if (!item) return { ...entry, fileGone: true, removeError: null };
    if (item.state === "in_progress") return entry;
    if (item.state === "complete" && item.exists !== false) {
      try {
        await chrome.downloads.removeFile(id);
      } catch (e) {
        // "Invalid downloadId": the item was erased meanwhile, nothing left to address.
        if (/invalid download ?id/i.test(e.message)) return { ...entry, fileGone: true, removeError: null };
        if (!/already deleted/i.test(e.message)) throw e;
      }
    }
    await chrome.downloads.erase({ id });
    return { ...entry, fileGone: true, removeError: null };
  } catch (e) {
    return quiet ? entry : { ...entry, removeError: `delete download #${id}: ${e.message}` };
  }
}

// Chromium's installer deletes the downloaded CRX itself right before
// management.onInstalled, but the download item does not know yet; removeFile
// then fails ("Unable to remove file" on Android's MediaStore paths). The item
// learns its file is gone from a file-existence check that downloads.search
// starts, at most once per 10 s (downloads_api.cc CheckForHistoryFilesRemoval).
// So the deletion is retried once, quietly: after retryMs a search starts the
// check, and settleMs later removeFile reports "already deleted" and the item is
// erased. A copy still left is handled by the sweep.
export const cleanupTiming = { retryMs: 11000, settleMs: 1000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retryDeletes(tokens) {
  if (!tokens.length) return;
  await sleep(cleanupTiming.retryMs);
  await chrome.downloads.search({});
  await sleep(cleanupTiming.settleMs);
  await withStateLock(async () => {
    for (const token of tokens) {
      const e = await getInstall(token);
      if (e && !e.fileGone && e.downloadId !== null) await storeInstall(await deleteCopy(e, { quiet: true }));
    }
  });
}

// An install entry that no tracked repo can use any more: not confirmable and
// unassociated, kept only until its copy is deleted.
const detached = (e) => ({ ...e, repoKey: null, version: e.confirmedAt ? e.version : null });

// Saves entry, or drops it once nothing is left to do for it: confirmed or
// ended (version null), and its copy deleted. A pending entry stays until the
// browser's evidence resolves or ends it (see above).
const isFinished = (e) => (e.confirmedAt || !e.version) && e.fileGone;

function storeInstall(entry) {
  if (isFinished(entry)) return removeInstall(entry.token);
  if (!entry.confirmedAt && entry.version) return putInstall(entry);
  const { securityReport, ...rest } = entry; // only a pending entry's scan is still needed
  return putInstall(rest);
}

// The time an entry's prompt appeared, or its hand-off time for entries of older versions.
const promptTime = (e) => e.promptAt ?? e.at;

// Unconfirmed entries in the order their prompts appeared, newest first:
// entries whose download completed, by promptTime, then by promptSeq; then
// those still in flight, newest first. Which prompts may still be the newest
// one is newestPrompts's decision, not this order's.
const promptOrder = (a, b) => Number(b.downloadDone) - Number(a.downloadDone) || promptTime(b) - promptTime(a)
  || (b.promptSeq ?? 0) - (a.promptSeq ?? 0) || b.at - a.at;

// [earliest, latest] time entry e's prompt can have appeared (promptFrom,
// promptTo); without them, from its hand-off on with no known end.
const promptBounds = (e) => [e.promptFrom ?? e.startedAt ?? e.at, e.promptTo ?? Infinity];

// True when entry f's prompt certainly appeared after entry e's: both seen
// live in that order (promptSeq), or f's earliest time after e's latest.
const promptedAfter = (f, e) => (f.promptSeq != null && e.promptSeq != null && f.promptSeq > e.promptSeq)
  || promptBounds(f)[0] > promptBounds(e)[1];

// The prompted entries of applied that may be the newest prompt: every one
// no other prompt certainly came after; all of them when the evidence
// contradicts itself (a clock change can set promptSeq against the times).
function newestPrompts(applied) {
  const prompted = applied.filter((e) => e.downloadDone);
  const newest = prompted.filter((e) => !prompted.some((f) => f !== e && promptedAfter(f, e)));
  return newest.length ? newest : prompted;
}

// promptFrom and promptTo of entry e whose completed download is item (or
// none), seen at now.
function completionBounds(e, item, now) {
  const end = item && item.endTime ? Date.parse(item.endTime) : NaN;
  return Number.isFinite(end) ? { promptFrom: end, promptTo: end } : { promptFrom: e.startedAt ?? e.at, promptTo: now };
}

// True while install entry e is in flight: its download may still complete.
const inFlight = (e, now) => !e.downloadDone && (e.downloadId !== null || now - e.at < NO_DOWNLOAD_ID_MS);

// True while install entry e may still install a CRX signed with repo k's key:
// in flight, or within PENDING_GRACE_MS of its prompt.
const holdsKey = (e, k, now) => e.signedWith === k && !e.confirmedAt
  && (e.downloadDone ? now - promptTime(e) < PENDING_GRACE_MS : inFlight(e, now));

// Deletes the signing keys removeRepo(key, true) marked once no install entry
// holds them; inside the lock. A repo tracked again meanwhile keeps its key.
async function deleteReleasedKeys(now = Date.now()) {
  const marked = await listKeyDeletions();
  if (!marked.length) return;
  const installs = await listInstalls();
  for (const k of marked) {
    if (!(await findRepo(k))) {
      if (installs.some((e) => holdsKey(e, k, now))) continue;
      await removeSigningKey(k);
    }
    await removeKeyDeletion(k);
  }
}

// Inside an operation. claim: { key, keyPkcs8 (the repo key that signed the
// CRX, or null), change } for an install of tracked repo key; linked (claimLocked) in the same locked step that records
// the entry. newFileKey: the new key of a zip installed without a repo, kept
// in the file-key store. scan: the CRX's report by scanArchive, required, so no
// build is handed off unscanned; its sha256 is the CRX's hash.
// Returns { token, promptAt, confirmed, fromVersion, securityReport }
// once the download completed: promptAt is when the prompt appeared, confirmed
// is true when the browser already reported the install, fromVersion the
// extension's version at the hand-off (null: not installed).
async function handOff(crx, { scan, repoKey: key, extensionId, manifest, installed, claim = null, newFileKey = null, action = null }) {
  const token = crypto.randomUUID();
  const crxHash = scan.sha256;
  const exts = await installedExtensions();
  const fromVersion = exts.has(extensionId) ? exts.get(extensionId).version : null;
  const resolvedAction = action || (fromVersion ? "update" : "install");
  let securityReport;
  const conflict = await withStateLock(async () => {
    const at = Date.now();
    securityReport = comparedReport(scan, await getSecurityReport(extensionId));
    if (claim) {
      const changed = await claimLocked(claim, extensionId, exts);
      if (changed) return changed;
    }
    if (newFileKey) await putFileKeyIfAbsent(extensionId, newFileKey);
    await putInstall({
      token, repoKey: key, extensionId, version: manifest.version, installed, crxHash, fromVersion, access: accessOf(manifest), securityReport,
      action: resolvedAction,
      signedWith: claim && claim.keyPkcs8 ? claim.key : null,
      downloadId: null, blobUrl: null, downloadDone: false, promptAt: null, at, confirmedAt: null, fileGone: false, removeError: null,
    });
    return null;
  });
  if (conflict) {
    await refreshBadge();
    throw identityError(claim.key, conflict);
  }
  if (key) {
    try {
      await saveRollbackBuild({
        repoKey: key,
        extensionId,
        version: manifest.version,
        tag: installed && installed.tag != null ? installed.tag : null,
        digest: installed && installed.digest != null ? installed.digest : null,
        publishedAt: installed?.publishedAt,
        crxHash,
        bytes: crx,
        keepCrxHash: await runningCachedCrx(key, extensionId, fromVersion),
      });
    } catch (_) { /* Rollback cache is best-effort and never blocks an install. */ }
  }
  // Recorded before the download starts, so a sweep can find the download should this page go away first.
  const onUrl = (blobUrl) => withStateLock(async () => {
    const e = await getInstall(token);
    if (e) await putInstall({ ...e, blobUrl });
  });
  // The started download's ID, kept here too: should recording it fail, the
  // failed hand-off below still deletes the copy it started.
  let startedId = null;
  const onStarted = (downloadId) => {
    startedId = downloadId;
    return withStateLock(async () => {
      const e = await getInstall(token);
      if (e) await putInstall({ ...e, downloadId, startedAt: Date.now() });
    });
  };
  const onTarget = (seenAt) => withStateLock(async () => {
    const e = await getInstall(token);
    if (e) await putInstall(namedAt(e, seenAt));
  });
  // Armed before the download: if this page closes mid-download, only a sweep
  // resolves the entry (sweepDownloads re-arms itself while entries remain).
  await armSweep();
  let failure = null;
  try {
    await installCrx(crx, `${manifest.name}-${manifest.version}`, { onUrl, onStarted, onTarget });
  } catch (e) {
    failure = e; // not handled here: the entry is cleaned up below, then it is rethrown
  }
  try {
    return { ...(await finishHandOff({ token, key, fromVersion, failure, startedId })), securityReport };
  } catch (error) {
    // The download can still prompt after a bookkeeping failure. Let Update
    // all check this attempt even when no successful result reached the card.
    if (startedId === null || error.code === "DOWNLOAD_INTERRUPTED") throw error;
    throw Object.assign(new Error(error.message, { cause: error }), { handOffToken: token });
  }
}

async function finishHandOff({ token, key, fromVersion, failure, startedId }) {
  const needsFlag = !failure && (await installNeedsFlag());
  const end = await withStateLock(async () => {
    let e = await getInstall(token);
    if (!e) return null;
    if (failure) {
      // A recording failure does not stop a started download. Keep its
      // identity and key until the browser reports an interruption or install.
      if (e.downloadId === null && startedId !== null) e = { ...e, downloadId: startedId, startedAt: Date.now() };
      if (e.downloadId === null) {
        await removeInstall(token);
      } else {
        const [item] = await chrome.downloads.search({ id: e.downloadId });
        if (!e.downloadDone && item?.state !== "in_progress") {
          ({ entry: e } = await downloadEnded(e, item, item?.state, Date.now(), flagReader()));
        }
        if (e.confirmedAt || !e.version) e = await deleteCopy(e);
        await storeInstall(e);
      }
      await deleteReleasedKeys();
      return null;
    }
    const now = Date.now();
    // Its prompt is up now; earlier pending entries stay (any of them may still apply).
    if (e.promptAt == null) {
      const promptSeq = (await listInstalls()).reduce((max, x) => Math.max(max, x.promptSeq ?? 0), 0) + 1;
      const [item] = e.downloadId === null ? [] : await chrome.downloads.search({ id: e.downloadId });
      e = { ...e, promptAt: now, promptSeq, ...completionBounds(e, item, now) };
      if (needsFlag) e = await readPromptHold(e, item);
    }
    e = { ...e, downloadDone: true };
    // management.onInstalled may have come first.
    if (e.confirmedAt) e = await deleteCopy(e, { quiet: true });
    await storeInstall(e);
    await deleteReleasedKeys(now);
    if (key) await endReviewsLocked(key);
    return e;
  });
  // Not awaited: the install result does not wait for the cleanup retry.
  if (end && end.confirmedAt && !end.fileGone) retryDeletes([token]).catch((e) => console.error("[Extainium] delete CRX copy:", e));
  await armSweep();
  await refreshBadge();
  if (failure) throw failure;
  return { token, promptAt: end ? end.promptAt : null, confirmed: !!(end && (end.confirmedAt || (await runsCrxNow(end)))), fromVersion };
}

// Entry e with targetAt (see the entry fields) moved to seenAt when that is
// earlier: the page and the service worker each note when they saw the browser
// name the file (onTarget, noteDownloadChanged); each sees it at or after the
// naming, so the earliest is the closest.
const namedAt = (e, seenAt) => (e.targetAt != null && e.targetAt <= seenAt ? e : { ...e, targetAt: seenAt });

// Whether an "Add extension?" prompt held the completed desktop download item
// of entry e: "none" when it completed within INSTALL_REFUSED_MS of the
// browser naming its file, "held" when it completed later, null when that is
// not known. The naming time is targetAt, never earlier than the real naming,
// so "held" is never read from a late note. Without targetAt the download's
// startTime is used only to read "none" (it precedes the naming, maybe by a
// Save dialog's time), never "held".
function promptHold(e, item) {
  if (!item || item.state !== "complete" || !item.endTime) return null;
  const end = Date.parse(item.endTime);
  if (e.targetAt != null) return end - e.targetAt < INSTALL_REFUSED_MS ? "none" : "held";
  const start = item.startTime ? Date.parse(item.startTime) : NaN;
  return end - start < INSTALL_REFUSED_MS ? "none" : null;
}

// Inside the lock, for a desktop hand-off (installNeedsFlag) whose completion
// was just recorded, with item its download: reads promptHold. "none": no
// prompt held the download, so the entry is marked noPrompt and installBlocked
// is recorded (see environment). That reading says only that nothing waited
// for an answer: "Download as regular file" (no installer runs, the copy
// stays), the default setting (the installer refuses at once and deletes the
// copy), and a Cancel or Add answered within INSTALL_REFUSED_MS look the same
// through chrome.downloads, and the copy is no evidence (anyone may remove
// it), so the UI says what to check if no prompt appeared. Any later evidence
// that an install worked retracts installBlocked (settleInstalled,
// handleExtensionInstalled), and a noPrompt entry stays pending like any
// other. "held": a prompt appeared, so the setting works: installBlocked is
// retracted. Returns the entry.
async function readPromptHold(e, item) {
  if (e.confirmedAt || !e.version || (await runsCrxNow(e))) return e; // its CRX runs: an install worked
  const hold = promptHold(e, item);
  if (hold === "held") await chrome.storage.local.remove("installBlocked");
  if (hold !== "none") return e;
  const { installWorkedAt = 0 } = await chrome.storage.local.get("installWorkedAt");
  if (promptTime(e) <= installWorkedAt) return e; // an install worked since: the setting works
  await chrome.storage.local.set({ installBlocked: { at: promptTime(e), hint: "flag", extensionId: e.extensionId } });
  return { ...e, noPrompt: true };
}

// downloads.onChanged in the service worker (background.js), registered at
// the top level so the event also wakes a sleeping worker. The entry of a
// hand-off's download (found by its download ID, else by the download's URL,
// its blob URL, while the ID is not recorded yet) records:
// - when the browser names the download's file (delta.filename): when that
//   was seen (targetAt, namedAt), so the time survives the hand-off's page (a
//   Save dialog can outlast it);
// - when the download completes or is interrupted (delta.state): its end, at
//   once, as the sweep reads it (downloadEnded), so the card and the badge
//   need not wait for the hand-off's page, which a popup closes at the
//   browser's prompt, or for the next sweep. The outcome is the state the
//   event reported: an interruption installs nothing (failed), also when the
//   download was erased or resumed since; the download read gives only the
//   end time, and only while it is still in that state. An adopted ID is
//   recorded.
// Both only for entries whose download has not been seen ending, so the first
// observation (the page's, the sweep's or this) stands and a repeat changes
// nothing. Copies are deleted by the hand-off, the sweep and the browser's
// evidence, not here, so the hand-off's page still finds its entry.
// The download is read once, as the event comes; one that cannot be a
// hand-off's (mayBeHandOff: the user's own downloads, other extensions')
// takes no lock. The events request the lock one after the other, in the
// order they came (a name before the end it precedes): each waits for the
// previous event's request (downloadTurn) and ready(), nothing else.
export async function noteDownloadChanged(delta) {
  const seenAt = Date.now();
  if (!delta) return;
  const named = !!(delta.filename && delta.filename.current);
  const state = delta.state && delta.state.current;
  const endState = state === "complete" || state === "interrupted" ? state : null;
  if (!named && !endState) return;
  const read = chrome.downloads.search({ id: delta.id }).then(([found]) => found || null);
  read.catch(() => {}); // a failed read rejects this event's turn below, not as an unhandled rejection meanwhile
  const turn = downloadTurn.then(async () => {
    const item = await read; // null: erased
    if (!mayBeHandOff(item)) return null;
    await ready();
    return { locked: withStateLock(() => downloadChangedLocked(delta, item, named, endState, seenAt)) };
  });
  downloadTurn = turn.catch(() => {}); // the next event's turn comes after this one's request, whatever its outcome
  return turn.then(async (t) => {
    if (t && (await t.locked)) await refreshBadge();
  });
}

// Resolves once the last download event's lock request is made (noteDownloadChanged).
let downloadTurn = Promise.resolve();

// False when download item (null: erased, not known) cannot be a hand-off's:
// a hand-off starts from a blob URL of an Extainium page (installCrx), which
// the browser reports as the item's url; and a download another extension
// started names that extension (byExtensionId, set once and never changed).
// Unknown (erased) may be one.
const mayBeHandOff = (item) => !item
  || (item.url.startsWith("blob:") && (!item.byExtensionId || item.byExtensionId === chrome.runtime.id));

// Inside the lock: noteDownloadChanged's recording for download delta.id,
// item its download as read when the event came (null: erased), named when
// the event named its file, endState the end state it reported or null.
// Returns whether an end was recorded.
async function downloadChangedLocked(delta, item, named, endState, seenAt) {
  const waiting = (await listInstalls()).filter((e) => !e.downloadDone && !e.fileGone);
  if (!waiting.length) return false;
  const endItem = item && item.state === endState ? item : null; // its end time is this end's
  const needsFlag = flagReader();
  const now = Date.now();
  let any = false;
  for (let e of waiting) {
    if (e.downloadId !== delta.id) {
      if (e.downloadId !== null || !e.blobUrl || !item || item.url !== e.blobUrl) continue;
      e = adopted(e, item);
    }
    if (named) e = namedAt(e, seenAt);
    if (endState) {
      e = (await downloadEnded(e, endItem, endState, now, needsFlag)).entry;
      any = true;
    }
    await putInstall(e);
  }
  if (any) await deleteReleasedKeys(now);
  return any;
}

// Entry e with the browser's download item (found by its blob URL) recorded as its download.
const adopted = (e, item) => ({ ...e, downloadId: item.id, startedAt: e.startedAt ?? (item.startTime ? Date.parse(item.startTime) : e.at) });

// A reader of installNeedsFlag() that reads it once, on its first call (inside the lock).
function flagReader() {
  let needsFlag = null;
  return async () => (needsFlag ??= await installNeedsFlag());
}

// Inside the lock: pending entry e's download ended in state ("complete",
// "interrupted", or null: not known, the download was erased), item being the
// download in that state (null: erased, or not in that state any more), as
// the sweep reads it from the browser and the service worker
// (noteDownloadChanged) from the browser's event. An interrupted download
// installs nothing (failed: version and signedWith cleared); the prompt time
// is the browser's completion time (completedAt) unless already known; on
// desktop (needsFlag: flagReader's) a completion is read for whether a prompt
// held it (readPromptHold). Returns { entry, failed }.
async function downloadEnded(e, item, state, now, needsFlag) {
  const failed = state === "interrupted";
  const version = e.version || (e.installed && e.installed.version) || null;
  if (failed) {
    if (e.repoKey) await setInstallFailureLocked(e.repoKey, version, `download ${e.repoKey}${version ? ` ${version}` : ""}: interrupted`, now);
    e = { ...e, version: null, signedWith: null }; // installs nothing
  }
  if (e.promptAt == null) e = { ...e, promptAt: completedAt(e, item), ...completionBounds(e, item, now) };
  e = { ...e, downloadDone: true };
  if (!failed && (await needsFlag())) e = await readPromptHold(e, item);
  return { entry: e, failed };
}

// When the prompt of a download whose completion the sweep found appeared:
// the browser's completion time, else (the item is gone) the hand-off's start,
// the earliest it can have been; never the time the sweep noticed it.
function completedAt(e, item) {
  const end = item && item.endTime ? Date.parse(item.endTime) : NaN;
  return Number.isFinite(end) ? end : e.startedAt ?? e.at;
}

// management.onInstalled: the browser installed info.id at info.version. Its
// pending entries of that version that may be what it installed (mayApply) are
// resolved as settleInstalled describes, and any flag banner for that
// extension is retracted (its install worked).
export async function handleExtensionInstalled(info) {
  await ready();
  const retry = [];
  // Nothing is awaited before the lock is requested, so events take the lock in the order they came.
  await withStateLock(async () => {
    const desktop = (await platformOf()) === "desktop";
    const now = Date.now();
    const { installBlocked } = await chrome.storage.local.get("installBlocked");
    if (installBlocked && installBlocked.extensionId === info.id) await chrome.storage.local.remove("installBlocked");
    const ofVersion = await ofVersionLocked(info.id, info.version);
    await settleInstalled(info, ofVersion, mayApply(ofVersion, now, desktop), now, retry);
  });
  await refreshBadge();
  // Not awaited: confirmation state is committed; the copy cleanup retry runs
  // separately (the sweep retries failed deletions as well).
  if (retry.length) retryDeletes(retry).catch((e) => console.error("[Extainium] delete CRX copy:", e));
}

// The unconfirmed entries of extension id at version (the browser's spelling,
// sameVersion), newest prompt first (promptOrder); inside the lock.
const ofVersionLocked = async (id, version) => (await listInstalls())
  .filter((e) => e.extensionId === id && !e.confirmedAt && e.installed && sameVersion(e.installed.version, version))
  .sort(promptOrder);

// The pending entries of ofVersion (ofVersionLocked's) that may be what the
// browser installed, newest prompt first: on desktop the prompted ones and
// those in flight, as desktop Chromium holds the download in progress until its
// prompt is answered and reports an added install before it completes (seen
// on ungoogled-chromium 158: the event about 6 ms before the completion); on
// Android, where the prompt appears once the download completed, the prompted
// ones, or those in flight when none was prompted (their pages went away
// before they saw the completion).
function mayApply(ofVersion, now, desktop) {
  const prompted = ofVersion.filter((e) => e.version && e.downloadDone);
  const flying = ofVersion.filter((e) => e.version && !e.downloadDone && inFlight(e, now));
  return desktop ? [...prompted, ...flying] : prompted.length ? prompted : flying;
}

// True when build b ({ tag, digest, version } of an entry) is installed (a
// record's installed) by tag and digest, named by at least one of them: a
// version-only commit names no build.
const isBuild = (b, installed) => !!b && !!installed && sameVersion(b.version, installed.version)
  && (b.tag ?? null) === (installed.tag ?? null) && (b.digest ?? null) === (installed.digest ?? null)
  && (b.tag != null || b.digest != null);

// The CRX the browser's evidence names: the crxHash of the pending entries
// that may be what it installed (applied) when they are all one CRX, or the
// lone one's; else null. A build is told by its CRX only: a tag (or digest)
// shared by different CRXs names none, and an entry without crxHash (stored
// by an older version) names none unless it is alone.
function appliedCrx(applied) {
  if (applied.length === 1) return applied[0].crxHash || null;
  return applied.every((e) => e.crxHash && e.crxHash === applied[0].crxHash) ? applied[0].crxHash : null;
}

// ---- The CRX the browser runs ----
// Storage key runningCrx: { [extensionId]: { version, crxHash } }: the CRX
// the browser runs, set by its evidence when that names one CRX
// (settleInstalled, appliedCrx), removed by any evidence that names none and
// by an uninstall (handleExtensionUninstalled). A browser start that ends a
// pending entry of another build of the running version (it may have applied
// that one without an event: reconcileInstalls) sets crxHash null: the build
// that runs is unknown (buildUnknown), and the record's installed is then only
// the last build confirmed, not evidence of the running one. An install event
// that names no entry keeps that, and drops the record's lastAccess of that
// version (the build it installed may come from outside Extainium). Read only while the browser still reports
// the extension at that version (runsItsCrx, buildUnknown).

// Inside the lock: records value ({ version, crxHash }) or null for extension id.
async function setRunningCrxLocked(id, value) {
  const { runningCrx = {} } = await chrome.storage.local.get("runningCrx");
  const before = runningCrx[id] || null;
  if (before && value && before.version === value.version && before.crxHash === value.crxHash) return;
  if (!before && !value) return;
  if (value) runningCrx[id] = value;
  else delete runningCrx[id];
  await chrome.storage.local.set({ runningCrx });
}

async function runningCrxOf(id) {
  const { runningCrx = {} } = await chrome.storage.local.get("runningCrx");
  return runningCrx[id] || null;
}

// True when pending entry e is the CRX the browser runs (running: runningCrx's
// value for its extension, or null), while the browser reports its extension
// (ext, or null) at that version: nothing is left for it to apply, whatever
// the answer at its prompt. It stays pending all the same (its prompt may
// still be open, and its own install event must not be read as another
// build's); only the card and the Install from file line read it as installed.
const runsItsCrx = (e, running, ext) => !!e.version && !e.confirmedAt && !!e.crxHash && !!running && running.crxHash === e.crxHash
  && !!ext && sameVersion(ext.version, running.version);

// True when a browser start may have applied another build of the version
// ext runs (running: runningCrx's value for its extension, or null), so no
// build is known to run.
const buildUnknown = (running, ext) => !!running && running.crxHash === null && !!ext && sameVersion(ext.version, running.version);

// runsItsCrx for entry e, read now.
async function runsCrxNow(e) {
  if (!e.version || e.confirmedAt || !e.crxHash) return false;
  return runsItsCrx(e, await runningCrxOf(e.extensionId), (await installedExtensions()).get(e.extensionId) || null);
}

// The crxHash of the CRX of extension id the browser runs, for the rollback
// cache of repo key to keep (saveRollbackBuild), or null when none is known.
// Without a CRX on record (runningCrx) it is told among the cached builds of
// the version the browser reports: the build the record last confirmed, else
// the newest one.
async function runningCachedCrx(key, id, version) {
  if (!version) return null;
  const running = await runningCrxOf(id);
  if (running && running.crxHash && sameVersion(running.version, version)) return running.crxHash;
  const cached = (await listRollbackBuildsStore(key)).filter((b) => b.extensionId === id && sameVersion(b.version, version));
  const { installed } = await getRepo(key);
  const build = cached.find((b) => isBuild(b, installed)) || cached[0];
  return build ? build.crxHash : null;
}

// management.onUninstalled: the browser no longer runs any CRX of extension id.
export async function handleExtensionUninstalled(id) {
  await ready();
  await withStateLock(async () => {
    await setRunningCrxLocked(id, null);
    // An unanswered prompt can still be accepted after uninstall. Keep
    // no scan or hash. A pending identical retry can still identify the
    // build, but its absence does not prove all prompts were answered.
    const report = await getSecurityReport(id);
    const version = report?.overlapVersion;
    if (!version) return deleteSecurityReport(id);
    const retry = !report.stale && (await ofVersionLocked(id, version)).find(
      (e) => e.version && (e.token === report.retryToken || e.crxHash === report.sha256),
    );
    await saveSecurityReport(id, { overlapVersion: version, retryToken: retry?.token ?? null, stale: !retry });
  });
}

// ---- Security reports ----
// Every hand-off's CRX is scanned (scanner.js scanArchive). Until the browser
// confirms the install the report is only on the install entry, and it ends
// with that entry. When the evidence names that CRX as the one that runs
// (settleInstalled), it becomes the extension's report (saveSecurityReport,
// by extension ID, so a file installed without a repo keeps its report when
// it is tracked later). That one is shown and looked up only while the
// browser is known to run its CRX (runningReport), and stays as the build the
// next one is compared with otherwise. It is deleted when the extension is
// uninstalled (handleExtensionUninstalled) or its record removed (removeRepo).

// report with diff: what is new against prev, the extension's last confirmed
// report (or null). A new scan of that same CRX keeps its diff and VirusTotal result.
function comparedReport(report, prev) {
  if (prev && prev.sha256 === report.sha256) return { ...report, diff: prev.diff, vt: prev.vt };
  return { ...report, diff: diffSecurityReports(prev?.sha256 ? prev : null, report) };
}

// Of reports (listSecurityReports), the one of the CRX that installed
// extension ext (or null) is known to run (runningCrx: the stored map), else null.
function runningReport(reports, runningCrx, ext) {
  const running = ext && runningCrx[ext.id];
  const report = ext && reports[ext.id];
  return running && report && !report.stale && report.sha256 === running.crxHash && sameVersion(ext.version, running.version) ? report : null;
}

// runningReport of record key's extension, read now. Throws, naming the
// VirusTotal lookup, unless it is of the CRX with hash sha256.
async function reportToLookUp(key, sha256) {
  const { extensionId } = await getRepo(key);
  const [exts, reports, { runningCrx = {} }] = await Promise.all([installedExtensions(), listSecurityReports(), chrome.storage.local.get("runningCrx")]);
  const report = runningReport(reports, runningCrx, exts.get(extensionId) || null);
  if (!report || report.sha256 !== sha256) {
    throw Object.assign(new Error(`Cannot confirm the installed build of ${key} for VirusTotal.`), { code: "VT_BUILD_CHANGED" });
  }
  return report;
}

// Inside the lock: the browser's evidence that extension info.id runs
// info.version (handleExtensionInstalled, reconcileInstalls). applied: the
// pending entries of that version that may be what it installed (mayApply's:
// prompted, newest prompt first, then those in flight; from ofVersion:
// ofVersionLocked's). When they are one CRX (appliedCrx; or one entry),
// commits that build to their records still linked to info.id (each record
// its own entry's tag and digest), else only the version; records which CRX
// the browser runs (runningCrx; removed when none is named), records that
// installs work (no flag banner), and resolves them.
// Some stay pending, as they may still be open, so only their own later
// evidence resolves them (until then they stay candidates for any evidence):
// when several were prompted, the newest prompt may still be unanswered while
// the event came from an earlier accepted one; so may all prompts that may be
// the newest when their order is uncertain (newestPrompts); and one in flight
// has its prompt yet to come (or answered just now: desktop Chromium reports
// an added install before its download completes), unless it is the only one.
// The others are resolved: when applied are one build, the newest is
// confirmed and the rest end; else they all end. Every entry of the extension
// that stays pending gets fromVersion info.version (a later change from it is
// new evidence); prompted ones of older versions end (Chromium refuses a
// downgrade), and the copies of ended entries of this version are deleted
// (tokens left to retry go to retry).
async function settleInstalled(info, ofVersion, applied, now, retry) {
  let resolved = [];
  const crxHash = applied.length ? appliedCrx(applied) : null;
  // An event that names no entry says nothing about which build of its version runs.
  const unknown = !applied.length && buildUnknown(await runningCrxOf(info.id), info);
  if (!unknown) await setRunningCrxLocked(info.id, crxHash ? { version: info.version, crxHash } : null);
  // Three or more prompts can leave middle prompts unanswered after only
  // the newest is retained. Identical retries still identify one CRX. Once
  // different builds are possible, keep only the comparison baseline until
  // a different version is confirmed.
  if (applied.length) {
    const prev = await getSecurityReport(info.id);
    const overlap = prev?.overlapVersion && sameVersion(prev.overlapVersion, info.version);
    const sameBuild = crxHash && (prev?.sha256 === crxHash || applied.some((e) => e.token === prev?.retryToken));
    const mixed = overlap ? prev.stale || !sameBuild : applied.length > 2 && !crxHash;
    if (mixed) {
      await saveSecurityReport(info.id, { ...prev, overlapVersion: info.version, stale: true });
    } else if (crxHash) {
      const scanned = applied.find((e) => e.securityReport);
      if (scanned) {
        const report = comparedReport(scanned.securityReport, prev);
        if (overlap || applied.length > 2) report.overlapVersion = info.version;
        await saveSecurityReport(info.id, report);
      }
    }
  }
  // It may be a build of that version from outside Extainium, so the access
  // recorded for that version no longer says what runs.
  if (!applied.length) {
    for (const record of await listRepos()) {
      const last = record.extensionId === info.id && record.lastAccess;
      if (last && last.extensionId === info.id && sameVersion(last.version, info.version)) await putRepo({ ...record, lastAccess: null });
    }
  }
  if (applied.length) {
    const oneBuild = applied.length === 1 || crxHash !== null;
    const prompted = applied.filter((e) => e.downloadDone);
    const open = prompted.length
      ? [...(prompted.length > 1 ? newestPrompts(prompted) : []), ...applied.filter((e) => !e.downloadDone)]
      : applied.length > 1 ? applied : [];
    resolved = applied.filter((e) => !open.includes(e));
    await chrome.storage.local.remove("installBlocked");
    await chrome.storage.local.set({ installWorkedAt: now });
    const lastAccess = confirmedAccess(applied, info.id, info.version);
    for (const key of new Set(applied.map((e) => e.repoKey).filter(Boolean))) {
      const record = await findRepo(key);
      const entry = applied.find((e) => e.repoKey === key);
      const installed = oneBuild ? entry.installed : { tag: null, digest: null, version: info.version };
      if (record && record.extensionId === info.id) {
        const prevAccess = record.lastAccess || null;
        await putRepo({ ...(record.installError ? withoutInstallError(record) : record), installed, lastAccess });
        const diff = prevAccess && lastAccess ? accessDiff(prevAccess, lastAccess) : null;
        await appendHistoryLocked({
          at: now,
          repoKey: key,
          extensionId: info.id,
          name: info.name || record.name || key,
          action: entry.action || (entry.fromVersion ? "update" : "install"),
          fromVersion: entry.fromVersion ?? null,
          toVersion: info.version,
          tag: installed && installed.tag != null ? installed.tag : null,
          addedPermissions: diff ? diff.added.permissions : [],
          addedHosts: diff ? diff.added.hosts : [],
          addedScripts: diff ? diff.added.scripts : [],
          removedPermissions: diff ? diff.removed.permissions : [],
          removedHosts: diff ? diff.removed.hosts : [],
          removedScripts: diff ? diff.removed.scripts : [],
        });
      }
    }
    const confirmed = oneBuild ? resolved[0] : null;
    for (let e of resolved) {
      e = e === confirmed ? { ...e, confirmedAt: now, signedWith: null } : { ...e, version: null, signedWith: null };
      if (e.downloadDone && e.downloadId !== null && !e.fileGone) {
        e = await deleteCopy(e, { quiet: true });
        if (!e.fileGone) retry.push(e.token);
      }
      await storeInstall(e);
    }
  }
  const done = new Set(resolved.map((e) => e.token));
  for (let e of ofVersion) {
    if (done.has(e.token) || e.version || !e.downloadDone || e.downloadId === null || e.fileGone) continue;
    e = await deleteCopy(e, { quiet: true }); // ended before: its copy goes now
    if (!e.fileGone) retry.push(e.token);
    await storeInstall(e);
  }
  for (const e of await listInstalls()) {
    if (e.extensionId !== info.id || e.confirmedAt || !e.version || !e.installed) continue;
    if (e.downloadDone && orderOrNull(info.version, e.installed.version) > 0) await storeInstall(await endEntry(e));
    else if (e.fromVersion !== info.version) await putInstall({ ...e, fromVersion: info.version });
  }
  await deleteReleasedKeys(now);
}

// Ends a pending entry the browser will not apply; inside the lock. Its copy
// is deleted (the sweep retries when that fails).
async function endEntry(e) {
  const ended = { ...e, version: null, signedWith: null };
  return ended.downloadDone && ended.downloadId !== null && !ended.fileGone ? deleteCopy(ended, { quiet: true }) : ended;
}

// Compares the browser's versions with the pending entries: the browser
// applies a delayed update at its next start without any
// management.onInstalled event (seen on ungoogled-chromium 156). Runs at the
// browser's start (startedAt: when it started) and with the periodic check.
// Per extension: when its version changed since the hand-off of a prompted
// entry of that version (fromVersion), the entries of that version are
// resolved as by an install event (settleInstalled; a same-version rebuild is
// resolved only by its install event, or together with an entry whose
// version change shows). Then a prompted pending entry ends when its
// extension was uninstalled since its hand-off or runs a newer version, and at
// the browser's start when it was prompted before (Chromium applies pending
// updates while it starts, so one not applied then never applies); such an
// entry of the running version that is neither the CRX known to run
// (runningCrx) nor the build its record last confirmed (record.installed) may
// be what that start applied (startedBuildUnknown).
export async function reconcileInstalls({ startedAt = null } = {}) {
  await ready();
  const exts = await installedExtensions();
  const retry = [];
  await withStateLock(async () => {
    const desktop = (await platformOf()) === "desktop";
    const now = Date.now();
    const pending = (await listInstalls()).filter((e) => !e.confirmedAt && e.version && e.installed && e.downloadDone);
    for (const id of new Set(pending.map((e) => e.extensionId))) {
      const ext = exts.get(id);
      if (ext) {
        const ofVersion = await ofVersionLocked(id, ext.version);
        const prompted = ofVersion.filter((e) => e.version && e.downloadDone);
        // By value: confirmOwnInstall reports the manifest's spelling ("1.03"), management the browser's ("1.3").
        if (prompted.some((e) => e.fromVersion !== undefined && !sameVersion(e.fromVersion, ext.version))) {
          await settleInstalled({ id, version: ext.version }, ofVersion, mayApply(ofVersion, now, desktop), now, retry);
        }
      }
      for (const { token } of pending.filter((e) => e.extensionId === id)) {
        const e = await getInstall(token); // settleInstalled may have resolved it
        if (!e || e.confirmedAt || !e.version) continue;
        const uninstalled = !ext && e.fromVersion != null;
        const applied = !!ext && orderOrNull(ext.version, e.version) > 0;
        if (uninstalled || applied || (startedAt !== null && promptTime(e) < startedAt)) {
          if (ext && sameVersion(ext.version, e.version)) {
            // The build is either known to run or indistinguishable from a same-version rebuild.
            await startedBuildUnknown(e, ext);
          } else if (!uninstalled && !applied && e.repoKey) {
            await setInstallFailureLocked(e.repoKey, e.version, `update ${e.repoKey}: the browser did not apply ${e.version}`, now);
          }
          await storeInstall(await endEntry(e));
        }
      }
    }
    if (startedAt !== null) {
      // A restart closes old prompts. Drop their ambiguity marker, but
      // never make a stale baseline visible without fresh confirmation.
      for (const [id, report] of Object.entries(await listSecurityReports())) {
        if (!report.overlapVersion) continue;
        if ((await ofVersionLocked(id, report.overlapVersion)).some((e) => e.version)) continue;
        const { overlapVersion, retryToken, ...baseline } = report;
        if (baseline.sha256) await saveSecurityReport(id, baseline);
        else await deleteSecurityReport(id);
      }
    }
    await deleteReleasedKeys(now);
  });
  await refreshBadge();
  await retryDeletes(retry);
}

// Inside the lock, for reconcileInstalls: pending entry e of the version ext
// runs was ended by a browser start, which may have applied it without an
// event (no event names it). Unless e is the CRX known to run (runsItsCrx) or,
// with no CRX on record (runningCrx), the build its record last confirmed (by
// digest; then the start changed nothing), the build that runs becomes
// unknown (runningCrx crxHash null), and the record's lastAccess of that version stays only when e's access is the
// same (confirmedAccess's rule), else it is null: the access of the build that
// may run is not known. record.installed stays: the last build confirmed.
async function startedBuildUnknown(e, ext) {
  const running = await runningCrxOf(ext.id);
  if (runsItsCrx(e, running, ext)) return;
  const record = (await listRepos()).find((r) => r.extensionId === ext.id) || null;
  if (!running && record && e.installed.digest != null && isBuild(e.installed, record.installed)) return;
  await setRunningCrxLocked(ext.id, { version: ext.version, crxHash: null });
  const last = record && record.lastAccess;
  if (!last || last.extensionId !== ext.id || !sameVersion(last.version, ext.version)) return;
  const kept = confirmedAccess([{ access: { permissions: last.permissions, hosts: last.hosts, scripts: last.scripts } }, e], ext.id, last.version);
  if (!kept) await putRepo({ ...record, lastAccess: null });
}

// Deletes copies of prompts once their grace period passed and of failed
// installs, retries failed deletions, and forgets finished entries. A
// hand-off whose page went away before its download ended never records the
// end; the sweep reads it from the browser (completedAt: the browser's
// completion time is the prompt's), and on desktop reads whether a prompt
// held it (readPromptHold), on the entry read under the lock. It drops the
// refusalCandidate of entries stored by earlier versions (a 3 s rule from the
// download's start, judged by the copy): read under today's rule it would
// misreport a prompt cancelled after a second or two. Pending entries are
// never ended here (reconcileInstalls).
export async function sweepDownloads(now = Date.now()) {
  await ready();
  await withStateLock(async () => {
    const needsFlag = flagReader(); // read once when an entry's end is found
    for (let e of await listInstalls()) {
      // A pending install of a repo that is no longer tracked.
      if (e.repoKey && !(await findRepo(e.repoKey))) e = detached(e);
      if (e.downloadId === null && e.blobUrl && !e.downloadDone && !inFlight(e, now)) {
        // Past NO_DOWNLOAD_ID_MS its page went away (before that its hand-off
        // may still be running, and owns the download), maybe after the
        // browser started the download and before onStarted recorded the ID:
        // the browser's download from its blob URL is the entry's.
        const [item] = await chrome.downloads.search({ url: e.blobUrl });
        if (item) e = adopted(e, item);
      }
      if (e.downloadId === null) {
        // Its hand-off may still wait for its download ID (onStarted records
        // it); past NO_DOWNLOAD_ID_MS its page went away, and the browser has
        // no download from its blob URL, so none can start (the blob URL died
        // with the page): failed, nothing to delete.
        if (!inFlight(e, now)) {
          if (e.repoKey) await setInstallFailureLocked(e.repoKey, e.version, `download ${e.repoKey}: the download did not start`, now);
          await removeInstall(e.token);
        } else await putInstall(e);
        continue;
      }
      let failed = false;
      if (!e.downloadDone && !e.fileGone) {
        const [item] = await chrome.downloads.search({ id: e.downloadId });
        if (item && item.state === "in_progress") {
          await putInstall(e); // in flight: its copy stays, and it holds its key
          continue;
        }
        ({ entry: e, failed } = await downloadEnded(e, item || null, item ? item.state : null, now, needsFlag));
      }
      if ("refusalCandidate" in e) {
        const { refusalCandidate, ...rest } = e; // an earlier version's (see above)
        e = rest;
      }
      const due = e.confirmedAt || failed || now - promptTime(e) >= PENDING_GRACE_MS;
      if (!e.fileGone && due) e = await deleteCopy(e);
      await storeInstall(e);
    }
    await deleteReleasedKeys(now);
    // Entries whose copy is gone only wait for the browser's evidence: no sweep needed.
    if ((await listInstalls()).some((e) => !e.fileGone)) await armSweep();
  });
  await refreshBadge();
}

// Schedules the next sweepDownloads (the service worker runs it on SWEEP_ALARM);
// re-creating the alarm moves it, so at most one is pending.
function armSweep() {
  return chrome.alarms.create(SWEEP_ALARM, { delayInMinutes: PENDING_GRACE_MS / 60000 + 0.5 });
}

// Turns a .crx or .zip into an installable CRX after checking the archive.
// A CRX must pass signature verification (verifyCrx, with verifyOptions).
// Zips are signed with keyPkcs8. name: the file's name for errors.
// Returns { crx, extensionId, manifest, entries (the CRX's zip entries) }.
async function prepare(bytes, keyPkcs8, name, verifyOptions = {}) {
  if (isCrx(bytes)) {
    const extensionId = await verifyCrx(bytes, name, verifyOptions);
    const entries = parseZip(zipFromCrx(bytes));
    await verifyZip(entries);
    return { crx: bytes, extensionId, manifest: await readManifest(entries), entries };
  }
  const pkcs8 = base64Decode(keyPkcs8);
  const { bytes: zip, manifest } = await normalizeExtensionZip(bytes);
  const { spki } = await importSigningKey(pkcs8);
  return { crx: await packCrx3(zip, pkcs8), extensionId: await extensionIdFromSpki(spki), manifest };
}

function identityError(key, record) {
  const c = record.identityChange;
  return installRefusal(`install ${key}: ${c.asset}${c.tag ? ` (${c.tag})` : ""} installs as extension ${c.to}, not as the installed ${c.from}; confirm the identity change first`);
}

// Inside handOff's lock, for an install of tracked repo key: links the record
// to extensionId, unless it is linked to another installed extension (exts):
// then record.identityChange { from, to: extensionId, ...change } is set and
// that record returned. Throws, changing nothing, when another record follows
// extensionId (refuseTrackedLocked, "install <key>: ...").
async function claimLocked({ key, change }, extensionId, exts) {
  const r = await getRepo(key);
  if (r.extensionId !== extensionId) await refuseTrackedLocked(`install ${key}`, key, extensionId);
  if (r.extensionId && r.extensionId !== extensionId && exts.has(r.extensionId)) {
    const next = { ...r, identityChange: { from: r.extensionId, to: extensionId, ...change } };
    await putRepo(next);
    return next;
  }
  if (r.extensionId !== extensionId) await putRepo({ ...r, extensionId });
  return null;
}

// ---- Access an update asks for ----
// Before a tracked extension's update is handed to the browser, the access its
// manifest asks for (access.js accessOf) is compared with what the installed
// extension holds. More access is not handed off silently: the record keeps
// accessReview { extensionId, version, tag (GitHub release, else null),
// fromVersion (the installed version it was compared with), permissions,
// hosts, scripts (what is new, access.js), scriptsUnknown (the installed
// version's content script sites are not known, so the scripts may not be
// new), explicit (asked for by Install a specific release), at } for the card,
// until the user installs it anyway (the hand-off clears it) or dismisses it
// (dismissAccessReview). Each hand-off entry keeps the access of its package
// (access); once the browser's evidence confirms an install (settleInstalled),
// the record keeps lastAccess { extensionId, version, permissions, hosts,
// scripts }: the access of the package that runs, or null when the pending
// packages of that version differ in access (the evidence names no build).
// A build whose scan needs a confirmation is held the same way (reviewBuildNow):
// the record keeps securityReview { crxHash (sha256 of the CRX, the only build
// a confirmation counts for), extensionId, version, tag, fromVersion (null:
// not installed), explicit, riskLevel, score, malicious (VirusTotal
// detections), findings (the most severe), acceptedAccess (the new access the
// user agreed to before this question, or null), at } until the hand-off or
// dismissSecurityReview. A record holds one of the two reviews at a time.
// All are absent in older records; lastAccess is in backups, a review is
// not (it names a build of this device's last attempt and is worked out again
// at the next install).

// The access the installed extension ext of record holds, as far as
// Extainium can tell: chrome.management's permissions and hostPermissions,
// with the access of the package Extainium last handed off when the browser
// runs that version (management reports the granted access; a host the user
// withheld, or a permission this browser does not know, would otherwise count
// as new at every update), and Extainium's own manifest for itself.
// Returns { access, scriptsKnown }: scriptsKnown is true when a package
// manifest of the running version is part of it. Without one, the installed
// content script sites are unknown (management's hostPermissions list only
// active explicit hosts, management_api.cc CreateExtensionInfo), so every
// script site of the update counts as new, marked scriptsUnknown.
// lastAccess of older versions (no scripts list) was recorded at the hand-off,
// not on the browser's evidence, and is not used.
function installedAccess(record, ext) {
  const parts = [accessOfInstalled(ext)];
  const last = record.lastAccess;
  const recorded = !!last && last.extensionId === ext.id && Array.isArray(last.scripts) && sameVersion(last.version, ext.version);
  if (recorded) parts.push(last);
  const self = ext.id === chrome.runtime.id;
  if (self) parts.push(accessOf(chrome.runtime.getManifest()));
  return { access: parts.filter(Boolean).reduce(mergeAccess, { permissions: [], hosts: [], scripts: [] }), scriptsKnown: recorded || self };
}

// Inside the lock, for settleInstalled: the lastAccess of record key's
// extension id running version, from the applied entries (those that may be
// what the browser installed): their access when they all agree, else null.
function confirmedAccess(applied, id, version) {
  const [first] = applied.map((e) => e.access);
  const same = !!first && applied.every((e) => e.access && JSON.stringify(e.access) === JSON.stringify(first));
  return same ? { extensionId: id, version, permissions: first.permissions, hosts: first.hosts, scripts: first.scripts } : null;
}

// Inside an operation, before the hand-off of crx, a build of tracked record
// key: decides whether the user has to agree to it first. Returns one of
// - { accessReview }: it asks for access the installed extension does not hold
//   (newAccessNow) and that acceptAccess does not cover;
// - { securityReview }: its scan needs a confirmation (shouldGateSecurityReport)
//   and acceptSecurityRisk is not one for this CRX;
// - { scan }: nothing to ask; the report that handOff takes.
// acceptAccess, acceptSecurityRisk: the review the user agreed to, or null.
// verifiedHash: the CRX's sha256 when it is already verified. The scan runs
// once; when it fails this throws, before anything is written or handed off.
async function reviewBuildNow(key, crx, build, { acceptAccess = null, acceptSecurityRisk = null, verifiedHash = null } = {}) {
  const crxHash = verifiedHash ?? await sha256Hex(crx);
  // Another build than the one confirmed is reviewed from the start, also its access.
  const confirmed = acceptSecurityRisk?.crxHash === crxHash;
  const acceptedAccess = confirmed ? acceptSecurityRisk.acceptedAccess : acceptAccess;
  const accessReview = await newAccessNow(key, build, acceptedAccess);
  if (accessReview) return { accessReview };
  const scan = await scanArchive(crx, { sha256: crxHash });
  const { extensionId, manifest, tag, explicit = false } = build;
  const report = comparedReport(scan, await getSecurityReport(extensionId));
  if (confirmed || !shouldGateSecurityReport(report)) return { scan };
  const ext = (await installedExtensions()).get(extensionId);
  return { securityReview: {
    crxHash, extensionId, version: manifest.version, tag, fromVersion: ext ? ext.version : null, explicit,
    riskLevel: report.riskLevel, score: report.score, malicious: report.vt?.malicious ?? 0, findings: report.findings.slice(0, 8),
    acceptedAccess: acceptedAccess && { permissions: acceptedAccess.permissions, hosts: acceptedAccess.hosts, scripts: acceptedAccess.scripts },
    at: Date.now(),
  } };
}

// reviewBuildNow for a build of the record's source. The review it returns, if
// any, is kept on the record in place of an earlier one: the card asks about
// one build at a time.
async function reviewSourceBuildNow(key, crx, build, options) {
  const { scan, accessReview = null, securityReview = null } = await reviewBuildNow(key, crx, build, options);
  if (scan) return { scan };
  await patchRepo(key, { accessReview, securityReview });
  return { review: accessReview ? { accessReview } : { securityReview } };
}

// The review of access for reviewBuildNow, or null: for a first install (the
// browser's own prompt lists everything), when nothing is new, and when accept
// includes all that is. Stores nothing.
async function newAccessNow(key, { extensionId, manifest, tag, explicit = false }, accept) {
  const ext = (await installedExtensions()).get(extensionId);
  if (!ext) return null;
  const { access, scriptsKnown } = installedAccess(await getRepo(key), ext);
  const added = accessIncrease(access, accessOf(manifest));
  if (isEmptyAccess(added)) return null;
  if (accept && typeof accept === "object" && coversAccess(accept, added)) return null;
  return {
    extensionId, version: manifest.version, tag, fromVersion: ext.version,
    permissions: added.permissions, hosts: added.hosts, scripts: added.scripts, scriptsUnknown: !scriptsKnown && added.scripts.length > 0,
    explicit, at: Date.now(),
  };
}

// Inside handOff's lock, once the download of a package of record key
// completed: ends any pending access or security review (the user agreed, or nothing was new).
async function endReviewsLocked(key) {
  const r = await findRepo(key);
  if (r && (r.accessReview || r.securityReview)) await putRepo({ ...r, accessReview: null, securityReview: null });
}

// "Not now" on a card's access notice: forgets record key's accessReview. The
// next install of that build compares again and asks again.
export const dismissAccessReview = operation((key) => withStateLock(async () => {
  const r = await findRepo(key);
  if (r && r.accessReview) await putRepo({ ...r, accessReview: null });
}));

// "Cancel" on a card's security review notice: forgets record key's securityReview.
export const dismissSecurityReview = operation((key) => withStateLock(async () => {
  const r = await findRepo(key);
  if (r && r.securityReview) await putRepo({ ...r, securityReview: null });
}));

// The last failed install or update of record key, kept until a later attempt
// succeeds or the browser confirms one: { version, at, message } or absent.
// Written inside withStateLock by setInstallFailureLocked (a failure found
// while the lock is already held) or by saveInstallOutcome. Not part of backups.
async function setInstallFailureLocked(key, version, error, at = Date.now()) {
  if (!key) return;
  const record = await findRepo(key);
  if (!record) return;
  const v = version ?? (record.latest ? (record.latest.version ?? record.latest.tag ?? null) : null);
  const message = String((error && error.message) || error || "unknown error");
  await putRepo({ ...record, installError: { at, version: v, message } });
}

// A storage failure after download start must not make Android Update all
// lose track of a possible prompt. Propagate both failures and its token.
async function saveInstallOutcome(key, token, failure = null) {
  try {
    if (failure) await withStateLock(() => setInstallFailureLocked(key, null, failure));
    else await clearInstallFailure(key);
  } catch (storageError) {
    const message = `save install outcome for ${key}: ${storageError.message}`;
    const error = failure
      ? new AggregateError([failure, storageError], `${failure.message}; ${message}`)
      : new Error(message, { cause: storageError });
    if (token) error.handOffToken = token;
    throw error;
  }
}

// A refusal leaves the last install failure intact. Never classify by message:
// an asset name can contain the same words as a refusal.
function installRefusal(message) {
  return Object.assign(new Error(message), { installRefused: true });
}

async function clearInstallFailure(key) {
  if (!key) return;
  await withStateLock(async () => {
    const record = await findRepo(key);
    if (!record || !record.installError) return;
    const { installError, ...rest } = record;
    await putRepo(rest);
  });
}

const withoutInstallError = ({ installError, ...rest }) => rest;

// Hands the matching asset of release `tag` (default: latest) to the browser.
// Page only. onProgress(text) reports the current step. The install counts
// once the browser confirms it (handleExtensionInstalled); until then the view
// shows it as pendingInstall. Returns { extensionId, version, name }.
// A CWS or update-URL record (no tag) installs the newest build its server
// announces (installSourceNow).
// An update that asks for more access than the installed extension holds is
// not handed off (reviewBuildNow): the result is then { extensionId,
// version, name, accessReview } and nothing was installed, unless
// options.acceptAccess (the accessReview the user agreed to, "Install
// anyway") includes all of what it asks for. Likewise { ..., securityReview }
// for a build whose scan needs a confirmation, unless
// options.acceptSecurityRisk is the securityReview of that very CRX.
export const installRelease = operation(async (key, tag, onProgress, options) => {
  const { token, ...result } = await attemptInstall(key, tag, onProgress, options);
  return result;
});

// installRelease whose result keeps the hand-off's token (handOffState). It
// takes no accepted access: a build that asks for more always gives accessReview.
export const installReleaseWithToken = operation((key, tag, onProgress) => attemptInstall(key, tag, onProgress));

// Inside an operation, keep the token so Update all can check its own prompt.
async function attemptInstall(key, tag, onProgress, options) {
  const record = await getRepo(key);
  if (!isReleaseSource(record.source)) {
    if (tag) throw new Error(`install ${key}: not a GitHub repo, so there is no release ${tag}`);
    // Check failures belong to record.error. Even a rejected check must not
    // replace an earlier install failure.
    const error = (await checkSourcesNow([record])).get(key);
    if (error) throw Object.assign(new Error(`install ${key}: ${error.message}`, { cause: error }), { checkError: error.message, neededOrigins: error.neededOrigins });
  }
  let result;
  try {
    result = await installReleaseNow(key, record, tag, onProgress, options);
  } catch (e) {
    // Keep download, verification and hand-off failures for the next page, then
    // propagate the original error (including its context and structured fields).
    if (!e.held && !e.trackedKey && !e.installRefused) await saveInstallOutcome(key, e.handOffToken, e);
    throw e;
  }
  if (!result.accessReview && !result.securityReview) await saveInstallOutcome(key, result.token);
  return result;
}

async function installReleaseNow(key, record, tag, onProgress = () => {}, accept = {}) {
  if (!isReleaseSource(record.source)) return installSourceNow(key, onProgress, accept);
  if (record.identityChange) throw identityError(key, record);
  let release;
  if (tag) {
    release = (record.releases || []).find((r) => r.tag === tag);
    if (!release) throw installRefusal(`install ${key}: no release ${tag}`);
  } else {
    const latest = latestFor(record);
    if (!latest) throw installRefusal(`install ${key}: no release has an asset matching ${record.template}`);
    await refuseHeld(key);
    release = latest.release;
  }
  const assets = matchAssets(release, record.template);
  if (assets.length !== 1) {
    throw installRefusal(`install ${key} ${release.tag}: template ${record.template} matches ${assets.length} assets`);
  }
  const asset = assets[0];
  onProgress(`Downloading ${asset.name}…`);
  const bytes = await assetBytes(key, record, asset);
  // The download checked a digest GitHub publishes (downloadAsset). Without
  // one, the release's checksum file is used: a failure to read or match it
  // stops the install; a release that publishes no checksum for the file does not.
  let verifiedHash = isForgeSource(record.source) ? null : extractExpectedSha256(asset);
  if (record.source === "customUrl" && verifiedHash) {
    await verifySha256(bytes, verifiedHash, asset.name, "the custom feed");
  }
  const checksumAsset = verifiedHash ? null : findChecksumAsset(release, asset.name);
  if (checksumAsset) {
    onProgress(`Checking ${checksumAsset.name}…`);
    const checksumText = new TextDecoder().decode(await assetBytes(key, record, checksumAsset));
    verifiedHash = extractExpectedSha256(asset, checksumText, checksumAsset.name);
    if (verifiedHash) await verifySha256(bytes, verifiedHash, asset.name, checksumAsset.name);
  }
  const keyPkcs8 = isCrx(bytes) ? null : await ensureSigningKey(key);
  onProgress(keyPkcs8 ? "Packing and signing CRX…" : "Checking CRX…");
  const { crx, extensionId, manifest } = await prepare(bytes, keyPkcs8, asset.name);
  // An asset of another installed extension is an identity change, and an ID
  // another record follows is refused: both decided before any review writes
  // to the record. A new ID is linked only at the hand-off (claimLocked again
  // there, under the same lock as the hand-off entry, against races).
  const exts = await installedExtensions();
  if (record.extensionId && record.extensionId !== extensionId && exts.has(record.extensionId)) {
    const changed = await withStateLock(() => claimLocked({ key, change: { tag: release.tag, asset: asset.name } }, extensionId, exts));
    if (changed) {
      await refreshBadge();
      throw identityError(key, changed);
    }
  } else if (record.extensionId !== extensionId) {
    await withStateLock(() => refuseTrackedLocked(`install ${key}`, key, extensionId));
  }
  const { scan, review } = await reviewSourceBuildNow(key, crx, { extensionId, manifest, tag: release.tag, explicit: !!tag }, {
    ...accept,
    // Repacking a zip creates a new CRX with a different hash.
    verifiedHash: crx === bytes ? verifiedHash : null,
  });
  if (review) return { extensionId, version: manifest.version, name: manifest.name, ...review };
  onProgress("Handing the CRX to the browser…");
  const { token } = await handOff(crx, {
    scan, repoKey: key, extensionId, manifest,
    installed: { tag: release.tag, digest: asset.digest, version: manifest.version, ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}) },
    claim: { key, keyPkcs8, change: { tag: release.tag, asset: asset.name } },
  });
  return { extensionId, version: manifest.version, name: manifest.name, token };
}

// True when trackedView entry v's latest build is in a pending hand-off (in
// flight or prompted): a release record's build (GitHub, GitLab, Forgejo) by
// its release tag, another by version value (as the UI's waitingForBrowser).
export const handingOffLatest = (v) => !!v.pendingInstall && (isReleaseSource(v.source)
  ? v.pendingInstall.tag === v.latest.tag
  : sameVersion(v.pendingInstall.version, v.latest.version));

// True when installUpdate would hand off trackedView entry v's update.
export const offersUpdate = (v) => v.state === "update" && v.canInstall && !handingOffLatest(v);

// Updates record key as installRelease does (also its accessReview and securityReview results), but only while trackedView still
// offers that update, decided inside the operation (so under the lock that
// orders it after any other install): its state is "update", it can install,
// and its latest build is in no pending hand-off. Returns installRelease's
// result with the hand-off token if handed off, or null when there is nothing
// to update (any more): the popup's
// row Update and its Update all queue (options.js), which may run in several
// pages at once, so each update is handed to the browser once.
export const installUpdate = operation(async (key, onProgress) => {
  const v = (await trackedView()).find((x) => x.key === key);
  if (!v || !offersUpdate(v)) return null;
  try {
    return await attemptInstall(key, undefined, onProgress);
  } catch (e) {
    // A source's re-check found a newer version that is held back: nothing to update.
    if (e.held) return null;
    throw e;
  }
});

// The popup's Update all request to the Extensions tab it opens: the record
// keys, kept in chrome.storage.session (extension pages only; gone when the
// browser quits) under a random token that the tab's URL carries
// (options.html#update=<token>). The tab takes it once (takeUpdateRequest);
// a page opened with any other fragment, also by another extension, gets
// nothing. One request at a time: a newer popup click replaces it.
const UPDATE_REQUEST = "updateRequest";
export const UPDATE_REQUEST_MAX_AGE_MS = 5 * 60 * 1000;

// Stores the request for keys; returns its token.
export async function requestUpdates(keys, now = Date.now()) {
  const token = crypto.randomUUID();
  await chrome.storage.session.set({ [UPDATE_REQUEST]: { token, keys, at: now } });
  return token;
}

// The keys of the request with token, removing it; null when there is none
// with that token or it is older than UPDATE_REQUEST_MAX_AGE_MS (then dropped).
export function takeUpdateRequest(token, now = Date.now()) {
  return withStateLock(async () => {
    const { [UPDATE_REQUEST]: req } = await chrome.storage.session.get(UPDATE_REQUEST);
    if (!req) return null;
    const expired = now - req.at > UPDATE_REQUEST_MAX_AGE_MS;
    if (req.token !== token && !expired) return null;
    await chrome.storage.session.remove(UPDATE_REQUEST);
    return expired ? null : req.keys;
  });
}

// Installs a CWS or update-URL build after attemptInstall rechecked it
// (CRX URLs are version-specific). Downloads the announced codebase, checks
// its size and SHA-256 against the announcement, verifies the CRX (for the
// CWS also Google's publisher proof), its ID (the record's) and its version
// (the announced one), then hands it to the browser. Returns { extensionId, version, name }.
async function installSourceNow(key, onProgress, accept) {
  const what = `install ${key}`;
  const record = await getRepo(key);
  const cws = record.source === "cws";
  if (record.unavailable) {
    throw installRefusal(`${what}: ${cws ? "the Chrome Web Store" : new URL(record.updateUrl).host} offers no build of this extension to this browser`);
  }
  const latest = record.latest;
  if (!latest.codebase) throw installRefusal(`${what}: the update server offers nothing newer than the installed version ${latest.version}`);
  // The check may have found a newer version that is held back (paused, or
  // younger than the minimum release age): it is refused before any review or hand-off.
  await refuseHeld(key);
  const missing = await missingOriginsOf([originOf(latest.codebase)]);
  if (missing.length) throw missingHostError(missing, `${what}: `);
  onProgress(`Downloading ${record.name || record.id} ${latest.version}…`);
  let bytes;
  try {
    bytes = new Uint8Array(await (await fetchFrom(latest.codebase)).arrayBuffer());
  } catch (e) {
    await rememberOrigins(key, e.neededOrigins || []);
    throw Object.assign(new Error(`download ${key} ${latest.version}: ${e.message}`, { cause: e }), { neededOrigins: e.neededOrigins });
  }
  if (latest.size !== null && bytes.length !== latest.size) {
    throw new Error(`${what}: downloaded ${bytes.length} bytes, the update server announced ${latest.size}`);
  }
  const digest = await sha256Hex(bytes);
  if (latest.hash !== null && digest !== latest.hash) {
    throw new Error(`${what}: the download's sha256 ${digest} does not match the announced ${latest.hash}`);
  }
  if (!isCrx(bytes)) throw new Error(`${what}: the download from ${new URL(latest.codebase).host} is not a CRX file`);
  onProgress("Checking CRX…");
  const { crx, extensionId, manifest, entries } = await prepare(bytes, null, `${key} ${latest.version}`, { publisherProof: cws });
  if (extensionId !== record.id) throw new Error(`${what}: the CRX installs as extension ${extensionId}, not as ${record.id}`);
  if (!sameVersion(manifest.version, latest.version)) {
    throw new Error(`${what}: the CRX holds version ${JSON.stringify(manifest.version)}, the update server announced ${latest.version}`);
  }
  const name = (await manifestName(manifest, entries)) || record.name || record.id;
  await patchRepo(key, { name });
  const { scan, review } = await reviewSourceBuildNow(key, crx, { extensionId, manifest, tag: null }, { ...accept, verifiedHash: digest });
  if (review) return { extensionId, version: manifest.version, name, ...review };
  onProgress("Handing the CRX to the browser…");
  const { token } = await handOff(crx, {
    scan, repoKey: key, extensionId, manifest: { ...manifest, name },
    installed: { tag: null, digest: `sha256:${digest}`, version: manifest.version },
  });
  return { extensionId, version: manifest.version, name, token };
}

// Starts tracking an installed extension through its own update server:
// a "cws" record when its update URL is the CWS, an "updateUrl" record for
// another https update URL (Extainium itself included). Assumes the UI was
// granted installedOverview's needsOrigins (else the first check fails and
// nothing is added). Returns the record's key.
export const trackInstalled = originOperation(async (id) => {
  const ext = (await installedExtensions()).get(id);
  if (!ext) throw new Error(`track ${id}: no installed extension has this ID`);
  const kind = installedKind(ext, null);
  const canTrack = canTrackOf(ext, kind);
  if (canTrack === "cws") return addSourceRecordNow(newSourceRecord("cws", id, { name: ext.name }), `track ${id}`);
  if (canTrack === "updateUrl") {
    return addSourceRecordNow(newSourceRecord("updateUrl", id, { updateUrl: ext.updateUrl, name: ext.name }), `track ${id}`);
  }
  const why = kind === "browser" ? "the browser provides it"
    : kind === "unmanaged" ? "it has no update URL; link it to a repository instead"
      : `its update URL is not https: ${JSON.stringify(ext.updateUrl)}`;
  throw new Error(`track ${id}: ${ext.name} cannot be tracked through its own update server: ${why}`);
});

// Starts tracking a GitHub, GitLab, or Forgejo repo for an installed extension
// without an update URL ("unmanaged"), linked to its ID.
export const linkInstalledToGithub = originOperation(async (id, text) => {
  const parsed = parseSourceInput(text);
  if (parsed.source !== "github" && !isForgeSource(parsed.source)) {
    throw new Error(`link ${id}: not a supported repository: "${String(text).trim()}"`);
  }
  const fresh = isForgeSource(parsed.source)
    ? newForgeRecord(parsed.source, parsed.host, parsed.path)
    : newRecord(parsed.owner, parsed.repo);
  const key = repoKey(fresh);
  const what = `link ${id} to ${key}`;
  const ext = (await installedExtensions()).get(id);
  if (!ext) throw new Error(`${what}: no installed extension has this ID`);
  const kind = installedKind(ext, null);
  if (kind !== "unmanaged" && !(kind === "selfUpdating" && !isHttpsUrl(ext.updateUrl))) {
    throw new Error(`${what}: ${ext.name} ${kind === "browser" ? "is provided by the browser" : `updates from its own update URL ${ext.updateUrl}; track it instead`}`);
  }
  return addSourceRecordNow({ ...fresh, extensionId: id }, what);
});

// runtime.onInstalled of Extainium itself (details): an update of Extainium
// (reason "update") is the install event of the build Extainium handed to the
// browser, which the old instance never got (it was replaced before
// management.onInstalled could reach it): handled as handleExtensionInstalled
// for the running version. Any other start is no install event; a version
// that changed since the hand-off is reconcileInstalls's evidence. Returns
// true when a pending install of that version was resolved.
export async function confirmOwnInstall(details) {
  await ready();
  if (!details || details.reason !== "update") return false;
  const id = chrome.runtime.id;
  const { version } = chrome.runtime.getManifest();
  const waiting = (await listInstalls()).some((e) => e.extensionId === id && !e.confirmedAt && e.version && e.installed && sameVersion(e.installed.version, version));
  if (waiting) await handleExtensionInstalled({ id, version });
  return waiting;
}

// ---- Extainium itself ----

// Storage key: set when the user removed Extainium's own record (removeRepo),
// however it was created; trackSelf never tracks it again after that.
const SELF_OPT_OUT = "selfOptOut";

// On desktop browsers other than Titanium (installNeedsFlag), nothing updates
// Extainium by itself, so it follows its own https update_url, as
// trackInstalled would: runs at every start, unless the user ever removed
// Extainium's record (SELF_OPT_OUT) or it is tracked already. A first check
// that fails throws (its record is removed unless it waits for host access)
// and is tried again at the next start. On Titanium the browser's own updater
// updates it. Returns the new record's key, or null.
export const trackSelf = originOperation(async () => {
  if ((await chrome.storage.local.get(SELF_OPT_OUT))[SELF_OPT_OUT]) return null;
  if (!(await installNeedsFlag())) return null;
  const id = chrome.runtime.id;
  if ((await listRepos()).some((r) => r.extensionId === id)) return null;
  const ext = (await installedExtensions()).get(id);
  if (!ext || canTrackOf(ext, installedKind(ext, null)) !== "updateUrl") return null;
  return addSourceRecordNow(newSourceRecord("updateUrl", id, { updateUrl: ext.updateUrl, name: ext.name }), `track ${id}`);
});

// signWith value that picks the file key of an extension: FILE_KEY_CHOICE + ID.
export const FILE_KEY_CHOICE = "file:";

// Installs a local .crx/.zip. A zip is signed with the key signWith names:
// a tracked repo's ("owner/repo"; the install then belongs to that repo, and
// an ID other than the repo's installed one needs confirmIdentityChange
// first), a file key (FILE_KEY_CHOICE + extension ID, see fileKeysView), or,
// when signWith is empty, a new key. A zip installed without a repo keeps its
// key in the file-key store, so it is exported and can be attached later by
// trackInstalledFile. A CRX carries its author's key and never belongs to a
// tracked repo: signWith is ignored for it. Page only.
// Returns { extensionId, keyPkcs8 (key of an install without a repo, or null),
// installed, name, token, repoKey: the tracked repo the install belongs to, or
// null, promptAt: when the browser's prompt appeared (as in trackedView's
// pendingInstall), confirmed: the browser already reported the install,
// fromVersion: the extension's version at the hand-off, or null,
// securityReport: the scan of the CRX handed off (scanner.js scanArchive, with
// diff: diffSecurityReports against the last confirmed build) }.
export const installFile = operation(async (bytes, filename, signWith) => {
  const crxFile = isCrx(bytes);
  const fileKeyId = !crxFile && signWith && signWith.startsWith(FILE_KEY_CHOICE) ? signWith.slice(FILE_KEY_CHOICE.length) : null;
  const repo = crxFile || fileKeyId ? null : signWith || null;
  let keyPkcs8 = null;
  if (fileKeyId) {
    keyPkcs8 = await getFileKey(fileKeyId);
    if (!keyPkcs8) throw new Error(`install ${filename}: no file key is stored for extension ${fileKeyId}`);
  } else if (repo) {
    keyPkcs8 = await getSigningKey(repo);
    if (!keyPkcs8) throw new Error(`install ${filename}: tracked repo ${repo} has no signing key`);
  } else if (!crxFile) {
    keyPkcs8 = base64Encode((await generateSigningKey()).pkcs8);
  }
  const { crx, extensionId, manifest } = await prepare(bytes, keyPkcs8, filename);
  const installed = { tag: null, digest: null, version: manifest.version };
  const { token, promptAt, confirmed, fromVersion, securityReport } = await handOff(crx, {
    scan: await scanArchive(crx),
    repoKey: repo, extensionId, manifest: { ...manifest, name: manifest.name || filename }, installed,
    claim: repo ? { key: repo, keyPkcs8, change: { tag: null, asset: filename } } : null,
    newFileKey: repo || fileKeyId ? null : keyPkcs8,
  });
  return { extensionId, keyPkcs8: repo ? null : keyPkcs8, installed, name: manifest.name, token, repoKey: repo, promptAt, confirmed, fromVersion, securityReport };
});

// The file keys (zips installed from a file without a repo), for the sign-with
// choice of installFile: [{ value (the signWith value), extensionId, name,
// version }], name and version of the installed extension or null.
export async function fileKeysView() {
  await ready();
  const [fileKeys, exts] = await Promise.all([listFileKeys(), installedExtensions()]);
  return Object.keys(fileKeys).sort().map((id) => {
    const ext = exts.get(id);
    return { value: FILE_KEY_CHOICE + id, extensionId: id, name: ext ? ext.name : null, version: ext ? ext.version : null };
  });
}

// Deletes the file key of extension extensionId (see fileKeysView). A zip
// signed for it later gets a new key, so it installs as a different extension.
export const forgetFileKey = operation((extensionId) => withStateLock(async () => {
  if (!(await getFileKey(extensionId))) throw new Error(`forget file key: no file key is stored for extension ${extensionId}`);
  await removeFileKey(extensionId);
}));

// Starts tracking a repo for an extension installed from a file. The record,
// the file's signing key (from the file-key store, or fileResult.keyPkcs8)
// and the link to its ID are written in one locked step, before the network
// check: a stored repo key is never overruled, and the file's key is never
// lost. The key moves from the file-key store to the repo; unconfirmed
// installs signed with it then hold it as the repo's key. When the first
// check fails and the record is removed again, the key and those installs
// return to where they were in the same locked step, so the key is never in
// two places nor lost: the repo key goes only while it is still the one
// created here, and the file key comes back only while no repo owns the key.
export const trackInstalledFile = originOperation(async (input, fileResult) => {
  const { owner, repo } = parseRepo(input);
  const key = repoKey({ owner, repo });
  const exts = await installedExtensions();
  const id = fileResult.extensionId;
  const created = await withStateLock(async () => {
    if (await findRepo(key)) throw new Error(`track ${key}: ${key} is already tracked`);
    const stored = await getFileKey(id);
    const fileKey = stored || fileResult.keyPkcs8;
    const before = fileKey ? await getSigningKey(key) : null;
    if (fileKey && !stored && before !== fileKey) {
      const other = Object.entries(await listSigningKeys()).find(([, v]) => v === fileKey);
      if (other) throw new Error(`track ${key}: the file's key (extension ${id}) is already the signing key of ${other[0]}`);
    }
    await refuseTrackedLocked(`track ${key}`, key, id);
    let createdKey = null;
    if (fileKey) {
      const kept = await putSigningKeyIfAbsent(key, fileKey);
      if (kept !== fileKey) {
        throw new Error(`track ${key}: a different signing key (extension ${await idOfKey(kept)}) is stored for this repo; the file was signed as ${id}`);
      }
      if (!before) createdKey = fileKey;
      await removeFileKey(id);
    }
    const entry = await getInstall(fileResult.token);
    let installed = null;
    if (entry && (entry.confirmedAt || runsItsCrx(entry, await runningCrxOf(id), exts.get(id) || null))) installed = entry.installed;
    else if (sameVersion(exts.get(id)?.version, fileResult.installed.version) && !entry) installed = fileResult.installed;
    const attached = [];
    for (const e of await listInstalls()) {
      if (e.confirmedAt || e.extensionId !== id) continue;
      const own = e.token === fileResult.token;
      if (!own && (e.repoKey !== null || !e.version || !fileKey)) continue;
      attached.push(e);
      await putInstall({ ...e, repoKey: own ? key : e.repoKey, signedWith: fileKey && e.version ? key : null });
    }
    await putRepo({ ...newRecord(owner, repo), extensionId: id, installed });
    return { stored, createdKey, attached };
  });
  await checkNewRepo(key, async () => {
    if (created.createdKey && (await getSigningKey(key)) === created.createdKey) await removeSigningKey(key);
    const back = created.stored || created.createdKey;
    if (back && !Object.values(await listSigningKeys()).includes(back)) await putFileKeyIfAbsent(id, back);
    for (const was of created.attached) {
      const e = await getInstall(was.token);
      if (e) await putInstall({ ...e, repoKey: was.repoKey, signedWith: was.signedWith });
    }
  });
  await refreshBadge();
  return key;
});

// Stops tracking. The signing key is kept (it re-attaches if the repo is added
// again and stays in exports) unless uninstall is set: then the extension is
// uninstalled (the browser asks the user; a refusal throws and changes nothing)
// and the key is marked for deletion. It is deleted at once when no pending
// install signed with it remains, else once those are confirmed, ended,
// failed or past PENDING_GRACE_MS (handleExtensionInstalled, handOff,
// sweepDownloads); until then it stays, and is exported. Removing Extainium's
// own record opts out of trackSelf for good: the opt-out is written first, in
// the same locked step, so a removal that stops halfway keeps the record or
// the opt-out, never neither.
export async function removeRepo(key, uninstall) {
  const offered = await removeRepoOp(key, uninstall);
  await cleanUpOrigins(offered);
}

const removeRepoOp = operation(async (key, uninstall) => {
  // Hosts granted from here on (an Add click while the browser's uninstall dialog is open) are not given back.
  const offered = await grantedOrigins();
  const record = await getRepo(key);
  if (uninstall && record.extensionId && (await installedExtensions()).has(record.extensionId)) {
    await chrome.management.uninstall(record.extensionId, { showConfirmDialog: true });
  }
  await withStateLock(async () => {
    // Extainium's own record, however created: the user opted out of trackSelf.
    if (record.extensionId === chrome.runtime.id) await chrome.storage.local.set({ [SELF_OPT_OUT]: Date.now() });
    await removeRepoRecord(key);
    if (record.extensionId) await deleteSecurityReport(record.extensionId);
    // Its pending installs end with it (their copies are still deleted).
    for (const e of await listInstalls()) if (e.repoKey === key) await storeInstall(detached(e));
    if (uninstall && (await getSigningKey(key))) {
      await markKeyForDeletion(key);
      await deleteReleasedKeys();
    }
    if (uninstall) {
      await appendHistoryLocked({
        repoKey: key,
        extensionId: record.extensionId || null,
        name: record.name || key,
        action: "uninstall",
        fromVersion: (record.installed && record.installed.version) || null,
        toVersion: null,
        tag: (record.installed && record.installed.tag) || null,
      });
    }
  });
  try { await deleteRollbackBuildsForRepo(key); } catch (_) { /* Best-effort cache cleanup. */ }
  await refreshBadge();
  return offered;
});

// Lists cached rollback builds (metadata only, newest first).
export async function listRollbackBuilds(key = null) {
  await ready();
  return listRollbackBuildsStore(key);
}

// Clears cached rollback builds for a single repoKey, or all when omitted.
export const clearRollbackCache = operation(async (key = null) => {
  await ready();
  if (key) await deleteRollbackBuildsForRepo(key);
  else await clearAllRollbackBuilds();
});

// Hands the cached, verified CRX build id of record key back to the browser.
// A version lower than the installed one is refused: Chromium does not install
// it (crx_installer.cc, CANT_DOWNGRADE_VERSION).
// A build that asks for more access than the installed extension holds is not
// handed off either: the result then has accessReview with rollbackId (id), to
// pass as options.acceptAccess for this same build once the user agreed; one
// whose scan needs a confirmation has securityReview with rollbackId, for
// options.acceptSecurityRisk. Neither is stored on the record, whose reviews
// name a build of the source that installRelease installs.
export const installRollback = operation(async (key, id, onProgress = () => {}, accept = {}) => {
  await ready();
  const record = await getRepo(key);
  const cached = await getRollbackBuild(id);
  if (!cached || cached.repoKey !== key) throw new Error(`rollback ${key}: cached build not found`);
  onProgress("Verifying cached CRX…");
  await verifySha256(cached.bytes, cached.crxHash, `cached CRX (${cached.version || id})`);
  const { crx, extensionId, manifest } = await prepare(cached.bytes, null, `rollback-${cached.version || "build"}.crx`);
  if (record.extensionId && record.extensionId !== extensionId) {
    throw new Error(`rollback ${key}: cached CRX belongs to ${extensionId}, not ${record.extensionId}`);
  }
  const ext = (await installedExtensions()).get(extensionId);
  if (ext && orderOrNull(manifest.version, ext.version) < 0) {
    throw new Error(`rollback ${key}: version ${manifest.version} is lower than the installed ${ext.version}`);
  }
  const { scan, accessReview, securityReview } = await reviewBuildNow(key, crx, { extensionId, manifest, tag: cached.tag, explicit: true }, { ...accept, verifiedHash: cached.crxHash });
  const held = { extensionId, version: manifest.version, name: manifest.name };
  if (accessReview) return { ...held, accessReview: { ...accessReview, rollbackId: id } };
  if (securityReview) return { ...held, securityReview: { ...securityReview, rollbackId: id } };
  onProgress("Handing cached CRX to the browser…");
  const { token } = await handOff(crx, {
    scan,
    repoKey: key,
    extensionId,
    manifest,
    installed: { tag: cached.tag, digest: cached.digest, version: manifest.version, ...(cached.publishedAt ? { publishedAt: cached.publishedAt } : {}) },
    claim: { key, keyPkcs8: null, change: { tag: cached.tag, asset: `rollback-${manifest.version}.crx` } },
    action: "rollback",
  });
  return { extensionId, version: manifest.version, name: manifest.name, token };
});

// Returns persistent update & permission history (newest first).
export async function getUpdateHistory(key = null) {
  await ready();
  return listHistory(key);
}

// Clears persistent update & permission history.
export const clearUpdateHistory = operation(async () => {
  await ready();
  await withStateLock(() => clearHistoryLocked());
});

// True when host permission pattern p (e.g. https://*/*, https://*.example.org/*)
// covers origin pattern o (https://host/*).
function patternCovers(p, o) {
  if (p === o) return true;
  const pm = /^https:\/\/(\*|\*\.[^/]+|[^/*]+)\/\*$/.exec(p);
  const om = /^https:\/\/([^/*]+)\/\*$/.exec(o);
  if (!pm || !om) return false;
  if (pm[1] === "*") return true;
  if (pm[1].startsWith("*.")) return om[1] === pm[1].slice(2) || om[1].endsWith(pm[1].slice(1));
  return pm[1] === om[1];
}

// Gives back the optional host permissions no remaining record needs (after a
// removal), so Extainium does not keep access it no longer uses. Required hosts
// (manifest host_permissions) stay; a granted pattern stays while it covers an
// origin some record needs. The page button's store hosts (PAGE_STORE_ORIGINS)
// are its own: they are granted in its switch's click, outside any lock, so
// only the button gives them back (releasePageButtonOrigins).
// The records are read and the permissions removed in one withStateLock, so a
// record created meanwhile (its hosts granted before) is seen; not inside withStateLock.
// Only hosts in offered (granted when the cleanup was asked for) are candidates:
// a host granted later is for an add that has not run yet (the UI asks in the
// click, before the add's operation can take the lock), in whichever context.
const releaseUnusedOriginsOp = operation(async (offered) => {
  const required = new Set(chrome.runtime.getManifest().host_permissions || []);
  const owned = new Set(PAGE_STORE_ORIGINS);
  return withStateLock(async () => {
    const needed = (await listRepos()).flatMap(neededOrigins);
    const origins = await grantedOrigins();
    const unused = [...origins].filter((p) => offered.has(p) && !required.has(p) && !owned.has(p) && !needed.some((o) => patternCovers(p, o)));
    if (!unused.length) return true;
    // Never wait for a reservation under the operation lock: its holder
    // needs that lock to finish. Exclude new users until removal completes.
    return navigator.locks.request(ORIGIN_USE, { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await chrome.permissions.remove({ origins: unused });
      return true;
    });
  });
});

async function grantedOrigins() {
  const { origins = [] } = await chrome.permissions.getAll();
  return new Set(origins);
}

async function cleanUpOrigins(offered) {
  while (!(await releaseUnusedOriginsOp(offered))) {
    // Wait outside both locks for the reserved operations, then re-read
    // the records. Another Add may reserve hosts before the next attempt.
    await navigator.locks.request(ORIGIN_USE, () => {});
  }
}

// The granted hosts are read before the cleanup waits for the operation lock:
// leave hosts granted while it waits for the Add operation that requested them.
export async function releaseUnusedOrigins() {
  return cleanUpOrigins(await grantedOrigins());
}

// Gives back the page button's store hosts (PAGE_STORE_ORIGINS) when it is
// turned off, except one a record needs; no other host. Not inside withStateLock.
export async function releasePageButtonOrigins() {
  await withStateLock(async () => {
    const needed = (await listRepos()).flatMap(neededOrigins);
    const { origins = [] } = await chrome.permissions.getAll();
    const mine = PAGE_STORE_ORIGINS.filter((p) => origins.includes(p) && !needed.some((o) => patternCovers(p, o)));
    if (mine.length) await chrome.permissions.remove({ origins: mine });
  });
}

// Repos and keys are read in one locked snapshot (event handlers may delete a
// released key meanwhile), so a repo is never exported without its key.
export const exportBackup = operation(exportBackupNow);
async function exportBackupNow() {
  const backup = await withStateLock(async () => makeBackup(await listRepos(), await listSigningKeys(), new Date(), await listFileKeys(), await getSettings()));
  return JSON.stringify(backup, null, 2);
}

// Saves the GitHub token used by checks.
export const setGithubToken = operation((githubToken) => setSettings({ githubToken }));

// Saves the optional VirusTotal API key (empty string disables VirusTotal lookups completely).
export const setVtApiKey = operation((vtApiKey) => setSettings({ vtApiKey: String(vtApiKey || "").trim() }));

export { VT_ORIGIN };

// Asks VirusTotal about sha256, the hash of record key's securityReport as the
// user saw it (trackedView), and keeps the answer in that report (vt).
// Strictly opt-in: without a VirusTotal API key it returns { enabled: false, skipped: true } and sends nothing.
// Throws VT_BUILD_CHANGED when the build the browser runs is
// not (known to be) that one: before the lookup nothing is sent, after it
// (an install or uninstall came meanwhile) the answer is dropped.
export const checkVirusTotal = operation(async (key, sha256) => {
  const { vtApiKey } = await getSettings();
  if (!vtApiKey) return { enabled: false, skipped: true };
  await reportToLookUp(key, sha256);
  const vt = await lookupVirusTotal(sha256, vtApiKey);
  await withStateLock(async () => {
    const report = await reportToLookUp(key, sha256);
    await saveSecurityReport((await getRepo(key)).extensionId, { ...report, vt });
  });
  return vt;
});

// Pause updates of record key (paused true) or offer them again (false): a
// paused record is still checked, but trackedView never offers its update
// (state "paused"). Refreshes the badge. Returns the record.
export const setPaused = operation(async (key, paused) => {
  if (typeof paused !== "boolean") throw new Error(`pause updates of ${key}: not true or false: ${JSON.stringify(paused)}`);
  const record = await updateRepo(key, (r) => ({ ...r, paused }));
  await refreshBadge();
  return record;
});

// ---- Extension quick toggle, profiles & pinned extensions ----

export const setExtensionEnabled = operation(async (extensionId, enabled) => {
  const id = String(extensionId || "").trim();
  if (!id) throw new Error("extension ID is required");
  if (id === chrome.runtime.id && !enabled) throw new Error("cannot disable Extainium from itself");
  await chrome.management.setEnabled(id, !!enabled);
  return { id, enabled: !!enabled };
});

export async function getProfiles() {
  await ready();
  return listProfiles();
}

export const saveCurrentProfile = operation(async (name) => {
  const all = await chrome.management.getAll();
  const enabledIds = all.filter((e) => e.enabled && e.id !== chrome.runtime.id).map((e) => e.id);
  return withStateLock(() => saveProfileRecord(name, enabledIds));
});

export const removeProfile = operation(async (name) => withStateLock(() => deleteProfileRecord(name)));

export const applyProfile = operation(async (name) => {
  const profiles = await listProfiles();
  const profile = profiles.find((p) => p.name.toLowerCase() === String(name || "").trim().toLowerCase());
  if (!profile) throw new Error(`profile not found: ${name}`);
  const all = await chrome.management.getAll();
  const { toEnable, toDisable, skipped } = diffProfile(profile, all, chrome.runtime.id);
  // Enable first. If Chromium refuses a change, leave the rest untouched.
  let changed = 0;
  for (const [ids, enable] of [[toEnable, true], [toDisable, false]]) {
    for (const id of ids) {
      try {
        await chrome.management.setEnabled(id, enable);
      } catch (cause) {
        const ext = all.find((item) => item.id === id);
        throw new Error(
          `Profile “${profile.name}” stopped after ${changed} of ${toEnable.length + toDisable.length} changes. ` +
          `Could not ${enable ? "enable" : "disable"} ${ext.name} (${id}): ${cause.message}`, { cause });
      }
      changed++;
    }
  }
  return { name: profile.name, enabled: toEnable, disabled: toDisable, skipped };
});

export async function getPinnedExtensions() {
  await ready();
  return listPinned();
}

export const togglePinExtension = operation((extensionId) => withStateLock(() => togglePinnedId(extensionId)));

// Sets the minimum release age (whole days, 0 = off; hold.js): an update
// younger than that is not offered yet. Refreshes the badge.
export const setMinReleaseAge = operation(async (days) => {
  await setSettings({ minReleaseAgeDays: checkMinReleaseAge(days) });
  await refreshBadge();
});

// Sets the background update check interval in hours (0 = manual only).
export const setCheckInterval = operation(async (hours) => {
  await setSettings({ checkIntervalHours: checkCheckIntervalHours(hours) });
});

// Sets user-defined tags on a tracked record (normalized lowercase strings).
export const setTags = operation(async (key, tags) => {
  const normalized = normalizeTags(tags);
  return updateRepo(key, (r) => ({ ...r, tags: normalized }));
});

// Tracks the installed extensions with the given IDs (the list's selection)
// through their own update servers, one after the other. Selected IDs that
// canBulkTrack no longer accepts (tracked or uninstalled since the list was
// shown) are left out. The UI requests their needsOrigins in the click first.
// One failure does not stop the others. Returns { tracked: [{ id, key, name }],
// failed: [{ id, name, error, retained, needsAccess }] }; retained: whether a record of the
// failed extension is stored now (it waits for host access, see
// addSourceRecordNow, or a step after its first check or its removal failed).
export const trackAllUnmanaged = originOperation(async (ids) => {
  if (!Array.isArray(ids)) throw new Error(`track extensions: not a list of extension IDs: ${JSON.stringify(ids)}`);
  const [exts, records] = await Promise.all([installedExtensions(), listRepos()]);
  const trackedBy = trackedByOf(records);
  const tracked = [];
  const failed = [];
  for (const id of new Set(ids)) {
    const ext = exts.get(id);
    if (!ext) continue;
    const entry = trackingOf(ext, trackedBy);
    if (!canBulkTrack(entry)) continue;
    const record = newSourceRecord(entry.canTrack, id, { updateUrl: ext.updateUrl, name: ext.name });
    const key = repoKey(record);
    try {
      await addSourceRecordNow(record, `track ${id}`);
      tracked.push({ id, key, name: ext.name });
    } catch (e) {
      const retained = (await findRepo(key)) !== null;
      failed.push({
        id, name: ext.name, error: e instanceof Error ? e.message : String(e),
        retained, needsAccess: retained && !!e?.neededOrigins?.length,
      });
    }
  }
  return { tracked, failed };
});

// How long saveBackup waits for the end of its download before it reports
// that the save could not be confirmed (the browser may first ask where to save).
export const saveTiming = { confirmMs: 2 * 60 * 1000 };

// Saves the export to Downloads as filename. Page only (blob URL). The browser
// may first ask where to save; the result comes once the download ended:
// { saved, id, error } (error: why it was not saved, e.g. "download #3:
// USER_CANCELED"). The end is read from the download's own onChanged and
// onErased events, listened to before download() is called; events that
// arrive before it returns the ID are kept in arrival order and replayed for
// that ID, and the first end (complete, interrupted or erased) decides. A
// completed export may be missing from downloads.search on Titanium (seen on
// the phone; cause not found in Chromium's source), so search is optional: it
// is not awaited and may only add an end; its failure or stall changes
// nothing. Without any end after saveTiming.confirmMs the result is "not
// saved" with a "could not confirm" error. The export is an operation; the
// save itself is not (the browser's location dialog waits for the user).
export async function saveBackup(filename) {
  return saveText(filename, await exportBackup(), "backup");
}

// Exports an AES-256-GCM encrypted backup JSON string (includes signing keys).
export const exportEncryptedBackup = operation(exportEncryptedBackupNow);
async function exportEncryptedBackupNow(passphrase) {
  const plain = await exportBackupNow();
  const envelope = await encryptPayload(plain, passphrase);
  return JSON.stringify(envelope, null, 2);
}

export async function saveEncryptedBackup(filename, passphrase) {
  return saveText(filename, await exportEncryptedBackup(passphrase), "encrypted backup");
}

export { getSyncConfig, requirePassphrase, syncOrigins };

// Compare inside the operation lock: another tab may have created a Gist
// while this form was open, or while Save was queued behind Push.
async function checkGistSelection(previousGistId) {
  const saved = await getSyncConfig();
  // Older builds stored unchecked URLs. Fail before transferring if the
  // retained WebDAV settings would prevent recording the result.
  if (saved.webdavUrl) validateWebDavUrl(saved.webdavUrl);
  if (previousGistId !== undefined && saved.gistId !== previousGistId) {
    throw Object.assign(new Error("Gist destination changed since the form loaded"), { code: "sync-gist-changed" });
  }
}

export const setSyncConfig = operation(async ({ provider, gistId, webdavUrl, webdavUser }, previousGistId = "") => {
  syncOrigins({ provider, webdavUrl });
  if (provider === "webdav") return saveSyncConfig({ provider, webdavUrl, webdavUser });
  await checkGistSelection(previousGistId);
  return saveSyncConfig({ provider, gistId });
});

// Names the one remote file a sync configuration means.
const syncTarget = ({ provider, gistId, webdavUrl, webdavUser }) =>
  (provider === "webdav" ? `${validateWebDavUrl(webdavUrl)} ${webdavUser || ""}` : gistId);

// Records a finished transfer and keeps the inactive provider's settings
// intact. gistSeen / webdavSeen { target, updatedAt }: the remote backup this
// browser last pushed or pulled there, in the server's time; null when the
// server gave none.
function recordSync(config, lastSyncAction, lastSyncAt, updatedAt) {
  const { provider, gistId, webdavUrl, webdavUser } = config;
  return saveSyncConfig({
    provider, ...(provider === "webdav" ? { webdavUrl, webdavUser } : { gistId }), lastSyncAt, lastSyncAction,
    [`${provider}Seen`]: updatedAt ? { target: syncTarget(config), updatedAt } : null,
  });
}

// Use the initiating tab's selection, never another tab's saved destination.
// A remote backup that is newer than the one this browser last synced there,
// or that it never synced, is not replaced: the push fails with sync-conflict.
// That error's force, passed back as force, overwrites the backup it reported,
// but neither a later one nor one at another destination.
export const syncPush = originOperation(async (passphrase, { config, webdavPassword, previousGistId = "", force = null }) => {
  syncOrigins(config);
  const { provider, gistId, webdavUrl, webdavUser } = config;
  if (provider === "gist") await checkGistSelection(gistId ? undefined : previousGistId);
  const target = syncTarget(config);
  const last = (await getSyncConfig())[`${provider}Seen`];
  const seen = [force, last].find((s) => s?.target === target) || null;
  const payloadJson = await exportEncryptedBackupNow(passphrase);
  let res;
  try {
    res = provider === "webdav"
      ? await pushToWebDav({ url: webdavUrl, username: webdavUser, password: webdavPassword, payloadJson, seen })
      : await pushToGist({ token: (await getSettings()).githubToken, gistId, payloadJson, seen });
  } catch (e) {
    if (e.code === "sync-conflict") e.force = { target, updatedAt: e.remoteUpdatedAt };
    throw e;
  }
  await recordSync({ ...config, ...res }, "push", res.updatedAt, res.updatedAt);
  return { provider, ...res };
});

// Downloads and decrypts the backup at config: { plain, updatedAt }.
async function fetchRemoteBackup(passphrase, { config, webdavPassword }) {
  requirePassphrase(passphrase);
  const { provider, gistId, webdavUrl, webdavUser } = config;
  const { payloadJson, updatedAt } = provider === "webdav"
    ? await pullFromWebDav({ url: webdavUrl, username: webdavUser, password: webdavPassword })
    : await pullFromGist({ token: (await getSettings()).githubToken, gistId });
  // Unlike file imports, remote restores always require an encrypted envelope.
  return { plain: await decryptPayload(payloadJson, passphrase), updatedAt };
}

// What a pull would bring, without changing anything stored: counts of the
// backup's records, new or already tracked here (by record key).
export const previewSyncPull = originOperation(async (passphrase, options) => {
  syncOrigins(options.config);
  const { plain, updatedAt } = await fetchRemoteBackup(passphrase, options);
  const { repos, warnings } = await parseBackup(plain);
  const tracked = new Set((await listRepos()).map(repoKey));
  const newRepos = repos.filter((r) => !tracked.has(repoKey(r))).length;
  return {
    provider: options.config.provider, remoteUpdatedAt: updatedAt,
    totalRepos: repos.length, newRepos, existingRepos: repos.length - newRepos, warnings,
  };
});

export const syncPull = originOperation(async (passphrase, options) => {
  const { config } = options;
  syncOrigins(config);
  if (config.provider === "gist") await checkGistSelection();
  const { plain, updatedAt } = await fetchRemoteBackup(passphrase, options);
  const res = await importBackupNow(plain);
  const remoteMs = Date.parse(updatedAt);
  const syncedAt = Number.isFinite(remoteMs) ? Math.max(Date.now(), remoteMs) : Date.now();
  await recordSync(config, "pull", new Date(syncedAt).toISOString(), updatedAt);
  return { ...res, provider: config.provider, remoteUpdatedAt: updatedAt };
});

// Saves text as filename to Downloads, as saveBackup describes; what ("backup",
// "list") names the file in the errors.
async function saveText(filename, text, what) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  let id = null;
  const early = []; // [downloadId, apply] of events before download() returns the ID
  let settle;
  const ended = new Promise((resolve) => { settle = resolve; });
  const end = (state, error) => {
    if (state === "complete") settle({ saved: true, error: null });
    else if (state === "interrupted") settle({ saved: false, error: `download #${id}: ${error || "interrupted"}` });
  };
  const onEvent = (eventId, apply) => {
    if (id === null) early.push([eventId, apply]);
    else if (eventId === id) apply();
  };
  const onChanged = (d) => onEvent(d.id, () => d.state && end(d.state.current, d.error && d.error.current));
  const onErased = (erasedId) => onEvent(erasedId, () => settle({ saved: false, error: `download #${id} was erased before it ended` }));
  chrome.downloads.onChanged.addListener(onChanged);
  chrome.downloads.onErased.addListener(onErased);
  let timer = null;
  try {
    try {
      id = await chrome.downloads.download({ url, filename });
    } catch (e) {
      throw new Error(`save ${what} ${filename}: ${e.message}`);
    }
    for (const [eventId, apply] of early.splice(0)) if (eventId === id) apply();
    timer = setTimeout(() => settle({
      saved: false,
      error: `download #${id}: could not confirm that the ${what} was saved; no end of the download was reported within ${Math.round(saveTiming.confirmMs / 1000)} s`,
    }), saveTiming.confirmMs);
    chrome.downloads.search({ id }).then(([item]) => item && end(item.state, item.error), () => {});
    return { id, ...(await ended) };
  } finally {
    clearTimeout(timer);
    chrome.downloads.onChanged.removeListener(onChanged);
    chrome.downloads.onErased.removeListener(onErased);
    // The browser may still read the blob just after the download ended.
    setTimeout(() => URL.revokeObjectURL(url), 60000).unref?.();
  }
}

// The latestSeen a tracked source record keeps on import of a backup record
// whose latestSeen is backup: the earlier sighting when both name the version
// the record knows (its latestSeen's, else its latest's); the record's own
// otherwise. An earlier sighting of the same version is still a sighting.
function restoredSeen(current, backup) {
  const own = current.latestSeen || null;
  const version = own ? own.version : current.latest && current.latest.version;
  if (!backup || !version || !sameVersion(backup.version, version)) return own;
  return own && own.at <= backup.at ? own : { version, at: backup.at };
}

// Imports a backup (validated as a whole first). A stored signing key is never
// replaced: a backup key that differs is reported in conflicts and the current
// key, ID and installation stay. Tracked repos take the backup's template,
// pre-release setting, rolling setting when present and Pause updates (tracked store and update-URL
// records keep their state). Every tracked record takes the backup's tags, and
// keeps its own when the backup record has no tags field. A backup with
// settings sets the minimum release age and, when it has one, the check
// interval. One record follows an extension ID (as in
// addSourceRecordNow): a backup record of an ID that an existing or earlier
// imported record follows is skipped with a warning. Which records are
// imported is decided first, before any key moves. A key lives in one place:
// a backup key that is already another repo's key is not imported (a warning
// says so), a stored file key that the backup brings as the key of an
// imported repo moves to that repo, and backup file keys are added unless the
// key is a stored repo key. The key of a skipped record stays where it is; one
// stored nowhere becomes the file key of its extension, so it stays usable.
// Returns { count (records imported), errors, conflicts: [{ key, keptId, backupId }], warnings }.
export const importBackup = originOperation(importBackupNow);
async function importBackupNow(text, passphrase) {
  const { repos, keys, fileKeys, warnings, settings } = await parseBackup(text, passphrase);
  const conflicts = [];
  let count = 0;
  await withStateLock(async () => {
    // A stored key that differs from the backup's decides the repo's ID.
    const keptIds = new Map();
    for (const [k, b64] of Object.entries(keys)) {
      const stored = await getSigningKey(k);
      if (stored && stored !== b64) keptIds.set(k, { keptId: await idOfKey(stored), backupId: await idOfKey(b64) });
    }
    // The records to write (by key), and the keys of the backup records skipped.
    const existing = new Map((await listRepos()).map((r) => [repoKey(r), r]));
    const writes = new Map();
    const skipped = new Set();
    for (const rec of repos) {
      const k = repoKey(rec);
      const current = existing.get(k) || null;
      const tags = rec.tags ? { tags: rec.tags } : {};
      let next;
      if (!isReleaseSource(rec.source)) {
        // A tracked one keeps its state, except the backup's Pause updates, tags
        // and an earlier sighting of the version it knows (restoredSeen).
        next = current ? { ...current, paused: !!rec.paused, latestSeen: restoredSeen(current, rec.latestSeen), ...tags } : rec;
      } else {
        const kept = keptIds.get(k);
        const base = current || { ...rec, extensionId: null, installed: null };
        next = {
          ...base,
          template: rec.template,
          includePrereleases: rec.includePrereleases,
          paused: !!rec.paused,
          ...(rec.trackRolling === undefined ? {} : { trackRolling: rec.trackRolling }),
          // Notes a tracked repo fetched are newer than the backup's.
          latestNotes: base.latestNotes ?? rec.latestNotes ?? null,
          extensionId: base.extensionId ?? (kept ? kept.keptId : rec.extensionId),
          installed: base.installed ?? (kept ? null : rec.installed),
          ...tags,
        };
      }
      const records = new Map([...existing, ...writes]);
      const other = next.extensionId && [...records.values()].find((r) => r.extensionId === next.extensionId && repoKey(r) !== k);
      if (other) {
        warnings.push(`${k}: extension ${next.extensionId} is already tracked as ${repoKey(other)}; ${k} was not imported`);
        skipped.add(k);
        continue;
      }
      writes.set(k, next);
      count++;
    }
    for (const [k, b64] of Object.entries(keys)) {
      if (skipped.has(k) && !writes.has(k)) {
        const stored = [...Object.values(await listSigningKeys()), ...Object.values(await listFileKeys())];
        if (stored.includes(b64)) continue; // stays where it is
        const id = await idOfKey(b64);
        if ((await putFileKeyIfAbsent(id, b64)) !== b64) warnings.push(`${k}: extension ${id} already has another file key; the backup's key of ${k} was not imported`);
        continue;
      }
      const owner = Object.entries(await listSigningKeys()).find(([o, v]) => v === b64 && o !== k);
      if (owner) {
        warnings.push(`${k}: the backup's signing key is already the key of ${owner[0]}; it was not imported for ${k}`);
        continue;
      }
      const kept = await putSigningKeyIfAbsent(k, b64);
      if (kept !== b64) conflicts.push({ key: k, ...keptIds.get(k) });
    }
    const repoKeys = new Set(Object.values(await listSigningKeys()));
    for (const [id, b64] of Object.entries(await listFileKeys())) if (repoKeys.has(b64)) await removeFileKey(id);
    for (const [id, b64] of Object.entries(fileKeys)) if (!repoKeys.has(b64)) await putFileKeyIfAbsent(id, b64);
    for (const next of writes.values()) await putRepo(next);
  });
  if (settings) await setSettings(settings);
  // The backup has no release cache; fetch it so the list shows versions again.
  const { errors } = await checkAllNow();
  return { count, errors, conflicts, warnings };
}
