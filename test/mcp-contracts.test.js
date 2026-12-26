// The MCP tool handlers against the real manager operations: what a tool
// answers, and what is tracked afterwards, follows the manager's own results
// (record keys as strings, previewList's items, error.neededOrigins). Only
// the browser and the servers are fakes.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { dispatchTool, readResource, setMcpSettings } from "../src/lib/mcp-bridge.js";
import { installRelease, setTemplate } from "../src/lib/manager.js";
import { newForgeRecord, newRecord, newSourceRecord } from "../src/lib/store.js";
import { CWS_ORIGINS } from "../src/lib/sources.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeForge } from "./helpers/fake-forge.js";
import { JUST_BLACK, REAL_APPS, fakeUpdateServers, fixtureBytes, fixtureText } from "./helpers/fake-update.js";

const RSA_CRX = fixtureBytes("signed-rsa.crx");
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const SELF_HOST = "https://example.org/*";
const SELF_URL = "https://example.org/u.xml";
const SELF_KEY = `url:${RSA_ID}`;
const CODEBERG = "https://codeberg.org/*";
const FEED = updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/x.crx" });

async function profile({ extensions = [], granted = [] } = {}) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  for (const o of granted) env.granted.add(o);
  await setMcpSettings({ enabled: true, allowMutations: true });
  return env;
}
const tracked = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:")).map((k) => k.slice(5)).sort();
const listOf = (...entries) => JSON.stringify({ format: "extainium-list", version: 1, entries });

test("remove_extension leaves uninstall to Options and untracks only on an explicit separate call", async () => {
  const env = await profile({ extensions: [{ id: RSA_ID, name: "Self", version: "1.0", enabled: true, installType: "normal" }] });
  env.store["repo:" + SELF_KEY] = newSourceRecord("updateUrl", RSA_ID, { updateUrl: SELF_URL });
  const result = await dispatchTool("remove_extension", { key: SELF_KEY, uninstall: true });
  assert.equal(result.needsConfirmation, true);
  assert.equal(result.removed, false);
  assert.equal(result.uninstalled, false);
  assert.deepEqual(env.createdTabs, [{ url: chrome.runtime.getURL("options.html#uninstall=" + RSA_ID) }]);
  assert.deepEqual(tracked(env), [SELF_KEY]);
  assert.deepEqual(env.uninstalled, []);
  await dispatchTool("remove_extension", { key: SELF_KEY });
  assert.deepEqual(tracked(env), []);
  assert.deepEqual(env.uninstalled, []);
});

test("uninstall without an installed target does not remove its record", async () => {
  const env = await profile();
  env.store["repo:" + SELF_KEY] = newSourceRecord("updateUrl", RSA_ID, { updateUrl: SELF_URL });
  await assert.rejects(dispatchTool("remove_extension", { key: SELF_KEY, uninstall: true }));
  assert.deepEqual(tracked(env), [SELF_KEY]);
  assert.deepEqual(env.createdTabs, []);
});

// ---- import_share_list ----

// Every entry kind an import meets: the hosts it needs and whether its first check answers.
const KINDS = {
  repo: { entry: { source: "github", owner: "o", repo: "r" }, key: "o/r", hosts: [], record: () => newRecord("o", "r") },
  gone: { entry: { source: "github", owner: "o", repo: "gone" }, key: "o/gone", hosts: [], fails: true, record: () => newRecord("o", "gone") },
  store: { entry: { source: "cws", id: JUST_BLACK }, key: `cws:${JUST_BLACK}`, hosts: CWS_ORIGINS, record: () => newSourceRecord("cws", JUST_BLACK) },
  selfHosted: { entry: { source: "updateUrl", id: RSA_ID, updateUrl: SELF_URL }, key: SELF_KEY, hosts: [SELF_HOST], record: () => newSourceRecord("updateUrl", RSA_ID, { updateUrl: SELF_URL }) },
  forge: { entry: { source: "forgejo", host: "codeberg.org", path: "a/b" }, key: "forgejo:codeberg.org/a/b", hosts: [CODEBERG], record: () => newForgeRecord("forgejo", "codeberg.org", "a/b") },
  invalid: { entry: { source: "cws", id: "x" }, key: null, hosts: [] },
};
const VALID = Object.keys(KINDS).filter((k) => k !== "invalid");

