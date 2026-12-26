// Custom sources ("custom:<https-url>", src/lib/custom-source.js): what a check
// announces (digest, build identity, age, file name) and what installing does
// with it, through the manager and the browser fakes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { checkCustomSource } from "../src/lib/custom-source.js";
import { simplifyForgeReleases } from "../src/lib/forges.js";
import { DAY_MS } from "../src/lib/hold.js";
import { updateState } from "../src/lib/releases.js";
import { newCustomSourceRecord, repoKey } from "../src/lib/store.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fixtureBytes, fixtureText } from "./helpers/fake-update.js";
import { fakeForge, gitlabApiRelease } from "./helpers/fake-forge.js";

const { checkRepo, installRelease, setMinReleaseAge, trackedView } = manager;
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

const T = { timeout: 20000 };
const RSA_CRX = fixtureBytes("signed-rsa.crx"); // manifest version 1.0
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const ECDSA_CRX = fixtureBytes("signed-ecdsa.crx");
const ZIP = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url)));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const META = "https://dl.example.org/latest.json";
const DIRECT = "https://dl.example.org/ext.crx";

// A tracked custom source at META whose JSON answer is served.json and whose
// files are served.files; extensions: the installed ones.
function profile({ json, files = {}, record = {}, extensions = [] }) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  env.granted.add("https://dl.example.org/*");
  fakeGithub([]);
  const served = { json, files };
  fakeForge({ api: "https://unused.example/", files: new Proxy({}, {
    getOwnPropertyDescriptor: (t, url) => (url === META || Object.hasOwn(served.files, url) ? { configurable: true, enumerable: true, value: null } : undefined),
    get: (t, url) => (url === META ? () => new Response(JSON.stringify(served.json)) : served.files[url]),
  }) });
  const fresh = { ...newCustomSourceRecord(META), ...record };
  const key = repoKey(fresh);
  env.store["repo:" + key] = fresh;
  return { env, key, served, stored: () => env.store["repo:" + key] };
}

const checkJson = (json) => checkCustomSource(newCustomSourceRecord(META), { fetchFn: async () => new Response(JSON.stringify(json)) });
const checkDirect = (headers, url = DIRECT) => checkCustomSource(newCustomSourceRecord(url, { mode: "direct" }), { fetchFn: async () => new Response(null, { headers }) });

// ---- the announced SHA-256 ----

// Requirement: bytes that differ from the announced SHA-256 are neither packed, signed nor handed to the browser.
test("property: a download that is not the announced file is refused before packaging", T, async () => {
  const change = fc.oneof(
    fc.tuple(fc.nat(ZIP.length - 1), fc.integer({ min: 1, max: 255 })).map(([i, x]) => ZIP.map((b, j) => (j === i ? b ^ x : b))),
    fc.nat(ZIP.length - 1).map((n) => ZIP.slice(0, n)),
    fc.uint8Array({ minLength: 1, maxLength: 20 }).map((tail) => new Uint8Array([...ZIP, ...tail])),
    fc.constant(RSA_CRX), // a valid package, but not the announced one
  );
  await fc.assert(fc.asyncProperty(change, async (bytes) => {
    const url = "https://dl.example.org/ext.zip";
    const { env, key, stored } = profile({ json: { version: "1.0", url, sha256: sha256(ZIP) }, files: { [url]: bytes } });
    await checkRepo(key);
    const steps = [];
    await assert.rejects(installRelease(key, undefined, (s) => steps.push(s)), { code: "ASSET_DIGEST_MISMATCH" });
    assert.deepEqual(steps, ["Downloading ext.zip…"], "no packing or CRX step");
    assert.equal(env.handedOff.length, 0);
    assert.equal(stored().installed, null);
    assert.match(stored().installError.message, /sha256/);
  }), { numRuns: 40, examples: [[RSA_CRX]] });
});

test("a reused custom URL installs the fresh package, not the cached build", T, async () => {
  const { env, key } = profile({ json: { version: "2.0", url: DIRECT },
    files: { [DIRECT]: (_, init) => new Response(init.cache === "no-store" ? RSA_CRX : ZIP) } });
  await checkRepo(key);
  await installRelease(key);
  assert.deepEqual(env.handedOff, [RSA_CRX]);
});

test("the announced file installs, and its digest is kept as sha256:<lowercase hex>", T, async () => {
  for (const announced of [{ sha256: sha256(RSA_CRX).toUpperCase() }, { digest: "SHA256:" + sha256(RSA_CRX) }]) {
    const { env, key } = profile({ json: { version: "1.0", url: DIRECT, ...announced }, files: { [DIRECT]: RSA_CRX } });
    await checkRepo(key);
    assert.equal((await installRelease(key)).extensionId, RSA_ID);
    assert.deepEqual(env.handedOff, [RSA_CRX]);
    const [entry] = Object.entries(env.store).filter(([k]) => k.startsWith("install:")).map(([, v]) => v);
    assert.equal(entry.installed.digest, "sha256:" + sha256(RSA_CRX));
  }
});

