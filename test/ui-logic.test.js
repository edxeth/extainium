// The extension pages' decisions (src/ui-logic.js), fed with real trackedView
// entries where they judge records (closure review F15: regression tests for
// F1, F5, F6, F7, F12 and F14 of the sources reviews).

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";
import { CWS_ORIGINS, EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { updatesXml } from "../scripts/release-files.js";
import {
  addOrigins, askOrigins, canReloadSelf, cardId, checkLine, fileInstallStatus, restartTip, isFileInstallEvent, isSelfEntry, listFilter, listGroups, lookupGate, notAppliedSuffix, installLabelFor, linkOrigins, offersInstall, runUpdateBatch, popupSummary,
  previewTitle, sourceLatest,
  cardErrors, popupRowErrors, popupUpdateOrigins, popupUpdates, updateQueue, updateTabHash, updateTabToken, waitingForBrowser,
} from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { JUST_BLACK, REAL_APPS, fakeUpdateServers, fixtureText } from "./helpers/fake-update.js";

const { checkAll, checkRepo, previewAdd, removeRepo, setTemplate, trackInstalled, trackedView } = manager;
const ID = "a".repeat(32);
const MV2_UBO = "cjpalhdlnbpafiamejdnhcphjbkeiagm"; // the store answers noupdate (fixture)
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const SELF_URL = "https://example.org/ext/update.xml";
const CWS_URL = "https://clients2.google.com/service/update2/crx";

function profile(extensions = []) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  env.setPlatform("android");
  for (const o of CWS_ORIGINS) env.granted.add(o);
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  return env;
}

// ---- Malware flag on an installed update-URL item (card and Add preview Latest tile) ----

// An update-URL server's noupdate for the installed version keeps that version as latest
// (manager foundOf); with _malware="true" the Latest tile says flagged, not the version.
test("the Latest tile of a card and an Add preview shows the malware flag over a kept version", async () => {
  const EDGE_ID = "d".repeat(32);
  const env = profile([
    { id: RSA_ID, version: "0.9", name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL },
    { id: EDGE_ID, version: "2.0.3", name: "Edge item", enabled: true, installType: "normal" },
  ]);
  env.granted.add("https://edge.microsoft.com/*");
  const flagged = (id) => `<?xml version="1.0"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0"><app appid="${id}"><updatecheck status="noupdate" _malware="true"/></app></gupdate>`;
  fakeUpdateServers({ files: { [SELF_URL]: flagged(RSA_ID), [EDGE_UPDATE_URL]: flagged(EDGE_ID) } });
  const p = await previewAdd(`https://microsoftedge.microsoft.com/addons/detail/edge-item/${EDGE_ID}`);
  assert.deepEqual([p.latest && p.latest.version, p.installed.version], ["2.0.3", "2.0.3"], "the preview keeps the installed version");
  assert.deepEqual(sourceLatest(p.latest, p.unavailable), { note: "Not offered: the store flags it as malware" });
  await trackInstalled(RSA_ID);
  const [view] = await trackedView();
  assert.deepEqual([view.latest && view.latest.version, view.ext.version], ["0.9", "0.9"], "the card keeps the installed version");
  assert.deepEqual(sourceLatest(view.latest, view.record.unavailable), { note: "Not offered: the store flags it as malware" });
});

test("the Latest tile shows the version for an unflagged noupdate and a build, not offered without one, nothing before a check", () => {
  assert.deepEqual(sourceLatest({ version: "0.9", codebase: null, size: null, hash: null }, null), { version: "0.9", size: null });
  assert.deepEqual(sourceLatest({ version: "3", size: 6593 }, null), { version: "3", size: 6593 });
  assert.deepEqual(sourceLatest(null, { malware: false }), { note: "Not offered to this browser" });
  assert.deepEqual(sourceLatest(null, { malware: true }), { note: "Not offered: the store flags it as malware" });
  assert.equal(sourceLatest(null, null), null);
});

// ---- F1: Add requests the store's hosts in its gesture ----

test("the Add form requests the store's hosts for a bare ID and both store link forms, nothing for a GitHub repo", () => {
  for (const input of [ID, `https://chromewebstore.google.com/detail/name/${ID}`, `https://chrome.google.com/webstore/detail/name/${ID}`]) {
    assert.deepEqual(addOrigins(input), CWS_ORIGINS, input);
  }
  for (const input of ["gorhill/uBlock", "https://github.com/gorhill/uBlock", "not a source"]) assert.deepEqual(addOrigins(input), [], input);
});

// An Edge Add-ons link is checked at once with Microsoft's update service.
test("the Add form requests the Edge update service's host for an Edge Add-ons link", () => {
  assert.deepEqual(addOrigins(`https://microsoftedge.microsoft.com/addons/detail/name/${ID}`), ["https://edge.microsoft.com/*"]);
});

