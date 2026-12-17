// Fetches of update servers, forges, GitHub (API, feed, release files) and the
// builds they announce, with the host permission a redirect needs. Chromium follows a redirect of an extension's
// fetch only to a host the extension holds a permission for (or one that
// allows CORS); otherwise fetch fails with a bare "Failed to fetch", and with
// redirect: "manual" the answer is an opaque redirect without its Location
// (both measured in Chromium 156). The destination is read from
// chrome.webRequest.onBeforeRedirect, which reports the extension's own
// requests ("webRequest" permission, which adds no install warning). Without
// that API the destination stays unknown, so the error asks for https://*/*,
// the broad optional host permission.

import { originOf } from "./sources.js";

export const ANY_HTTPS = "https://*/*";
// How long a failed fetch waits for webRequest to report its redirect (its
// events may come after fetch rejected).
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

// The request headers of init without Authorization, as the Fetch standard
// sends them after a redirect to another origin.
function withoutAuthorization(headers = {}) {
  const entries = headers instanceof Headers ? [...headers] : Array.isArray(headers) ? headers : Object.entries(headers);
  return Object.fromEntries(entries.filter(([name]) => name.toLowerCase() !== "authorization"));
}

// An HTTP error of host's answer res: status, headers and the unread response
// let a caller tell, e.g., a rate limit (forges.js) or 304 Not Modified (github.js).
function httpError(host, res) {
  return Object.assign(needing(`HTTP ${res.status} from ${host}`), { status: res.status, headers: res.headers, response: res });
}

// GETs url (no credentials unless init says so); throws a message naming the
// host on an HTTP error or a network error. Redirects are followed one hop at
// a time (redirect: "manual"), and a hop is requested only once it is https
// and its host is one the extension holds a permission for: otherwise the
// error names the destination (error.neededOrigins lists the origins to
// request). So no request reaches a host the user has not approved, also one
// whose permissive CORS answer Chromium would read, and no http hop is
// followed (measured in Chromium 153: a followed redirect requests its
// destination before the browser refuses it; a manual one does not, and
// webRequest.onBeforeRedirect reports its destination). Without webRequest
// the destination is unknown: the error asks for ANY_HTTPS, and while that is
// held every https host is approved, so the browser follows and only the
// answer's URL is checked.
// An Authorization header of init goes only to hops on url's origin: it is
// dropped from the first hop to another origin on (as the Fetch standard does
// for a followed redirect), and not sent when the browser follows.
export async function fetchFrom(url, init = {}) {
  let request = { credentials: "omit", ...init, redirect: "manual" };
  const host = new URL(url).host;
  let current = url;
  for (let hops = 0; ; hops++) {
    const watch = watchRedirects(current);
    try {
      let res;
      try {
        res = await fetch(current, request);
      } catch (e) {
        throw needing(`cannot reach ${new URL(current).host} (${e.message})`);
      }
      if (res.type !== "opaqueredirect") {
        const insecure = insecureHop(host, [res.url || current]);
        if (insecure) {
          res.body?.cancel().catch(() => {}); // not read
          throw insecure;
        }
        if (!res.ok) throw httpError(host, res);
        return res;
      }
      if (hops >= MAX_REDIRECTS) throw needing(`${host} redirects more than ${MAX_REDIRECTS} times`);
      const next = await reportedHop(watch);
      if (next === null) {
        if ((await missingOriginsOf([ANY_HTTPS])).length) {
          throw needing(`${host} redirects to a host the browser does not name; there is no host permission for ${ANY_HTTPS}`, [ANY_HTTPS]);
        }
        const followed = await fetch(current, { ...request, headers: withoutAuthorization(request.headers), redirect: "follow" }).catch((e) => {
          throw needing(`cannot reach ${new URL(current).host} (${e.message})`);
        });
        const insecure = insecureHop(host, [followed.url || current]);
        if (insecure) {
          followed.body?.cancel().catch(() => {});
          throw insecure;
        }
        if (!followed.ok) throw httpError(host, followed);
        return followed;
      }
      const insecure = insecureHop(host, [next]);
      if (insecure) throw insecure;
      const missing = await missingOriginsOf([originOf(next)]);
      if (missing.length) throw needing(`${host} redirects to ${new URL(next).host}, and there is no host permission for ${missing.join(", ")}`, missing);
      if (new URL(next).origin !== new URL(current).origin) request = { ...request, headers: withoutAuthorization(request.headers) };
      current = next;
    } finally {
      watch.stop();
    }
  }
}
