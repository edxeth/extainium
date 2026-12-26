import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome, v1Backup } from "./helpers/fake-chrome.js";
import { friendly } from "../src/friendly.js";
import { bindSyncForm } from "../src/sync-form.js";
import * as page from "../src/lib/manager.js";
import { newRecord, putRepo } from "../src/lib/store.js";

const other = await import("../src/lib/manager.js?tab=other");
const dav = { provider: "webdav", webdavUrl: "https://dav.example.org/file", webdavUser: "reader", gistId: "" };
const gist = { ...dav, provider: "gist", webdavUrl: "" };

// The options page's sync form: $(id) gives a field or button, click(id) the
// promise of the action that the click starts.
function openForm(showImportResult = () => {}) {
  const fields = new Map();
  function $(id) {
    if (!fields.has(id)) fields.set(id, Object.assign(new EventTarget(), { value: "" }));
    return fields.get(id);
  }
  let action;
  bindSyncForm($, (_, fn) => { action = fn(() => {}); }, () => {}, showImportResult);
  const click = (id) => {
    $(id).dispatchEvent(new Event("click"));
    return action;
  };
  return { $, click };
}

// A Gist and WebDAV server whose clock is ahead of this browser's by skewMs.
// files: URL -> { content, at (ms) }; every write goes to writes.
function fakeRemote(t, { skewMs = 0 } = {}) {
  const files = new Map();
  const writes = [];
  let last = 0;
  // Whole seconds, as HTTP dates have; every write gets a later one.
  const tick = () => (last = Math.max(last + 1000, Math.floor((Date.now() + skewMs) / 1000) * 1000));
  const store = (url, content) => files.set(url, { content, at: tick() });
  t.mock.method(globalThis, "fetch", async (input, { method = "GET", body } = {}) => {
    const url = String(input);
    const isGist = url.startsWith("https://api.github.com/gists/");
    if (method === "PUT" || method === "PATCH") {
      writes.push(url);
      store(url, isGist ? JSON.parse(body).files["extainium-sync.enc.json"].content : body);
    }
    const file = files.get(url);
    if (!file) return new Response(null, { status: 404 });
    if (isGist) {
      return Response.json({
        id: url.split("/").pop(), public: false, updated_at: new Date(file.at).toISOString(),
        files: { "extainium-sync.enc.json": { content: file.content } },
      });
    }
    if (method === "PUT") return new Response(null, { status: 204, headers: { date: new Date(file.at).toUTCString() } });
    return new Response(method === "HEAD" ? null : file.content, { headers: { "last-modified": new Date(file.at).toUTCString() } });
  });
  return { store, writes };
}
const gistUrl = (id) => `https://api.github.com/gists/${id}`;
// An encrypted backup of the given repos, as another browser would push it.
async function backupOf(...repos) {
  fakeChrome();
  for (const repo of repos) await putRepo(newRecord("owner", repo));
  return page.exportEncryptedBackup("test");
}

test("settings push and pull request access in the click, stop on denial and use the original fields", async (t) => {
  fakeChrome();
  await page.setSyncConfig(dav);
  const imported = [];
  const { $, click: start } = openForm((res) => imported.push(res));
  await new Promise((resolve) => setImmediate(resolve));
  $("syncPassphrase").value = "test";
  let payload;
  const methods = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), dav.webdavUrl);
    methods.push(init.method);
    if (init.method === "HEAD") return new Response(null, { status: 404 });
    if (init.method === "PUT") payload = init.body;
    return new Response(init.method === "GET" ? payload : null);
  });
  const request = chrome.permissions.request;
  let allow = false;
  const prompts = [];
  chrome.permissions.request = (req) => {
    prompts.push(req.origins);
    return allow ? request(req) : Promise.resolve(false);
  };
  function click(id) {
    const count = prompts.length;
    const action = start(id);
    assert.deepEqual(prompts.slice(count), [["https://dav.example.org/*"]]);
    return action;
  }
  for (const id of ["syncPush", "syncPreview", "syncPull"]) await assert.rejects(click(id), /was not granted/);
  assert.deepEqual(methods, []);
  allow = true;
  $("syncPassphrase").value = "";
  await assert.rejects(start("syncPull"), { code: "sync-passphrase-required" });
  assert.equal(prompts.length, 3);
  $("syncPassphrase").value = "test";
  const push = click("syncPush");
  $("syncWebDavUrl").value = "https://other.example.org/";
  $("syncPassphrase").value = "changed";
  await push;
  $("syncWebDavUrl").value = dav.webdavUrl;
  $("syncPassphrase").value = "test";
  await click("syncPull");
  assert.deepEqual(methods, ["HEAD", "PUT", "GET"]);
  assert.equal(imported[0].count, 0);
  $("syncWebDavUrl").value = "invalid";
  await assert.rejects(start("syncPull"), { code: "sync-webdav-url-invalid" });
  assert.equal(prompts.length, 5);
});