// Linking checks the project at once; what the link form refuses must not raise a prompt.
test("the link form requests a forge project's instance, and nothing for GitHub or input it refuses", () => {
  assert.deepEqual(linkOrigins("https://gitlab.com/g/p"), ["https://gitlab.com/*"]);
  assert.deepEqual(linkOrigins("https://codeberg.org/o/r"), ["https://codeberg.org/*"]);
  assert.deepEqual(linkOrigins("forgejo:https://git.example.org:8443/o/r"), ["https://git.example.org/*"]);
  for (const input of ["o/r", "https://github.com/o/r", ID, "custom:https://example.com/a.crx", "not a source", ""]) assert.deepEqual(linkOrigins(input), [], input);
});

test("asking for origins requests them at once; a decline stops Add and Track, while Check and Install go on", async () => {
  const calls = [];
  const answer = (granted) => (req) => { calls.push(req); return Promise.resolve(granted); };
  const asked = askOrigins(answer(false), CWS_ORIGINS, { required: true });
  assert.deepEqual(calls, [{ origins: CWS_ORIGINS }], "requested synchronously, inside the gesture");
  await assert.rejects(asked, /^Error: grant access: clients2\.google\.com, clients2\.googleusercontent\.com was not granted$/);
  assert.equal(await askOrigins(answer(true), CWS_ORIGINS, { required: true }), true);
  // F12: a declined (possibly stale) redirect origin does not block a check; the lib reports what it needs.
  assert.equal(await askOrigins(answer(false), ["https://old.example.net/*"], { required: false }), false);
  calls.length = 0;
  assert.equal(await askOrigins(answer(false), [], { required: true }), true);
  assert.deepEqual(calls, [], "nothing to ask");
});

// ---- F7: the Installed tab's link finds the right card ----

test("card ids differ for every two record keys, also where GitHub names differ only in - and /", () => {
  assert.notEqual(cardId("a/b-c"), cardId("a-b/c"));
  const key = fc.oneof(
    fc.tuple(fc.stringMatching(/^[a-z0-9_.-]{1,8}$/), fc.stringMatching(/^[a-z0-9_.-]{1,8}$/)).map(([o, r]) => `${o}/${r}`),
    fc.stringMatching(/^[a-p]{32}$/).map((id) => `cws:${id}`),
    fc.string(),
  );
  fc.assert(fc.property(key, key, (a, b) => a === b || cardId(a) !== cardId(b)));
  fc.assert(fc.property(key, (k) => /^card-[A-Za-z0-9_]*$/.test(cardId(k))));
});

test("the saved failure names the card's install action only when offered", () => {
  const view = { canInstall: true, state: "current" };
  assert.equal(installLabelFor(view, null), "Reinstall");
  assert.equal(installLabelFor({ ...view, state: "update" }, null), "Update");
  assert.equal(installLabelFor({ ...view, state: "not-applied" }, null), "Install again");
  assert.equal(installLabelFor({ ...view, state: "not-installed" }, null), "Install");
  for (const state of ["paused", "waiting", "identity-change"]) {
    assert.equal(installLabelFor({ ...view, state }, null), null);
  }
  assert.equal(installLabelFor({ ...view, canInstall: false }, null), null);
  assert.equal(installLabelFor(view, { version: "2" }), null);
});

// ---- F6: a card offers an install only for a downloadable build ----

