// GitLab and Forgejo (Codeberg) release sources (src/lib/forges.js and their
// records in manager.js). The APIs answer with the real saved answers listed
// in test/fixtures/SOURCES.md, or with releases built in the same form
// (test/helpers/fake-forge.js); downloads are the node:crypto-signed CRX
// fixtures and the zip fixture.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { fetchForgeReleases, forgeKey, parseForgeInput, parseForgeKey, simplifyForgeReleases } from "../src/lib/forges.js";
import { parseSourceInput } from "../src/lib/sources.js";
import { parseBackup, repoKey } from "../src/lib/store.js";
import { addOrigins, waitingForBrowser } from "../src/ui-logic.js";
import { friendly } from "../src/friendly.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fixtureBytes, fixtureText, fakeUpdateServers } from "./helpers/fake-update.js";
import { fakeForge, forgejoApiRelease, gitlabApiRelease, savedAnswer } from "./helpers/fake-forge.js";

const { addRepo, checkAll, checkRepo, exportBackup, importBackup, installRelease, previewAdd, removeRepo, setPrereleases, trackedView } = manager;

const RSA_CRX = fixtureBytes("signed-rsa.crx"); // manifest version 1.0
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const ECDSA_CRX = fixtureBytes("signed-ecdsa.crx");
const ECDSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-ecdsa.crx"];
const zip = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url))); // manifest version 1.0
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

// The real Codeberg answer (LibRedirect, 3 releases per page).
const CODEBERG_API = "https://codeberg.org/api/v1/repos/LibRedirect/browser_extension/releases";
const CODEBERG_PAGE = JSON.parse(fixtureText("codeberg-libredirect-releases.json"));
const LR_KEY = "forgejo:codeberg.org/libredirect/browser_extension";
const LR_CRX = "https://codeberg.org/LibRedirect/browser_extension/releases/download/v3.5.1/libredirect-3.5.1.crx";
const CODEBERG = "https://codeberg.org/*";
const GITLAB = "https://gitlab.com/*";

function profile({ extensions = [] } = {}) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  fakeGithub([]);
  return env;
}
const storeSnapshot = (env) => JSON.stringify(env.store);
const repoKeys = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:")).sort();

// ---- parsing (pure) ----

// GitLab names: letters, digits, "_", "-", "."; not starting with "-" or ".".
const segment = fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,9}[A-Za-z0-9])?$/).filter((s) => !/\.git$/i.test(s));
const RESERVED_FIRST = ["-", "api", "admin", "dashboard", "explore", "groups", "help", "projects", "search", "users", "uploads", "assets", "oauth",
  "attachments", "avatars", "notifications", "org", "repo", "user", "login"];
const project = fc.array(segment, { minLength: 2, maxLength: 22 }).filter((p) => !RESERVED_FIRST.includes(p[0].toLowerCase()));
const linkForm = fc.record({
  scheme: fc.constantFrom("https://", "http://", ""),
  www: fc.boolean(),
  git: fc.boolean(),
  tail: fc.constantFrom("", "/", "/-/releases", "/-/releases/v1.2.3", "/-/tree/main/src", "?tab=readme", "#top"),
});

// GitLab: a project link names group/subgroup.../project; anything from "/-/" on is a page of it.
test("property: a gitlab.com link of any nesting parses to its project path, with a lowercase key no other kind can have", () => {
  fc.assert(fc.property(project, linkForm, (parts, f) => {
    const path = parts.join("/");
    const raw = `${f.scheme}${f.www ? "www." : ""}gitlab.com/${path}${f.git && !f.tail.startsWith("/-") ? ".git" : ""}${f.tail}`;
    const parsed = parseSourceInput(raw);
    assert.deepEqual(parsed, { source: "gitlab", host: "gitlab.com", path });
    const key = repoKey(parsed);
    assert.equal(key, `gitlab:gitlab.com/${path}`.toLowerCase());
    // A GitHub key holds no ":", store keys start with cws: / url:.
    assert.ok(key.includes(":") && !/^(?:cws|url):/.test(key));
    assert.deepEqual(parseForgeKey(key), { source: "gitlab", host: "gitlab.com", path: path.toLowerCase() });
  }), { numRuns: 300 });
});

