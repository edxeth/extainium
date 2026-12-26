// Bulk tracking from the Installed list (manager.js canBulkTrack,
// trackAllUnmanaged): which extensions it offers and tracks, what it reports
// for the ones that fail, and its host permissions during a cleanup.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { CWS_ORIGINS, TITANIUM_HELPER_ID } from "../src/lib/sources.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { JUST_BLACK, REAL_APPS, fakeUpdateServers } from "./helpers/fake-update.js";

const CWS_URL = "https://clients2.google.com/service/update2/crx";
const idAt = (i) => String.fromCharCode(97 + i).repeat(32);
const hostOf = (id) => `https://${id}.example.org/*`;
const updateUrlOf = (id) => `https://${id}.example.org/update.xml`;
const selfHosted = (id, extra = {}) => ({ id, version: "1.0", name: `Name ${id}`, enabled: true, installType: "normal", updateUrl: updateUrlOf(id), ...extra });
const updateXml = (id) => updatesXml({ appid: id, version: "1.0", codebase: `https://${id}.example.org/x.crx` });
const trackedKeys = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:")).sort();

// A browser profile with extensions; the update servers of serving (extension
// IDs) answer, the others give 404; the hosts of granted are held.
function profile({ extensions, serving = [], granted = serving }) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  for (const id of granted) env.granted.add(hostOf(id));
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: Object.fromEntries(serving.map((id) => [updateUrlOf(id), updateXml(id)])) });
  return env;
}

// What the browser and the stored records hold for an extension, and what bulk
// tracking owes it when it is selected: offered (canBulkTrack), and the outcome
// "tracked", "dropped" (failed, no record kept), "kept" (failed, its record
// waits for host access) or null (left alone).
const KINDS = {
  store: { offered: true, outcome: "tracked", id: () => JUST_BLACK, ext: { updateUrl: CWS_URL } },
  selfHosted: { offered: true, outcome: "tracked", serves: true, granted: true },
  serverFails: { offered: true, outcome: "dropped", granted: true },
  hostDeclined: { offered: true, outcome: "kept", serves: true },
  extainium: { offered: false, outcome: null, serves: true, granted: true, id: () => "jojihfmjoonfhnjlioapjefjmdcddgol" },
  trackedHere: { offered: false, outcome: null, serves: true, granted: true, record: (id) => newSourceRecord("updateUrl", id, { updateUrl: updateUrlOf(id) }) },
  trackedAsRepo: { offered: false, outcome: null, serves: true, granted: true, record: (id) => ({ ...newRecord("o", id), extensionId: id }) },
  noUpdateUrl: { offered: false, outcome: null, ext: { updateUrl: undefined } },
  httpUpdateUrl: { offered: false, outcome: null, ext: { updateUrl: "http://example.org/update.xml" } },
  policy: { offered: false, outcome: null, serves: true, granted: true, ext: { installType: "admin" } },
  helper: { offered: false, outcome: null, serves: true, granted: true, id: () => TITANIUM_HELPER_ID },
  uninstalled: { offered: false, outcome: null, serves: true, granted: true, absent: true },
};

// Requirement: the list offers exactly the extensions bulk tracking can track, and a run
// tracks the selected ones among them only, whatever the (possibly stale) selection holds;
// each failure says whether its record stayed.
test("property: bulk tracking adds exactly the selected eligible extensions and reports which failed ones it kept", async () => {
  const items = fc.uniqueArray(
    fc.record({ kind: fc.constantFrom(...Object.keys(KINDS)), slot: fc.nat(15), times: fc.nat(2) }),
    { selector: ({ kind, slot }) => (KINDS[kind].id ? KINDS[kind].id() : idAt(slot)), maxLength: 10 },
  );
  await fc.assert(fc.asyncProperty(items, async (list) => {
    const all = list.map(({ kind, slot, times }) => ({ ...KINDS[kind], id: KINDS[kind].id ? KINDS[kind].id() : idAt(slot), times }));
    const ids = (keep) => all.filter(keep).map((x) => x.id).sort();
    const env = profile({
      extensions: all.filter((x) => !x.absent).map((x) => selfHosted(x.id, x.ext)),
      serving: ids((x) => x.serves), granted: ids((x) => x.granted),
    });
    for (const o of CWS_ORIGINS) env.granted.add(o);
    for (const x of all) if (x.record) env.store[x.record(x.id).source ? `repo:url:${x.id}` : `repo:o/${x.id}`] = x.record(x.id);
    const before = trackedKeys(env);

    assert.deepEqual((await manager.installedOverview()).filter(manager.canBulkTrack).map((r) => r.id).sort(), ids((x) => x.offered));

    const { tracked, failed } = await manager.trackAllUnmanaged(all.flatMap((x) => Array(x.times).fill(x.id)));
    const got = (outcome) => ids((x) => x.times > 0 && x.outcome === outcome);
    const keyOf = (id) => (id === JUST_BLACK ? `cws:${id}` : `url:${id}`);
    assert.deepEqual(tracked.map((t) => t.key).sort(), got("tracked").map(keyOf).sort());
    assert.deepEqual(failed.filter((f) => f.retained === false).map((f) => f.name).sort(), got("dropped").map((id) => `Name ${id}`));
    assert.deepEqual(failed.filter((f) => f.retained === true).map((f) => f.name).sort(), got("kept").map((id) => `Name ${id}`));
    for (const f of failed) {
      assert.equal(f.needsAccess, f.retained);
      assert.match(f.error, f.retained ? /no host permission/ : /404/);
    }
    assert.deepEqual(trackedKeys(env), [...before, ...[...got("tracked"), ...got("kept")].map((id) => `repo:${keyOf(id)}`)].sort());
  }), { numRuns: 200 });
});

