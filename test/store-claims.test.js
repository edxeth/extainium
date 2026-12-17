// AGENTS.md: one record per extension ID. Every step that gives a tracked
// record an extension ID (file tracking, a confirmed identity change, the
// claim of an install hand-off) refuses an ID another record follows, in the
// same locked step, naming that record (error.trackedKey) and leaving records,
// signing keys, file keys and hand-off entries as they were.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { base64Encode, generateSigningKey } from "../src/lib/crx.js";
import * as manager from "../src/lib/manager.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import { CWS_ORIGINS } from "../src/lib/sources.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fixtureBytes, fixtureText, fakeUpdateServers } from "./helpers/fake-update.js";

const ids = JSON.parse(fixtureText("crx-fixtures.json"));
const RSA_CRX = fixtureBytes("signed-rsa.crx"); // node:crypto-signed, manifest version 1.0
const RSA_ID = ids["signed-rsa.crx"];
const ECDSA_CRX = fixtureBytes("signed-ecdsa.crx");
const ECDSA_ID = ids["signed-ecdsa.crx"];
const ZIP = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url))); // manifest version 1.0
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

// The extension ID of a base64 PKCS#8 key, computed with node:crypto (Chromium's rule: sha256 of the SPKI, a-p).
function idOfPkcs8(b64) {
  const spki = nodeCrypto.createPublicKey(nodeCrypto.createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" }))
    .export({ type: "spki", format: "der" });
  const hex = nodeCrypto.createHash("sha256").update(spki).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}
const app = (id) => `<app appid="${id}" status="ok"><updatecheck status="ok" version="1.0" codebase="https://clients2.googleusercontent.com/crx/x.crx" hash_sha256="${"0".repeat(64)}" size="1"/></app>`;
function profile(extensions = []) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  for (const o of CWS_ORIGINS) env.granted.add(o);
  return env;
}
const ofPrefix = (env, prefix) => Object.fromEntries(Object.entries(env.store).filter(([k]) => k.startsWith(prefix)));
const claimed = (what, id, other) => (e) => {
  assert.match(e.message, new RegExp(`^${what}: extension ${id} is already tracked as ${other.replace(/[/:]/g, "\\$&")}$`));
  assert.equal(e.trackedKey, other);
  return true;
};

test("tracking a CRX installed from a file is refused when another record follows its ID", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1", assets: [] }]);
  fakeUpdateServers({ cws: { [RSA_ID]: app(RSA_ID) } });
  await manager.addRepo(RSA_ID);
  const f = await manager.installFile(RSA_CRX, "local.crx");
  const installs = ofPrefix(env, "install:");
  await assert.rejects(manager.trackInstalledFile("o/r", f), claimed("track o/r", RSA_ID, `cws:${RSA_ID}`));
  assert.deepEqual(Object.keys(ofPrefix(env, "repo:")), [`repo:cws:${RSA_ID}`]);
  assert.deepEqual(ofPrefix(env, "install:"), installs, "the hand-off entry keeps its owner");
});

test("tracking a zip installed from a file is refused when another record follows its ID, and its file key stays", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1", assets: [] }]);
  const f = await manager.installFile(ZIP, "local.zip");
  env.store[`repo:cws:${f.extensionId}`] = newSourceRecord("cws", f.extensionId);
  const fileKeys = ofPrefix(env, "filekey:");
  const installs = ofPrefix(env, "install:");
  assert.equal(idOfPkcs8(fileKeys[`filekey:${f.extensionId}`]), f.extensionId);
  await assert.rejects(manager.trackInstalledFile("o/r", f), claimed("track o/r", f.extensionId, `cws:${f.extensionId}`));
  assert.deepEqual(ofPrefix(env, "filekey:"), fileKeys, "the file key is not moved");
  assert.deepEqual(ofPrefix(env, "key:"), {}, "no repo key is created");
  assert.deepEqual(ofPrefix(env, "install:"), installs);
  assert.deepEqual(Object.keys(ofPrefix(env, "repo:")), [`repo:cws:${f.extensionId}`]);
});

// The destination is tracked by another record between the pending change and its confirmation.
test("confirming an identity change is refused when another record follows the new ID meanwhile, and the change stays pending", async () => {
  const env = profile([{ id: ECDSA_ID, version: "1.0", name: "Stable", enabled: true }]);
  fakeGithub([
    { tag: "v1", publishedAt: "2026-01-01T00:00:00Z", assets: [{ name: "ext.crx", bytes: ECDSA_CRX }] },
    { tag: "v2", publishedAt: "2026-02-01T00:00:00Z", prerelease: true, assets: [{ name: "ext.crx", bytes: RSA_CRX }] },
  ]);
  fakeUpdateServers({ cws: { [RSA_ID]: app(RSA_ID) } });
  await manager.addRepo("o/r", { name: "ext.crx", tag: "v1" });
  await manager.setPrereleases("o/r", true);
  assert.equal(env.store["repo:o/r"].identityChange.to, RSA_ID);
  await manager.addRepo(RSA_ID);
  const before = env.store["repo:o/r"];
  await assert.rejects(manager.confirmIdentityChange("o/r"), claimed("confirm identity change of o/r", RSA_ID, `cws:${RSA_ID}`));
  assert.deepEqual(env.store["repo:o/r"], before);
  assert.equal(env.store[`repo:cws:${RSA_ID}`].extensionId, RSA_ID);
  // Once the other record is gone, the change confirms.
  await manager.removeRepo(`cws:${RSA_ID}`);
  assert.equal((await manager.confirmIdentityChange("o/r")).extensionId, RSA_ID);
});

