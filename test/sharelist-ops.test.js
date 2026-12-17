// The shareable list in the manager: exportList / saveList write only the
// list format (DESIGN.md "Shareable list"), previewList says what an import
// would add, and addListEntry adds through the add path (one record per
// extension ID, host permissions, first check). Update servers answer with
// the real saved answers (test/fixtures/SOURCES.md).

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { addListEntry, exportList, importBackup, previewList, saveList, trackedView } from "../src/lib/manager.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";
import { CWS_ORIGINS, EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { updatesXml } from "../scripts/release-files.js";
import { listImportCounts, listImportOrigins } from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { JUST_BLACK, REAL_APPS, fixtureBytes, fixtureText, fakeUpdateServers } from "./helpers/fake-update.js";

const RSA_CRX = fixtureBytes("signed-rsa.crx");
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const EDGE_ITEM = "odfafepnkmbhccpbejgmiehpchacaeak";

function profile({ extensions = [] } = {}) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  return env;
}
const put = (env, key, record) => { env.store[`repo:${key}`] = record; };
const repoKeys = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:")).sort();
const keyEntries = (env) => Object.keys(env.store).filter((k) => k.startsWith("key:") || k.startsWith("filekey:"));

const idArb = fc.array(fc.constantFrom(..."abcdefghijklmnop"), { minLength: 32, maxLength: 32 }).map((a) => a.join(""));
const nameArb = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,11}$/);
// Base64 PKCS#8-like values, long enough never to occur by chance in a list.
const keyArb = fc.base64String({ minLength: 48, maxLength: 96 }).filter((s) => s.length >= 48);

// Requirement: a list exported from a profile never contains key: or filekey: data (nor the token or installs).
test("exportList never contains the profile's signing keys, file keys, token or install entries", async () => {
  const recordArb = fc.oneof(
    fc.record({ owner: nameArb, repo: nameArb, template: fc.option(fc.constant("ext-{version}.zip"), { nil: null }), extensionId: fc.option(idArb, { nil: null }) })
      .map(({ owner, repo, ...rest }) => ({ ...newRecord(owner, repo), ...rest, installed: rest.extensionId ? { tag: "v1", digest: null, version: "1" } : null,
        paused: true, latestNotes: { tag: "v1", text: "notes" } })),
    fc.record({ id: idArb, name: fc.option(nameArb, { nil: null }) }).map(({ id, name }) => ({ ...newSourceRecord("cws", id, { name }), paused: true, latestSeen: { version: "1", at: 1 } })),
    fc.record({ id: idArb, host: nameArb }).map(({ id, host }) => newSourceRecord("updateUrl", id, { updateUrl: `https://${host}.example/u.xml` })),
  );
  const profileArb = fc.record({
    records: fc.uniqueArray(recordArb, { minLength: 1, maxLength: 6, selector: (r) => r.id || `${r.owner}/${r.repo}` }),
    keyOf: fc.array(keyArb, { minLength: 6, maxLength: 6 }), // a key: entry per GitHub record
    retained: fc.dictionary(fc.tuple(nameArb, nameArb).map(([o, r]) => `${o}/${r}`), keyArb, { maxKeys: 3 }), // keys of removed repos
    fileKeys: fc.dictionary(idArb, keyArb, { maxKeys: 3 }),
    token: keyArb,
  });
  await fc.assert(fc.asyncProperty(profileArb, async (p) => {
    const env = profile();
    const secrets = [p.token, ...Object.values(p.retained), ...Object.values(p.fileKeys)];
    p.records.forEach((r, i) => {
      const key = r.source === "cws" ? `cws:${r.id}` : r.source === "updateUrl" ? `url:${r.id}` : `${r.owner}/${r.repo}`;
      put(env, key, r);
      if (!r.source) {
        env.store[`key:${key}`] = p.keyOf[i];
        secrets.push(p.keyOf[i]);
      }
    });
    for (const [k, v] of Object.entries(p.retained)) env.store[`key:${k}`] = v;
    for (const [id, v] of Object.entries(p.fileKeys)) env.store[`filekey:${id}`] = v;
    env.store.settings = { githubToken: p.token, minReleaseAgeDays: 3 };
    env.store["install:t1"] = { token: "t1", signedWith: p.token };
    const text = await exportList();
    for (const s of secrets) assert.ok(!text.includes(s), "a key or the token is in the list");
    assert.ok(!/key:|filekey:|keyPkcs8|"keys"|fileKeys|githubToken|"installed"|paused|latestSeen|latestNotes|minReleaseAgeDays/.test(text), text);
    assert.equal(JSON.parse(text).entries.length, p.records.length);
  }));
});

