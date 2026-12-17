// Release notes before Update, the minimum release age and Pause updates
// (feature "release notes and update control"): the pure rules (release
// notes capping, link segments, the hold) as properties, and their agreement
// across trackedView, the badge, the popup summary, the list sections and
// installUpdate (Update all) through the fakes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { NOTES_MAX_LENGTH, releaseNotes } from "../src/lib/releases.js";
import { DAY_MS, MIN_RELEASE_AGE_MAX_DAYS, checkMinReleaseAge, updateHold } from "../src/lib/hold.js";
import { getSettings, newRecord, newSourceRecord } from "../src/lib/store.js";
import { CWS_ORIGINS } from "../src/lib/sources.js";
import { listGroupOf, listGroups, notesOf, noteSegments, offersInstall, popupSummary } from "../src/ui-logic.js";
import { updatesXml } from "../scripts/release-files.js";
import { friendly } from "../src/friendly.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers } from "./helpers/fake-update.js";

const { HOLD_ALARM, checkAll, checkRepo, exportBackup, importBackup, installRelease, installUpdate, refreshBadge, setMinReleaseAge, setPaused, trackedView } = manager;
const FIXTURES = new URL("./fixtures/", import.meta.url);
const CRX = new Uint8Array(readFileSync(new URL("signed-rsa.crx", FIXTURES)));
const ID = JSON.parse(readFileSync(new URL("crx-fixtures.json", FIXTURES), "utf8"))["signed-rsa.crx"];
const K = "o/r";
const T = { timeout: 20000 };

// ---- releaseNotes: what a record keeps of a release body ----

const normalized = (s) => s.replace(/\r\n?/g, "\n").trim();
const noComment = fc.string({ unit: "binary", maxLength: 3000 }).filter((s) => !s.includes("<!--"));

// Requirement: cached notes stay small (one release per record, capped).
test("property: release notes never exceed the cap and are never cut inside a surrogate pair", () => {
  const body = fc.oneof(
    fc.string({ unit: "binary", maxLength: 5000 }),
    // Rare boundary: an astral character exactly at the cut.
    fc.tuple(fc.integer({ min: NOTES_MAX_LENGTH - 4, max: NOTES_MAX_LENGTH + 2 }), fc.string({ unit: "binary", minLength: 1, maxLength: 10 }))
      .map(([n, tail]) => "a".repeat(n) + "😀" + tail),
  );
  fc.assert(fc.property(body, (b) => {
    const notes = releaseNotes(b);
    if (notes === null) return;
    assert.ok(notes.length <= NOTES_MAX_LENGTH, `length ${notes.length}`);
    if (b.isWellFormed()) assert.ok(notes.isWellFormed(), "no lone surrogate");
  }));
});

test("property: notes within the cap are the body with LF line ends, trimmed; longer ones are its start and an ellipsis", () => {
  fc.assert(fc.property(noComment, (b) => {
    const text = normalized(b);
    const notes = releaseNotes(b);
    if (!text) return assert.equal(notes, null);
    if (text.length <= NOTES_MAX_LENGTH) return assert.equal(notes, text);
    assert.ok(notes.endsWith("…"));
    assert.ok(text.startsWith(notes.slice(0, -1)), "a prefix of the body");
  }));
});

test("release notes drop HTML comments such as GitHub's generated-notes marker; no text gives null", () => {
  assert.equal(releaseNotes("<!-- Release notes generated using configuration in .github/release.yml -->\r\n\r\n## What's Changed\r\n* Fix"), "## What's Changed\n* Fix");
  assert.equal(releaseNotes("a <!-- open to the end"), "a");
  for (const b of [null, undefined, 5, "", "  \n ", "<!-- only -->"]) assert.equal(releaseNotes(b), null, JSON.stringify(b));
});

// ---- noteSegments: links in notes without HTML ----

const urlChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCXYZ0123456789-/._%=&#+");
const url = fc.tuple(fc.constantFrom("https://", "http://"), fc.constantFrom("github.com", "example.org", "a.b.example.net:8443"),
  fc.string({ unit: urlChar, maxLength: 20 }), fc.constantFrom(..."abz09"))
  .map(([scheme, host, path, end]) => `${scheme}${host}/${path}${end}`);
const noteText = fc.array(fc.oneof(fc.string({ maxLength: 12 }), url, url.map((u) => `[x](${u})`), url.map((u) => `<${u}>.`),
  fc.constantFrom("javascript:alert(1)", "https://", "http://[", "data:text/html,<b>", "<a href=x>")), { maxLength: 8 }).map((parts) => parts.join(" "));