// Codeberg is Forgejo: owner/repo; deeper paths are pages of the repo.
test("property: a codeberg.org link parses to owner/repo whatever page of the repo it is", () => {
  fc.assert(fc.property(project, linkForm, (parts, f) => {
    const raw = `${f.scheme}${f.www ? "www." : ""}codeberg.org/${parts.join("/")}${f.git ? ".git" : ""}${f.tail}`;
    assert.deepEqual(parseSourceInput(raw), { source: "forgejo", host: "codeberg.org", path: parts.slice(0, 2).join("/") });
  }), { numRuns: 300 });
});

test("a self-hosted instance needs the gitlab: or forgejo: prefix and https; links without a project are refused", () => {
  assert.deepEqual(parseForgeInput("gitlab:https://git.example.org/a/b/c/-/releases"), { source: "gitlab", host: "git.example.org", path: "a/b/c" });
  assert.deepEqual(parseForgeInput("forgejo:Git.Example.org:8443/o/r.git"), { source: "forgejo", host: "git.example.org:8443", path: "o/r" });
  assert.equal(parseForgeInput("https://git.example.org/a/b"), null, "an unknown host without a prefix is not a forge link");
  assert.equal(parseForgeInput("gorhill/uBlock"), null);
  for (const [raw, re] of [
    ["gitlab:http://git.example.org/a/b", /^Error: parse source: a self-hosted forge must be reached over https: /],
    ["https://gitlab.com/group", /^Error: parse source: no project path in the GitLab link: /],
    ["https://codeberg.org/owner", /^Error: parse source: no project path in the Forgejo link: /],
    ["https://gitlab.com/explore/projects", /^Error: parse source: explore is a page of gitlab\.com, not a project: /],
    ["https://user:pw@gitlab.com/a/b", /^Error: parse source: a link with a user name or password: /],
    ["gitlab:https://", /^Error: parse source: not a link to a project: /],
    [`https://gitlab.com/${Array.from({ length: 23 }, (_, i) => "g" + i).join("/")}`, /more than 22 path levels/],
  ]) assert.throws(() => parseForgeInput(raw), re, raw);
  // GitHub and store input is unchanged.
  assert.deepEqual(parseSourceInput("https://github.com/o/r"), { source: "github", owner: "o", repo: "r" });
});

// ---- the real Codeberg answer ----

// Expected values read from the saved JSON with Python's json module.
test("the real Codeberg answer reads as three stable releases with their .crx and .zip files", () => {
  const releases = simplifyForgeReleases({ source: "forgejo", host: "codeberg.org", path: "LibRedirect/browser_extension" }, CODEBERG_PAGE);
  assert.deepEqual(releases.map((r) => [r.tag, r.prerelease, r.publishedAt]), [
    ["v3.5.1", false, "2026-11-04T13:13:01+01:00"], ["v3.5.0", false, "2026-11-03T16:52:34+01:00"], ["v3.4.0", false, "2026-07-24T11:25:42+02:00"],
  ]);
  assert.equal(releases[0].htmlUrl, "https://codeberg.org/LibRedirect/browser_extension/releases/tag/v3.5.1");
  assert.deepEqual(releases[0].assets, [
    { name: "libredirect-3.5.1.crx", url: LR_CRX, size: 1627702, digest: null },
    { name: "libredirect-3.5.1.zip", url: "https://codeberg.org/LibRedirect/browser_extension/releases/download/v3.5.1/libredirect-3.5.1.zip", size: 1583562, digest: null },
  ]);
});