test("an unknown provider never falls back to Gist", async () => {
  fakeChrome();
  const config = { ...gist, provider: "unknown" };
  await assert.rejects(page.syncPush("test", { config }), { code: "sync-provider-invalid" });
  await assert.rejects(page.syncPull("test", { config }), { code: "sync-provider-invalid" });
  await assert.rejects(page.setSyncConfig(config), { code: "sync-provider-invalid" });
});

test("file import accepts plain and encrypted backups and rejects malformed JSON", async () => {
  fakeChrome();
  assert.equal((await page.importBackup(v1Backup([]))).count, 0);
  await assert.rejects(page.importBackup("{"), /not JSON/);
  const encrypted = await page.exportEncryptedBackup("test");
  assert.equal((await page.importBackup(encrypted, "test")).count, 0);
  await assert.rejects(page.importBackup(encrypted, "wrong"), { code: "sync-decrypt-failed" });
});

test("no settings write can persist a WebDAV password, even from a hidden field", async () => {
  const writes = [];
  fakeChrome({ hooks: { beforeSet: (obj) => { if (obj.syncConfig) writes.push(obj.syncConfig); } } });
  const webdavUrl = "https://u:secret@dav.example.org/";
  await assert.rejects(page.setSyncConfig({ ...dav, webdavUrl }));
  await assert.rejects(page.setSyncConfig({ ...dav, webdavUrl: "invalid" }));
  assert.deepEqual(writes, []);
  await page.setSyncConfig({ ...dav, webdavPassword: "secret" });
  await page.setSyncConfig({ ...gist, webdavUrl });
  for (const saved of writes) {
    assert.equal(saved.webdavPassword, undefined);
    assert.equal(saved.webdavUrl, dav.webdavUrl);
  }
});

test("two tabs serialize whole pushes and settings saves without changing destinations", async (t) => {
  const env = fakeChrome();
  env.granted.add("https://dav.example.org/*");
  const second = { ...dav, webdavUrl: dav.webdavUrl + "2" };
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, { method }) => {
    if (method === "HEAD") return new Response(null, { status: 404 });
    urls.push(String(url));
    started.resolve();
    await finish.promise;
    return new Response(null, { status: 204 });
  });
  await page.setSyncConfig(dav);
  const push = page.syncPush("test", { config: dav });
  await Promise.race([started.promise, push]);
  const next = other.syncPush("test", { config: second });
  const save = other.setSyncConfig(gist);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    const { pending } = await navigator.locks.query();
    assert.equal(pending.filter((l) => l.name === "extainium-op").length, 2);
  } finally {
    finish.resolve();
    await Promise.all([push, next, save]);
  }
  assert.deepEqual(urls, [dav.webdavUrl, second.webdavUrl]);
  assert.equal((await page.getSyncConfig()).provider, "gist");
});

test("an invalid WebDAV URL from an older profile cannot cause an unrecorded Gist upload", async (t) => {
  fakeChrome();
  await page.setGithubToken("test");
  await chrome.storage.local.set({ syncConfig: { ...gist, webdavUrl: "https://u:secret@dav.example.org/" } });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "abc123", public: false }));
  await assert.rejects(page.syncPush("test", { config: gist }), { code: "sync-webdav-url-credentials" });
  assert.equal(fetch.mock.callCount(), 0);
  await page.setSyncConfig(dav);
  assert.equal((await page.syncPush("test", { config: gist })).gistId, "abc123");
});

test("a stale WebDAV save preserves the Gist created by a concurrent push", async (t) => {
  fakeChrome();
  await page.setGithubToken("test");
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: "abc123", public: false }));
  const first = page.syncPush("test", { config: gist });
  await Promise.all([first, other.setSyncConfig(dav)]);
  assert.equal((await page.getSyncConfig()).gistId, "abc123");
  await other.setSyncConfig({ ...dav, gistId: "old" });
  assert.equal((await page.getSyncConfig()).gistId, "abc123");
  await page.setSyncConfig(gist, "abc123"); // intentional clear from an up-to-date form
  assert.equal((await page.getSyncConfig()).gistId, "");
});

test("two blank Gist forms cannot create two destinations", async (t) => {
  fakeChrome();
  await page.setGithubToken("test");
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "abc123", public: false }));
  const first = page.syncPush("test", { config: gist });
  const stale = other.syncPush("test", { config: gist });
  await assert.rejects(stale, { code: "sync-gist-changed" });
  assert.equal((await first).gistId, "abc123");
  await assert.rejects(other.setSyncConfig(gist, ""), { code: "sync-gist-changed" });
  await assert.rejects(other.syncPush("test", { config: gist }), { code: "sync-gist-changed" });
  assert.equal((await page.getSyncConfig()).gistId, "abc123");
  assert.equal(fetch.mock.callCount(), 1);
});

