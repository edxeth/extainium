// The page handoff (src/page-button.js, src/page-button-content.js): the
// optional page button's registration and removal, the worker's answers to
// its messages, and the injected script itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { newSourceRecord, putRepo } from "../src/lib/store.js";
import { CWS_ORIGINS } from "../src/lib/sources.js";
import {
  CWS_STORE_ORIGIN, PAGE_CWS_SCRIPT_ID, PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, PAGE_STORE_ORIGINS, pageListing,
} from "../src/lib/pages.js";
import { addRepo, releaseUnusedOrigins, trackedView } from "../src/lib/manager.js";
import { JUST_BLACK, REAL_APPS, fakeUpdateServers } from "./helpers/fake-update.js";
import {
  PAGE_BUTTON_PERMISSIONS, PAGE_SCRIPT_FILE, disablePageButton, handlePageMessage, notifyPageButton, pageButtonGranted, pageOptionsUrl,
  syncPageButton,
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
