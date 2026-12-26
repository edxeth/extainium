import { refreshListingTabs, refreshStoreTab, refreshStoreTabs } from "./store-discovery.js";
import { listingIdentityChanged } from "./store-listing-state.js";
import {
  fromOwnPage, handlePageMessage, notifyPageButton, notifyPageButtons, pageButtonRemoved, queueButton, syncPageButton,
} from "./page-button.js";
import {
  HOLD_ALARM, SWEEP_ALARM, checkAll, confirmOwnInstall, handleExtensionInstalled, handleExtensionUninstalled, noteDownloadChanged, reconcileInstalls, refreshBadge,
  releaseUnusedOrigins, sweepDownloads, trackSelf,
} from "./lib/manager.js";
import { getSettings, INSTALL_PREFIX, REPO_PREFIX } from "./lib/store.js";
import { MCP_RECONNECT_ALARM, MCP_SETTINGS_KEY, createMcpBridge } from "./lib/mcp-bridge.js";

const ALARM = "check-updates";
const DEFAULT_PERIOD_MINUTES = 6 * 60;
const mcpBridge = createMcpBridge({
  onStatusChange: (status) => {
    try {
      const p = chrome.runtime.sendMessage({ type: "mcp-status-changed", status });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // No extension page listening.
    }
  },
});
const syncMcp = (opts) => step("sync MCP bridge", () => mcpBridge.sync(opts))();

async function ensureAlarm(force = false) {
  const { checkIntervalHours = 6 } = await getSettings();
  if (checkIntervalHours === 0) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  const periodInMinutes = Math.max(60, Number(checkIntervalHours) * 60 || DEFAULT_PERIOD_MINUTES);
  const existing = await chrome.alarms.get(ALARM);
  if (force || !existing || existing.periodInMinutes !== periodInMinutes) {
    await chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes });
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    const prev = changes.settings.oldValue?.checkIntervalHours;
    const next = changes.settings.newValue?.checkIntervalHours;
    if (prev !== next) ensureAlarm(true).catch((e) => console.error("[Extainium] update alarm schedule:", e));
  }
});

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
const ensureAlarmStep = step("ensure update alarm", ensureAlarm);

// The badge text does not survive a browser restart or an extension update.
chrome.runtime.onInstalled.addListener((details) =>
  confirmSelf(details).then(() => reconcile()).then(ensureAlarmStep).then(selfTrack).then(releaseHosts).then(refreshBadge));
// A start is no install event: a version that changed since a hand-off is reconcile's evidence.
chrome.runtime.onStartup.addListener(() => {
  const startedAt = Date.now();
  return ensureAlarmStep().then(sweep).then(() => reconcile(startedAt)).then(selfTrack).then(refreshBadge);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  // Checks every source (GitHub, Chrome Web Store, update URLs). Check errors
  // are kept in lastCheck and on each record, where the UI shows them.
  if (alarm.name === ALARM) sweep().then(() => reconcile()).then(checkAll);
  else if (alarm.name === SWEEP_ALARM) sweep().then(() => reconcile());
  // A minimum-release-age wait ended: that update counts in the badge now.
  else if (alarm.name === HOLD_ALARM) {
    mcpBridge.notifyResourceUpdated("extainium://tracked");
    step("refresh badge", refreshBadge)();
  } else if (alarm.name === MCP_RECONNECT_ALARM) syncMcp();
});

// The popup closes while a check runs, so it asks the service worker.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !fromOwnPage(sender)) return undefined;
  if (msg.type === "check") {
    checkAll().then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  }
  if (msg.type === "mcp-status") {
    sendResponse(mcpBridge.status());
    return false;
  }
  if (msg.type === "mcp-reconnect") {
    mcpBridge.sync({ forceReconnect: true }).then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  }
});

