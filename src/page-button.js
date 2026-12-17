// The page handoff: the options page URL that opens Add for a supported page
// (popup and page button), and the optional page button (Files & settings):
// a content script on store listings and GitHub, GitLab and Codeberg repository pages, registered
// while Extainium holds the optional "scripting" permission and the store hosts. On the Chrome
// Web Store only where the browser allows it (a registration of its own, see lib/pages.js).
// Registration and removal run in the service worker only (background.js), one at a time.

import {
  PAGE_CWS_SCRIPT_ID, PAGE_CWS_SCRIPT_MATCHES, PAGE_SCRIPT_ID, PAGE_SCRIPT_MATCHES, PAGE_STORE_ORIGINS, pageListing,
} from "./lib/pages.js";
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
// button's own store hosts (releasePageButtonOrigins), then tells the scripts
// already running in open pages to ask again, which removes their buttons.
export async function disablePageButton() {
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
  buttonQueue = buttonQueue.then(fn, fn);
  return buttonQueue;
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
//   page-button-supported (page button): { supported, off (the button is turned off), url }
//   page-button-open (page button, user click): opens Add in a new tab next to it
//   page-button-set { on } (options page, after its click got the permissions): { on }
//   refresh-tab-badge { tabId } (popup, which can see the tab through activeTab)
export function handlePageMessage(msg, sender) {
  const type = msg && msg.type;
  if (type === "page-button-supported" && fromPageButton(sender)) {
    const url = senderPage(sender);
    return pageButtonGranted().then((on) => ({ supported: on && !!pageListing(url), off: !on, url }));
  }
  if (type === "page-button-open" && fromPageButton(sender)) {
    return (async () => {
      const listing = pageListing(senderPage(sender));
      if (!listing) return { error: "This page is not a store listing or a GitHub, GitLab or Codeberg repository." };
      if (!(await pageButtonGranted())) return { error: "The page button is turned off in Extainium." };
      await chrome.tabs.create({ url: pageOptionsUrl(listing), index: sender.tab.index + 1, openerTabId: sender.tab.id });
      return { ok: true };
    })();
  }
  if (type === "page-button-set" && fromOwnPage(sender) && typeof msg.on === "boolean") {
    return queueButton(() => (msg.on ? syncPageButton() : disablePageButton().then(() => false))).then((on) => ({ on }));
  }
  if (type === "refresh-tab-badge" && fromOwnPage(sender) && Number.isInteger(msg.tabId)) {
    return refreshStoreTab(msg.tabId).then(() => ({ ok: true }));
  }
  return undefined;
}
