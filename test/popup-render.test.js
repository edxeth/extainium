import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { newRecord } from "../src/lib/store.js";

test("the popup does not call a successful check of an incomparable release a failed check", async () => {
  const id = "a".repeat(32);
  const env = fakeChrome({ extensions: [{ id, name: "Example", version: "5", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.store["repo:o/r"] = {
    ...newRecord("o", "r"), extensionId: id, template: "addon.crx", checkedAt: Date.now(),
    releases: [{ tag: "nightly", assets: [{ name: "addon.crx", digest: null, size: 9 }] }],
  };

  // Only the popup's first render: no subsequent tab, theme or extension changes.
  const event = { addListener() {} };
  chrome.storage.onChanged = event;
  chrome.tabs.onActivated = chrome.tabs.onUpdated = event;
  chrome.windows = { onFocusChanged: event };
  for (const name of ["onInstalled", "onUninstalled", "onEnabled", "onDisabled"]) chrome.management[name] = event;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.localStorage = { setItem() {} };
  const element = () => ({
    dataset: {}, addEventListener() {}, setAttribute() {},
    append(...children) { this.textContent = children.map((child) => typeof child === "string" ? child : child.textContent).join(""); },
  });
  const { promise: row, resolve } = Promise.withResolvers();
  const updates = { replaceChildren: (first) => resolve(first) };
  globalThis.document = {
    body: element(), documentElement: element(), createElement: element,
    getElementById: (id) => id === "updates" ? updates : element(),
  };
  await import("../src/popup.js");
  assert.match((await row).textContent, /Extainium can’t tell whether an update is available\./);
});