// Requirement: a missing selection is an error; it neither tracks everything nor passes for "nothing to track".
test("bulk tracking without a list of IDs is refused and tracks nothing", async () => {
  const env = profile({ extensions: [selfHosted(idAt(0))], serving: [idAt(0)] });
  await assert.rejects(manager.trackAllUnmanaged(), /not a list of extension IDs: undefined/);
  assert.deepEqual(trackedKeys(env), []);
});

// Requirement: retained tells what is stored, not what the failed step meant to leave.
test("a failed extension whose record could not be removed again is reported as retained, and the rest is still tracked", async () => {
  const [bad, good] = [idAt(0), idAt(1)];
  const env = profile({ extensions: [selfHosted(bad), selfHosted(good)], serving: [good], granted: [bad, good] });
  env.hooks.beforeRemove = (key) => {
    if (key === `repo:url:${bad}`) throw new Error("storage is read-only");
  };
  const { tracked, failed } = await manager.trackAllUnmanaged([bad, good]);
  assert.deepEqual(tracked.map((t) => t.id), [good]);
  assert.deepEqual(failed.map(({ name, error, retained }) => ({ name, error, retained })), [{ name: `Name ${bad}`, error: "storage is read-only", retained: true }]);
  assert.deepEqual(trackedKeys(env), [`repo:url:${bad}`, `repo:url:${good}`]);
});

// Requirement: a badge that cannot be drawn does not lose the result of the batch.
test("bulk tracking still reports its stored records when the badge update fails", async () => {
  const ids = [idAt(0), idAt(1)];
  const env = profile({ extensions: ids.map((id) => selfHosted(id)), serving: ids });
  chrome.action.setBadgeText = async () => { throw new Error("no badge"); };
  const { tracked, failed } = await manager.trackAllUnmanaged(ids);
  assert.deepEqual(tracked, []);
  assert.deepEqual(failed.map((f) => [f.name, f.error, f.retained]), ids.map((id) => [`Name ${id}`, "no badge", true]));
  assert.deepEqual(trackedKeys(env), ids.map((id) => `repo:url:${id}`));
});

// Regression: a cleanup queued ahead of the batch took the hosts granted in its click, as no
// record needs them yet; every first check then failed for want of a permission.
test("a host cleanup queued before bulk tracking keeps the hosts of every selected extension and gives back unused ones", async () => {
  const ids = [idAt(0), idAt(1)];
  const env = profile({ extensions: ids.map((id) => selfHosted(id)), serving: ids });
  env.granted.add("https://cdn.example.net/*"); // no record and no extension needs it
  const opPending = async () => (await navigator.locks.query()).pending.filter((l) => l.name === "extainium-op").length;
  const { promise: blocked, resolve: unlock } = Promise.withResolvers();
  const holder = navigator.locks.request("extainium-op", () => blocked);
  const cleanup = manager.releaseUnusedOrigins();
  await new Promise(setImmediate);
  assert.equal(await opPending(), 1);
  const tracking = manager.trackAllUnmanaged(ids);
  await new Promise(setImmediate);
  assert.equal(await opPending(), 2);
  unlock();
  const [{ tracked, failed }] = await Promise.all([tracking, holder, cleanup]);
  assert.deepEqual(failed, []);
  assert.deepEqual(tracked.map((t) => t.id), ids);
  for (const id of ids) assert.ok(env.granted.has(hostOf(id)), `${hostOf(id)} stays`);
  assert.ok(!env.granted.has("https://cdn.example.net/*"), "the unused host is given back");
});
