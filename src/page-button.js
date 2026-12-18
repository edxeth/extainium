// The page handoff: the options page URL that opens Add for a supported page
// (popup and page button), and the optional page button (Files & settings):
// a content script on store listings and GitHub, GitLab and Codeberg repository pages, registered
// while Extainium holds the optional "scripting" permission and the store hosts. On the Chrome
// Web Store only where the browser allows it (a registration of its own, see lib/pages.js).
// Registration and removal run in the service worker only (background.js), one at a time.

import {
  PAGE_CWS_SCRIPT_ID, PAGE_CWS_SCRIPT_MATCHES, PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, PAGE_STORE_ORIGINS, pageListing, storeListing,
} from "./lib/pages.js";
import { accessOf, coversAccess } from "./lib/access.js";
import { releasePageButtonOrigins } from "./lib/manager.js";
import { refreshStoreTab } from "./store-discovery.js";

export const PAGE_SCRIPT_FILE = "page-button-content.js";

// The options page with the Add field filled with the canonical input for page
// URL raw, the Add preview running (options.js, ?add=). Throws for an unsupported page.
export function pageOptionsUrl(raw) {
  const listing = pageListing(raw);
  if (!listing) throw new Error(`open add: not a supported store listing or GitHub, GitLab or Codeberg repository page: ${raw}`);
  return chrome.runtime.getURL(`options.html?add=${encodeURIComponent(listing)}`);
}

// The permissions the page button asks for in the click that turns it on.
export const PAGE_BUTTON_PERMISSIONS = { permissions: ["scripting"], origins: PAGE_STORE_ORIGINS };

export const pageButtonGranted = () => chrome.permissions.contains(PAGE_BUTTON_PERMISSIONS);

// Use Add to Chrome (Files & settings > Page button, opt-in, off by default):
// while the page button is on, its script on a Chrome Web Store listing may
// take the store's own Add to Chrome click and open Extainium's preview
// instead (page-button-native-open; nothing installs, no Chrome dialog). Stored as
// PAGE_NATIVE_KEY: true in chrome.storage.local, absent when off; needs no
// permission of its own. Cleared when the button is turned off or its access
// is taken back (disablePageButton, syncPageButton, pageButtonRemoved), so turning the button on
// again starts with it off.
export const PAGE_NATIVE_KEY = "pageButtonAddToChrome";
export const getPageButtonNative = async () => (await chrome.storage.local.get(PAGE_NATIVE_KEY))[PAGE_NATIVE_KEY] === true;
// Removes it only when set: an unchanged value fires no storage change (the options page re-renders on one).
// Returns whether it was set.
async function clearPageButtonNative() {
  if (!(await getPageButtonNative())) return false;
  await chrome.storage.local.remove(PAGE_NATIVE_KEY);
  return true;
}
// Turns it on (only while the button is on) or off, then tells open pages' scripts to ask again.
// Returns whether it is on. Runs in the worker's button queue (queueButton).
async function setPageButtonNative(on) {
  const native = on && (await pageButtonGranted());
  if (native) await chrome.storage.local.set({ [PAGE_NATIVE_KEY]: true });
  else await clearPageButtonNative();
  await notifyPageButtons();
  return native;
}
// A Chrome Web Store listing (storeListing, exact https origin), not an Edge or repository page.
const cwsListing = (url) => (storeListing(url) || "").startsWith("https://chromewebstore.google.com/detail/");

// The button's registrations. optional: a browser that refuses it (the Chrome
// Web Store) leaves the button on for the others; the next sync tries again.
const REGISTRATIONS = [
  { id: PAGE_SCRIPT_ID, matches: PAGE_SCRIPT_MATCHES, optional: false },
  { id: PAGE_CWS_SCRIPT_ID, matches: PAGE_CWS_SCRIPT_MATCHES, optional: true },
];
const SCRIPT_IDS = REGISTRATIONS.map((r) => r.id);

// Registers the content script while the permissions are granted, and removes
// it when they are not. Returns whether the button is on.
export async function syncPageButton() {
  const on = await pageButtonGranted();
  // Access taken back (also in the browser's settings): Use Add to Chrome goes with it,
  // and open pages ask again (they may have asked before it went).
  if (!on && (await clearPageButtonNative())) await notifyPageButtons();
  // chrome.scripting exists only while "scripting" is granted.
  if (!chrome.scripting) return false;
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
  // Chromium reports the matches sorted, not in the registered order.
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  for (const { id, matches, optional } of REGISTRATIONS) {
    const script = scripts.find((s) => s.id === id);
    const current = script && same(script.matches, matches) && same(script.js, [PAGE_SCRIPT_FILE]);
    if (script && (!on || !current)) await chrome.scripting.unregisterContentScripts({ ids: [id] });
    if (!on || current) continue;
    try {
      await chrome.scripting.registerContentScripts([{ id, matches, js: [PAGE_SCRIPT_FILE], runAt: "document_idle" }]);
    } catch (e) {
      if (!optional) throw e;
      // The browser does not let extensions script these pages: the toolbar's + stays there.
      console.warn(`[Extainium] page button not registered for ${matches.join(", ")}: ${e.message}`);
    }
  }
  return on;
}

