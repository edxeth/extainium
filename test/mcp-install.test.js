// The MCP tools install_update and install_release: the service worker has no
// object URLs, so the hand-off runs in an extension page the worker opens
// (src/mcp-install.html), and the tool answers with what that hand-off gave.
// These tests load the page's real script when the worker opens its tab.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import fc from "fast-check";
import { base64Encode, extensionIdFromSpki } from "../src/lib/crx.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import * as manager from "../src/lib/manager.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeUpdateServers, fixtureBytes, fixtureText } from "./helpers/fake-update.js";
import { dispatchTool, setMcpSettings } from "../src/lib/mcp-bridge.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";

const K = "o/r";
const T = { timeout: 20000 };
const PUBLISHED = "2026-01-01T00:00:00Z";
const createObjectURL = URL.createObjectURL;

const zipOf = (manifest, script) => {
  const files = [["manifest.json", JSON.stringify(manifest)]];
  if (script) files.push(["bg.js", script]);
  return buildZip(files.map(([name, text]) => {
    const data = new TextEncoder().encode(text);
    return { name, method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data };
  }));
};
const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
const ID = await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" })));

// Runs what chrome.runtime.sendMessage does from a page: every listener of the
// worker sees the message; the first answer counts.
function deliver(env, msg, sender) {
  return new Promise((resolve, reject) => {
    if (!env.messageListeners.size) return reject(new Error("Could not establish connection. Receiving end does not exist."));
    let open = false;
    for (const l of [...env.messageListeners]) open = l(structuredClone(msg), sender, (v) => resolve(structuredClone(v))) === true || open;
    if (!open) resolve(undefined);
  });
}
// background.js always listens too, and does not answer these messages.
const background = () => undefined;
const event = (set) => ({ addListener: (l) => set.add(l), removeListener: (l) => set.delete(l) });

let loads = 0;
// Loads the script of the page at url in tab tabId, as the browser does; the
// page, unlike the worker, has object URLs.
async function loadPage(env, url, tabId) {
  URL.createObjectURL = createObjectURL;
  chrome.runtime.sendMessage = (msg) => deliver(env, msg, { id: env.runtimeId, url, tab: { id: tabId } });
  const element = () => ({ dataset: {}, hidden: false, textContent: "" });
  env.page = new Map();
  globalThis.location = new URL(url);
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.localStorage = { setItem() {} };
  globalThis.document = {
    documentElement: element(), body: element(),
    getElementById: (id) => env.page.get(id) || env.page.set(id, element()).get(id),
  };
  const { pathname } = new URL(url);
  await import(`../src${pathname.replace(/\.html$/, ".js")}?${++loads}`);
}

// o/r follows zip asset x-{version}.zip; release v2 holds version 2.0, and
// 1.0 is installed. MCP is on, with mutating tools. onOpen(url, tabId): what
// the browser does with an opened tab (default: load it).
async function profile({ installed = "1.0", permissions = ["storage"], record = {}, script = "", onOpen = null } = {}) {
  const env = fakeChrome({ extensions: installed ? [{ id: ID, name: "Example", version: installed, enabled: true, installType: "normal", permissions: ["storage"], hostPermissions: [] }] : [] });
  env.messageListeners = new Set([background]);
  env.closedListeners = new Set();
  chrome.runtime.onMessage = event(env.messageListeners);
  chrome.tabs.onRemoved = event(env.closedListeners);
  chrome.storage.onChanged = { addListener() {} };
  chrome.tabs.create = async (props) => {
    env.createdTabs.push(props);
    const id = 1000 + env.createdTabs.length;
    setTimeout(() => (onOpen || ((url, tabId) => loadPage(env, url, tabId)))(props.url, id), 0);
    return { id, ...props };
  };
  delete URL.createObjectURL; // the service worker has none
  const bytes = zipOf({ manifest_version: 3, name: "Example", version: "2.0", permissions }, script);
  const asset = { name: "x-2.zip", size: bytes.length, digest: null, url: "https://github.com/o/r/releases/download/v2/x-2.zip" };
  env.store.schema = 2;
  env.store["key:" + K] = base64Encode(PKCS8);
  env.store["repo:" + K] = {
    ...newRecord("o", "r"), template: "x-{version}.zip", extensionId: ID,
    releases: [{ tag: "v2", publishedAt: PUBLISHED, prerelease: false, htmlUrl: "https://github.com/o/r", assets: [asset] }], ...record,
  };
  fakeGithub([{ tag: "v2", assets: [{ name: asset.name, bytes }] }]);
  await setMcpSettings({ enabled: true, allowMutations: true });
  return env;
}
const update = () => dispatchTool("install_update", { key: K });

