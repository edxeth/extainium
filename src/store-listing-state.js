import { listRepos, repoKey } from "./lib/store.js";
import { parseSourceInput } from "./lib/sources.js";
import { listingPresentation } from "./ui-logic.js";
import { storeListing } from "./web-store.js";

// Called by trusted extension contexts. The worker supplies sender.url, never a
// URL from the page's message payload. Only labels are sent back to page scripts.
export async function storeListingState(raw) {
  const listing = storeListing(raw);
  if (!listing) return null;
  const { id } = parseSourceInput(listing);
  const record = (await listRepos()).find((r) => (r.extensionId || r.id) === id);
  let installed = null;
  try { installed = await chrome.management.get(id); } catch { /* Not installed. */ }
  return { listing, id, trackedKey: record ? repoKey(record) : null, ...listingPresentation(!!record, !!installed) };
}

export function storeTargetUrl(state) {
  const url = new URL(chrome.runtime.getURL("options.html"));
  url.searchParams.set(state.trackedKey ? "tracked" : "store", state.trackedKey || state.listing);
  return url.href;
}
