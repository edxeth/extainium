// The shareable list in the manager: exportList / saveList write only the
// list format (DESIGN.md "Shareable list"), previewList says what an import
// would add, and addListEntry adds through the add path (one record per
// extension ID, host permissions, first check). Update servers answer with
// the real saved answers (test/fixtures/SOURCES.md).

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { addListEntry, exportList, importBackup, previewList, saveList, trackedView } from "../src/lib/manager.js";
import { newForgeRecord, newRecord, newSourceRecord } from "../src/lib/store.js";
import { CWS_ORIGINS, EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { updatesXml } from "../scripts/release-files.js";
import { listImportCounts, listImportOrigins } from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { JUST_BLACK, REAL_APPS, fixtureBytes, fixtureText, fakeUpdateServers } from "./helpers/fake-update.js";
import { fakeForge, gitlabApiRelease } from "./helpers/fake-forge.js";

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

// Review F1 (P0): a v4 backup may bring update URLs that hold the token (userinfo, query), a
// forge token (PR #26 finding 12; a cleared, empty one hides nothing) or a key; Export list leaves those records out and names them by key, never by the secret.
test("records restored from a backup whose update URL holds the token, a forge token, the VirusTotal key or a signing key are left out of the list", async () => {
  const env = profile();
  fakeGithub([]);
  const token = "github_pat_SYNTHETIC0123456789abcdef";
  const vtKey = "vt-synthetic-0123456789abcdef";
  const forgeToken = "glpat-SYNTHETIC0123456789abcdef";
  env.store.settings = { githubToken: token, vtApiKey: vtKey, forgeTokens: { "codeberg.org": "", "git.example.org": forgeToken } };
  const fileKey = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC+synthetic/key==";
  env.store[`filekey:${"e".repeat(32)}`] = fileKey;
  const ids = ["a", "b", "c", "d", "f", "g", "h"].map((c) => c.repeat(32));
  const urls = [
    `https://user:${token}@example.org/u.xml`,
    `https://example.org/u.xml?access_token=${token}`,
    `https://example.org/u.xml?k=${encodeURIComponent(fileKey)}`,
    "https://someone@example.org/u.xml",
    "https://example.org/u.xml",
    `https://example.org/u.xml?vt=${vtKey}`,
    `https://example.org/u.xml?private_token=${forgeToken}`,
  ];
  const backup = JSON.stringify({ format: "extainium-backup", version: 4, repos: [], keys: {}, fileKeys: {},
    sources: ids.map((id, i) => ({ source: "updateUrl", id, updateUrl: urls[i], name: null, installed: null })) });
  await importBackup(backup);
  assert.equal(repoKeys(env).length, 7, "the backup import keeps them");
  const text = await exportList();
  assert.ok(!text.includes(token), "the token is not in the list");
  assert.ok(!text.includes(vtKey));
  assert.ok(!text.includes(forgeToken), "the forge token is not in the list");
  assert.ok(!text.includes(fileKey) && !text.includes(encodeURIComponent(fileKey)), "the key is not in the list");
  assert.ok(!text.includes("someone@"));
  assert.deepEqual(JSON.parse(text).entries.map((e) => e.id), [ids[4]]);
  env.newDownloadState = "complete";
  const saved = await saveList("l.json");
  assert.deepEqual(saved.omitted, [
    { key: `url:${ids[0]}`, reason: "secret" }, { key: `url:${ids[1]}`, reason: "secret" },
    { key: `url:${ids[2]}`, reason: "secret" }, { key: `url:${ids[3]}`, reason: "credentials" },
    { key: `url:${ids[5]}`, reason: "secret" }, { key: `url:${ids[6]}`, reason: "secret" },
  ]);
  const file = new TextDecoder().decode(env.files.get(1).bytes);
  assert.ok(!file.includes(token) && !file.includes(vtKey) && !file.includes(forgeToken));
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

// ---- GitLab and Codeberg (Forgejo) entries ----

// The real Codeberg answer (test/fixtures/SOURCES.md) and a GitLab project in nested groups (built answer: no gitlab.com calls).
const CODEBERG_API = "https://codeberg.org/api/v1/repos/LibRedirect/browser_extension/releases";
const CODEBERG_PAGE = JSON.parse(fixtureText("codeberg-libredirect-releases.json"));
const LR_KEY = "forgejo:codeberg.org/libredirect/browser_extension";
const LR_CRX = "https://codeberg.org/LibRedirect/browser_extension/releases/download/v3.5.1/libredirect-3.5.1.crx";
const GL_PROJECT = "Group/Sub.Group/ext-project";
const GL_API = "https://gitlab.com/api/v4/projects/Group%2FSub.Group%2Fext-project/releases";
const GL_KEY = "gitlab:gitlab.com/group/sub.group/ext-project";
const GL_CRX = "https://gitlab.com/api/v4/projects/42/packages/generic/ext/1.0/ext-1.0.crx";
const CODEBERG = "https://codeberg.org/*";
const GITLAB = "https://gitlab.com/*";

// Requirement: a forge record exports as its source, host, path, template, pre-release setting and name, never its key.
test("exportList writes a forge record's project and settings and leaves out its signing key", async () => {
  const env = profile();
  fakeGithub([]);
  put(env, GL_KEY, { ...newForgeRecord("gitlab", "gitlab.com", GL_PROJECT), template: "ext-{version}.zip", includePrereleases: true, extensionId: RSA_ID,
    installed: { tag: "1.0", digest: null, version: "1.0" }, paused: true, redirectOrigins: ["https://cdn.example/*"] });
  put(env, LR_KEY, newForgeRecord("forgejo", "codeberg.org", "LibRedirect/browser_extension"));
  const key = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC+synthetic/forge/key==";
  env.store[`key:${GL_KEY}`] = key;
  const text = await exportList();
  assert.ok(!text.includes(key) && !/installed|paused|redirectOrigins|cdn\.example/.test(text), text);
  assert.deepEqual(JSON.parse(text).entries, [
    { source: "forgejo", host: "codeberg.org", path: "LibRedirect/browser_extension", template: null, includePrereleases: false, name: null },
    { source: "gitlab", host: "gitlab.com", path: GL_PROJECT, template: "ext-{version}.zip", includePrereleases: true, name: null },
  ]);
  assert.equal(JSON.parse(text).version, 1);
});

// Regression (forge worker, 2026-12-17): a pasted gitlab.com or codeberg.org line read as an update-URL
// entry without an ID, and Check list threw. Now: forge entries asking for their instance's host.
test("pasted gitlab.com and codeberg.org lines are checked as forge entries that need their instance's host", async () => {
  const env = profile();
  fakeGithub([]);
  const log = fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE] });
  put(env, `cws:${JUST_BLACK}`, newSourceRecord("cws", JUST_BLACK));
  env.granted.add(GITLAB);
  const items = await previewList([
    `https://gitlab.com/${GL_PROJECT}/-/releases`,
    "https://codeberg.org/LibRedirect/browser_extension",
    "codeberg.org/libredirect/browser_extension",
    "gitlab:https://git.example.org/a/b",
    "https://gitlab.com/group",
  ].join("\n"));
  assert.deepEqual(items.map((i) => [i.status, i.key, i.needsOrigins]), [
    ["add", GL_KEY, []],
    ["add", LR_KEY, [CODEBERG]],
    ["duplicate", LR_KEY, []],
    ["add", "gitlab:git.example.org/a/b", ["https://git.example.org/*"]],
    ["invalid", null, []],
  ]);
  assert.deepEqual(listImportOrigins(items), [CODEBERG, "https://git.example.org/*"]);
  assert.equal(log.requests.length, 0, "checking a list asks no forge");
  assert.deepEqual(repoKeys(env), [`repo:cws:${JUST_BLACK}`]);
});

