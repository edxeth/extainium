// The page handoff (src/page-button.js, src/page-button-content.js): the
// optional page button's registration and removal, the worker's answers to
// its messages, and the injected script itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { runInNewContext } from "node:vm";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { newRecord, newSourceRecord, putRepo } from "../src/lib/store.js";
import { CWS_ORIGINS } from "../src/lib/sources.js";
import {
  CWS_STORE_ORIGIN, PAGE_CWS_SCRIPT_ID, PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, PAGE_STORE_ORIGINS, pageListing,
} from "../src/lib/pages.js";
import { addRepo, releaseUnusedOrigins, removeRepo, trackedView } from "../src/lib/manager.js";
import { JUST_BLACK, REAL_APPS, fakeUpdateServers } from "./helpers/fake-update.js";
import {
  PAGE_BUTTON_PERMISSIONS, PAGE_NATIVE_KEY, PAGE_SCRIPT_FILE, disablePageButton, getPageButtonNative, handlePageMessage, notifyPageButton, pageButtonGranted,
  pageButtonRemoved, pageOptionsUrl, queueButton, syncPageButton,
} from "../src/page-button.js";

const ID = "bdiifdefkgmcblbcghdlonllpjhhjgof";
const LISTING = `https://chromewebstore.google.com/detail/kiss-translator/${ID}?hl=en`;
const CANONICAL = `https://chromewebstore.google.com/detail/kiss-translator/${ID}`;

function profile() {
  const env = fakeChrome();
  env.store.schema = 2;
  return env;
}
const turnOn = (env) => {
  env.grantedApis.add("scripting");
  for (const o of PAGE_STORE_ORIGINS) env.granted.add(o);
};
// The sender Chromium reports for the content script in tab 5's top frame.
// After history.pushState the tab's URL is the new one; sender.url stays the loaded document's (Chromium 153).
const pageSender = (env, url, extra = {}, loadedUrl = url) => ({ id: env.runtimeId, url: loadedUrl, frameId: 0, tab: { id: 5, index: 2, url }, ...extra });
const ownSender = (env, page) => ({ id: env.runtimeId, url: `chrome-extension://${env.runtimeId}/${page}` });

test("pageOptionsUrl opens Add with the canonical input and refuses other pages", () => {
  profile();
  const url = new URL(pageOptionsUrl(LISTING));
  assert.equal(url.protocol, "chrome-extension:");
  assert.equal(url.pathname, "/options.html");
  assert.equal(url.searchParams.get("add"), CANONICAL);
  assert.equal(new URL(pageOptionsUrl("https://github.com/o/r/releases/tag/v1")).searchParams.get("add"), "https://github.com/o/r");
  assert.throws(() => pageOptionsUrl("https://evil.test/"), /not a supported/);
});

const script = (env, id) => env.scripts.find((s) => s.id === id);

// Requirement: the button is offered on Chrome Web Store listings too, as its own registration
// (the browser may refuse scripts there), with the hosts the button already asks for.
test("the content script is registered while scripting and the store hosts are granted, once, and removed after", async () => {
  const env = profile();
  assert.equal(await syncPageButton(), false);
  assert.equal(env.scripts.length, 0);
  turnOn(env);
  assert.equal(await syncPageButton(), true);
  assert.equal(await syncPageButton(), true);
  assert.equal(env.scriptRegistrations, 2, "a repeated sync keeps the registrations");
  assert.deepEqual(env.scripts.map((s) => [s.id, s.matches, s.js]).sort(), [
    [PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, [PAGE_SCRIPT_FILE]],
    [PAGE_CWS_SCRIPT_ID, [CWS_STORE_ORIGIN], [PAGE_SCRIPT_FILE]],
  ].sort());
  assert.ok(!PAGE_SCRIPT_MATCHES.includes(CWS_STORE_ORIGIN), "the other hosts do not depend on the store's registration");
  for (const s of env.scripts) for (const m of s.matches) assert.ok(PAGE_BUTTON_PERMISSIONS.origins.includes(m) || PAGE_SCRIPT_MATCHES.includes(m), m);
  // an older registration (other matches) is replaced
  script(env, PAGE_SCRIPT_ID).matches = [CWS_STORE_ORIGIN, ...PAGE_SCRIPT_MATCHES];
  await syncPageButton();
  assert.deepEqual(script(env, PAGE_SCRIPT_ID).matches, PAGE_SCRIPT_MATCHES);
  // a store host taken back in the browser's settings
  env.granted.delete(PAGE_STORE_ORIGINS[1]);
  assert.equal(await syncPageButton(), false);
  assert.equal(env.scripts.length, 0);
});

// Requirement: disabling gives back the hosts nothing needs; releaseUnusedOrigins keeps the button's hosts while it is on.
test("while on, releasing hosts keeps the store hosts; turning off removes the script, scripting and those hosts, not a record's", async () => {
  const env = profile();
  await putRepo(newSourceRecord("cws", ID, {}));
  for (const o of CWS_ORIGINS) env.granted.add(o);
  env.granted.add("https://cdn.example.org/*");
  turnOn(env);
  await syncPageButton();
  await releaseUnusedOrigins();
  for (const o of PAGE_STORE_ORIGINS) assert.ok(env.granted.has(o), `${o} stays while the button is on`);
  assert.ok(!env.granted.has("https://cdn.example.org/*"));
  await disablePageButton();
  assert.equal(env.scripts.length, 0);
  assert.equal(env.grantedApis.has("scripting"), false);
  for (const o of PAGE_STORE_ORIGINS) assert.ok(!env.granted.has(o), `${o} is given back`);
  for (const o of CWS_ORIGINS) assert.ok(env.granted.has(o), `${o} stays: a record needs it`);
});

