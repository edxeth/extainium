// An update that asks for more access than the installed extension holds is
// not handed to the browser silently (manager.js reviewAccessNow): the card
// shows what is new until the user installs it anyway or dismisses it.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { base64Encode, extensionIdFromSpki, packCrx3 } from "../src/lib/crx.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import * as manager from "../src/lib/manager.js";
import { newRecord } from "../src/lib/store.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers } from "./helpers/fake-update.js";
import { accessReviewOf, accessReviewText, listGroups, popupSummary, popupUpdates } from "../src/ui-logic.js";
import { accessOf } from "../src/lib/access.js";
import { makeBackup, parseBackup, newSourceRecord } from "../src/lib/store.js";

const { dismissAccessReview, exportBackup, importBackup, installRelease, installUpdate, setMinReleaseAge, setPaused, trackInstalled, trackedView } = manager;
const K = "o/r";
const T = { timeout: 20000 };

const zipOf = (manifest) => {
  const data = new TextEncoder().encode(JSON.stringify(manifest));
  return buildZip([{ name: "manifest.json", method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
};
async function rsaKey() {
  const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
  const spki = new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }));
  return { pkcs8, id: await extensionIdFromSpki(spki) };
}
const KEY = await rsaKey();
const OLD = { manifest_version: 3, name: "Example", version: "1.0", permissions: ["storage"], host_permissions: ["https://example.com/*"] };
const NEW = { ...OLD, version: "2.0", permissions: ["storage", "downloads"], host_permissions: ["<all_urls>"] };

// o/r follows zip asset x-{version}.zip, signed with KEY; release v2 holds manifest next.
// installed: chrome.management's entry of the extension, or null (not installed).
function profile(next = NEW, installed = { version: "1.0", permissions: ["storage"], hostPermissions: ["https://example.com/*"] }) {
  const env = fakeChrome({ extensions: installed ? [{ id: KEY.id, name: "Example", enabled: true, installType: "normal", ...installed }] : [] });
  env.store.schema = 2;
  env.store["key:" + K] = base64Encode(KEY.pkcs8);
  const bytes = zipOf(next);
  env.store["repo:" + K] = {
    ...newRecord("o", "r"), template: "x-{version}.zip", extensionId: KEY.id,
    releases: [{ tag: "v2", publishedAt: "2026-01-01T00:00:00Z", prerelease: false, htmlUrl: "https://github.com/o/r",
      assets: [{ name: "x-2.zip", size: bytes.length, digest: null, url: "https://github.com/o/r/releases/download/v2/x-2.zip" }] }],
  };
  fakeGithub([{ tag: "v2", assets: [{ name: "x-2.zip", bytes }] }]);
  return env;
}
const record = (env, key = K) => env.store["repo:" + key];
// <all_urls> as host permission: one pattern per scheme Chromium allows there.
const ALL_HOSTS = accessOf({ manifest_version: 3, host_permissions: ["<all_urls>"] }).hosts;
const baseline = (version, access) => ({ extensionId: KEY.id, version, permissions: [], hosts: [], scripts: [], ...access });
// The browser reports the install of version (management.onInstalled).
const browserInstalls = (env, version) => {
  env.install(KEY.id, version);
  return manager.handleExtensionInstalled({ id: KEY.id, version });
};

test("an update asking for new permissions or hosts is held with what is new, and nothing is handed off", T, async () => {
  const env = profile();
  const res = await installRelease(K);
  assert.equal(env.handedOff.length, 0);
  assert.deepEqual([res.accessReview.permissions, res.accessReview.hosts], [["downloads"], ALL_HOSTS]);
  assert.deepEqual(record(env).accessReview, res.accessReview, "kept on the record for the card");
  assert.deepEqual([res.accessReview.version, res.accessReview.tag, res.accessReview.fromVersion, res.accessReview.extensionId], ["2.0", "v2", "1.0", KEY.id]);
});

// Review F5: the access baseline comes from the browser's evidence, not from a hand-off.
test("Install anyway hands off what the user saw and ends the review; the access counts once the browser confirms it", T, async () => {
  const env = profile();
  const { accessReview } = await installRelease(K);
  const res = await installRelease(K, "v2", undefined, { acceptAccess: accessReview });
  assert.equal(res.accessReview, undefined);
  assert.equal(env.handedOff.length, 1);
  assert.equal(record(env).accessReview, null);
  assert.equal(record(env).lastAccess, undefined, "not before the browser confirms it");
  await browserInstalls(env, "2.0");
  assert.deepEqual(record(env).lastAccess, baseline("2.0", accessOf(NEW)));
});

