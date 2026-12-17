// GitHub API requests, the releases feed and release file downloads go through
// net.js fetchFrom, like every other source: a redirect is followed only to an
// approved https host, else the check or download fails naming it and the card
// (or the Add preview) asks for it; the token reaches api.github.com only.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as manager from "../src/lib/manager.js";
import { redirectTiming } from "../src/lib/net.js";
import { friendly } from "../src/friendly.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers, fixtureBytes, fixtureText } from "./helpers/fake-update.js";

const { addRepo, checkRepo, installRelease, previewAdd, trackedView } = manager;
redirectTiming.waitMs = 300;

const RSA_CRX = fixtureBytes("signed-rsa.crx");
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const ASSET = "https://github.com/o/r/releases/download/v1.0/ext.crx";
const API = "https://api.github.com/repos/o/r/releases?per_page=30";
const TOKEN = "ghp_test0000000000000000000000000000000000";

function profile({ token = "" } = {}) {
  const env = fakeChrome();
  env.store.schema = 2;
  env.setPlatform("android");
  env.store.settings = { githubToken: token };
  return env;
}

// Serves the URLs of answers (url -> () => Response) itself and logs every
// request it sees with its headers; the rest goes to the fetch installed before.
function hosts(answers) {
  const prev = globalThis.fetch;
  const log = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    log.push({ url, headers: Object.fromEntries(new Headers(init.headers || {})) });
    return answers[url] ? answers[url]() : prev(input, init);
  };
  return log;
}

// The real chain of a GitHub release download (test/fixtures/SOURCES.md):
// github.com answers 302 to a signed release-assets.githubusercontent.com URL,
// which answers the Range request with 206; neither sends CORS headers.
const realChain = fixtureText("github-ublock-asset-redirect.headers").split(/\r?\n/);
const REAL_LOCATION = realChain.find((l) => /^location:/i.test(l)).replace(/^location:\s*/i, "");
const REAL_STATUSES = realChain.filter((l) => /^HTTP\//.test(l)).map((l) => l.split(" ")[1]);

test("the saved download chain of a uBlock release is one redirect from github.com to release-assets.githubusercontent.com", () => {
  assert.deepEqual(REAL_STATUSES, ["302", "206"]);
  assert.equal(new URL(REAL_LOCATION).origin, "https://release-assets.githubusercontent.com");
});

// Requirement: normal GitHub downloads need no new prompt (all their hosts are required ones).
test("adding a GitHub CRX whose download redirects as GitHub's does to release-assets.githubusercontent.com asks for nothing and links the real ID", async () => {
  const env = profile();
  const asset = "https://github.com/gorhill/uBlock/releases/download/1.77.4/uBlock0_1.77.4.chromium.crx";
  fakeGithub([{ tag: "1.77.4", assets: [{ name: "uBlock0_1.77.4.chromium.crx", bytes: new Uint8Array(1) }] }], { owner: "gorhill", repo: "uBlock" });
  const served = fakeUpdateServers({ redirects: { [asset]: REAL_LOCATION }, files: { [REAL_LOCATION]: fixtureBytes("ublock-1.77.0-crx-header.bin") } });
  const log = hosts({});
  await addRepo("gorhill/uBlock", { name: "uBlock0_1.77.4.chromium.crx", tag: "1.77.4" });
  assert.deepEqual(served.requests, [asset, REAL_LOCATION], "the redirect is followed to its destination");
  assert.equal(log.find((r) => r.url === asset).headers.range, "bytes=0-65535");
  const [view] = await trackedView();
  assert.equal(view.record.extensionId, "fkgkibajhfbepljeaefdnfnegdcjomkh");
  assert.deepEqual([view.needsOrigins, view.record.redirectOrigins], [[], []]);
  assert.deepEqual(env.handedOff, []);
});

// Regression: a GitHub download followed a CORS-enabled redirect to any host.
test("a GitHub download redirected to a host without a permission fails naming it, the card asks for it, and after Allow it installs and asks no more", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  const dest = "https://cdn.example.net/ext.crx";
  const served = fakeUpdateServers({ redirects: { [ASSET]: dest }, cors: [dest], files: { [dest]: RSA_CRX } });
  const err = await installRelease("o/r").catch((e) => e);
  assert.match(err.message, /^download ext\.crx: github\.com redirects to cdn\.example\.net, and there is no host permission for https:\/\/cdn\.example\.net\/\*$/);
  assert.deepEqual(err.neededOrigins, ["https://cdn.example.net/*"]);
  assert.ok(!served.requests.includes(dest), "the unapproved host is never requested");
  assert.equal(env.handedOff.length, 0);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://cdn.example.net/*"]);
  assert.match(friendly(err.message).text, /forwards to cdn\.example\.net\. Allow Extainium to reach cdn\.example\.net/);
  env.granted.add("https://cdn.example.net/*");
  await installRelease("o/r");
  assert.equal(env.handedOff.length, 1);
  assert.ok(served.requests.includes(dest));
  const [view] = await trackedView();
  assert.deepEqual([view.needsOrigins, view.record.redirectOrigins], [[], []], "replaced by the download that answered");
  assert.equal(view.record.extensionId, RSA_ID);
});

