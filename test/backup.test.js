import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { packCrx3 } from "../src/lib/crx.js";
import {
  confirmIdentityChange, exportBackup, importBackup, installRelease, setPrereleases, setTemplate, trackedView,
} from "../src/lib/manager.js";
import { makeBackup, newCustomSourceRecord, newForgeRecord, newRecord, newSourceRecord, parseBackup } from "../src/lib/store.js";
import { fakeChrome, fakeGithub, v1Backup } from "./helpers/fake-chrome.js";
import { fakeForge, forgejoApiRelease } from "./helpers/fake-forge.js";

const pkcs8 = () => nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const v1Record = (extra = {}) => ({
  owner: "o", repo: "r", pattern: null, includePrereleases: false, extensionId: null, keyPkcs8: null,
  installed: null, releases: null, etag: null, checkedAt: null, error: null, addedAt: 1, ...extra,
});

// F3: an invalid backup is rejected as a whole, before anything is written.
test("import rejects a backup with a wrongly typed or malformed field and writes nothing", async () => {
  const cases = [
    [{ extensionId: "invalid" }, /extensionId/],
    [{ extensionId: "A".repeat(32) }, /extensionId/],
    [{ includePrereleases: "false" }, /includePrereleases/],
    [{ owner: "a b" }, /owner/],
    [{ repo: 5 }, /repo/],
    [{ keyPkcs8: false }, /keyPkcs8/],
    [{ keyPkcs8: "bm90IGEga2V5" }, /key/],
    [{ keyPkcs8: "c2VjcmV0\nQUJD" }, /key is not base64/],
    [{ installed: { tag: 1, digest: null, version: "1" } }, /installed/],
    [{ installed: "yes" }, /installed/],
  ];
  for (const [extra, error] of cases) {
    const env = fakeChrome();
    fakeGithub([]);
    const good = v1Record({ owner: "good", repo: "one" });
    await assert.rejects(importBackup(v1Backup([good, v1Record(extra)])), (e) => {
      assert.match(e.message, /import backup/);
      assert.match(e.message, error, JSON.stringify(extra));
      if (extra.keyPkcs8 === "c2VjcmV0\nQUJD") assert.doesNotMatch(e.message, /c2VjcmV0|QUJD/, "key material stays out of errors");
      return true;
    });
    assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:") || k.startsWith("key:")), [], JSON.stringify(extra));
  }
});

// F3: imported release caches and unknown fields never reach storage.
test("import drops release caches and unknown fields", async () => {
  const env = fakeChrome();
  fakeGithub([]);
  await importBackup(v1Backup([v1Record({ releases: "not an array", etag: 5, error: {}, evil: "<img>" })]));
  const rec = env.store["repo:o/r"];
  assert.ok(!("evil" in rec));
  assert.ok(Array.isArray(rec.releases) || rec.releases === null);
  const [view] = await trackedView();
  assert.equal(view.state, "no-asset");
});

// F3: an imported pattern is never compiled as a regex; a catastrophic one cannot hang the import.
test("a backup with a catastrophic regex pattern imports without evaluating it", async () => {
  fakeChrome();
  fakeGithub([{ tag: "v1", assets: [{ name: "a".repeat(40) + "!", bytes: new Uint8Array(1) }] }], { owner: "owner", repo: "repo" });
  await importBackup(v1Backup([v1Record({ owner: "owner", repo: "repo", pattern: "^(a+)+$" })]));
  const [view] = await trackedView();
  assert.equal(view.record.template, null);
});

// Backups round-trip the configuration and every key, including retained ones.
test("export then import into empty storage restores records and keys", async () => {
  const key = pkcs8();
  fakeChrome();
  fakeGithub([]);
  await importBackup(v1Backup([v1Record({ pattern: "^example\\.zip$", keyPkcs8: key })]));
  const text = await exportBackup();
  const env = fakeChrome();
  fakeGithub([]);
  const result = await importBackup(text);
  assert.equal(result.count, 1);
  assert.equal(env.store["repo:o/r"].template, "example.zip");
  assert.equal(JSON.parse(await exportBackup()).keys["o/r"], key);
});