// installRelease of a release other than the latest does not pass linkNow.
test("installing an older release whose CRX another record follows is refused and hands nothing off", async () => {
  for (const installed of [[], [{ id: ECDSA_ID, version: "2.0", name: "Ext", enabled: true }]]) {
    const env = profile(installed);
    fakeGithub([
      { tag: "v1", publishedAt: "2026-01-01T00:00:00Z", assets: [{ name: "ext.crx", bytes: RSA_CRX }] },
      { tag: "v2", publishedAt: "2026-02-01T00:00:00Z", assets: [{ name: "ext.crx", bytes: ECDSA_CRX }] },
    ]);
    fakeUpdateServers({ cws: { [RSA_ID]: app(RSA_ID) } });
    await manager.addRepo("o/r", { name: "ext.crx", tag: "v2" });
    await manager.addRepo(RSA_ID);
    const before = env.store["repo:o/r"];
    await assert.rejects(manager.installRelease("o/r", "v1"), claimed("install o/r", RSA_ID, `cws:${RSA_ID}`), `installed: ${installed.length}`);
    assert.deepEqual(env.store["repo:o/r"], before, "no new ID, no pending identity change");
    assert.equal(before.extensionId, ECDSA_ID);
    assert.deepEqual(ofPrefix(env, "install:"), {}, "nothing handed off");
  }
});

// The refusal comes before the access review: a review would be written to the
// record and returned, though the card cannot show it (the record's own
// extension is not installed), and the collision would stay unreported.
test("installing a release whose ID another record follows is refused before an access review, when the record's ID is not installed", async () => {
  const pkcs8 = base64Encode((await generateSigningKey()).pkcs8);
  const keyId = idOfPkcs8(pkcs8);
  const data = new TextEncoder().encode(JSON.stringify({ manifest_version: 3, name: "Ext", version: "2.0", permissions: ["downloads"] }));
  const bytes = buildZip([{ name: "manifest.json", method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
  for (const oldId of [null, "a".repeat(32)]) {
    const env = profile([{ id: keyId, version: "1.0", name: "Other", enabled: true, installType: "normal", permissions: [], hostPermissions: [] }]);
    fakeGithub([{ tag: "v1", assets: [{ name: "x-1.zip", bytes }] }]);
    env.store["key:o/r"] = pkcs8;
    env.store["repo:o/r"] = {
      // redirectOrigins as the asset download leaves it (replaced on every fetch, AGENTS.md).
      ...newRecord("o", "r"), template: "x-{version}.zip", extensionId: oldId, redirectOrigins: [],
      releases: [{ tag: "v1", publishedAt: "2026-01-01T00:00:00Z", prerelease: false, htmlUrl: "https://github.com/o/r",
        assets: [{ name: "x-1.zip", size: bytes.length, digest: null, url: "https://github.com/o/r/releases/download/v1/x-1.zip" }] }],
    };
    env.store[`repo:cws:${keyId}`] = newSourceRecord("cws", keyId);
    const before = structuredClone(env.store["repo:o/r"]);
    await assert.rejects(manager.installRelease("o/r", "v1"), claimed("install o/r", keyId, `cws:${keyId}`), `old ID: ${oldId}`);
    assert.deepEqual(env.store["repo:o/r"], before, "no access review, no new ID");
    assert.equal(env.store["key:o/r"], pkcs8);
    assert.deepEqual(ofPrefix(env, "install:"), {}, "nothing handed off");
  }
});

test("installing a zip signed with a repo's key is refused when another record follows that key's ID", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await manager.addRepo("o/r", { name: "ext.crx", tag: "v1" });
  const pkcs8 = base64Encode((await generateSigningKey()).pkcs8);
  const keyId = idOfPkcs8(pkcs8);
  env.store["key:o/r"] = pkcs8;
  env.store[`repo:cws:${keyId}`] = newSourceRecord("cws", keyId);
  await assert.rejects(manager.installFile(ZIP, "local.zip", "o/r"), claimed("install o/r", keyId, `cws:${keyId}`));
  assert.equal(env.store["repo:o/r"].extensionId, RSA_ID);
  assert.equal(env.store["key:o/r"], pkcs8);
  assert.deepEqual(ofPrefix(env, "install:"), {});
});