test("a cancelled same-version rebuild leaves no baseline, so its access is reviewed again", T, async () => {
  const env = profile(NEW, { version: "2.0", permissions: ["storage"], hostPermissions: ["https://example.com/*"] });
  const { accessReview } = await installRelease(K);
  await installRelease(K, "v2", undefined, { acceptAccess: accessReview });
  // The prompt was cancelled: no install event; the next build asks the same.
  assert.ok((await installRelease(K, "v2")).accessReview);
  assert.equal(env.handedOff.length, 1);
});

// Review F6: a page that went away mid-download; the sweep and the browser's evidence still record the access.
test("the access of a hand-off whose page went away is recorded once the browser reports the install", T, async () => {
  const env = profile({ ...NEW, permissions: ["storage"], host_permissions: OLD.host_permissions });
  env.newDownloadState = "in_progress";
  const { promise: started, resolve } = Promise.withResolvers();
  env.onDownloadStarted = async () => resolve();
  installRelease(K);
  await started;
  while (!env.changedListeners.size) await new Promise((r) => setTimeout(r, 1));
  env.locks.abandon("extainium-op");
  Object.assign(env.files.get(1), { state: "complete", endTime: new Date().toISOString() });
  await manager.sweepDownloads();
  env.install(KEY.id, "2.0");
  await manager.reconcileInstalls();
  assert.deepEqual(record(env).lastAccess, baseline("2.0", accessOf({ ...NEW, permissions: ["storage"], host_permissions: OLD.host_permissions })));
});

test("two pending builds of one version with different access leave no baseline", T, async () => {
  const env = profile({ ...NEW, permissions: ["storage"], host_permissions: OLD.host_permissions });
  await installRelease(K);
  const bytes = zipOf({ ...NEW, permissions: ["storage", "tabs"], host_permissions: OLD.host_permissions });
  record(env).releases[0].assets[0].size = bytes.length;
  fakeGithub([{ tag: "v2", assets: [{ name: "x-2.zip", bytes }] }]);
  const { accessReview } = await installRelease(K);
  await installRelease(K, "v2", undefined, { acceptAccess: accessReview });
  await browserInstalls(env, "2.0");
  assert.equal(record(env).lastAccess, null, "the evidence does not say which build runs");
});

// Review F2: a browser start may apply another accepted build of the running version without an
// event, so the confirmed baseline of the earlier build no longer says what runs, unless both agree.
test("after a start that may have applied another build of the running version, access missing from that build is reviewed again", T, async () => {
  const SCRIPTED = { ...OLD, version: "2.0", content_scripts: [{ matches: ["https://example.org/*"], js: ["c.js"] }] };
  for (const other of [{ ...OLD, version: "2.0" }, { ...SCRIPTED, description: "same access, another build" }]) {
    const env = profile(SCRIPTED);
    const asset = (manifest) => {
      const bytes = zipOf(manifest);
      record(env).releases[0].assets[0].size = bytes.length;
      fakeGithub([{ tag: "v2", assets: [{ name: "x-2.zip", bytes }] }]);
    };
    const { accessReview } = await installRelease(K);
    await installRelease(K, "v2", undefined, { acceptAccess: accessReview });
    await browserInstalls(env, "2.0");
    assert.deepEqual(record(env).lastAccess.scripts, ["https://example.org/*"], "the scripted build is confirmed");
    asset(other);
    assert.equal((await installRelease(K, "v2")).accessReview, undefined, "the other build asks for nothing new");
    await manager.reconcileInstalls({ startedAt: Date.now() + 1 }); // accepted; the start may have applied it without an event
    asset(SCRIPTED);
    const res = await installRelease(K, "v2");
    if (other.content_scripts) {
      assert.equal(res.accessReview, undefined, "both builds have the same access: nothing to review");
    } else {
      assert.ok(res.accessReview, "the build that may run has no content script: the script is new");
      assert.deepEqual(res.accessReview.scripts, ["https://example.org/*"]);
    }
  }
});

