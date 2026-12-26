// Hand-offs the browser has not confirmed. Observed on ungoogled-chromium 156
// and in a throwaway-profile experiment: after "Add extension" the installer
// deletes the downloaded CRX, but a running extension keeps its old version and
// management.onInstalled fires only once its processes are gone; after a
// browser restart the version changes without any event. A dismissed prompt
// leaves the CRX, an installer failure deletes it too, and Chromium's file
// checks are throttled, so the copy says nothing about the answer (owner
// decision, final round 2026-11-24): every unconfirmed hand-off after its
// prompt is "Not applied yet" with Install again; only the browser's evidence
// (an install event, or a version change since the hand-off) resolves it, and
// a browser start ends what it did not apply.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { extensionIdFromSpki, packCrx3 } from "../src/lib/crx.js";
import * as manager from "../src/lib/manager.js";
import { newRecord, newSourceRecord, withStateLock } from "../src/lib/store.js";
import { compareVersions } from "../src/lib/releases.js";
import { buildZip, crc32, parseZip, readManifest } from "../src/lib/zip.js";
import { offersInstall } from "../src/ui-logic.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers } from "./helpers/fake-update.js";

const { installRelease, reconcileInstalls, sweepDownloads, trackedView } = manager;
const zip = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url))); // manifest version 1.0
const K = "o/r";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (bytes) => "sha256:" + nodeCrypto.createHash("sha256").update(bytes).digest("hex");
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

async function crxKey() {
  const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
  const spki = new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }));
  return { pkcs8, id: await extensionIdFromSpki(spki) };
}

