import { parseSourceInput, edgeListingId, EDGE_STORE_ORIGIN, sourceSlug } from "./lib/sources.js";

export const STORE_ORIGIN = "https://chromewebstore.google.com/*";
export const GITHUB_ORIGIN = "https://github.com/*";
export const STORE_ORIGINS = [STORE_ORIGIN, EDGE_STORE_ORIGIN];
export const PAGE_SCRIPT_MATCHES = [...STORE_ORIGINS, GITHUB_ORIGIN];
const SCRIPT_ID = "extainium-web-store";

// GitHub path prefixes that are not repository owners.
const GITHUB_RESERVED = new Set([
  "about", "account", "apps", "blog", "codespaces", "collections", "contact", "customer-stories",
  "dashboard", "discussions", "enterprise", "events", "explore", "features", "gist", "gists",
  "issues", "join", "login", "logout", "marketplace", "new", "notifications", "orgs", "organizations",
  "packages", "pricing", "projects", "pulls", "readme", "search", "security", "sessions", "settings",
  "signup", "site", "sponsors", "stars", "topics", "trending", "users", "watching",
]);

// Accept store listing URLs only, never arbitrary URLs or bare IDs from a page.
export function storeListing(raw) {
  try {
    const url = new URL(raw);
    const slug = sourceSlug(raw);
    const path = slug ? `${encodeURIComponent(slug)}/` : "";
    const edgeId = edgeListingId(url.href);
    if (edgeId) return `https://microsoftedge.microsoft.com/addons/detail/${path}${edgeId}`;
    if (url.origin !== "https://chromewebstore.google.com") return null;
    const source = parseSourceInput(url.href);
    return source.source === "cws" ? `https://chromewebstore.google.com/detail/${path}${source.id}` : null;
  } catch { return null; }
}

// A GitHub repository root or its releases page, canonicalised to the repo URL.
export function githubListing(raw) {
  try {
    const url = new URL(raw);
    if (url.origin !== "https://github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, "");
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
    if (GITHUB_RESERVED.has(owner.toLowerCase())) return null;
    if (parts.length > 2 && parts[2] !== "releases") return null;
    return `https://github.com/${owner}/${repo}`;
  } catch { return null; }
}

// The canonical input for a supported store listing or GitHub repository page, or null.
export function pageListing(raw) {
  return storeListing(raw) || githubListing(raw);
}

// Opens the Add form for a supported page. auto: run the Add preview at once;
// otherwise only fill the field (e.g. after the host permission was declined).
export function pageOptionsUrl(raw, { auto = true } = {}) {
  const listing = pageListing(raw);
  if (!listing) throw new Error("Open a supported extension store listing or GitHub repository first.");
  const param = auto ? "add" : "store";
  return chrome.runtime.getURL(`options.html?${param}=${encodeURIComponent(listing)}`);
}

export async function storeButtonEnabled() {
  return chrome.permissions.contains({ permissions: ["scripting"], origins: STORE_ORIGINS });
}

export async function syncStoreButton() {
  const enabled = await storeButtonEnabled();
  if (!chrome.scripting || !(await chrome.permissions.contains({ permissions: ["scripting"] }))) return;
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (enabled && scripts.length && JSON.stringify(scripts[0].matches) !== JSON.stringify(PAGE_SCRIPT_MATCHES)) {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    scripts.length = 0;
  }
  if (enabled && !scripts.length) {
    await chrome.scripting.registerContentScripts([{
      id: SCRIPT_ID, matches: PAGE_SCRIPT_MATCHES, js: ["web-store-content.js"], runAt: "document_idle",
    }]);
  } else if (!enabled && scripts.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  }
}
