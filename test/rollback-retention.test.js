// Which builds the rollback cache keeps while hand-offs come and go: an attempt
// says nothing about what the browser installs, so the build it runs stays
// cached until another one has replaced it.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { extensionIdFromSpki, packCrx3 } from "../src/lib/crx.js";
import * as manager from "../src/lib/manager.js";
import { MAX_CACHED_PER_REPO, listRollbackBuilds, resetRollbackMemoryStore, saveRollbackBuild } from "../src/lib/rollback.js";
import { newRecord } from "../src/lib/store.js";
import { buildZip, crc32, parseZip, readManifest } from "../src/lib/zip.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";

const K = "o/r";
Object.assign(manager.cleanupTiming, { retryMs: 1, settleMs: 1 });
const sha256 = (bytes) => nodeCrypto.createHash("sha256").update(bytes).digest("hex");

const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const id = await extensionIdFromSpki(new Uint8Array(publicKey.export({ type: "spki", format: "der" })));
const fixture = parseZip(new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url))));
const manifest = await readManifest(fixture);

async function build(version, note) {
  const file = (name, text) => {
    const data = new TextEncoder().encode(text);
    return { name, flags: 0, method: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data };
  };
  const zip = buildZip([...fixture.filter((e) => e.name !== "manifest.json"), file("manifest.json", JSON.stringify({ ...manifest, version })), file("note.txt", note)]);
  const crx = await packCrx3(zip, new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" })));
  return { version, crx, hash: sha256(crx) };
}
// Oldest first; B2 is a rebuild of B's version.
const BUILDS = { A: await build("1.0", "A"), B: await build("2.0", "B"), B2: await build("2.0", "B2"), C: await build("3.0", "C"), D: await build("4.0", "D") };
const TAGS = Object.keys(BUILDS);

// A tracked repo with every build released (tag = its name) and nothing installed.
function setup() {
  resetRollbackMemoryStore();
  const env = fakeChrome();
  env.store.schema = 2;
  env.setPlatform("android");
  const asset = (tag) => ({ name: "example.crx", bytes: BUILDS[tag].crx, digest: "sha256:" + BUILDS[tag].hash });
  fakeGithub(TAGS.map((tag) => ({ tag, assets: [asset(tag)] })));
  env.store["repo:o/r"] = {
    ...newRecord("o", "r"), template: "example.crx", extensionId: id,
    releases: TAGS.map((tag, n) => ({
      tag, prerelease: false, publishedAt: `2026-0${n + 1}-01T00:00:00Z`, updatedAt: `2026-0${n + 1}-01T00:00:00Z`, htmlUrl: "",
      assets: [{ name: "example.crx", url: `https://github.com/o/r/releases/download/${tag}/example.crx`, size: BUILDS[tag].crx.length, digest: "sha256:" + BUILDS[tag].hash }],
    })).reverse(),
  };
  return env;
}

const attempt = (tag) => manager.installRelease(K, tag);
// The user accepts the prompt of build tag: the browser installs it and reports its version.
function accept(env, tag) {
  const { version } = BUILDS[tag];
  env.install(id, version);
  return manager.handleExtensionInstalled({ id, version, name: "Example", enabled: true });
}
const cachedTags = async () => (await manager.listRollbackBuilds(K)).map((b) => TAGS.find((t) => BUILDS[t].hash === b.crxHash)).sort();

beforeEach(resetRollbackMemoryStore);

test("the installed build survives a cancelled and a successful update and can be restored after uninstall", async () => {
  const env = setup();
  await attempt("A");
  await accept(env, "A");
  await attempt("B"); // its prompt is cancelled: the browser reports nothing
  await attempt("C");
  assert.deepEqual(await cachedTags(), ["A", "C"]);
  await accept(env, "C");
  assert.deepEqual(await cachedTags(), ["A", "C"]);
  const a = (await manager.listRollbackBuilds(K)).find((b) => b.crxHash === BUILDS.A.hash);
  env.extensions = [];
  await manager.handleExtensionUninstalled(id);
  await manager.installRollback(K, a.id);
  assert.equal(sha256(env.handedOff.at(-1)), BUILDS.A.hash);
});

test("rolling back a same-version build without a digest still offers the newer publication", async () => {
  const env = setup();
  env.store["repo:o/r"].trackRolling = true;
  const publish = async (build, publishedAt) => {
    fakeGithub([{ tag: "nightly", publishedAt, assets: [{ name: "example.crx", bytes: BUILDS[build].crx }] }]);
    await manager.checkRepo(K);
    await attempt("nightly");
    await accept(env, build);
  };
  await publish("B", "2026-01-01T00:00:00Z");
  const [older] = await manager.listRollbackBuilds(K);
  await publish("B2", "2026-02-01T00:00:00Z");
  assert.equal((await manager.trackedView())[0].state, "current");
  await manager.installRollback(K, older.id);
  await accept(env, "B");
  await manager.checkRepo(K);
  assert.equal((await manager.trackedView())[0].state, "update");
  assert.equal(env.store["repo:o/r"].installed.publishedAt, "2026-01-01T00:00:00Z");
});

test("a build saved after the clock was set back is cached, beside the installed one", async () => {
  const save = (crxHash, cachedAt, keepCrxHash) => saveRollbackBuild({ repoKey: K, extensionId: id, version: "1.0", crxHash, bytes: new Uint8Array([1]), cachedAt, keepCrxHash });
  await save("installed", 100);
  await save("cancelled", 300, "installed");
  await save("new", 50, "installed");
  assert.deepEqual((await listRollbackBuilds(K)).map((b) => b.crxHash), ["installed", "new"]);
});

// The rule: whatever was attempted, accepted, or ended by a browser restart,
// an attempt caches its build and never evicts the one the browser runs.
// When two builds of one version were open at an acceptance, the browser's
// evidence names only the version, so only a build of that version is required.
test("no sequence of attempts, acceptances and restarts evicts the build the browser runs", async () => {
  const step = fc.oneof(
    { weight: 5, arbitrary: fc.record({ op: fc.constant("attempt"), tag: fc.constantFrom(...TAGS) }) },
    { weight: 3, arbitrary: fc.record({ op: fc.constant("accept"), pick: fc.nat(9) }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant("restart") }) },
  );
  const at = (tag) => ({ op: "attempt", tag });
  const ok = { op: "accept", pick: 0 };
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 12 }), async (steps) => {
    const env = setup();
    let runs = []; // the build the browser runs, or those it may run
    for (const s of steps) {
      // What the user can still accept: open prompts, except downgrades (Chromium refuses them).
      const open = TAGS.filter((t) => Object.values(env.store).some((e) => e?.token && e.version && !e.confirmedAt && e.crxHash === BUILDS[t].hash)
        && (!runs.length || BUILDS[t].version >= BUILDS[runs[0]].version));
      if (s.op === "attempt") {
        const before = await cachedTags();
        await attempt(s.tag);
        const after = await cachedTags();
        assert.ok(after.includes(s.tag), `${s.tag} was attempted but is not cached`);
        assert.ok(after.length <= MAX_CACHED_PER_REPO, `${after.length} builds are cached`);
        if (runs.some((t) => before.includes(t))) assert.ok(runs.some((t) => after.includes(t)), `${runs} runs and was evicted by ${s.tag}: ${before} -> ${after}`);
      } else if (s.op === "accept" && open.length) {
        const tag = open[s.pick % open.length];
        const before = await cachedTags();
        await accept(env, tag);
        runs = open.filter((t) => BUILDS[t].version === BUILDS[tag].version);
        assert.deepEqual(await cachedTags(), before, "an acceptance evicts nothing");
      } else if (s.op === "restart") {
        await manager.reconcileInstalls({ startedAt: Date.now() + 1 }); // nothing open was applied
      }
    }
  }), {
    examples: [
      [[at("A"), ok, at("B"), at("C"), ok, at("D")]],
      // A restart ends the open rebuild: which build of 2.0 runs is no longer known, B was the last one confirmed.
      [[at("B"), ok, at("B2"), { op: "restart" }, at("C")]],
    ],
  });
});
