// Pages Extainium recognizes as something to add: Chrome Web Store and
// Microsoft Edge Add-ons listings, and a GitHub repository's root or releases
// pages. The one place that decides it: the popup, the per-tab badge, the
// options page and the worker for the page button all call pageListing (the
// injected page button asks the worker, so there is no second copy).
//   storeListing / githubListing / pageListing: canonical Add input or null
//   PAGE_STORE_ORIGINS / PAGE_SCRIPT_MATCHES / PAGE_SCRIPT_ID: the optional page button

import { EDGE_STORE_ORIGIN, edgeListingId, parseSourceInput } from "./sources.js";
import { parseRepo } from "./releases.js";

export const CWS_STORE_ORIGIN = "https://chromewebstore.google.com/*";
export const GITHUB_PAGE_ORIGIN = "https://github.com/*";
// Hosts the page button setting asks for beyond the required github.com: the
// stores' listing pages. With them the tab URL is visible, so the per-tab badge
// also shows on store listings.
export const PAGE_STORE_ORIGINS = [CWS_STORE_ORIGIN, EDGE_STORE_ORIGIN];
// Where the button's script is registered. Not the Chrome Web Store: Chromium
// never runs an extension's scripts there (ChromeExtensionsClient::IsScriptableURL,
// "The extensions gallery cannot be scripted"); the badge and the popup cover it.
export const PAGE_SCRIPT_MATCHES = [EDGE_STORE_ORIGIN, GITHUB_PAGE_ORIGIN];
export const PAGE_SCRIPT_ID = "extainium-page-button";

// First path segments on github.com that are GitHub's own pages, not owners
// (github.com/settings/profile, /orgs/x/..., /topics/x). GitHub reserves
// these names, so no account can have them.
export const GITHUB_RESERVED = new Set([
  "about", "account", "advisories", "apps", "blog", "codespaces", "collections", "contact", "copilot",
  "customer-stories", "dashboard", "discussions", "education", "enterprise", "enterprises", "events",
  "explore", "features", "gist", "gists", "github-copilot", "home", "issues", "join", "login", "logout",
  "marketplace", "mobile", "new", "nonprofit", "notifications", "orgs", "organizations", "packages",
  "partners", "premium-support", "pricing", "projects", "pulls", "readme", "redeem", "repositories",
  "resources", "search", "security", "sessions", "settings", "signup", "site", "solutions", "sponsors",
  "stars", "team", "topics", "trending", "users", "watching", "why-github",
]);

const parse = (raw) => {
  if (typeof raw !== "string") return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

// A Chrome Web Store (chromewebstore.google.com/detail/[<slug>/]<id>[/...])
// or Edge Add-ons (microsoftedge.microsoft.com/addons/detail/[<slug>/]<id>)
// listing as its canonical link without slug, query or fragment; else null.
// https only, exact host (the URL origin, so a port or a look-alike host fails).
export function storeListing(raw) {
  const url = parse(raw);
  if (!url) return null;
  const edgeId = edgeListingId(url.href);
  if (edgeId) return `https://microsoftedge.microsoft.com/addons/detail/${edgeId}`;
  if (url.origin !== "https://chromewebstore.google.com") return null;
  let source;
  try {
    source = parseSourceInput(url.href);
  } catch {
    return null; // a store page without an ID in its path
  }
  return source.source === "cws" ? `https://chromewebstore.google.com/detail/${source.id}` : null;
}

// A GitHub repository root (github.com/<owner>/<repo>[.git][/]) or a page
// under its releases (/releases, /releases/tag/<tag>, ...) as
// https://github.com/<owner>/<repo>; else null (other repo pages, GitHub's own pages).
export function githubListing(raw) {
  const url = parse(raw);
  if (!url || url.origin !== "https://github.com") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || (parts.length > 2 && parts[2] !== "releases")) return null;
  if (GITHUB_RESERVED.has(parts[0].toLowerCase())) return null;
  try {
    const { owner, repo } = parseRepo(`${parts[0]}/${parts[1]}`);
    return `https://github.com/${owner}/${repo}`;
  } catch {
    return null;
  }
}

// The canonical Add input for a supported page, or null.
export function pageListing(raw) {
  return storeListing(raw) || githubListing(raw);
}