for (const [tool, which] of [["install_update", "codebase"], ["install_update", "feed"], ["install_release", "codebase"]]) {
  test(`${tool} returns missing origins on the first redirect of the ${which}`, T, async () => {
    const env = await profile();
    const id = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
    const url = "https://example.org/u.xml", crx = "https://example.org/x.crx";
    env.granted.add("https://example.org/*");
    env.install(id, "0.1", "Self");
    const version = "1.0";
    env.store["repo:url:" + id] = { ...newSourceRecord("updateUrl", id, { updateUrl: url }), latest: { version, codebase: crx, size: null, hash: null }, checkedAt: 1, latestSeen: { version, at: 1 } };
    fakeUpdateServers({ files: { [url]: updatesXml({ appid: id, version, codebase: crx }), [crx]: fixtureBytes("signed-rsa.crx") },
      redirects: which === "codebase" ? { [crx]: "https://cdn.example.net/x.crx" } : { [url]: "https://cdn.example.net/u.xml" } });
    const result = await dispatchTool(tool, { key: "url:" + id });
    assert.equal(result.needsPermission, true);
    assert.deepEqual(result.origins, ["https://cdn.example.net/*"]);
    assert.equal(result.handedOff, false);
    assert.equal(env.handedOff.length, 0);
  });
}

const timing = async () => (await import("../src/lib/mcp-install.js")).installPageTiming;
async function withAnswerTime(ms, fn) {
  const t = await timing();
  const { answerMs } = t;
  t.answerMs = ms;
  try {
    return await fn();
  } finally {
    t.answerMs = answerMs;
  }
}

for (const [name, args] of [["install_update", { key: K }], ["install_release", { key: K, tag: "v2" }]]) {
  test(`${name} hands the CRX off through an extension page and reports the hand-off, not an install`, T, async () => {
    const env = await profile();
    const res = await dispatchTool(name, args);
    assert.equal(env.handedOff.length, 1);
    assert.deepEqual([res.handedOff, res.handOffState, res.extensionId, res.version, res.installedVersion], [true, "pending", ID, "2.0", "1.0"]);
    assert.equal(env.createdTabs.length, 1);
    assert.ok(env.createdTabs[0].url.startsWith(chrome.runtime.getURL("")), "an extension page");
    assert.deepEqual([[...env.messageListeners], env.closedListeners.size], [[background], 0], "nothing left listening");
  });
}

test("a hand-off the browser confirmed meanwhile names the version it now runs", T, async () => {
  const env = await profile();
  env.onDownloadStarted = async () => {
    env.install(ID, "2.0");
    await manager.handleExtensionInstalled({ id: ID, version: "2.0" });
  };
  const res = await update();
  assert.deepEqual([res.handedOff, res.installedVersion], [true, "2.0"]);
  assert.notEqual(res.handOffState, "pending");
});

for (const [name, args] of [["install_update", { key: K }], ["install_release", { key: K, tag: "v2" }]]) {
  test(`${name} reports a scanner hold rather than a successful handoff`, T, async () => {
    // Same inert scanner fixture as security-review.test.js; never executed.
    const env = await profile({ script: 'fetch("https://discord.com/api/webhooks/1/a");' });
    const res = await dispatchTool(name, args);
    assert.deepEqual([res.handedOff, res.needsSecurityReview], [false, true]);
    assert.equal(env.handedOff.length, 0);
    const { pending } = await dispatchTool("get_pending_reviews", {});
    assert.deepEqual(pending.map((p) => [p.key, p.needsSecurityReview]), [[K, true]]);
    assert.match(env.page.get("status").textContent, /review/i);
  });

  test(`${name} hands nothing off while the build asks for new access`, T, async () => {
    const env = await profile({ permissions: ["storage", "downloads"] });
    const res = await dispatchTool(name, { ...args, acceptAccess: { permissions: ["downloads"], hosts: [], scripts: [] } });
    assert.deepEqual([res.handedOff, res.needsAccessReview, res.accessReview.permissions], [false, true, ["downloads"]]);
    assert.equal(env.handedOff.length, 0);
  });
}

