// The Add preview after its Allow access looked the input up again
// (ui-logic.js previewAfterLookup, options.js runPreview). Review F6: the chosen
// release file stays chosen, and a declined host stays asked for.

import { test } from "node:test";
import assert from "node:assert/strict";
import { previewAfterLookup } from "../src/ui-logic.js";

const github = (needsOrigins = []) => ({
  kind: "github", key: "o/r", owner: "o", repo: "r", needsOrigins,
  release: { tag: "v1", assets: [{ name: "first.crx", package: true }, { name: "notes.txt", package: false }, { name: "second.crx", package: true }] },
});
const CDN = "https://cdn.example.net/*";

test("after Allow access the file chosen before stays chosen while the release offers it", () => {
  const kept = { assetName: "second.crx", needs: [CDN] };
  assert.deepEqual(previewAfterLookup(github(), kept, true), { data: github(), assetName: "second.crx" });
});

test("a declined Allow access keeps asking for the hosts it asked for, with the chosen file", () => {
  const kept = { assetName: "second.crx", needs: [CDN] };
  const { data, assetName } = previewAfterLookup(github(), kept, false);
  assert.deepEqual([data.needsOrigins, assetName], [[CDN], "second.crx"]);
  assert.deepEqual(previewAfterLookup(github(["https://a.example.net/*"]), kept, false).data.needsOrigins, ["https://a.example.net/*", CDN]);
});

test("a chosen file the release no longer offers (or a non-package file) falls back to the first package file", () => {
  assert.equal(previewAfterLookup(github(), { assetName: "gone.crx", needs: [] }, true).assetName, "first.crx");
  assert.equal(previewAfterLookup(github(), { assetName: "notes.txt", needs: [] }, true).assetName, "first.crx");
  assert.equal(previewAfterLookup(github(), null, true).assetName, "first.crx");
  assert.equal(previewAfterLookup({ ...github(), release: null }, { assetName: "second.crx", needs: [] }, true).assetName, null);
});

test("a store preview has no file to choose", () => {
  const data = { kind: "source", key: "cws:x", needsOrigins: [], latest: null };
  assert.deepEqual(previewAfterLookup(data, null, true), { data, assetName: null });
});