// Turns the button off: removes the script, gives back "scripting" and the
// button's own store hosts (releasePageButtonOrigins) and Use Add to Chrome, then tells the scripts
// already running in open pages to ask again, which removes their buttons.
export async function disablePageButton() {
  await clearPageButtonNative();
  if (chrome.scripting) {
    const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
    if (scripts.length) await chrome.scripting.unregisterContentScripts({ ids: scripts.map((s) => s.id) });
  }
  await chrome.permissions.remove({ permissions: ["scripting"] });
  await releasePageButtonOrigins();
  await notifyPageButtons();
}

// The message that makes the script in a tab's top frame ask the worker again
// (page-button-supported). It carries nothing else. Sent when the tab's URL
// changes (also by history.pushState / replaceState, which change neither the
// DOM nor fire popstate) and when the button may have been turned off.
// A tab without the script (no receiver) or a closed tab is no error.
export async function notifyPageButton(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "page-button-refresh" }, { frameId: 0 });
  } catch (e) {
    if (!/receiving end does not exist|no tab with id/i.test(e.message)) throw new Error(`notify page button in tab ${tabId}: ${e.message}`);
  }
}

export async function notifyPageButtons() {
  await Promise.all((await chrome.tabs.query({})).map((tab) => notifyPageButton(tab.id)));
}

// Registration and removal of the page button's script, one at a time (the
// options page's toggle and the permission events can overlap).
let buttonQueue = Promise.resolve();
export function queueButton(fn) {
  buttonQueue = buttonQueue.then(() => fn(), () => fn());
  return buttonQueue;
}

// Use Add to Chrome's authorization against the steps that take it back (an opt-out, the button
// turned off, a loss of its access): such a step counts from the moment the worker gets it, not
// when the button queue reaches it. revocations counts the steps received, revoking those not yet
// done; a native answer or handoff is allowed only while none is pending and none arrived during
// its reads (nativeStillAllowed). A revoking step settles the native handoffs already opening when
// it arrived before it is done, so its answer (Off) follows them. Worker memory only: a restarted
// worker has neither a queue nor handoffs.
let revocations = 0;
let revoking = 0;
const nativeOpens = new Set();
const nativeStillAllowed = (since) => revoking === 0 && revocations === since;
function queueRevoking(fn) {
  revocations++;
  revoking++;
  const opening = [...nativeOpens];
  return queueButton(async () => {
    try {
      const result = await fn();
      await Promise.allSettled(opening);
      return result;
    } finally {
      revoking--;
    }
  });
}

// Host permission pattern p reaches the origin pattern o (Chromium's pattern rules, lib/access.js).
const hostAccess = (p) => accessOf({ manifest_version: 3, host_permissions: [p] });
const reaches = (p, o) => coversAccess(hostAccess(p), hostAccess(o));

// chrome.permissions.onRemoved (background.js): removed is the event's { permissions, origins }.
// A removal of the button's own access resets Use Add to Chrome, also when the
// access is granted again before the queue gets to it (syncPageButton alone would
// see it granted then); any other removal keeps it. Then the registrations follow.
// An origin removal counts when a removed pattern reached a store host (also a covering pattern such
// as https://*/*) and the patterns left, not counting the removed ones (which may be granted again
// meanwhile), no longer reach it. Until the queue has decided, native use is refused (queueRevoking);
// a removal that turns out to keep the access tells open pages to ask again.
export function pageButtonRemoved(removed) {
  const origins = removed.origins || [];
  const apiLost = (removed.permissions || []).some((p) => PAGE_BUTTON_PERMISSIONS.permissions.includes(p));
  const touched = PAGE_STORE_ORIGINS.filter((s) => origins.some((o) => reaches(o, s)));
  if (!apiLost && !touched.length) return queueButton(syncPageButton);
  return queueRevoking(async () => {
    let lost = apiLost;
    if (!lost) {
      const left = (await chrome.permissions.getAll()).origins.filter((o) => !origins.includes(o));
      lost = touched.some((s) => !left.some((o) => reaches(o, s)));
    }
    if (lost) await clearPageButtonNative();
    return syncPageButton();
  }).then(async (on) => {
    // Let open tabs recheck only after the temporary block on native actions ends.
    await notifyPageButtons();
    return on;
  });
}

