// net.js fetchFrom's hop rules, checked against an independent model of them:
// a URL is requested only when it is https and its host is approved; a
// redirect is followed only to a destination webRequest reports; a credential
// header (Authorization, GitLab's PRIVATE-TOKEN) reaches only the first URL's
// origin, until the first hop to another origin. And each redirect event belongs to its own request.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { fetchFrom, redirectTiming } from "../src/lib/net.js";
import { fakeChrome } from "./helpers/fake-chrome.js";

redirectTiming.waitMs = 5;
redirectTiming.pollMs = 1;

const API_ORIGIN = "https://api.github.com";
const HOSTS = ["api.github.com", "github.com", "release-assets.githubusercontent.com", "cdn.example.net", "evil.example"];
const PORTS = ["", ":443", ":8443"];

// A redirect chain: hop i is requested at urls[i] and (unless it is the last)
// redirects to urls[i + 1], reported to webRequest when reported[i].
const hopArb = fc.record({ scheme: fc.constantFrom("https", "http"), host: fc.constantFrom(...HOSTS), port: fc.constantFrom(...PORTS), reported: fc.boolean() });
const caseArb = fc.record({
  hops: fc.array(hopArb, { minLength: 0, maxLength: 6 }),
  granted: fc.subarray(HOSTS),
  anyHttps: fc.boolean(),
  headerName: fc.constantFrom("Authorization", "authorization", "AUTHORIZATION", "PRIVATE-TOKEN", "private-token", "Private-Token"),
  asHeaders: fc.boolean(),
});

const portOf = (url) => new URL(url).port || (new URL(url).protocol === "https:" ? "443" : "80");
const originKey = (url) => `${new URL(url).protocol}//${new URL(url).hostname}:${portOf(url)}`;

// The model: the requests fetchFrom may make, each [url, token sent], and whether it answers.
function model(urls, reported, { granted, anyHttps }) {
  const requests = [];
  let tokenGoes = true;
  for (let i = 0; i < urls.length; i++) {
    const u = new URL(urls[i]);
    if (u.protocol !== "https:") return { requests, ok: false };
    if (!anyHttps && !granted.includes(u.hostname)) return { requests, ok: false };
    if (i > 0 && originKey(urls[i]) !== originKey(urls[i - 1])) tokenGoes = false;
    requests.push([urls[i], tokenGoes]);
    if (i < urls.length - 1 && !reported[i]) return { requests, ok: false };
  }
  return { requests, ok: true };
}

test("fetchFrom requests only approved https hops, follows only reported redirects, and sends the token only to the first origin (property)", async () => {
  await fc.assert(fc.asyncProperty(caseArb, async ({ hops, granted, anyHttps, headerName, asHeaders }) => {
    const env = fakeChrome();
    env.granted.clear();
    for (const h of granted) env.granted.add(`https://${h}/*`);
    if (anyHttps) env.granted.add("https://*/*");
    // Distinct paths: each URL names its hop.
    const urls = [`${API_ORIGIN}/repos/o/r/releases?per_page=30`, ...hops.map((h, i) => `${h.scheme}://${h.host}${h.port}/hop/${i}`)].map((u) => new URL(u).href);
    const reported = hops.map((_, i) => (i === 0 ? true : hops[i - 1].reported));
    reported.push(true);
    const sent = [];
    let id = 0;
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      const headers = new Headers(init.headers || {});
      assert.equal(headers.get("accept"), "x", "the other headers go to every hop");
      sent.push([url, [...headers.values()].some((v) => v.includes("t0k"))]);
      const i = urls.indexOf(url);
      assert.notEqual(i, -1, `not a URL of the chain: ${url}`);
      if (i === urls.length - 1) return new Response("done", { status: 200 });
      assert.equal(init.redirect, "manual");
      const requestId = String(++id);
      if (reported[i]) setTimeout(() => chrome.webRequest.onBeforeRedirect.dispatch({ requestId, url, redirectUrl: urls[i + 1] }), 0);
      return { type: "opaqueredirect", status: 0, ok: false, url, headers: new Headers() };
    };
    const headers = asHeaders ? new Headers({ [headerName]: "Bearer t0k", Accept: "x" }) : { [headerName]: "Bearer t0k", Accept: "x" };
    const expected = model(urls, reported, { granted, anyHttps });
    const result = await fetchFrom(urls[0], { headers }).then(() => true, (e) => {
      assert.ok(Array.isArray(e.neededOrigins), e.message);
      return false;
    });
    assert.deepEqual(sent, expected.requests);
    assert.equal(result, expected.ok);
    // The invariants themselves, whatever the model says.
    for (const [url, token] of sent) {
      assert.equal(new URL(url).protocol, "https:");
      assert.ok(anyHttps || granted.includes(new URL(url).hostname), url);
      if (token) assert.equal(new URL(url).origin, API_ORIGIN, url);
    }
  }), { numRuns: 300 });
});

// Review F3: two requests of one URL redirected to different places each follow their own redirect.
test("concurrent requests of the same URL each follow the redirect reported for them", async () => {
  const env = fakeChrome();
  env.granted.add("https://a.example.net/*");
  env.granted.add("https://b.example.net/*");
  const start = "https://api.github.com/repos/o/r/releases?per_page=30";
  const dest = ["https://a.example.net/releases", "https://b.example.net/releases"];
  let seq = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === start) {
      const i = seq++;
      setTimeout(() => chrome.webRequest.onBeforeRedirect.dispatch({ url, requestId: String(i), redirectUrl: dest[i] }), i + 1);
      await new Promise((r) => setTimeout(r, 15)); // both events could come before either answer
      return { type: "opaqueredirect", status: 0, ok: false, url, headers: new Headers() };
    }
    return new Response(url, { status: 200 });
  };
  redirectTiming.waitMs = 300;
  try {
    const bodies = await Promise.all([fetchFrom(start), fetchFrom(start)].map((p) => p.then((r) => r.text())));
    assert.deepEqual(bodies.sort(), dest);
  } finally {
    redirectTiming.waitMs = 5;
  }
});

// A tab's navigation to the same URL is reported too; its redirect is not the extension's.
test("a tab navigation's redirect event for the same URL does not steer the extension's request", async () => {
  const env = fakeChrome();
  env.granted.add("https://mine.example.net/*");
  env.granted.add("https://tab.example.net/*");
  const start = "https://github.com/o/r/releases/download/v1/x.crx";
  const log = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    log.push(url);
    if (url === start) {
      chrome.webRequest.onBeforeRedirect.dispatch({ url, requestId: "tab-1", type: "main_frame", tabId: 3, redirectUrl: "https://tab.example.net/x.crx" });
      setTimeout(() => chrome.webRequest.onBeforeRedirect.dispatch({ url, requestId: "ext-1", type: "xmlhttprequest", tabId: -1, redirectUrl: "https://mine.example.net/x.crx" }), 2);
      return { type: "opaqueredirect", status: 0, ok: false, url, headers: new Headers() };
    }
    return new Response(url, { status: 200 });
  };
  redirectTiming.waitMs = 300;
  try {
    await fetchFrom(start);
    assert.deepEqual(log, [start, "https://mine.example.net/x.crx"]);
  } finally {
    redirectTiming.waitMs = 5;
  }
});