const zip = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url)));
// Independent reference: Chromium's ID is hex(sha256(spki)[0..16]) with 0-f -> a-p.
function idOfPkcs8(b64) {
  const spki = nodeCrypto.createPublicKey(nodeCrypto.createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" }))
    .export({ type: "spki", format: "der" });
  const hex = nodeCrypto.createHash("sha256").update(spki).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

// F13: after an explicit switch from the repo's zip (own key) to the author's
// CRX, the export holds the retained zip key and the CRX's ID; it imports again.
test("a backup exported after an identity switch from zip to CRX imports with its retained key", async () => {
  const author = pkcs8();
  const crx = await packCrx3(zip, new Uint8Array(Buffer.from(author, "base64")));
  const env = fakeChrome();
  fakeGithub([{ tag: "v1", assets: [{ name: "example.zip", bytes: zip }, { name: "example.crx", bytes: crx }] }]);
  await importBackup(v1Backup([v1Record()]));
  await setTemplate("o/r", "example.zip");
  const zipId = (await trackedView())[0].record.extensionId;
  env.install(zipId, "1.0");
  await setTemplate("o/r", "example.crx");
  await confirmIdentityChange("o/r");
  const text = await exportBackup();
  const retained = JSON.parse(text).keys["o/r"];
  assert.equal(idOfPkcs8(retained), zipId);

  const fresh = fakeChrome();
  fakeGithub([{ tag: "v1", assets: [{ name: "example.zip", bytes: zip }, { name: "example.crx", bytes: crx }] }]);
  const result = await importBackup(text);
  assert.equal(result.count, 1);
  assert.equal(fresh.store["key:o/r"], retained);
  assert.equal(fresh.store["repo:o/r"].extensionId, idOfPkcs8(author));
});

// F13 (no ID-vs-key check on import): a backup that pairs a key with another,
// installed extension ID does not relink silently; the next link asks for an
// identity change and nothing installs before it is confirmed.
test("an imported key that derives another ID than the installed linked extension leads to an identity change", async () => {
  const key = pkcs8();
  const installedId = idOfPkcs8(pkcs8());
  const env = fakeChrome({ extensions: [{ id: installedId, version: "1.0", name: "Example", enabled: true }] });
  fakeGithub([{ tag: "v1", assets: [{ name: "example.zip", bytes: zip }] }]);
  const backup = JSON.stringify({
    format: "extainium-backup", version: 2, exportedAt: "2026-11-24T00:00:00.000Z",
    repos: [{ owner: "o", repo: "r", template: "example.zip", includePrereleases: false, extensionId: installedId, installed: null, addedAt: 1 }],
    keys: { "o/r": key },
  });
  await importBackup(backup);
  await setPrereleases("o/r", false);
  const [view] = await trackedView();
  assert.equal(view.state, "identity-change");
  assert.equal(view.record.extensionId, installedId);
  assert.deepEqual({ from: view.record.identityChange.from, to: view.record.identityChange.to }, { from: installedId, to: idOfPkcs8(key) });
  await assert.rejects(installRelease("o/r"), /identity/i);
  assert.equal(env.handedOff.length, 0);
});

// ---- F15: generated backups ----
// A small pool of real keys (RSA generation is slow); records refer to them.
const KEY_POOL = [pkcs8(), pkcs8(), pkcs8()];
// File keys are filed under the ID of their key (reference derivation idOfPkcs8).
const fileKeysOf = (picks) => Object.fromEntries([...new Set(picks.map((i) => i % KEY_POOL.length))].map((i) => [idOfPkcs8(KEY_POOL[i]), KEY_POOL[i]]));
const name = fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/);
const id = fc.stringMatching(/^[a-p]{32}$/);
const hex64 = fc.stringMatching(/^[0-9a-f]{64}$/);
// Template text: literal characters a template allows, "*" and {version}.
const literal = fc.stringMatching(/^[A-Za-z0-9_. ()+\-]{1,20}$/);
const template = fc.array(fc.oneof(literal, fc.constant("*"), fc.constant("{version}")), { minLength: 1, maxLength: 5 }).map((p) => p.join(""));
const installed = fc.option(fc.record({
  tag: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
  digest: fc.option(hex64.map((h) => "sha256:" + h), { nil: null }),
  version: fc.string({ maxLength: 64 }),
  // Optional: when the installed rolling build was published.
  publishedAt: fc.date({ min: new Date(0), max: new Date("2100-01-01T00:00:00Z"), noInvalidDate: true }).map((d) => d.toISOString()),
}, { requiredKeys: ["tag", "digest", "version"] }).map((i) => ({ ...i })), { nil: null });
// Rolling tag tracking: on, off, or never set (off for GitHub and forge records).
const trackRolling = fc.constantFrom(true, false, undefined);
// Optional since the access review: the access of the confirmed package.
const accessText = fc.string({ maxLength: 30 });
const lastAccess = fc.option(fc.record({
  extensionId: id, version: fc.string({ maxLength: 64 }), permissions: fc.array(accessText, { maxLength: 3 }), hosts: fc.array(accessText, { maxLength: 3 }),
  scripts: fc.array(accessText, { maxLength: 3 }),
}, { requiredKeys: ["extensionId", "version", "permissions", "hosts"] }).map((a) => ({ ...a })), { nil: null });
test("an oversized release label cannot make the backup unreadable or shorten the installed tag", async () => {
  for (const length of [256, 257]) {
    const tag = "x".repeat(length);
    const record = { ...newCustomSourceRecord("https://example.org/latest.json"),
      latestNotes: { tag, text: null }, installed: { tag, digest: null, version: "1.0" } };
    const { repos: [restored] } = await parseBackup(JSON.stringify(makeBackup([record], {})));
    assert.equal(restored.installed.tag, tag);
    assert.deepEqual(restored.latestNotes, length === 256 ? record.latestNotes : undefined);
  }
});

const notes = fc.option(fc.record({ tag: fc.string({ maxLength: 256 }), text: fc.option(fc.string({ maxLength: 2000 }), { nil: null }) }), { nil: undefined });
const record = fc.record({
  owner: name, repo: name,
  template: fc.option(template, { nil: null }),
  includePrereleases: fc.boolean(),
  extensionId: fc.option(id, { nil: null }),
  installed,
  addedAt: fc.integer({ min: 0, max: 2 ** 45 }),
  paused: fc.boolean(),
  // Optional in version 4: the notes kept of the selected release (review F6).
  latestNotes: notes,
  lastAccess,
  trackRolling,
});
const lowerKey = (r) => `${r.owner}/${r.repo}`.toLowerCase();
const records = fc.uniqueArray(record, { maxLength: 5, selector: lowerKey });
// Version 4: CWS and update-URL records (keys "cws:<id>", "url:<id>").
const httpsUrl = fc.tuple(fc.constantFrom("cdn.jsdelivr.net", "gitflic.ru", "github.com"), fc.stringMatching(/^[A-Za-z0-9._~-]{0,12}$/), fc.option(fc.stringMatching(/^[a-z]=[0-9]{1,3}$/), { nil: null }))
  .map(([host, path, query]) => `https://${host}/${path}/update.xml${query ? "?" + query : ""}`);
// Optional in version 4: Pause updates and when the latest version was first seen.
const latestSeen = fc.option(fc.record({ version: fc.string({ maxLength: 64 }), at: fc.integer({ min: 0, max: 2 ** 45 }) }), { nil: null });
const sourceRecord = fc.oneof(
  fc.record({ source: fc.constant("cws"), id, name: fc.option(fc.string({ maxLength: 30 }), { nil: null }), installed, addedAt: fc.integer({ min: 0, max: 2 ** 45 }), paused: fc.boolean(), latestSeen, lastAccess }),
  fc.record({ source: fc.constant("updateUrl"), id, updateUrl: httpsUrl, name: fc.option(fc.string({ maxLength: 30 }), { nil: null }), installed, addedAt: fc.integer({ min: 0, max: 2 ** 45 }), paused: fc.boolean(), latestSeen, lastAccess }),
);
// Optional in version 4: the minimum release age.
const settings = fc.option(fc.record({ minReleaseAgeDays: fc.integer({ min: 0, max: 365 }) }).map((s) => ({ ...s })), { nil: null });
const sourceRecords = fc.uniqueArray(sourceRecord, { maxLength: 4, selector: (r) => `${r.source}:${r.id}` });
// Version 5: GitLab and Forgejo records (keys "gitlab:<host>/<path>", "forgejo:<host>/<owner>/<repo>").
// Path segments as GitLab and Forgejo name groups and projects; a last
// segment ending in ".git" or a first one that is an instance page is no
// project link, so the generator leaves those out.
const segment = fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,9}[A-Za-z0-9])?$/); // valid in every role (forges.js SEGMENT_RULES)
const forgeRecord = fc.tuple(
  fc.constantFrom("gitlab", "forgejo"),
  fc.constantFrom("gitlab.com", "codeberg.org", "git.example.org", "code.example.net:8443"),
  fc.array(segment, { minLength: 2, maxLength: 4 }),
  fc.record({ template: fc.option(template, { nil: null }), includePrereleases: fc.boolean(), extensionId: fc.option(id, { nil: null }), installed, addedAt: fc.integer({ min: 0, max: 2 ** 45 }),
    paused: fc.boolean(), latestNotes: notes, lastAccess, trackRolling }),
).map(([source, host, parts, rest]) => ({ source, host, path: (source === "forgejo" ? parts.slice(0, 2) : parts).join("/"), ...rest }))
  .filter((f) => !/\.git$/i.test(f.path) && !["-", "api", "admin", "assets", "explore", "groups", "help", "projects", "search", "users", "uploads", "dashboard", "oauth",
    "attachments", "avatars", "notifications", "org", "repo", "user", "login"].includes(f.path.split("/")[0].toLowerCase()));