test("a stored access review of another build does not block the offered update", T, async () => {
  const env = await profile({ record: { accessReview: { extensionId: ID, version: "1.5", tag: "v1.5", fromVersion: "1.0", permissions: ["downloads"], hosts: [], scripts: [] } } });
  assert.equal((await update()).handedOff, true);
  assert.equal(env.handedOff.length, 1);
});

// Requirement: only a current extension is reported up to date; every other
// reason nothing is handed off has its own, and none opens a page.
const inFlight = (patch) => ({
  token: "t", repoKey: K, extensionId: ID, version: "2.0", installed: { tag: "v2", digest: null, version: "2.0" }, crxHash: "x", fromVersion: "1.0",
  signedWith: null, downloadId: 7, blobUrl: null, startedAt: Date.now(), downloadDone: false, promptAt: null, at: Date.now(), confirmedAt: null,
  fileGone: false, removeError: null, ...patch,
});
const NOT_OFFERED = {
  current: { profile: { installed: "2.0" } },
  paused: { profile: { record: { paused: true } } },
  waiting: { settings: { minReleaseAgeDays: 365 }, profile: { record: {} }, young: true },
  "in-progress (downloading)": { entry: inFlight({}), reason: "in-progress" },
  "in-progress (after its prompt)": { entry: inFlight({ downloadDone: true, promptAt: Date.now() }), reason: "in-progress" },
  "no-prompt": { entry: inFlight({ downloadDone: true, promptAt: Date.now(), noPrompt: true }) },
  "not-installed": { profile: { installed: null } },
  "identity-change": { profile: { record: { identityChange: { from: ID, to: "b".repeat(32), tag: "v2", asset: "x-2.zip" } } } },
  unavailable: { profile: { record: { releases: [] } } },
};
for (const [name, c] of Object.entries(NOT_OFFERED)) {
  test(`install_update reports ${name} without opening a page`, T, async () => {
    const env = await profile(c.profile);
    if (c.settings) env.store.settings = c.settings;
    if (c.young) env.store["repo:" + K].releases[0].publishedAt = new Date().toISOString();
    if (c.entry) env.store["install:t"] = c.entry;
    const reason = c.reason || name;
    const res = await update();
    assert.deepEqual([res.handedOff, res.reason, !!res.alreadyUpToDate, !!res.inProgress], [false, reason, reason === "current", reason === "in-progress"]);
    if (["paused", "waiting"].includes(reason)) assert.equal(res.hold.kind, reason);
    assert.equal(env.createdTabs.length, 0);
    assert.equal(env.handedOff.length, 0);
  });
}

test("an update paused after the worker's check is reported as paused, not up to date", T, async () => {
  const env = await profile({ onOpen: async (url, id) => {
    await manager.setPaused(K, true);
    await loadPage(env, url, id);
  } });
  const res = await update();
  assert.deepEqual([res.handedOff, res.reason, res.alreadyUpToDate], [false, "paused", undefined]);
  assert.equal(env.handedOff.length, 0);
});

test("install_release without a tag reports a held update as held", T, async () => {
  const env = await profile({ record: { paused: true } });
  const res = await dispatchTool("install_release", { key: K });
  assert.deepEqual([res.handedOff, res.reason], [false, "paused"]);
  assert.equal(env.handedOff.length, 0);
});

test("a hand-off still waiting for the user at the deadline is reported in progress, and goes on", T, async () => {
  const env = await profile();
  env.newDownloadState = "in_progress";
  const res = await withAnswerTime(300, update);
  assert.deepEqual([res.handedOff, res.inProgress, res.pendingInstall.version], [false, true, "2.0"]);
  assert.equal(env.handedOff.length, 1);
  assert.equal(env.cancelled.length, 0);
  assert.equal((await update()).reason, "in-progress");
  assert.equal(env.handedOff.length, 1, "a retry hands nothing off twice");
});