// Regression: the API fetch was not hop-checked; its redirect origins replace the card's on every check.
test("a GitHub API redirect to a host without a permission fails the check naming it; the next check that answers clears it", async () => {
  const env = profile();
  const gh = fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  const mirror = "https://mirror.example.net/releases";
  fakeUpdateServers({ redirects: { [API]: mirror } });
  hosts({ [mirror]: () => new Response("[]", { status: 200 }) });
  delete env.store["repo:o/r"].pages; // no ETag cache: a full answer is read
  await assert.rejects(checkRepo("o/r"), /^Error: fetch o\/r releases: api\.github\.com redirects to mirror\.example\.net, and there is no host permission for https:\/\/mirror\.example\.net\/\*$/);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://mirror.example.net/*"]);
  fakeGithub(gh.releases);
  await checkRepo("o/r");
  const [view] = await trackedView();
  assert.deepEqual([view.record.error, view.needsOrigins, view.record.redirectOrigins], [null, [], []]);
});

test("a GitHub Add preview whose API redirects to a host without a permission asks for it and tracks nothing", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  const mirror = "https://mirror.example.net/releases";
  fakeUpdateServers({ redirects: { [API]: mirror } });
  hosts({ [mirror]: () => new Response("[]", { status: 200 }) });
  const p = await previewAdd("o/r");
  assert.deepEqual([p.kind, p.needsOrigins, p.release], ["github", ["https://mirror.example.net/*"], null]);
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")), []);
  env.granted.add("https://mirror.example.net/*");
  assert.deepEqual((await previewAdd("o/r")).needsOrigins, []);
});

// Requirement: the token goes only to api.github.com, never to a redirect hop on another host.
test("the GitHub token is sent to api.github.com, also after a redirect there, and never to a hop on another host or to a download", async () => {
  const env = profile({ token: TOKEN });
  const gh = fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  const renamed = "https://api.github.com/repositories/1/releases?per_page=30";
  fakeUpdateServers({ redirects: { [API]: renamed } });
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  const auth = (r) => r.headers.Authorization ?? r.headers.authorization ?? null;
  const apiCalls = gh.requests.filter((r) => r.url.startsWith("https://api.github.com/"));
  assert.deepEqual(apiCalls.map((r) => [r.url, auth(r)]), [[renamed, `Bearer ${TOKEN}`]], "the same-origin hop keeps the token");
  assert.ok(gh.requests.filter((r) => !r.url.startsWith("https://api.github.com/")).every((r) => auth(r) === null), "no download or feed request carries it");

  const mirror = "https://mirror.example.net/releases";
  env.granted.add("https://mirror.example.net/*");
  const atMirror = hosts({ [mirror]: () => new Response("[]", { status: 200 }) }); // the destination, behind the redirect
  fakeUpdateServers({ redirects: { [API]: mirror } });
  const sent = hosts({}); // what fetchFrom asks the browser for
  delete env.store["repo:o/r"].pages;
  await checkRepo("o/r");
  assert.deepEqual(sent.filter((r) => r.url === API || r.url === mirror).map((r) => [r.url, r.headers.authorization ?? null]),
    [[API, `Bearer ${TOKEN}`], [mirror, null]]);
  assert.deepEqual(atMirror.filter((r) => r.url === mirror).map((r) => r.headers.authorization ?? null), [null]);

  // Without webRequest the browser follows (https://*/* held): the followed request carries no token.
  delete globalThis.chrome.webRequest;
  env.granted.add("https://*/*");
  sent.length = 0;
  atMirror.length = 0;
  await checkRepo("o/r");
  assert.deepEqual(sent.filter((r) => r.url === API).map((r) => r.headers.authorization ?? null), [`Bearer ${TOKEN}`, null], "the manual try, then the followed request");
  assert.deepEqual(atMirror.filter((r) => r.url === mirror).map((r) => r.headers.authorization ?? null), [null]);
});

// Requirement: rate-limit headers still reach the check through fetchFrom (an answer it treats as an HTTP error).
test("GitHub's rate-limit headers are stored after a check, and an exhausted limit fails naming when it resets", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  const rate = (remaining) => ({ "x-ratelimit-limit": "60", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": "1797535125" });
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const res = await inner(input, init);
    if (!String(input).startsWith("https://api.github.com/")) return res;
    return new Response(res.body, { status: res.status, headers: { ...Object.fromEntries(res.headers), ...rate(41) } });
  };
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  assert.deepEqual(env.store.rateLimit, { limit: 60, remaining: 41, reset: 1797535125000 });
  globalThis.fetch = async (input, init) => (String(input).startsWith("https://api.github.com/")
    ? new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: rate(0) })
    : inner(input, init));
  delete env.store["repo:o/r"].pages;
  const err = await checkRepo("o/r").catch((e) => e);
  assert.equal(err.constructor.name, "RateLimitError");
  assert.match(err.message, /^GitHub API rate limit exhausted until .+ \(fetching o\/r releases\)$/);
  assert.deepEqual((await trackedView())[0].needsOrigins, []);
});
