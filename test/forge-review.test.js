// Review round 2 of the GitLab and Forgejo sources: real path rules,
// host names, prototype keys, malformed release URLs and redirects that
// would reach a host the user has not approved.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as manager from "../src/lib/manager.js";
import { forgeLabel, parseForgeInput } from "../src/lib/forges.js";
import { parseSourceInput } from "../src/lib/sources.js";
import { makeShareList, parseShareList } from "../src/lib/sharelist.js";
import { newForgeRecord } from "../src/lib/store.js";
import { redirectTiming } from "../src/lib/net.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeForge, forgejoApiRelease } from "./helpers/fake-forge.js";
import { fakeUpdateServers, fixtureBytes } from "./helpers/fake-update.js";

const { addRepo, checkRepo, trackedView } = manager;
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });
redirectTiming.waitMs = 300;
const KEY = "forgejo:codeberg.org/o/r";
const API = "https://codeberg.org/api/v1/repos/o/r/releases";
const ASSET = "https://codeberg.org/o/r/releases/download/1.0/x-1.0.crx";
const MIRROR = "https://mirror.example.org/x-1.0.crx";
const CRX = fixtureBytes("signed-rsa.crx");
function profile() {
  const env = fakeChrome();
  env.store.schema = 2;
  env.granted.add("https://codeberg.org/*");
  fakeGithub([]);
  return env;
}

// Finding 7: GitLab allows a top group, 20 subgroups and the project (22
// segments; gitlab-foss namespace.rb NUMBER_OF_ANCESTORS_ALLOWED, path_regex.rb);
// Forgejo repository names may start with "-", "." or "_" (models/repo/repo.go).
test("paths the forges allow parse; traversal and names they refuse do not", () => {
  const deep = ["top", ...Array.from({ length: 20 }, (_, i) => `sub${i}`), "project"].join("/");
  assert.equal(parseForgeInput(`https://gitlab.com/${deep}`).path, deep);
  assert.throws(() => parseForgeInput(`https://gitlab.com/${deep}/x`), /more than 22 path levels/);
  for (const repo of ["-repo", ".repo", "_repo", "repo.", "a..b"]) assert.equal(parseForgeInput(`https://codeberg.org/owner/${repo}`).path, `owner/${repo}`, repo);
  assert.equal(parseForgeInput("https://gitlab.com/g/.well-known").path, "g/.well-known", "an older GitLab project path");
  for (const bad of ["https://codeberg.org/-o/r", "https://codeberg.org/.o/r", "https://codeberg.org/o/..", "https://codeberg.org/o/-",
    "https://gitlab.com/g/-p", "https://gitlab.com/g./p", "https://gitlab.com/g/..", "https://gitlab.com/g/p.atom", "https://codeberg.org/o/r%2F.."]) {
    assert.throws(() => parseForgeInput(bad), /^Error: parse source: /, bad);
  }
  // the share list and the page check use the same rules
  assert.equal(parseShareList("https://codeberg.org/owner/-repo")[0].entry.path, "owner/-repo");
});

// Finding 5: names such as "constructor" are not inherited forge hosts.
test("a GitHub shorthand or host named like an Object property is not a forge", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(parseSourceInput(`${name}/repo`), { source: "github", owner: name, repo: "repo" }, name);
    assert.throws(() => parseSourceInput(`https://${name}/o/r`), /^Error: parse source: .* is not a GitHub, GitLab or Codeberg link$/, name);
    assert.equal(forgeLabel({ host: name.toLowerCase() }), name.toLowerCase());
  }
});

// Share-list review finding 1: a wildcard host would become a permission for many sites.
test("a forge host must name one machine: wildcards and empty labels are refused everywhere", () => {
  for (const host of ["*", "*.example.org", "a..example.org", "example.org."]) {
    assert.throws(() => parseForgeInput(`forgejo:https://${host}/o/r`), /^Error: parse source: /, host);
    const [item] = parseShareList(JSON.stringify({ format: "extainium-list", version: 1, entries: [{ source: "forgejo", host, path: "o/r", name: null }] }));
    assert.equal(item.entry, null, host);
    assert.equal(parseShareList(`gitlab:https://${host}/g/p`)[0].entry, null, host);
  }
  for (const host of ["git.example.org", "git.example.org:8443", "10.0.0.2", "[::1]", "xn--bcher-kva.example"]) {
    assert.equal(parseForgeInput(`forgejo:https://${host}/o/r`).host, host, host);
  }
});

