// Fetches of update servers, forges, GitHub (API, feed, release files) and the
// builds they announce, with the host permission a redirect needs. Chromium follows a redirect of an extension's
// fetch only to a host the extension holds a permission for (or one that
// allows CORS); otherwise fetch fails with a bare "Failed to fetch", and with
// redirect: "manual" the answer is an opaque redirect without its Location
// (both measured in Chromium 156). The destination is read from
// chrome.webRequest.onBeforeRedirect, which reports the extension's own
// requests ("webRequest" permission, which adds no install warning). Without
// that API the destination stays unknown, and the redirect is not followed.

import { originOf } from "./sources.js";

// How long a redirect waits for webRequest to report its destination (the
// event may come after fetch answered).
export const redirectTiming = { waitMs: 2000, pollMs: 20 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The origins of origins that the extension holds no host permission for.
export async function missingOriginsOf(origins) {
  const missing = [];
  for (const o of new Set(origins)) if (!(await chrome.permissions.contains({ origins: [o] }))) missing.push(o);
  return missing;
}

// Collects the redirect destinations of requests of url (hops, in order)
// while it listens; stop() ends it.
function watchRedirects(url) {
  const event = globalThis.chrome && chrome.webRequest && chrome.webRequest.onBeforeRedirect;
  const hops = [];
  if (!event) return { available: false, hops, stop() {} };
  const href = new URL(url).href;
  const ids = new Set();
  const listener = (d) => {
    // A tab's navigation to the same URL is not the extension's request.
    if (d.type === "main_frame" || d.type === "sub_frame") return;
    if (d.url === href) ids.add(d.requestId);
    if (ids.has(d.requestId)) hops.push(d.redirectUrl);
  };
  event.addListener(listener, { urls: ["<all_urls>"] });
  return { available: true, hops, stop: () => event.removeListener(listener) };
}

// An error with the host permissions (origin patterns) that would let the
// operation succeed: error.neededOrigins ([] when none would help). Every
// error of fetchFrom carries it: a fetch result (see rememberOrigins in manager.js).
function needing(message, origins = []) {
  return Object.assign(new Error(message), { neededOrigins: origins });
}

const isHttps = (url) => /^https:/i.test(url);

// The first hop of hops that is not an https URL, as an error, or null.
function insecureHop(host, hops) {
  const notHttps = hops.find((d) => !isHttps(d));
  return notHttps ? needing(`${host} redirects to ${notHttps}, which is not an https URL`) : null;
}

// The number of redirects fetchFrom follows, as the Fetch standard's limit.
export const MAX_REDIRECTS = 20;

// The destination of a redirect of url that fetch answered with an opaque
// redirect (redirect: "manual"), as webRequest reports it (its event may come
// after fetch resolved: up to redirectTiming.waitMs), or null when it is not
// reported or the API is missing.
async function reportedHop(watch) {
  for (let t = 0; watch.available && !watch.hops.length && t < redirectTiming.waitMs; t += redirectTiming.pollMs) await sleep(redirectTiming.pollMs);
  return watch.hops[0] ?? null;
}

// Request headers that carry a credential: Authorization, and GitLab's
// PRIVATE-TOKEN, which the Fetch standard does not know as one.
const CREDENTIAL_HEADERS = new Set(["authorization", "private-token"]);

// The request headers of init without its credentials, for a redirect to
// another origin.
function withoutCredentials(headers = {}) {
  const entries = headers instanceof Headers ? [...headers] : Array.isArray(headers) ? headers : Object.entries(headers);
  return Object.fromEntries(entries.filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())));
}

// An HTTP error of host's answer res: status, headers and the unread response
// let a caller tell, e.g., a rate limit (forges.js) or 304 Not Modified (github.js).
function httpError(host, res) {
  return Object.assign(needing(`HTTP ${res.status} from ${host}`), { status: res.status, headers: res.headers, response: res });
}

// GETs url (no credentials unless init says so); throws a message naming the
// host on an HTTP error or a network error. url itself and every redirect
// destination are requested only once they are https and their host is one
// the extension holds a permission for: otherwise the error names it
// (error.neededOrigins lists the origins to request). Redirects are followed
// one hop at a time (redirect: "manual"), each destination read from
// webRequest.onBeforeRedirect. So no request reaches a host the user has not
// approved, also one whose permissive CORS answer Chromium would read, and no
// http hop is requested (measured in Chromium 153: a followed redirect
// requests its destination before the browser refuses it; a manual one does
// not, and webRequest.onBeforeRedirect reports its destination). A redirect
// whose destination the browser does not report (no webRequest, or no event
// within redirectTiming.waitMs) is not followed: a chain the browser follows
// itself could pass an http hop unseen.
// A credential header of init (CREDENTIAL_HEADERS) goes only to hops on url's
// origin: it is dropped from the first hop to another origin on (as the Fetch
// standard does with Authorization for a followed redirect).
export async function fetchFrom(url, init = {}) {
  let request = { credentials: "omit", ...init, redirect: "manual" };
  const host = new URL(url).host;
  if (!isHttps(url)) throw needing(`not an https URL: ${url}`);
  const missingFirst = await missingOriginsOf([originOf(url)]);
  if (missingFirst.length) throw needing(`no host permission for ${missingFirst.join(", ")}`, missingFirst);
  let current = url;
  for (let hops = 0; ; hops++) {
    const { res, next } = await requestHop(current, request);
    if (res) {
      const insecure = insecureHop(host, [res.url || current]);
      if (insecure) {
        res.body?.cancel().catch(() => {}); // not read
        throw insecure;
      }
      if (!res.ok) throw httpError(host, res);
      return res;
    }
    if (hops >= MAX_REDIRECTS) throw needing(`${host} redirects more than ${MAX_REDIRECTS} times`);
    if (next === null) throw needing(`${new URL(current).host} redirects, and the browser does not say where, so it is not followed`);
    const insecure = insecureHop(host, [next]);
    if (insecure) throw insecure;
    const missing = await missingOriginsOf([originOf(next)]);
    if (missing.length) throw needing(`${host} redirects to ${new URL(next).host}, and there is no host permission for ${missing.join(", ")}`, missing);
    if (new URL(next).origin !== new URL(current).origin) request = { ...request, headers: withoutCredentials(request.headers) };
    current = next;
  }
}

// One request of url (redirect: "manual"): { res } for an answer, or
// { next } for a redirect: its destination as webRequest reports it, null when
// not reported. webRequest names a request by URL only, so the extension's
// requests of one URL run one at a time, in every context (Web Lock
// "extainium-fetch:<url>" from the request until its destination is known):
// each redirect event then belongs to the one request in flight. (An event
// that comes later than redirectTiming.waitMs after its request could still
// reach the next request of that URL.)
function requestHop(url, request) {
  const href = new URL(url).href;
  return navigator.locks.request(`extainium-fetch:${href}`, async () => {
    const watch = watchRedirects(href);
    try {
      let res;
      try {
        res = await fetch(href, request);
      } catch (e) {
        throw needing(`cannot reach ${new URL(href).host} (${e.message})`);
      }
      if (res.type !== "opaqueredirect") return { res };
      return { next: await reportedHop(watch) };
    } finally {
      watch.stop();
    }
  });
}