// Requirement (review F2): the button gives back only what it owns, e.g. not the store's update
// hosts granted in an Add click for a preview that is not confirmed yet.
test("turning off gives back only the page button's store hosts", async () => {
  const env = profile();
  for (const o of CWS_ORIGINS) env.granted.add(o); // asked in an Add click; no record yet
  env.granted.add("https://*/*");
  turnOn(env);
  await syncPageButton();
  await disablePageButton();
  for (const o of PAGE_STORE_ORIGINS) assert.ok(!env.granted.has(o), `${o} is given back`);
  for (const o of [...CWS_ORIGINS, "https://*/*"]) assert.ok(env.granted.has(o), `${o} is not the button's`);
});

// Pauses chrome.permissions.getAll the first time it is called: returns { reached, release }.
function pauseGetAll() {
  let reached;
  let release;
  const arrived = new Promise((r) => { reached = r; });
  const gate = new Promise((r) => { release = r; });
  const getAll = chrome.permissions.getAll;
  let first = true;
  chrome.permissions.getAll = async () => {
    if (first) {
      first = false;
      reached();
      await gate;
    }
    return getAll();
  };
  return { arrived, release };
}

// Regression (review F2, race.mjs): a store record added while the button is turned off keeps its hosts.
test("a store record added while the button is being turned off keeps its update hosts", async () => {
  const env = profile();
  for (const o of CWS_ORIGINS) env.granted.add(o);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  turnOn(env);
  await syncPageButton();
  const pause = pauseGetAll();
  const disabling = disablePageButton();
  await pause.arrived;
  const adding = addRepo(JUST_BLACK);
  // the add may finish now, or wait for the cleanup's lock
  await Promise.race([adding, new Promise((r) => setTimeout(r, 200))]);
  pause.release();
  await Promise.all([disabling, adding]);
  const [view] = await trackedView();
  assert.equal(view.key, `cws:${JUST_BLACK}`);
  assert.deepEqual(view.needsOrigins, []);
  for (const o of CWS_ORIGINS) assert.ok(env.granted.has(o));
});

// Regression (review F2): the general cleanup reads the records and removes in one state lock,
// so it never leaves a record that was added meanwhile without its hosts (the add fails instead).
test("a host cleanup racing a store add never leaves a tracked record without its hosts", async () => {
  const env = profile();
  for (const o of CWS_ORIGINS) env.granted.add(o);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  const pause = pauseGetAll();
  const releasing = releaseUnusedOrigins();
  await pause.arrived;
  const adding = addRepo(JUST_BLACK).then(() => "added", (e) => e.message);
  await Promise.race([adding, new Promise((r) => setTimeout(r, 200))]);
  pause.release();
  await releasing;
  const outcome = await adding;
  for (const v of await trackedView()) assert.deepEqual(v.needsOrigins, [], `${v.key} after "${outcome}"`);
});

// Regression (PR 18 review F1, origin-race/repro.mjs): a cleanup queued behind another operation
// gives back only hosts already unused when it was asked for, not hosts granted for an add queued after it.
for (const mode of ["cleanup", "pregranted", "removal"]) {
  test(`a queued host cleanup keeps hosts granted for an add queued after it and gives back the unused ones (${mode})`, async () => {
    const env = profile();
    if (mode === "pregranted") await chrome.permissions.request({ origins: CWS_ORIGINS });
    if (mode === "removal") await putRepo(newRecord("o", "r"));
    env.granted.add("https://cdn.example.org/*"); // unused before the cleanup is asked for
    fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
    const opPending = async () => (await navigator.locks.query()).pending.filter((l) => l.name === "extainium-op").length;
    const { promise: blocked, resolve: unlock } = Promise.withResolvers();
    const holder = navigator.locks.request("extainium-op", () => blocked);
    const releasing = mode === "removal" ? removeRepo("o/r", false) : releaseUnusedOrigins();
    await new Promise(setImmediate);
    assert.equal(await opPending(), 1);
    await chrome.permissions.request({ origins: CWS_ORIGINS }); // the Add click's grant
    const adding = addRepo(JUST_BLACK);
    await new Promise(setImmediate);
    assert.equal(await opPending(), 2);
    unlock();
    await holder;
    await releasing;
    await adding;
    for (const o of CWS_ORIGINS) assert.ok(env.granted.has(o), `${o} stays: granted for the queued add`);
    assert.ok(!env.granted.has("https://cdn.example.org/*"), "an unused host is given back");
    const [view] = await trackedView();
    assert.equal(view.key, `cws:${JUST_BLACK}`);
    assert.deepEqual(view.needsOrigins, []);
  });
}

