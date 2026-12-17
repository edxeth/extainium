import { storeTrackingChanged } from "./ui-logic.js";
import { storeListingState, storeTargetUrl } from "./store-listing-state.js";
import { refreshStoreTab, refreshStoreTabs } from "./store-discovery.js";
import { storeListing, storeButtonEnabled, syncStoreButton } from "./web-store.js";
import {
  SWEEP_ALARM, checkAll, confirmOwnInstall, handleExtensionInstalled, reconcileInstalls, refreshBadge, releaseUnusedOrigins,
  sweepDownloads, trackSelf,
} from "./lib/manager.js";

const ALARM = "check-updates";
const PERIOD_MINUTES = 6 * 60;

async function ensureAlarm() {
  if (!(await chrome.alarms.get(ALARM))) {
    await chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: PERIOD_MINUTES });
  }
}

// Runs fn, logging its failure, so one failed step does not stop the next.
const step = (what, fn) => () => Promise.resolve().then(fn).catch((e) => console.error(`[Extainium] ${what}:`, e));

// After Extainium installed a newer Extainium, the new instance's update event is
// that install's event (the old one was replaced before management.onInstalled reached it).
const confirmSelf = (details) => step("confirm own install", () => confirmOwnInstall(details))();
// Compares the browser's versions with pending installs (Chromium may apply
// them later, at the latest at its start, without an install event).
// startedAt: when the browser started (reconcileInstalls).
const reconcile = (startedAt = null) => step("reconcile installs", () => reconcileInstalls({ startedAt }))();
// On desktop, Extainium follows its own update URL unless the user removed it (Titanium updates it itself).
const selfTrack = step("track Extainium itself", trackSelf);
const sweep = step("sweep downloads", () => sweepDownloads());
// Gives back optional host permissions no record needs (also those left by older versions).
const releaseHosts = step("release unused host permissions", releaseUnusedOrigins);

// The badge text does not survive a browser restart or an extension update.
chrome.runtime.onInstalled.addListener((details) =>
  confirmSelf(details).then(() => reconcile()).then(ensureAlarm).then(selfTrack).then(releaseHosts).then(refreshBadge));
// A start is no install event: a version that changed since a hand-off is reconcile's evidence.
chrome.runtime.onStartup.addListener(() => {
  const startedAt = Date.now();
  return ensureAlarm().then(sweep).then(() => reconcile(startedAt)).then(selfTrack).then(refreshBadge);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  // Checks every source (GitHub, Chrome Web Store, update URLs). Check errors
  // are kept in lastCheck and on each record, where the UI shows them.
  if (alarm.name === ALARM) sweep().then(() => reconcile()).then(checkAll);
  else if (alarm.name === SWEEP_ALARM) sweep().then(() => reconcile());
});

// The popup closes while a check runs, so it asks the service worker.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "check") {
    checkAll().then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  }
});

// Confirms pending installs (commits record.installed), deletes their CRX copies, refreshes the badge.
chrome.management.onInstalled.addListener((info) => {
  handleExtensionInstalled(info).catch((e) => console.error("[Extainium] confirm install:", e));
});
chrome.management.onUninstalled.addListener(() => refreshBadge());

// Trust the browser-supplied sender URL, never a URL provided by page content.
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!["open-store-listing", "store-listing-info"].includes(msg?.type)) return;
  const listing = sender.id === chrome.runtime.id && sender.frameId === 0 && storeListing(sender.url);
  if (!listing) { respond({ error: "Not a supported extension store listing." }); return; }
  storeButtonEnabled().then(async (enabled) => {
    if (!enabled) throw new Error("Enable the store button in Extainium settings first.");
    const state = await storeListingState(listing);
    if (msg.type === "store-listing-info") { respond({ label: state.label }); return; }
    await chrome.tabs.create({ url: storeTargetUrl(state) });
    respond({ ok: true });
  }).catch((e) => respond({ error: e.message }));
  return true;
});
const syncButton = step("register store button", syncStoreButton);
chrome.permissions.onRemoved.addListener(syncButton);
chrome.runtime.onInstalled.addListener(syncButton);
chrome.runtime.onStartup.addListener(syncButton);

// Host access is optional: store URLs become visible after enabling the store
// integration. activeTab also lets the popup detect the page on a user click.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url !== undefined || change.status) refreshStoreTab(tabId);
});
chrome.tabs.onActivated.addListener(({ tabId }) => refreshStoreTab(tabId));
const discovery = step("refresh store badges", refreshStoreTabs);
chrome.runtime.onInstalled.addListener(discovery);
chrome.runtime.onStartup.addListener(discovery);
chrome.permissions.onAdded.addListener(discovery);
chrome.permissions.onRemoved.addListener(discovery);

// The worker is the sole badge writer; popup and worker must share one queue.
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type !== "refresh-store-badge") return;
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html") || !Number.isInteger(msg.tabId)) {
    respond({ error: "Only the popup can request a badge refresh." });
    return;
  }
  refreshStoreTab(msg.tabId).then(() => respond({ ok: true }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && storeTrackingChanged(changes)) discovery();
});
chrome.management.onInstalled.addListener(discovery);
chrome.management.onUninstalled.addListener(discovery);