const forgeKeyOf = (f) => `${f.source}:${f.host}/${f.path}`.toLowerCase();
const forgeRecords = fc.uniqueArray(forgeRecord, { maxLength: 4, selector: forgeKeyOf });
// Version 6: custom URL records (key "custom:<https URL>"), a package URL
// ("direct") or a JSON one ("json"); rolling tag tracking is on or off, never unset.
const customRecord = fc.tuple(
  fc.constantFrom("example.com", "dl.example.org:8443"),
  fc.stringMatching(/^[A-Za-z0-9_~-]{1,8}$/),
  fc.constantFrom([".crx", "direct"], [".zip", "direct"], [".json", "json"], ["", "json"]),
  fc.constantFrom("", "?channel=beta", "?a=1&b=2"),
  fc.record({ name: fc.option(fc.string({ maxLength: 200 }), { nil: null }), versionPath: fc.constantFrom(null, "release.tag"), urlPath: fc.constantFrom(null, "release.url"),
    template: fc.option(template, { nil: null }), includePrereleases: fc.boolean(), extensionId: fc.option(id, { nil: null }), installed, addedAt: fc.integer({ min: 0, max: 2 ** 45 }),
    paused: fc.boolean(), latestNotes: notes, lastAccess, trackRolling: fc.boolean() }),
).map(([host, file, [ext, mode], query, rest]) => ({ source: "customUrl", url: `https://${host}/${file}${ext}${query}`, mode, ...rest }));
const customKeyOf = (c) => `custom:${c.url}`;
const customRecords = fc.uniqueArray(customRecord, { maxLength: 3, selector: customKeyOf });
// Keys for some tracked repos and for some repos that are no longer tracked (retained).
const backupInput = fc.tuple(records, fc.array(fc.tuple(name, name), { maxLength: 2 }), fc.array(fc.nat(), { maxLength: 10 }), fc.array(fc.nat(), { maxLength: 3 }))
  .map(([recs, retained, picks, filePicks]) => {
    const keys = {};
    [...recs.map(lowerKey), ...retained.map(([o, r]) => `${o}/${r}`.toLowerCase())]
      .forEach((k, i) => { if (picks[i] !== undefined && picks[i] % 3) keys[k] = KEY_POOL[picks[i] % KEY_POOL.length]; });
    return { recs, keys, fileKeys: fileKeysOf(filePicks) };
  });