test("drafts are dropped and an answer that is not a list of tagged releases is refused", () => {
  const r = { source: "forgejo", host: "codeberg.org", path: "o/r" };
  assert.deepEqual(simplifyForgeReleases(r, [forgejoApiRelease({ tag: "v2", draft: true }), forgejoApiRelease({ tag: "v1", prerelease: true })]).map((x) => [x.tag, x.prerelease]), [["v1", true]]);
  assert.throws(() => simplifyForgeReleases(r, { message: "x" }), /^Error: fetch forgejo:codeberg\.org\/o\/r releases: the answer is not a list of releases$/);
  assert.throws(() => simplifyForgeReleases(r, [{ name: "x" }]), /release #1 has no tag/);
});

// ---- fetching: pages, rate limits, errors ----

test("the release list follows rel=next on the same API only, and stops once enough is read", async () => {
  const env = profile();
  env.granted.add("https://codeberg.org/*"); // fetchForgeReleases' callers ask for it first (forgeOrigins)
  const r = { source: "forgejo", host: "codeberg.org", path: "o/r" };
  const api = "https://codeberg.org/api/v1/repos/o/r/releases";
  const log = fakeForge({ api, pages: [[forgejoApiRelease({ tag: "v3", prerelease: true })], [forgejoApiRelease({ tag: "v2" })], [forgejoApiRelease({ tag: "v1" })]] });
  const res = await fetchForgeReleases(r, { enough: (rels) => rels.some((x) => !x.prerelease) });
  assert.deepEqual(res.releases.map((x) => x.tag), ["v3", "v2"]);
  assert.deepEqual(log.requests.map((q) => q.url), [`${api}?limit=30`, `${api}?limit=30&page=2`]);
  assert.ok(log.requests.every((q) => q.credentials === "omit" && !("Authorization" in q.headers)), "anonymous, no token");
  fakeForge({ api, pages: [() => new Response("[]", { status: 200, headers: { link: '<https://evil.example/api/v1/repos/o/r/releases?page=2>; rel="next"' } })] });
  await assert.rejects(fetchForgeReleases(r, { enough: () => false }), /^Error: fetch forgejo:codeberg\.org\/o\/r releases: next page link leaves https:\/\/codeberg\.org\/api\/v1\/repos\/: https:\/\/evil\.example/);
});

// GitLab answers an exhausted anonymous limit with 429 and Retry-After (saved answer).
test("an exhausted anonymous rate limit is an error naming the host and when it resets, with a plain text for it", async () => {
  const env = profile();
  env.granted.add(GITLAB);
  fakeForge({ api: "https://gitlab.com/api/v4/projects/g%2Fp/releases", pages: [savedAnswer("gitlab-429.headers", "gitlab-429.txt")] });
  const before = Date.now();
  const err = await addRepo("https://gitlab.com/g/p").catch((e) => e);
  const after = Date.now();
  const m = /^fetch gitlab:gitlab\.com\/g\/p releases: gitlab\.com API rate limit exceeded until (.+)$/.exec(err.message);
  assert.ok(m, err.message);
  // Retry-After: 2188 seconds in the saved answer, counted from when the answer came (between before and after).
  const resetAt = (t) => new Date(t + 2188 * 1000).toLocaleTimeString();
  assert.ok([resetAt(before), resetAt(after)].includes(m[1]), `${m[1]} is not ${resetAt(before)} or ${resetAt(after)}`);
  assert.deepEqual(repoKeys(env), [], "a failed first check tracks nothing");
  assert.equal(friendly(err).text, `gitlab.com limits how often Extainium may ask without an account. Try again after ${m[1]}.`);
});

test("an unknown project is an HTTP 404 error with a plain text naming the instance", async () => {
  const env = profile();
  env.granted.add(CODEBERG);
  fakeForge({ api: "https://codeberg.org/api/v1/repos/o/missing/releases", pages: [() => new Response(JSON.stringify({ message: "The target couldn't be found." }), { status: 404 })] });
  const err = await previewAdd("https://codeberg.org/o/missing").catch((e) => e);
  assert.equal(err.message, "fetch forgejo:codeberg.org/o/missing releases: HTTP 404 from codeberg.org");
  assert.equal(friendly(err).text, "o/missing was not found on codeberg.org. Check the link; private projects are not supported.");
});

// ---- Add preview, add, check, install (Codeberg, real answer) ----

test("the Add form asks for the instance's host, and the preview asks nothing before it is granted", async () => {
  assert.deepEqual(addOrigins("https://codeberg.org/LibRedirect/browser_extension"), [CODEBERG]);
  assert.deepEqual(addOrigins("gitlab:https://git.example.org/a/b"), ["https://git.example.org/*"]);
  assert.deepEqual(addOrigins("o/r"), [], "GitHub needs no optional host");
  const env = profile();
  const log = fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE] });
  const p = await previewAdd("https://codeberg.org/LibRedirect/browser_extension/releases");
  assert.deepEqual([p.kind, p.key, p.needsOrigins, p.release], ["forge", LR_KEY, [CODEBERG], null]);
  assert.equal(log.requests.length, 0);
  assert.deepEqual(repoKeys(env), []);
});