test("a self-hosted record whose server answers noupdate offers no Reinstall; one with an update offers it", async () => {
  profile([{ id: RSA_ID, version: "0.9", name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL }]);
  const noupdate = `<?xml version="1.0"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0"><app appid="${RSA_ID}"><updatecheck status="noupdate"/></app></gupdate>`;
  fakeUpdateServers({ files: { [SELF_URL]: noupdate } });
  await trackInstalled(RSA_ID);
  let [view] = await trackedView();
  assert.deepEqual([view.state, offersInstall(view)], ["current", false]);
  fakeUpdateServers({ files: { [SELF_URL]: updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/ext/x.crx" }) } });
  await checkRepo(`url:${RSA_ID}`);
  [view] = await trackedView();
  assert.deepEqual([view.state, offersInstall(view)], ["update", true]);
  assert.equal(offersInstall({ ...view, state: "identity-change" }), false, "an identity change is confirmed first");
  // Owner decision: a Not applied yet card still offers the install (the prompt may have been cancelled).
  assert.equal(offersInstall({ ...view, state: "not-applied" }), true, "the prompt may have been cancelled");
});

// ---- F5: the popup does not call a not-offered record up to date ----

test("the popup summary counts a store record the server offers no build of as needing attention", async () => {
  profile([{ id: MV2_UBO, version: "1.62.0", name: "uBlock Origin", enabled: true, installType: "normal", updateUrl: CWS_URL }]);
  fakeUpdateServers({ cws: { [MV2_UBO]: REAL_APPS.get(MV2_UBO) } });
  await trackInstalled(MV2_UBO);
  const view = await trackedView();
  const summary = popupSummary(view);
  assert.deepEqual([summary.state, summary.attention.map((v) => v.key), summary.headline], ["attention", [`cws:${MV2_UBO}`], "1 extension needs attention"]);
  assert.equal(popupSummary([]).state, "empty");
});

test("the popup summary counts unknown, uninstalled, unready and failed records as needing attention", () => {
  const view = [
    { key: "unknown", state: "unknown", record: {} },
    { key: "missing", state: "not-installed", record: {} },
    { key: "noasset", state: "no-asset", record: {} },
    { key: "amb", state: "ambiguous", record: {} },
    { key: "failed", state: "current", record: { error: "check cws:abc: HTTP 503 from clients2.google.com" } },
    { key: "ok", state: "current", record: { error: null } },
    { key: "held", state: "paused", record: {} },
  ];
  const summary = popupSummary(view);
  assert.equal(summary.state, "attention");
  assert.deepEqual(summary.attention.map((v) => v.key), ["unknown", "missing", "noasset", "amb", "failed"]);
  assert.deepEqual(summary.updates, []);
});

test("Update all pauses at the browser prompt only on Android", async () => {
  for (const [platform, state, pause] of [
    ["android", "pending", true], ["desktop", "pending", false],
    // Build confirmation or a removed entry cannot rule out this download's prompt.
    ["android", "confirmed", true], ["android", null, true], ["android", "no-prompt", false],
  ]) {
    const { promptStopped } = await runUpdateBatch(["a"], platform, {
      cardAct: (_, act) => act(),
      installUpdate: async () => ({ token: "now" }),
      handOffState: async () => state,
    });
    assert.equal(promptStopped, pause, platform + " " + state);
  }
});

test("Update all stops before the next install if reading installer state fails", async () => {
  const started = [];
  const failure = new Error("storage unavailable");
  await assert.rejects(runUpdateBatch(["a", "b"], "android", {
    cardAct: (_, act) => act(),
    installUpdate: async (key) => { started.push(key); return { token: "now" }; },
    handOffState: async () => { throw failure; },
  }), (error) => error === failure);
  assert.deepEqual(started, ["a"]);
});

test("Update all ignores stale prompts after failures, holds and skips, then stops at its own prompt", async () => {
  const started = [];
  const failure = new Error("download failed");
  const result = await runUpdateBatch(["failed", "review", "skip", "current", "next"], "android", {
    async cardAct(key, act) {
      // The card displays its own download error and lets the queue continue.
      if (key === "failed") await assert.rejects(act(), (error) => error === failure);
      else await act();
    },
    async installUpdate(key) {
      started.push(key);
      if (key === "failed") throw failure;
      if (key === "review") return { accessReview: {} };
      if (key === "skip") return null;
      return { token: "now" };
    },
    handOffState: async (token) => {
      assert.equal(token, "now");
      return "pending";
    },
  });
  assert.deepEqual(started, ["failed", "review", "skip", "current"]);
  assert.deepEqual(result, { held: 1, skipped: 1, promptStopped: true });
});

// Extainium's own pending update after its prompt offers Restart (reload), not
// for another extension's hand-off, a download in progress, or an unprompted one.
test("only Extainium's own prompted pending update offers a restart", () => {
  const self = "s".repeat(32);
  const v = {
    record: { extensionId: self }, state: "not-applied",
    pendingInstall: { version: "0.3.3", promptAt: 100 },
  };
  assert.equal(isSelfEntry(v, self), true);
  assert.equal(isSelfEntry({ record: { id: self } }, self), true);
  assert.equal(isSelfEntry({ record: { extensionId: "x" } }, self), false);
  assert.equal(isSelfEntry(v, undefined), false);
  assert.equal(canReloadSelf(v, self), true);
  assert.equal(notAppliedSuffix(v, self), " · not applied yet · restart to apply");
  assert.equal(canReloadSelf({ ...v, state: "update" }, self), false);
  assert.equal(canReloadSelf({ ...v, pendingInstall: { version: "0.3.3", promptAt: null } }, self), false);
  assert.equal(canReloadSelf({ ...v, pendingInstall: { version: "0.3.3", promptAt: 100, noPrompt: true } }, self), false);
  assert.equal(canReloadSelf(v, "o".repeat(32)), false);
  assert.equal(notAppliedSuffix({ ...v, record: { extensionId: "x" } }, self), " · not applied yet");
});

// Requirement: an update not applied yet is neither an update to install nor "all up to date".
test("the popup summary lists updates not applied yet apart from updates", () => {
  const v = (key, state) => ({ key, state });
  const only = popupSummary([v("a", "not-applied"), v("b", "current")]);
  assert.deepEqual([only.state, only.updates, only.notApplied.map((x) => x.key)], ["not-applied", [], ["a"]]);
  assert.notEqual(only.headline, popupSummary([v("b", "current")]).headline);
  const mixed = popupSummary([v("a", "not-applied"), v("c", "update")]);
  assert.deepEqual([mixed.state, mixed.updates.map((x) => x.key), mixed.notApplied.map((x) => x.key)], ["update", ["c"], ["a"]]);
});

// Requirement: held-back updates (paused, waiting) get a muted line under the headline; the headline counts only offered updates.
test("the popup summary names held-back updates in their own line, apart from the headline", () => {
  const v = (key, state) => ({ key, state });
  const allHeld = popupSummary([v("a", "paused"), v("b", "waiting"), v("c", "current")]);
  assert.deepEqual([allHeld.state, allHeld.updates, allHeld.held.map((x) => x.key), allHeld.headline, allHeld.heldLine],
    ["current", [], ["a", "b"], "All up to date", "2 updates held back"]);
  const mixed = popupSummary([v("a", "update"), v("b", "waiting")]);
  assert.deepEqual([mixed.state, mixed.updates.map((x) => x.key), mixed.headline, mixed.heldLine],
    ["update", ["a"], "1 update available", "1 update held back"]);
  assert.equal(popupSummary([v("a", "not-applied"), v("b", "paused")]).heldLine, "1 update held back");
  assert.equal(popupSummary([v("a", "identity-change"), v("b", "paused")]).heldLine, "1 update held back");
  assert.deepEqual([popupSummary([v("a", "update"), v("c", "current")]).heldLine, popupSummary([]).heldLine], ["", ""]);
});

// Requirement: the tab running the popup's Update all asks, in one click, once for every host the entries need.
test("the popup asks once for every host its update actions need", () => {
  const entry = (key, needsOrigins) => ({ key, needsOrigins });
  assert.deepEqual(popupUpdateOrigins([
    entry("a/b", []),
    entry(`cws:${ID}`, CWS_ORIGINS),
    entry("url:x", ["https://clients2.google.com/*", "https://example.org/*"]),
  ]), [...CWS_ORIGINS, "https://example.org/*"]);
  assert.deepEqual(popupUpdateOrigins([]), []);
});

// Requirement: the Extensions tab's URL carries only the request token; the keys
// stay in session storage (update-all.test.js, review F1).
test("the update tab fragment carries the request token and nothing else", () => {
  fc.assert(fc.property(fc.uuid(), (token) => assert.equal(updateTabToken(updateTabHash(token)), token)));
  for (const hash of ["", "#", "#update", "#other=x", "#tab=tools"]) assert.equal(updateTabToken(hash), null, hash);
});

// The popup's update actions with an install and a tab opener the test settles by hand.
function popupFake() {
  const installs = [];
  const tabs = [];
  const u = popupUpdates({
    install: (key, onStep, onWait) => new Promise((resolve, reject) => installs.push({ key, onStep, onWait, resolve, reject })),
    openTab: (entries) => new Promise((resolve, reject) => tabs.push({ keys: entries.map((v) => v.key), resolve, reject })),
  });
  return { u, installs, tabs };
}
const upd = (key, needsOrigins = []) => ({ key, needsOrigins });

// Review F4: opening the tab closes the popup, so Update all (and a row that goes
// to the tab) waits while a row's update runs in the popup, judged on the live
// state at once after the row's click, not on rendered buttons.
test("the popup's Update all and tab-bound rows wait while a row update runs, and nothing starts once the tab is opening", async () => {
  const { u, installs, tabs } = popupFake();
  const a = upd("a/b");
  const cws = upd("cws:x", ["https://clients2.google.com/*"]);
  const row = u.update(a);
  assert.equal(installs.length, 1);
  u.updateAll([a, cws]);
  u.update(cws);
  assert.deepEqual(tabs, [], "no tab while the row's update runs");
  assert.equal(u.allBlocked(), true);
  assert.equal(u.blocked(cws), true);
  assert.equal(u.blocked(upd("c/d")), false, "another popup row may queue behind it");
  u.update(a);
  assert.equal(installs.length, 1, "a busy row does not start twice");
  installs[0].resolve({ version: "2" });
  await row;
  assert.equal(u.row("a/b"), null);
  u.updateAll([a, cws]);
  assert.deepEqual(tabs.map((t) => t.keys), [["a/b", "cws:x"]]);
  u.updateAll([a]);
  u.update(upd("c/d"));
  u.update(cws);
  assert.equal(tabs.length, 1, "opening once");
  assert.equal(installs.length, 1, "nothing starts in a closing popup");
});

// Requirement: a row whose record needs a host updates in the tab (a permission prompt closes the popup).
test("a popup row that needs a host goes to the tab with that row only", async () => {
  const { u, installs, tabs } = popupFake();
  u.update(upd("cws:x", ["https://clients2.google.com/*"]));
  assert.deepEqual([installs.length, tabs.map((t) => t.keys)], [0, [["cws:x"]]]);
});

// Requirement: a row's progress, wait, skip and failure stay on that row.
test("a popup row shows its step, its wait, a skipped update and its error", async () => {
  const { u, installs, tabs } = popupFake();
  const done = u.update(upd("a/b"));
  installs[0].onStep("Downloading x…");
  assert.deepEqual(u.row("a/b"), { busy: true, text: "Downloading x…" });
  const run = installs[0].onWait();
  assert.deepEqual(u.row("a/b"), { busy: true, text: "Waiting for another action…" });
  run();
  installs[0].resolve(null);
  await done;
  assert.deepEqual(u.row("a/b"), { text: "Nothing to update any more." });
  const failed = u.update(upd("a/b"));
  const error = new Error("download x: HTTP 404");
  installs[1].reject(error);
  await failed;
  assert.deepEqual(u.row("a/b"), { error });
  // A tab that could not be opened re-enables Update all.
  const opened = u.updateAll([upd("a/b"), upd("c/d")]);
  tabs[0].reject(new Error("tabs.create failed"));
  await assert.rejects(opened, /tabs\.create failed/);
  assert.equal(u.allBlocked(), false);
});

// Review #9 F3: a popup Update whose install-time re-check leaves the record
// current and then throws keeps its named error in a result row while the
// popup is open: no Update action, not an install failure, listed once.
test("a popup Update that fails after its re-check found the record current keeps its error in a result row", async () => {
  profile([{ id: RSA_ID, version: "0.9", name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL }]);
  fakeUpdateServers({ files: { [SELF_URL]: updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/ext/x.crx" }) } });
  await trackInstalled(RSA_ID);
  const key = `url:${RSA_ID}`;
  assert.deepEqual(popupSummary(await trackedView()).updates.map((v) => v.key), [key]);
  const noupdate = `<?xml version="1.0"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0"><app appid="${RSA_ID}"><updatecheck status="noupdate"/></app></gupdate>`;
  fakeUpdateServers({ files: { [SELF_URL]: noupdate } });
  const u = popupUpdates({ install: (k, onStep) => manager.installUpdate(k, onStep), openTab: async () => {} });
  const [v] = await trackedView();
  await u.update(v);
  assert.match(u.row(key).error.message, /offers nothing newer/);
  const view = await trackedView();
  const summary = popupSummary(view, (k) => !!u.row(k));
  assert.equal(view[0].state, "current");
  // A recheck that found no update made no install attempt.
  assert.equal(view[0].record.installError, undefined);
  assert.deepEqual([summary.state, summary.headline, summary.updates, summary.attention, summary.notApplied],
    ["current", "All up to date", [], [], []]);
  assert.deepEqual(summary.results.map((x) => x.key), [key]);
  assert.deepEqual(popupSummary(view).results, []);
  // An entry already listed (update, attention, not applied yet) is not listed again as a result;
  // without a row result nothing is.
  const s = (key, state) => ({ key, state });
  const mixed = popupSummary([s("a", "update"), s("b", "not-offered"), s("c", "not-applied"), s("d", "current"), s("e", "paused"), s("f", "current")],
    (k) => k !== "f");
  assert.deepEqual(mixed.results.map((x) => x.key), ["d", "e"]);
  assert.deepEqual(popupSummary([s("d", "current")]).results, []);
});

test("a failed recheck shows once alongside the earlier install failure on the card and popup", () => {
  const check = "check url:x: HTTP 503 from example.org";
  const record = { error: check, installError: { message: "verify archive: signature failed" } };
  const error = Object.assign(new Error("install url:x: " + check), { checkError: check });
  const status = { error: { detail: error.message }, checkError: check };
  assert.deepEqual(cardErrors(record, status), { check, install: record.installError.message, live: null });
  assert.deepEqual(popupRowErrors({ record }, { error }, check), [record.installError.message]);
  const distinct = { detail: "save template failed" };
  assert.deepEqual(cardErrors(record, { error: distinct }), { check, install: record.installError.message, live: distinct });
  assert.equal(cardErrors(record, { error: { detail: record.installError.message } }).live, null);
});

test("a live skip or distinct error keeps the stored failure visible without repeating it", () => {
  const v = { state: "waiting", record: { installError: { message: "download failed" } } };
  assert.deepEqual(popupRowErrors(v, { text: "Nothing to update any more." }), ["download failed"]);
  assert.deepEqual(popupRowErrors(v, { error: new Error("check failed") }), ["check failed", "download failed"]);
  assert.deepEqual(popupRowErrors(v, { error: new Error("download failed") }), ["download failed"]);
});

// PR #21 P2: a failure kept on the record (installError) shows on its current,
// paused or held-back entry after the popup reopens: one result row each,
// without an Update (nor in Update all), and the headline names the failures
// instead of "All up to date". Rows already listed keep their failure there.
test("the popup lists stored install failures of current and held entries once, without an update", () => {
  const failure = { at: 1, version: "2", message: "download o/r 2: interrupted" };
  const s = (key, state, installError) => ({ key, state, record: installError ? { installError } : {} });
  const view = [s("cur", "current", failure), s("p", "paused", failure), s("w", "waiting", failure), s("ok", "current"),
    s("up", "update", failure), s("gone", "not-installed", failure), s("na", "not-applied", failure)];
  const summary = popupSummary(view);
  assert.deepEqual(summary.results.map((v) => v.key), ["cur", "p", "w"]);
  assert.deepEqual(summary.updates.map((v) => v.key), ["up"]);
  assert.deepEqual(summary.attention.map((v) => v.key), ["gone"]);
  assert.deepEqual(summary.notApplied.map((v) => v.key), ["na"]);
  assert.equal(summary.heldLine, "2 updates held back");
  const onlyStored = popupSummary([s("cur", "current", failure), s("p", "paused", failure), s("ok", "current")]);
  assert.deepEqual([onlyStored.state, onlyStored.headline], ["failed", "2 installs failed"]);
  assert.equal(popupSummary([s("w", "waiting", failure)]).headline, "1 install failed");
  // A live row result without a stored failure keeps the success headline.
  const live = popupSummary([s("cur", "current")], () => true);
  assert.deepEqual([live.state, live.headline, live.results.map((v) => v.key)], ["current", "All up to date", ["cur"]]);
});

// PR #21 P2, for any view: an entry is on at most one popup row, an entry with
// a stored failure is on one, only "update" entries get an Update, and
// "All up to date" never shows while any entry keeps a stored failure.
test("popup rows list each entry at most once and never hide a stored failure behind All up to date", () => {
  const STATES = ["update", "identity-change", "not-offered", "unknown", "not-installed", "no-asset", "ambiguous", "not-applied", "paused", "waiting", "current"];
  const entry = fc.record({
    state: fc.constantFrom(...STATES),
    error: fc.option(fc.constantFrom("check x: HTTP 503", "x could not be converted to a file name template"), { nil: null }),
    installError: fc.option(fc.record({ at: fc.nat(), version: fc.constant("2"), message: fc.string() }), { nil: undefined }),
    live: fc.boolean(),
  });
  fc.assert(fc.property(fc.array(entry), (items) => {
    const view = items.map((e, i) => ({ key: `k${i}`, state: e.state, record: { error: e.error, ...(e.installError ? { installError: e.installError } : {}) } }));
    const live = new Set(items.flatMap((e, i) => (e.live ? [`k${i}`] : [])));
    const summary = popupSummary(view, (k) => live.has(k));
    const rows = [...summary.updates, ...summary.attention, ...summary.notApplied, ...summary.results].map((v) => v.key);
    assert.equal(new Set(rows).size, rows.length, "an entry on two rows");
    for (const v of view) if (v.record.installError) assert.ok(rows.includes(v.key), `${v.key}'s stored failure has no row`);
    for (const v of summary.updates) assert.equal(v.state, "update");
    if (view.some((v) => v.record.installError)) assert.notEqual(summary.headline, "All up to date");
  }));
});

// Requirement: Update all installs Extainium itself last: once its update applies,
// the page running the queue is gone.
test("the Update all queue keeps the popup's order and puts Extainium itself last", () => {
  const SELF = "s".repeat(32);
  const v = (key, extensionId, id) => ({ key, record: { extensionId, id } });
  const queue = updateQueue([v(`url:${SELF}`, SELF, SELF), v("a/b", ID), v(`cws:${"c".repeat(32)}`, null, "c".repeat(32))], SELF);
  assert.deepEqual(queue, ["a/b", `cws:${"c".repeat(32)}`, `url:${SELF}`]);
  assert.deepEqual(updateQueue([v("x/y", SELF), v("a/b", ID)], SELF), ["a/b", "x/y"], "a GitHub record of Extainium");
});

// F12 (closure repros file-ui.test.mjs): the install-from-file status follows the lib's
// state (handOffState) and only browser evidence makes it "added".
test("the file install status says added only on the browser's evidence and replaces its text when the hand-off ends", () => {
  const watch = (fromVersion) => ({ id: ID, version: "1.0", name: "Example", fromVersion });
  assert.equal(fileInstallStatus("confirmed", watch("0.9"), "1.0").kind, "added");
  assert.equal(fileInstallStatus("pending", watch("0.9"), null).kind, "pending");
  assert.equal(fileInstallStatus(null, watch("0.9"), "1.0").kind, "added", "ended, and the version changed since the hand-off");
  assert.equal(fileInstallStatus(null, watch(null), "1.0").kind, "added", "ended, and the extension was installed since");
  assert.equal(fileInstallStatus(null, watch("1.0"), "1.0").kind, "ended", "a same-version rebuild is added only on its install event");
  assert.equal(fileInstallStatus(null, watch("0.9"), "0.9").kind, "ended", "not applied: the earlier text is replaced");
  assert.equal(fileInstallStatus(null, watch("0.9"), null).kind, "ended", "uninstalled meanwhile");
  for (const state of [null, "pending", "confirmed"]) assert.ok(fileInstallStatus(state, watch("1.0"), "1.0").text, String(state));
});

// Brief 2026-12-17: a CRX the desktop browser saved as a plain file says so, not "if you clicked Add".
test("the file install status says when the browser saved the file instead of installing it", () => {
  const watch = { id: ID, version: "1.0", name: "Example", fromVersion: null };
  const saved = fileInstallStatus("no-prompt", watch, null);
  assert.equal(saved.kind, "no-prompt");
  assert.notEqual(saved.text, fileInstallStatus("pending", watch, null).text);
});

// The browser reports a file's manifest version "1.03" as "1.3" (Chromium's base::Version).
test("the install from a file reads the browser's 1.3 as the file's 1.03", () => {
  const watch = { id: ID, version: "1.03", name: "Example", fromVersion: "1.2" };
  assert.equal(isFileInstallEvent({ id: ID, version: "1.3" }, watch), true);
  assert.equal(isFileInstallEvent({ id: ID, version: "1.4" }, watch), false);
  assert.equal(isFileInstallEvent({ id: "b".repeat(32), version: "1.3" }, watch), false);
  assert.equal(isFileInstallEvent({ id: ID, version: "1.3" }, null), false);
  assert.equal(fileInstallStatus(null, watch, "1.3").kind, "added", "ended while the browser runs 1.3, after 1.2");
  assert.equal(fileInstallStatus(null, { ...watch, fromVersion: "1.3" }, "1.3").kind, "ended", "a same-version rebuild: only its event tells");
});

// The popup says "waiting for the browser" when the pending hand-off is the latest build.
// GitHub builds are identified by their release tag (exactly); store and update-URL builds by version value.
test("the popup's pending hand-off matches the latest build by exact tag on GitHub, by version value otherwise", () => {
  const v = (source, latest, pendingInstall) => ({ source, latest, pendingInstall });
  for (const source of ["cws", "updateUrl"]) {
    assert.equal(waitingForBrowser(v(source, { version: "1.03" }, { version: "1.3", tag: null })), true, source);
    assert.equal(waitingForBrowser(v(source, { version: "1.03" }, { version: "1.2", tag: null })), false, source);
    assert.equal(waitingForBrowser(v(source, { version: "1.0" }, null)), false, source);
  }
  assert.equal(waitingForBrowser(v("github", { tag: "v2" }, { version: "2.0", tag: "v2" })), true);
  assert.equal(waitingForBrowser(v("github", { tag: "v2" }, { version: "2.0", tag: "v1" })), false);
  // an older release whose manifest version equals the latest tag by value, or even in spelling
  assert.equal(waitingForBrowser(v("github", { tag: "1.03" }, { version: "1.3", tag: "1.02" })), false);
  assert.equal(waitingForBrowser(v("github", { tag: "1.03" }, { version: "1.03", tag: "1.02" })), false);
  assert.equal(waitingForBrowser(v("github", { tag: "1.03" }, { version: "1.3", tag: "1.03" })), true);
});

// ---- F14: the error count follows the records' current errors ----

test("the last-check line counts the records' current errors after a card's check, a template fix and a removal", async () => {
  const env = profile();
  const DARK_READER = "eimadpbcbfnmbkopoojfekhnkhdbieeh";
  env.store[`repo:cws:${JUST_BLACK}`] = newSourceRecord("cws", JUST_BLACK);
  env.store[`repo:cws:${DARK_READER}`] = newSourceRecord("cws", DARK_READER);
  env.store["repo:o/r"] = newRecord("o", "r");
  const when = (at) => `at ${at}`;
  const github = globalThis.fetch;
  globalThis.fetch = async (input, init) => (String(input).startsWith("https://api.github.com/repos/o/r/") ? new Response("down", { status: 503 }) : github(input, init));
  fakeUpdateServers({ status: 503 });
  await checkAll();
  const { lastCheck } = await chrome.storage.local.get("lastCheck");
  assert.equal(checkLine(lastCheck, await trackedView(), when), `Last checked at ${lastCheck.at} · 3 errors`);
  // Closure review repro (lastcheck-stale.mjs): a new template clears the record's error.
  await setTemplate("o/r", "ext-{version}.zip");
  assert.match(checkLine(env.store.lastCheck, await trackedView(), when), / · 2 errors$/);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  await checkRepo(`cws:${JUST_BLACK}`);
  assert.match(checkLine(env.store.lastCheck, await trackedView(), when), / · 1 error$/);
  await removeRepo(`cws:${DARK_READER}`);
  assert.equal(checkLine(env.store.lastCheck, await trackedView(), when), `Last checked at ${lastCheck.at}`);
  assert.equal(checkLine(null, [], when, 6), "Not checked yet. Checks run every 6 hours.");
  assert.equal(checkLine(null, [], when, 0), "Not checked yet. Manual checks only.");
  assert.equal(checkLine(null, [], when, 1), "Not checked yet. Checks run every hour.");
});

// DESIGN.md Build decisions, Extensions list: action-first sections, each entry in exactly one.
test("the Extensions list puts updates first, then new entries, entries that need attention, and up to date ones", () => {
  const ext = { id: "x", version: "1" };
  const v = (key, state, { error = null, installed = false } = {}) => ({ key, state, ext: installed ? ext : null, record: { error } });
  const view = [
    v("cur", "current", { installed: true }),
    v("up", "update", { installed: true }),
    v("new", "not-installed"),
    v("err", "current", { error: "check cws:abc: HTTP 503 from clients2.google.com", installed: true }),
    v("off", "not-offered"),
    v("na", "not-applied", { installed: true }),
    v("amb", "ambiguous"),
    v("amb-installed", "ambiguous", { installed: true }),
    v("id", "identity-change", { installed: true }),
    v("conv", "no-asset", { error: "The asset pattern bad could not be converted to a file name template; choose the asset again." }),
    v("unk", "unknown"),
    v("new-failed", "not-installed", { error: "check cws:abc: HTTP 503 from clients2.google.com" }),
  ];
  assert.deepEqual(listGroups(view).map((g) => [g.id, g.label, g.items.map((x) => x.key)]), [
    ["updates", "Updates", ["up", "na"]],
    ["new", "New", ["new", "amb", "conv", "new-failed"]],
    ["attention", "Needs attention", ["err", "off", "amb-installed", "id", "unk"]],
    ["current", "Up to date", ["cur"]],
  ]);
  assert.deepEqual(listGroups(view.filter((x) => x.key === "cur")).map((g) => g.id), ["current"], "only non-empty sections");
  assert.deepEqual(listGroups([]), []);
});

// Review round 1, F3: a lookup's result shows only while the Add field still holds its text and nothing newer started.
test("an Add lookup stays current until the field's text changes, a newer lookup starts or Cancel", () => {
  const gate = lookupGate();
  const first = gate.start("o/r");
  gate.edit(" o/r ");
  assert.equal(gate.isCurrent(first), true, "the same text, spaces aside");
  gate.edit("other/repo");
  assert.equal(gate.isCurrent(first), false, "edited while the lookup ran");
  gate.edit("o/r");
  assert.equal(gate.isCurrent(first), false, "typing the text again does not revive it");
  const second = gate.start("o/r");
  const third = gate.start("a/b");
  assert.deepEqual([gate.isCurrent(second), gate.isCurrent(third)], [false, true]);
  gate.cancel();
  assert.equal(gate.isCurrent(third), false);
});

// Brief 2026-12-17: a desktop Not applied yet line says how to apply the update now; not on
// Android (Titanium has no such page), nor while nothing waits for a restart.
test("the tip on applying a waiting update now shows only on desktop, for a hand-off that is not applied yet", () => {
  assert.ok(restartTip("desktop", true));
  assert.equal(restartTip("android", true), null);
  assert.equal(restartTip("desktop", false), null);
  assert.equal(restartTip("android", false), null);
});


// Issue #12 (store-name hints): before installation a store preview may carry the listing's
// name (previewAdd's optional name); the installed name wins, and the ID stays the fallback.
test("a store preview's title is the installed name, else the listing's name, else the extension ID", () => {
  const source = (extra) => ({ kind: "source", id: ID, sourceLabel: "Chrome Web Store", installed: null, ...extra });
  assert.equal(previewTitle(source({ installed: { name: "Installed Name" }, name: "listing-name" })), "Installed Name");
  assert.equal(previewTitle(source({ name: "listing-name" })), "listing-name");
  assert.equal(previewTitle(source({})), ID);
  for (const name of ["", "   ", null, 7]) assert.equal(previewTitle(source({ name })), ID, JSON.stringify(name));
  assert.equal(previewTitle({ kind: "github", owner: "o", repo: "r", name: "x" }), "o/r");
  assert.equal(previewTitle({ kind: "forge", path: "g/p", name: "x" }), "g/p");
});

// DESIGN.md Extensions list filter chips: All and each non-empty section with its count; the chosen
// section stays chosen across renders, and goes back to All when its section empties or a card must show.
test("the list filter keeps its section, counts every chip, and falls back to All", () => {
  const v = (key, state) => ({ key, state, ext: null, record: { error: null } });
  const view = [v("a", "update"), v("b", "not-installed"), v("c", "update")];
  const filter = listFilter();
  const all = filter.view(view);
  assert.equal(filter.current, "all");
  assert.deepEqual(all.chips, [
    { id: "all", label: "All", count: 3, pressed: true },
    { id: "updates", label: "Updates", count: 2, pressed: false },
    { id: "new", label: "New", count: 1, pressed: false },
  ]);
  assert.deepEqual(all.shown.map((g) => g.id), ["updates", "new"]);

  filter.select("new");
  const chosen = filter.view(view);
  assert.deepEqual([filter.current, chosen.shown.map((g) => [g.id, g.items.map((x) => x.key)])], ["new", [["new", ["b"]]]]);
  assert.deepEqual(chosen.chips.filter((c) => c.pressed).map((c) => c.id), ["new"]);
  assert.deepEqual(chosen.chips.map((c) => c.count), [3, 2, 1], "counts do not depend on the chosen section");

  const emptied = filter.view([v("a", "update")]);
  assert.deepEqual([filter.current, emptied.shown.map((g) => g.id)], ["all", ["updates"]], "its section emptied");
  assert.equal(filter.view(view).shown.length, 2, "stays on All when the section comes back");

  assert.deepEqual(filter.view([]), { chips: [], shown: [] }, "no chips for an empty list");

  filter.select("updates");
  assert.equal(filter.showAll(), true, "showing a card leaves a section: a render is due");
  assert.equal(filter.current, "all");
  assert.equal(filter.showAll(), false, "already All: nothing to render");
});