// Item 5: version 3 adds the file keys; version 4 (sources contract) the CWS
// and update-URL records; version 5 the GitLab and Forgejo records with their
// signing keys; version 6 the custom URL records with theirs.
test("property: a generated valid backup round-trips through export and parse", async () => {
  await fc.assert(
    fc.asyncProperty(backupInput, sourceRecords, settings, forgeRecords, fc.array(fc.nat(), { maxLength: 4 }), customRecords, fc.array(fc.nat(), { maxLength: 3 }), async ({ recs, keys: repoKeys, fileKeys }, srcs, set, forgeList, picks, customList, customPicks) => {
      // Some forge projects are tracked, others only have a retained key.
      const forges = forgeList.filter((f, i) => (picks[i] ?? 0) % 3 !== 2);
      const keys = { ...repoKeys };
      forgeList.forEach((f, i) => { if (picks[i] !== undefined && picks[i] % 3) keys[forgeKeyOf(f)] = KEY_POOL[picks[i] % KEY_POOL.length]; });
      const customs = customList.filter((c, i) => (customPicks[i] ?? 0) % 3 !== 2);
      customList.forEach((c, i) => { if (customPicks[i] !== undefined && customPicks[i] % 3) keys[customKeyOf(c)] = KEY_POOL[customPicks[i] % KEY_POOL.length]; });
      const exported = makeBackup([...recs, ...srcs, ...forges, ...customs], keys, new Date(0), fileKeys, set);
      // User decision: version 6 only with custom URL records or their keys,
      // version 5 only with forge records or forge keys, else version 4 without either list.
      const hasCustom = customs.length > 0 || Object.keys(keys).some((k) => k.startsWith("custom:"));
      const hasForge = hasCustom || forges.length > 0 || Object.keys(keys).some((k) => /^(gitlab|forgejo):/.test(k));
      assert.equal(exported.version, hasCustom ? 6 : hasForge ? 5 : 4);
      assert.equal("forges" in exported, hasForge);
      assert.equal("customSources" in exported, hasCustom);
      assert.equal(exported.sources.length, srcs.length);
      // Each forge record's fields as the format lists them; the optional ones only when set.
      if (hasForge) {
        assert.deepEqual(exported.forges, forges.map((f) => ({
          source: f.source, host: f.host, path: f.path, template: f.template, includePrereleases: f.includePrereleases,
          extensionId: f.extensionId, installed: f.installed, addedAt: f.addedAt, trackRolling: f.trackRolling === true,
          ...(f.paused ? { paused: true } : {}), ...(f.latestNotes ? { latestNotes: { ...f.latestNotes } } : {}), ...(f.lastAccess ? { lastAccess: f.lastAccess } : {}),
        })));
      }
      const parsed = await parseBackup(JSON.stringify(exported));
      assert.deepEqual(parsed.keys, keys);
      assert.deepEqual(parsed.fileKeys, fileKeys);
      assert.deepEqual(parsed.warnings, []);
      assert.deepEqual(parsed.settings, set);
      // What decides the rolling comparison comes back as it was in the profile.
      const rolling = (list) => list.map((r) => [r.trackRolling === true, r.installed]);
      assert.deepEqual(rolling(parsed.repos.filter((r) => r.owner)), rolling(recs));
      assert.deepEqual(rolling(parsed.repos.filter((r) => r.host)), rolling(forges));
      // A custom URL record comes back whole, without its release cache.
      assert.deepEqual(parsed.repos.filter((r) => r.url), customs.map(({ url, paused, latestNotes, lastAccess: access, ...c }) => ({
        ...newCustomSourceRecord(url), ...c, ...(paused ? { paused } : {}), ...(latestNotes ? { latestNotes: { ...latestNotes } } : {}), ...(access ? { lastAccess: access } : {}),
      })));
      assert.deepEqual(makeBackup(parsed.repos, parsed.keys, new Date(0), parsed.fileKeys, parsed.settings), exported);
    }),
    { numRuns: 150 }
  );
});