test("property: note segments give the text back, and every link is the http(s) URL it shows", () => {
  fc.assert(fc.property(noteText, (text) => {
    const segs = noteSegments(text);
    assert.equal(segs.map((s) => s.text).join(""), text);
    for (const s of segs.filter((x) => "href" in x)) {
      assert.equal(s.href, s.text);
      assert.match(s.href, /^https?:\/\//);
      assert.ok(["https:", "http:"].includes(new URL(s.href).protocol));
    }
  }));
});

test("property: a URL in notes, bare, in Markdown or before a full stop, is linked alone", () => {
  fc.assert(fc.property(url, fc.constantFrom((u) => `see ${u} now`, (u) => `[label](${u})`, (u) => `<${u}>`, (u) => `at ${u}.`), (u, wrap) => {
    assert.deepEqual(noteSegments(wrap(u)).filter((s) => s.href).map((s) => s.href), [u]);
  }));
  assert.deepEqual(noteSegments("javascript:alert(1) data:text/html,x"), [{ text: "javascript:alert(1) data:text/html,x" }]);
});

// ---- updateHold: the minimum release age and Pause updates ----

test("property: an update waits exactly while it is younger than the minimum age in whole UTC days; a pause always holds", () => {
  const ms = fc.integer({ min: 0, max: 4e12 });
  fc.assert(fc.property(ms, fc.integer({ min: 0, max: MIN_RELEASE_AGE_MAX_DAYS }), fc.integer({ min: -3 * DAY_MS, max: 400 * DAY_MS }), (since, days, age) => {
    const now = since + age;
    // Independent oracle: calendar arithmetic on UTC dates.
    const until = new Date(since);
    until.setUTCDate(until.getUTCDate() + days);
    const hold = updateHold({ paused: false, since, minAgeDays: days, now });
    if (days > 0 && now < until.getTime()) assert.deepEqual(hold, { kind: "waiting", until: until.getTime() });
    else assert.equal(hold, null);
    assert.deepEqual(updateHold({ paused: true, since, minAgeDays: days, now }), { kind: "paused" });
  }));
  // Boundaries: the exact end, and an unknown date.
  assert.equal(updateHold({ paused: false, since: 0, minAgeDays: 1, now: DAY_MS }), null);
  assert.deepEqual(updateHold({ paused: false, since: 0, minAgeDays: 1, now: DAY_MS - 1 }), { kind: "waiting", until: DAY_MS });
  for (const since of [null, NaN]) assert.equal(updateHold({ paused: false, since, minAgeDays: 7, now: 0 }), null);
});

test("property: the minimum release age takes whole days from 0 to the maximum, and nothing else", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: MIN_RELEASE_AGE_MAX_DAYS }), (d) => assert.equal(checkMinReleaseAge(d), d)));
  const bad = fc.oneof(fc.integer({ max: -1 }), fc.integer({ min: MIN_RELEASE_AGE_MAX_DAYS + 1 }), fc.double().filter((x) => !Number.isInteger(x)),
    fc.constantFrom("7", null, undefined, true, [], {}));
  fc.assert(fc.property(bad, (d) => assert.throws(() => checkMinReleaseAge(d), /minimum release age/)));
});

// friendly.js matches these messages by their wording (AGENTS.md).
test("the setting and Pause updates errors read as plain text, not the generic text", () => {
  const generic = friendly("something no rule knows").text;
  assert.throws(() => checkMinReleaseAge(-1), (e) => friendly(e).text === "Enter a whole number of days from 0 to 365; 0 offers updates at once.");
  assert.notEqual(friendly('pause updates of o/r: not true or false: "yes"').text, generic);
});

// ---- agreement across the card, sections, popup, badge and Update all ----

const iso = (ms) => new Date(ms).toISOString();

// Tracks o/r, linked to the installed fixture extension at 0.1, release v9 published at publishedAt.
function githubProfile({ publishedAt = "2026-01-01T00:00:00Z", body = null, record = {} } = {}) {
  const env = fakeChrome({ extensions: [{ id: ID, name: "Fixture", version: "0.1", enabled: true, installType: "normal" }] });
  env.store.schema = 2;
  env.store["repo:" + K] = { ...newRecord("o", "r"), template: "x-{version}.crx", extensionId: ID, ...record };
  const gh = fakeGithub([{ tag: "v9", publishedAt, body, assets: [{ name: "x-9.crx", bytes: CRX }] }]);
  return { env, gh };
}

// Where each surface puts the only record: its state, list section, the badge count and the popup's update count.
async function surfaces() {
  const view = await trackedView();
  const [v] = view;
  const badge = await refreshBadge();
  return { v, state: v.state, group: listGroupOf(v), badge, popup: popupSummary(view).updates.length };
}