// A message from one of Extainium's own pages (popup, options).
export const fromOwnPage = (sender) => sender.id === chrome.runtime.id && typeof sender.url === "string"
  && sender.url.startsWith(chrome.runtime.getURL(""));
// A message from the page button: Extainium's content script in a tab's top frame.
const fromPageButton = (sender) => sender.id === chrome.runtime.id && !fromOwnPage(sender)
  && !!sender.tab && sender.frameId === 0 && typeof sender.url === "string";

// The page the button's frame shows now, as the browser reports it: the tab's
// URL (sender.tab.url), which follows history.pushState; sender.url stays the
// URL the document loaded with (seen in Chromium 153). Only while both have
// the same origin, which a same-document navigation cannot change; else null.
function senderPage(sender) {
  const tabUrl = sender.tab.url;
  try {
    return tabUrl && new URL(tabUrl).origin === new URL(sender.url).origin ? tabUrl : null;
  } catch {
    return null;
  }
}

// The service worker's answer to a handoff message: a promise of the response,
// or undefined when msg is not one of these or comes from the wrong sender.
// The page's URL is always the one the browser reports (senderPage); nothing
// in a content script's message is read but its type.
//   page-button-supported (page button): { supported, off (the button is turned off), url, nativeAction? }
//     nativeAction: true only while Use Add to Chrome is on and the page is a Chrome Web Store
//     listing: the script may take the store's Add to Chrome click (else its floating button); absent otherwise
//   page-button-open (page button, user click): opens Add in a new tab next to it
//   page-button-native-open (page button, user click on the store's Add): the same, only while
//     Use Add to Chrome is on and the page is a Chrome Web Store listing (the page's answer may be stale)
//   page-button-set { on } (options page, after its click got the permissions): { on }
//   page-button-native-set { on } (options page): { native }, Use Add to Chrome; refused (false) while the button is off
//   refresh-tab-badge { tabId } (popup, which can see the tab through activeTab)
export function handlePageMessage(msg, sender) {
  const type = msg && msg.type;
  if (type === "page-button-supported" && fromPageButton(sender)) {
    const url = senderPage(sender);
    const since = revocations;
    return Promise.all([pageButtonGranted(), getPageButtonNative()]).then(([on, native]) => {
      const answer = { supported: on && !!pageListing(url), off: !on, url };
      if (on && native && cwsListing(url) && nativeStillAllowed(since)) answer.nativeAction = true;
      return answer;
    });
  }
  if ((type === "page-button-open" || type === "page-button-native-open") && fromPageButton(sender)) {
    const since = revocations;
    return (async () => {
      const url = senderPage(sender);
      const listing = pageListing(url);
      if (!listing) return { error: "This page is not a store listing or a GitHub, GitLab or Codeberg repository." };
      if (!(await pageButtonGranted())) return { error: "The page button is turned off in Extainium." };
      const props = { url: pageOptionsUrl(listing), index: sender.tab.index + 1, openerTabId: sender.tab.id };
      if (type === "page-button-open") {
        await chrome.tabs.create(props);
        return { ok: true };
      }
      // Checked with nothing awaited between the check and the opening (nativeOpens).
      if (!(cwsListing(url) && (await getPageButtonNative()) && nativeStillAllowed(since))) {
        return { error: "Use Add to Chrome is turned off in Extainium." };
      }
      const opening = chrome.tabs.create(props);
      nativeOpens.add(opening);
      try {
        await opening;
      } finally {
        nativeOpens.delete(opening);
      }
      return { ok: true };
    })();
  }
  if (type === "page-button-set" && fromOwnPage(sender) && typeof msg.on === "boolean") {
    const step = msg.on ? queueButton(syncPageButton) : queueRevoking(() => disablePageButton().then(() => false));
    return step.then((on) => ({ on }));
  }
  if (type === "page-button-native-set" && fromOwnPage(sender) && typeof msg.on === "boolean") {
    return (msg.on ? queueButton : queueRevoking)(() => setPageButtonNative(msg.on)).then((native) => ({ native }));
  }
  if (type === "refresh-tab-badge" && fromOwnPage(sender) && Number.isInteger(msg.tabId)) {
    return refreshStoreTab(msg.tabId).then(() => ({ ok: true }));
  }
  return undefined;
}