// Item 5: a version 2 backup (no fileKeys) still imports with its records and keys.
test("property: a generated valid version 2 backup parses to its records and keys, without file keys", async () => {
  await fc.assert(
    fc.asyncProperty(backupInput, async ({ recs, keys }) => {
      const { fileKeys, ...v2 } = { ...makeBackup(recs, keys, new Date(0)), version: 2 };
      const parsed = await parseBackup(JSON.stringify(v2));
      assert.deepEqual(parsed.keys, keys);
      assert.deepEqual(parsed.fileKeys, {});
      assert.deepEqual({ ...makeBackup(parsed.repos, parsed.keys, new Date(0)), version: 2, fileKeys: undefined }, { ...v2, fileKeys: undefined });
    }),
    { numRuns: 100 }
  );
});

// Version 1 (Extainium 0.1): a literal anchored pattern becomes that literal
// template, and a record's keyPkcs8 becomes the repo's key.
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
test("property: a generated valid version 1 backup parses to its literal templates and keys", async () => {
  const v1 = fc.tuple(records, fc.array(literal, { minLength: 5, maxLength: 5 }), fc.array(fc.nat(), { minLength: 5, maxLength: 5 }));
  await fc.assert(
    fc.asyncProperty(v1, async ([recs, lits, picks]) => {
      const old = recs.map((r, i) => ({
        ...r, template: undefined, pattern: "^" + escapeRegex(lits[i]) + "$",
        keyPkcs8: picks[i] % 3 ? KEY_POOL[picks[i] % 3] : null, releases: null, etag: null,
      }));
      const parsed = await parseBackup(v1Backup(old));
      assert.deepEqual(parsed.repos.map((r) => r.template), lits.slice(0, recs.length));
      assert.deepEqual(parsed.keys, Object.fromEntries(old.filter((r) => r.keyPkcs8).map((r) => [lowerKey(r), r.keyPkcs8])));
      assert.deepEqual(parsed.repos.map((r) => [r.owner, r.repo, r.includePrereleases, r.extensionId, r.installed, r.addedAt]),
        recs.map((r) => [r.owner, r.repo, r.includePrereleases, r.extensionId, r.installed, r.addedAt]));
    }),
    { numRuns: 100 }
  );
});

// Invalid values per field; the error names the field (and "import backup").
const BAD = {
  owner: ["a b", 5, "", null, "x/y"],
  repo: ["", 7, "a:b", ["r"]],
  includePrereleases: ["false", 1, null],
  extensionId: ["A".repeat(32), "abc", 5, "q".repeat(32)],
  installed: ["yes", 3, [], { tag: 1, digest: null, version: "1" }, { tag: null, digest: "md5:00", version: "1" }, { tag: null, digest: null, version: 1 }, { tag: null, digest: null, version: "x".repeat(65) },
    ...["yesterday", "", 5, null, "2026-01-01T00:00:00Z" + " ".repeat(64)].map((publishedAt) => ({ tag: null, digest: null, version: "1", publishedAt }))],
  addedAt: ["1", null, {}],
  template: ["", 5, "a/b.zip", "ext-{ver}.zip", "x".repeat(201), "a\u0001b"],
  paused: ["true", 1, null],
  trackRolling: ["true", 1, null],
};
const BAD_V1 = { pattern: [5, {}, true], keyPkcs8: [false, 5, "bm90IGEga2V5", "not base64!"] };
const BAD_KEYS = [["Bad Name", null], ["o/r/x", null], [null, "bm90IGEga2V5"], [null, "%%%"], [null, 5]];
// [extension ID or null (the key's own ID), key or null (KEY_POOL[0])]
const BAD_FILE_KEYS = [["abc", null], ["A".repeat(32), null], ["a".repeat(32), null], [null, "bm90IGEga2V5"], [null, 5], [null, "%%%"]];

