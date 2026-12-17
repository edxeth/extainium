// What the toolbar action offers for a page: listingAction(url) gives the
// tooltip label and the badge text for a supported page (lib/pages.js), or
// null for any other page. A store listing whose extension ID a record tracks
// (any source: Chrome Web Store, update URL, or a GitHub or forge record that
// installed that ID) is marked "✓" and opens its card (options.js ?add=,
// previewAdd answers "existing"); an installed but untracked extension's
// listing offers tracking it; other supported pages keep "+". The state comes
// from Extainium's storage and chrome.management in the service worker or
// Extainium's own pages, never from the page, and is shown only in the
// browser's toolbar, never sent to the site.

import { pageListing, repoListing, storeListing } from "./lib/pages.js";
import { storeLink } from "./lib/sources.js";
import { REPO_PREFIX } from "./lib/store.js";

const OPEN = { label: "Open in Extainium", badge: "✓" };
const TRACK = { label: "Track this extension", badge: "+" };
const ADD_EXTENSION = { label: "Add this extension to Extainium", badge: "+" };
const ADD_REPOSITORY = { label: "Add this repository to Extainium", badge: "+" };

// The extension ID of a store listing page (lowercase), or null.
export function listingExtensionId(url) {
  const listing = storeListing(url);
  return listing ? storeLink(new URL(listing)).id : null;
}

// The extension IDs Extainium's records track, from one read of storage.
export async function trackedExtensionIds() {
  const all = await chrome.storage.local.get(null);
  const ids = new Set();
  for (const [key, record] of Object.entries(all)) {
    if (!key.startsWith(REPO_PREFIX) || !record || typeof record !== "object") continue;
    if (typeof record.extensionId === "string") ids.add(record.extensionId.toLowerCase());
    // A store or update-URL record's identity is its ID (repoKey), as previewAdd matches it.
    if ((record.source === "cws" || record.source === "updateUrl") && typeof record.id === "string") ids.add(record.id.toLowerCase());
  }
  return ids;
}

// Chromium's management.get error for an ID that is not installed.
const NOT_INSTALLED = /failed to find extension/i;

async function isInstalled(id) {
  try {
    await chrome.management.get(id);
    return true;
  } catch (e) {
    if (NOT_INSTALLED.test(e.message)) return false;
    throw new Error(`listing state: look up installed extension ${id}: ${e.message}`);
  }
}

// { label, badge } for page url, or null for an unsupported page.
// tracked: () => promise of trackedExtensionIds(), so that a refresh of many
// tabs reads storage once (store-discovery.js); read only for a store listing.
export async function listingAction(url, { tracked = trackedExtensionIds } = {}) {
  if (!pageListing(url)) return null;
  if (repoListing(url)) return ADD_REPOSITORY;
  const id = listingExtensionId(url);
  if ((await tracked()).has(id)) return OPEN;
  return (await isInstalled(id)) ? TRACK : ADD_EXTENSION;
}

// Whether a chrome.storage.local change (onChanged's changes) can change a
// listing's action: a record added or removed, or a record's extension ID
// changed. A check's or an install's routine writes to a record keep its ID.
export function listingIdentityChanged(changes) {
  return Object.entries(changes).some(([key, { oldValue, newValue }]) => {
    if (!key.startsWith(REPO_PREFIX)) return false;
    if (!oldValue || !newValue) return true;
    return oldValue.extensionId !== newValue.extensionId;
  });
}