// An unrecognized install can replace either a known or an uncertain build at the same version.
for (const restart of [false, true]) test(`an unmatched install drops the script baseline ${restart ? "after an uncertain start" : "of a known build"}`, T, async () => {
  const SCRIPTED = { ...OLD, version: "2.0", content_scripts: [{ matches: ["https://example.org/*"], js: ["c.js"] }] };
  const env = profile(SCRIPTED);
  const asset = (manifest) => {
    const bytes = zipOf(manifest);
    record(env).releases[0].assets[0].size = bytes.length;
    fakeGithub([{ tag: "v2", assets: [{ name: "x-2.zip", bytes }] }]);
  };
  const { accessReview } = await installRelease(K);
  await installRelease(K, "v2", undefined, { acceptAccess: accessReview });
  await browserInstalls(env, "2.0");
  if (restart) {
    asset({ ...SCRIPTED, description: "same access, another build" });
    await installRelease(K, "v2");
    await manager.reconcileInstalls({ startedAt: Date.now() + 1 });
  }
  assert.deepEqual(record(env).lastAccess.scripts, ["https://example.org/*"], "the baseline is known before the unmatched install");
  await browserInstalls(env, "2.0"); // a build of 2.0 from outside Extainium, without the script
  asset(SCRIPTED);
  const res = await installRelease(K, "v2");
  assert.ok(res.accessReview, "the build that runs is unknown: its scripts are not known");
  assert.deepEqual([res.accessReview.scripts, res.accessReview.scriptsUnknown], [["https://example.org/*"], true]);
});

test("an agreement to less than the update asks for does not hand it off", T, async () => {
  const env = profile();
  const res = await installRelease(K, undefined, undefined, { acceptAccess: { permissions: ["downloads"], hosts: ["https://*/*"], scripts: [] } });
  assert.deepEqual(res.accessReview.hosts, ALL_HOSTS);
  assert.equal(env.handedOff.length, 0);
});

test("a first install and an update asking for nothing new are handed off without a review", T, async () => {
  let env = profile(NEW, null);
  assert.equal((await installRelease(K)).accessReview, undefined);
  assert.equal(env.handedOff.length, 1);
  env = profile({ ...OLD, version: "2.0", permissions: ["alarms"] }, { version: "1.0", permissions: ["storage", "alarms", "tabs"], hostPermissions: ["<all_urls>"] });
  assert.equal((await installRelease(K)).accessReview, undefined);
  assert.equal(env.handedOff.length, 1);
  assert.ok(!record(env).accessReview);
});

// Review F1: chrome.management lists no content script matches (management_api.cc
// CreateExtensionInfo: explicit_hosts), so without a confirmed package of the
// running version they are unknown, and the update's scripts are reviewed, marked so.
test("content script sites are reviewed when the installed ones are unknown, and compared when they are known", T, async () => {
  const scripted = { ...OLD, version: "2.0", content_scripts: [{ matches: ["https://*/*"], js: ["c.js"] }] };
  let env = profile(scripted);
  let res = await installRelease(K);
  assert.deepEqual([res.accessReview.scripts, res.accessReview.scriptsUnknown], [["https://*/*"], true]);
  assert.equal(env.handedOff.length, 0);
  env = profile(scripted);
  record(env).lastAccess = baseline("1.0", accessOf({ ...OLD, content_scripts: [{ matches: ["https://*/*"] }] }));
  assert.equal((await installRelease(K)).accessReview, undefined, "the same scripts as the running package");
  env = profile(scripted);
  record(env).lastAccess = baseline("1.0", accessOf(OLD));
  res = await installRelease(K);
  assert.deepEqual([res.accessReview.scripts, res.accessReview.scriptsUnknown], [["https://*/*"], false]);
  // A baseline of the first form (recorded at hand-off, no scripts list) is not trusted.
  env = profile(scripted);
  record(env).lastAccess = { extensionId: KEY.id, version: "1.0", permissions: ["storage"], hosts: ["<all_urls>"] };
  assert.equal((await installRelease(K)).accessReview.scriptsUnknown, true);
});

for (const [name, install] of Object.entries({ installRelease, installUpdate })) {
  test(`${name} keeps the previous failure while access review waits and after dismissal`, T, async () => {
    const env = profile();
    const previous = { at: 1, version: "2.0", message: "download failed" };
    record(env).installError = previous;
    assert.ok((await install(K)).accessReview);
    assert.deepEqual(record(env).installError, previous);
    await dismissAccessReview(K);
    assert.deepEqual(record(env).installError, previous);
    assert.equal(env.handedOff.length, 0);
  });
}

