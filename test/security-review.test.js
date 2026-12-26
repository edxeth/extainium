// A build whose scan finds critical risk, or that VirusTotal flags, is handed to
// the browser only after the user confirmed that very CRX (manager.js
// reviewBuildNow). The confirmation counts for nothing else: not for another
// build of the same release, nor for access the user did not agree to.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import fc from "fast-check";
import { base64Encode, extensionIdFromSpki, packCrx3 } from "../src/lib/crx.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import * as manager from "../src/lib/manager.js";
import { newRecord } from "../src/lib/store.js";
import { resetRollbackMemoryStore, saveRollbackBuild } from "../src/lib/rollback.js";
import { updatesXml } from "../scripts/release-files.js";
import { popupSummary, resumeInstall, reviewText, rollbackReviewOf, runUpdateBatch, securityReviewOf } from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers } from "./helpers/fake-update.js";

const { checkVirusTotal, dismissSecurityReview, installRelease, installRollback, installUpdate, listRollbackBuilds, setVtApiKey, trackInstalled, trackedView } = manager;
Object.assign(manager.cleanupTiming, { retryMs: 1, settleMs: 1 });
const K = "o/r";
const sha256 = (bytes) => nodeCrypto.createHash("sha256").update(bytes).digest("hex");

const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
const ID = await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" })));

const WEBHOOK = 'fetch("https://discord.com/api/webhooks/1/a");'; // a critical finding on its own
function zipOf(js, { version = "2.0", permissions = ["storage"] } = {}) {
  const file = (name, text) => {
    const data = new TextEncoder().encode(text);
    return { name, method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data };
  };
  return buildZip([file("manifest.json", JSON.stringify({ manifest_version: 3, name: "Example", version, permissions })), file("bg.js", js)]);
}

// o/r, a .zip repo signed with its key, with its extension at version installed
// (null: not installed) holding "storage", and release v2.
function profile(zip, installed = "1.0") {
  const env = fakeChrome({ extensions: installed ? [{ id: ID, name: "Example", version: installed, enabled: true, installType: "normal", permissions: ["storage"], hostPermissions: [] }] : [] });
  env.store.schema = 2;
  env.store["key:" + K] = base64Encode(PKCS8);
  env.store["repo:" + K] = { ...newRecord("o", "r"), template: "x-{version}.zip", extensionId: ID, releases: [] };
  publish(env, zip);
  return env;
}
// Release v2 holds zip from now on.
function publish(env, zip) {
  env.store["repo:" + K].releases = [{ tag: "v2", publishedAt: "2026-01-01T00:00:00Z", prerelease: false, htmlUrl: "https://github.com/o/r",
    assets: [{ name: "x-2.zip", size: zip.length, digest: null, url: "https://github.com/o/r/releases/download/v2/x-2.zip" }] }];
  fakeGithub([{ tag: "v2", assets: [{ name: "x-2.zip", bytes: zip }] }]);
}
const record = (env) => env.store["repo:" + K];
const viewOf = async (key = K) => (await trackedView()).find((v) => v.key === key);
// The card's Install anyway on review.
const confirm = async (review, key = K) => resumeInstall(await viewOf(key), review, undefined, { installRelease, installRollback });

beforeEach(resetRollbackMemoryStore);

for (const [what, installed] of [["first install", null], ["update", "1.0"]]) {
  test(`a critical ${what} waits on the card, and Install anyway hands off that build`, async () => {
    const env = profile(zipOf(WEBHOOK), installed);
    const { securityReview } = await installRelease(K);
    assert.equal(env.handedOff.length, 0);
    assert.deepEqual(await listRollbackBuilds(K), [], "a build that was not handed off is not cached");
    const shown = securityReviewOf(await viewOf());
    assert.deepEqual(shown, securityReview);
    assert.equal(shown.findings[0].severity, "critical");
    assert.match(reviewText(shown), /critical/);
    assert.equal((await confirm(shown)).securityReview, undefined);
    assert.deepEqual(env.handedOff.map(sha256), [securityReview.crxHash]);
    assert.equal(record(env).securityReview, null);
  });
}