// Requirement: an import adds exactly the new, valid entries whose hosts are granted, changes no
// other record, and accounts for every entry of the list once.
test("import_share_list adds only new entries with their hosts granted and reports each entry once", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom(...Object.keys(KINDS)), { minLength: 1, maxLength: 8 }),
    fc.subarray(VALID),
    fc.subarray([...CWS_ORIGINS, SELF_HOST, CODEBERG]),
    async (kinds, before, granted) => {
      const env = await profile({ granted });
      fakeGithub([{ tag: "v1", assets: [] }]);
      const missing404 = () => new Response("{}", { status: 404 }); // fakeGithub's API answers for any repo
      fakeUpdateServers({
        cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) },
        files: { [SELF_URL]: FEED, "https://api.github.com/repos/o/gone/releases": missing404 },
      });
      fakeForge({ api: "https://codeberg.org/api/v1/repos/a/b/releases" });
      for (const k of before) env.store[`repo:${KINDS[k].key}`] = KINDS[k].record();
      const unchanged = structuredClone(before.map((k) => env.store[`repo:${KINDS[k].key}`]));

      const expected = { added: [], failed: [], skipped: [] };
      const seen = new Set();
      for (const k of kinds) {
        const { key, hosts, fails } = KINDS[k];
        const missing = hosts.filter((h) => !granted.includes(h));
        if (k === "invalid") expected.skipped.push([null, "invalid", []]);
        else if (before.includes(k)) expected.skipped.push([key, "tracked", []]);
        else if (seen.has(k)) expected.skipped.push([key, "duplicate", []]);
        else if (missing.length) expected.skipped.push([key, "needs-permission", missing]);
        else expected[fails ? "failed" : "added"].push(key);
        seen.add(k);
      }

      const res = await dispatchTool("import_share_list", { text: listOf(...kinds.map((k) => KINDS[k].entry)) });
      assert.deepEqual(res.added.map((x) => x.key), expected.added);
      assert.deepEqual(res.failed.map((x) => x.key), expected.failed);
      assert.deepEqual(res.skipped.map((x) => [x.key, x.status, x.origins || []]), expected.skipped);
      assert.deepEqual(tracked(env), [...before.map((k) => KINDS[k].key), ...expected.added].sort());
      assert.deepEqual(before.map((k) => env.store[`repo:${KINDS[k].key}`]), unchanged);
    },
  ), { numRuns: 60 });
});

test("import_share_list keeps an entry's template and pre-release setting", async () => {
  const env = await profile();
  fakeGithub([{ tag: "v1.0", prerelease: true, assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }] }]);
  await dispatchTool("import_share_list", { text: listOf({ source: "github", owner: "o", repo: "r", template: "ext-{version}.crx", includePrereleases: true }) });
  const { template, includePrereleases, extensionId } = env.store["repo:o/r"];
  assert.deepEqual({ template, includePrereleases, extensionId }, { template: "ext-{version}.crx", includePrereleases: true, extensionId: RSA_ID });
});

// ---- export_share_list ----

test("export_share_list and its resource give the list itself, not JSON inside a string", async () => {
  const env = await profile();
  env.store["repo:o/r"] = newRecord("o", "r");
  const entries = [{ source: "github", owner: "o", repo: "r", template: null, includePrereleases: false, name: null }];
  const list = await dispatchTool("export_share_list", {});
  assert.deepEqual([list.format, list.entries], ["extainium-list", entries]);
  const { contents: [{ text }] } = await readResource("extainium://share-list");
  assert.deepEqual(JSON.parse(text).entries, entries);
});

// ---- add_extension, get_pending_reviews ----

const zipOf = (manifest) => {
  const data = new TextEncoder().encode(JSON.stringify(manifest));
  return buildZip([{ name: "manifest.json", method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
};

test("add_extension derives the template from the chosen file and tag and returns the record key", async () => {
  const env = await profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }, { name: "other-1.0.crx", bytes: RSA_CRX }] }]);
  const res = await dispatchTool("add_extension", { input: "o/r", assetName: "ext-1.0.crx", tag: "v1.0" });
  assert.deepEqual(res, { added: true, key: "o/r", result: "o/r" });
  assert.equal(env.store["repo:o/r"].template, "ext-{version}.crx");
});

test("add_extension refuses half an asset choice before anything is tracked or fetched", async () => {
  const env = await profile();
  const gh = fakeGithub([{ tag: "v1.0", assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }] }]);
  for (const half of [{ assetName: "ext-1.0.crx" }, { assetName: "ext-1.0.crx", tag: " " }, { tag: "v1.0" }, { assetName: 1, tag: "v1.0" }]) {
    await assert.rejects(dispatchTool("add_extension", { input: "o/r", ...half }), undefined, JSON.stringify(half));
  }
  assert.deepEqual([tracked(env), gh.requests], [[], []]);
});

