// Redirects of update-server and CRX fetches (src/lib/net.js fetchFrom) and the
// host permissions a record asks for after them (closure review F2, F10, F12).
// Chromium follows a redirect of an extension's fetch to a host it holds a
// permission for, or to one that answers with permissive CORS, also over http;
// otherwise fetch fails with a bare "Failed to fetch" after requesting it.
// So fetchFrom follows each hop itself (redirect: "manual"), learning it from
// webRequest.onBeforeRedirect, and requests only approved https hops.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as manager from "../src/lib/manager.js";
import { redirectTiming } from "../src/lib/net.js";
import { CWS_ORIGINS, EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeUpdateServers, fixtureBytes, fixtureText } from "./helpers/fake-update.js";

const { checkRepo, installRelease, trackInstalled, trackedView } = manager;
const RSA_CRX = fixtureBytes("signed-rsa.crx"); // manifest version 1.0
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const SELF_URL = "https://example.org/ext/update.xml";
const KEY = `url:${RSA_ID}`;
// A failed fetch waits this long for late redirect events (the default is 2 s).
redirectTiming.waitMs = 300;

function profile() {
  const env = fakeChrome({ extensions: [{ id: RSA_ID, version: "0.9", name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL }] });
  env.store.schema = 2;
  env.setPlatform("android");
  for (const o of CWS_ORIGINS) env.granted.add(o);
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  return env;
}
const feed = (codebase = "https://example.org/ext/x.crx") => updatesXml({ appid: RSA_ID, version: "1.0", codebase });
const records = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:"));

// ---- F10: the https boundary holds for every hop, also when the fetch succeeds ----

// Without webRequest the destination is unknown: unless every https host is
// approved (https://*/*), nothing is followed; with it, the browser follows
// and the answer's URL is judged.
test("a check whose redirect to http succeeds through permissive CORS is refused before its answer is read, with and without webRequest", async () => {
  for (const [webRequest, anyHttps] of [[true, false], [false, true]]) {
    const env = profile();
    if (!webRequest) delete globalThis.chrome.webRequest;
    if (anyHttps) env.granted.add("https://*/*");
    const insecure = "http://example.org/ext/update.xml";
    const log = fakeUpdateServers({ redirects: { [SELF_URL]: insecure }, cors: [insecure], files: { [insecure]: feed() } });
    await assert.rejects(trackInstalled(RSA_ID),
      new RegExp(`^Error: check ${KEY}: example\\.org redirects to http://example\\.org/ext/update\\.xml, which is not an https URL$`), `webRequest ${webRequest}`);
    assert.deepEqual(records(env), [], "no permission helps: the new record goes");
    if (webRequest) assert.ok(!log.requests.includes(insecure), "the http hop is never requested");
  }
  const env = profile();
  delete globalThis.chrome.webRequest;
  const log = fakeUpdateServers({ redirects: { [SELF_URL]: "https://cdn.example.net/u.xml" }, cors: ["https://cdn.example.net/u.xml"], files: { "https://cdn.example.net/u.xml": feed() } });
  await assert.rejects(trackInstalled(RSA_ID),
    new RegExp(`^Error: check ${KEY}: example\\.org redirects to a host the browser does not name; there is no host permission for https://\\*/\\*$`));
  assert.ok(!log.requests.includes("https://cdn.example.net/u.xml"), "an unknown destination is not requested");
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://*/*"]);
  assert.ok(env);
});

// A redirecting server as Chromium answers fetchFrom's redirect: "manual"
// requests: an opaque redirect, reported by webRequest.onBeforeRedirect after
// delayMs (unless hops[url].report is false). Followed requests fail.
function manualRedirects(hops) {
  const log = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    log.push(url);
    const from = Object.keys(hops).find((k) => url === k || url.startsWith(k + "?"));
    const hop = from && hops[from];
    if (!hop || init.redirect !== "manual") throw new TypeError("Failed to fetch");
    if (hop.report !== false) setTimeout(() => chrome.webRequest.onBeforeRedirect.dispatch({ requestId: url, url, redirectUrl: hop.to }), hop.delayMs ?? 0);
    return { type: "opaqueredirect", status: 0, ok: false, redirected: false, url, headers: new Headers() };
  };
  return log;
}

test("a CRX download whose redirect chain passes an http hop is refused although the last hop is https; nothing is handed off", async () => {
  const env = profile();
  const codebase = "https://example.org/ext/x.crx";
  const hop = "http://plain.example.net/x.crx";
  const last = "https://objects.example.net/x.crx";
  env.granted.add("https://objects.example.net/*");
  fakeUpdateServers({ files: { [SELF_URL]: feed(codebase), [last]: RSA_CRX }, redirects: { [codebase]: hop, [hop]: last }, cors: [hop] });
  await trackInstalled(RSA_ID);
  await assert.rejects(installRelease(KEY),
    new RegExp(`^Error: download ${KEY} 1\\.0: example\\.org redirects to http://plain\\.example\\.net/x\\.crx, which is not an https URL$`));
  assert.equal(env.handedOff.length, 0);
});