test("previewAdd of a Codeberg repo lists the newest stable release's files from the real answer and writes nothing", async () => {
  const env = profile();
  env.granted.add(CODEBERG);
  fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE] });
  const before = storeSnapshot(env);
  const p = await previewAdd("codeberg.org/LibRedirect/browser_extension");
  assert.deepEqual(p, {
    kind: "forge", key: LR_KEY, source: "forgejo", host: "codeberg.org", path: "LibRedirect/browser_extension",
    title: "browser_extension", sourceLabel: "Codeberg", sourceUrl: "https://codeberg.org/LibRedirect/browser_extension", needsOrigins: [],
    release: {
      tag: "v3.5.1", publishedAt: "2026-11-04T13:13:01+01:00", htmlUrl: "https://codeberg.org/LibRedirect/browser_extension/releases/tag/v3.5.1", prerelease: false,
      assets: [{ name: "libredirect-3.5.1.crx", size: 1627702, package: true }, { name: "libredirect-3.5.1.zip", size: 1583562, package: true }],
    },
  });
  assert.equal(storeSnapshot(env), before);
});

test("a Codeberg repo is added with the preview's CRX, installed, confirmed and then current, as a GitHub repo", async () => {
  const env = profile();
  env.granted.add(CODEBERG);
  const log = fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE], files: { [LR_CRX]: RSA_CRX } });
  assert.equal(await addRepo("https://codeberg.org/LibRedirect/browser_extension", { name: "libredirect-3.5.1.crx", tag: "v3.5.1" }), LR_KEY);
  let [view] = await trackedView();
  assert.deepEqual([view.source, view.sourceLabel, view.sourceUrl, view.repoName, view.title],
    ["forgejo", "Codeberg", "https://codeberg.org/LibRedirect/browser_extension", "LibRedirect/browser_extension", "browser_extension"]);
  assert.deepEqual([view.record.template, view.record.extensionId, view.latest.tag, view.latest.asset.url, view.state, view.canInstall, view.needsOrigins],
    ["libredirect-{version}.crx", RSA_ID, "v3.5.1", LR_CRX, "not-installed", true, []]);
  assert.deepEqual(log.requests.find((q) => q.url === LR_CRX).headers, { Range: "bytes=0-65535" }, "linking reads the CRX header only");
  assert.deepEqual(await installRelease(LR_KEY), { extensionId: RSA_ID, version: "1.0", name: "Example" });
  assert.deepEqual(env.handedOff, [RSA_CRX]);
  [view] = await trackedView();
  assert.equal(view.pendingInstall.tag, "v3.5.1");
  env.install(RSA_ID, "1.0");
  await manager.handleExtensionInstalled({ id: RSA_ID, version: "1.0", name: "Example", enabled: true });
  [view] = await trackedView();
  assert.deepEqual([view.state, view.record.installed], ["current", { tag: "v3.5.1", digest: null, version: "1.0", publishedAt: "2026-11-04T13:13:01+01:00" }]);
  // A new release is an update; the check reads the API again (no feed or ETag cache).
  const next = forgejoApiRelease({ tag: "v3.6.0", publishedAt: "2026-12-01T00:00:00+01:00", repo: "LibRedirect/browser_extension", assets: [{ name: "libredirect-3.6.0.crx", bytes: RSA_CRX }] });
  fakeForge({ api: CODEBERG_API, pages: [[next, ...CODEBERG_PAGE]] });
  const { errors } = await checkAll();
  assert.deepEqual(errors, []);
  [view] = await trackedView();
  assert.deepEqual([view.state, view.latest.tag], ["update", "v3.6.0"]);
});