// The popup's row Update and the Update all queue run installUpdate.
test("the popup's and Update all's update holds a broader update too and says so", T, async () => {
  const env = profile();
  const res = await installUpdate(K);
  assert.ok(res && res.accessReview, "a held update is not reported as nothing to update");
  assert.equal(env.handedOff.length, 0);
  assert.equal((await trackedView())[0].record.accessReview.version, "2.0");
});

test("without management data the confirmed package of the running version counts", T, async () => {
  let env = profile(NEW, { version: "1.5" });
  record(env).lastAccess = baseline("1.5", accessOf({ ...NEW, version: "1.5" }));
  assert.equal((await installRelease(K)).accessReview, undefined);
  assert.equal(env.handedOff.length, 1);
  env = profile(NEW, { version: "1.0" });
  record(env).lastAccess = baseline("1.5", accessOf({ ...NEW, version: "1.5" }));
  const { accessReview } = await installRelease(K);
  assert.deepEqual([accessReview.permissions, accessReview.hosts], [["downloads", "storage"], ALL_HOSTS], "1.5 was confirmed once, 1.0 runs now");
});

test("Not now forgets the review; the next install asks again", T, async () => {
  const env = profile();
  await installRelease(K);
  await dismissAccessReview(K);
  assert.equal(record(env).accessReview, null);
  assert.ok((await installRelease(K)).accessReview);
  assert.equal(env.handedOff.length, 0);
});

// Self-hosted (update URL) records: the same check before the hand-off.
test("a self-hosted update asking for a new permission is held", T, async () => {
  const SELF_URL = "https://example.org/ext/update.xml";
  const env = fakeChrome({ extensions: [{ id: KEY.id, version: "1.0", name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL,
    permissions: ["storage"], hostPermissions: ["https://example.com/*"] }] });
  env.store.schema = 2;
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  const crx = await packCrx3(zipOf({ ...OLD, version: "2.0", permissions: ["storage", "history"] }), KEY.pkcs8);
  fakeUpdateServers({ files: { [SELF_URL]: updatesXml({ appid: KEY.id, version: "2.0", codebase: "https://example.org/ext/x.crx" }), "https://example.org/ext/x.crx": crx } });
  const key = await trackInstalled(KEY.id);
  const res = await installRelease(key);
  assert.deepEqual([res.accessReview.permissions, res.accessReview.hosts, res.accessReview.tag], [["history"], [], null]);
  assert.equal(env.handedOff.length, 0);
  await installRelease(key, undefined, undefined, { acceptAccess: res.accessReview });
  assert.equal(env.handedOff.length, 1);
});

test("Extainium's own update compares with its own manifest", T, async () => {
  const env = profile({ ...OLD, version: "2.0", permissions: [], host_permissions: ["https://api.github.com/*"] }, { version: "1.0" });
  env.runtimeId = KEY.id;
  assert.equal((await installRelease(K)).accessReview, undefined);
  assert.equal(env.handedOff.length, 1);
});

// ---- The pages (ui-logic.js), fed with real trackedView entries ----

test("the card shows a review while its build is installable over the version it was compared with", T, async () => {
  const env = profile();
  await installRelease(K);
  let [v] = await trackedView();
  assert.equal(accessReviewOf(v), v.record.accessReview);
  assert.match(accessReviewText(v.record.accessReview), /^Wants new access: .+; .+\.$/, "sites and the permission, in one sentence");
  env.install(KEY.id, "1.5");
  [v] = await trackedView();
  assert.equal(accessReviewOf(v), null, "the installed version changed since: the next install compares again");
  env.install(KEY.id, "1.0");
  record(env).releases = [];
  [v] = await trackedView();
  assert.equal(accessReviewOf(v), null, "the reviewed release is gone");
});

test("the popup lists a held update for review in Extainium, not as an update to run", T, async () => {
  profile();
  let [v] = await trackedView();
  assert.deepEqual(popupSummary([v]).updates.map((x) => x.key), [K]);
  await installRelease(K);
  [v] = await trackedView();
  const summary = popupSummary([v]);
  assert.deepEqual([summary.updates.length, summary.attention.map((x) => x.key), summary.state], [0, [K], "attention"]);
});

