// The per-tab discovery badge (src/store-discovery.js): "+" on supported pages
// only, written as tab-specific values that never replace the global update count.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { DEFAULT_TITLE, refreshStoreTab, refreshStoreTabs } from "../src/store-discovery.js";

const LISTING = "https://chromewebstore.google.com/detail/bdiifdefkgmcblbcghdlonllpjhhjgof";
// What a tab shows: its own text, else the global one (Chromium's rule for setBadgeText with tabId).
const shown = (env, tabId) => (env.tabBadges.has(tabId) ? env.tabBadges.get(tabId) : env.badge);

test("supported tabs show + and a tooltip; other tabs and the tab after leaving show the global update count", async () => {
  const env = fakeChrome();
  env.badge = "3";
  env.tabs.set(7, { id: 7, url: LISTING });
  env.tabs.set(8, { id: 8, url: "https://example.test/" });
  env.tabs.set(9, { id: 9, url: "https://github.com/gorhill/uBlock/releases" });
  env.tabs.set(10, { id: 10, url: "https://github.com/gorhill/uBlock/issues" });
  await refreshStoreTabs();
  assert.equal(shown(env, 7), "+");
  assert.equal(env.tabTitles.get(7), "Add this extension to Extainium");
  assert.equal(shown(env, 9), "+");
  assert.equal(env.tabTitles.get(9), "Add this repository to Extainium");
  assert.equal(shown(env, 8), "3");
  assert.equal(shown(env, 10), "3");
  assert.equal(env.tabTitles.get(8), DEFAULT_TITLE);
  assert.equal(env.badge, "3", "the global count is never written");
  // a check changes the count while tab 7 still shows its listing
  env.badge = "4";
  assert.equal(shown(env, 8), "4");
  // leaving the listing (also to a page whose URL Extainium cannot see)
  env.tabs.set(7, { id: 7, url: "https://example.test/" });
  await refreshStoreTab(7);
  assert.equal(shown(env, 7), "4");
  env.tabs.set(9, { id: 9 });
  await refreshStoreTab(9);
  assert.equal(shown(env, 9), "4");
  assert.equal(env.badge, "4");
});

// A GitLab or Codeberg tab is visible with that host's permission (a tracked project there) or after the popup opened.
test("GitLab and Codeberg project pages show + as repositories", async () => {
  const env = fakeChrome();
  env.badge = "";
  env.tabs.set(3, { id: 3, url: "https://gitlab.com/g/p/-/releases" });
  env.tabs.set(4, { id: 4, url: "https://codeberg.org/o/r" });
  env.tabs.set(5, { id: 5, url: "https://gitlab.com/g/p/-/issues" });
  await refreshStoreTabs();
  assert.deepEqual([shown(env, 3), env.tabTitles.get(3)], ["+", "Add this repository to Extainium"]);
  assert.deepEqual([shown(env, 4), env.tabTitles.get(4)], ["+", "Add this repository to Extainium"]);
  assert.deepEqual([shown(env, 5), env.tabTitles.get(5)], ["", DEFAULT_TITLE]);
});

test("a closed tab is no error", async () => {
  fakeChrome();
  await assert.doesNotReject(refreshStoreTab(99));
});

// Requirement: refreshes of one tab are serialized and the latest navigation wins.
test("refreshes of a tab run one at a time; a slow earlier one does not leave its badge on the next page", async () => {
  const env = fakeChrome();
  env.tabs.set(7, { id: 7, url: LISTING });
  const get = chrome.tabs.get;
  let release;
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  chrome.tabs.get = async (id) => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    const tab = await get(id);
    if (calls === 1) await new Promise((r) => { release = r; });
    active--;
    return tab;
  };
  const first = refreshStoreTab(7);
  await new Promise((r) => setImmediate(r));
  env.tabs.set(7, { id: 7, url: "https://example.test/" });
  const second = refreshStoreTab(7);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, "the second refresh waits for the first");
  release();
  await Promise.all([first, second]);
  assert.equal(maxActive, 1);
  assert.equal(env.tabBadges.has(7), false);
  assert.equal(env.tabTitles.get(7), DEFAULT_TITLE);
});

test("a failed refresh does not stop the next one of that tab", async () => {
  const env = fakeChrome();
  env.tabs.set(7, { id: 7, url: LISTING });
  const setTitle = chrome.action.setTitle;
  chrome.action.setTitle = async () => { throw new Error("boom"); };
  await assert.rejects(refreshStoreTab(7), /refresh badge of tab 7: boom/);
  chrome.action.setTitle = setTitle;
  env.tabs.set(7, { id: 7, url: "https://example.test/" });
  await refreshStoreTab(7);
  assert.equal(env.tabBadges.has(7), false);
});
