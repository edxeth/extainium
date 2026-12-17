// The service worker records the end of a hand-off's download as soon as the
// browser reports it (downloads.onChanged in background.js), whichever page
// started the hand-off and whether that page is still open. Seen on
// ungoogled-chromium 158 (2026-12-17): an Update pressed in the toolbar popup,
// the popup closed at the browser's prompt, and the entry stayed
// "downloadDone: false" (card "Waiting for the browser to confirm …", badge
// counting the update) until the sweep found the completion minutes later.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { extensionIdFromSpki, packCrx3 } from "../src/lib/crx.js";
import { newRecord } from "../src/lib/store.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";

// The service worker: background.js registers its listeners at load; they
// are collected here and handed to each test's fake browser.
const listeners = {};
const event = (name) => ({ addListener: (l) => (listeners[name] ??= []).push(l), removeListener() {} });
globalThis.chrome = {
  runtime: { onInstalled: event("runtime.onInstalled"), onStartup: event("runtime.onStartup"), onMessage: event("runtime.onMessage") },
  alarms: { onAlarm: event("alarms.onAlarm") },
  management: { onInstalled: event("management.onInstalled"), onUninstalled: event("management.onUninstalled") },
  downloads: { onChanged: event("downloads.onChanged") },
  permissions: { onAdded: event("permissions.onAdded"), onRemoved: event("permissions.onRemoved") },
  tabs: { onUpdated: event("tabs.onUpdated") },
};
await import("../src/background.js");
const worker = await import("../src/lib/manager.js"); // background.js's instance
// Extension pages: each has its own module instance, as each page has its own context.
const popup = await import("../src/lib/manager.js?context=popup");
const tab = await import("../src/lib/manager.js?context=tab");
for (const m of [worker, popup, tab]) Object.assign(m.cleanupTiming, { retryMs: 5, settleMs: 1 });

const K = "o/r";
const OP = "extainium-op";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (bytes) => "sha256:" + nodeCrypto.createHash("sha256").update(bytes).digest("hex");
const zip = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url))); // manifest version 1.0

