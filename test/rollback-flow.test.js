// Rolling back to a cached CRX (manager.js installRollback and its continuation
// after an access review): Chromium refuses a version lower than the installed
// one (crx_installer.cc, CANT_DOWNGRADE_VERSION), so Extainium explains that
// instead of handing the build off; and Install anyway on a held rollback hands
// off the cached build the user picked, for every source.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { base64Encode, extensionIdFromSpki, packCrx3 } from "../src/lib/crx.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import { installRelease, installRollback, listRollbackBuilds, trackedView } from "../src/lib/manager.js";
import { resetRollbackMemoryStore, saveRollbackBuild } from "../src/lib/rollback.js";
import { newForgeRecord, newRecord, newSourceRecord, repoKey } from "../src/lib/store.js";
import { friendly } from "../src/friendly.js";
import { resumeInstall, rollbackBlocked, rollbackReviewOf } from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";

const T = { timeout: 20000 };
const zipOf = (manifest) => {
  const data = new TextEncoder().encode(JSON.stringify(manifest));
  return buildZip([{ name: "manifest.json", method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
};
const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
const ID = await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" })));
const manifestOf = (version, permissions = ["storage"]) => ({ manifest_version: 3, name: "Example", version, permissions });
const crxOf = (version, permissions) => packCrx3(zipOf(manifestOf(version, permissions)), PKCS8);
const sha256 = (bytes) => nodeCrypto.createHash("sha256").update(bytes).digest("hex");

const GITHUB = newRecord("o", "r");
const UPDATE_URL = "https://example.org/ext/update.xml";
const SOURCES = {
  GitHub: GITHUB,
  GitLab: newForgeRecord("gitlab", "gitlab.com", "group/project"),
  Forgejo: newForgeRecord("forgejo", "codeberg.org", "o/r"),
  "Chrome Web Store": newSourceRecord("cws", ID, { name: "Example" }),
  "self-hosted": newSourceRecord("updateUrl", ID, { name: "Example", updateUrl: UPDATE_URL }),
};

// The tracked record with its extension installed at version (null: not
// installed), holding only "storage". No server answers: a rollback needs none.
function profile(record, version) {
  const env = fakeChrome({ extensions: version ? [{ id: ID, name: "Example", version, enabled: true, installType: "normal", permissions: ["storage"], hostPermissions: [] }] : [] });
  env.store.schema = 2;
  const key = repoKey(record);
  env.store["repo:" + key] = { ...structuredClone(record), extensionId: ID };
  fakeGithub([]);
  return { env, key };
}
// Caches a build of record key; returns its cache ID.
async function cache(key, version, crx, cachedAt) {
  return (await saveRollbackBuild({ repoKey: key, extensionId: ID, version, tag: `v${version}`, crxHash: sha256(crx), bytes: crx, cachedAt })).id;
}
const viewOf = async (key) => (await trackedView()).find((v) => v.key === key);
const installs = { installRelease, installRollback };

beforeEach(resetRollbackMemoryStore);

test("a cached build of a lower version is refused before any review or hand-off, and the message says why", T, async () => {
  const { env, key } = profile(GITHUB, "1.10");
  // Asks for more access too: the user must not be asked to approve what cannot install.
  const id = await cache(key, "1.9", await crxOf("1.9", ["storage", "downloads"]));
  const error = await installRollback(key, id).then(() => null, (e) => e);
  assert.equal(env.handedOff.length, 0);
  assert.ok(error, "the rollback was not refused");
  assert.ok(!env.store["repo:" + key].accessReview);
  const { text } = friendly(error);
  assert.ok(text.includes("1.9") && text.includes("1.10") && /nothing was installed/.test(text), text);
});

// The card may offer a build that became a downgrade after it was drawn, or while its review waited.
test("accepting a review does not install a build that has become a lower version meanwhile", T, async () => {
  const { env, key } = profile(GITHUB, "1.0");
  const id = await cache(key, "2.0", await crxOf("2.0", ["storage", "downloads"]));
  const { accessReview } = await installRollback(key, id);
  env.install(ID, "3.0");
  await assert.rejects(installRollback(key, id, undefined, { acceptAccess: accessReview }), /lower than the installed/);
  assert.equal(env.handedOff.length, 0);
});

test("the same version, a higher one, and any version of an extension that is not installed roll back", T, async () => {
  for (const [installed, version] of [["2.0", "2.0"], ["2.0", "2.0.0.1"], [null, "1.0"]]) {
    const { env, key } = profile(GITHUB, installed);
    const crx = await crxOf(version);
    await installRollback(key, await cache(key, version, crx));
    assert.deepEqual(env.handedOff.map(sha256), [sha256(crx)], `${version} over ${installed}`);
  }
});

test("the card explains a cached build the browser would refuse, and offers the others", () => {
  const over = (version) => ({ record: { extensionId: ID }, ext: version && { id: ID, version } });
  const build = (version, extensionId = ID) => ({ id: "x", version, extensionId });
  const why = rollbackBlocked(over("1.10"), build("1.9"), "self");
  assert.ok(why && why.includes("1.9") && why.includes("1.10"), String(why));
  assert.match(why, /uninstall/i);
  // Uninstalling Extainium would delete the cache itself.
  assert.doesNotMatch(rollbackBlocked(over("1.10"), build("1.9"), ID), /uninstall/i);
  for (const [v, b] of [[over("1.10"), build("1.10")], [over("1.3"), build("1.03")], [over("1.10"), build("1.11")], [over(null), build("1.9")], [over("1.10"), build(null)]]) {
    assert.equal(rollbackBlocked(v, b, "self"), null, JSON.stringify([v.ext, b.version]));
  }
});

for (const [name, record] of Object.entries(SOURCES)) {
  test(`Install anyway on a held rollback hands off the picked cached build (${name})`, T, async () => {
    const { env, key } = profile(record, "1.0");
    const picked = await crxOf("2.0", ["storage", "downloads"]);
    const newer = await crxOf("3.0", ["storage", "downloads"]);
    const id = await cache(key, "2.0", picked, 1);
    await cache(key, "3.0", newer, 2);
    const { accessReview } = await installRollback(key, id);
    assert.equal(env.handedOff.length, 0);
    const review = rollbackReviewOf(await viewOf(key), accessReview, await listRollbackBuilds(key));
    assert.ok(review, "the card shows the review");
    assert.deepEqual([review.permissions, review.version], [["downloads"], "2.0"]);
    await resumeInstall(await viewOf(key), review, undefined, installs);
    assert.deepEqual(env.handedOff.map(sha256), [sha256(picked)]);
    assert.equal((await viewOf(key)).pendingInstall.version, "2.0");
  });
}

// The release under the same tag can hold another build than the cached one.
test("a held rollback leaves the release's own review alone, and each resumes its own build", T, async () => {
  const { env, key } = profile(GITHUB, "1.0");
  const release = zipOf(manifestOf("2.0", ["storage", "history"]));
  const r = env.store["repo:" + key];
  r.template = "x-{version}.zip";
  r.releases = [{ tag: "v2.0", publishedAt: "2026-01-01T00:00:00Z", prerelease: false, htmlUrl: "https://github.com/o/r",
    assets: [{ name: "x-2.0.zip", size: release.length, digest: null, url: "https://github.com/o/r/releases/download/v2.0/x-2.0.zip" }] }];
  env.store["key:" + key] = base64Encode(PKCS8);
  fakeGithub([{ tag: "v2.0", assets: [{ name: "x-2.0.zip", bytes: release }] }]);
  const ofRelease = (await installRelease(key)).accessReview;
  const cached = await crxOf("2.0", ["storage", "downloads"]);
  const ofRollback = (await installRollback(key, await cache(key, "2.0", cached))).accessReview;
  assert.deepEqual(env.store["repo:" + key].accessReview, ofRelease);
  await resumeInstall(await viewOf(key), ofRelease, undefined, installs);
  assert.equal(env.handedOff.length, 1);
  assert.notEqual(sha256(env.handedOff[0]), sha256(cached));
  await resumeInstall(await viewOf(key), ofRollback, undefined, installs);
  assert.equal(sha256(env.handedOff[1]), sha256(cached));
});

test("the card drops a rollback's review once it no longer fits the installed version or the cache", T, async () => {
  const { env, key } = profile(GITHUB, "1.0");
  const id = await cache(key, "2.0", await crxOf("2.0", ["storage", "downloads"]));
  const { accessReview } = await installRollback(key, id);
  const builds = await listRollbackBuilds(key);
  assert.ok(rollbackReviewOf(await viewOf(key), accessReview, builds));
  assert.equal(rollbackReviewOf(await viewOf(key), accessReview, []), null, "the build left the cache");
  env.install(ID, "1.5");
  assert.equal(rollbackReviewOf(await viewOf(key), accessReview, builds), null, "compared with another version");
});

test("a rollback whose build left the cache says so", T, async () => {
  const { key } = profile(GITHUB, "1.0");
  const error = await installRollback(key, "gone").then(() => null, (e) => e);
  assert.match(friendly(error).text, /no longer cached/);
});