test("property: a generated backup with one invalid field is rejected with an error naming that field", async () => {
  const v2Case = fc.tuple(backupInput, fc.constantFrom(...Object.keys(BAD)), fc.nat(), fc.nat()).map(([{ recs, keys }, field, i, j]) => {
    const all = recs.length ? recs : [{ owner: "o", repo: "r", template: null, includePrereleases: false, extensionId: null, installed: null, addedAt: 1 }];
    const exported = makeBackup(all, keys, new Date(0));
    exported.repos[i % all.length][field] = BAD[field][j % BAD[field].length];
    return { text: JSON.stringify(exported), field };
  });
  const v1Case = fc.tuple(records, fc.constantFrom(...Object.keys(BAD_V1)), fc.nat(), fc.nat()).map(([recs, field, i, j]) => {
    const all = (recs.length ? recs : [{ owner: "o", repo: "r", includePrereleases: false, extensionId: null, installed: null, addedAt: 1 }])
      .map((r) => ({ ...r, template: undefined, pattern: null, keyPkcs8: null }));
    all[i % all.length][field] = BAD_V1[field][j % BAD_V1[field].length];
    return { text: v1Backup(all), field };
  });
  const keyCase = fc.tuple(backupInput, fc.constantFrom(...BAD_KEYS)).map(([{ recs, keys }, [badName, badValue]]) => {
    const exported = makeBackup(recs, keys, new Date(0));
    exported.keys[badName ?? "o/r"] = badValue ?? KEY_POOL[0];
    return { text: JSON.stringify(exported), field: "keys" };
  });
  const fileKeyCase = fc.tuple(backupInput, fc.constantFrom(...BAD_FILE_KEYS, "missing")).map(([{ recs, keys, fileKeys }, bad]) => {
    const exported = makeBackup(recs, keys, new Date(0), fileKeys);
    if (bad === "missing") delete exported.fileKeys;
    else exported.fileKeys[bad[0] ?? idOfPkcs8(KEY_POOL[0])] = bad[1] ?? KEY_POOL[0];
    return { text: JSON.stringify(exported), field: "fileKeys" };
  });
  const BAD_SETTINGS = [null, 5, [], {}, { minReleaseAgeDays: -1 }, { minReleaseAgeDays: 1.5 }, { minReleaseAgeDays: "7" }, { minReleaseAgeDays: 366 }];
  const settingsCase = fc.tuple(backupInput, fc.constantFrom(...BAD_SETTINGS)).map(([{ recs, keys, fileKeys }, bad]) => {
    const exported = { ...makeBackup(recs, keys, new Date(0), fileKeys), settings: bad };
    return { text: JSON.stringify(exported), field: "settings" };
  });
  const BAD_SEEN = [null, "1.0", { version: 1, at: 0 }, { version: "1", at: "0" }, { version: "x".repeat(65), at: 0 }];
  const sourceCase = fc.tuple(backupInput, fc.constantFrom(...BAD_SEEN.map((v) => ["latestSeen", v]), ["paused", "yes"], ["paused", null]))
    .map(([{ recs, keys, fileKeys }, [field, bad]]) => {
      const exported = makeBackup([...recs, { source: "cws", id: "a".repeat(32), name: null, installed: null, addedAt: 1 }], keys, new Date(0), fileKeys);
      exported.sources[0][field] = bad;
      return { text: JSON.stringify(exported), field };
    });
  await fc.assert(
    fc.asyncProperty(fc.oneof(v2Case, v1Case, keyCase, fileKeyCase, settingsCase, sourceCase), async ({ text, field }) => {
      await assert.rejects(parseBackup(text), (e) => {
        assert.match(e.message, /^import backup: /);
        assert.ok(e.message.includes(field), `${e.message} names ${field}`);
        return true;
      });
    }),
    { numRuns: 300 }
  );
});

// ---- Format 4 or 5 (user decision 2026-12-17): format 5 only when the backup holds GitLab or Forgejo data ----

const ACCESS = { extensionId: "b".repeat(32), version: "1.0", permissions: ["storage"], hosts: ["https://example.com/*"], scripts: [] };
const NOTES = { tag: "v1", text: "Fixes" };
// A profile with a paused GitHub repo with notes and access, a store record
// with its first sighting, and a minimum release age; forge: also a paused
// Codeberg repo with notes and access. Every network request fails, so the
// import's check changes nothing it restored.
function holdProfile({ forge = false } = {}) {
  const env = fakeChrome();
  env.store.schema = 2;
  globalThis.fetch = async (url) => { throw new TypeError(`offline: ${url}`); };
  env.store.settings = { githubToken: "", minReleaseAgeDays: 3 };
  env.store["repo:o/r"] = { ...newRecord("o", "r"), template: "x-{version}.zip", extensionId: "a".repeat(32), paused: true, latestNotes: NOTES, lastAccess: { ...ACCESS, extensionId: "a".repeat(32) } };
  env.store["repo:cws:" + "c".repeat(32)] = { ...newSourceRecord("cws", "c".repeat(32)), paused: true, latestSeen: { version: "2.0", at: 1234 }, lastAccess: { ...ACCESS, extensionId: "c".repeat(32) } };
  if (forge) {
    env.store["repo:forgejo:codeberg.org/o/r"] = { ...newForgeRecord("forgejo", "codeberg.org", "o/r"), template: "y-{version}.crx", extensionId: "d".repeat(32), paused: true, latestNotes: NOTES, lastAccess: { ...ACCESS, extensionId: "d".repeat(32) } };
  }
  return env;
}
const restored = (env) => ({
  github: (({ paused, latestNotes, lastAccess }) => ({ paused, latestNotes, lastAccess }))(env.store["repo:o/r"]),
  cws: (({ paused, latestSeen, lastAccess }) => ({ paused, latestSeen, lastAccess }))(env.store["repo:cws:" + "c".repeat(32)]),
  minReleaseAgeDays: env.store.settings.minReleaseAgeDays,
});
const EXPECTED = {
  github: { paused: true, latestNotes: NOTES, lastAccess: { ...ACCESS, extensionId: "a".repeat(32) } },
  cws: { paused: true, latestSeen: { version: "2.0", at: 1234 }, lastAccess: { ...ACCESS, extensionId: "c".repeat(32) } },
  minReleaseAgeDays: 3,
};