test("a forge record is checked and installed only with its instance's host; a missing one is named on the card", async () => {
  const env = profile();
  env.granted.add(CODEBERG);
  fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE], files: { [LR_CRX]: RSA_CRX } });
  await addRepo("https://codeberg.org/LibRedirect/browser_extension", { name: "libredirect-3.5.1.crx", tag: "v3.5.1" });
  env.granted.delete(CODEBERG);
  await assert.rejects(checkRepo(LR_KEY), new RegExp(`^Error: check ${LR_KEY}: no host permission for https://codeberg\\.org/\\*$`));
  await assert.rejects(installRelease(LR_KEY), /^Error: download libredirect-3\.5\.1\.crx: no host permission for https:\/\/codeberg\.org\/\*$/);
  assert.equal(env.handedOff.length, 0);
  assert.deepEqual((await trackedView())[0].needsOrigins, [CODEBERG]);
  env.granted.add(CODEBERG);
  await checkRepo(LR_KEY);
  const [view] = await trackedView();
  assert.deepEqual([view.needsOrigins, view.record.error], [[], null]);
});

// ---- GitLab: nested groups, asset links, signing, backups ----

const GL_PROJECT = "Group/Sub.Group/ext-project";
const GL_API = "https://gitlab.com/api/v4/projects/Group%2FSub.Group%2Fext-project/releases";
const GL_KEY = "gitlab:gitlab.com/group/sub.group/ext-project";
// A package registry link named without a file extension: its URL names the file.
const glZip = (tag) => `https://gitlab.com/api/v4/projects/42/packages/generic/ext/${tag}/ext-${tag}.zip`;
const glRelease = (tag, extra = {}) => gitlabApiRelease({ tag, project: GL_PROJECT, links: [{ name: "Chromium build", url: glZip(tag) }], ...extra });