// Requirement: the list carries each record's source, template, pre-release setting and name, and is saved as a file.
test("exportList writes each record's source, template, pre-release setting and name; saveList saves it", async () => {
  const env = profile({ extensions: [{ id: RSA_ID, version: "1.0", name: "RSA Ext", enabled: true, installType: "normal" }] });
  put(env, "o/r", { ...newRecord("O", "r"), template: "ext-{version}.crx", includePrereleases: true, extensionId: RSA_ID, error: "x" });
  put(env, `cws:${JUST_BLACK}`, newSourceRecord("cws", JUST_BLACK, { name: "Just Black" }));
  put(env, `url:${EDGE_ITEM}`, newSourceRecord("updateUrl", EDGE_ITEM, { updateUrl: EDGE_UPDATE_URL }));
  env.store["key:o/r"] = "QUJD";
  const list = JSON.parse(await exportList());
  assert.equal(list.format, "extainium-list");
  assert.equal(list.version, 1);
  assert.deepEqual(list.entries, [
    { source: "cws", id: JUST_BLACK, name: "Just Black" },
    { source: "github", owner: "O", repo: "r", template: "ext-{version}.crx", includePrereleases: true, name: "RSA Ext" },
    { source: "updateUrl", id: EDGE_ITEM, updateUrl: EDGE_UPDATE_URL, name: null },
  ]);
  env.newDownloadState = "complete";
  assert.equal((await saveList("list.json")).saved, true);
  const saved = JSON.parse(new TextDecoder().decode(env.files.get(1).bytes));
  assert.deepEqual(saved.entries, list.entries);
  assert.equal(env.files.get(1).filename, "list.json");
});

// Requirement: import shows what will be added and adds through the add path; a second import skips them all.
test("a list imports into another profile: preview, hosts to ask for, records with the list's settings, no keys", async () => {
  const text = JSON.stringify({
    format: "extainium-list", version: 1, exportedAt: "2026-12-17T00:00:00.000Z",
    entries: [
      { source: "github", owner: "o", repo: "r", template: "ext-{version}.crx", includePrereleases: true, name: "RSA Ext" },
      { source: "cws", id: JUST_BLACK, name: "Just Black" },
      { source: "updateUrl", id: EDGE_ITEM, updateUrl: EDGE_UPDATE_URL, name: "Edge item" },
      { source: "cws", id: "nope" },
    ],
  });
  const env = profile();
  fakeGithub([{ tag: "v1.0", prerelease: true, assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }] }]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [EDGE_UPDATE_URL]: fixtureText("edge-update.xml") } });
  const plan = await previewList(text);
  assert.deepEqual(plan.map((p) => [p.status, p.key, p.needsOrigins]), [
    ["add", "o/r", []],
    ["add", `cws:${JUST_BLACK}`, CWS_ORIGINS],
    ["add", `url:${EDGE_ITEM}`, ["https://edge.microsoft.com/*"]],
    ["invalid", null, []],
  ]);
  assert.deepEqual(repoKeys(env), [], "the preview writes nothing");
  for (const o of [...CWS_ORIGINS, "https://edge.microsoft.com/*"]) env.granted.add(o);
  for (const p of plan.filter((x) => x.status === "add")) assert.equal(await addListEntry(p.entry), p.key);
  const gh = env.store["repo:o/r"];
  assert.equal(gh.template, "ext-{version}.crx");
  assert.equal(gh.includePrereleases, true);
  assert.equal(gh.extensionId, RSA_ID, "linked to the file the template selects in a pre-release");
  assert.equal(env.store[`repo:cws:${JUST_BLACK}`].name, null, "the list's name is not stored");
  assert.equal(env.store[`repo:url:${EDGE_ITEM}`].updateUrl, EDGE_UPDATE_URL);
  assert.deepEqual(keyEntries(env), [], "a .crx repo needs no key; none comes from the list");
  assert.equal((await trackedView()).length, 3);
  const again = await previewList(text);
  assert.deepEqual(again.map((p) => p.status), ["tracked", "tracked", "tracked", "invalid"]);
});

