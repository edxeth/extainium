import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import fc from "fast-check";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { applyProfile } from "../src/lib/manager.js";
import { diffProfile, listPinned, listProfiles, saveProfileRecord, deleteProfileRecord, togglePinnedId, MAX_PROFILE_NAME, PROFILES_KEY } from "../src/lib/profiles.js";

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);

// ---- Stored profile collections. Chromium extension IDs are 32 letters a-p. ----
const idArb = fc.string({ unit: fc.constantFrom(..."abcdefghijklmnop"), minLength: 32, maxLength: 32 });
const profileArb = fc.record({
  name: fc.oneof(fc.stringMatching(/^[A-Za-z0-9]( ?[A-Za-z0-9]){0,20}$/), fc.constantFrom("Büro 1", "仕事", "x".repeat(MAX_PROFILE_NAME))),
  enabledIds: fc.uniqueArray(idArb, { maxLength: 4 }),
  updatedAt: fc.nat(),
}, { noNullPrototype: true });
const profilesArb = fc.uniqueArray(profileArb, { maxLength: 4, selector: (p) => p.name.toLowerCase() });

const insert = (list, at, x) => list.toSpliced(at % (list.length + 1), 0, x);
const notString = fc.constantFrom(null, 42, true, {}, []);
const badIdArb = fc.oneof(
  notString,
  fc.constantFrom("", A.slice(1), `${A}a`, `${A}\n`, A.toUpperCase()),
  fc.tuple(idArb, fc.nat(31), fc.constantFrom(..."qz0 -")).map(([id, i, c]) => id.slice(0, i) + c + id.slice(i + 1)),
);
const badFieldArb = fc.oneof(
  fc.record({ name: fc.oneof(notString, fc.constantFrom("", " ", " Dev", "Dev ", "a  b", "x".repeat(MAX_PROFILE_NAME + 1))) }),
  fc.record({ enabledIds: fc.constantFrom(null, 42, "", A, {}) }),
  fc.record({ enabledIds: fc.tuple(fc.array(idArb, { maxLength: 3 }), fc.nat(), badIdArb).map(([ids, at, bad]) => insert(ids, at, bad)) }),
  fc.record({ updatedAt: fc.constantFrom(null, "100", true, {}) }),
);
const badProfileArb = fc.oneof(
  fc.constantFrom(null, 42, "Dev", true, []),
  fc.tuple(profileArb, fc.constantFrom("name", "enabledIds", "updatedAt")).map(([p, key]) => { const { [key]: _, ...rest } = p; return rest; }),
  fc.tuple(profileArb, badFieldArb).map(([p, bad]) => ({ ...p, ...bad })),
);
const badProfilesArb = fc.oneof(
  { arbitrary: fc.constantFrom(null, 0, "", "Dev", false, {}, { 0: { name: "Dev", enabledIds: [], updatedAt: 1 } }), weight: 1 },
  { arbitrary: fc.tuple(profilesArb, fc.nat(), badProfileArb).map(([list, at, bad]) => insert(list, at, bad)), weight: 5 },
);