test("a backup without GitLab or Forgejo records is format 4, without forges, and restores paused, latestSeen, latestNotes, lastAccess and the minimum age", async () => {
  holdProfile();
  const text = await exportBackup();
  const backup = JSON.parse(text);
  assert.equal(backup.version, 4, "Extainium versions that read formats 1-4 import it");
  assert.equal("forges" in backup, false);
  const fresh = holdProfile();
  for (const k of Object.keys(fresh.store)) if (k.startsWith("repo:") || k === "settings") delete fresh.store[k];
  const res = await importBackup(text);
  assert.equal(res.count, 2);
  assert.deepEqual(restored(fresh), EXPECTED);
});

test("a backup with a Codeberg record is format 5 with forges and keys, and restores its paused, latestNotes and lastAccess", async () => {
  const env = holdProfile({ forge: true });
  env.store["key:forgejo:codeberg.org/o/r"] = KEY_POOL[0];
  const text = await exportBackup();
  const backup = JSON.parse(text);
  assert.equal(backup.version, 5);
  assert.deepEqual(backup.forges.map(({ addedAt, ...f }) => f), [{
    source: "forgejo", host: "codeberg.org", path: "o/r", template: "y-{version}.crx", includePrereleases: false, extensionId: "d".repeat(32), installed: null, trackRolling: false,
    paused: true, latestNotes: NOTES, lastAccess: { ...ACCESS, extensionId: "d".repeat(32) },
  }]);
  assert.equal(backup.keys["forgejo:codeberg.org/o/r"], KEY_POOL[0]);
  const fresh = holdProfile();
  for (const k of Object.keys(fresh.store)) if (k.startsWith("repo:") || k === "settings") delete fresh.store[k];
  const res = await importBackup(text);
  assert.equal(res.count, 3);
  assert.deepEqual(restored(fresh), EXPECTED);
  const f = fresh.store["repo:forgejo:codeberg.org/o/r"];
  assert.deepEqual([f.template, f.extensionId, f.paused, f.latestNotes, f.lastAccess], ["y-{version}.crx", "d".repeat(32), true, NOTES, { ...ACCESS, extensionId: "d".repeat(32) }]);
  assert.equal(fresh.store["key:forgejo:codeberg.org/o/r"], KEY_POOL[0]);
});

// A retained forge key (its record removed) must survive the backup, and a
// format 4 reader refuses forge keys, so it makes the backup format 5.
test("a backup whose only forge data is a retained forge signing key is format 5 and keeps the key", async () => {
  const env = holdProfile();
  env.store["key:gitlab:gitlab.com/g/p"] = KEY_POOL[1];
  const backup = JSON.parse(await exportBackup());
  assert.deepEqual([backup.version, backup.forges, backup.keys["gitlab:gitlab.com/g/p"]], [5, [], KEY_POOL[1]]);
  assert.equal((await parseBackup(JSON.stringify(backup))).keys["gitlab:gitlab.com/g/p"], KEY_POOL[1]);
});

// ---- Format 6 (user decision 2026-12-26): only when the backup holds custom URL data; rolling tag tracking ----

const CUSTOM_URL = "https://example.com/ext/latest.json";
const [GH, CB, CU] = ["o/r", "forgejo:codeberg.org/o/r", `custom:${CUSTOM_URL}`];
const ROLLING_IDS = { [GH]: "a".repeat(32), [CB]: "d".repeat(32), [CU]: "e".repeat(32) };
const INSTALLED = { tag: "nightly", digest: null, version: "1.0", publishedAt: "2026-06-01T00:00:00Z" };
// A browser that runs version 1.0 of three extensions, whose GitHub, Codeberg
// and custom URL sources all republished their "nightly" build (no digest) a
// day after INSTALLED. records: tracked with these fields each, or none.
function rollingBrowser(records = null) {
  const env = fakeChrome({ extensions: Object.values(ROLLING_IDS).map((id) => ({ id, version: "1.0", name: "Example", enabled: true })) });
  env.store.schema = 2;
  for (const host of ["codeberg.org", "example.com"]) env.granted.add(`https://${host}/*`);
  const publishedAt = "2026-06-02T00:00:00Z";
  fakeGithub([{ tag: "nightly", publishedAt, assets: [{ name: "ext.crx", bytes: new Uint8Array(1) }] }]);
  fakeForge({
    api: "https://codeberg.org/api/v1/repos/o/r/releases",
    pages: [[forgejoApiRelease({ tag: "nightly", publishedAt, assets: [{ name: "ext.crx" }] })]],
    files: { [CUSTOM_URL]: () => new Response(JSON.stringify({ version: "nightly", url: "https://example.com/ext/ext.crx", published_at: publishedAt })) },
  });
  for (const r of records ? [newRecord("o", "r"), newForgeRecord("forgejo", "codeberg.org", "o/r"), newCustomSourceRecord(CUSTOM_URL)] : []) {
    const key = r.source === "customUrl" ? CU : r.source ? CB : GH;
    env.store[`repo:${key}`] = { ...r, template: "ext.crx", extensionId: ROLLING_IDS[key], installed: INSTALLED, ...records };
  }
  return env;
}
const states = async () => Object.fromEntries((await trackedView()).map((v) => [v.key, v.state]));
const every = (value) => ({ [GH]: value, [CB]: value, [CU]: value });
const rollingOf = (env) => Object.fromEntries([GH, CB, CU].map((k) => [k, env.store[`repo:${k}`].trackRolling]));