test("cleanup respects an Add's existing grant even if a lock queue snapshot misses the Add", async () => {
  const env = profile();
  await chrome.permissions.request({ origins: CWS_ORIGINS });
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  const { promise: blocked, resolve: unlock } = Promise.withResolvers();
  const holder = navigator.locks.request("extainium-op", () => blocked);
  const cleanup = releaseUnusedOrigins();
  await new Promise(setImmediate);
  const query = navigator.locks.query;
  const snapshot = await query();
  const adding = addRepo(JUST_BLACK);
  await new Promise(setImmediate);
  assert.equal((await query()).pending.filter((l) => l.name === "extainium-op").length, 2);
  // A queue observation may be stale by the time the browser returns it.
  navigator.locks.query = async () => {
    navigator.locks.query = query;
    return { ...snapshot, pending: [] };
  };
  unlock();
  await Promise.all([holder, cleanup, adding]);
  assert.deepEqual((await trackedView())[0].needsOrigins, []);
});

// Regression (review F2, enable-race.mjs): a cleanup that started before the button was turned on
// does not take the button's hosts.
test("a host cleanup running while the button is turned on leaves the button on", async () => {
  const env = profile();
  const pause = pauseGetAll();
  const releasing = releaseUnusedOrigins();
  await pause.arrived;
  await chrome.permissions.request(PAGE_BUTTON_PERMISSIONS);
  pause.release();
  await releasing;
  assert.equal(await pageButtonGranted(), true);
  assert.equal(await syncPageButton(), true);
  assert.equal(env.scripts.length, 2);
});

// Requirement: where the browser refuses extension scripts on the Chrome Web Store, the button stays on
// for the other hosts and the store keeps the toolbar's + (store-discovery.js); a later sync tries again.
test("a browser that refuses the Chrome Web Store registration keeps the button on the other hosts", async () => {
  const env = profile();
  turnOn(env);
  const register = chrome.scripting.registerContentScripts;
  let refuse = true;
  chrome.scripting.registerContentScripts = async (list) => {
    if (refuse && list.some((s) => s.matches.includes(CWS_STORE_ORIGIN))) throw new Error("Cannot script the gallery");
    return register(list);
  };
  try {
    assert.equal(await syncPageButton(), true);
    assert.deepEqual(env.scripts.map((s) => s.id), [PAGE_SCRIPT_ID]);
    refuse = false;
    assert.equal(await syncPageButton(), true);
    assert.deepEqual(env.scripts.map((s) => s.id).sort(), [PAGE_CWS_SCRIPT_ID, PAGE_SCRIPT_ID].sort());
  } finally {
    chrome.scripting.registerContentScripts = register;
  }
  await disablePageButton();
  assert.equal(env.scripts.length, 0);
});

test("page button messages: the worker judges the browser-reported URL and ignores any URL in the message", async () => {
  const env = profile();
  turnOn(env);
  assert.deepEqual(await handlePageMessage({ type: "page-button-supported" }, pageSender(env, LISTING)), { supported: true, off: false, url: LISTING });
  const issues = "https://github.com/o/r/issues";
  assert.equal((await handlePageMessage({ type: "page-button-supported", url: LISTING }, pageSender(env, issues))).supported, false);
  // open: a URL in the message is never used
  const refused = await handlePageMessage({ type: "page-button-open", url: LISTING }, pageSender(env, issues));
  assert.match(refused.error, /not a store listing/);
  assert.equal(env.createdTabs.length, 0);
  // the page as it is after a history change, not as it loaded
  assert.equal((await handlePageMessage({ type: "page-button-supported" }, pageSender(env, issues, {}, "https://github.com/o/r"))).supported, false);
  assert.equal((await handlePageMessage({ type: "page-button-supported" }, pageSender(env, "https://github.com/o/r", {}, issues))).supported, true);
  // a tab URL of another origin than the frame's document is not this page
  assert.equal((await handlePageMessage({ type: "page-button-supported" }, pageSender(env, LISTING, {}, "https://evil.test/"))).supported, false);
  assert.deepEqual(await handlePageMessage({ type: "page-button-open", url: "https://github.com/evil/repo" }, pageSender(env, LISTING)), { ok: true });
  assert.equal(env.createdTabs.length, 1);
  const tab = env.createdTabs[0];
  assert.equal(new URL(tab.url).searchParams.get("add"), CANONICAL);
  assert.deepEqual([tab.index, tab.openerTabId], [3, 5]);
});

test("page button messages from a subframe, another extension or no tab get no answer; turned off, open is refused", async () => {
  const env = profile();
  turnOn(env);
  for (const sender of [
    pageSender(env, LISTING, { frameId: 3 }),
    pageSender(env, LISTING, { id: "b".repeat(32) }),
    { id: env.runtimeId, url: LISTING },
  ]) {
    assert.equal(handlePageMessage({ type: "page-button-open" }, sender), undefined);
    assert.equal(handlePageMessage({ type: "page-button-supported" }, sender), undefined);
  }
  // a content script cannot use the pages' messages
  assert.equal(handlePageMessage({ type: "page-button-set", on: false }, pageSender(env, LISTING)), undefined);
  assert.equal(handlePageMessage({ type: "refresh-tab-badge", tabId: 5 }, pageSender(env, LISTING)), undefined);
  env.grantedApis.delete("scripting");
  assert.match((await handlePageMessage({ type: "page-button-open" }, pageSender(env, LISTING))).error, /turned off/);
  assert.equal(env.createdTabs.length, 0);
});

