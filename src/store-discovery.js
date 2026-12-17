// Per-tab discovery badge: on a tab showing a supported page (lib/pages.js)
// the badge and tooltip of store-listing-state.js listingAction ("+" to add,
// "✓" for an extension Extainium tracks), nothing on any other tab. Only the
// service worker calls this (the popup asks it by message), so the refreshes
// of one tab share one queue.
//
// The update count (manager.js refreshBadge) is the global badge text. This
// file writes only tab-specific values and clears them with text null, which
// makes the tab fall back to the global text again; it never writes the
// global text, so the count shows on every other tab and after leaving the page.

import { listingAction, listingExtensionId, trackedExtensionIds } from "./store-listing-state.js";

export const DEFAULT_TITLE = "Extainium";

// Tab id -> the latest queued refresh. Each refresh reads the tab's URL when
// it runs, so a slow refresh from an earlier navigation cannot leave a badge
// on the next page.
const pending = new Map();

// The tab's URL is visible only with a host permission for its page (github.com
// is required; the store hosts come with the page button; gitlab.com and
// codeberg.org with a project tracked there) or after activeTab
// (the user opened the popup on it); without it the tab gets no badge.
// tracked: listingAction's option, shared by the tabs of one refreshStoreTabs.
export function refreshStoreTab(tabId, { tracked = trackedExtensionIds } = {}) {
  const run = async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      const action = await listingAction(tab.url, { tracked });
      await chrome.action.setBadgeText({ tabId, text: action ? action.badge : null });
      await chrome.action.setTitle({ tabId, title: action ? action.label : DEFAULT_TITLE });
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

// Refreshes the tabs that filter(tab) picks (all by default). The records are
// read once for them all, when the first store listing among them refreshes
// (in its queue turn, so after any earlier refresh of that tab).
async function refreshTabs(filter = () => true) {
  let ids = null;
  const tracked = () => (ids ||= trackedExtensionIds().catch((e) => { ids = null; throw e; }));
  const tabs = (await chrome.tabs.query({})).filter(filter);
  await Promise.all(tabs.map((tab) => refreshStoreTab(tab.id, { tracked })));
}

export const refreshStoreTabs = () => refreshTabs();

// After the tracked IDs or the installed extensions changed: only tabs showing
// a store listing can change. A tab that navigates meanwhile is refreshed by its own update event.
export const refreshListingTabs = () => refreshTabs((tab) => !!listingExtensionId(tab.url));