// Requirement: an announcement that cannot be verified is an error, not a download without a check.
test("property: an announced digest that is not a SHA-256 fails the check", async () => {
  const hex = (n) => fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: n, maxLength: n });
  const bad = fc.oneof(
    fc.string(), fc.integer(), fc.boolean(), fc.constant({}),
    fc.integer({ min: 0, max: 130 }).filter((n) => n !== 64).chain(hex),
    hex(64).map((h) => "sha512:" + h), hex(64).map((h) => "etag:" + h), hex(63).map((h) => h + "g"),
  );
  await fc.assert(fc.asyncProperty(fc.constantFrom("sha256", "digest"), bad, async (field, value) => {
    await assert.rejects(checkJson({ version: "1.0", url: DIRECT, [field]: value }), { code: "CUSTOM_DIGEST_INVALID", neededOrigins: [] });
  }));
  for (const none of [{}, { sha256: null }]) assert.equal((await checkJson({ version: "1.0", url: DIRECT, ...none })).releases[0].assets[0].digest, null);
});

// ---- the build a direct URL serves ----

// Quoted ETags of any form servers send: hex, "<mtime>-<size>", versions.
const etag = fc.oneof(fc.stringMatching(/^[0-9a-f]{4,32}$/), fc.stringMatching(/^[0-9a-f]{4,12}-[0-9a-f]{2,8}$/), fc.stringMatching(/^v?[0-9]\.[0-9]\.[0-9]$/)).map((s) => `"${s}"`);
const httpDate = fc.date({ min: new Date("2000-01-01T00:00:00Z"), max: new Date("2037-01-01T00:00:00Z"), noInvalidDate: true }).map((d) => d.toUTCString());

// Requirement: a check invents no date, so the same answer is the same release whenever it is asked.
test("property: a repeated check of an unchanged file gives the same release at any time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const headers = fc.record({ etag, "last-modified": fc.oneof(httpDate, fc.constant("not a date")) }, { requiredKeys: [] });
  await fc.assert(fc.asyncProperty(headers, fc.nat(10 * DAY_MS), async (h, later) => {
    const first = await checkDirect(h);
    t.mock.timers.setTime(Date.now() + 1 + later);
    assert.deepEqual(await checkDirect(h), first);
    const lastModified = Date.parse(h["last-modified"]);
    assert.equal(first.releases[0].publishedAt, Number.isNaN(lastModified) ? null : new Date(lastModified).toISOString());
    assert.equal(first.releases[0].assets[0].digest, null, "an ETag is no digest");
  }));
  assert.equal((await checkJson({ version: "1.0", url: DIRECT })).releases[0].publishedAt, null);
  assert.equal((await checkJson({ version: "1.0", url: DIRECT, published_at: "soon" })).releases[0].publishedAt, null);
});

// Requirement: a changed ETag is an update and an unchanged one is not, whatever digits it holds.
test("property: a direct file is an update exactly when its ETag changed", async () => {
  await fc.assert(fc.asyncProperty(etag, etag, async (before, after) => {
    const [[old], [now]] = [(await checkDirect({ etag: before })).releases, (await checkDirect({ etag: after })).releases];
    const installed = { tag: old.tag, digest: old.assets[0].digest, version: "1.0" };
    const state = updateState({ latest: { release: now, tag: now.tag, asset: now.assets[0] }, installed, trackRolling: true }, { version: "1.0" });
    assert.equal(state, before === after ? "current" : "update");
  }), { examples: [['"9f3a"', '"5c1b"'], ['"9f3a"', '"9f3a"']] });
});

// ---- minimum release age without a publish date ----

test("an update without a publish date waits from when a check first saw that build", T, async (t) => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const build = (version, bytes) => ({ version, url: DIRECT, sha256: sha256(bytes) });
  const { key, served } = profile({
    json: build("2.0", RSA_CRX), files: { [DIRECT]: RSA_CRX },
    record: { extensionId: RSA_ID, installed: { tag: "1.0", digest: null, version: "1.0" } },
    extensions: [{ id: RSA_ID, name: "Fixture", version: "1.0", enabled: true, installType: "normal" }],
  });
  await setMinReleaseAge(2);
  const state = async () => { const [v] = await trackedView(); return [v.state, v.hold && v.hold.until]; };
  await checkRepo(key);
  assert.deepEqual(await state(), ["waiting", start + 2 * DAY_MS]);
  t.mock.timers.setTime(start + DAY_MS);
  await checkRepo(key);
  assert.deepEqual(await state(), ["waiting", start + 2 * DAY_MS], "a repeated check does not move the wait");
  await assert.rejects(installRelease(key), /held back until 2026-12-03T00:00:00\.000Z/);
  // The same version rebuilt is another build: its own wait.
  served.json = build("2.0", ECDSA_CRX);
  await checkRepo(key);
  assert.deepEqual(await state(), ["waiting", start + 3 * DAY_MS]);
  t.mock.timers.setTime(start + 3 * DAY_MS);
  assert.deepEqual(await state(), ["update", null]);
});