test("get_pending_reviews lists a pending access review, alone and together with an identity change", async () => {
  const env = await profile();
  const zip = zipOf({ manifest_version: 3, name: "Example", version: "2.0", permissions: ["downloads"] });
  fakeGithub([{ tag: "v2.0", assets: [{ name: "x-2.0.zip", bytes: zip }, { name: "x-2.0.crx", bytes: RSA_CRX }] }]);
  await dispatchTool("add_extension", { input: "o/r", assetName: "x-2.0.zip", tag: "v2.0" });
  const { extensionId } = env.store["repo:o/r"];
  assert.deepEqual(await dispatchTool("get_pending_reviews", {}), { count: 0, pending: [] });

  env.install(extensionId, "1.0"); // holds no permission
  const { accessReview } = await installRelease("o/r");
  assert.deepEqual(accessReview.permissions, ["downloads"]);
  let res = await dispatchTool("get_pending_reviews", {});
  assert.deepEqual(res.pending.map((p) => [p.key, p.accessReview, p.identityChange]), [["o/r", accessReview, null]]);

  await setTemplate("o/r", "x-{version}.crx"); // that file installs as another extension
  res = await dispatchTool("get_pending_reviews", {});
  assert.equal(res.count, 1);
  assert.deepEqual(res.pending.map((p) => [p.key, p.accessReview, p.identityChange]),
    [["o/r", accessReview, { from: extensionId, to: RSA_ID, tag: "v2.0", asset: "x-2.0.crx" }]]);
});

// ---- Missing host permissions (error.neededOrigins, preview needsOrigins) ----

test("check_updates reports a missing update server permission on the first check", async () => {
  const env = await profile({});
  for (const { key, record, hosts } of [KINDS.selfHosted, KINDS.forge, KINDS.store]) {
    env.store["repo:" + key] = record();
    const result = await dispatchTool("check_updates", { key });
    assert.equal(result.needsPermission, true);
    assert.deepEqual(result.origins, [hosts[0]]);
  }
});

test("preview_add translates only failures that name missing origins", async () => {
  await profile({});
  const origins = [SELF_HOST];
  const preview = (error) => dispatchTool("preview_add", { input: SELF_URL }, {
    previewAdd: async () => { throw error; },
  });
  const result = await preview(Object.assign(new Error("host"), { neededOrigins: origins }));
  assert.equal(result.needsPermission, true);
  assert.deepEqual(result.origins, origins);
  const failure = new Error("unrelated");
  await assert.rejects(preview(failure), (error) => error === failure);
});

test("preview_add and add_extension name the hosts to grant and track nothing", async () => {
  const env = await profile();
  fakeGithub([]);
  fakeForge({ api: "https://codeberg.org/api/v1/repos/a/b/releases" });
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  for (const [input, origins] of [["codeberg.org/a/b", [CODEBERG]], [JUST_BLACK, CWS_ORIGINS]]) {
    const preview = await dispatchTool("preview_add", { input });
    assert.deepEqual([preview.needsPermission, preview.origins], [true, origins], `preview ${input}`);
    const add = await dispatchTool("add_extension", { input });
    assert.deepEqual([add.added, add.needsPermission, add.origins], [false, true, origins], `add ${input}`);
  }
  assert.deepEqual(tracked(env), []);
});

// The host is known only from the answer: previewList could not name it.
test("import_share_list names the host a redirect needs and tracks nothing", async () => {
  const env = await profile({ granted: [SELF_HOST] });
  fakeGithub([]);
  fakeUpdateServers({ redirects: { [SELF_URL]: "https://mirror.example.net/u.xml" } });
  const res = await dispatchTool("import_share_list", { text: listOf(KINDS.selfHosted.entry) });
  assert.deepEqual(res.failed.map((x) => [x.key, x.origins]), [[SELF_KEY, ["https://mirror.example.net/*"]]]);
  assert.deepEqual(tracked(env), []);
});

// trackInstalled keeps a record that only waits for a host permission (its card asks for it).
test("track_installed returns the record key, also when the record is kept waiting for a host", async () => {
  const ext = { id: RSA_ID, name: "Self", version: "1.0", enabled: true, installType: "normal", updateUrl: SELF_URL };
  for (const granted of [[SELF_HOST], []]) {
    const env = await profile({ extensions: [ext], granted });
    fakeGithub([]);
    fakeUpdateServers({ files: { [SELF_URL]: FEED } });
    const { message, ...res } = await dispatchTool("track_installed", { extensionId: RSA_ID });
    assert.deepEqual(res, { tracked: true, key: SELF_KEY, ...(granted.length ? { result: SELF_KEY } : { needsPermission: true, origins: [SELF_HOST] }) });
    assert.deepEqual(tracked(env), [SELF_KEY]);
  }
});

// ---- get_environment ----

test("get_environment reports the browser version", async () => {
  await profile();
  assert.equal((await dispatchTool("get_environment", {})).browserVersion, "158.0.8127.100"); // the fake's user agent
});