test("a GitLab project in a nested group installs a .zip asset link, signed with the project's own key, and backs it up", async () => {
  const env = profile();
  env.granted.add(GITLAB);
  const log = fakeForge({ api: GL_API, pages: [[glRelease("1.0", { releasedAt: "2026-02-01T00:00:00.000Z" })]], files: { [glZip("1.0")]: zip } });
  const p = await previewAdd(`https://gitlab.com/${GL_PROJECT}/-/releases`);
  assert.deepEqual([p.key, p.sourceLabel, p.release.tag, p.release.assets], [GL_KEY, "GitLab", "1.0", [{ name: "ext-1.0.zip", size: null, package: true }]]);
  assert.equal(log.requests[0].url, `${GL_API}?per_page=30`, "the project path is one URL-encoded id");
  await addRepo(`gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.zip", tag: "1.0" });
  let [view] = await trackedView();
  assert.deepEqual([view.record.template, view.hasKey, view.state, view.latest.release.htmlUrl],
    ["ext-{version}.zip", true, "not-installed", `https://gitlab.com/${GL_PROJECT}/-/releases/1.0`]);
  assert.ok(env.store[`key:${GL_KEY}`], "the signing key is stored under the record key");
  const result = await installRelease(GL_KEY);
  assert.equal(result.extensionId, view.record.extensionId, "the zip is signed as the linked ID");
  // The backup carries the record and its key; another profile restores both.
  const text = await exportBackup();
  const backup = JSON.parse(text);
  assert.deepEqual(backup.forges.map(({ addedAt, ...f }) => f), [{
    source: "gitlab", host: "gitlab.com", path: GL_PROJECT, template: "ext-{version}.zip", includePrereleases: false, extensionId: result.extensionId, installed: null, trackRolling: false,
    latestNotes: { tag: "1.0", text: null }, // the selected release's notes (an empty description: none)
  }]);
  assert.equal(backup.keys[GL_KEY], env.store[`key:${GL_KEY}`]);
  const fresh = profile();
  fresh.granted.add(GITLAB);
  fakeForge({ api: GL_API, pages: [[glRelease("1.0")]], files: { [glZip("1.0")]: zip } });
  const res = await importBackup(text);
  assert.deepEqual([res.count, res.errors, res.warnings], [1, [], []]);
  [view] = await trackedView();
  assert.deepEqual([view.key, view.record.extensionId, view.state, fresh.store[`key:${GL_KEY}`]], [GL_KEY, result.extensionId, "not-installed", env.store[`key:${GL_KEY}`]]);
});

// GitLab has no pre-release flag; an upcoming release (released_at in the future) is one.
test("an upcoming GitLab release counts as a pre-release and is installed only with pre-releases on", async () => {
  const env = profile();
  env.granted.add(GITLAB);
  fakeForge({ api: GL_API, pages: [[
    glRelease("2.0", { releasedAt: "2027-06-01T00:00:00.000Z", upcoming: true }),
    glRelease("1.0", { releasedAt: "2026-02-01T00:00:00.000Z" }),
  ]], files: { [glZip("1.0")]: zip, [glZip("2.0")]: zip } });
  await addRepo(`https://gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.zip", tag: "1.0" });
  assert.equal((await trackedView())[0].latest.tag, "1.0");
  await setPrereleases(GL_KEY, true);
  const [view] = await trackedView();
  assert.deepEqual([view.latest.tag, view.latest.release.prerelease], ["2.0", true]);
});

test("an asset link on another host needs that host: named on the card, asked for, then installed; a redirect is followed only with permission", async () => {
  const env = profile();
  env.granted.add(GITLAB);
  const external = "https://downloads.example.net/ext/ext-1.0.crx";
  const mirror = "https://mirror.example.org/ext-1.0.crx";
  fakeForge({ api: GL_API, pages: [[gitlabApiRelease({ tag: "1.0", project: GL_PROJECT, links: [{ name: "ext-1.0.crx", url: external }] })]], files: { [mirror]: RSA_CRX } });
  fakeUpdateServers({ redirects: { [external]: mirror } });
  // Linking reads the CRX header from the external host: without its permission the add fails naming it.
  const err = await addRepo(`https://gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.crx", tag: "1.0" }).catch((e) => e);
  assert.match(err.message, /^download ext-1\.0\.crx: no host permission for https:\/\/downloads\.example\.net\/\*$/);
  assert.deepEqual(err.neededOrigins, ["https://downloads.example.net/*"]);
  assert.deepEqual(repoKeys(env), []);
  env.granted.add("https://downloads.example.net/*");
  const err2 = await addRepo(`https://gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.crx", tag: "1.0" }).catch((e) => e);
  assert.match(err2.message, /^download ext-1\.0\.crx: downloads\.example\.net redirects to mirror\.example\.org, and there is no host permission for https:\/\/mirror\.example\.org\/\*$/);
  assert.deepEqual(err2.neededOrigins, ["https://mirror.example.org/*"]);
  env.granted.add("https://mirror.example.org/*");
  await addRepo(`https://gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.crx", tag: "1.0" });
  const [view] = await trackedView();
  assert.deepEqual([view.record.extensionId, view.needsOrigins], [RSA_ID, []]);
  assert.deepEqual(await installRelease(GL_KEY), { extensionId: RSA_ID, version: "1.0", name: "Example" });
  // Removing the record gives back the hosts no other record needs.
  await removeRepo(GL_KEY, false);
  assert.ok(![GITLAB, "https://downloads.example.net/*", "https://mirror.example.org/*"].some((o) => env.granted.has(o)));
});

test("a release file that is not https is not downloaded", async () => {
  const env = profile();
  env.granted.add(GITLAB);
  fakeForge({ api: GL_API, pages: [[gitlabApiRelease({ tag: "1.0", project: GL_PROJECT, links: [{ name: "ext-1.0.crx", url: "http://downloads.example.net/ext-1.0.crx" }] })]] });
  const err = await addRepo(`https://gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.crx", tag: "1.0" }).catch((e) => e);
  assert.equal(err.message, "download ext-1.0.crx: not an https URL: http://downloads.example.net/ext-1.0.crx");
  assert.equal(friendly(err).text, "This release file is not offered over https, so Extainium does not download it.");
});

// AGENTS.md: one record per extension ID, also across sources.
test("a forge project whose CRX installs as an extension a GitHub repo follows is refused, naming that repo", async () => {
  const env = profile();
  env.granted.add(CODEBERG);
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  fakeForge({ api: CODEBERG_API, pages: [CODEBERG_PAGE], files: { [LR_CRX]: RSA_CRX } });
  await assert.rejects(addRepo("https://codeberg.org/LibRedirect/browser_extension", { name: "libredirect-3.5.1.crx", tag: "v3.5.1" }),
    /^Error: link forgejo:codeberg\.org\/libredirect\/browser_extension: extension \S+ is already tracked as o\/r$/);
  assert.deepEqual(repoKeys(env), ["repo:o/r"]);
});

test("a version 5 backup with a malformed forge entry is refused naming the entry and field", async () => {
  const base = { format: "extainium-backup", version: 5, exportedAt: "2026-12-17T00:00:00.000Z", repos: [], sources: [], keys: {}, fileKeys: {} };
  const ok = { source: "gitlab", host: "gitlab.com", path: "a/b", template: null, includePrereleases: false, extensionId: null, installed: null, addedAt: 1 };
  for (const [entry, re] of [
    [{ ...ok, source: "github" }, /forges #1: source is not "gitlab" or "forgejo"/],
    [{ ...ok, host: "Gitlab.com" }, /forges #1: host and path are not a gitlab project/],
    [{ ...ok, path: "a" }, /forges #1: host and path are not a gitlab project/],
    [{ ...ok, source: "forgejo", path: "a/b/c" }, /forges #1: host and path are not a forgejo project/],
    [{ ...ok, includePrereleases: "no" }, /forges #1 \(gitlab:gitlab\.com\/a\/b\): includePrereleases/],
    [{ ...ok, template: "a/b" }, /forges #1 \(gitlab:gitlab\.com\/a\/b\): template/],
  ]) await assert.rejects(parseBackup(JSON.stringify({ ...base, forges: [entry] })), re, JSON.stringify(entry));
  await assert.rejects(parseBackup(JSON.stringify({ ...base, forges: [ok, { ...ok, path: "A/B" }] })), /forges #2 \(gitlab:gitlab\.com\/a\/b\): listed twice/);
  await assert.rejects(parseBackup(JSON.stringify({ ...base, version: 4, keys: { "gitlab:gitlab.com/a/b": "x" } })), /keys: invalid repo name/, "version 4 knows no forge keys");
  assert.equal((await parseBackup(JSON.stringify({ ...base, forges: [ok] }))).repos[0].path, "a/b");
});

test("the card's pending install of a forge record is its latest build by tag", () => {
  const v = { source: "gitlab", pendingInstall: { tag: "1.0", version: "1.0.0" }, latest: { tag: "1.0" } };
  assert.equal(waitingForBrowser(v), true);
  assert.equal(waitingForBrowser({ ...v, latest: { tag: "1.1" } }), false);
});

test("friendly texts for a forge that cannot be reached or answers out of shape", () => {
  assert.equal(friendly("fetch gitlab:gitlab.com/a/b releases: cannot reach gitlab.com (Failed to fetch)").text, "Cannot reach gitlab.com. Check the connection, then try again.");
  assert.equal(friendly("download ext.crx: cannot reach codeberg.org (Failed to fetch)").text, "Cannot reach codeberg.org. Check the connection, then try again.");
  assert.equal(friendly("fetch forgejo:codeberg.org/o/r releases: HTTP 503 from codeberg.org").text, "codeberg.org did not answer (HTTP 503). Try again later.");
  assert.equal(friendly("fetch forgejo:codeberg.org/o/r releases: the answer is not JSON (x)").text, "codeberg.org sent an answer Extainium cannot use. Try again later.");
  assert.equal(friendly("fetch gitlab:gitlab.com/a/b releases: gitlab.com API rate limit exceeded").text, "gitlab.com limits how often Extainium may ask without an account. Try again later.");
});

// As for update URLs: the origins a failed fetch names are replaced by every fetch result.
test("an API redirect to a host without permission is named; once the API stops redirecting, that host is no longer asked for", async () => {
  const env = profile();
  env.granted.add(GITLAB);
  const mirror = "https://mirror.example.org/api/v4/projects/1/releases";
  fakeForge({ api: GL_API, pages: [[glRelease("1.0")]], files: { [glZip("1.0")]: zip } });
  await addRepo(`https://gitlab.com/${GL_PROJECT}`, { name: "ext-1.0.zip", tag: "1.0" });
  const servers = fakeUpdateServers({ redirects: { [GL_API]: mirror }, files: { [mirror]: JSON.stringify([glRelease("1.0")]) } });
  await assert.rejects(checkRepo(GL_KEY), /^Error: fetch gitlab:gitlab\.com\/group\/sub\.group\/ext-project releases: gitlab\.com redirects to mirror\.example\.org, and there is no host permission for https:\/\/mirror\.example\.org\/\*$/);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://mirror.example.org/*"]);
  env.granted.add("https://mirror.example.org/*");
  await checkRepo(GL_KEY);
  assert.ok(servers.requests.includes(mirror));
  // The API answers directly again; the mirror's permission is given back: it is not asked for.
  fakeForge({ api: GL_API, pages: [[glRelease("1.0")]] });
  await checkRepo(GL_KEY);
  env.granted.delete("https://mirror.example.org/*");
  const [view] = await trackedView();
  assert.deepEqual([view.needsOrigins, view.record.error], [[], null]);
});

test("friendly texts for forge links that name no project, and for an unknown host", () => {
  const text = (input) => { try { parseSourceInput(input); } catch (e) { return friendly(e).text; } return null; };
  assert.equal(text("https://gitlab.com/explore"), "Paste the project's own link, for example https://gitlab.com/group/project or https://codeberg.org/owner/repo.");
  assert.equal(text("https://codeberg.org/owner"), "Paste the project's own link, for example https://gitlab.com/group/project or https://codeberg.org/owner/repo.");
  assert.equal(text("forgejo:http://git.example.org/o/r"), "Extainium reaches a self-hosted GitLab or Forgejo only over https. Use its https link.");
  assert.equal(text("https://git.example.org/o/r"),
    "Extainium knows github.com, gitlab.com and codeberg.org links. For a self-hosted GitLab or Forgejo, write gitlab: or forgejo: before its https link.");
});

test("adding a file another forge record follows names no raw key", () => {
  assert.equal(friendly(`link gitlab:gitlab.com/a/b: extension ${RSA_ID} is already tracked as forgejo:codeberg.org/o/r`).text, "This extension is already tracked. Its card is on the Extensions tab.");
});

// A real GitLab answer (a self-hosted instance, gitlab.gnome.org; the API is GitLab's):
// expected values read from the saved JSON with Python's json module.
test("the real GitLab answer reads as releases whose asset link is named by its URL's file name", () => {
  const json = JSON.parse(fixtureText("gitlab-gnome-simple-pleasures-releases.json"));
  const rels = simplifyForgeReleases({ source: "gitlab", host: "gitlab.gnome.org", path: "somepaulo/simple-pleasures" }, json);
  const url = "https://gitlab.gnome.org/somepaulo/simple-pleasures/-/raw/main/simplepleasures@somepaulo.github.io.zip?ref_type=heads&inline=false";
  assert.deepEqual(rels.map((r) => [r.tag, r.prerelease, r.publishedAt, r.htmlUrl]), [
    ["v.1.2.0", false, "2026-11-28T07:42:41.373Z", "https://gitlab.gnome.org/somepaulo/simple-pleasures/-/releases/v.1.2.0"],
    ["v1.1.9", false, "2026-11-19T16:32:31.844Z", "https://gitlab.gnome.org/somepaulo/simple-pleasures/-/releases/v1.1.9"],
  ]);
  // The link is named "Installable extension archive"; installing needs the .zip name.
  assert.deepEqual(rels[0].assets, [{ name: "simplepleasures@somepaulo.github.io.zip", url, size: null, digest: null }]);
  assert.deepEqual(parseSourceInput("gitlab:https://gitlab.gnome.org/somepaulo/simple-pleasures/-/releases"), { source: "gitlab", host: "gitlab.gnome.org", path: "somepaulo/simple-pleasures" });
});