test("Update all counts a critical update as held, and the popup lists it for attention instead of as an update", async () => {
  const env = profile(zipOf(WEBHOOK));
  const cardAct = (key, fn) => fn(() => {});
  assert.deepEqual(await runUpdateBatch([K], "linux", { cardAct, installUpdate, handOffState: manager.handOffState }), { skipped: 0, held: 1, promptStopped: false });
  assert.equal(env.handedOff.length, 0);
  const { updates, attention } = popupSummary(await trackedView());
  assert.deepEqual([updates.length, attention.length], [0, 1]);
});

test("Cancel forgets the review; the next install asks again and keeps an earlier failure", async () => {
  const env = profile(zipOf(WEBHOOK));
  const failure = { at: 1, version: "2.0", message: "download failed" };
  record(env).installError = failure;
  await installRelease(K);
  await dismissSecurityReview(K);
  assert.equal(securityReviewOf(await viewOf()), null);
  assert.ok((await installRelease(K)).securityReview);
  assert.deepEqual(record(env).installError, failure);
  assert.equal(env.handedOff.length, 0);
});

test("a confirmation does not cover access the user has not seen", async () => {
  const env = profile(zipOf(WEBHOOK, { permissions: ["storage", "history"] }), null);
  const { securityReview } = await installRelease(K); // a first install: the browser lists the access
  env.extensions.push({ id: ID, name: "Example", version: "1.0", enabled: true, installType: "normal", permissions: ["storage"], hostPermissions: [] });
  const res = await installRelease(K, "v2", undefined, { acceptSecurityRisk: securityReview });
  assert.deepEqual(res.accessReview.permissions, ["history"]);
  assert.equal(env.handedOff.length, 0);
});

test("access and scan are asked one after the other and both answers count for that build; a rebuild is asked about from the start", async () => {
  const wider = { permissions: ["storage", "history"] };
  const env = profile(zipOf(WEBHOOK, wider));
  const { accessReview } = await installRelease(K);
  const { securityReview } = await confirm(accessReview);
  assert.equal(record(env).accessReview, null, "the card asks one question at a time");
  assert.deepEqual(securityReview.acceptedAccess.permissions, ["history"]);
  publish(env, zipOf(WEBHOOK + "// rebuilt", wider));
  assert.ok((await confirm(securityReview)).accessReview);
  assert.equal(record(env).securityReview, null);
  publish(env, zipOf(WEBHOOK, wider));
  await confirm(securityReview);
  assert.deepEqual(env.handedOff.map(sha256), [securityReview.crxHash]);
});

test("a self-hosted critical update is held, and a rebuild of the same version is asked about again", async () => {
  const url = "https://example.org/ext/update.xml";
  const codebase = "https://example.org/ext/x.crx";
  const env = fakeChrome({ extensions: [{ id: ID, version: "1.0", name: "Example", enabled: true, installType: "normal", updateUrl: url, permissions: ["storage"], hostPermissions: [] }] });
  env.store.schema = 2;
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  const serve = async (js) => {
    const crx = await packCrx3(zipOf(js), PKCS8);
    fakeUpdateServers({ files: { [url]: updatesXml({ appid: ID, version: "2.0", codebase }), [codebase]: crx } });
    return sha256(crx);
  };
  const first = await serve(WEBHOOK);
  const key = await trackInstalled(ID);
  const { securityReview } = await installRelease(key);
  assert.equal(securityReview.crxHash, first);
  assert.deepEqual(securityReviewOf(await viewOf(key)), securityReview);
  const second = await serve(WEBHOOK + "// rebuilt");
  const again = (await confirm(securityReview, key)).securityReview;
  assert.equal(again.crxHash, second);
  assert.equal(env.handedOff.length, 0);
  await confirm(again, key);
  assert.deepEqual(env.handedOff.map(sha256), [second]);
});