test("after a restore a republished rolling build is an update where rolling tracking was on, and none where it was off", async () => {
  for (const [trackRolling, state] of [[true, "update"], [false, "current"]]) {
    rollingBrowser({ trackRolling });
    const text = await exportBackup();
    assert.equal(JSON.parse(text).version, 6);
    const env = rollingBrowser();
    const { count, errors, warnings } = await importBackup(text);
    assert.deepEqual({ count, errors, warnings }, { count: 3, errors: [], warnings: [] });
    assert.deepEqual(rollingOf(env), every(trackRolling));
    for (const k of [GH, CB, CU]) assert.deepEqual(env.store[`repo:${k}`].installed, INSTALLED, k);
    assert.deepEqual(await states(), every(state));
  }
});

test("import over tracked records takes the backup's rolling setting; a backup from before that setting keeps theirs", async () => {
  rollingBrowser({ trackRolling: false });
  const text = await exportBackup();
  const env = rollingBrowser({ trackRolling: true });
  await importBackup(text);
  assert.deepEqual(rollingOf(env), every(false));

  const legacy = JSON.parse(text);
  for (const r of [...legacy.repos, ...legacy.forges]) {
    delete r.trackRolling;
    delete r.installed.publishedAt;
  }
  delete legacy.customSources;
  const older = rollingBrowser({ trackRolling: true });
  assert.equal((await importBackup(JSON.stringify({ ...legacy, version: 5 }))).count, 2);
  assert.deepEqual(rollingOf(older), every(true));
});

test("a backup whose only custom URL data is a retained signing key is format 6 and restores the key", async () => {
  const env = holdProfile();
  env.store[`key:${CU}`] = KEY_POOL[2];
  const text = await exportBackup();
  const backup = JSON.parse(text);
  assert.deepEqual([backup.version, backup.forges, backup.customSources], [6, [], []]);
  const fresh = holdProfile();
  await importBackup(text);
  assert.ok(fresh.store[`key:${CU}`] === KEY_POOL[2], "the retained key is restored");
});

// A custom URL's JSON names any text as its date, and a server's ETag is no
// digest: neither may make the whole backup, with its keys, unreadable.
test("an installed build with an unreadable date or a digest that is not SHA-256 is exported without them, and the backup imports", async () => {
  rollingBrowser({ installed: { ...INSTALLED, digest: "etag:abc", publishedAt: "yesterday" } });
  const { repos } = await parseBackup(await exportBackup());
  assert.deepEqual(repos.map((r) => r.installed), Array(3).fill({ tag: "nightly", digest: null, version: "1.0" }));
});

test("a version 6 backup with a malformed custom entry or key is refused naming it; version 5 knows no custom keys", async () => {
  const base = { format: "extainium-backup", version: 6, exportedAt: "2026-12-26T00:00:00.000Z", repos: [], sources: [], forges: [], keys: {}, fileKeys: {} };
  const ok = { url: CUSTOM_URL, name: null, versionPath: null, urlPath: null, template: null, includePrereleases: false, extensionId: null, installed: null, addedAt: 1, trackRolling: true };
  const read = (extra) => parseBackup(JSON.stringify({ ...base, ...extra }));
  for (const [entry, re] of [
    [null, /customSources #1: not an object/],
    [{ ...ok, url: 5 }, /customSources #1: url/],
    [{ ...ok, url: "http://example.com/a.crx" }, /customSources #1: url/],
    [{ ...ok, url: "https://user:pw@example.com/a.crx" }, /customSources #1: url/],
    [{ ...ok, url: "https://EXAMPLE.com/a.crx" }, /customSources #1: url/],
    [{ ...ok, name: 5 }, /customSources #1 \(custom:.*\): name/],
    [{ ...ok, versionPath: 5 }, /customSources #1 \(custom:.*\): versionPath/],
    [{ ...ok, urlPath: {} }, /customSources #1 \(custom:.*\): urlPath/],
    [{ ...ok, trackRolling: "no" }, /customSources #1 \(custom:.*\): trackRolling/],
    [{ ...ok, template: "a/b" }, /customSources #1 \(custom:.*\): template/],
  ]) await assert.rejects(read({ customSources: [entry] }), re, JSON.stringify(entry));
  await assert.rejects(read({ customSources: [ok, ok] }), /customSources #2 \(custom:.*\): listed twice/);
  await assert.rejects(read({}), /customSources is not a list/);
  for (const k of ["custom:http://example.com/a.crx", "custom:https://EXAMPLE.com/a.crx", `json:${CUSTOM_URL}`]) {
    await assert.rejects(read({ customSources: [], keys: { [k]: KEY_POOL[0] } }), /keys: invalid/, k);
  }
  await assert.rejects(read({ version: 5, keys: { [CU]: KEY_POOL[0] } }), /keys: invalid/);
});
