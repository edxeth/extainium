// Review update-policy-20261217-174947 (F1-F8): the hold of an update applies
// under the operation lock to every implicit install, also a retry of a
// pending hand-off; first-seen times of store and self-hosted versions are
// never later than the truth allows to offer early; backups and imports keep
// the policy fields and notes; notes follow the selected release; badge
// refreshes do not overwrite newer ones.
// Regression tests; each failed before its fix.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as manager from "../src/lib/manager.js";
import { DAY_MS } from "../src/lib/hold.js";
import { makeBackup, newRecord, newSourceRecord, parseBackup } from "../src/lib/store.js";
import { listGroupOf, nextHoldEnd, notesOf, offersInstall, popupSummary } from "../src/ui-logic.js";
import { updatesXml } from "../scripts/release-files.js";
import { friendly } from "../src/friendly.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers } from "./helpers/fake-update.js";

const { HOLD_ALARM, addRepo, checkRepo, importBackup, installRelease, installUpdate, refreshBadge, setMinReleaseAge, setPaused,
  setPrereleases, trackedView } = manager;
const FIXTURES = new URL("./fixtures/", import.meta.url);
const CRX = new Uint8Array(readFileSync(new URL("signed-rsa.crx", FIXTURES)));
const ID = JSON.parse(readFileSync(new URL("crx-fixtures.json", FIXTURES), "utf8"))["signed-rsa.crx"];
const K = "o/r";
const T = { timeout: 20000 };
const EXT = { id: ID, name: "Fixture", version: "0.1", enabled: true, installType: "normal" };
const SELF = "https://example.org/ext/update.xml";

function githubEnv({ releases = [{ tag: "v9", body: "Nine", publishedAt: new Date().toISOString(), assets: [{ name: "x-9.crx", bytes: CRX }] }], feed = null, record = true } = {}) {
  const env = fakeChrome({ extensions: [EXT] });
  env.store.schema = 2;
  if (record) env.store["repo:" + K] = { ...newRecord("o", "r"), template: "x-{version}.crx", extensionId: ID };
  const gh = fakeGithub(releases, { feed });
  return { env, gh };
}

function selfEnv() {
  const env = fakeChrome({ extensions: [{ ...EXT, updateUrl: SELF }] });
  env.store.schema = 2;
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  env.store["repo:url:" + ID] = newSourceRecord("updateUrl", ID, { updateUrl: SELF });
  return env;
}
const serve = (version, onAnswer = () => {}) => fakeUpdateServers({ files: { [SELF]: () => {
  onAnswer();
  return new Response(updatesXml({ appid: ID, version, codebase: `https://example.org/ext/${version}.crx` }));
} } });

// F1: a pending hand-off of a build that a pause or the minimum age now holds is neither offered nor counted.
test("a pending hand-off of an update that is now paused or too young is held, not offered again", T, async () => {
  const { env } = githubEnv();
  await checkRepo(K);
  await installUpdate(K);
  assert.equal((await trackedView())[0].state, "not-applied");
  await setPaused(K, true);
  let view = await trackedView();
  assert.deepEqual([view[0].state, offersInstall(view[0]), listGroupOf(view[0])], ["paused", false, "held"]);
  assert.ok(view[0].pendingInstall, "the card still explains the pending hand-off");
  assert.deepEqual([popupSummary(view).updates.length, popupSummary(view).notApplied.length], [0, 0]);
  await assert.rejects(installRelease(K), (e) => /install o\/r: updates are paused/.test(e.message)
    && friendly(e).text === "Updates of o/r are paused, so nothing was installed. Turn off Pause updates under More to update.");
  assert.equal(env.handedOff.length, 1, "not handed off again");
  await setPaused(K, false);
  await setMinReleaseAge(1);
  view = await trackedView();
  assert.deepEqual([view[0].state, offersInstall(view[0])], ["waiting", false]);
});

// F2: the card's Update (installRelease without a release) decides under the operation lock.
test("a card's Update queued behind a pause installs nothing; an explicit release still installs", T, async () => {
  const { env } = githubEnv();
  await checkRepo(K);
  let unlock;
  const gate = new Promise((r) => { unlock = r; });
  const { promise: held, resolve: locked } = Promise.withResolvers();
  const holding = navigator.locks.request("extainium-op", async () => { locked(); await gate; });
  await held;
  const pausing = setPaused(K, true);
  const card = installRelease(K, undefined);
  unlock();
  await holding;
  await pausing;
  await assert.rejects(card, /updates are paused/);
  assert.equal(env.handedOff.length, 0);
  assert.equal((await installRelease(K, "v9")).version, "1.0", "Install a specific release is explicit");
});