// Requirement: a paused record is checked but offers no update anywhere, and says so; unpaused it offers it again.
test("a paused record is still checked, offers no update on the card, in the sections, badge, popup or Update all", T, async () => {
  const { env } = githubProfile();
  await checkRepo(K);
  assert.equal((await surfaces()).state, "update");
  await setPaused(K, true);
  const s = await surfaces();
  assert.deepEqual([s.state, s.group, s.badge, s.popup, s.v.hold], ["paused", "held", 0, 0, { kind: "paused" }]);
  assert.equal(offersInstall(s.v), false, "the card offers no Update");
  assert.ok(listGroups([s.v]).some((g) => g.id === "held"));
  const checkedAt = env.store["repo:" + K].checkedAt;
  await new Promise((r) => setTimeout(r, 2));
  await checkAll();
  assert.ok(env.store["repo:" + K].checkedAt > checkedAt, "still checked");
  assert.equal(await installUpdate(K), null, "Update all skips it");
  assert.equal(env.handedOff.length, 0);
  await setPaused(K, false);
  const after = await surfaces();
  assert.deepEqual([after.state, after.group, after.badge, after.popup], ["update", "updates", 1, 1]);
  await assert.rejects(setPaused(K, "yes"), /pause updates of o\/r: not true or false/);
});

// Requirement: the popup's held-back line counts a paused update, not a paused record with nothing newer.
test("the popup's held-back line counts a paused update only while there is one", T, async () => {
  const { env } = githubProfile({ record: { paused: true } });
  await checkRepo(K);
  let summary = popupSummary(await trackedView());
  assert.deepEqual([summary.headline, summary.heldLine], ["All up to date", "1 update held back"]);
  env.extensions[0].version = "9"; // the browser runs the latest release (tag v9): the paused record is current
  const view = await trackedView();
  summary = popupSummary(view);
  assert.deepEqual([view[0].state, summary.state, summary.heldLine], ["current", "current", ""]);
});

// Requirement: an explicit install of a held release still works.
test("Install a specific release still installs the release a pause holds back", T, async () => {
  const { env } = githubProfile({ record: { paused: true } });
  await checkRepo(K);
  assert.equal((await trackedView())[0].state, "paused");
  const res = await installRelease(K, "v9");
  assert.equal(res.version, "1.0");
  assert.equal(env.handedOff.length, 1);
});

// Requirement: an update younger than N days is not offered yet, and the card knows when it will be (GitHub: the publish date).
test("a GitHub release younger than the minimum age waits until its publish date plus N days, then counts everywhere", T, async () => {
  const published = Date.now() - 2 * DAY_MS;
  const { env } = githubProfile({ publishedAt: iso(published) });
  await checkRepo(K);
  assert.equal((await getSettings()).minReleaseAgeDays, 0, "off by default");
  await setMinReleaseAge(3);
  let s = await surfaces();
  assert.deepEqual([s.state, s.group, s.badge, s.popup], ["waiting", "held", 0, 0]);
  assert.deepEqual(s.v.hold, { kind: "waiting", until: published + 3 * DAY_MS });
  assert.equal(offersInstall(s.v), false, "the card offers no Update yet");
  assert.equal(await installUpdate(K), null, "Update all skips it");
  // The badge counts it once the wait ends, without waiting for the next 6-hour check.
  assert.equal(env.alarms.get(HOLD_ALARM).when, published + 3 * DAY_MS + 1000);
  await setMinReleaseAge(2);
  s = await surfaces();
  assert.deepEqual([s.state, s.badge, s.popup], ["update", 1, 1], "two days old: offered");
  assert.equal(offersInstall(s.v), true);
  await assert.rejects(setMinReleaseAge(-1), /minimum release age/);
  assert.equal((await getSettings()).minReleaseAgeDays, 2);
});