// ---- F2: late redirect events; the last hop is judged ----

// Closure review repro (redirect-race.mjs): the first hop's event arrives before
// fetch rejects, its host is granted; the ungranted last hop's event comes 20 ms later.
test("a redirect chain whose ungranted last hop is reported after the fetch failed names that hop and keeps the new record", async () => {
  const env = profile();
  env.granted.add("https://mid.example.net/*");
  const middle = "https://mid.example.net/feed";
  const dest = "https://last.example.net/feed";
  const log = manualRedirects({ [SELF_URL]: { to: middle }, [middle]: { to: dest, delayMs: 20 } });
  await assert.rejects(trackInstalled(RSA_ID),
    new RegExp(`^Error: check ${KEY}: example\\.org redirects to last\\.example\\.net, and there is no host permission for https://last\\.example\\.net/\\*$`));
  assert.deepEqual(log.map((u) => u.replace(/\?.*/, "")), [SELF_URL, middle], "the ungranted destination is never requested");
  const [view] = await trackedView();
  assert.equal(view.key, KEY, "the record is kept");
  assert.deepEqual(view.needsOrigins, ["https://last.example.net/*"]);
});

test("a redirect whose failing hop is never reported asks for https://*/* and keeps the new record (a permission may be missing)", async () => {
  const env = profile();
  env.granted.add("https://mid.example.net/*");
  manualRedirects({ [SELF_URL]: { to: "https://mid.example.net/feed" }, "https://mid.example.net/feed": { to: "https://far.example.net/feed", report: false } });
  await assert.rejects(trackInstalled(RSA_ID),
    new RegExp(`^Error: check ${KEY}: example\\.org redirects to a host the browser does not name; there is no host permission for https://\\*/\\*$`));
  assert.deepEqual(records(env), [`repo:${KEY}`]);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://*/*"]);
});

// ---- F12: the remembered redirect origins are the last result's only ----

// Closure review repro (redirect-stale.mjs).
test("after the server stops redirecting, the record no longer asks for the old redirect host", async () => {
  const env = profile();
  const old = "https://old.example.net/feed";
  fakeUpdateServers({ redirects: { [SELF_URL]: old }, files: { [old]: feed() } });
  await assert.rejects(trackInstalled(RSA_ID), /redirects to old\.example\.net/);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://old.example.net/*"]);
  env.granted.add("https://old.example.net/*");
  await checkRepo(KEY);
  fakeUpdateServers({ files: { [SELF_URL]: feed() } });
  env.granted.delete("https://old.example.net/*");
  assert.deepEqual((await trackedView())[0].needsOrigins, [], "the last check succeeded: nothing to ask for");
  await checkRepo(KEY);
  const [view] = await trackedView();
  assert.deepEqual([view.record.error, view.needsOrigins, view.record.redirectOrigins], [null, [], []]);
});

test("a new redirect destination replaces the remembered one instead of adding to it", async () => {
  profile();
  const a = "https://a.example.net/feed";
  const b = "https://b.example.net/feed";
  fakeUpdateServers({ redirects: { [SELF_URL]: a }, files: { [a]: feed() } });
  await assert.rejects(trackInstalled(RSA_ID), /redirects to a\.example\.net/);
  fakeUpdateServers({ redirects: { [SELF_URL]: b }, files: { [b]: feed() } });
  await assert.rejects(checkRepo(KEY), /redirects to b\.example\.net/);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://b.example.net/*"]);
});

// The Add preview asks for a redirect's destination as the card would (needsOrigins), before anything is tracked.
test("a preview whose update server redirects to a host without a permission names that host and tracks nothing", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  const mirror = "https://mirror.example.net/feed";
  fakeUpdateServers({ redirects: { [EDGE_UPDATE_URL]: mirror }, files: { [mirror]: feed() } });
  const listing = `https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`;
  const p = await manager.previewAdd(listing);
  assert.deepEqual([p.kind, p.needsOrigins, p.latest], ["source", ["https://mirror.example.net/*"], null]);
  assert.deepEqual(records(env), []);
  env.granted.add("https://mirror.example.net/*");
  const again = await manager.previewAdd(listing);
  assert.deepEqual([again.needsOrigins, again.latest && again.latest.version], [[], "1.0"]);
});
