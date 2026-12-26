import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import {
  sha256Hex, parseSha256Sums, findChecksumAsset, extractExpectedSha256, verifySha256,
} from "../src/lib/integrity.js";
import {
  saveRollbackBuild, listRollbackBuilds, getRollbackBuild, deleteRollbackBuildsForRepo,
  clearAllRollbackBuilds, resetRollbackMemoryStore, MAX_CACHED_PER_REPO,
} from "../src/lib/rollback.js";
import {
  appendHistoryLocked, listHistory, clearHistoryLocked, MAX_HISTORY_ENTRIES,
} from "../src/lib/history.js";
import { accessDiff } from "../src/lib/access.js";

describe("integrity (SHA-256 verification & checksums)", () => {
  it("computes lowercase hex SHA-256", async () => {
    // The "abc" example of FIPS 180-2, appendix B.1.
    assert.equal(await sha256Hex(new TextEncoder().encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("parses GNU, BSD, and bare checksum formats", () => {
    const h1 = "a".repeat(64);
    const h2 = "b".repeat(64);
    const text = [
      "# comment",
      `${h1}  dist/ext-1.0.zip`,
      `SHA256 (ext-2.0.crx) = ${h2}`,
      `SHA2-256(ext-3.0.crx)= ${h1}`, // openssl 3 dgst -sha256
    ].join("\n");
    const parsed = parseSha256Sums(text);
    assert.equal(parsed.byName.get("ext-1.0.zip"), h1);
    assert.equal(parsed.byName.get("ext-2.0.crx"), h2);
    assert.equal(parsed.byName.get("ext-3.0.crx"), h1);
    assert.equal(parsed.bare, null);

    const bare = parseSha256Sums(`  ${h1.toUpperCase()}  \n`);
    assert.equal(bare.bare, h1);
  });

  it("finds companion checksum assets (exact .sha256 or SHA256SUMS)", () => {
    const assets = [
      { name: "ext-1.0.zip", url: "https://example.com/ext-1.0.zip" },
      { name: "ext-1.0.zip.sha256", url: "https://example.com/ext-1.0.zip.sha256" },
      { name: "SHA256SUMS", url: "https://example.com/SHA256SUMS" },
    ];
    assert.equal(findChecksumAsset({ assets }, "ext-1.0.zip")?.name, "ext-1.0.zip.sha256");
    assert.equal(findChecksumAsset({ assets: [assets[0], assets[2]] }, "ext-1.0.zip")?.name, "SHA256SUMS");
    assert.equal(findChecksumAsset({ assets: [assets[0]] }, "ext-1.0.zip"), null);
  });

  it("extracts expected SHA-256 from GitHub digest or checksum text", () => {
    const h = "c".repeat(64);
    assert.equal(extractExpectedSha256({ name: "ext.zip", digest: `sha256:${h.toUpperCase()}` }), h);
    assert.equal(extractExpectedSha256({ name: "ext.zip" }, `${h}  ext.zip\n`, "SHA256SUMS"), h);
    assert.equal(extractExpectedSha256({ name: "ext.zip" }, `${h}\n`, "ext.zip.sha256"), h);
    assert.equal(extractExpectedSha256({ name: "other.zip" }, `${h}  ext.zip\n`, "SHA256SUMS"), null);
  });

  it("verifies matching SHA-256 and rejects mismatch", async () => {
    const bytes = new TextEncoder().encode("crx-payload");
    const good = await sha256Hex(bytes);
    const res = await verifySha256(bytes, good);
    assert.deepEqual(res, { verified: true, sha256: good });
    await assert.rejects(() => verifySha256(bytes, "0".repeat(64)), /sha256 digest mismatch/i);
    // Without a checksum there is nothing to verify: never a silent pass.
    await assert.rejects(() => verifySha256(bytes, null), /invalid expected sha256 digest/);
  });
});

describe("rollback cache", () => {
  beforeEach(() => {
    resetRollbackMemoryStore();
  });

  it("saves, deduplicates, caps per repo, retrieves, and clears builds", async () => {
    const b1 = new Uint8Array([1, 2, 3]);
    const b2 = new Uint8Array([4, 5, 6]);
    const b3 = new Uint8Array([7, 8, 9]);

    await saveRollbackBuild({ repoKey: "o/r", extensionId: "a".repeat(32), version: "1.0", tag: "v1.0", crxHash: "h1", bytes: b1, cachedAt: 100 });
    await saveRollbackBuild({ repoKey: "o/r", extensionId: "a".repeat(32), version: "1.1", tag: "v1.1", crxHash: "h2", bytes: b2, cachedAt: 200 });
    await saveRollbackBuild({ repoKey: "o/r", extensionId: "a".repeat(32), version: "1.2", tag: "v1.2", crxHash: "h3", bytes: b3, cachedAt: 300 });
    await saveRollbackBuild({ repoKey: "other/r", extensionId: "b".repeat(32), version: "2.0", tag: "v2.0", crxHash: "h4", bytes: b1, cachedAt: 400 });

    const repoBuilds = await listRollbackBuilds("o/r");
    assert.equal(repoBuilds.length, MAX_CACHED_PER_REPO);
    assert.deepEqual(repoBuilds.map((x) => x.version), ["1.2", "1.1"]);

    const fetched = await getRollbackBuild(repoBuilds[0].id);
    assert.ok(fetched);
    assert.deepEqual(Array.from(fetched.bytes), [7, 8, 9]);

    await deleteRollbackBuildsForRepo("o/r");
    assert.equal((await listRollbackBuilds("o/r")).length, 0);
    assert.equal((await listRollbackBuilds()).length, 1);

    await clearAllRollbackBuilds();
    assert.equal((await listRollbackBuilds()).length, 0);
  });
});

describe("update & permission history + accessDiff", () => {
  beforeEach(() => {
    fakeChrome();
  });

  it("computes bidirectional accessDiff", () => {
    const before = { permissions: ["storage", "tabs"], hosts: ["https://a.example/*"], scripts: [] };
    const after = { permissions: ["storage", "alarms"], hosts: ["https://b.example/*"], scripts: ["https://b.example/*"] };
    const diff = accessDiff(before, after);
    assert.deepEqual(diff.added.permissions, ["alarms"]);
    assert.deepEqual(diff.removed.permissions, ["tabs"]);
    assert.deepEqual(diff.added.hosts, ["https://b.example/*"]);
    assert.deepEqual(diff.removed.hosts, ["https://a.example/*"]);
    assert.deepEqual(diff.added.scripts, ["https://b.example/*"]);
  });

  it("appends, filters, caps, and clears history", async () => {
    await appendHistoryLocked({ repoKey: "o/a", name: "Ext A", action: "install", toVersion: "1.0", at: 100 });
    await appendHistoryLocked({
      repoKey: "o/a", name: "Ext A", action: "update", fromVersion: "1.0", toVersion: "1.1",
      addedPermissions: ["alarms"], removedPermissions: ["tabs"], at: 200,
    });
    await appendHistoryLocked({ repoKey: "o/b", name: "Ext B", action: "rollback", fromVersion: "2.1", toVersion: "2.0", at: 300 });

    const all = await listHistory();
    assert.equal(all.length, 3);
    assert.equal(all[0].repoKey, "o/b");
    assert.equal(all[0].action, "rollback");

    const onlyA = await listHistory("o/a");
    assert.equal(onlyA.length, 2);
    assert.deepEqual(onlyA[0].addedPermissions, ["alarms"]);
    assert.deepEqual(onlyA[0].removedPermissions, ["tabs"]);

    for (let i = 0; i < MAX_HISTORY_ENTRIES + 10; i++) {
      await appendHistoryLocked({ repoKey: "o/c", name: "C", action: "update", toVersion: `1.${i}`, at: 1000 + i });
    }
    assert.equal((await listHistory()).length, MAX_HISTORY_ENTRIES);

    await clearHistoryLocked();
    assert.equal((await listHistory()).length, 0);
  });
});