describe("extension profiles & quick toggles", () => {
  beforeEach(() => {
    fakeChrome();
  });

  it("saves, updates, lists, and deletes profiles", async () => {
    const p1 = await saveProfileRecord("Dev", [B, A, A], 100);
    assert.deepEqual(p1.enabledIds, [A, B]);
    await saveProfileRecord("Minimal", [A], 200);
    assert.deepEqual((await listProfiles()).map((p) => p.name), ["Dev", "Minimal"]);

    // Case-insensitive overwrite
    await saveProfileRecord("dev", [C], 300);
    const list = await listProfiles();
    assert.equal(list.length, 2);
    assert.deepEqual(list.find((p) => p.name === "dev").enabledIds, [C]);

    assert.equal(await deleteProfileRecord("Minimal"), true);
    assert.equal(await deleteProfileRecord("nonexistent"), false);
    assert.equal((await listProfiles()).length, 1);
  });

  it("lists every well-formed stored collection in full; an absent key is no profiles", async () => {
    assert.deepEqual(await listProfiles(), []);
    await fc.assert(fc.asyncProperty(profilesArb, async (stored) => {
      const env = fakeChrome();
      env.store[PROFILES_KEY] = stored;
      const byName = (list) => new Map(list.map((p) => [p.name, p]));
      const listed = await listProfiles();
      assert.equal(listed.length, stored.length);
      assert.deepEqual(byName(listed), byName(stored));
    }), { numRuns: 300 });
  });

  it("list, save and delete refuse a malformed stored collection, record or ID and write nothing", async () => {
    const operations = {
      list: () => listProfiles(),
      save: (name) => saveProfileRecord(name, [A], 1),
      delete: (name) => deleteProfileRecord(name),
    };
    await fc.assert(fc.asyncProperty(badProfilesArb, fc.constantFrom(...Object.keys(operations)), fc.constantFrom("Dev", "New"), async (stored, op, name) => {
      const writes = [];
      const env = fakeChrome({ hooks: { beforeSet: (obj) => { writes.push(obj); } } });
      env.store[PROFILES_KEY] = structuredClone(stored);
      await assert.rejects(operations[op](name), { code: "INVALID_PROFILE" });
      assert.deepEqual(writes, []);
      assert.deepEqual(env.store, { [PROFILES_KEY]: stored });
    }), { numRuns: 500 });
  });

  it("refuses ambiguous or over-limit collections before deleting by name", async () => {
    const env = fakeChrome();
    const dev = { name: "Dev", enabledIds: [A], updatedAt: 1 };
    for (const stored of [
      [dev, { ...dev, name: "dev", enabledIds: [B] }],
      [dev, ...Array.from({ length: 25 }, (_, i) => ({ ...dev, name: String(i) }))],
    ]) {
      env.store[PROFILES_KEY] = structuredClone(stored);
      await assert.rejects(deleteProfileRecord("Dev"), { code: "INVALID_PROFILE" });
      assert.deepEqual(env.store[PROFILES_KEY], stored);
    }
  });

  it("does not overwrite a profile when its replacement has no ID list", async () => {
    const env = fakeChrome();
    const original = await saveProfileRecord("Dev", [A]);
    await assert.rejects(saveProfileRecord("Dev", null), { code: "INVALID_PROFILE" });
    assert.deepEqual(env.store[PROFILES_KEY], [original]);
  });

  it("refuses to save an ID that a later read would refuse", async () => {
    const env = fakeChrome();
    await assert.rejects(saveProfileRecord("Dev", [A, "not-an-id"], 1), { code: "INVALID_PROFILE" });
    assert.deepEqual(env.store, {});
  });

  it("applying a profile with a malformed ID changes no extension and keeps the stored data", async () => {
    const env = fakeChrome({ extensions: [{ id: A, enabled: true, mayDisable: true }, { id: B, enabled: false, mayDisable: true }] });
    const calls = [];
    chrome.management.setEnabled = async (...args) => { calls.push(args); };
    const stored = [{ name: "Dev", enabledIds: [B, "not-an-id"], updatedAt: 1 }];
    env.store[PROFILES_KEY] = structuredClone(stored);
    await assert.rejects(applyProfile("Dev"), { code: "INVALID_PROFILE" });
    assert.deepEqual(calls, []);
    assert.deepEqual(env.store[PROFILES_KEY], stored);
  });

  it("computes diffProfile without disabling self or locked extensions", () => {
    const installed = [
      { id: "self", enabled: true, mayDisable: true },
      { id: "a", enabled: true, mayDisable: true },
      { id: "b", enabled: false, mayDisable: true },
      { id: "locked", enabled: true, mayDisable: false },
    ];
    const diff = diffProfile({ name: "Focus", enabledIds: ["b"] }, installed, "self");
    assert.deepEqual(diff.toEnable, ["b"]);
    assert.deepEqual(diff.toDisable, ["a"]);
    assert.deepEqual(diff.skipped, ["locked"]);
  });

  it("toggles pinned extension IDs", async () => {
    assert.deepEqual(await listPinned(), []);
    const r1 = await togglePinnedId("ext1");
    assert.equal(r1.pinned, true);
    assert.deepEqual(await listPinned(), ["ext1"]);
    const r2 = await togglePinnedId("ext1");
    assert.equal(r2.pinned, false);
    assert.deepEqual(await listPinned(), []);
  });
});