test("the options page turns the button on and off through the worker; the popup refreshes a tab's badge", async () => {
  const env = profile();
  assert.deepEqual(await handlePageMessage({ type: "page-button-set", on: true }, ownSender(env, "options.html")), { on: false });
  turnOn(env);
  assert.deepEqual(await handlePageMessage({ type: "page-button-set", on: true }, ownSender(env, "options.html")), { on: true });
  assert.equal(env.scripts.length, 2);
  assert.deepEqual(await handlePageMessage({ type: "page-button-set", on: false }, ownSender(env, "options.html")), { on: false });
  assert.equal(env.scripts.length, 0);
  env.tabs.set(5, { id: 5, url: LISTING });
  assert.deepEqual(await handlePageMessage({ type: "refresh-tab-badge", tabId: 5 }, ownSender(env, "popup.html")), { ok: true });
  assert.equal(env.tabBadges.get(5), "+");
});

// Requirement (review F4/F5): the worker tells open pages' scripts to ask again; while off it answers off.
test("turning off tells every open page's script to ask again, and the answer is off", async () => {
  const env = profile();
  turnOn(env);
  await syncPageButton();
  env.tabs.set(5, { id: 5, url: LISTING, contentScript: true });
  env.tabs.set(6, { id: 6, url: "https://example.test/" }); // no script there
  assert.deepEqual(await handlePageMessage({ type: "page-button-set", on: false }, ownSender(env, "options.html")), { on: false });
  assert.deepEqual(env.tabMessages, [{ tabId: 5, msg: { type: "page-button-refresh" }, options: { frameId: 0 } }]);
  assert.deepEqual(await handlePageMessage({ type: "page-button-supported" }, pageSender(env, LISTING)), { supported: false, off: true, url: LISTING });
  env.tabMessages.length = 0;
  await notifyPageButton(5);
  await notifyPageButton(6); // no receiver: no error
  await notifyPageButton(99); // closed tab: no error
  assert.deepEqual(env.tabMessages.map((m) => m.tabId), [5]);
});