// A tracked repo whose extension runs 0.9; release v1 holds its 1.0 CRX.
// The worker's downloads.onChanged listener is registered first, as the
// worker runs before any page.
async function setup(platform) {
  const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }));
  const id = await extensionIdFromSpki(spki);
  const crx = await packCrx3(zip, new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" })));
  const env = fakeChrome({ extensions: [{ id, version: "0.9", name: "Example", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.setPlatform(platform);
  fakeGithub([{ tag: "v1", publishedAt: "2026-01-01T00:00:00Z", assets: [{ name: "example.crx", bytes: crx, digest: sha256(crx) }] }]);
  env.store["repo:o/r"] = {
    ...newRecord("o", "r"), template: "example.crx", extensionId: id,
    installed: { tag: "v0", digest: null, version: "0.9" },
    releases: [{ tag: "v1", prerelease: false, publishedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", htmlUrl: "",
      assets: [{ name: "example.crx", url: "https://github.com/o/r/releases/download/v1/example.crx", size: crx.length, digest: sha256(crx) }] }],
  };
  const workerListener = listeners["downloads.onChanged"][0];
  env.changedListeners.add(workerListener);
  return { env, id, crx, workerListener };
}

const entry = (env) => Object.values(env.store).find((v) => v && v.token);

// Runs start() (a page's hand-off) with its download held in progress
// (desktop: the prompt holds it); resolves once the page waits for the
// download, with { handing: start()'s promise }.
async function startHandOff(env, start) {
  env.newDownloadState = "in_progress";
  const handing = start();
  handing.catch(() => {});
  while (env.changedListeners.size < 2) await sleep(1);
  await sleep(10); // the page's onTarget note
  return { handing };
}

// The page goes away: the browser releases its operation lock and its listeners die.
function closePage(env, workerListener) {
  env.locks.abandon(OP);
  for (const l of [...env.changedListeners]) if (l !== workerListener) env.changedListeners.delete(l);
}

// Waits until the handling of an event settled (no lock held or queued).
async function settled(env) {
  for (let i = 0; i < 200; i++) {
    await sleep(2);
    const { held, pending } = await env.locks.query();
    if (!held.length && !pending.length) return;
  }
  throw new Error("locks still busy");
}

// The user's report: popup Update, popup closed at the prompt, prompt accepted.
test("a popup hand-off whose download completes after the popup closed is recorded at once: Not applied yet, and the badge no longer counts it, with no sweep", async () => {
  const { env, workerListener } = await setup("desktop");
  await startHandOff(env, () => popup.installRelease(K));
  closePage(env, workerListener);
  await worker.refreshBadge();
  let [view] = await worker.trackedView();
  assert.deepEqual([env.badge, view.state, view.pendingInstall.promptAt], ["1", "update", null], "waiting for the browser to confirm");
  // The user accepts the prompt 2 s after it appeared; Chromium completes the
  // download and its installer deletes the copy, then delays the update.
  const f = env.files.get(1);
  const endTime = new Date(Date.now() + 2000).toISOString();
  Object.assign(f, { state: "complete", endTime, exists: false });
  env.emitChanged({ id: 1, state: { previous: "in_progress", current: "complete" } });
  await settled(env);
  const e = entry(env);
  assert.equal(e.downloadDone, true);
  assert.equal(e.promptAt, Date.parse(endTime), "the browser's completion time");
  assert.equal(e.noPrompt, undefined, "a prompt held the download");
  [view] = await worker.trackedView();
  assert.deepEqual([view.state, view.pendingInstall.promptAt], ["not-applied", Date.parse(endTime)]);
  assert.equal(env.badge, "", "the badge no longer counts the update");
  assert.equal((await worker.environment()).installBlocked, null);
});

// An interrupted download installs nothing: the card stops waiting for it.
test("an Update all tab's hand-off whose download is interrupted after the tab closed ends at once", async () => {
  const { env, workerListener } = await setup("android");
  await startHandOff(env, () => tab.installUpdate(K));
  closePage(env, workerListener);
  Object.assign(env.files.get(1), { state: "interrupted" });
  env.emitChanged({ id: 1, state: { previous: "in_progress", current: "interrupted" }, error: { current: "NETWORK_FAILED" } });
  await settled(env);
  const e = entry(env);
  assert.deepEqual([e.downloadDone, e.version, e.signedWith], [true, null, null], "ended: installs nothing");
  const [view] = await worker.trackedView();
  assert.deepEqual([view.state, view.pendingInstall], ["update", null], "offered again, no Waiting line");
});

// Desktop: no prompt held the download (refused, or saved as a plain file);
// the name and the end come in one change, and the page is gone.
test("on desktop, a download that completed at once after its page closed raises the flag notice at once", async () => {
  const { env, workerListener } = await setup("desktop");
  env.onDownloadStarted = async (id) => { env.files.get(id).filename = ""; }; // not named yet: a Save dialog is open
  await startHandOff(env, () => popup.installRelease(K));
  closePage(env, workerListener);
  const f = env.files.get(1);
  Object.assign(f, { filename: "/home/u/Downloads/Example-1_0", state: "complete", endTime: new Date().toISOString() });
  env.emitChanged({ id: 1, filename: { previous: "", current: f.filename }, state: { previous: "in_progress", current: "complete" } });
  await settled(env);
  assert.equal(entry(env).noPrompt, true);
  assert.equal((await worker.environment()).installBlocked?.hint, "flag");
  const [view] = await worker.trackedView();
  assert.deepEqual([view.state, view.pendingInstall.noPrompt], ["not-applied", true]);
});

// The open page and the worker both see the end: the first observation's
// evidence stands, and a repeat changes nothing.
test("a completion both the page and the worker see is recorded once: the first observation stands", async () => {
  for (const workerFirst of [true, false]) {
    const { env, workerListener } = await setup("desktop");
    const { handing } = await startHandOff(env, () => popup.installRelease(K));
    const endTime = new Date(Date.now() - 5000).toISOString(); // not the page's own time
    Object.assign(env.files.get(1), { state: "complete", endTime });
    const delta = { id: 1, state: { previous: "in_progress", current: "complete" } };
    if (!workerFirst) env.changedListeners.delete(workerListener);
    env.emitChanged(delta);
    await handing;
    await settled(env);
    const first = entry(env);
    assert.equal(first.downloadDone, true);
    if (workerFirst) assert.equal(first.promptAt, Date.parse(endTime), "the worker's reading: the browser's end time");
    else assert.notEqual(first.promptAt, Date.parse(endTime), "the page's reading: the time it saw the end");
    workerListener(delta); // the worker sees it (again)
    await settled(env);
    assert.deepEqual(entry(env), first, workerFirst ? "a repeat changes nothing" : "the page's reading stands");
    assert.equal(env.badge, "");
  }
});

// Desktop Chromium reports an added install before the download completes;
// the worker's reading must leave the entry to the page that waits for it.
test("on desktop, an install event before the completion still lets the page report the install as confirmed", async () => {
  const { env, id, crx } = await setup("desktop");
  const { handing } = await startHandOff(env, () => tab.installFile(crx, "example.crx", null));
  env.install(id, "1.0");
  await worker.handleExtensionInstalled({ id, version: "1.0", name: "Example", enabled: true });
  Object.assign(env.files.get(1), { state: "complete", endTime: new Date().toISOString(), exists: false });
  env.emitChanged({ id: 1, state: { previous: "in_progress", current: "complete" } });
  const res = await handing;
  assert.equal(res.confirmed, true);
});