// A review of an older release (Install a specific release) does not hide the latest update from the popup.
test("the popup still offers the latest update while an older release waits for review", T, async () => {
  const env = profile();
  await installRelease(K);
  const r = record(env);
  r.releases.push({ ...r.releases[0], tag: "v1" });
  r.accessReview.tag = "v1";
  const [v] = await trackedView();
  assert.ok(accessReviewOf(v), "the card shows the review of v1");
  assert.deepEqual(popupSummary([v]).updates.map((x) => x.key), [K]);
});

test("a popup row whose update is held says to review it in Extainium", T, async () => {
  profile();
  const [v] = await trackedView();
  const updates = popupUpdates({ install: (key) => installUpdate(key), openTab: async () => {} });
  await updates.update(v);
  const row = updates.row(K);
  assert.ok(row && !row.busy && !row.error && /Extainium/.test(row.text), JSON.stringify(row));
});

// ---- With held-back updates (hold.js: Pause updates, minimum release age) ----

// The popup's update and Update all never start on a held record, so no review starts either.
test("a paused or waiting update starts no access review from the popup or Update all", T, async () => {
  for (const hold of [(env) => setPaused(K, true), (env) => setMinReleaseAge(365)]) {
    const env = profile();
    record(env).releases[0].publishedAt = new Date().toISOString();
    await hold(env);
    assert.equal(await installUpdate(K), null);
    assert.equal(env.handedOff.length, 0);
    assert.ok(!record(env).accessReview);
  }
});

// One place per entry: a held update with a stored review counts as held, not as a review.
test("a held update shows no review of its latest build and counts once, under Held back", T, async () => {
  const env = profile();
  await installRelease(K);
  await setPaused(K, true);
  const [v] = await trackedView();
  assert.equal(v.state, "paused");
  assert.equal(accessReviewOf(v), null);
  const summary = popupSummary([v]);
  assert.deepEqual([summary.updates.length, summary.attention.length], [0, 0]);
  assert.deepEqual(listGroups([v]).map((g) => g.id), ["held"]);
  await setPaused(K, false);
  const [again] = await trackedView();
  assert.ok(accessReviewOf(again), "offered again: the review shows");
  assert.deepEqual(popupSummary([again]).attention.map((x) => x.key), [K]);
  assert.deepEqual(listGroups([again]).map((g) => g.id), ["updates"]);
  assert.equal(env.handedOff.length, 0);
});

// Install a specific release works while paused; a stop for access there is the user's to answer.
test("a release installed by hand on a paused record is still checked, and its review shows", T, async () => {
  const env = profile();
  const r = record(env);
  r.releases.push({ ...r.releases[0], tag: "v1", assets: [{ ...r.releases[0].assets[0], name: "x-1.zip", url: "https://github.com/o/r/releases/download/v1/x-1.zip" }] });
  fakeGithub([{ tag: "v2", assets: [{ name: "x-2.zip", bytes: zipOf(NEW) }] }, { tag: "v1", assets: [{ name: "x-1.zip", bytes: zipOf({ ...NEW, version: "1.9" }) }] }]);
  await setPaused(K, true);
  const res = await installRelease(K, "v1");
  assert.equal(res.accessReview.tag, "v1");
  assert.equal(env.handedOff.length, 0);
  const [v] = await trackedView();
  assert.equal(v.state, "paused");
  assert.deepEqual(accessReviewOf(v), res.accessReview);
  assert.equal(popupSummary([v]).attention.length, 0, "the popup leaves a held record alone");
});

// Review F9: every review an explicit install starts can be answered on the card.
test("the latest release picked by hand while paused, and a pre-release with no stable latest, show their review", T, async () => {
  let env = profile();
  await setPaused(K, true);
  assert.ok((await installRelease(K, "v2")).accessReview.explicit);
  let [v] = await trackedView();
  assert.equal(v.state, "paused");
  assert.ok(accessReviewOf(v), "the user asked for it");
  env = profile();
  record(env).releases[0].prerelease = true;
  assert.ok((await installRelease(K, "v2")).accessReview);
  [v] = await trackedView();
  assert.equal(v.canInstall, false, "no stable latest");
  assert.ok(accessReviewOf(v));
  assert.equal(env.handedOff.length, 0);
});

