import { parseSourceInput, edgeListingId, EDGE_STORE_ORIGIN } from "./lib/sources.js";

export const STORE_ORIGIN = "https://chromewebstore.google.com/*";
export const STORE_ORIGINS = [STORE_ORIGIN, EDGE_STORE_ORIGIN];
const SCRIPT_ID = "extainium-web-store";

// Accept store listing URLs only, never arbitrary URLs or bare IDs from a page.
export function storeListing(raw) {
  try {
    const url = new URL(raw);
    const edgeId = edgeListingId(url.href);
    if (edgeId) return `https://microsoftedge.microsoft.com/addons/detail/${edgeId}`;
    if (url.origin !== "https://chromewebstore.google.com") return null;
    const source = parseSourceInput(url.href);
    return source.source === "cws" ? `https://chromewebstore.google.com/detail/${source.id}` : null;
  } catch { return null; }
}

export function storeOptionsUrl(raw) {
  const listing = storeListing(raw);
  if (!listing) throw new Error("Open a supported extension store listing first.");
  return chrome.runtime.getURL(`options.html?store=${encodeURIComponent(listing)}`);
}

export async function storeButtonEnabled() {
  return chrome.permissions.contains({ permissions: ["scripting"], origins: STORE_ORIGINS });
}

export async function syncStoreButton() {
  const enabled = await storeButtonEnabled();
  if (!chrome.scripting || !(await chrome.permissions.contains({ permissions: ["scripting"] }))) return;
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (enabled && scripts.length && JSON.stringify(scripts[0].matches) !== JSON.stringify(STORE_ORIGINS)) {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    scripts.length = 0;
  }
  if (enabled && !scripts.length) {
    await chrome.scripting.registerContentScripts([{
      id: SCRIPT_ID, matches: STORE_ORIGINS, js: ["web-store-content.js"], runAt: "document_idle",
    }]);
  } else if (!enabled && scripts.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  }
}
