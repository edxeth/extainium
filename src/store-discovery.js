import { storeListingState } from "./store-listing-state.js";

// Serialize per tab and read its current URL when the task runs. A slow result
// from an earlier navigation must not leave a badge on the next page.
const pending = new Map();
export function refreshStoreTab(tabId) {
  const task = (pending.get(tabId) || Promise.resolve()).catch(() => {}).then(async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      const state = await storeListingState(tab.url);
      await chrome.action.setBadgeText({ tabId, text: state?.badge ?? null });
      await chrome.action.setTitle({ tabId, title: state?.label ?? "Extainium" });
    } catch {
      // Closing a tab can race any of the API calls above.
    }
  });
  pending.set(tabId, task);
  return task.finally(() => { if (pending.get(tabId) === task) pending.delete(tabId); });
}

export async function refreshStoreTabs() {
  // Without optional store host access, URLs are hidden. We then clear any
  // tab override and keep the global update badge until the user opens the popup.
  await Promise.all((await chrome.tabs.query({})).map((tab) => refreshStoreTab(tab.id)));
}