// Requirement: a forge entry is added as the Add field adds it, with the list's template and pre-release setting;
// an export of the result reads back as the same entries.
test("forge entries of a list file are added with their template and pre-release setting, and export again as written", async () => {
  const env = profile();
  fakeGithub([]);
  const glRelease = gitlabApiRelease({ tag: "1.0", project: GL_PROJECT, upcoming: true, releasedAt: "2027-06-01T00:00:00.000Z", links: [{ name: "Chromium build", url: GL_CRX }] });
  fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE], files: { [LR_CRX]: RSA_CRX } });
  fakeForge({ api: GL_API, pages: [[glRelease]], files: { [GL_CRX]: fixtureBytes("signed-ecdsa.crx") } });
  const entries = [
    { source: "forgejo", host: "codeberg.org", path: "LibRedirect/browser_extension", template: "libredirect-{version}.crx", includePrereleases: false, name: "LibRedirect" },
    { source: "gitlab", host: "gitlab.com", path: GL_PROJECT, template: "ext-{version}.crx", includePrereleases: true, name: null },
  ];
  const text = JSON.stringify({ format: "extainium-list", version: 1, entries });
  const plan = await previewList(text);
  assert.deepEqual(plan.map((p) => [p.status, p.key, p.needsOrigins]), [["add", LR_KEY, [CODEBERG]], ["add", GL_KEY, [GITLAB]]]);
  env.granted.add(CODEBERG);
  env.granted.add(GITLAB);
  for (const p of plan) assert.equal(await addListEntry(p.entry), p.key);
  const lr = env.store[`repo:${LR_KEY}`];
  assert.deepEqual([lr.template, lr.includePrereleases, lr.extensionId, lr.name], ["libredirect-{version}.crx", false, RSA_ID, undefined]);
  const gl = env.store[`repo:${GL_KEY}`];
  assert.deepEqual([gl.template, gl.includePrereleases, gl.extensionId], ["ext-{version}.crx", true, JSON.parse(fixtureText("crx-fixtures.json"))["signed-ecdsa.crx"]],
    "linked to the file the template selects in an upcoming release (a pre-release)");
  assert.deepEqual(keyEntries(env), [], "no key comes from a list");
  assert.deepEqual((await previewList(text)).map((p) => p.status), ["tracked", "tracked"]);
  assert.deepEqual(JSON.parse(await exportList()).entries, [entries[0], entries[1]].map((e) => ({ ...e, name: null })).sort((a, b) => a.source.localeCompare(b.source)));
});