// Finding 2: a release file URL that does not parse is not cached, and an
// older cache with one breaks no view.
test("a malformed release file URL is left out of the cache, and one cached before breaks only nothing", async () => {
  const env = profile();
  env.store["repo:" + KEY] = { ...newForgeRecord("forgejo", "codeberg.org", "o/r"), template: "x-{version}.crx" };
  fakeForge({ api: API, pages: [[forgejoApiRelease({ tag: "1.0", assets: [{ name: "x-1.0.crx", url: "https://" }, { name: "y.crx", url: "javascript:alert(1)" }] })]] });
  await checkRepo(KEY);
  assert.deepEqual(env.store["repo:" + KEY].releases[0].assets, []);
  env.store["repo:" + KEY].releases[0].assets = [{ name: "x-1.0.crx", url: "https://", size: null, digest: null }];
  env.store["repo:o/r"] = { ...env.store["repo:" + KEY], source: undefined, owner: "o", repo: "r", host: undefined, path: undefined };
  const views = await trackedView();
  assert.equal(views.length, 2);
});

// Finding 1: no request reaches a redirect destination without a host permission,
// also when it answers with permissive CORS (the forge API and a release file).
test("a forge release file or API redirect to an unapproved host is never requested and names that host", async () => {
  let env = profile();
  fakeForge({ api: API, pages: [[forgejoApiRelease({ tag: "1.0", assets: [{ name: "x-1.0.crx", url: ASSET }] })]] });
  let log = fakeUpdateServers({ redirects: { [ASSET]: MIRROR }, cors: [MIRROR], files: { [MIRROR]: CRX } });
  await assert.rejects(addRepo("https://codeberg.org/o/r", { name: "x-1.0.crx", tag: "1.0" }), /redirects to mirror\.example\.org, and there is no host permission for https:\/\/mirror\.example\.org\/\*/);
  assert.ok(!log.requests.includes(MIRROR), "the mirror is not requested");
  env = profile();
  const apiMirror = "https://api-mirror.example.org/releases";
  log = fakeUpdateServers({ redirects: { [API]: apiMirror }, cors: [apiMirror], files: { [apiMirror]: JSON.stringify([]) } });
  await assert.rejects(addRepo("https://codeberg.org/o/r"), /no host permission for https:\/\/api-mirror\.example\.org\/\*/);
  assert.ok(!log.requests.some((u) => u.startsWith(apiMirror)));
  assert.ok(env);
});

// Finding 4: every fetch result replaces the remembered redirect origins, also a successful download.
test("a forge download that succeeds after a redirect failure no longer asks for the old redirect host", async () => {
  const env = profile();
  env.store["repo:" + KEY] = { ...newForgeRecord("forgejo", "codeberg.org", "o/r"), template: "x-{version}.crx",
    releases: [{ tag: "1.0", name: "1.0", prerelease: false, publishedAt: "2026-01-01T00:00:00Z", updatedAt: null, htmlUrl: "https://codeberg.org/o/r", assets: [{ name: "x-1.0.crx", url: ASSET, size: null, digest: null }] }] };
  fakeUpdateServers({ redirects: { [ASSET]: MIRROR }, files: { [MIRROR]: CRX } });
  await assert.rejects(manager.installRelease(KEY), /no host permission/);
  assert.deepEqual(env.store["repo:" + KEY].redirectOrigins, ["https://mirror.example.org/*"]);
  fakeUpdateServers({ files: { [ASSET]: CRX } });
  await manager.installRelease(KEY);
  assert.deepEqual(env.store["repo:" + KEY].redirectOrigins, []);
  assert.deepEqual((await trackedView())[0].needsOrigins, []);
});

// Share-list review finding 2: the record left out for holding a secret is named without it.
test("Export list names a record left out for a secret without that secret, in any case", () => {
  const token = "ghp_AbCdEf0123456789XyZ";
  const rec = { ...newForgeRecord("forgejo", "codeberg.org", `o/${token}`), template: null };
  const { list, omitted } = makeShareList([rec], { secrets: [token] });
  assert.deepEqual(list.entries, []);
  assert.deepEqual(omitted.map((o) => o.reason), ["secret"]);
  const shown = JSON.stringify(omitted);
  assert.ok(!shown.toLowerCase().includes(token.toLowerCase()), shown);
  assert.match(omitted[0].key, /^forgejo:codeberg\.org\/o\//, "still says which record");
});