// ---- the release page link ----

// Requirement: the UI links to htmlUrl, so it is an https URL whatever the answer holds.
test("property: a release page that is not an https URL is replaced by the source's own URL", async () => {
  const pageOf = async (html_url) => (await checkJson({ version: "1.0", url: DIRECT, html_url })).releases[0].htmlUrl;
  const other = fc.oneof(
    fc.constantFrom("javascript", "data", "http", "file", "chrome-extension", "JavaScript", " javascript").chain((s) => fc.webPath().map((p) => `${s}://example.org${p}`)),
    fc.constantFrom("javascript:alert(1)", "data:text/html,x", "https://", "https://[", "http:page"), fc.integer(), fc.constant(null), fc.constant({}),
  );
  await fc.assert(fc.asyncProperty(other, async (v) => assert.equal(await pageOf(v), META)));
  assert.equal(await pageOf("https://example.org/notes/1.0"), "https://example.org/notes/1.0");
  assert.equal(await pageOf("/notes/1.0"), "https://dl.example.org/notes/1.0", "relative to the source, as the download URL");
});

// ---- file names ----

// Requirement: a custom source announces one file, which stays the selected one when its name changes.
test("property: whatever the announced file is called, a check selects it", T, async () => {
  const version = fc.tuple(fc.nat(30), fc.nat(30), fc.nat(30)).map((p) => p.join("."));
  const build = fc.record({ version, name: fc.constantFrom("ext-VERSION.crx", "ext.crx", "VERSION/ext_vVERSION.zip", "ext-HASH.crx", "my%20ext%20VERSION.crx"), hash: fc.stringMatching(/^[0-9a-f]{8}$/) })
    .map((b) => ({ version: b.version, url: "https://dl.example.org/" + b.name.replaceAll("VERSION", b.version).replace("HASH", b.hash) }));
  await fc.assert(fc.asyncProperty(fc.array(build, { minLength: 2, maxLength: 5 }), async (builds) => {
    const { key, served } = profile({ json: null });
    for (const b of builds) {
      served.json = b;
      await checkRepo(key);
      const [v] = await trackedView();
      assert.equal(v.latest?.asset?.url, b.url);
      assert.equal(v.latest.tag, b.version);
    }
  }), { examples: [[[{ version: "1.0.0", url: "https://dl.example.org/ext-1.0.0.crx" }, { version: "1.1.0", url: "https://dl.example.org/ext-1.1.0.crx" }]]] });
});

test("a file name that does not decode fails the check naming the URL; a download endpoint needs an explicit package name", async () => {
  const bad = "https://dl.example.org/ext%E0%A4.crx";
  await assert.rejects(checkJson({ version: "1.0", url: bad }), (e) => e.code === "FILE_NAME_ENCODING" && e.message.includes(bad) && e.neededOrigins.length === 0);
  await assert.rejects(checkDirect({}, bad), { code: "FILE_NAME_ENCODING" });
  const endpoint = { version: "1.0", url: "https://dl.example.org/get?id=5" };
  await assert.rejects(checkJson(endpoint), { code: "CUSTOM_FILENAME_REQUIRED" });
  assert.equal((await checkJson({ ...endpoint, filename: "addon.zip" })).releases[0].assets[0].name, "addon.zip");
});

// Requirement: one undecodable link does not take a GitLab project's other files away.
test("a GitLab link whose URL does not decode keeps its own name, and the release its other files", () => {
  const release = gitlabApiRelease({ tag: "v1", links: [
    { name: "Extension", url: "https://gitlab.com/f/ext%E0%A4.crx", direct: "https://gitlab.com/f/ext%E0%A4.crx" },
    { name: "Other", url: "https://gitlab.com/f/my%20ext.crx", direct: "https://gitlab.com/f/my%20ext.crx" },
  ] });
  const [{ assets }] = simplifyForgeReleases({ source: "gitlab", host: "gitlab.com", path: "g/p" }, [release]);
  assert.deepEqual(assets.map((a) => a.name), ["Extension", "my ext.crx"]);
});