// The add path's rules for forge entries: nothing tracked without the instance's host (named, for Allow access and add),
// a project tracked already, an invalid entry.
test("addListEntry of a forge entry without its host or tracked already tracks nothing and names the host", async () => {
  const env = profile();
  fakeGithub([]);
  const log = fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE] });
  const entry = { source: "forgejo", host: "codeberg.org", path: "LibRedirect/browser_extension", template: null, includePrereleases: false, name: null };
  await assert.rejects(addListEntry(entry), (e) => {
    assert.deepEqual(e.neededOrigins, [CODEBERG]);
    assert.match(e.message, /no host permission for https:\/\/codeberg\.org\/\*$/);
    return true;
  });
  assert.equal(log.requests.length, 0);
  assert.deepEqual(repoKeys(env), []);
  put(env, LR_KEY, newForgeRecord("forgejo", "codeberg.org", "LibRedirect/browser_extension"));
  env.granted.add(CODEBERG);
  await assert.rejects(addListEntry({ ...entry, path: "libredirect/BROWSER_EXTENSION" }), new RegExp(`^Error: add repo: ${LR_KEY} is already tracked`));
  await assert.rejects(addListEntry({ ...entry, host: "user@codeberg.org" }), /^Error: add list entry: host and path are not a forgejo project/);
  assert.deepEqual(repoKeys(env), [`repo:${LR_KEY}`]);
});