test("a push refuses a backup this browser has not synced; preview changes nothing, pull settles it", async (t) => {
  const theirs = await backupOf("kept", "new");
  const env = fakeChrome();
  await page.setGithubToken("test");
  await putRepo(newRecord("owner", "kept"));
  const server = fakeRemote(t, { skewMs: 60_000 });
  const config = { ...gist, gistId: "abc123" };
  server.store(gistUrl("abc123"), theirs);
  const refused = () => assert.rejects(page.syncPush("test", { config }), { code: "sync-conflict" });
  await refused();

  const before = structuredClone(env.store);
  const { remoteUpdatedAt, ...preview } = await page.previewSyncPull("test", { config });
  assert.deepEqual(preview, { provider: "gist", totalRepos: 2, newRepos: 1, existingRepos: 1, warnings: [] });
  assert.ok(Date.parse(remoteUpdatedAt));
  await assert.rejects(page.previewSyncPull("wrong", { config }), { code: "sync-decrypt-failed" });
  assert.deepEqual(env.store, before);
  await refused(); // seeing a preview is not a sync
  assert.deepEqual(server.writes, []);

  await page.syncPull("test", { config });
  assert.ok(Date.parse((await page.getSyncConfig()).lastSyncAt) >= Date.parse(remoteUpdatedAt));
  await page.syncPush("test", { config });
  await page.syncPush("test", { config }); // its own push is no conflict
  assert.equal(server.writes.length, 2);
  server.store(gistUrl("abc123"), theirs);
  await refused();
});

test("force replaces the reported backup only: not a later one, nor one at another destination", async (t) => {
  const theirs = await backupOf();
  fakeChrome();
  await page.setGithubToken("test");
  const server = fakeRemote(t);
  const config = { ...gist, gistId: "abc123" };
  // The other gist's backup is older than the one the user agrees to overwrite.
  server.store(gistUrl("def456"), theirs);
  server.store(gistUrl("abc123"), theirs);
  const conflict = (options) => page.syncPush("test", options).then(() => assert.fail("pushed"), (e) => {
    assert.equal(e.code, "sync-conflict", e.stack);
    return e.force;
  });
  const force = await conflict({ config });
  await conflict({ config: { ...config, gistId: "def456" }, force });
  server.store(gistUrl("abc123"), theirs);
  const renewed = await conflict({ config, force });
  assert.deepEqual(server.writes, []);
  await page.syncPush("test", { config, force: renewed });
  assert.deepEqual(server.writes, [gistUrl("abc123")]);
});

// Last-Modified is the server's time: compared with this browser's clock, a
// slow server hides another browser's push and a fast one reports a false conflict.
for (const skewMs of [-3_600_000, 3_600_000]) {
  test(`WebDAV conflicts do not depend on the clocks agreeing (server ${skewMs / 60_000} min)`, async (t) => {
    const theirs = await backupOf();
    const env = fakeChrome();
    env.granted.add("https://dav.example.org/*");
    const server = fakeRemote(t, { skewMs });
    const push = () => page.syncPush("test", { config: dav });
    await push();
    await push();
    for (const settle of [page.syncPull, page.syncPush]) {
      server.store(dav.webdavUrl, theirs);
      const { force } = await push().then(() => assert.fail("pushed over another browser's backup"), (e) => e);
      await settle("test", { config: dav, force });
      await push();
    }
    // Another account at the same address may be another file.
    await assert.rejects(page.syncPush("test", { config: { ...dav, webdavUser: "other" } }), { code: "sync-conflict" });
  });
}

test("a push stops when the check of the remote backup fails", async (t) => {
  const env = fakeChrome();
  env.granted.add("https://dav.example.org/*");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await assert.rejects(page.syncPush("test", { config: dav }), { code: "sync-http-error" });
  assert.deepEqual(fetch.mock.calls.map((c) => c.arguments[1].method), ["HEAD"]);
});

test("Force push is offered after a conflict, for the destination it was reported for", async (t) => {
  const theirs = await backupOf();
  fakeChrome();
  await page.setSyncConfig(dav);
  const server = fakeRemote(t);
  server.store(dav.webdavUrl, theirs);
  const { $, click } = openForm();
  await new Promise((resolve) => setImmediate(resolve));
  $("syncPassphrase").value = "test";
  const offered = () => $("syncForcePush").hidden === false;
  const conflict = (e) => e.code === "sync-conflict" && /Force push/.test(friendly(e).text);
  const edit = (url) => {
    $("syncWebDavUrl").value = url;
    $("syncWebDavUrl").dispatchEvent(new Event("input"));
  };

  await assert.rejects(click("syncPush"), conflict);
  assert.ok(offered());
  edit(dav.webdavUrl + "2");
  assert.ok(!offered(), "withdrawn when the destination is edited");

  edit(dav.webdavUrl);
  const late = click("syncPush");
  edit(dav.webdavUrl + "2");
  await assert.rejects(late, conflict);
  assert.ok(!offered(), "not offered when the destination was edited meanwhile");

  edit(dav.webdavUrl);
  await assert.rejects(click("syncPush"), conflict);
  assert.match(await click("syncPreview"), /0 new, 0 already tracked/);
  assert.ok(offered(), "still offered after a preview");
  server.store(dav.webdavUrl, theirs);
  await assert.rejects(click("syncForcePush"), conflict);
  assert.deepEqual(server.writes, []);
  await click("syncForcePush");
  assert.deepEqual(server.writes, [dav.webdavUrl]);
  assert.ok(!offered());
});