// Requirement: for store and update-URL sources the age counts from when Extainium first saw the version.
test("a self-hosted update waits from when a check first saw its version; a newer version starts a new wait", T, async () => {
  const SELF = "https://example.org/ext/update.xml";
  const env = fakeChrome({ extensions: [{ id: ID, name: "Fixture", version: "0.1", enabled: true, installType: "normal", updateUrl: SELF }] });
  env.store.schema = 2;
  env.setPlatform("android");
  for (const o of CWS_ORIGINS) env.granted.add(o);
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  env.store["repo:url:" + ID] = newSourceRecord("updateUrl", ID, { updateUrl: SELF });
  const serve = (version) => fakeUpdateServers({ files: { [SELF]: updatesXml({ appid: ID, version, codebase: `https://example.org/ext/${version}.crx` }) } });
  serve("1.0");
  await setMinReleaseAge(1);
  const before = Date.now();
  await checkRepo("url:" + ID);
  const seen = env.store["repo:url:" + ID].latestSeen;
  assert.equal(seen.version, "1.0");
  assert.ok(seen.at >= before);
  let [v] = await trackedView();
  assert.deepEqual([v.state, v.hold], ["waiting", { kind: "waiting", until: seen.at + DAY_MS }]);
  await checkRepo("url:" + ID);
  assert.deepEqual(env.store["repo:url:" + ID].latestSeen, seen, "a recheck keeps the first sighting");
  // An older record (no latestSeen) whose stored latest is that version: seen at its last check.
  const old = env.store["repo:url:" + ID];
  delete old.latestSeen;
  old.checkedAt = before - 5 * DAY_MS;
  await checkRepo("url:" + ID);
  assert.deepEqual(env.store["repo:url:" + ID].latestSeen, { version: "1.0", at: before - 5 * DAY_MS });
  assert.equal((await trackedView())[0].state, "update");
  serve("1.1");
  await checkRepo("url:" + ID);
  assert.equal(env.store["repo:url:" + ID].latestSeen.version, "1.1");
  [v] = await trackedView();
  assert.equal(v.state, "waiting");
});

// Requirement: release notes of the offered update, kept small and only for the selected release.
test("a check keeps the notes of the selected release only, and the view shows them for an update", T, async () => {
  const { env, gh } = githubProfile({ body: "## Changes\r\n- fix https://example.org/x" });
  gh.releases.push({ tag: "v1", publishedAt: "2025-01-01T00:00:00Z", body: "old notes", assets: [{ name: "x-1.crx", bytes: CRX }] });
  await checkRepo(K);
  const rec = env.store["repo:" + K];
  assert.deepEqual(rec.latestNotes, { tag: "v9", text: "## Changes\n- fix https://example.org/x" });
  assert.ok(rec.releases.every((r) => !("notes" in r)), "release caches hold no notes");
  const [v] = await trackedView();
  assert.equal(notesOf(v), "## Changes\n- fix https://example.org/x");
  await setPaused(K, true);
  assert.equal(notesOf((await trackedView())[0]), rec.latestNotes.text, "a held update shows its notes too");
  env.install(ID, "9.0");
  const current = (await trackedView())[0];
  assert.deepEqual([current.state, notesOf(current)], ["current", null]);
});

// Requirement: notes survive a recheck whose pages GitHub answers 304, and an older cache without notes is read again once.
test("a recheck answered 304 keeps the notes; a cache from before notes reads the releases again", T, async () => {
  const { env, gh } = githubProfile({ body: "notes" });
  await checkRepo(K);
  const rec = env.store["repo:" + K];
  env.store["repo:" + K] = { ...rec, fullCheckAt: 0 }; // a full check is due
  gh.requests.length = 0;
  await checkRepo(K);
  const api = gh.requests.filter((r) => r.url.startsWith("https://api.github.com/"));
  assert.ok(api.length && api.every((r) => r.headers["If-None-Match"]), "revalidated");
  assert.deepEqual(env.store["repo:" + K].latestNotes, { tag: "v9", text: "notes" });
  const { latestNotes, ...older } = env.store["repo:" + K];
  env.store["repo:" + K] = { ...older, fullCheckAt: 0 };
  gh.requests.length = 0;
  await checkRepo(K);
  assert.ok(gh.requests.filter((r) => r.url.startsWith("https://api.github.com/")).every((r) => !r.headers["If-None-Match"]), "read again");
  assert.deepEqual(env.store["repo:" + K].latestNotes, { tag: "v9", text: "notes" });
});

// Requirement: Pause updates, the first-seen times and the minimum release age survive export and import.
test("a backup round-trips Pause updates, first-seen times and the minimum release age", T, async () => {
  const { env } = githubProfile({ record: { paused: true } });
  env.store["repo:cws:" + "b".repeat(32)] = { ...newSourceRecord("cws", "b".repeat(32)), paused: true, latestSeen: { version: "2.0", at: 1234 } };
  await setMinReleaseAge(5);
  const text = await exportBackup();
  const fresh = fakeChrome();
  fresh.store.schema = 2;
  fakeGithub([]);
  fakeUpdateServers({});
  await importBackup(text);
  assert.equal(fresh.store["repo:" + K].paused, true);
  assert.equal(fresh.store["repo:cws:" + "b".repeat(32)].paused, true);
  assert.deepEqual(fresh.store["repo:cws:" + "b".repeat(32)].latestSeen, { version: "2.0", at: 1234 });
  assert.equal((await getSettings()).minReleaseAgeDays, 5);
});