// Review F10: an asset of another installed extension is an identity change before it is a review.
test("an asset that installs as another installed extension asks for the identity change, not an access review", T, async () => {
  const OTHER = "a".repeat(32);
  const env = profile();
  env.extensions.push({ id: OTHER, name: "Old", version: "1.0", enabled: true, installType: "normal", permissions: [], hostPermissions: [] });
  record(env).extensionId = OTHER;
  await assert.rejects(installRelease(K), /confirm the identity change first/);
  const [v] = await trackedView();
  assert.equal(v.state, "identity-change");
  assert.ok(!v.record.accessReview);
  assert.equal(env.handedOff.length, 0);
  await manager.confirmIdentityChange(K);
  assert.ok((await installRelease(K)).accessReview, "then the update of the new extension is reviewed");
});

// Review F8: a source re-check that finds a version still held back installs and reviews nothing.
test("a source update whose re-check finds a held-back version reviews and hands off nothing", T, async () => {
  for (const next of [{ ...OLD, version: "3.0", permissions: ["storage", "downloads"] }, { ...OLD, version: "3.0" }]) {
    const SELF_URL = "https://example.org/ext/update.xml";
    const env = fakeChrome({ extensions: [{ id: KEY.id, version: "1.0", name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL,
      permissions: ["storage"], hostPermissions: ["https://example.com/*"] }] });
    env.store.schema = 2;
    env.granted.add("https://example.org/*");
    fakeGithub([]);
    const k = `url:${KEY.id}`;
    env.store["repo:" + k] = { ...newSourceRecord("updateUrl", KEY.id, { updateUrl: SELF_URL }),
      latest: { version: "2.0", codebase: "https://example.org/ext/2.crx", size: null, hash: null }, latestSeen: { version: "2.0", at: Date.now() - 3 * 86400000 } };
    await setMinReleaseAge(1);
    const crx = await packCrx3(zipOf(next), KEY.pkcs8);
    fakeUpdateServers({ files: { [SELF_URL]: updatesXml({ appid: KEY.id, version: "3.0", codebase: "https://example.org/ext/3.crx" }), "https://example.org/ext/3.crx": crx } });
    assert.equal((await trackedView())[0].state, "update");
    assert.equal(await installUpdate(k), null);
    assert.equal(env.handedOff.length, 0, next.permissions.join());
    assert.ok(!env.store["repo:" + k].accessReview);
    assert.equal((await trackedView())[0].state, "waiting");
  }
});

// Backups keep lastAccess (stored data); a backup without it still imports.
test("a backup keeps lastAccess and paused together, without the review", T, async () => {
  const env = profile();
  record(env).lastAccess = baseline("1.0", accessOf(OLD));
  await installRelease(K);
  await setPaused(K, true);
  const backup = await exportBackup();
  const fresh = fakeChrome();
  fresh.store.schema = 2;
  fakeGithub([]);
  await importBackup(backup);
  const r = fresh.store["repo:" + K];
  assert.deepEqual([r.paused, r.lastAccess, r.accessReview], [true, record(env).lastAccess, undefined]);
});

// Review F11: a backup takes back every lastAccess it can write.
test("a backup with a lastAccess of 501 sites imports", T, async () => {
  const hosts = Array.from({ length: 501 }, (_, i) => `https://x${i}.example/*`);
  const r = { ...newRecord("o", "r"), extensionId: KEY.id, lastAccess: baseline("1.0", { hosts }) };
  const { repos } = await parseBackup(JSON.stringify(makeBackup([r], {})));
  assert.deepEqual(repos[0].lastAccess, r.lastAccess);
});

test("lastAccess round-trips through a backup; a malformed one is refused", T, async () => {
  const env = profile(NEW, null);
  await installRelease(K);
  await browserInstalls(env, "2.0");
  const saved = record(env).lastAccess;
  assert.ok(saved);
  const backup = await exportBackup();
  const fresh = fakeChrome();
  fresh.store.schema = 2;
  fakeGithub([]);
  await importBackup(backup);
  assert.deepEqual(fresh.store["repo:" + K].lastAccess, saved);
  assert.equal(fresh.store["repo:" + K].accessReview, undefined, "a review is not in backups");
  const parsed = JSON.parse(backup);
  delete parsed.repos[0].lastAccess;
  fakeChrome().store.schema = 2;
  fakeGithub([]);
  await importBackup(JSON.stringify(parsed));
  parsed.repos[0].lastAccess = { extensionId: KEY.id, version: "1", permissions: [1], hosts: [] };
  fakeChrome().store.schema = 2;
  await assert.rejects(importBackup(JSON.stringify(parsed)), /^Error: import backup: repo #1 \(o\/r\): lastAccess is not null or/);
});