test("an install of a self-hosted update that the check finds too young installs nothing", T, async () => {
  const env = selfEnv();
  serve("1.0");
  await setMinReleaseAge(1);
  await assert.rejects(installRelease("url:" + ID), (e) => /install url:\S+: 1\.0 is held back until /.test(e.message)
    && friendly(e).text.startsWith("1.0 is not offered before "));
  assert.equal(env.handedOff.length, 0);
});

// F3: a record from before latestSeen is not offered early.
test("an older store record without a first-seen time waits from its last check, and a failed check keeps that time", T, async () => {
  const env = fakeChrome({ extensions: [EXT] });
  env.store.schema = 2;
  const checkedAt = Date.now() - 1000;
  env.store["repo:cws:" + ID] = { ...newSourceRecord("cws", ID), latest: { version: "9", codebase: "https://example.org/a.crx", size: null, hash: null }, checkedAt };
  fakeGithub([]);
  fakeUpdateServers({});
  await setMinReleaseAge(7);
  let [v] = await trackedView();
  assert.deepEqual([v.state, v.hold], ["waiting", { kind: "waiting", until: checkedAt + 7 * DAY_MS }]);
  await assert.rejects(checkRepo("cws:" + ID), /no host permission/);
  assert.deepEqual(env.store["repo:cws:" + ID].latestSeen, { version: "9", at: checkedAt });
  [v] = await trackedView();
  assert.deepEqual(v.hold, { kind: "waiting", until: checkedAt + 7 * DAY_MS }, "a failed check does not move the wait");
});

// F4: a version is first seen when its answer arrives, not when the check started.
test("a slow check records a new version as seen when its answer arrived", T, async () => {
  const env = selfEnv();
  let arrived = 0;
  serve("1.0", () => { arrived = Date.now() + 10 * 60 * 1000; });
  const realNow = Date.now;
  Date.now = () => (arrived ? arrived : realNow());
  try {
    await checkRepo("url:" + ID);
  } finally {
    Date.now = realNow;
  }
  assert.equal(env.store["repo:url:" + ID].latestSeen.at, arrived);
});

// F5: restoring onto a tracked store record takes its pause and the earlier sighting of the same version.
test("importing a backup onto a tracked store record restores Pause updates and an earlier first sighting of its version", T, async () => {
  const env = fakeChrome();
  env.store.schema = 2;
  fakeGithub([]);
  fakeUpdateServers({});
  const key = "repo:cws:" + ID;
  const current = { ...newSourceRecord("cws", ID), latest: { version: "9", codebase: null, size: null, hash: null }, latestSeen: { version: "9", at: 55 } };
  const backup = (paused, latestSeen) => JSON.stringify(makeBackup([{ ...current, paused, latestSeen }], {}, new Date(0), {}));
  env.store[key] = { ...current, paused: false };
  await importBackup(backup(true, { version: "9", at: 1234 }));
  assert.deepEqual([env.store[key].paused, env.store[key].latestSeen], [true, { version: "9", at: 55 }], "the earlier sighting stays");
  await importBackup(backup(false, { version: "9", at: 10 }));
  assert.deepEqual([env.store[key].paused, env.store[key].latestSeen], [false, { version: "9", at: 10 }]);
  await importBackup(backup(false, { version: "8", at: 1 }));
  assert.deepEqual(env.store[key].latestSeen, { version: "9", at: 10 }, "another version's sighting is not taken");
});

