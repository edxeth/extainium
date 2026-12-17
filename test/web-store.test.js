import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  githubListing, pageListing, pageOptionsUrl, storeListing, syncStoreButton, GITHUB_ORIGIN, PAGE_SCRIPT_MATCHES,
} from "../src/web-store.js";

const id = "bdiifdefkgmcblbcghdlonllpjhhjgof";
test("store handoff accepts listings, keeps the display slug and strips page-controlled parameters", () => {
  assert.equal(storeListing(`https://chromewebstore.google.com/detail/kiss-translator/${id}?hl=en#anything`), `https://chromewebstore.google.com/detail/kiss-translator/${id}`);
  assert.equal(storeListing(`https://chromewebstore.google.com/detail/${id}`), `https://chromewebstore.google.com/detail/${id}`);
  for (const input of [null, id, "https://chromewebstore.google.com/", `http://chromewebstore.google.com/detail/${id}`, `https://chromewebstore.google.com.evil.test/detail/${id}`, `https://evil.test/detail/${id}`, "javascript:alert(1)"]) {
    assert.equal(storeListing(input), null, String(input));
  }
});

test("GitHub repository pages are detected and canonicalised", () => {
  assert.equal(githubListing("https://github.com/gorhill/uBlock/"), "https://github.com/gorhill/uBlock");
  assert.equal(githubListing("https://github.com/gorhill/uBlock/releases/tag/1.77.0?x=1"), "https://github.com/gorhill/uBlock");
  assert.equal(githubListing("https://github.com/gorhill/uBlock.git"), "https://github.com/gorhill/uBlock");
  for (const input of [
    null, "https://github.com/gorhill", "https://github.com/settings/profile", "https://github.com/gorhill/uBlock/issues",
    "https://github.com.evil.test/o/r", "https://gitlab.com/o/r", "javascript:alert(1)",
  ]) {
    assert.equal(githubListing(input), null, String(input));
  }
  const store = `https://chromewebstore.google.com/detail/${id}`;
  assert.equal(pageListing(store), store);
  assert.equal(pageListing("https://github.com/o/r/releases"), "https://github.com/o/r");
  assert.equal(pageListing("https://evil.test"), null);
});

test("opens an extension-owned form URL and rejects arbitrary input", () => {
  globalThis.chrome = { runtime: { getURL: (path) => `chrome-extension://test/${path}` } };
  const target = new URL(pageOptionsUrl(`https://chromewebstore.google.com/detail/${id}`));
  assert.equal(target.pathname, "/options.html");
  assert.equal(target.searchParams.get("add"), `https://chromewebstore.google.com/detail/${id}`);
  const manual = new URL(pageOptionsUrl(`https://github.com/o/r`, { auto: false }));
  assert.equal(manual.searchParams.get("store"), "https://github.com/o/r");
  assert.throws(() => pageOptionsUrl("https://evil.test"));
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
  assert.deepEqual(scripts[0].matches, PAGE_SCRIPT_MATCHES);
  assert.equal(scripts[0].matches.includes(GITHUB_ORIGIN), true);
  assert.deepEqual(scripts[0].js, ["web-store-content.js"]);
  allowed = false;
  await syncStoreButton();
  assert.equal(scripts.length, 0);
});

test("page button follows store and GitHub navigation and hands off without a page-controlled URL", async () => {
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
  location.href = "https://github.com/gorhill/uBlock/releases";
  refresh();
  assert.equal(button.isConnected, true);
  assert.equal(button.textContent, "Add to Extainium");
  await click();
  assert.equal(message.type, "open-store-listing");
  location.href = "https://github.com/gorhill/uBlock/issues";
  refresh();
  assert.equal(button.isConnected, false);
  location.href = "https://github.com/settings/profile";
  refresh();
  assert.equal(button.isConnected, false);
});

test("Edge listings hand off their Edge ID, never a Chrome store ID", () => {
  assert.equal(storeListing(`https://microsoftedge.microsoft.com/addons/detail/example/${id}?hl=en`), `https://microsoftedge.microsoft.com/addons/detail/example/${id}`);
  assert.equal(storeListing(`https://microsoftedge.microsoft.com/addons/detail/${id}`), `https://microsoftedge.microsoft.com/addons/detail/${id}`);
  assert.equal(storeListing(`https://microsoftedge.microsoft.com.evil.test/addons/detail/${id}`), null);
  assert.equal(storeListing("https://microsoftedge.microsoft.com/addons/"), null);
});

test("pageListing and the content script agree on supported and reserved URLs", () => {
  const script = readFileSync(new URL("../src/web-store-content.js", import.meta.url), "utf8");
  const contentDetects = (href) => {
    const button = { isConnected: false, style: {}, addEventListener() {}, remove() { this.isConnected = false; } };
    runInNewContext(script, {
      URL, location: { href },
      document: { createElement: () => button, body: { append: () => { button.isConnected = true; } } },
      MutationObserver: class { observe() {} },
      window: { addEventListener() {} },
      chrome: { runtime: { sendMessage: async () => ({ ok: true }) } },
    });
    return button.isConnected;
  };
  const cases = [
    [`https://chromewebstore.google.com/detail/kiss-translator/${id}`, true],
    [`https://chromewebstore.google.com/detail/${id}/reviews`, true],
    [`https://microsoftedge.microsoft.com/addons/detail/example/${id}`, true],
    ["https://github.com/gorhill/uBlock", true],
    ["https://github.com/gorhill/uBlock.git", true],
    ["https://github.com/gorhill/uBlock/releases", true],
    ["https://github.com/gorhill/uBlock/releases/tag/1.77.0?x=1", true],
    ["https://github.com/gorhill/uBlock?tab=readme", true],
    ["https://github.com/gorhill/uBlock/issues", false],
    ["https://github.com/gorhill/uBlock/tree/main", false],
    ["https://github.com/gorhill", false],
    ["https://github.com/settings/profile", false],
    ["https://github.com/marketplace/featured", false],
    ["https://github.com/orgs/example", false],
    ["https://github.com/features/copilot", false],
    ["https://github.com/topics/extensions", false],
    ["https://github.com/notifications", false],
    ["https://github.com.evil.test/o/r", false],
    ["https://gitlab.com/o/r", false],
    ["https://chromewebstore.google.com/category/extensions", false],
    ["https://chromewebstore.google.com.evil.test/detail/name/${id}", false],
    ["javascript:alert(1)", false],
  ];
  for (const [url, expected] of cases) {
    assert.equal(pageListing(url) !== null, expected, `pageListing ${url}`);
    assert.equal(contentDetects(url), expected, `content script ${url}`);
  }
});
