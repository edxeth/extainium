// What the toolbar offers for a page (src/store-listing-state.js): the
// action's label and badge, from Extainium's records and the browser's
// installed extensions, never from anything the page says.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { listingAction, listingIdentityChanged } from "../src/store-listing-state.js";

const ID = "bdiifdefkgmcblbcghdlonllpjhhjgof";
const CWS = `https://chromewebstore.google.com/detail/some-name/${ID}`;
const EDGE = `https://microsoftedge.microsoft.com/addons/detail/${ID}`;
const OPEN = { label: "Open in Extainium", badge: "✓" };
const TRACK = { label: "Track this extension", badge: "+" };
const ADD = { label: "Add this extension to Extainium", badge: "+" };
const ADD_REPO = { label: "Add this repository to Extainium", badge: "+" };

test("unsupported pages and tabs without a visible URL get no action", async () => {
  fakeChrome();
  assert.equal(await listingAction("https://example.test/"), null);
  assert.equal(await listingAction("https://github.com/gorhill/uBlock/issues"), null);
  assert.equal(await listingAction(undefined), null);
});

test("repository pages keep their Add label and +", async () => {
  fakeChrome();
  assert.deepEqual(await listingAction("https://github.com/gorhill/uBlock/releases"), ADD_REPO);
  assert.deepEqual(await listingAction("https://codeberg.org/o/r"), ADD_REPO);
});

test("a listing of an extension neither tracked nor installed offers Add", async () => {
  fakeChrome();
  assert.deepEqual(await listingAction(CWS), ADD);
  assert.deepEqual(await listingAction(EDGE), ADD);
});

// Requirement: an installed but untracked extension's listing offers tracking it.
test("a listing of an installed, untracked extension offers Track", async () => {
  fakeChrome({ extensions: [{ id: ID, name: "X", version: "1.0", enabled: false }] });
  assert.deepEqual(await listingAction(CWS), TRACK);
  assert.deepEqual(await listingAction(EDGE), TRACK);
});

// Requirement: a store ID tracked by any source shows the checkmark, on either store's listing.
test("a listing whose ID any record tracks offers Open, across sources", async () => {
  const records = {
    cws: { source: "cws", id: ID, extensionId: ID },
    edge: { source: "updateUrl", id: ID, extensionId: ID, updateUrl: "https://edge.microsoft.com/x" },
    github: { owner: "o", repo: "r", extensionId: ID },
    gitlab: { source: "gitlab", host: "gitlab.com", path: "g/p", extensionId: ID },
  };
  const keys = { cws: `repo:cws:${ID}`, edge: `repo:url:${ID}`, github: "repo:o/r", gitlab: "repo:gitlab:gitlab.com/g/p" };
  for (const [kind, record] of Object.entries(records)) {
    const env = fakeChrome({ extensions: [{ id: ID, name: "X", version: "1.0" }] });
    env.store[keys[kind]] = record;
    assert.deepEqual(await listingAction(CWS), OPEN, `${kind} on the Chrome Web Store`);
    assert.deepEqual(await listingAction(EDGE), OPEN, `${kind} on Edge Add-ons`);
  }
});

test("a record of another ID or a repository without an extension ID does not count", async () => {
  const env = fakeChrome();
  env.store["repo:o/r"] = { owner: "o", repo: "r", extensionId: null };
  env.store["repo:cws:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] = { source: "cws", id: "a".repeat(32), extensionId: "a".repeat(32) };
  env.store[`key:${ID}`] = "not a record";
  assert.deepEqual(await listingAction(CWS), ADD);
});

test("an unexpected management failure is not taken for not installed", async () => {
  fakeChrome();
  chrome.management.get = async () => { throw new Error("boom"); };
  await assert.rejects(listingAction(CWS), /boom/);
});

// Requirement: tabs refresh when tracked identities change, not on a record's routine writes.
test("listingIdentityChanged: records added, removed or given another extension ID; not check results", () => {
  const rec = { source: "cws", id: ID, extensionId: ID, checkedAt: 1 };
  const key = `repo:cws:${ID}`;
  assert.equal(listingIdentityChanged({ [key]: { newValue: rec } }), true);
  assert.equal(listingIdentityChanged({ [key]: { oldValue: rec } }), true);
  assert.equal(listingIdentityChanged({ "repo:o/r": { oldValue: { owner: "o", repo: "r", extensionId: null }, newValue: { owner: "o", repo: "r", extensionId: ID } } }), true);
  assert.equal(listingIdentityChanged({ [key]: { oldValue: rec, newValue: { ...rec, checkedAt: 2, latest: { version: "2" } } } }), false);
  assert.equal(listingIdentityChanged({ settings: { newValue: {} }, [`key:o/r`]: { newValue: "k" }, "install:t": { newValue: {} } }), false);
  assert.equal(listingIdentityChanged({}), false);
});