test("a call queued behind another operation at the deadline is in progress, and is handed off once that ends", T, async () => {
  const env = await profile();
  const other = Promise.withResolvers();
  navigator.locks.request("extainium-op", () => other.promise);
  const res = await withAnswerTime(300, update);
  assert.deepEqual([res.handedOff, res.reason, res.inProgress, res.pendingInstall], [false, "in-progress", true, null]);
  assert.equal(env.handedOff.length, 0);
  other.resolve();
  while (!env.handedOff.length) await new Promise((r) => setTimeout(r, 5));
});

test("an install tab cannot start a download after the adapter deadline while queued", T, async (t) => {
  const env = await profile();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let result;
  await navigator.locks.request("extainium-op", async () => {
    result = dispatchTool("install_update", { key: K }, undefined, Date.now() + 5000);
    while (!(await navigator.locks.query()).pending.some((l) => l.name === "extainium-op")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    t.mock.timers.tick(5000);
  });
  await assert.rejects(result, { code: "OPERATION_EXPIRED" });
  assert.equal(env.handedOff.length, 0);
});

test("a failed hand-off rejects with the browser's error code", T, async () => {
  const env = await profile();
  env.newDownloadState = "interrupted";
  await assert.rejects(update(), { code: "DOWNLOAD_INTERRUPTED" });
});

test("a page that never starts fails the call, and starting late installs nothing", T, async () => {
  let opened;
  const env = await profile({ onOpen: (url, id) => { opened = [url, id]; } });
  await assert.rejects(withAnswerTime(30, update), { code: "INSTALL_PAGE_TIMEOUT" });
  await loadPage(env, ...opened);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(env.handedOff.length, 0);
});

test("closing the page before the hand-off ended fails the call at once", T, async () => {
  const env = await profile({ onOpen: (_url, id) => { for (const l of [...env.closedListeners]) l(id, {}); } });
  await assert.rejects(update(), { code: "INSTALL_PAGE_CLOSED" });
  assert.deepEqual([[...env.messageListeners], env.closedListeners.size], [[background], 0]);
});

// Requirement: a request runs once, and only in the page opened for it: no
// other token, page or website gets it, whatever the order of messages.
test("property: the install request is given once, only to the page opened for it", T, async () => {
  const { TAKE_REQUEST, installInPage } = await import("../src/lib/mcp-install.js");
  const ask = fc.record({ token: fc.constantFrom("own", "other", "none"), from: fc.constantFrom("page", "options", "website", "extension") });
  await fc.assert(fc.asyncProperty(fc.array(ask, { maxLength: 12 }), async (asks) => {
    const opened = Promise.withResolvers();
    const env = await profile({ onOpen: (url, id) => opened.resolve({ url, id }) });
    const done = assert.rejects(installInPage({ key: K }), { code: "INSTALL_PAGE_CLOSED" });
    const { url, id } = await opened.promise;
    const token = { own: new URL(url).hash.slice(1), other: crypto.randomUUID(), none: undefined };
    const sender = {
      page: { id: env.runtimeId, url }, options: { id: env.runtimeId, url: chrome.runtime.getURL("options.html") },
      website: { id: env.runtimeId, url: "https://example.com/" }, extension: { id: "c".repeat(32), url },
    };
    const duplicate = await deliver(env, { type: TAKE_REQUEST, token: token.own }, { ...sender.page, tab: { id: id + 1 } });
    assert.equal(duplicate, undefined);
    let given = false;
    for (const a of asks) {
      const answer = await deliver(env, { type: TAKE_REQUEST, token: token[a.token] }, { ...sender[a.from], tab: { id } });
      const mine = a.token === "own" && a.from === "page" && !given;
      assert.deepEqual(answer ?? null, mine ? { key: K } : null);
      given ||= mine;
    }
    for (const l of [...env.closedListeners]) l(id, {});
    await done;
  }));
});