// One record per extension ID, and nothing tracked when the add fails, as for the Add field.
test("addListEntry refuses tracked entries, a missing host and a file of a tracked extension, tracking nothing", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }] }]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  put(env, `cws:${RSA_ID}`, newSourceRecord("cws", RSA_ID));
  put(env, "a/b", newRecord("a", "b"));
  const before = repoKeys(env);
  await assert.rejects(addListEntry({ source: "github", owner: "A", repo: "B", template: null, includePrereleases: false }), /^Error: add repo: a\/b is already tracked/);
  await assert.rejects(addListEntry({ source: "updateUrl", id: RSA_ID, updateUrl: EDGE_UPDATE_URL }), /already tracked as cws:/);
  // No CWS host permission: the error names the hosts, and nothing stays.
  await assert.rejects(addListEntry({ source: "cws", id: JUST_BLACK }), (e) => {
    assert.deepEqual(e.neededOrigins, CWS_ORIGINS);
    return true;
  });
  // The template selects a CRX of an extension another record follows.
  await assert.rejects(addListEntry({ source: "github", owner: "o", repo: "r", template: "ext-{version}.crx", includePrereleases: false }), /already tracked as cws:/);
  await assert.rejects(addListEntry({ source: "cws", id: "x" }), /^Error: add list entry: id is not 32 letters/);
  assert.deepEqual(repoKeys(env), before);
  assert.deepEqual(keyEntries(env), []);
});

// A template that selects no file in the current release stays: the card asks for the file.
test("a GitHub entry whose template selects no file is added with its template and no extension ID", async () => {
  const env = profile();
  fakeGithub([{ tag: "v2.0", assets: [{ name: "renamed-2.0.crx", bytes: RSA_CRX }] }]);
  assert.equal(await addListEntry({ source: "github", owner: "o", repo: "r", template: "ext-{version}.crx", includePrereleases: false }), "o/r");
  assert.equal(env.store["repo:o/r"].template, "ext-{version}.crx");
  assert.equal(env.store["repo:o/r"].extensionId, null);
  const [view] = await trackedView();
  assert.equal(view.state, "no-asset");
});

