import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { refreshStoreTab, refreshStoreTabs } from "../src/store-discovery.js";
const listing = "https://chromewebstore.google.com/detail/bdiifdefkgmcblbcghdlonllpjhhjgof";

test("store and ordinary tabs get distinct badges; leaving restores the live global count", async () => {
  const env = fakeChrome();
  env.badge = "3";
  env.tabs.set(7, { id: 7, url: listing });
  env.tabs.set(8, { id: 8, url: "https://example.test" });
  await refreshStoreTabs();
  assert.equal(env.tabBadges.get(7), "+");
  assert.match(env.tabTitles.get(7), /Add this extension/);
  assert.equal(env.tabBadges.get(8), undefined);
  assert.equal(env.tabTitles.get(8), "Extainium");
  env.tabs.set(7, { id: 7, url: "https://example.test" });
  await refreshStoreTab(7);
  assert.equal(env.tabBadges.get(7), undefined);
  env.badge = "4";
  assert.equal(env.tabBadges.get(7) ?? env.badge, "4");
  env.tabs.set(7, { id: 7 }); // no URL after host access is revoked
  await refreshStoreTab(7);
  assert.equal(env.tabBadges.get(7), undefined);
  env.tabs.delete(7);
  await assert.doesNotReject(refreshStoreTab(7));
});

test("GitHub repository tabs get the add badge and title; other GitHub pages do not", async () => {
  const env = fakeChrome();
  env.tabs.set(9, { id: 9, url: "https://github.com/gorhill/uBlock/releases" });
  env.tabs.set(10, { id: 10, url: "https://github.com/gorhill/uBlock/issues" });
  await refreshStoreTabs();
  assert.equal(env.tabBadges.get(9), "+");
  assert.match(env.tabTitles.get(9), /Add this repository/);
  assert.equal(env.tabBadges.get(10), undefined);
  assert.equal(env.tabTitles.get(10), "Extainium");
});

test("navigation refreshes serialize even when tabs.get returns an old URL", async () => {
  const env = fakeChrome();
  env.tabs.set(7, { id: 7, url: listing });
  const get = chrome.tabs.get;
  let release; let calls = 0; let active = 0; let maxActive = 0;
  chrome.tabs.get = async (id) => {
    ++calls; ++active; maxActive = Math.max(maxActive, active);
    const snapshot = await get(id);
    if (calls === 1) await new Promise((r) => { release = r; });
    --active;
    return snapshot;
  };
  const first = refreshStoreTab(7);
  await new Promise((r) => setImmediate(r));
  env.tabs.set(7, { id: 7, url: "https://example.test" });
  const second = refreshStoreTab(7);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, "the second lookup waits for the first task");
  release();
  await Promise.all([first, second]);
  assert.equal(maxActive, 1);
  assert.equal(env.tabBadges.get(7), undefined, "the newer navigation wins");
  assert.equal(env.tabTitles.get(7), "Extainium");
});
