// The Add flow of a custom source (custom:<https URL>): previewAdd's answer, the
// preview's title and file choice (ui-logic.js), then addRepo with that choice.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { previewAfterLookup, previewChoice, previewTitle } from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fixtureBytes, fixtureText, fakeUpdateServers } from "./helpers/fake-update.js";

const { addRepo, previewAdd, trackedView } = manager;
const CRX = fixtureBytes("signed-rsa.crx");
const CRX_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

const DIRECT = "https://builds.example.com/addon-latest.crx";
const FEED = "https://builds.example.com/latest.json";
const BUILDS = "https://builds.example.com/*";
const CDN = "https://cdn.example.net/*";
const crx = () => new Response(CRX, { headers: { etag: '"build-7"', "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" } });
const feed = (url) => () => Response.json({ version: "1.0", url, published_at: "2026-12-01T10:00:00Z" });

function profile(...granted) {
  const env = fakeChrome();
  env.store.schema = 2;
  for (const o of granted) env.granted.add(o);
  fakeGithub([]);
  return env;
}
const records = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:"));

for (const [mode, url, files, file, tag] of [
  ["direct", DIRECT, { [DIRECT]: crx }, "addon-latest.crx", "build-7"],
  ["JSON", FEED, { [FEED]: feed("https://builds.example.com/addon-1.0.crx"), "https://builds.example.com/addon-1.0.crx": crx }, "addon-1.0.crx", "1.0"],
]) {
  test(`a ${mode} custom source shows its host, release and file, and Add follows that file`, async () => {
    const env = profile(BUILDS);
    fakeUpdateServers({ files });
    const { data, assetName } = previewAfterLookup(await previewAdd(`custom:${url}`), null, true);
    assert.equal(previewTitle(data), "builds.example.com");
    assert.deepEqual([data.needsOrigins, data.release.tag, assetName], [[], tag, file]);
    assert.deepEqual(records(env), [], "a preview tracks nothing");
    const choice = previewChoice(data, assetName);
    assert.deepEqual(choice, { name: file, tag });
    await addRepo(`custom:${url}`, choice);
    const [view] = await trackedView();
    assert.deepEqual([view.source, view.latest.asset.name, view.record.extensionId], ["customUrl", file, CRX_ID]);
  });

  test(`a ${mode} custom source that redirects asks for the destination, again after a decline, and is found once allowed`, async () => {
    const env = profile(BUILDS);
    const moved = url.replace("builds.example.com", "cdn.example.net");
    const { [url]: answer, ...rest } = files;
    fakeUpdateServers({ files: { ...rest, [moved]: answer }, redirects: { [url]: moved } });
    const first = await previewAdd(`custom:${url}`);
    assert.deepEqual([first.kind, first.needsOrigins, first.release], ["customUrl", [CDN], null]);
    const kept = { assetName: null, needs: first.needsOrigins };
    const declined = previewAfterLookup(await previewAdd(`custom:${url}`), kept, false);
    assert.deepEqual([declined.data.needsOrigins, declined.assetName], [[CDN], null]);
    assert.deepEqual(records(env), []);
    env.granted.add(CDN);
    const allowed = previewAfterLookup(await previewAdd(`custom:${url}`), kept, true);
    assert.deepEqual([allowed.data.needsOrigins, allowed.assetName], [[], file]);
    await addRepo(`custom:${url}`, previewChoice(allowed.data, allowed.assetName));
    assert.equal(records(env).length, 1);
  });
}

test("a JSON source's file on another host: Add names that host and tracks nothing until it is allowed", async () => {
  const env = profile(BUILDS);
  const file = "https://cdn.example.net/addon-1.0.crx";
  fakeUpdateServers({ files: { [FEED]: feed(file), [file]: crx } });
  const { data, assetName } = previewAfterLookup(await previewAdd(`custom:${FEED}`), null, true);
  const choice = previewChoice(data, assetName);
  await assert.rejects(addRepo(`custom:${FEED}`, choice), (e) => assert.deepEqual(e.neededOrigins, [CDN]) ?? true);
  assert.deepEqual(records(env), []);
  env.granted.add(CDN);
  await addRepo(`custom:${FEED}`, choice);
  assert.equal(records(env).length, 1);
});

test("a custom source whose host is not allowed yet is not contacted", async () => {
  profile();
  const log = fakeUpdateServers({ files: { [DIRECT]: crx } });
  const data = await previewAdd(`custom:${DIRECT}`);
  assert.deepEqual([data.needsOrigins, data.release, log.requests], [[BUILDS], null, []]);
});

// Only a missing permission becomes a question; any other failure reaches the caller.
test("property: a custom lookup's HTTP error rejects with its status, in both modes, and tracks nothing", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 400, max: 599 }), fc.constantFrom(DIRECT, FEED), async (status, url) => {
    const env = profile(BUILDS);
    fakeUpdateServers({ files: { [url]: () => new Response("no", { status }) } });
    await assert.rejects(previewAdd(`custom:${url}`), (e) => assert.deepEqual([e.status, e.neededOrigins], [status, []]) ?? true);
    assert.deepEqual(records(env), []);
  }), { numRuns: 50 });
});
