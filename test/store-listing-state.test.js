import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { storeListingState, storeTargetUrl } from "../src/store-listing-state.js";
import { listingPresentation } from "../src/ui-logic.js";
const id = "bdiifdefkgmcblbcghdlonllpjhhjgof";
const url = `https://chromewebstore.google.com/detail/kiss/${id}?hl=en`;

test("listing actions distinguish managed, installed and absent IDs", async () => {
  const env = fakeChrome();
  chrome.runtime.getURL = (path) => `chrome-extension://${env.runtimeId}/${path}`;
  assert.equal((await storeListingState(url)).label, "Add to Extainium");
  env.install(id, "2.2.8");
  assert.equal((await storeListingState(url)).label, "Track this extension");
  env.store["repo:owner/name"] = { source: "github", owner: "owner", repo: "name", extensionId: id };
  const state = await storeListingState(url);
  assert.equal(state.trackedKey, "owner/name");
  assert.equal(state.label, "Open in Extainium");
  assert.equal(state.badge, "✓");
  assert.match(storeTargetUrl(state), /tracked=owner%2Fname$/);
  const other = await storeListingState(`https://microsoftedge.microsoft.com/addons/detail/other/${"a".repeat(32)}`);
  assert.equal(other.trackedKey, null);
  assert.match(storeTargetUrl(other), /\?store=https/);
  assert.equal(await storeListingState("https://example.com"), null);
  assert.deepEqual(listingPresentation(true, false), { label: "Open in Extainium", badge: "✓" });
});