// A list entry of an extension installed here takes the browser's name, as Add does.
test("a store entry of an installed extension takes the installed name", async () => {
  const env = profile({ extensions: [{ id: RSA_ID, version: "1.0", name: "Installed name", enabled: true, installType: "normal" }] });
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({ files: { "https://example.org/u.xml": updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/x.crx" }) } });
  await addListEntry({ source: "updateUrl", id: RSA_ID, updateUrl: "https://example.org/u.xml", name: "List name" });
  assert.equal(env.store[`repo:url:${RSA_ID}`].name, "Installed name");
});

// The import's click asks once for every host the entries to add need (ui-logic), from real previewList items.
test("the list import asks once for each host its new entries need, and counts entries by status", async () => {
  const env = profile();
  fakeGithub([]);
  put(env, `cws:${"c".repeat(32)}`, newSourceRecord("cws", "c".repeat(32)));
  const items = await previewList([
    "a".repeat(32), "b".repeat(32), "c".repeat(32), `https://microsoftedge.microsoft.com/addons/detail/${"d".repeat(32)}`,
    "o/r", "o/r", "not a link",
  ].join("\n"));
  assert.deepEqual(listImportOrigins(items), [...CWS_ORIGINS, "https://edge.microsoft.com/*"]);
  assert.deepEqual(listImportCounts(items), { add: 4, tracked: 1, duplicate: 1, invalid: 1 });
  env.granted.add(CWS_ORIGINS[0]);
  assert.deepEqual(listImportOrigins(await previewList("a".repeat(32))), [CWS_ORIGINS[1]], "only the hosts still missing");
});

// Review F1 (P0): a v4 backup may bring update URLs that hold the token (userinfo, query) or a
// key; Export list leaves those records out and names them by key, never by the secret.
test("records restored from a backup whose update URL holds the token or a key are left out of the list", async () => {
  const env = profile();
  fakeGithub([]);
  const token = "github_pat_SYNTHETIC0123456789abcdef";
  env.store.settings = { githubToken: token };
  const fileKey = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC+synthetic/key==";
  env.store[`filekey:${"e".repeat(32)}`] = fileKey;
  const ids = ["a", "b", "c", "d", "f"].map((c) => c.repeat(32));
  const urls = [
    `https://user:${token}@example.org/u.xml`,
    `https://example.org/u.xml?access_token=${token}`,
    `https://example.org/u.xml?k=${encodeURIComponent(fileKey)}`,
    "https://someone@example.org/u.xml",
    "https://example.org/u.xml",
  ];
  const backup = JSON.stringify({ format: "extainium-backup", version: 4, repos: [], keys: {}, fileKeys: {},
    sources: ids.map((id, i) => ({ source: "updateUrl", id, updateUrl: urls[i], name: null, installed: null })) });
  await importBackup(backup);
  assert.equal(repoKeys(env).length, 5, "the backup import keeps them");
  const text = await exportList();
  assert.ok(!text.includes(token), "the token is not in the list");
  assert.ok(!text.includes(fileKey) && !text.includes(encodeURIComponent(fileKey)), "the key is not in the list");
  assert.ok(!text.includes("someone@"));
  assert.deepEqual(JSON.parse(text).entries.map((e) => e.id), [ids[4]]);
  env.newDownloadState = "complete";
  const saved = await saveList("l.json");
  assert.deepEqual(saved.omitted, [
    { key: `url:${ids[0]}`, reason: "secret" }, { key: `url:${ids[1]}`, reason: "secret" },
    { key: `url:${ids[2]}`, reason: "secret" }, { key: `url:${ids[3]}`, reason: "credentials" },
  ]);
  assert.ok(!new TextDecoder().decode(env.files.get(1).bytes).includes(token));
});

// Review F2: export and check read no add in progress: they wait for it, so they see its
// committed result (the template set after the first check; nothing after a rollback).
test("exportList and previewList wait for a running add and see only its committed result", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [] }]);
  const gate = (status = null) => {
    let reached;
    let release;
    const started = new Promise((r) => { reached = r; });
    const go = new Promise((r) => { release = r; });
    const prev = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith("https://api.github.com/")) {
        reached();
        await go;
        if (status) return new Response("{}", { status });
      }
      return prev(input, init);
    };
    return { started, release };
  };
  let g = gate();
  const adding = addListEntry({ source: "github", owner: "o", repo: "r", template: "selected-{version}.crx", includePrereleases: false });
  await g.started;
  const exporting = exportList();
  const checking = previewList("o/r");
  await new Promise((r) => setTimeout(r, 20));
  g.release();
  await adding;
  assert.equal(JSON.parse(await exporting).entries.find((e) => e.owner === "o").template, "selected-{version}.crx");
  assert.equal((await checking)[0].status, "tracked");
  g = gate(500);
  const failing = addListEntry({ source: "github", owner: "pending", repo: "repo", template: null, includePrereleases: false }).then(() => false, () => true);
  await g.started;
  const checkingFailed = previewList("pending/repo");
  const exportingFailed = exportList();
  await new Promise((r) => setTimeout(r, 20));
  g.release();
  assert.equal(await failing, true);
  assert.equal((await checkingFailed)[0].status, "add", "the rolled-back record is not tracked");
  assert.ok(!(await exportingFailed).includes("pending"));
  assert.ok(!repoKeys(env).includes("repo:pending/repo"));
});

// Review F6: an add that waited for the lock while its import was closed adds nothing.
test("addListEntry adds nothing when the import no longer wants it once the lock is granted", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [] }]);
  let asked = 0;
  assert.equal(await addListEntry({ source: "github", owner: "o", repo: "r", template: null, includePrereleases: false }, () => (asked++, false)), null);
  assert.equal(asked, 1);
  assert.deepEqual(repoKeys(env), []);
});
