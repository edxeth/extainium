import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshStoreTab, refreshStoreTabs } from "../src/store-discovery.js";
const listing = "https://chromewebstore.google.com/detail/bdiifdefkgmcblbcghdlonllpjhhjgof";

test("a store tab gets a discovery badge; other tabs inherit the update count", async () => {
  let url = listing;
  const badges = new Map(); const titles = new Map();
  const globalCount = "3";
  globalThis.chrome = {
    tabs: { get: async (id) => ({ id, url }), query: async () => [{ id: 7 }] },
    action: {
      setBadgeText: async ({ tabId, text }) => { assert.equal(tabId, 7); badges.set(tabId, text === null ? globalCount : text); },
      setTitle: async ({ tabId, title }) => titles.set(tabId, title),
    },
  };
  await refreshStoreTabs();
  assert.equal(badges.get(7), "+");
  assert.match(titles.get(7), /Add this extension/);
  url = "https://example.test";
  await refreshStoreTab(7);
  assert.equal(badges.get(7), "3");
  assert.equal(titles.get(7), "Extainium");
  url = undefined; // revoked host grant
  await refreshStoreTab(7);
  assert.equal(badges.get(7), "3");
  chrome.tabs.get = async () => { throw new Error("No tab"); };
  await assert.doesNotReject(refreshStoreTab(7));
});

test("queued navigation reads the latest URL rather than a stale event payload", async () => {
  let release; let calls = 0; let url = listing;
  const badges = [];
  globalThis.chrome = {
    tabs: { get: async () => { if (++calls === 1) await new Promise((r) => { release = r; }); return { url }; } },
    action: { setBadgeText: async ({ text }) => badges.push(text), setTitle: async () => {} },
  };
  const first = refreshStoreTab(8);
  await new Promise((r) => setImmediate(r));
  url = "https://example.test";
  const second = refreshStoreTab(8);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(badges, [null, null]);
});
