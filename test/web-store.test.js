import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { storeListing, storeOptionsUrl, syncStoreButton, STORE_ORIGINS } from "../src/web-store.js";

const id = "bdiifdefkgmcblbcghdlonllpjhhjgof";
test("store handoff accepts listings and strips page-controlled parameters", () => {
  assert.equal(storeListing(`https://chromewebstore.google.com/detail/kiss-translator/${id}?hl=en#anything`), `https://chromewebstore.google.com/detail/${id}`);
  for (const input of [null, id, "https://chromewebstore.google.com/", `http://chromewebstore.google.com/detail/${id}`, `https://chromewebstore.google.com.evil.test/detail/${id}`, `https://evil.test/detail/${id}`, "javascript:alert(1)"]) {
    assert.equal(storeListing(input), null, String(input));
  }
});

test("opens an extension-owned form URL and rejects arbitrary input", () => {
  globalThis.chrome = { runtime: { getURL: (path) => `chrome-extension://test/${path}` } };
  const target = new URL(storeOptionsUrl(`https://chromewebstore.google.com/detail/${id}`));
  assert.equal(target.pathname, "/options.html");
  assert.equal(target.searchParams.get("store"), `https://chromewebstore.google.com/detail/${id}`);
  assert.throws(() => storeOptionsUrl("https://evil.test"));
});

test("optional script registration follows permission and survives repeated sync", async () => {
  let allowed = false;
  let scripts = [];
  globalThis.chrome = {
    permissions: { contains: async (p) => p.origins ? allowed : true },
    scripting: {
      getRegisteredContentScripts: async () => scripts,
      registerContentScripts: async (next) => { assert.equal(scripts.length, 0); scripts = next; },
      unregisterContentScripts: async () => { scripts = []; },
    },
  };
  await syncStoreButton();
  assert.equal(scripts.length, 0);
  allowed = true;
  await syncStoreButton();
  await syncStoreButton();
  assert.deepEqual(scripts[0].matches, STORE_ORIGINS);
  assert.deepEqual(scripts[0].js, ["web-store-content.js"]);
  allowed = false;
  await syncStoreButton();
  assert.equal(scripts.length, 0);
});

test("page button follows store navigation and hands off without a page-controlled URL", async () => {
  let refresh;
  let click;
  let message;
  const button = {
    isConnected: false, style: {},
    addEventListener: (_, fn) => { click = fn; },
    remove() { this.isConnected = false; },
  };
  const location = { href: `https://chromewebstore.google.com/detail/kiss-translator/${id}` };
  runInNewContext(readFileSync(new URL("../src/web-store-content.js", import.meta.url), "utf8"), {
    URL, location,
    document: { createElement: () => button, body: { append: () => { button.isConnected = true; } } },
    MutationObserver: class { constructor(fn) { refresh = fn; } observe() {} },
    window: { addEventListener() {} },
    chrome: { runtime: { sendMessage: async (msg) => { message = msg; return { ok: true }; } } },
  });
  assert.equal(button.isConnected, true);
  await click();
  assert.equal(message.type, "open-store-listing");
  assert.deepEqual(Object.keys(message), ["type"]);
  location.href = "https://chromewebstore.google.com/category/extensions";
  refresh();
  assert.equal(button.isConnected, false);
  location.href = `https://chromewebstore.google.com/detail/${id}`;
  refresh();
  assert.equal(button.isConnected, true);
  assert.equal(button.textContent, "Add to Extainium");
});

test("Edge listings hand off their Edge ID, never a Chrome store ID", () => {
  assert.equal(storeListing(`https://microsoftedge.microsoft.com/addons/detail/example/${id}?hl=en`), `https://microsoftedge.microsoft.com/addons/detail/${id}`);
  assert.equal(storeListing(`https://microsoftedge.microsoft.com.evil.test/addons/detail/${id}`), null);
  assert.equal(storeListing("https://microsoftedge.microsoft.com/addons/"), null);
});