for (const installed of ["1.0", null]) {
  test(`a critical cached build is scanned and held as well (${installed ? "installed" : "uninstalled first"}), apart from the release's own review`, async () => {
    const env = profile(zipOf(WEBHOOK + "// release"), installed);
    const ofRelease = (await installRelease(K)).securityReview;
    const cached = await packCrx3(zipOf(WEBHOOK + "// cached"), PKCS8);
    const { id } = await saveRollbackBuild({ repoKey: K, extensionId: ID, version: "2.0", tag: "v2", crxHash: sha256(cached), bytes: cached });
    const ofRollback = (await installRollback(K, id)).securityReview;
    assert.equal(env.handedOff.length, 0);
    assert.deepEqual(record(env).securityReview, ofRelease);
    const shown = rollbackReviewOf(await viewOf(), ofRollback, await listRollbackBuilds(K));
    assert.ok(shown, "the card shows it");
    assert.ok((await installRollback(K, id, undefined, { acceptSecurityRisk: ofRelease })).securityReview, "the release's confirmation is for another CRX");
    await confirm(shown);
    assert.deepEqual(env.handedOff.map(sha256), [sha256(cached)]);
  });
}

test("a build VirusTotal flags needs a confirmation to install again, also without a finding of the scan", async () => {
  const env = profile(zipOf("// clean"));
  await installRelease(K);
  env.install(ID, "2.0");
  await manager.handleExtensionInstalled({ id: ID, version: "2.0", name: "Example", enabled: true });
  await setVtApiKey("key");
  const next = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).startsWith("https://www.virustotal.com/")
    ? Response.json({ data: { attributes: { last_analysis_stats: { malicious: 3, suspicious: 0, harmless: 60, undetected: 5 } } } }) : next(url, init));
  await checkVirusTotal(K, sha256(env.handedOff[0]));
  const { securityReview } = await installRelease(K);
  assert.equal(env.handedOff.length, 1);
  assert.match(reviewText(securityReview), /VirusTotal: 3 /);
  assert.doesNotMatch(reviewText(securityReview), /critical/);
});

// Requirement: a critical build is handed off only in answer to a confirmation of that very CRX,
// and new access only after a review that showed it, whatever is published in between and
// whichever earlier review the user answers.
test("property: no critical build and no new access is handed off without the user's agreement to it", async () => {
  const builds = [];
  for (const js of ["// clean", WEBHOOK]) {
    for (const extra of [[], ["history"], ["downloads"]]) {
      const zip = zipOf(js, { permissions: ["storage", ...extra] });
      builds.push({ zip, critical: js === WEBHOOK, extra, hash: sha256(await packCrx3(zip, PKCS8)) });
    }
  }
  const command = fc.oneof(
    { weight: 3, arbitrary: fc.record({ op: fc.constant("publish"), n: fc.nat(builds.length - 1) }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant("install") }) },
    { weight: 4, arbitrary: fc.record({ op: fc.constant("agree"), back: fc.nat(2) }) },
  );
  let held = 0;
  let confirmed = 0;
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 2, maxLength: 10 }), async (commands) => {
    const env = profile(builds[4].zip);
    const reviews = []; // every review shown so far
    const agreedAccess = new Set();
    for (const c of [{ op: "install" }, ...commands]) {
      if (c.op === "publish") {
        publish(env, builds[c.n].zip);
        continue;
      }
      const before = env.handedOff.length;
      const review = c.op === "agree" ? reviews.at(-1 - c.back) : null;
      if (c.op === "agree" && !review) continue;
      if (review && !review.crxHash) for (const p of review.permissions) agreedAccess.add(p);
      const res = review ? await confirm(review) : await installRelease(K);
      const shown = res.securityReview || res.accessReview;
      if (shown) {
        reviews.push(shown);
        held++;
      }
      assert.equal(env.handedOff.length, before + (shown ? 0 : 1));
      if (shown) continue;
      const build = builds.find((b) => b.hash === sha256(env.handedOff.at(-1)));
      if (build.critical) {
        assert.equal(review?.crxHash, build.hash);
        confirmed++;
      }
      for (const p of build.extra) assert.ok(agreedAccess.has(p), p);
    }
  }));
  assert.ok(held && confirmed, "both outcomes were reached");
});