// A small DOM for the injected script: one button in a shadow root.
// notify(): the worker's page-button-refresh message (tabs.sendMessage); senderId: who sent it.
function loadContentScript(href, answer) {
  const sent = [];
  const listeners = {};
  const messageListeners = [];
  const windowListeners = new Map();
  const button = {
    attrs: {}, style: {}, textContent: "",
    addEventListener: (type, fn) => { listeners[type] = fn; },
    removeAttribute(k) { delete this.attrs[k]; },
    set title(v) { this.attrs.title = v; },
  };
  const host = {
    isConnected: false,
    attachShadow: () => ({ append: () => {} }),
    remove() { this.isConnected = false; },
  };
  const location = { href };
  runInNewContext(readFileSync(new URL("../src/page-button-content.js", import.meta.url), "utf8"), {
    location,
    setTimeout,
    document: {
      createElement: (tag) => (tag === "button" ? button : host),
      documentElement: { append: () => { host.isConnected = true; } },
    },
    window: {
      addEventListener: (type, fn) => windowListeners.set(type, fn),
      removeEventListener: (type, fn) => { if (windowListeners.get(type) === fn) windowListeners.delete(type); },
    },
    chrome: { runtime: {
      id: "ext",
      sendMessage: async (msg) => { sent.push(msg); return answer(msg, location.href); },
      onMessage: {
        addListener: (fn) => messageListeners.push(fn),
        removeListener: (fn) => messageListeners.splice(messageListeners.indexOf(fn) >>> 0, 1),
      },
    } },
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const notify = (senderId = "ext") => { for (const l of [...messageListeners]) l({ type: "page-button-refresh" }, { id: senderId }); };
  return {
    sent, host, button, location, settle, notify, messageListeners, windowListeners,
    click: (e) => listeners.click(e),
    popstate: () => windowListeners.get("popstate")?.(),
  };
}

// Requirement (review F5): pushState/replaceState change the URL without popstate or a DOM change;
// the worker sees the tab's URL change and tells the script to ask again.
test("the injected button follows URL-only history changes when the worker says the tab's URL changed", async () => {
  const supported = new Set([LISTING, "https://github.com/o/r"]);
  const page = loadContentScript(LISTING, (msg, href) => (msg.type === "page-button-supported" ? { supported: supported.has(href), url: href } : { ok: true }));
  await page.settle();
  assert.equal(page.host.isConnected, true);
  await page.click({ isTrusted: true });
  assert.equal(page.button.textContent, "Opened in Extainium");
  page.location.href = "https://github.com/o/r/issues";
  page.notify();
  await page.settle();
  assert.equal(page.host.isConnected, false);
  page.location.href = "https://github.com/o/r";
  page.notify();
  await page.settle();
  assert.equal(page.host.isConnected, true);
  assert.equal(page.button.textContent, "Add to Extainium");
  page.location.href = "https://github.com/o/r/pulls";
  page.popstate();
  await page.settle();
  assert.equal(page.host.isConnected, false);
  for (const msg of page.sent) assert.deepEqual(Object.keys(msg), ["type"]);
});

// Requirement (review F4): turning the button off removes the buttons already on open pages for good.
test("when the worker answers that the button is off, the injected button goes away and stops asking", async () => {
  let off = false;
  const page = loadContentScript(LISTING, (msg, href) => ({ supported: !off, off, url: href }));
  await page.settle();
  assert.equal(page.host.isConnected, true);
  off = true;
  page.notify();
  await page.settle();
  assert.equal(page.host.isConnected, false);
  assert.equal(page.messageListeners.length, 0, "the script stops listening");
  assert.equal(page.windowListeners.size, 0);
  const asked = page.sent.length;
  off = false;
  page.notify();
  page.popstate();
  await page.settle();
  assert.equal(page.sent.length, asked);
  assert.equal(page.host.isConnected, false);
});

// Requirement: the page cannot make the script do anything; only Extainium's own messages count.
test("a refresh message from another sender is ignored", async () => {
  const page = loadContentScript(LISTING, (msg, href) => ({ supported: true, url: href }));
  await page.settle();
  const asked = page.sent.length;
  page.location.href = "https://github.com/o/r/issues";
  page.notify("other-extension");
  await page.settle();
  assert.equal(page.sent.length, asked);
});

// Requirement: the page cannot trigger the button; button.click() from page script is an untrusted event.
test("a click the page dispatches does nothing", async () => {
  const page = loadContentScript(LISTING, (msg, href) => ({ supported: true, url: href }));
  await page.settle();
  const before = page.sent.length;
  await page.click({ isTrusted: false });
  assert.equal(page.sent.length, before);
});

test("an answer about the URL before a history change is asked again", async () => {
  let stale = true;
  const page = loadContentScript("https://github.com/o/r/issues", (msg, href) => {
    if (stale) { stale = false; return { supported: true, url: "https://github.com/o/r" }; }
    return { supported: false, url: href };
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(page.host.isConnected, false);
  assert.equal(page.sent.length, 2);
});

// Add this page on GitLab and Codeberg: the button's script is registered there
// too (it runs only where Extainium holds the host, as for a tracked project),
// and the worker judges those pages as any other.
test("page button on GitLab and Codeberg project pages: registered there, judged by the worker, opening Add with the project link", async () => {
  const env = profile();
  turnOn(env);
  assert.equal(await syncPageButton(), true, "a button that was on stays on: no new permission is asked for");
  for (const host of ["https://gitlab.com/*", "https://codeberg.org/*"]) assert.ok(script(env, PAGE_SCRIPT_ID).matches.includes(host), host);
  const page = "https://gitlab.com/g/sub/p/-/releases/v1.0";
  assert.deepEqual(await handlePageMessage({ type: "page-button-supported" }, pageSender(env, page)), { supported: true, off: false, url: page });
  assert.equal((await handlePageMessage({ type: "page-button-supported" }, pageSender(env, "https://gitlab.com/g/p/-/issues"))).supported, false);
  assert.deepEqual(await handlePageMessage({ type: "page-button-open" }, pageSender(env, "https://codeberg.org/o/r/releases")), { ok: true });
  assert.equal(new URL(env.createdTabs[0].url).searchParams.get("add"), "https://codeberg.org/o/r");
  assert.equal(new URL(pageOptionsUrl(page)).searchParams.get("add"), "https://gitlab.com/g/sub/p");
});

// Requirement (#12, review F4): the actual injected script and the actual worker handler agree with
// pageListing on every page, including a store suffix, unsupported pages and same-document navigation,
// and a click opens Add with pageListing's canonical link (slug kept, suffix dropped).
test("the injected script with the worker's handler shows the button exactly on pageListing's pages and opens its link", async () => {
  const env = profile();
  turnOn(env);
  const journeys = [
    [`https://chromewebstore.google.com/detail/kiss-translator/${ID}/reviews?hl=en#top`, "https://chromewebstore.google.com/category/extensions",
      `https://chromewebstore.google.com/detail/${ID}`, `https://chromewebstore.google.com/detail/%E7%BF%BB%E8%AF%91/${ID}/support`,
      "https://chromewebstore.google.com/", `https://chromewebstore.google.com/detail/it's/${ID}`],
    [`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}?hl=de-DE`, "https://microsoftedge.microsoft.com/addons/Microsoft-Edge-Extensions-Home",
      `https://microsoftedge.microsoft.com/addons/detail/${ID}/`],
    ["https://github.com/o/r/issues", "https://github.com/o/r/releases/tag/v1", "https://github.com/settings/profile", "https://github.com/o/r.git"],
    ["https://gitlab.com/g/sub/p/-/releases/v1.0", "https://gitlab.com/g/p/-/issues", "https://gitlab.com/g/p"],
    ["https://codeberg.org/o/r/src/branch/main", "https://codeberg.org/o/r/releases"],
  ];
  let supportedSeen = 0;
  let unsupportedSeen = 0;
  for (const [first, ...next] of journeys) {
    const page = loadContentScript(first, (msg, href) => handlePageMessage(msg, pageSender(env, href, {}, first)));
    for (const [i, href] of [first, ...next].entries()) {
      if (i > 0) {
        page.location.href = href; // history.pushState; the worker sees the tab's URL change
        page.notify();
      }
      await page.settle();
      const listing = pageListing(href);
      assert.equal(page.host.isConnected, !!listing, href);
      if (!listing) {
        unsupportedSeen++;
        continue;
      }
      supportedSeen++;
      const before = env.createdTabs.length;
      await page.click({ isTrusted: true });
      assert.equal(page.button.textContent, "Opened in Extainium", href);
      assert.equal(env.createdTabs.length, before + 1, href);
      assert.equal(new URL(env.createdTabs.at(-1).url).searchParams.get("add"), listing, href);
    }
  }
  assert.ok(supportedSeen >= 9 && unsupportedSeen >= 6, `covers both kinds: ${supportedSeen} / ${unsupportedSeen}`);
  // the store suffix and query are gone; the slug stays
  assert.equal(new URL(env.createdTabs[0].url).searchParams.get("add"), CANONICAL);
});

// ---- Use Add to Chrome (opt-in): the worker's nativeAction flag ----
const setNative = (env, on, sender = ownSender(env, "options.html")) => handlePageMessage({ type: "page-button-native-set", on }, sender);
const supportedAt = (env, url) => handlePageMessage({ type: "page-button-supported" }, pageSender(env, url));
const EDGE_LISTING = `https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}`;

// Requirement: nativeAction:true only when opted in and on a validated Chrome Web Store listing; omitted otherwise.
test("Use Add to Chrome: nativeAction is omitted by default and present only for an opted-in Chrome Web Store listing", async () => {
  const env = profile();
  turnOn(env);
  assert.equal(await getPageButtonNative(), false, "off by default");
  assert.ok(!("nativeAction" in await supportedAt(env, LISTING)), "not opted in");
  assert.deepEqual(await setNative(env, true), { native: true });
  assert.equal(await getPageButtonNative(), true);
  assert.deepEqual(await supportedAt(env, LISTING), { supported: true, off: false, url: LISTING, nativeAction: true });
  for (const url of [EDGE_LISTING, "https://github.com/o/r", "https://chromewebstore.google.com/category/extensions",
    "https://chromewebstore.google.com/", `https://chromewebstore.google.com.evil.test/detail/${ID}`, `http://chromewebstore.google.com/detail/${ID}`]) {
    assert.ok(!("nativeAction" in await supportedAt(env, url)), url);
  }
  // a frame whose document is of another origin than the tab's URL is not the listing
  assert.ok(!("nativeAction" in await handlePageMessage({ type: "page-button-supported" }, pageSender(env, LISTING, {}, "https://evil.test/"))));
  assert.deepEqual(await setNative(env, false), { native: false });
  assert.ok(!("nativeAction" in await supportedAt(env, LISTING)));
});

// Requirement: the setting is only available while the page button is on, and only Extainium's own pages set it.
test("Use Add to Chrome cannot be turned on while the page button is off or by a content script", async () => {
  const env = profile();
  assert.deepEqual(await setNative(env, true), { native: false });
  assert.equal(await getPageButtonNative(), false);
  turnOn(env);
  assert.equal(setNative(env, true, pageSender(env, LISTING)), undefined);
  assert.equal(handlePageMessage({ type: "page-button-native-set", on: "yes" }, ownSender(env, "options.html")), undefined);
  assert.equal(await getPageButtonNative(), false);
});

// Requirement: a change tells open pages' scripts to ask again.
test("changing Use Add to Chrome tells every open page's script to ask again", async () => {
  const env = profile();
  turnOn(env);
  env.tabs.set(5, { id: 5, url: LISTING, contentScript: true });
  await setNative(env, true);
  assert.deepEqual(env.tabMessages.map((m) => [m.tabId, m.msg.type]), [[5, "page-button-refresh"]]);
  await setNative(env, false);
  assert.equal(env.tabMessages.length, 2);
});

// Requirement: the preference resets when the button is turned off or its access is taken back; turned on again it stays off.
test("Use Add to Chrome resets when the page button is turned off or its access is revoked", async () => {
  const env = profile();
  turnOn(env);
  await syncPageButton();
  await setNative(env, true);
  assert.equal(await getPageButtonNative(), true);
  await handlePageMessage({ type: "page-button-set", on: false }, ownSender(env, "options.html"));
  assert.equal(await getPageButtonNative(), false, "turned off");
  turnOn(env);
  assert.deepEqual(await handlePageMessage({ type: "page-button-set", on: true }, ownSender(env, "options.html")), { on: true });
  assert.equal(await getPageButtonNative(), false, "turning the button on again does not opt in");
  for (const revoke of [() => env.grantedApis.delete("scripting"), () => env.granted.delete(CWS_STORE_ORIGIN)]) {
    turnOn(env);
    await setNative(env, true);
    assert.equal(await getPageButtonNative(), true);
    revoke(); // in the browser's settings; permissions.onRemoved syncs
    // even before that sync, the answer carries no nativeAction while the access is missing
    assert.deepEqual(await supportedAt(env, LISTING), { supported: false, off: true, url: LISTING });
    assert.equal(await syncPageButton(), false);
    assert.equal(await getPageButtonNative(), false);
  }
});

// Keeps the button queue busy until release() (the gate exists before the queue reaches it).
const holdQueue = () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const held = queueButton(() => gate);
  return { release: () => { release(); return held; } };
};

// Requirement (review 47 F4): a removal of the button's own access resets Use Add to Chrome even when the
// access is granted again before the button queue gets to the event; removing another permission keeps it.
// Open pages are told to ask again after the reset.
test("Use Add to Chrome: a revoke and regrant while the queue is busy still resets it; other removals keep it", async () => {
  const env = profile();
  turnOn(env);
  env.granted.add("https://gitlab.com/*");
  env.tabs.set(5, { id: 5, url: LISTING, contentScript: true });
  await syncPageButton();
  const cases = [
    [{ origins: [CWS_STORE_ORIGIN] }, () => env.granted.delete(CWS_STORE_ORIGIN), false],
    [{ permissions: ["scripting"] }, () => env.grantedApis.delete("scripting"), false],
    [{ origins: ["https://gitlab.com/*"] }, () => env.granted.delete("https://gitlab.com/*"), true],
  ];
  for (const [removed, revoke, kept] of cases) {
    await setNative(env, true);
    const busy = holdQueue();
    revoke(); // in the browser's settings
    const event = pageButtonRemoved({ permissions: [], origins: [], ...removed });
    turnOn(env); // granted again before the queue runs
    const told = env.tabMessages.length;
    await busy.release();
    assert.equal(await event, true, "the button stays on");
    assert.equal(await getPageButtonNative(), kept, JSON.stringify(removed));
    assert.equal(env.tabMessages.length > told, !kept, "open pages ask again after a reset");
  }
});

// Requirement (review 47 F4/F7), as a property of any order of the setting's changes and the browser's
// permission events, with the button queue free or busy until the end: the setting is on exactly when the
// last opt-in found the access granted and no loss of that access was reported after it, and the worker's
// answers (nativeAction, the native handoff) follow the setting. Model: a fold over the queued steps.
test("property: Use Add to Chrome follows opt-ins and losses of the button's access in any order", async () => {
  const OWN = [["scripting", "api"], [CWS_STORE_ORIGIN, "origin"], [PAGE_STORE_ORIGINS[1], "origin"]];
  const action = fc.oneof(
    fc.constant({ t: "optIn" }), fc.constant({ t: "optOut" }), fc.constant({ t: "regrant" }), fc.constant({ t: "unrelated" }),
    fc.constantFrom(...OWN).map(([what, kind]) => ({ t: "revoke", what, kind })),
  );
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(action, { maxLength: 10 }), async (busy, actions) => {
    const env = profile();
    turnOn(env);
    env.granted.add("https://gitlab.com/*");
    await syncPageButton();
    const own = ownSender(env, "options.html");
    const granted = () => env.grantedApis.has("scripting") && PAGE_STORE_ORIGINS.every((o) => env.granted.has(o));
    const queued = []; // [step, access granted when the step runs (null: at the end)]
    const pending = [];
    const hold = busy ? holdQueue() : null;
    const run = async (step, p) => {
      queued.push([step, busy ? null : granted()]);
      if (busy) pending.push(p);
      else await p;
    };
    for (const a of actions) {
      if (a.t === "optIn" || a.t === "optOut") await run(a.t, setNative(env, a.t === "optIn", own));
      else if (a.t === "regrant") { turnOn(env); await run("sync", queueButton(syncPageButton)); } // permissions.onAdded
      else if (a.t === "unrelated") {
        const had = env.granted.delete("https://gitlab.com/*");
        if (had) await run("sync", pageButtonRemoved({ permissions: [], origins: ["https://gitlab.com/*"] }));
        env.granted.add("https://gitlab.com/*");
      } else {
        const set = a.kind === "api" ? env.grantedApis : env.granted;
        if (set.delete(a.what)) {
          await run("lost", pageButtonRemoved(a.kind === "api" ? { permissions: [a.what], origins: [] } : { permissions: [], origins: [a.what] }));
        }
      }
    }
    if (hold) await hold.release();
    await Promise.all(pending);
    let model = false;
    for (const [step, at] of queued) {
      const ok = at === null ? granted() : at;
      if (step === "optIn") model = ok;
      else if (step === "optOut" || step === "lost" || !ok) model = false;
    }
    assert.equal(await getPageButtonNative(), model, JSON.stringify({ busy, queued }));
    const answer = await supportedAt(env, LISTING);
    assert.equal(answer.nativeAction === true, model && granted());
    const opened = await handlePageMessage({ type: "page-button-native-open" }, pageSender(env, LISTING));
    assert.equal(!!opened.ok, model && granted());
  }), {
    numRuns: 300,
    // the reported race (review 47 F4): opted in, then revoked and granted again while the queue is busy
    examples: [[true, [{ t: "optIn" }, { t: "revoke", what: "scripting", kind: "api" }, { t: "regrant" }]]],
  });
});

// A storage read whose value is taken now but answered only after release() (a held storage response).
const holdNativeRead = () => {
  const read = chrome.storage.local.get;
  let release;
  let reached;
  const gate = new Promise((r) => { release = r; });
  const atRead = new Promise((r) => { reached = r; });
  let first = true;
  chrome.storage.local.get = async (keys) => {
    const value = await read(keys);
    if (first && keys === PAGE_NATIVE_KEY) {
      first = false;
      reached();
      await gate;
    }
    return value;
  };
  return { reached: atRead, release };
};

// Requirement (review 59 F1): once Off is acknowledged, no native handoff authorized by an earlier read completes;
// a handoff already opening when Off arrives settles before Off is acknowledged.
test("Use Add to Chrome: turning it off refuses a native handoff whose preference read is still held, and waits for one already opening", async () => {
  const env = profile();
  turnOn(env);
  await setNative(env, true);
  const held = holdNativeRead();
  const open = handlePageMessage({ type: "page-button-native-open" }, pageSender(env, LISTING));
  await held.reached; // the read took true
  assert.deepEqual(await setNative(env, false), { native: false });
  held.release();
  assert.ok((await open).error, "refused after Off");
  assert.equal(env.createdTabs.length, 0);

  await setNative(env, true);
  const create = chrome.tabs.create;
  let created;
  chrome.tabs.create = (props) => new Promise((r) => { created = () => r(create(props)); });
  const opening = handlePageMessage({ type: "page-button-native-open" }, pageSender(env, LISTING));
  while (!created) await new Promise((r) => setImmediate(r));
  let off = false;
  const turningOff = setNative(env, false).then((a) => { off = true; return a; });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(off, false, "Off waits for the handoff that was already opening");
  created();
  assert.deepEqual(await opening, { ok: true });
  assert.deepEqual(await turningOff, { native: false });
});

// Requirement (review 59 F1/F4): an opt-out or a loss of the button's access refuses native handoffs from the moment the
// worker gets it, also while the button queue has not reached it (and the access was granted again meanwhile).
test("Use Add to Chrome: a queued opt-out or access loss refuses nativeAction and native handoffs at once", async () => {
  const env = profile();
  turnOn(env);
  env.granted.add("https://gitlab.com/*");
  await syncPageButton();
  const refusals = [
    () => setNative(env, false),
    () => handlePageMessage({ type: "page-button-set", on: false }, ownSender(env, "options.html")),
    () => { env.granted.delete(CWS_STORE_ORIGIN); const e = pageButtonRemoved({ origins: [CWS_STORE_ORIGIN] }); turnOn(env); return e; },
    () => { env.grantedApis.delete("scripting"); const e = pageButtonRemoved({ permissions: ["scripting"] }); turnOn(env); return e; },
  ];
  for (const refuse of refusals) {
    turnOn(env);
    await setNative(env, true);
    const busy = holdQueue();
    const queued = refuse();
    assert.ok(!("nativeAction" in await supportedAt(env, LISTING)), String(refuse));
    assert.ok((await handlePageMessage({ type: "page-button-native-open" }, pageSender(env, LISTING))).error, String(refuse));
    await busy.release();
    await queued;
    assert.equal(await getPageButtonNative(), false, String(refuse));
  }
  assert.equal(env.createdTabs.length, 0);
  // an unrelated removal neither waits for the queue nor refuses
  turnOn(env);
  await setNative(env, true);
  const busy = holdQueue();
  env.granted.delete("https://gitlab.com/*");
  const event = pageButtonRemoved({ origins: ["https://gitlab.com/*"] });
  assert.equal((await supportedAt(env, LISTING)).nativeAction, true);
  assert.deepEqual(await handlePageMessage({ type: "page-button-native-open" }, pageSender(env, LISTING)), { ok: true });
  await busy.release();
  await event;
  assert.equal(await getPageButtonNative(), true);
});

// Requirement (review 59 F4): an answer whose preference read is held across a loss of the access carries no nativeAction.
test("Use Add to Chrome: a held page-button-supported read across an access loss answers without nativeAction", async () => {
  const env = profile();
  turnOn(env);
  await setNative(env, true);
  const held = holdNativeRead();
  const answer = supportedAt(env, LISTING);
  await held.reached;
  env.granted.delete(CWS_STORE_ORIGIN);
  const event = pageButtonRemoved({ origins: [CWS_STORE_ORIGIN] });
  turnOn(env);
  await event;
  held.release();
  assert.ok(!("nativeAction" in await answer));
});

// Requirement (review 59 F4): the button's access may come from a covering pattern (the optional https://*/*);
// losing that pattern is a loss even when it is granted again before the queue runs; losing it while the store
// hosts stay granted on their own is not.
test("Use Add to Chrome: a covering host grant's revoke and regrant resets it; with the store hosts still granted it stays", async () => {
  for (const exactToo of [false, true]) {
    const env = profile();
    env.grantedApis.add("scripting");
    env.granted.add("https://*/*");
    if (exactToo) for (const o of PAGE_STORE_ORIGINS) env.granted.add(o);
    await syncPageButton();
    await setNative(env, true);
    assert.equal(await getPageButtonNative(), true);
    // An open page may ask again immediately upon notification, before the event handler returns.
    env.tabs.set(5, { id: 5, url: LISTING });
    let refreshed;
    chrome.tabs.sendMessage = async () => { refreshed = await supportedAt(env, LISTING); };
    const busy = holdQueue();
    env.granted.delete("https://*/*");
    const event = pageButtonRemoved({ origins: ["https://*/*"] });
    env.granted.add("https://*/*");
    await busy.release();
    assert.equal(await event, true);
    assert.equal(await getPageButtonNative(), exactToo, `exact store hosts granted too: ${exactToo}`);
    assert.equal(refreshed.nativeAction === true, exactToo, "open tab gets the surviving preference");
    assert.equal((await supportedAt(env, LISTING)).nativeAction === true, exactToo);
  }
});
