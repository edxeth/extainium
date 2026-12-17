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
import { PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, PAGE_STORE_ORIGINS } from "../src/lib/pages.js";
import { releaseUnusedOrigins } from "../src/lib/manager.js";
import { PAGE_SCRIPT_FILE, disablePageButton, handlePageMessage, pageOptionsUrl, syncPageButton } from "../src/page-button.js";

const ID = "bdiifdefkgmcblbcghdlonllpjhhjgof";
const LISTING = `https://chromewebstore.google.com/detail/kiss-translator/${ID}?hl=en`;
const CANONICAL = `https://chromewebstore.google.com/detail/${ID}`;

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

test("the content script is registered while scripting and the store hosts are granted, once, and removed after", async () => {
  const env = profile();
  assert.equal(await syncPageButton(), false);
  assert.equal(env.scripts.length, 0);
  turnOn(env);
  assert.equal(await syncPageButton(), true);
  assert.equal(await syncPageButton(), true);
  assert.equal(env.scriptRegistrations, 1, "a repeated sync keeps the registration");
  assert.deepEqual(env.scripts.map((s) => [s.id, s.matches, s.js]), [[PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, [PAGE_SCRIPT_FILE]]]);
  // an older registration (other matches) is replaced
  env.scripts[0].matches = ["https://chromewebstore.google.com/*"];
  await syncPageButton();
  assert.deepEqual(env.scripts[0].matches, PAGE_SCRIPT_MATCHES);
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

test("page button messages: the worker judges the browser-reported URL and ignores any URL in the message", async () => {
  const env = profile();
  turnOn(env);
  assert.deepEqual(await handlePageMessage({ type: "page-button-supported" }, pageSender(env, LISTING)), { supported: true, url: LISTING });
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
  assert.equal(env.scripts.length, 1);
  assert.deepEqual(await handlePageMessage({ type: "page-button-set", on: false }, ownSender(env, "options.html")), { on: false });
  assert.equal(env.scripts.length, 0);
  env.tabs.set(5, { id: 5, url: LISTING });
  assert.deepEqual(await handlePageMessage({ type: "refresh-tab-badge", tabId: 5 }, ownSender(env, "popup.html")), { ok: true });
  assert.equal(env.tabBadges.get(5), "+");
});

// A small DOM for the injected script: one button in a shadow root.
function loadContentScript(href, answer) {
  const sent = [];
  let observer;
  const listeners = {};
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
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
    window: { addEventListener() {} },
    chrome: { runtime: { sendMessage: async (msg) => { sent.push(msg); return answer(msg, location.href); } } },
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { sent, host, button, location, click: (e) => listeners.click(e), mutate: () => observer(), settle };
}

test("the injected button shows where the worker says so, follows navigation, and sends no URL", async () => {
  const supported = new Set([LISTING, "https://github.com/o/r"]);
  const page = loadContentScript(LISTING, (msg, href) => (msg.type === "page-button-supported" ? { supported: supported.has(href), url: href } : { ok: true }));
  await page.settle();
  assert.equal(page.host.isConnected, true);
  await page.click({ isTrusted: true });
  assert.equal(page.button.textContent, "Opened in Extainium");
  page.location.href = "https://github.com/o/r/issues";
  page.mutate();
  await page.settle();
  assert.equal(page.host.isConnected, false);
  page.location.href = "https://github.com/o/r";
  page.mutate();
  await page.settle();
  assert.equal(page.host.isConnected, true);
  assert.equal(page.button.textContent, "Add to Extainium");
  for (const msg of page.sent) assert.deepEqual(Object.keys(msg), ["type"]);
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
