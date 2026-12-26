// The Extensions list's sort orders and the "Broad site access" badge of the
// records trackedView returns.

import { test } from "node:test";
import assert from "node:assert/strict";
import { newSourceRecord } from "../src/lib/store.js";
import { trackedView } from "../src/lib/manager.js";
import { extensionHealth, filterAndSortView } from "../src/ui-logic.js";
import { fakeChrome } from "./helpers/fake-chrome.js";

const at = (day) => Date.parse(`${day}T00:00:00Z`);
const order = (view, sort) => filterAndSortView(view, { sort }).map((v) => v.title);

test("sort by updated: the publication date, else the first sighting, never the last check or the add", () => {
  const release = (title, publishedAt, record) => ({ title, state: "current", latest: { tag: "v1", release: { publishedAt } }, record });
  const view = [
    // Checked and added last, but nothing says when it was updated.
    { title: "Undated", state: "not-offered", latest: null, record: { checkedAt: at("2026-12-26"), addedAt: at("2026-12-26") } },
    release("Old release", "2026-03-01T00:00:00Z", { checkedAt: at("2026-12-26"), addedAt: at("2026-12-25") }),
    { title: "Store item", state: "current", latest: { version: "2.0" },
      record: { latestSeen: { version: "2.0", at: at("2026-06-01") }, checkedAt: at("2026-12-24"), addedAt: at("2026-01-01") } },
    release("New release", "2026-09-01T00:00:00Z", { checkedAt: at("2026-12-20"), addedAt: at("2026-01-01") }),
  ];
  assert.deepEqual(order(view, "updated"), ["New release", "Store item", "Old release", "Undated"]);
});

test("sort by status: a failed check of an up-to-date entry ranks with those that need attention", () => {
  const view = [
    { title: "A current", state: "current", record: { error: null } },
    // A to-do from the 0.1 migration, not a failed check.
    { title: "B conversion", state: "current", record: { error: "the pattern could not be converted to a file name template" } },
    { title: "C paused", state: "paused", record: { error: null } },
    { title: "D failed", state: "current", record: { error: "check o/r: HTTP 500" } },
    { title: "E not offered", state: "not-offered", record: { error: null } },
    { title: "F update", state: "update", record: { error: null } },
  ];
  assert.deepEqual(order(view, "status"), ["F update", "E not offered", "D failed", "C paused", "A current", "B conversion"]);
});

const ID = "abcdefghijklmnopabcdefghijklmnop";
const OTHER_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";

// The badge kinds of a store item whose record keeps broad access for
// version 1.0 of extension recordedId, while the browser reports installed
// ({ version, hostPermissions }, or null: not installed).
async function badges(installed, recordedId = ID) {
  const env = fakeChrome({ extensions: installed ? [{ id: ID, name: "Example", enabled: true, installType: "normal", permissions: [], ...installed }] : [] });
  env.store.schema = 2;
  env.store["repo:cws:" + ID] = {
    ...newSourceRecord("cws", ID),
    lastAccess: { extensionId: recordedId, version: "1.0", permissions: [], hosts: ["http://*/*", "https://*/*"], scripts: [] },
  };
  const [v] = await trackedView();
  assert.equal(v.key, "cws:" + ID);
  return extensionHealth(v).map((b) => b.kind);
}

test("broad site access: recorded access counts only for the installed ID and version", async () => {
  const narrow = ["https://example.com/*"];
  assert.deepEqual(await badges({ version: "1.0", hostPermissions: narrow }), ["broad"], "the recorded package runs");
  assert.deepEqual(await badges({ version: "2.0", hostPermissions: narrow }), [], "another version runs");
  assert.deepEqual(await badges({ version: "1.0", hostPermissions: narrow }, OTHER_ID), [], "recorded for another extension");
  assert.deepEqual(await badges(null), [], "not installed");
  assert.deepEqual(await badges({ version: "2.0", hostPermissions: ["<all_urls>"] }), ["broad"], "the browser reports it");
});