// Another build of the same manifest version (one more file).
function rebuiltZip() {
  const data = new TextEncoder().encode("different rebuild");
  return buildZip([...parseZip(zip), { name: "new.txt", flags: 0, method: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
}

// The fixture with manifest version set to version.
async function versionZip(version) {
  const entries = parseZip(zip);
  const data = new TextEncoder().encode(JSON.stringify({ ...(await readManifest(entries)), version }));
  return buildZip([...entries.filter((e) => e.name !== "manifest.json"),
    { name: "manifest.json", flags: 0, method: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
}

const release = (tag, crx, n) => ({
  tag, prerelease: false, publishedAt: `2026-0${n}-01T00:00:00Z`, updatedAt: `2026-0${n}-01T00:00:00Z`, htmlUrl: "",
  assets: [{ name: "example.crx", url: `https://github.com/o/r/releases/download/${tag}/example.crx`, size: crx.length, digest: sha256(crx) }],
});

// A tracked GitHub repo whose extension runs version (0.9: record.installed
// v0; 1.0: release v1's build) with releases builds ({ tag: crx }, oldest
// first; default: v1 holds the 1.0 CRX).
async function updateSetup({ platform = "desktop", version = "0.9", builds = null, key = null, digestless = false } = {}) {
  key ??= await crxKey();
  builds ??= { v1: await packCrx3(zip, key.pkcs8) };
  const env = fakeChrome({ extensions: [{ id: key.id, version, name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.setPlatform(platform);
  const tags = Object.keys(builds);
  const digestOf = (bytes) => (digestless ? null : sha256(bytes)); // GitLab and Forgejo give no asset digest
  const gh = fakeGithub(tags.map((tag, n) => ({ tag, publishedAt: release(tag, builds[tag], n + 1).publishedAt, assets: [{ name: "example.crx", bytes: builds[tag], digest: digestOf(builds[tag]) }] })));
  const releases = tags.map((tag, n) => release(tag, builds[tag], n + 1)).reverse();
  if (digestless) for (const r of releases) r.assets[0].digest = null;
  env.store["repo:o/r"] = {
    ...newRecord("o", "r"), template: "example.crx", extensionId: key.id,
    installed: version === "0.9" ? { tag: "v0", digest: null, version: "0.9" } : { tag: "v1", digest: digestOf(builds.v1), version: "1.0" },
    releases,
  };
  return { env, key, crx: builds.v1, builds, gh };
}

test("digest failures persist regardless of words in the asset name", async () => {
  const key = await crxKey();
  const builds = { v1: await packCrx3(zip, key.pkcs8) };
  const names = fc.array(fc.constantFrom("no release", "available", "is already tracked", "update", "is not tracked"), { minLength: 1 });
  await fc.assert(fc.asyncProperty(names, async (words) => {
    const { env } = await updateSetup({ key, builds });
    const record = env.store["repo:o/r"];
    const asset = record.releases[0].assets[0];
    record.template = "*.crx";
    asset.name = words.join(" ") + ".crx";
    asset.digest = "sha256:" + "0".repeat(64);
    await assert.rejects(installRelease(K), /does not match GitHub digest/);
    assert.match(env.store["repo:o/r"].installError?.message, /does not match GitHub digest/);
  }), { examples: [[["no release", "available"]]] });
});

// Two builds of version 1.0: release v1 (a) and the rebuild v2 (b), the latest.
async function twoBuilds(opts = {}) {
  const key = await crxKey();
  const builds = { v1: await packCrx3(zip, key.pkcs8), v2: await packCrx3(rebuiltZip(), key.pkcs8) };
  return updateSetup({ ...opts, key, builds });
}

// The user answers the prompt a while after it appeared (a desktop download
// completes once the prompt is answered); accept: the installer deletes the
// copy (Chromium does this before it decides to delay the update).
// The hand-off's start and the download's start move 10 s back.
function answerPrompt(env, { accept }) {
  env.hooks.beforeSet = async (obj) => {
    for (const v of Object.values(obj)) if (v && v.token && v.startedAt && !v.downloadDone) v.startedAt -= 10000;
  };
  env.onDownloadStarted = async (id) => {
    const f = env.files.get(id);
    f.startTime = new Date(Date.parse(f.startTime) - 10000).toISOString();
    if (accept) f.exists = false;
  };
}

const entries = (env) => Object.values(env.store).filter((v) => v && v.token);
const entryOf = (env, tag) => entries(env).find((e) => e.installed.tag === tag);

const DAY = 24 * 60 * 60 * 1000;

// A hand-off of release tag (default: the latest) whose prompt the user answers (answerPrompt).
async function promptedUpdate(opts = {}, { accept = true, tag } = {}) {
  const s = await updateSetup(opts);
  answerPrompt(s.env, { accept });
  await installRelease(K, tag);
  await sleep(30); // the page's check of a refusal candidate (cleanupTiming)
  return s;
}

// Owner decision 1: one neutral state after the prompt, whatever happened to the copy.
test("an unconfirmed hand-off after its prompt is Not applied yet with Install again, whether its copy was deleted or kept, past the grace period and days later", async () => {
  for (const accept of [true, false]) {
    const { env } = await promptedUpdate({}, { accept });
    let [view] = await trackedView();
    assert.deepEqual([view.state, view.pendingInstall.version, offersInstall(view)], ["not-applied", "1.0", true], "accept " + accept);
    assert.equal(env.badge, "", "not counted as an update to install");
    await sweepDownloads(Date.now() + manager.PENDING_GRACE_MS + 1);
    await sweepDownloads(Date.now() + 3 * DAY);
    [view] = await trackedView();
    assert.deepEqual([view.state, view.pendingInstall.version], ["not-applied", "1.0"], "kept until browser evidence or a browser start, accept " + accept);
    assert.deepEqual(entries(env).map((e) => [e.version, e.confirmedAt]), [["1.0", null]]);
    assert.deepEqual(Object.keys(entries(env)[0]).filter((k) => /vanish|foundGone|fileRemoved/.test(k)), [], "no file-based classification is stored");
  }
});

// F6 (closure repro "idempotent desktop"): the copy is only Extainium's to delete, never evidence.
test("file checks never decide the state: a stale check and a delete that reports success for a missing file leave the entry pending until browser evidence", async () => {
  const { env, key, crx } = await updateSetup();
  answerPrompt(env, { accept: false });
  await installRelease(K);
  env.files.get(1).exists = false; // deleted by someone; the browser's throttled check has not noticed
  const search = chrome.downloads.search;
  chrome.downloads.search = async (q) => (await search(q)).map((i) => ({ ...i, exists: true }));
  chrome.downloads.removeFile = async () => {}; // desktop DeleteFile reports success for a missing path
  await sweepDownloads(Date.now() + manager.PENDING_GRACE_MS + 1);
  chrome.downloads.search = search;
  await sweepDownloads(Date.now() + 3 * DAY);
  const [e] = entries(env);
  assert.deepEqual([e && e.version, e && e.confirmedAt, e && e.fileGone], ["1.0", null, true], "kept, its copy cleaned up");
  assert.equal((await trackedView())[0].state, "not-applied");
  env.install(key.id, "1.0"); // applied while the browser started, no event
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  const [view] = await trackedView();
  assert.deepEqual([view.state, view.record.installed], ["current", { tag: "v1", digest: sha256(crx), version: "1.0", publishedAt: "2026-01-01T00:00:00Z" }]);
  assert.deepEqual(entries(env), []);
});

test("the install event of the pending version commits it and ends the entry", async () => {
  const { env, key, crx } = await promptedUpdate();
  env.install(key.id, "1.0");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
  const [view] = await trackedView();
  assert.equal(view.state, "current");
  assert.deepEqual(view.record.installed, { tag: "v1", digest: sha256(crx), version: "1.0", publishedAt: "2026-01-01T00:00:00Z" });
  assert.equal(view.pendingInstall, null);
  assert.deepEqual(entries(env), []);
});

// Bug (desktop 0.1.22, uBlock 1.77.0): a hand-off the browser never installed
// (A), then Install again (B) of the same build, which the user adds: Chromium
// reports the install while B's download is still in progress and completes
// it after. The event resolves A, B stays pending, and the card said
// "Chromium has not applied 1.0 yet" next to Installed 1.0. A prompted
// hand-off of the very build the browser runs has nothing left to apply.
test("after a reinstall of the same build the browser reports, the card has no Not applied yet note for the build it runs", async () => {
  const { env, key, crx } = await updateSetup();
  await installRelease(K); // A: completed, never installed
  assert.equal((await trackedView())[0].state, "not-applied");
  env.newDownloadState = "in_progress";
  env.onDownloadStarted = async (id) => {
    setTimeout(async () => {
      env.install(key.id, "1.0");
      await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
      Object.assign(env.files.get(id), { state: "complete", endTime: new Date().toISOString(), exists: false });
      env.emitChanged({ id, state: { current: "complete" } });
    }, 20);
  };
  await installRelease(K); // B: Install again, added
  const [view] = await trackedView();
  assert.deepEqual(view.record.installed, { tag: "v1", digest: sha256(crx), version: "1.0", publishedAt: "2026-01-01T00:00:00Z" });
  assert.equal(view.state, "current");
  assert.equal(view.pendingInstall, null, "no pending install of the build the browser runs");
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  const [restarted] = await trackedView();
  assert.equal(restarted.state, "current");
  assert.equal(restarted.record.installError, undefined);
});

// Chromium (desktop) reports an added install about 6 ms before the download completes:
// runs the browser's install and event for version while download id is in progress,
// then completes it.
function addedWhileDownloading(env, id, version) {
  env.newDownloadState = "in_progress";
  env.onDownloadStarted = async (dl) => {
    setTimeout(async () => {
      env.install(id, version);
      await manager.handleExtensionInstalled({ id, version });
      Object.assign(env.files.get(dl), { state: "complete", endTime: new Date().toISOString(), exists: false });
      env.emitChanged({ id: dl, state: { current: "complete" } });
    }, 20);
  };
}

// Bug (ungoogled-chromium 158, Install from file): Cancel at the prompt of a file (A), Install
// file again (B) and Add. The install event came while B's download was in progress and
// resolved A; B kept "Chromium has not applied 1.0 yet" although the browser runs its build.
test("a reinstalled file the browser reports while its download is in progress is added, not Not applied yet, after a cancelled prompt of the same file", async () => {
  for (const runs of [null, "1.0"]) {
    const key = await crxKey();
    const crx = await packCrx3(zip, key.pkcs8);
    const env = fakeChrome({ extensions: runs ? [{ id: key.id, version: runs, name: "Example", enabled: true, installType: "normal" }] : [] });
    env.store.schema = 2;
    env.setPlatform("desktop");
    answerPrompt(env, { accept: false });
    const cancelled = await manager.installFile(crx, "example.crx");
    await sleep(2);
    addedWhileDownloading(env, key.id, "1.0");
    const added = await manager.installFile(crx, "example.crx");
    assert.equal(added.confirmed, true, "runs " + runs);
    assert.equal(await manager.handOffState(added.token), "confirmed", "runs " + runs);
    assert.notEqual(await manager.handOffState(cancelled.token), "pending", "the browser runs its build too; runs " + runs);
  }
});

// The same race with two builds of one version: the event may come from the build still
// downloading, so it names neither build (no digest is guessed) and that hand-off stays pending.
test("an install event while a rebuild of the same version is downloading after a cancelled prompt of the other build records no digest", async () => {
  const { env, key } = await twoBuilds();
  answerPrompt(env, { accept: false });
  await installRelease(K, "v1"); // cancelled
  await sleep(2);
  addedWhileDownloading(env, key.id, "1.0");
  await installRelease(K, "v2"); // added
  const [view] = await trackedView();
  assert.deepEqual(view.record.installed, { tag: null, digest: null, version: "1.0" }, "either build may run");
  assert.equal(entryOf(env, "v2").version, "1.0", "the build that may run stays pending until its own evidence");
});

// Titanium shows a prompt once its download completed: the install event of an earlier accepted
// prompt (A) that comes while Install again (B) of the same build downloads leaves nothing for B
// to apply (the browser runs its build), but B's prompt opens after that, so its copy waits as a
// pending one's.
test("a same-build hand-off downloading at its build's install event is not Not applied yet and keeps its copy for its prompt until the grace period ends", async () => {
  const { env, key } = await updateSetup({ platform: "android" });
  await installRelease(K); // A: its prompt is accepted; Chromium delays the update
  env.files.get(1).exists = false;
  await sleep(2);
  env.newDownloadState = "in_progress";
  env.onDownloadStarted = async (id) => {
    setTimeout(async () => {
      env.install(key.id, "1.0"); // the extension goes idle: A's update applies while B downloads
      await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
      Object.assign(env.files.get(id), { state: "complete", endTime: new Date().toISOString() }); // B's prompt opens
      env.emitChanged({ id, state: { current: "complete" } });
    }, 20);
  };
  await installRelease(K);
  assert.deepEqual(env.removed, [], "B's prompt may still be open");
  const e = entries(env).find((x) => x.downloadId === 2);
  assert.equal(await manager.handOffState(e.token), "confirmed", "the browser runs B's build");
  await sweepDownloads();
  assert.deepEqual(env.removed, [], "a sweep within the grace period keeps it");
  await sweepDownloads(Date.now() + manager.PENDING_GRACE_MS);
  assert.ok(env.removed.includes(2), "deleted once the grace period ended");
  assert.equal((await trackedView())[0].pendingInstall, null);
});

// Review round 2 of the reinstall fix: build identity is the CRX hash, the proof follows the browser, and
// install events keep their order.

// A pending entry written directly (fields as handOff stores them).
const pendingEntry = (id, token, { tag = null, digest = null, crxHash, downloadDone, version = "1.0", repoKey = K, n = 1 }) => ({
  token, repoKey, extensionId: id, version, installed: { tag, digest, version }, crxHash,
  fromVersion: "0.9", signedWith: null, downloadId: n, downloadDone, promptAt: downloadDone ? 100 * n : null,
  promptFrom: downloadDone ? 100 * n : undefined, promptTo: downloadDone ? 100 * n : undefined, promptSeq: downloadDone ? n : undefined,
  at: Date.now(), confirmedAt: null, fileGone: true, removeError: null,
});

// F1: the same CRX handed off from a file (A, dismissed) and from the tracked release (B, added while
// downloading). The release tag (v2) is not the manifest version (1.0).
test("the same CRX handed off from a file and from the release: the card shows the release build installed, not Not applied yet", { timeout: 20000 }, async () => {
  const key = await crxKey();
  const crx = await packCrx3(zip, key.pkcs8);
  const env = fakeChrome({ extensions: [{ id: key.id, version: "0.9", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.setPlatform("desktop");
  const rel = release("v2", crx, 1);
  env.store["repo:o/r"] = { ...newRecord("o", "r"), template: "example.crx", extensionId: key.id, installed: { tag: "v0", digest: null, version: "0.9" }, releases: [rel] };
  fakeGithub([{ tag: "v2", publishedAt: rel.publishedAt, assets: [{ name: "example.crx", bytes: crx, digest: sha256(crx) }] }]);
  answerPrompt(env, { accept: false });
  await manager.installFile(crx, "example.crx");
  await sleep(2);
  addedWhileDownloading(env, key.id, "1.0");
  await installRelease(K);
  const [view] = await trackedView();
  assert.deepEqual(view.record.installed, { tag: "v2", digest: sha256(crx), version: "1.0", publishedAt: "2026-01-01T00:00:00Z" });
  assert.deepEqual([view.state, view.pendingInstall], ["current", null]);
  const b = entries(env).find((e) => e.repoKey === K && e.version && !e.confirmedAt);
  if (b) assert.equal(await manager.handOffState(b.token), "confirmed");
});

// F2: different CRXs under one tag without an asset digest (GitLab, Forgejo) are different builds.
test("different CRXs of one digestless release tag record the version only and confirm none, on desktop and on Android", { timeout: 20000 }, async () => {
  for (const platform of ["desktop", "android"]) {
    const key = await crxKey();
    const env = fakeChrome({ extensions: [{ id: key.id, version: "1.0", name: "Example", enabled: true, installType: "normal" }] });
    env.store.schema = 2;
    env.setPlatform(platform);
    env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: key.id };
    env.store["install:a"] = pendingEntry(key.id, "a", { tag: "v2", crxHash: "hash-a", downloadDone: true, n: 1 });
    // desktop: B still downloading (added); Android: B prompted after A
    env.store["install:b"] = pendingEntry(key.id, "b", { tag: "v2", crxHash: "hash-b", downloadDone: platform === "android", n: 2 });
    await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
    assert.deepEqual(env.store["repo:o/r"].installed, { tag: null, digest: null, version: "1.0" }, platform);
    assert.notEqual(await manager.handOffState("a"), "confirmed", platform + ": the event may be B's");
    assert.equal(await manager.handOffState("b"), "pending", platform);
  }
});

// F2: a recorded tag without a digest does not hide a pending hand-off of another CRX of that tag.
test("a pending hand-off of another CRX under the installed digestless tag stays Not applied yet on the card", { timeout: 20000 }, async () => {
  const key = await crxKey();
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.0", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.setPlatform("android");
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: key.id, installed: { tag: "v2", digest: null, version: "1.0" } };
  env.store["install:a"] = pendingEntry(key.id, "a", { tag: "v2", crxHash: "hash-a", downloadDone: true, n: 1 });
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" }); // A applied: the browser runs hash-a
  env.store["install:b"] = pendingEntry(key.id, "b", { tag: "v2", crxHash: "hash-b", downloadDone: true, n: 2 }); // its prompt is open
  const [view] = await trackedView();
  assert.equal(view.pendingInstall && view.pendingInstall.tag, "v2", "B's build is not the one the browser runs");
  assert.equal(await manager.handOffState("b"), "pending");
});

// F4: install events reach the state lock in the order the browser sent them, whatever a lookup before it takes.
test("an earlier install event whose platform lookup is slow does not overwrite the later event's installed build", { timeout: 20000 }, async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const env = fakeChrome({ extensions: [{ id, version: "2.0", name: "Example", enabled: true }] });
  env.store.schema = 2;
  env.setPlatform("desktop");
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: id };
  env.store["install:a"] = pendingEntry(id, "a", { tag: "v1.0", digest: "sha256:1.0", crxHash: "hash1", downloadDone: false, version: "1.0", n: 1 });
  env.store["install:b"] = pendingEntry(id, "b", { tag: "v2.0", digest: "sha256:2.0", crxHash: "hash2", downloadDone: false, version: "2.0", n: 2 });
  let release, entered;
  const blocked = new Promise((r) => (release = r));
  const arrived = new Promise((r) => (entered = r));
  const platformInfo = chrome.runtime.getPlatformInfo;
  let calls = 0;
  chrome.runtime.getPlatformInfo = async () => {
    if (++calls === 1) { entered(); await blocked; }
    return platformInfo();
  };
  const older = manager.handleExtensionInstalled({ id, version: "1.0" }); // the browser sent v1, then v2
  await Promise.race([arrived, sleep(50)]);
  const newer = manager.handleExtensionInstalled({ id, version: "2.0" });
  await sleep(20);
  release();
  await Promise.all([older, newer]);
  chrome.runtime.getPlatformInfo = platformInfo;
  assert.deepEqual(env.store["repo:o/r"].installed, { tag: "v2.0", digest: "sha256:2.0", version: "2.0" });
});

// F5: the proof that the browser runs a CRX holds only while it reports that extension at that version.
test("a same-CRX hand-off is not reported added once the extension was uninstalled or moved to another version", { timeout: 20000 }, async () => {
  for (const change of ["uninstall", "update"]) {
    const key = await crxKey();
    const crx = await packCrx3(zip, key.pkcs8);
    const env = fakeChrome({ extensions: [{ id: key.id, version: "0.9", name: "Example", enabled: true, installType: "normal" }] });
    env.store.schema = 2;
    env.setPlatform("desktop");
    await manager.installFile(crx, "example.crx"); // A: accepted; Chromium delays it
    env.newDownloadState = "in_progress";
    env.onDownloadStarted = async (dl) => {
      setTimeout(async () => {
        env.install(key.id, "1.0"); // A applies while B's prompt is open
        await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
        if (change === "uninstall") {
          env.extensions = [];
          await manager.handleExtensionUninstalled(key.id);
        } else env.install(key.id, "2.0"); // updated from elsewhere; its event comes later
        Object.assign(env.files.get(dl), { state: "complete", endTime: new Date().toISOString() }); // B cancelled
        env.emitChanged({ id: dl, state: { current: "complete" } });
      }, 20);
    };
    const b = await manager.installFile(crx, "example.crx");
    assert.equal(b.confirmed, false, change);
    assert.notEqual(await manager.handOffState(b.token), "confirmed", change);
    if (change === "uninstall") {
      env.install(key.id, "1.0"); // installed again from elsewhere, an event Extainium did not see
      assert.notEqual(await manager.handOffState(b.token), "confirmed", "uninstall forgot which CRX ran");
    }
  }
});

// Two prompts in one clock tick keep their order: the later one is the newest prompt.
test("same-tick prompts retain the newest pending build after an older build applies", async () => {
  const { env, key } = await twoBuilds({ platform: "android" });
  const realNow = Date.now;
  const now = realNow();
  Date.now = () => now;
  try {
    await installRelease(K, "v1");
    await installRelease(K, "v2");
    assert.equal(entryOf(env, "v1").at, entryOf(env, "v2").at);
    env.install(key.id, "1.0");
    await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
    assert.ok(entryOf(env, "v2")?.version, "the later prompt can still be answered");
    assert.equal(entryOf(env, "v1"), undefined);
    assert.equal(env.store["repo:o/r"].installed.digest, null, "the event cannot identify a same-version build");
  } finally { Date.now = realNow; }
});

// Owner decision 2: a version that changed since the hand-off resolves it, without an event.
test("a comparison after a browser restart commits a pending update the browser applied without an event", async () => {
  const { env, key, crx } = await promptedUpdate();
  await reconcileInstalls();
  assert.equal((await trackedView())[0].state, "not-applied", "not applied yet: nothing changes");
  env.install(key.id, "1.0"); // applied while the browser started
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  const [view] = await trackedView();
  assert.equal(view.state, "current");
  assert.deepEqual(view.record.installed, { tag: "v1", digest: sha256(crx), version: "1.0", publishedAt: "2026-01-01T00:00:00Z" });
  assert.deepEqual(entries(env), []);
});

// Chromium applies pending updates while it starts: one prompted before the start and not applied never applies.
test("a browser start without the version ends the pending entry and offers the update again; a periodic comparison and an entry prompted after the start keep it", async () => {
  for (const accept of [true, false]) {
    const { env } = await promptedUpdate({}, { accept });
    const [{ promptAt }] = entries(env);
    await reconcileInstalls();
    await reconcileInstalls({ startedAt: promptAt });
    assert.equal((await trackedView())[0].state, "not-applied");
    await reconcileInstalls({ startedAt: promptAt + 1 });
    const [view] = await trackedView();
    assert.deepEqual([view.state, view.pendingInstall], ["update", null]);
    assert.equal(view.record.installed.version, "0.9");
    assert.equal(env.badge, "1", "offered again");
    assert.deepEqual(entries(env), []);
  }
});

test("a comparison ends a pending entry whose extension was uninstalled or runs a newer version, without committing it; a first install waits for the extension", async () => {
  for (const change of ["uninstalled", "newer"]) {
    const { env, key } = await promptedUpdate();
    if (change === "uninstalled") env.extensions = [];
    else env.install(key.id, "1.5");
    await reconcileInstalls();
    const [view] = await trackedView();
    assert.equal(view.pendingInstall, null, change);
    assert.equal(view.record.installed.version, "0.9", change);
    assert.deepEqual(entries(env), [], change);
  }
  // Not installed at the hand-off: its prompt may still be answered.
  const { env, key, crx } = await updateSetup({ platform: "android" });
  env.extensions = [];
  await installRelease(K);
  await reconcileInstalls();
  assert.deepEqual(entries(env).map((e) => [e.fromVersion, e.version]), [[null, "1.0"]]);
  env.install(key.id, "1.0");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
  assert.deepEqual((await trackedView())[0].record.installed, { tag: "v1", digest: sha256(crx), version: "1.0", publishedAt: "2026-01-01T00:00:00Z" });
});

// Observed: two accepted updates while delayed; Chromium applies only the newest (one install event).
test("the install event of a newer version also ends an older pending entry of that extension", async () => {
  const { env, key } = await promptedUpdate();
  env.install(key.id, "1.1");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.1" });
  assert.equal((await trackedView())[0].pendingInstall, null);
  assert.deepEqual(entries(env), []);
});

// F9 + F7 (closure repros "stale file check must not supersede", "event cannot prefer"):
// a later hand-off ends nothing, and an event names a version, not a build.
test("a later hand-off of the same version never ends an earlier one; their install event records the version without a digest and keeps the newest prompt pending", async () => {
  for (const stale of [false, true]) {
    const { env, key } = await twoBuilds({ platform: "android" });
    await installRelease(K, "v1");
    env.files.get(1).exists = false; // accepted (or its install failed); Chromium delays it
    const search = chrome.downloads.search;
    if (stale) chrome.downloads.search = async (q) => (await search(q)).map((i) => ({ ...i, exists: true }));
    await sleep(2);
    await installRelease(K, "v2"); // its prompt shows now; it may be dismissed or still open
    await sweepDownloads();
    chrome.downloads.search = search;
    assert.deepEqual([entryOf(env, "v1").version, entryOf(env, "v2").version], ["1.0", "1.0"], "the later hand-off ends nothing");
    assert.equal((await trackedView())[0].pendingInstall.tag, "v2", "the newest prompt shows");
    env.install(key.id, "1.0");
    await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
    const [view] = await trackedView();
    assert.deepEqual(view.record.installed, { tag: null, digest: null, version: "1.0" }, "either build may run: no digest is guessed");
    assert.deepEqual([entryOf(env, "v1"), entryOf(env, "v2").version, entryOf(env, "v2").fromVersion], [undefined, "1.0", "1.0"],
      "the newest prompt may still be unanswered; from now on only its own install event resolves it");
    assert.equal(view.pendingInstall.tag, "v2");
  }
});

// F7 (closure repro "version change alone"): a version change does not name the build either.
test("a version change with two builds of that version pending records the version without a digest", async () => {
  const { env, key } = await twoBuilds({ platform: "android" });
  await installRelease(K, "v1");
  env.files.get(1).exists = false; // v1 accepted
  await sleep(2);
  await installRelease(K, "v2");
  env.files.get(2).exists = false; // v2's install failed: its copy is deleted as well
  await sweepDownloads();
  env.install(key.id, "1.0"); // the browser applied v1 at its start, without an event
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  const [view] = await trackedView();
  assert.deepEqual(view.record.installed, { tag: null, digest: null, version: "1.0" });
  assert.deepEqual(entries(env).filter((e) => e.version && !e.confirmedAt), [], "the browser start ends both");
});

// F7: a same-version rebuild is not proven applied by the version alone; its install event decides (digest rule).
test("a pending rebuild of the installed version is not committed by a version comparison; its install event commits it; a browser start without it offers it again", async () => {
  const { env, key, builds } = await twoBuilds({ version: "1.0" });
  answerPrompt(env, { accept: true });
  await installRelease(K); // v2, the rebuild
  await sleep(30);
  assert.equal((await trackedView())[0].state, "not-applied");
  await reconcileInstalls();
  let [view] = await trackedView();
  assert.deepEqual([view.state, view.record.installed.digest], ["not-applied", sha256(builds.v1)]);
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
  [view] = await trackedView();
  assert.deepEqual([view.state, view.record.installed.digest], ["current", sha256(builds.v2)], "the event commits the rebuild");
  const s = await twoBuilds({ version: "1.0" });
  answerPrompt(s.env, { accept: true });
  await installRelease(K);
  await sleep(30);
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  [view] = await trackedView();
  assert.deepEqual([view.state, view.record.installed.digest, view.pendingInstall], ["update", sha256(s.builds.v1), null]);
  assert.equal(view.record.installError, undefined, "a same-version rebuild is uncertain, not a proven failure");
});

// A browser start may apply an accepted build of the running version without any event, so it leaves the CRX the browser runs unknown.
test("after a browser start that may have applied another build of the running version, a new hand-off of the earlier confirmed build is not reported added", async () => {
  const { env, key, builds } = await twoBuilds();
  answerPrompt(env, { accept: true });
  await installRelease(K, "v2");
  await sleep(30);
  env.install(key.id, "1.0");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
  assert.equal(env.store["repo:o/r"].installed.digest, sha256(builds.v2), "the event commits the rebuild");
  await installRelease(K, "v1"); // accepted; Chromium waits until the extension is idle or the browser starts
  await sleep(30);
  await reconcileInstalls({ startedAt: Date.now() + 1 }); // the start applied v1 without an event, or applied nothing
  // Review F1: the card does not read the last confirmed digest as the running build either.
  let [view] = await trackedView();
  assert.equal(view.record.installed.digest, sha256(builds.v2), "the last confirmed build stays on record");
  assert.equal(view.state, "update", "the latest build is not known to run");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" }); // an event that names no hand-off names no build either
  [view] = await trackedView();
  assert.equal(view.state, "update", "still not known after an event naming no hand-off");
  await installRelease(K, "v2");
  await sleep(30);
  const again = entries(env).find((e) => e.installed.tag === "v2" && !e.confirmedAt);
  assert.equal(await manager.handOffState(again.token), "pending");
  [view] = await trackedView();
  assert.deepEqual([view.state, view.pendingInstall && view.pendingInstall.tag], ["not-applied", "v2"], "the hand-off shows as Not applied yet");
  // Its install event names the build again: Current, nothing pending.
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
  [view] = await trackedView();
  assert.deepEqual([view.state, view.pendingInstall, view.record.installed.digest], ["current", null, sha256(builds.v2)]);
});

// Private-listing review F1: with the running build unknown, a release tag says nothing against the manifest version.
test("after a start leaves the running build unknown, a latest tag below the manifest version is not current, and its pending hand-off shows", async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const env = fakeChrome({ extensions: [{ id, version: "3.0", name: "X", enabled: true }] });
  env.store.schema = 2;
  const asset = { name: "example.crx", url: "https://github.com/o/r/releases/download/v2/example.crx", size: 1, digest: "sha256:A" };
  env.store["repo:o/r"] = { ...newRecord("o", "r"), template: "example.crx", extensionId: id,
    installed: { tag: "v2", digest: "sha256:A", version: "3.0" }, releases: [{ tag: "v2", prerelease: false, publishedAt: "2026-01-01T00:00:00Z", assets: [asset] }] };
  env.store.runningCrx = { [id]: { version: "3.0", crxHash: "A" } };
  const pending = (tag, hash) => ({ token: "pending", repoKey: K, extensionId: id, version: "3.0", installed: { tag, digest: "sha256:" + hash, version: "3.0" },
    crxHash: hash, fromVersion: "3.0", signedWith: null, downloadId: 1, downloadDone: true, promptAt: 1, at: 1, confirmedAt: null, fileGone: true, removeError: null });
  env.store["install:pending"] = pending("v1", "B"); // release v1 built as 3.0 too
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  assert.equal(env.store.runningCrx[id].crxHash, null);
  assert.equal((await trackedView())[0].state, "update", "v1's build may run: v2 is not known to");
  env.store["install:pending"] = pending("v2", "A");
  const [view] = await trackedView();
  assert.deepEqual([view.state, view.pendingInstall && view.pendingInstall.tag], ["not-applied", "v2"]);
});

// Review F1 (negative side): a start that ended only a hand-off of the very CRX the browser runs leaves that build known.
test("a browser start that ended only a hand-off of the build the browser runs leaves it current and a new hand-off of it added", async () => {
  const { env, key } = await twoBuilds();
  answerPrompt(env, { accept: true });
  await installRelease(K, "v2");
  await sleep(30);
  env.install(key.id, "1.0");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
  await installRelease(K, "v2"); // the same CRX again; its prompt is left open
  await sleep(30);
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  let [view] = await trackedView();
  assert.deepEqual([view.state, view.pendingInstall], ["current", null]);
  await installRelease(K, "v2");
  await sleep(30);
  const again = entries(env).filter((e) => e.installed.tag === "v2" && e.version && !e.confirmedAt).at(-1);
  assert.equal(await manager.handOffState(again.token), "confirmed");
  [view] = await trackedView();
  assert.deepEqual([view.state, view.pendingInstall], ["current", null], "the build the browser runs shows no Not applied yet");
});

// F7 (closure repro "self startup"): a start of Extainium is no install event.
test("Extainium's own pending rebuild is confirmed by its runtime update event, never by a plain start", async () => {
  const { env, key, builds } = await twoBuilds({ platform: "android", version: "1.0" });
  env.runtimeId = key.id;
  env.manifestVersion = "1.0";
  await installRelease(K, "v2");
  env.files.get(1).exists = false; // failed, or still waiting
  assert.equal(await manager.confirmOwnInstall({ reason: "chrome_update" }), false);
  assert.equal(await manager.confirmOwnInstall(undefined), false);
  assert.equal((await trackedView())[0].record.installed.digest, sha256(builds.v1), "a start is not an install event");
  assert.equal(await manager.confirmOwnInstall({ reason: "update", previousVersion: "1.0" }), true);
  assert.equal((await trackedView())[0].record.installed.digest, sha256(builds.v2), "the new instance's update event is its install event");
});

// F8 (closure repro "sweep must order"): prompt times come from the browser, never from the sweep's clock.
test("a completion the sweep recovers keeps the browser's completion time as its prompt time, for the order and the browser start", async () => {
  const { env } = await twoBuilds({ platform: "android" });
  await installRelease(K, "v1");
  const old = entryOf(env, "v1");
  env.store["install:" + old.token] = { ...old, downloadDone: false, promptAt: null }; // its page went away before recording the completion
  await sleep(5);
  await installRelease(K, "v2");
  await sleep(5);
  await sweepDownloads();
  const recovered = entryOf(env, "v1");
  assert.equal(recovered.promptAt, Date.parse(env.files.get(1).endTime));
  assert.equal((await trackedView())[0].pendingInstall.tag, "v2", "the newest prompt");
  await reconcileInstalls({ startedAt: entryOf(env, "v2").promptAt });
  assert.deepEqual([entryOf(env, "v1"), entryOf(env, "v2").version], [undefined, "1.0"], "prompted before the start: ended; after it: kept");
});

// F5: the refusal rule stays; any later evidence that an install of that extension worked retracts its banner.
test("a quick Add on desktop may raise the flag banner, but the install's event, its version change or any later install event of that extension retracts it", async () => {
  for (const how of ["event", "restart", "later event"]) {
    const { env, key } = await updateSetup();
    env.onDownloadStarted = async (id) => { env.files.get(id).exists = false; }; // answered within INSTALL_REFUSED_MS; the update waits
    await installRelease(K);
    await sleep(30);
    assert.equal(env.store.installBlocked && env.store.installBlocked.hint, "flag", how);
    assert.equal((await trackedView())[0].state, "not-applied", how);
    if (how === "event") {
      env.install(key.id, "1.0");
      await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
    } else if (how === "restart") {
      env.install(key.id, "1.0");
      await reconcileInstalls({ startedAt: Date.now() + 1 });
    } else {
      await reconcileInstalls({ startedAt: Date.now() + 1 }); // not applied: the entry ends
      assert.deepEqual(entries(env), [], how);
      env.install(key.id, "1.1");
      await manager.handleExtensionInstalled({ id: key.id, version: "1.1" });
    }
    assert.equal(env.store.installBlocked, undefined, how);
  }
});

// F11: the badge counts the updates offered; Not applied yet is not one.
test("the badge drops an update once its prompt showed and counts it again when a browser start ends it", async () => {
  for (const platform of ["desktop", "android"]) {
    const { env } = await updateSetup({ platform });
    await manager.refreshBadge();
    assert.equal(env.badge, "1", platform);
    await installRelease(K);
    await sleep(30);
    assert.deepEqual([(await trackedView())[0].state, env.badge], ["not-applied", ""], platform);
    await reconcileInstalls({ startedAt: Date.now() + 1 });
    assert.deepEqual([(await trackedView())[0].state, env.badge], ["update", "1"], platform);
  }
});

test("an update a browser start did not apply is recorded locally and cleared by the next hand-off", async () => {
  const { env } = await updateSetup();
  await installRelease(K);
  await sleep(30);
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  let [view] = await trackedView();
  assert.equal(view.state, "update");
  assert.equal(view.record.installError.version, "1.0");
  assert.equal(view.record.installError.message, "update o/r: the browser did not apply 1.0");
  await installRelease(K);
  [view] = await trackedView();
  assert.equal("installError" in view.record, false);
});

// F12 (lib side): an install from a file follows the same rules.
test("handOffState is pending for every unconfirmed file install after its prompt, confirmed by evidence, and null once ended", async () => {
  const { env, key, crx } = await updateSetup();
  answerPrompt(env, { accept: true });
  const accepted = await manager.installFile(crx, "example.crx");
  assert.equal(accepted.fromVersion, "0.9");
  await sleep(2);
  answerPrompt(env, { accept: false });
  const dismissed = await manager.installFile(crx, "example.crx");
  await sleep(30);
  assert.deepEqual([await manager.handOffState(accepted.token), await manager.handOffState(dismissed.token)], ["pending", "pending"]);
  env.install(key.id, "1.0"); // applied at a browser start, no event
  const erase = chrome.downloads.erase;
  chrome.downloads.erase = async () => { throw new Error("erase failed"); }; // keeps the resolved entries listed
  await reconcileInstalls({ startedAt: Date.now() + 1 });
  chrome.downloads.erase = erase;
  assert.equal(await manager.handOffState(accepted.token), "confirmed");
  assert.equal(await manager.handOffState(dismissed.token), null, "its prompt ended with the restart");
  assert.equal(await manager.handOffState("no-such-token"), null);
});

// F13 + owner decision 7: model of the browser. Titanium's prompt is modal (a new prompt replaces an
// unanswered one), an accepted update waits while the extension runs, Chromium applies only the
// last accepted one (with an install event when the extension goes idle, without one at a
// restart), refuses a downgrade (its copy is deleted all the same), anyone may delete a copy and
// the browser's file checks may be stale.
test("property: hand-offs, answers, deleted copies, stale file checks, install events, restarts and sweeps: current only on the browser's version, no guessed digest, no lost entry that may still apply, and the badge counts the updates offered", async () => {
  const key = await crxKey();
  const builds = { v1: await packCrx3(zip, key.pkcs8), v2: await packCrx3(rebuiltZip(), key.pkcs8), v3: await packCrx3(await versionZip("2.0"), key.pkcs8) };
  const versionOf = { v0: "0.9", v1: "1.0", v2: "1.0", v3: "2.0" };
  // Weighted towards hand-offs of version 1.0, answers and install events, so several pending builds of one version meet often.
  const step = fc.oneof(
    { arbitrary: fc.record({ op: fc.constant("handOff"), tag: fc.constantFrom("v1", "v2", "v1", "v2", "v3") }), weight: 5 },
    // Desktop: added at once; Chromium reports the install while the download is still in progress.
    { arbitrary: fc.record({ op: fc.constant("handOffAdded"), tag: fc.constantFrom("v1", "v2", "v3") }), weight: 2 },
    { arbitrary: fc.record({ op: fc.constant("accept") }), weight: 4 },
    { arbitrary: fc.record({ op: fc.constant("idle") }), weight: 3 },
    { arbitrary: fc.record({ op: fc.constant("restart") }), weight: 1 },
    { arbitrary: fc.record({ op: fc.constantFrom("dismiss", "reconcile", "stale") }), weight: 1 },
    { arbitrary: fc.record({ op: fc.constant("vanish"), i: fc.nat(7) }), weight: 1 },
    { arbitrary: fc.record({ op: fc.constant("sweep"), late: fc.constantFrom(0, manager.PENDING_GRACE_MS + 1, 3 * DAY) }), weight: 1 },
    // Release v1's file is replaced by the rebuild (v2's CRX): one tag then stands for two CRXs, and
    // two tags for one CRX.
    { arbitrary: fc.record({ op: fc.constant("reupload") }), weight: 1 },
  );
  const hex = (bytes) => nodeCrypto.createHash("sha256").update(bytes).digest("hex");
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.array(step, { minLength: 1, maxLength: 14 }), async (desktop, rebuildIsLatest, runs1, digestless, keepCopies, steps) => {
      const tags = rebuildIsLatest ? ["v1", "v2"] : ["v1", "v2", "v3"];
      const { env, gh } = await updateSetup({ platform: desktop ? "desktop" : "android", version: runs1 ? "1.0" : "0.9", key, digestless, builds: Object.fromEntries(tags.map((t) => [t, builds[t]])) });
      let runsHash = runs1 ? hex(builds.v1) : null; // the CRX Chromium runs (crxHash)
      // Deleting copies fails: resolved entries stay stored, so each confirmation can be seen.
      if (keepCopies) env.removeFileError = new Error("delete failed");
      const latest = tags.at(-1);
      const search = chrome.downloads.search;
      let stale = false; // the browser's file check has not noticed deleted copies
      chrome.downloads.search = async (q) => (await search(q)).map((i) => (stale ? { ...i, exists: true } : i));
      await manager.refreshBadge();
      let applied = runs1 ? "v1" : "v0"; // the build Chromium runs
      let waiting = null; // the accepted prompt Chromium applies later
      const prompts = []; // { token, tag, downloadId, answer }
      const open = () => (prompts.at(-1) && prompts.at(-1).answer === null ? prompts.at(-1) : null);
      const version = () => env.extensions.find((e) => e.id === key.id).version;
      const apply = () => {
        if (!waiting) return false;
        env.install(key.id, versionOf[waiting.tag]);
        applied = waiting.tag;
        runsHash = waiting.crxHash;
        waiting = null;
        return true;
      };
      let committed = JSON.stringify(env.store["repo:o/r"].installed);
      // The digest Extainium's evidence names as running (a committed build), or null: a browser start
      // that ends a pending hand-off of the running version with another CRX may have applied it
      // without an event, so the committed digest is then history only (startUnknown until an event).
      let evidence = env.store["repo:o/r"].installed.digest;
      let startUnknown = false;
      const confirmedSeen = new Set();
      const wrongConfirmations = []; // seen as written: a confirmed entry whose copy is gone is dropped at once
      env.hooks.beforeSet = (obj) => {
        for (const v of Object.values(obj)) {
          if (!v || !v.token || !v.confirmedAt || confirmedSeen.has(v.token)) continue;
          confirmedSeen.add(v.token);
          if (v.crxHash !== runsHash) wrongConfirmations.push(v.installed.tag);
        }
      };
      for (const s of steps) {
        let event = false; // the step delivered an install event
        let ambiguousStart = false; // the step was a start that may have applied an unnamed build
        switch (s.op) {
          case "handOff": {
            if (open()) open().answer = "dismiss";
            if (s.tag === "v3" && rebuildIsLatest) break;
            const before = new Set(Object.keys(env.store));
            await installRelease(K, s.tag);
            const e = Object.entries(env.store).find(([k]) => k.startsWith("install:") && !before.has(k))[1];
            prompts.push({ token: e.token, tag: s.tag, crxHash: e.crxHash, downloadId: e.downloadId, answer: null });
            break;
          }
          case "reupload": {
            const r = gh.releases.find((x) => x.tag === "v1");
            r.assets = [{ name: "example.crx", bytes: builds.v2, digest: digestless ? null : sha256(builds.v2) }];
            const rec = env.store["repo:o/r"];
            rec.releases = rec.releases.map((x) => (x.tag === "v1" ? { ...x, assets: [{ ...x.assets[0], size: builds.v2.length, digest: digestless ? null : sha256(builds.v2) }] } : x));
            break;
          }
          case "handOffAdded": {
            if (!desktop) break; // Titanium shows the prompt only once the download completed
            if (open()) open().answer = "dismiss";
            if (s.tag === "v3" && rebuildIsLatest) break;
            const takes = compareVersions(versionOf[s.tag], version()) >= 0; // Chromium refuses a downgrade
            const before = new Set(Object.keys(env.store));
            env.newDownloadState = "in_progress";
            env.onDownloadStarted = async (id) => {
              setTimeout(async () => {
                if (takes) {
                  env.install(key.id, versionOf[s.tag]); // the extension is idle: applied at once
                  applied = s.tag;
                  runsHash = entries(env).find((x) => x.downloadId === id).crxHash;
                  waiting = null;
                  event = true;
                  await manager.handleExtensionInstalled({ id: key.id, version: version() });
                }
                Object.assign(env.files.get(id), { state: "complete", endTime: new Date().toISOString(), exists: false });
                env.emitChanged({ id, state: { current: "complete" } });
              }, 5);
            };
            try {
              await installRelease(K, s.tag);
            } finally {
              env.newDownloadState = "complete";
              env.onDownloadStarted = null;
            }
            const e = Object.entries(env.store).find(([k]) => k.startsWith("install:") && !before.has(k))?.[1];
            if (e) prompts.push({ token: e.token, tag: s.tag, crxHash: e.crxHash, downloadId: e.downloadId, answer: "accept" });
            break;
          }
          case "accept": {
            const p = open();
            if (!p) break;
            p.answer = "accept";
            const f = env.files.get(p.downloadId); // gone when Extainium already deleted the copy
            if (f) f.exists = false;
            // Chromium refuses a downgrade; its installer deletes the copy all the same.
            if (compareVersions(versionOf[p.tag], version()) >= 0) waiting = p;
            break;
          }
          case "dismiss":
            if (open()) open().answer = "dismiss";
            break;
          case "vanish": {
            const p = prompts.length ? prompts[s.i % prompts.length] : null;
            const f = p && env.files.get(p.downloadId);
            if (f) f.exists = false;
            break;
          }
          case "stale":
            stale = !stale;
            break;
          case "idle":
            if ((event = apply())) await manager.handleExtensionInstalled({ id: key.id, version: version() });
            break;
          case "restart": {
            apply();
            if (open()) open().answer = "dismiss";
            ambiguousStart = entries(env).some((e) => e.version && !e.confirmedAt && e.downloadDone
              && compareVersions(e.version, version()) === 0 && "sha256:" + e.crxHash !== evidence);
            const startedAt = Date.now() + 1;
            await sweepDownloads();
            await reconcileInstalls({ startedAt });
            assert.deepEqual(entries(env).filter((e) => e.version && !e.confirmedAt && e.downloadDone), [], "pending after a start: " + JSON.stringify(steps));
            break;
          }
          case "reconcile":
            await reconcileInstalls();
            break;
          case "sweep":
            if (s.late && open()) open().answer = "dismiss"; // not answered within the grace period
            await sweepDownloads(Date.now() + s.late);
            break;
        }
        const [view] = await trackedView();
        const at = JSON.stringify({ desktop, rebuildIsLatest, runs1, digestless, keepCopies, steps });
        // Only the CRX Chromium runs is ever confirmed, or reported added while pending.
        assert.deepEqual(wrongConfirmations, [], "a confirmed hand-off is the CRX Chromium runs: " + at);
        for (const e of entries(env)) {
          if (e.version && !e.confirmedAt && (await manager.handOffState(e.token)) === "confirmed") {
            assert.ok(e.crxHash === runsHash && compareVersions(e.version, version()) === 0, "added only while Chromium runs its CRX: " + at);
          }
        }
        const installed = view.record.installed;
        if (JSON.stringify(installed) !== committed) {
          committed = JSON.stringify(installed);
          assert.equal(installed.version, version(), "a commit names the browser's version: " + at);
          if (installed.digest !== null) assert.equal(installed.digest, "sha256:" + runsHash, "a committed digest is the build Chromium runs: " + at);
          evidence = installed.digest;
        } else if (event && installed.digest !== null && installed.digest === "sha256:" + runsHash && installed.version === version()) {
          // The model's install event applied the CRX the unchanged record names (e.g. its build again
          // after an ambiguous start): that record is evidence again.
          evidence = installed.digest;
        }
        if (event) startUnknown = false;
        if (ambiguousStart) {
          evidence = null;
          startUnknown = true;
        }
        if (view.state === "current") assert.equal(version(), versionOf[latest], "current only with the browser's version: " + at);
        if (waiting) {
          const e = env.store["install:" + waiting.token];
          assert.ok(e && e.version && !e.confirmedAt, "the update Chromium may still apply keeps its entry: " + at);
        }
        if (view.state === "not-applied") {
          assert.ok(entries(env).some((e) => e.version && !e.confirmedAt && e.downloadDone && e.installed.tag === latest), "Not applied yet only with a pending prompt of the latest build: " + at);
        }
        assert.equal(env.badge, view.state === "update" ? "1" : "", "the badge counts the updates offered: " + at);
        const p = view.pendingInstall;
        if (p && p.promptAt !== null && evidence !== null && installed.digest === evidence && p.tag === installed.tag && p.version === version()) {
          const shown = entries(env).filter((e) => e.version && !e.confirmedAt && e.downloadDone && e.installed.tag === p.tag);
          assert.ok(shown.some((e) => e.installed.digest !== installed.digest), "no Not applied yet for the build the browser runs: " + at);
        }
        if (startUnknown) {
          for (const e of entries(env).filter((x) => x.version && !x.confirmedAt)) {
            if (["pending", "no-prompt"].includes(await manager.handOffState(e.token))) {
              assert.ok(p, "after a start that may have applied an unnamed build, a pending hand-off shows: " + at);
            }
          }
        }
        if (event && installed.digest !== null && installed.version === version()) {
          for (const e of entries(env).filter((x) => x.version && x.downloadDone && x.crxHash === runsHash)) {
            assert.equal(await manager.handOffState(e.token), "confirmed", "no hand-off of the build the browser runs is Not applied yet: " + at);
          }
        }
      }
    }),
    {
      numRuns: 300,
      examples: [
        // A start that may have applied v1 leaves the committed v2 history only; v2's own later event confirms it
        // again without changing the record, so a new hand-off of the v2 CRX it runs is no Not applied yet.
        [false, true, false, false, false, [{ op: "handOff", tag: "v2" }, { op: "accept" }, { op: "idle" }, { op: "handOff", tag: "v1" }, { op: "accept" },
          { op: "restart" }, { op: "handOff", tag: "v2" }, { op: "accept" }, { op: "idle" }, { op: "handOff", tag: "v2" }]],
        // A same-build prompt left pending at one install event (its prompt was still open) is accepted
        // and applied later: that event must not be read as a newer prompt of another build.
        [false, false, false, false, false, [{ op: "handOff", tag: "v2" }, { op: "accept" }, { op: "handOff", tag: "v2" }, { op: "idle" }, { op: "accept" }, { op: "handOff", tag: "v1" }, { op: "idle" }]],
        // Desktop: cancel, then Install again of the same build, added while its download is in progress.
        [true, false, false, false, false, [{ op: "handOff", tag: "v1" }, { op: "dismiss" }, { op: "handOffAdded", tag: "v1" }]],
        // Review F2: one digestless tag, two CRXs; the dismissed old file must not be confirmed by the new file's install.
        [true, false, true, true, true, [{ op: "handOff", tag: "v1" }, { op: "dismiss" }, { op: "reupload" }, { op: "handOffAdded", tag: "v1" }]],
        // Full-check seed -329941030: a confirmed rebuild runs, the other build of its version is accepted and the
        // browser starts (it may apply it without an event); a new hand-off of the rebuild is not the CRX it runs.
        [false, false, false, false, false, [{ op: "handOff", tag: "v2" }, { op: "accept" }, { op: "idle" }, { op: "handOff", tag: "v1" }, { op: "accept" }, { op: "restart" }, { op: "handOff", tag: "v2" }]],
      ],
    }
  );
});

// ---- Extainium itself ----

async function selfSetup({ platform = "desktop", helper = false, updateUrl = "https://github.com/edxeth/extainium/releases/latest/download/updates.xml" } = {}) {
  const key = await crxKey();
  const self = { id: key.id, version: "0.9", name: "Extainium", enabled: true, installType: "normal", ...(updateUrl ? { updateUrl } : {}) };
  const exts = [self, ...(helper ? [{ id: "jlbggdgofbcndkkdimpeccablefilpkm", version: "1", name: "Titanium", enabled: true, installType: "normal" }] : [])];
  const env = fakeChrome({ extensions: exts });
  env.store.schema = 2;
  env.setPlatform(platform);
  env.runtimeId = key.id;
  env.manifestVersion = "0.9";
  fakeGithub([]);
  const codebase = "https://github.com/edxeth/extainium/releases/download/v1.0/extainium.crx";
  const crx = await packCrx3(zip, key.pkcs8);
  const servers = updateUrl ? fakeUpdateServers({ files: { [updateUrl]: updatesXml({ appid: key.id, version: "1.0", codebase }), [codebase]: crx } }) : null;
  return { env, key, servers, updateUrl };
}

// Contract: on desktop (installNeedsFlag) Extainium tracks itself through its own update_url.
test("on desktop Extainium tracks its own update URL until the user removes its record", async () => {
  const { env, key } = await selfSetup();
  assert.equal(await manager.trackSelf(), `url:${key.id}`);
  const [view] = await trackedView();
  assert.deepEqual([view.key, view.state, view.latest.version], [`url:${key.id}`, "update", "1.0"]);
  assert.equal(await manager.trackSelf(), null, "already tracked");
  await manager.removeRepo(`url:${key.id}`, false);
  assert.equal(await manager.trackSelf(), null, "the user removed it");
  assert.deepEqual(await trackedView(), Object.assign([], { installBlocked: null }));
  assert.ok(env.store.selfOptOut);
});

// F10: the opt-out holds however the record was created.
test("removing a self record that trackSelf did not create opts out of self-tracking too", async () => {
  const { env, key, updateUrl } = await selfSetup();
  env.store["repo:url:" + key.id] = newSourceRecord("updateUrl", key.id, { updateUrl, name: "Extainium" });
  await manager.removeRepo("url:" + key.id, false);
  assert.equal(await manager.trackSelf(), null);
  assert.equal(env.store["repo:url:" + key.id], undefined);
});

test("Extainium does not track itself on Titanium (Android or the desktop helper) nor without an https update URL", async () => {
  for (const opts of [{ platform: "android" }, { helper: true }, { updateUrl: null }, { updateUrl: "http://example.org/u.xml" }]) {
    const { env } = await selfSetup(opts);
    assert.equal(await manager.trackSelf(), null, JSON.stringify(opts));
    assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")), [], JSON.stringify(opts));
  }
});

test("a first self-tracking check that fails is tried again at the next start", async () => {
  const { key, servers } = await selfSetup();
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(manager.trackSelf(), /Failed to fetch|cannot reach/);
  globalThis.fetch = real;
  assert.ok(servers);
  assert.equal(await manager.trackSelf(), `url:${key.id}`);
});

// F10 (closure repro "interruption while setting"): the opt-out is written before the record goes.
test("an interrupted opt-out write keeps Extainium's record, so a later start does not recreate a removed card", async () => {
  const { env, key } = await selfSetup();
  assert.equal(await manager.trackSelf(), "url:" + key.id);
  env.hooks.beforeSet = async (obj) => { if ("selfOptOut" in obj) throw new Error("interrupted opt-out write"); };
  await assert.rejects(manager.removeRepo("url:" + key.id, false), /interrupted/);
  env.hooks.beforeSet = null;
  assert.ok(env.store["repo:url:" + key.id], "the removal failed as a whole");
  assert.equal(await manager.trackSelf(), null, "still tracked, not recreated");
  await manager.removeRepo("url:" + key.id, false);
  assert.equal(await manager.trackSelf(), null);
  assert.equal(env.store["repo:url:" + key.id], undefined);
});

// Chromium reports a manifest version normalized ("1.03" runs as "1.3": base::Version
// GetString, management_api.cc), while the CRX and the update server spell "1.03".
test("a leading-zero version handed off as 1.03 is confirmed by the browser's 1.3 and shows as current", async () => {
  const key = await crxKey();
  const updateUrl = "https://example.org/ext/update.xml";
  const codebase = "https://example.org/ext/x.crx";
  const crx = await packCrx3(await versionZip("1.03"), key.pkcs8);
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.2", name: "Example", enabled: true, installType: "normal", updateUrl }] });
  env.store.schema = 2;
  env.setPlatform("android");
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({ files: { [updateUrl]: updatesXml({ appid: key.id, version: "1.03", codebase }), [codebase]: crx } });
  const ukey = await manager.trackInstalled(key.id);
  assert.equal((await trackedView())[0].state, "update");
  await installRelease(ukey);
  assert.equal(entries(env).length, 1);
  assert.equal(entries(env)[0].installed.version, "1.03", "the CRX's spelling");
  env.install(key.id, "1.3");
  await manager.handleExtensionInstalled({ id: key.id, version: "1.3", name: "Example", enabled: true });
  assert.ok(entries(env).every((e) => e.confirmedAt), "the install event confirms the hand-off");
  const [view] = await trackedView();
  assert.equal(view.state, "current");
  assert.equal(view.pendingInstall, null);
});

// The CRX and the update server may spell one version differently ("1.3" and "1.03"); Chromium's installer compares them by value.
test("a CRX spelling the announced 1.03 as 1.3 installs and waits as not applied yet", async () => {
  const key = await crxKey();
  const updateUrl = "https://example.org/ext/update.xml";
  const codebase = "https://example.org/ext/x.crx";
  const crx = await packCrx3(await versionZip("1.3"), key.pkcs8);
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.2", name: "Example", enabled: true, installType: "normal", updateUrl }] });
  env.store.schema = 2;
  env.setPlatform("android");
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({ files: { [updateUrl]: updatesXml({ appid: key.id, version: "1.03", codebase }), [codebase]: crx } });
  const ukey = await manager.trackInstalled(key.id);
  await installRelease(ukey);
  assert.deepEqual(env.handedOff, [crx]);
  await sweepDownloads();
  assert.equal((await trackedView())[0].state, "not-applied");
});

// Chromium refuses a manifest version with a leading zero in its first part, so such a CRX is not handed off.
test("a CRX whose manifest version is invalid (01.3) is refused although the server announced 1.3", async () => {
  const key = await crxKey();
  const updateUrl = "https://example.org/ext/update.xml";
  const codebase = "https://example.org/ext/x.crx";
  const crx = await packCrx3(await versionZip("01.3"), key.pkcs8);
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.2", name: "Example", enabled: true, installType: "normal", updateUrl }] });
  env.store.schema = 2;
  env.setPlatform("android");
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({ files: { [updateUrl]: updatesXml({ appid: key.id, version: "1.3", codebase }), [codebase]: crx } });
  const ukey = await manager.trackInstalled(key.id);
  await assert.rejects(installRelease(ukey), /the CRX holds version "01\.3", the update server announced 1\.3$/);
  assert.deepEqual(env.handedOff, []);
  assert.deepEqual(entries(env), []);
});

// Extainium's own update event carries the manifest's spelling (runtime.getManifest: "1.03"),
// chrome.management the browser's ("1.3"): the same version is no change, so no second install.
test("after its own update event a pending 1.03 build is not taken as applied by the browser's 1.3", async () => {
  const key = await crxKey();
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.3", name: "Self", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.runtimeId = key.id;
  env.manifestVersion = "1.03";
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: key.id };
  const entry = (token, promptAt, digest) => ({
    token, repoKey: "o/r", extensionId: key.id, version: "1.03", installed: { tag: token, digest, version: "1.03" }, crxHash: digest,
    fromVersion: "1.2", signedWith: null, downloadId: null, downloadDone: true, promptAt, at: promptAt, confirmedAt: null, fileGone: true, removeError: null,
  });
  env.store["install:old"] = entry("old", 100, "sha256:old");
  env.store["install:new"] = entry("new", 200, "sha256:new");
  assert.equal(await manager.confirmOwnInstall({ reason: "update" }), true);
  assert.ok(env.store["install:new"]?.version, "the newer prompt stays pending");
  assert.equal(env.store["repo:o/r"].installed.digest, null, "two builds: no digest");
  await reconcileInstalls();
  assert.ok(env.store["install:new"]?.version, "still pending: the browser's 1.3 is no new version");
  assert.equal(env.store["repo:o/r"].installed.digest, null, "no build is guessed");
});

// A hand-off whose page went away completes unobserved (the sweep reads its end): when its
// prompt time ties with another's, which prompt came last is unknown, so both stay pending.
test("prompts with the same time and no observed order both stay pending after an install event", async () => {
  const key = await crxKey();
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.3", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: key.id };
  const entry = (token, at, extra = {}) => ({
    token, repoKey: "o/r", extensionId: key.id, version: "1.3", installed: { tag: token, digest: `sha256:${token}`, version: "1.3" }, crxHash: token,
    fromVersion: "1.2", signedWith: null, downloadId: null, downloadDone: true, promptAt: 200, at, confirmedAt: null, fileGone: true, removeError: null, ...extra,
  });
  for (const [label, a, b] of [
    ["both recovered by the sweep", entry("old", 100), entry("new", 150)],
    ["one observed live, one recovered", entry("old", 100), entry("new", 150, { promptSeq: 1 })],
    ["legacy start-order sequence", entry("old", 100, { sequence: 1 }), entry("new", 150, { sequence: 2 })],
  ]) {
    env.store["install:old"] = a;
    env.store["install:new"] = b;
    await manager.handleExtensionInstalled({ id: key.id, version: "1.3" });
    assert.ok(env.store["install:old"]?.version && env.store["install:new"]?.version, `${label}: both may still apply`);
    assert.equal(env.store["repo:o/r"].installed.digest, null, `${label}: no build is guessed`);
    delete env.store["install:old"];
    delete env.store["install:new"];
  }
});

// A live hand-off records its completion only once it gets the state lock; a download whose page
// went away completes unobserved. Their order comes from the browser's completion times.
test("a live completion delayed by the state lock does not outrank a later recovered completion", async () => {
  const key = await crxKey();
  const crx = await packCrx3(zip, key.pkcs8);
  const env = fakeChrome({ extensions: [{ id: key.id, version: "0.9", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.setPlatform("android");
  env.nextDownloadId = 2;
  env.newDownloadState = "in_progress";
  const iso = (ms) => new Date(ms).toISOString();
  env.files.set(1, { filename: "old", bytes: crx, state: "in_progress", exists: true, startTime: iso(1000) });
  env.store["install:old"] = {
    token: "old", repoKey: null, extensionId: key.id, version: "1.0", installed: { tag: "old", digest: "sha256:old", version: "1.0" }, crxHash: "old",
    fromVersion: "0.9", signedWith: null, downloadId: 1, startedAt: 1000, downloadDone: false, promptAt: null, at: 1000, confirmedAt: null, fileGone: false, removeError: null,
  };
  let now = 2000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    let searched;
    const started = new Promise((r) => (searched = r));
    env.searchHook = async (id) => { if (id === 2) searched(); };
    const live = manager.installFile(crx, "new.crx");
    await started;
    let entered, release;
    const held = new Promise((r) => (entered = r));
    const gate = new Promise((r) => (release = r));
    const lock = withStateLock(async () => { entered(); await gate; });
    await held;
    // the live download completes at 2000; its bookkeeping waits for the lock
    Object.assign(env.files.get(2), { state: "complete", endTime: iso(2000) });
    env.emitChanged({ id: 2, state: { current: "complete" } });
    // the abandoned one completes at 2010
    now = 2010;
    Object.assign(env.files.get(1), { state: "complete", endTime: iso(2010) });
    now = 2020;
    release();
    await lock;
    const { token } = await live;
    env.searchHook = null;
    await sweepDownloads(now);
    env.install(key.id, "1.0");
    await manager.handleExtensionInstalled({ id: key.id, version: "1.0" });
    assert.ok(env.store["install:old"]?.version, "the last prompt (2010) may still be answered");
    assert.equal(env.store["install:" + token]?.version ?? null, null, "the earlier prompt (2000) is resolved");
  } finally { Date.now = realNow; }
});

// Entries stored before completion times were kept (no promptFrom/promptTo) have no certain order.
test("prompted entries without completion bounds both stay pending after an install event", async () => {
  const key = await crxKey();
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.3", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: key.id };
  const entry = (token, promptAt) => ({
    token, repoKey: "o/r", extensionId: key.id, version: "1.3", installed: { tag: token, digest: `sha256:${token}`, version: "1.3" }, crxHash: token,
    fromVersion: "1.2", signedWith: null, downloadId: null, downloadDone: true, promptAt, at: 100, confirmedAt: null, fileGone: true, removeError: null,
  });
  env.store["install:old"] = entry("old", 200);
  env.store["install:new"] = entry("new", 300);
  await manager.handleExtensionInstalled({ id: key.id, version: "1.3" });
  assert.ok(env.store["install:old"]?.version && env.store["install:new"]?.version, "either may be the last prompt");
  assert.equal(env.store["repo:o/r"].installed.digest, null);
});

// The browser's clock and promptSeq can disagree (a clock change): then no prompt is the certain newest, and all stay pending.
test("contradicting order evidence keeps every prompt pending", async () => {
  const key = await crxKey();
  const env = fakeChrome({ extensions: [{ id: key.id, version: "1.3", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: key.id };
  const entry = (token, promptSeq, end) => ({
    token, repoKey: "o/r", extensionId: key.id, version: "1.3", installed: { tag: token, digest: `sha256:${token}`, version: "1.3" }, crxHash: token,
    fromVersion: "1.2", signedWith: null, downloadId: null, downloadDone: true, promptAt: end, promptFrom: end, promptTo: end, promptSeq,
    at: 100, confirmedAt: null, fileGone: true, removeError: null,
  });
  env.store["install:a"] = entry("a", 1, 300);
  env.store["install:b"] = entry("b", 2, 200);
  await manager.handleExtensionInstalled({ id: key.id, version: "1.3" });
  assert.ok(env.store["install:a"]?.version && env.store["install:b"]?.version);
});