// Confirms pending installs (commits record.installed), deletes their CRX copies, refreshes the badge.
chrome.management.onInstalled.addListener((info) => {
  handleExtensionInstalled(info).catch((e) => console.error("[Extainium] confirm install:", e));
});
chrome.management.onUninstalled.addListener((id) => {
  handleExtensionUninstalled(id).catch((e) => console.error("[Extainium] note uninstall:", e)).finally(() => refreshBadge());
});
// When the browser names a hand-off's file (the desktop prompt reading needs
// it) and when its download ends, whichever page started it and also after
// that page went away (a popup closes at the browser's prompt, a Save dialog
// can outlast it): the card and the badge follow at once, not at the next sweep.
chrome.downloads.onChanged.addListener((delta) => {
  noteDownloadChanged(delta).catch((e) => console.error("[Extainium] note download change:", e));
});

// ---- page handoff: discovery badge and page button ----

// Answers the page button's and the pages' handoff messages (page-button.js).
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  const reply = handlePageMessage(msg, sender);
  if (!reply) return undefined;
  reply.then(respond, (e) => respond({ error: e.message }));
  return true;
});
const syncButton = () => queueButton(syncPageButton).catch((e) => console.error("[Extainium] register page button:", e));
chrome.runtime.onInstalled.addListener(syncButton);
chrome.runtime.onStartup.addListener(syncButton);
chrome.permissions.onAdded.addListener(syncButton);
// A loss of the button's own access is passed on, so it counts even when granted again before the queue runs.
chrome.permissions.onRemoved.addListener((removed) => pageButtonRemoved(removed).catch((e) => console.error("[Extainium] register page button:", e)));
// Access taken back (also in the browser's settings): buttons on open pages ask again and go away.
chrome.permissions.onRemoved.addListener(step("refresh page buttons", notifyPageButtons));

// The badge follows each tab's URL: a change of URL (also without a reload) or a
// load (Chromium drops tab-specific badge values when a new document commits).
const refreshTab = (tabId) => refreshStoreTab(tabId).catch((e) => console.error("[Extainium]", e.message));
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url !== undefined || change.status) refreshTab(tabId);
  // The page button's script sees no pushState / replaceState itself.
  if (change.url !== undefined) notifyPageButton(tabId).catch((e) => console.error("[Extainium]", e.message));
});
const discovery = step("refresh tab badges", refreshStoreTabs);
chrome.runtime.onInstalled.addListener(discovery);
chrome.runtime.onStartup.addListener(discovery);
chrome.permissions.onAdded.addListener(discovery);
chrome.permissions.onRemoved.addListener(discovery);
// A store listing's ✓ or Track follows the tracked IDs (a record added, removed
// or given an extension ID; a check's routine writes are no change) and the
// installed extensions.
const listings = step("refresh store listing badges", refreshListingTabs);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (listingIdentityChanged(changes)) listings();
  if ("settings" in changes || MCP_SETTINGS_KEY in changes || "installBlocked" in changes) mcpBridge.notifyResourceUpdated("extainium://environment");
  if (MCP_SETTINGS_KEY in changes) syncMcp({ forceReconnect: true });
  const keys = Object.keys(changes);
  const reposChanged = keys.some((key) => key.startsWith(REPO_PREFIX));
  if (reposChanged || keys.some((key) => key.startsWith(INSTALL_PREFIX)) ||
      "lastCheck" in changes || "settings" in changes || "installBlocked" in changes || "runningCrx" in changes) {
    mcpBridge.notifyResourceUpdated("extainium://tracked");
  }
  if (reposChanged) {
    mcpBridge.notifyResourceUpdated("extainium://share-list");
    mcpBridge.notifyResourceUpdated("extainium://installed");
  }
});
function installedChanged() {
  mcpBridge.notifyResourceUpdated("extainium://installed");
  mcpBridge.notifyResourceUpdated("extainium://tracked");
}
chrome.management.onInstalled.addListener(installedChanged);
chrome.management.onUninstalled.addListener(installedChanged);
chrome.management.onEnabled.addListener(installedChanged);
chrome.management.onDisabled.addListener(installedChanged);
chrome.permissions.onAdded.addListener(installedChanged);
chrome.permissions.onRemoved.addListener(installedChanged);
chrome.management.onInstalled.addListener(listings);
chrome.management.onUninstalled.addListener(listings);

// Opt-in local MCP bridge: only connects when enabled in Options.
chrome.runtime.onInstalled.addListener(() => syncMcp());
chrome.runtime.onStartup.addListener(() => syncMcp());
syncMcp();