// F6: the notes kept of a release go along in a backup.
test("a backup round-trips the release notes a GitHub record keeps, and rejects malformed ones", async () => {
  const rec = { ...newRecord("o", "r"), latestNotes: { tag: "v9", text: "Nine" } };
  const exported = makeBackup([rec, { ...newRecord("o", "s"), latestNotes: { tag: "v1", text: null } }], {}, new Date(0), {});
  assert.deepEqual(exported.repos.map((r) => r.latestNotes), [{ tag: "v9", text: "Nine" }, { tag: "v1", text: null }]);
  const parsed = await parseBackup(JSON.stringify(exported));
  assert.deepEqual(parsed.repos.map((r) => r.latestNotes), [{ tag: "v9", text: "Nine" }, { tag: "v1", text: null }]);
  for (const bad of [null, "Nine", { tag: 9, text: "x" }, { tag: "v9", text: 5 }, { tag: "v9", text: "x".repeat(2001) }]) {
    const b = { ...exported, repos: [{ ...exported.repos[0], latestNotes: bad }] };
    await assert.rejects(parseBackup(JSON.stringify(b)), /import backup: repo #1 \(o\/r\): latestNotes/);
  }
});

test("importing a backup restores the notes of a repo when its check fails", T, async () => {
  const { env } = githubEnv({ record: false });
  globalThis.fetch = async () => new Response("offline", { status: 503 });
  await importBackup(JSON.stringify(makeBackup([{ ...newRecord("o", "r"), latestNotes: { tag: "v9", text: "Nine" } }], {}, new Date(0), {})));
  assert.deepEqual(env.store["repo:" + K].latestNotes, { tag: "v9", text: "Nine" });
});

// F7: notes follow the selected release.
test("a repo added with a chosen file shows the notes of its release", T, async () => {
  githubEnv({ record: false });
  await addRepo(K, { tag: "v9", name: "x-9.crx" });
  assert.equal(notesOf((await trackedView())[0]), "Nine");
});

test("a recheck of a cache without notes reads the releases although the feed is unchanged", T, async () => {
  const { env, gh } = githubEnv({ feed: true });
  await checkRepo(K);
  delete env.store["repo:" + K].latestNotes;
  gh.requests.length = 0;
  await checkRepo(K);
  assert.ok(gh.requests.some((r) => r.url.startsWith("https://api.github.com/")), "the API is asked");
  assert.equal(notesOf((await trackedView())[0]), "Nine");
});

test("a selection change to a cached release reads that release's notes", T, async () => {
  const { env } = githubEnv({ releases: [
    { tag: "v10b1", body: "Beta", prerelease: true, publishedAt: new Date().toISOString(), assets: [{ name: "x-10b1.crx", bytes: CRX }] },
    { tag: "v9", body: "Nine", publishedAt: new Date(Date.now() - DAY_MS).toISOString(), assets: [{ name: "x-9.crx", bytes: CRX }] },
  ] });
  await checkRepo(K);
  assert.equal(notesOf((await trackedView())[0]), "Nine");
  await setPrereleases(K, true);
  assert.deepEqual(env.store["repo:" + K].latestNotes, { tag: "v10b1", text: "Beta" });
});

// F8: badge refreshes are ordered, so an older one cannot overwrite a newer decision.
// Waits until done() holds, then lets the operation that made it true run on (its own badge refresh).
async function settle(done) {
  while (!done()) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 20));
}

async function slowRefresh() {
  const orig = chrome.action.setBadgeBackgroundColor;
  let unblock;
  const gate = new Promise((r) => { unblock = r; });
  const { promise: started, resolve: entered } = Promise.withResolvers();
  let first = true;
  chrome.action.setBadgeBackgroundColor = async (arg) => {
    if (first) { first = false; entered(); await gate; }
    return orig(arg);
  };
  const done = refreshBadge();
  await started;
  return { done, unblock };
}

test("an older badge refresh in flight does not restore the badge after a pause", T, async () => {
  const { env } = githubEnv();
  await checkRepo(K);
  const slow = await slowRefresh();
  const pausing = setPaused(K, true);
  await settle(() => env.store["repo:" + K].paused === true);
  slow.unblock();
  await Promise.all([slow.done, pausing]);
  assert.equal(env.badge, "");
});

test("an older badge refresh in flight does not replace the alarm of a sooner wait end", T, async () => {
  const published = Date.now();
  const { env } = githubEnv({ releases: [{ tag: "v9", body: "Nine", publishedAt: new Date(published).toISOString(), assets: [{ name: "x-9.crx", bytes: CRX }] }] });
  await checkRepo(K);
  await setMinReleaseAge(10);
  const slow = await slowRefresh();
  const shorter = setMinReleaseAge(1);
  await settle(() => env.store.settings.minReleaseAgeDays === 1);
  slow.unblock();
  await Promise.all([slow.done, shorter]);
  assert.equal(env.alarms.get(HOLD_ALARM).when, published + DAY_MS + 1000);
});

// F9 (decision for the popup and the Extensions page timers): the soonest wait end.
test("the next wait end of a view is the soonest waiting update's, or null", () => {
  const w = (until) => ({ state: "waiting", hold: { kind: "waiting", until } });
  assert.equal(nextHoldEnd([w(30), { state: "update", hold: null }, w(20), { state: "paused", hold: { kind: "paused" } }]), 20);
  assert.equal(nextHoldEnd([{ state: "paused", hold: { kind: "paused" } }]), null);
  assert.equal(nextHoldEnd([]), null);
});
