// Per-tab discovery badge: "+" and an "Add this … to Extainium" tooltip on a
// tab showing a supported page (lib/pages.js), nothing on any other tab. Only
// the service worker calls this (the popup asks it by message), so the
// refreshes of one tab share one queue.
//
// The update count (manager.js refreshBadge) is the global badge text. This
// file writes only tab-specific values and clears them with text null, which
// makes the tab fall back to the global text again; it never writes the
// global text, so the count shows on every other tab and after leaving the page.

import { pageListing, repoListing } from "./lib/pages.js";

export const DEFAULT_TITLE = "Extainium";

// Tab id -> the latest queued refresh. Each refresh reads the tab's URL when
// it runs, so a slow refresh from an earlier navigation cannot leave a badge
// on the next page.
const pending = new Map();

// The tab's URL is visible only with a host permission for its page (github.com
// is required; the store hosts come with the page button; gitlab.com and
// codeberg.org with a project tracked there) or after activeTab
// (the user opened the popup on it); without it the tab gets no badge.
export function refreshStoreTab(tabId) {
  const run = async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      const listing = pageListing(tab.url);
      await chrome.action.setBadgeText({ tabId, text: listing ? "+" : null });
      const title = !listing ? DEFAULT_TITLE
        : repoListing(tab.url) ? "Add this repository to Extainium" : "Add this extension to Extainium";
      await chrome.action.setTitle({ tabId, title });
    } catch (e) {
      // The tab closed meanwhile: tabs.get and the action calls reject with "No tab with id: <id>".
      if (!/no tab with id/i.test(e.message)) throw new Error(`refresh badge of tab ${tabId}: ${e.message}`);
    }
  };
  // The next refresh runs after this one also when this one failed.
  const previous = pending.get(tabId) || Promise.resolve();
  const task = previous.then(run, run);
  pending.set(tabId, task);
  return task.finally(() => {
    if (pending.get(tabId) === task) pending.delete(tabId);
  });
}

export async function refreshStoreTabs() {
  await Promise.all((await chrome.tabs.query({})).map((tab) => refreshStoreTab(tab.id)));
}
