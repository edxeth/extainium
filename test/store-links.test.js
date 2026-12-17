// The card link of store and update-URL records (review #4): an Edge Add-ons
// record links its store page, so it is labelled Store page and its facts show
// the record's update URL; CWS and self-hosted records keep their labels.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { storeLinks } from "../src/ui-logic.js";

const ID = "a".repeat(32);
const HOSTED = "https://example.org/updates.xml";
const view = (source, updateUrl, sourceUrl) => ({ source, record: { source, id: ID, updateUrl }, sourceUrl });

test("an Edge Add-ons record links its Store page and shows the Edge update URL", () => {
  const v = view("updateUrl", EDGE_UPDATE_URL, `https://microsoftedge.microsoft.com/addons/detail/${ID}`);
  assert.deepEqual(storeLinks(v), { label: "Store page", updateUrl: EDGE_UPDATE_URL });
});

test("a self-hosted record links its update feed and shows its update URL", () => {
  assert.deepEqual(storeLinks(view("updateUrl", HOSTED, HOSTED)), { label: "Update feed", updateUrl: HOSTED });
});

test("a Chrome Web Store record links its Store page and shows no update URL", () => {
  const v = view("cws", undefined, `https://chromewebstore.google.com/detail/${ID}`);
  assert.deepEqual(storeLinks(v), { label: "Store page", updateUrl: null });
});
