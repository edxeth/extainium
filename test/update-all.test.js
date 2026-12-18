// The popup's Update all and row Update (src/popup.js, src/options.js
// runUpdateAll): the hand-over of the popup's request to the Extensions tab,
// the update that runs only while it is still offered, and a hand-off whose
// page went away after the browser started its download (review
// popup-update-20261217-165102 F1, F2, F3).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runUpdateBatch } from "../src/ui-logic.js";
import * as manager from "../src/lib/manager.js";
import { newRecord } from "../src/lib/store.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";

const { NO_DOWNLOAD_ID_MS, UPDATE_REQUEST_MAX_AGE_MS, handleExtensionInstalled, installRelease, installUpdate, requestUpdates,
  sweepDownloads, takeUpdateRequest, trackedView } = manager;
const FIXTURES = new URL("./fixtures/", import.meta.url);
const CRX = new Uint8Array(readFileSync(new URL("signed-rsa.crx", FIXTURES)));
const ID = JSON.parse(readFileSync(new URL("crx-fixtures.json", FIXTURES), "utf8"))["signed-rsa.crx"];
const K = "o/r";

// Tracks o/r, linked to installed extension ID at 0.1, with release v9 (the signed fixture CRX).
function profile() {
  const env = fakeChrome({ extensions: [{ id: ID, name: "Fixture", version: "0.1", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.store["repo:" + K] = {
    ...newRecord("o", "r"), template: "x-{version}.crx", extensionId: ID,
    releases: [{ tag: "v9", publishedAt: "2026-01-01T00:00:00Z", prerelease: false, htmlUrl: "https://github.com/o/r",
      assets: [{ name: "x-9.crx", size: CRX.length, digest: null, url: "https://github.com/o/r/releases/download/v9/x-9.crx" }] }],
  };
  fakeGithub([{ tag: "v9", assets: [{ name: "x-9.crx", bytes: CRX }] }]);
  return env;
}
// A hand-off that waits for a download that never ends fails the test instead of blocking the suite.
const T = { timeout: 20000 };
const entries = (env) => Object.entries(env.store).filter(([k]) => k.startsWith("install:")).map(([, v]) => v);

// ---- F1: only Extainium's own popup click starts a queue in the tab ----

// Requirement: the tab runs only a request the popup stored for it (a fragment
// another extension crafts carries no keys), once, and not after it expired.
test("an update request is taken once, only with its token and before it expires", T, async () => {
  const env = profile();
  const t0 = Date.now();
  const token = await requestUpdates([K, "cws:x"], t0);
  assert.ok(!JSON.stringify(env.store).includes(token), "kept out of chrome.storage.local");
  assert.equal(await takeUpdateRequest("o/r", t0), null, "a crafted fragment holds no request");
  assert.equal(await takeUpdateRequest("", t0), null);
  assert.deepEqual(await takeUpdateRequest(token, t0 + 1000), [K, "cws:x"]);
  assert.equal(await takeUpdateRequest(token, t0 + 1000), null, "used once");
  const late = await requestUpdates([K], t0);
  assert.equal(await takeUpdateRequest(late, t0 + UPDATE_REQUEST_MAX_AGE_MS + 1), null, "expired");
  assert.deepEqual(env.session, {}, "an expired request is dropped");
  const older = await requestUpdates([K], t0);
  const newer = await requestUpdates(["a/b"], t0);
  assert.equal(await takeUpdateRequest(older, t0), null, "a newer popup click replaces an older request");
  assert.deepEqual(await takeUpdateRequest(newer, t0), ["a/b"]);
});

// ---- F2: an update runs only while it is still offered, decided under the operation lock ----

for (const clearing of [true, false]) {
  test(`Android Update all stops when storage fails while ${clearing ? "clearing" : "saving"} a failure after download starts`, T, async () => {
    const env = profile();
    if (clearing) env.store["repo:" + K].installError = { at: 1, message: "previous", version: "1" };
    let failedId = false;
    env.hooks.beforeSet = (changes) => {
      const entry = Object.entries(changes).find(([key]) => key.startsWith("install:"))?.[1];
      if (!clearing && entry?.downloadId != null && !failedId) {
        failedId = true;
        throw new Error("cannot save download ID");
      }
      const repo = changes["repo:" + K];
      if (repo && env.handedOff.length && (clearing ? !repo.installError : repo.installError)) {
        throw new Error("cannot save failure state");
      }
    };
    const started = [];
    const result = await runUpdateBatch([K, "next"], "android", {
      async cardAct(key, act) {
        started.push(key);
        if (key === K) await assert.rejects(act(), (e) => {
          assert.match(e.message, /cannot save failure state/);
          if (!clearing) assert.match(e.message, /cannot save download ID/);
          assert.equal(e.handOffToken, entries(env)[0].token);
          return true;
        });
      },
      installUpdate, handOffState: manager.handOffState,
    });
    assert.equal(result.promptStopped, true);
    assert.deepEqual(started, [K]);
  });
}

// Requirement: two queues (tabs, or the popup row and a tab) that both saw the
// same update hand it to the browser once.
test("two concurrent updates of the same record hand it off once", T, async () => {
  const env = profile();
  assert.equal((await trackedView())[0].state, "update");
  const [a, b] = await Promise.all([installUpdate(K), installUpdate(K)]);
  assert.equal(env.handedOff.length, 1, "one hand-off");
  assert.deepEqual([a && a.version, b], ["1.0", null], "the second finds nothing to update");
  const [view] = await trackedView();
  assert.equal(view.state, "not-applied");
  assert.equal(a.token, entries(env)[0].token);
  assert.equal(await manager.handOffState(a.token), "pending");
});

// Requirement: a queued update skips a record whose latest build is already in
// the browser's hands, also from a page that went away before its download ended.
test("an update skips a record whose latest build is still being handed off by a page that went away", T, async () => {
  const env = profile();
  env.newDownloadState = "in_progress";
  const { promise: started, resolve } = Promise.withResolvers();
  env.onDownloadStarted = async () => resolve();
  installRelease(K); // its page goes away below; it never ends
  await started;
  while (!env.changedListeners.size) await new Promise((r) => setTimeout(r, 1));
  env.locks.abandon("extainium-op");
  assert.equal(await installUpdate(K), null);
  assert.equal(env.handedOff.length, 1);
});

test("an update of a record that offers none installs nothing", T, async () => {
  const env = profile();
  env.install(ID, "9.0");
  assert.equal(await installUpdate(K), null);
  assert.equal(await installUpdate("no/such"), null);
  assert.equal(env.handedOff.length, 0);
});

test("an interrupted download cannot prompt and does not pause Android Update all", T, async () => {
  const env = profile();
  env.newDownloadState = "interrupted";
  const started = [];
  await runUpdateBatch([K, "next"], "android", {
    async cardAct(key, act) {
      if (key === K) await assert.rejects(act(), { code: "DOWNLOAD_INTERRUPTED" });
      else await act();
    },
    installUpdate(key, progress) {
      started.push(key);
      return installUpdate(key, progress);
    },
    handOffState: manager.handOffState,
  });
  assert.deepEqual(started, [K, "next"]);
});

// ---- F3: a hand-off whose page went away after the browser started its download ----

// Requirement: the browser keeps a download its page started even when the page
// dies before it learns the download's ID; the sweep finds that download by
// its URL, so its copy is cleaned and the browser's install still counts.
test("a sweep adopts the download of a hand-off whose page went away before it stored the download ID", T, async () => {
  const env = profile();
  env.newDownloadState = "in_progress";
  const { promise: started, resolve } = Promise.withResolvers();
  env.onDownloadStarted = async (id) => { resolve(id); await new Promise(() => {}); }; // download() never returns
  installRelease(K);
  const downloadId = await started;
  env.locks.abandon("extainium-op");
  const [entry] = entries(env);
  assert.equal(entry.downloadId, null);
  await sweepDownloads(entry.at + NO_DOWNLOAD_ID_MS + 1);
  assert.equal(entries(env).length, 1, "kept");
  assert.equal(entries(env)[0].downloadId, downloadId, "linked to the browser's download");
  assert.deepEqual(env.cancelled, [], "the download is not cancelled");
  Object.assign(env.files.get(downloadId), { state: "complete", endTime: new Date().toISOString() });
  env.install(ID, "1.0", "Fixture");
  await handleExtensionInstalled({ id: ID, version: "1.0" });
  assert.equal(env.store["repo:" + K].installed && env.store["repo:" + K].installed.tag, "v9", "the install counts for o/r");
});
