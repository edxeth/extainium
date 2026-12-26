// Backup import and export of tags and the update check interval (PR #25
// review), through the exported operations. Each failed before its fix, except
// the one for settings without an interval, which keeps older backups working.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { exportBackup, importBackup, setCheckInterval, setTags } from "../src/lib/manager.js";
import { getSettings, newCustomSourceRecord, newForgeRecord, newRecord, newSourceRecord } from "../src/lib/store.js";
import { fakeChrome } from "./helpers/fake-chrome.js";

const UPDATE_URL = "https://example.org/ext/update.xml";
// One record of every kind a backup holds, by storage key.
const KINDS = {
  "repo:custom:https://example.org/latest.json": () => newCustomSourceRecord("https://example.org/latest.json"),
  "repo:o/r": () => ({ ...newRecord("o", "r"), extensionId: "a".repeat(32) }),
  "repo:gitlab:gitlab.com/g/p": () => ({ ...newForgeRecord("gitlab", "gitlab.com", "g/p"), extensionId: "b".repeat(32) }),
  ["repo:cws:" + "c".repeat(32)]: () => newSourceRecord("cws", "c".repeat(32)),
  ["repo:url:" + "d".repeat(32)]: () => newSourceRecord("updateUrl", "d".repeat(32), { updateUrl: UPDATE_URL }),
};
const KEYS = Object.keys(KINDS);

// A browser profile; tagsOf: { storage key: tags, or undefined for a record without the field }.
// Every request fails, so the check after an import changes nothing it restored.
function profile(tagsOf = {}) {
  const env = fakeChrome();
  env.store.schema = 2;
  globalThis.fetch = async (url) => { throw new TypeError(`offline: ${url}`); };
  for (const [k, tags] of Object.entries(tagsOf)) env.store[k] = { ...KINDS[k](), ...(tags ? { tags } : {}) };
  return env;
}
const withSettings = (settings) => JSON.stringify({ format: "extainium-backup", version: 4, repos: [], sources: [], keys: {}, fileKeys: {}, settings });

const tag = fc.oneof(fc.stringMatching(/^[a-z0-9-]{1,32}$/), fc.constant("x".repeat(32)));
const storedTags = fc.option(fc.uniqueArray(tag, { maxLength: 10 }), { nil: undefined });
const perKind = (arb) => fc.record(Object.fromEntries(KEYS.map((k) => [k, arb])));

test("property: importing an exported backup sets each record's tags to the backup's, and keeps the current ones when the backup names none", async () => {
  await fc.assert(
    fc.asyncProperty(perKind(storedTags), perKind(fc.record({ tracked: fc.boolean(), tags: storedTags })), async (saved, current) => {
      profile(saved);
      const text = await exportBackup();
      const env = profile(Object.fromEntries(KEYS.filter((k) => current[k].tracked).map((k) => [k, current[k].tags])));
      assert.equal((await importBackup(text)).count, KEYS.length);
      for (const k of KEYS) assert.deepEqual(env.store[k].tags, saved[k] ?? (current[k].tracked ? current[k].tags : undefined), k);
    }),
    { numRuns: 100 }
  );
});

// Built from the normalized tags, so the expected result needs no normalizing here.
// Each limit is crossed alone: 9 to 12 tags of a valid length, or few tags around 32 characters.
const spelled = fc.oneof(
  fc.uniqueArray(tag, { minLength: 9, maxLength: 12 }),
  fc.uniqueArray(fc.oneof(tag, fc.stringMatching(/^[a-z]{31,34}$/)), { maxLength: 3 }),
).chain((tags) => fc.record({
  tags: fc.constant(tags),
  raw: fc.array(fc.tuple(fc.boolean(), fc.constantFrom("", " ", "\t")), { minLength: tags.length, maxLength: tags.length }).map((how) => {
    const once = tags.map((t, i) => how[i][1] + (how[i][0] ? t.toUpperCase() : t) + how[i][1]);
    return [...once, ...tags, " "]; // every tag twice, and a blank one
  }),
}));

test("property: setting or importing a tag over 32 characters or more than 10 different tags is rejected and changes nothing; others are stored whole", async () => {
  await fc.assert(
    fc.asyncProperty(spelled, fc.constantFrom(...KEYS), async ({ tags, raw }, k) => {
      const valid = tags.length <= 10 && tags.every((t) => t.length <= 32);
      profile({ [k]: ["old"] });
      const backup = JSON.parse(await exportBackup());
      for (const r of [...backup.repos, ...(backup.forges || []), ...(backup.customSources || []), ...backup.sources]) r.tags = raw;
      for (const act of [() => setTags(k.slice("repo:".length), raw), () => importBackup(JSON.stringify(backup))]) {
        const env = profile({ [k]: ["old"] });
        const before = structuredClone(env.store);
        if (valid) {
          await act();
          assert.deepEqual(env.store[k].tags, tags);
        } else {
          await assert.rejects(act(), /tags: (a tag is longer than 32 characters|more than 10 different tags)/);
          assert.deepEqual(env.store, before);
        }
      }
    }),
    { numRuns: 150 }
  );
});

test("importing an exported backup restores every check interval, also the default of 6 hours", async () => {
  for (const hours of [undefined, 0, 1, 3, 6, 12, 24, 48, 168]) {
    profile();
    if (hours !== undefined) await setCheckInterval(hours);
    const text = await exportBackup();
    profile();
    await setCheckInterval(hours === 0 ? 12 : 0);
    await importBackup(text);
    assert.equal((await getSettings()).checkIntervalHours, hours ?? 6, String(hours));
  }
});

test("importing settings without a check interval keeps the current one", async () => {
  profile();
  await setCheckInterval(12);
  await importBackup(withSettings({ minReleaseAgeDays: 3 }));
  const { checkIntervalHours, minReleaseAgeDays } = await getSettings();
  assert.deepEqual([checkIntervalHours, minReleaseAgeDays], [12, 3]);
});

test("a check interval is a supported number or its decimal text; any other value is rejected and changes nothing", async () => {
  const bad = [null, false, true, "", " ", " 6 ", "6.0", "06", "0x6", "6e0", "5", "six", [], [6], ["6"], {}, 5, -1, 6.5, 169];
  for (const value of ["0", "24", ...bad]) {
    for (const act of [() => setCheckInterval(value), () => importBackup(withSettings({ minReleaseAgeDays: 3, checkIntervalHours: value }))]) {
      const env = profile();
      await setCheckInterval(12);
      const before = structuredClone(env.store);
      if (bad.includes(value)) {
        await assert.rejects(act(), /check interval must be one of/, JSON.stringify(value));
        assert.deepEqual(env.store, before);
      } else {
        await act();
        assert.equal((await getSettings()).checkIntervalHours, Number(value));
      }
    }
  }
});
