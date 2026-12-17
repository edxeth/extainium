import { installRelease, trackedView, whenQueued } from "./lib/manager.js";
import { friendly } from "./friendly.js";
import { cardId, checkLine, plural, popupSummary, updateAllHash, updateQueue, waitingForBrowser } from "./ui-logic.js";
import { startTheme } from "./theme.js";
import { githubListing, pageListing } from "./lib/pages.js";
import { pageOptionsUrl } from "./page-button.js";

const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== false && c !== undefined));
  return el;
}

const when = (at) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

// Owner avatar with the installed extension's icon as a corner badge, as on the options cards.
function avatar(v) {
  const { record, ext } = v;
  // Store and self-hosted records have no owner picture: the extension icon is the image.
  if ((v.source || "github") !== "github") {
    const icon = ext && ext.icons && ext.icons.length ? [...ext.icons].sort((a, b) => b.size - a.size)[0].url : null;
    const initial = h("span", { className: "fallback", hidden: !!icon, "aria-hidden": "true" }, (v.title || "?").slice(0, 1));
    const img = icon ? h("img", { className: "owner", alt: "", width: 36, height: 36, src: icon, onerror: () => { img.hidden = true; initial.hidden = false; } }) : null;
    return h("div", { className: "avatar" }, img, initial);
  }
  const initial = h("span", { className: "fallback", hidden: true, "aria-hidden": "true" }, record.owner.slice(0, 1));
  const img = h("img", {
    className: "owner", alt: "", width: 36, height: 36, decoding: "async",
    src: `https://github.com/${encodeURIComponent(record.owner)}.png?size=96`,
    onerror: () => { img.hidden = true; initial.hidden = false; },
  });
  const icon = ext && ext.icons && ext.icons.length
    ? [...ext.icons].sort((a, b) => b.size - a.size)[0].url
    : null;
  return h("div", { className: "avatar" }, img, initial,
    icon ? h("img", { className: "ext", alt: "", width: 20, height: 20, src: icon, onerror: (e) => e.target.remove() }) : null);
}

const titleOf = (v) => (v.ext ? v.ext.name : v.title || v.key);

// A row's Update: key -> { busy, text (its step while busy), error: friendly() }.
// It stays on the row after its record left the updates (the error of an
// update that found an identity change shows on that attention row).
const rowStatus = new Map();
const anyBusy = () => [...rowStatus.values()].some((s) => s.busy);
const WAITING = "Waiting for another action…";

function rowNote(key) {
  const s = rowStatus.get(key);
  if (!s) return null;
  if (s.error) {
    return h("span", { className: "row-error error", id: `note-${cardId(key)}` }, s.error.text,
      s.error.detail && s.error.detail !== s.error.text ? h("span", { className: "detail" }, s.error.detail) : null);
  }
  return s.text ? h("span", { className: "row-step", id: `note-${cardId(key)}` }, s.text) : null;
}

// Runs one update in this popup. The hand-off survives the popup closing (at
// the browser's prompt or a tap elsewhere): the browser keeps the download and
// the lib's sweep and install events resolve its entry; an update cut before
// its hand-off installs nothing, and the row offers it again.
async function updateOne(key) {
  const set = (s) => {
    rowStatus.set(key, s);
    render();
  };
  set({ busy: true, text: "" });
  try {
    const wait = () => {
      set({ busy: true, text: WAITING });
      return () => set({ busy: true, text: "" });
    };
    await whenQueued(wait, () => installRelease(key, undefined, (step) => set({ busy: true, text: step })));
    rowStatus.delete(key);
  } catch (e) {
    console.error(e);
    rowStatus.set(key, { error: friendly(e, { retry: "Update" }) });
  }
  await render();
}

function updateButton(v) {
  const busy = !!(rowStatus.get(v.key) || {}).busy;
  const inTab = (v.needsOrigins || []).length > 0;
  // Opening the tab closes this popup: it waits while an update runs here.
  const blocked = busy || (inTab && anyBusy());
  return h("button", {
    className: "row-action primary", "data-ctl": "update", "aria-label": `Update ${titleOf(v)}`,
    // The focused button reads its row's step or error.
    ...(rowNote(v.key) ? { "aria-describedby": `note-${cardId(v.key)}` } : {}),
    // aria-disabled, not disabled, so the button keeps focus while it runs.
    "aria-disabled": String(blocked), "aria-busy": String(busy),
    onclick: () => {
      if ((rowStatus.get(v.key) || {}).busy || (inTab && anyBusy())) return;
      // A permission prompt closes the popup (desktop: crbug 41452827), so a row that
      // needs host access updates in a tab, which asks in its own click.
      if (inTab) openUpdateTab([v]);
      else updateOne(v.key);
    },
  }, busy ? "Updating…" : "Update");
}

function row(v, action = null) {
  // github: the release tag; cws, updateUrl: the CRX version.
  const latest = v.latest.tag || v.latest.version;
  const pending = waitingForBrowser(v);
  return h("li", { "data-key": v.key },
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      h("span", { className: "versions-line" },
        h("span", { className: "visually-hidden" }, "Installed "), v.ext.version,
        h("span", { "aria-hidden": "true" }, " → "), h("span", { className: "visually-hidden" }, ", latest "),
        h("span", { className: "to" }, latest),
        v.sourceLabel ? ` · ${v.sourceLabel}` : null,
        v.state === "not-applied" ? " · not applied yet" : pending ? " · waiting for the browser" : null),
      rowNote(v.key)),
    action);
}

// Needs a look in Extainium: a release that would install as another extension, or a
// store or self-hosted record whose server offers no build to this browser.
function attentionRow(v) {
  const why = v.state === "identity-change"
    ? `${v.record.identityChange.tag || v.record.identityChange.asset} installs as a new extension. Review in Extainium.`
    : `${v.source === "cws" ? "The Chrome Web Store" : v.sourceLabel || "Its update server"} offers no build to this browser. Review in Extainium.`;
  return h("li", { "data-key": v.key },
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      h("span", { className: "versions-line attention" }, why),
      rowNote(v.key)));
}

// The updates listed now, for Update all.
let currentUpdates = [];

// Renders one at a time, so an older render never overwrites a newer one.
let rendering = Promise.resolve();
function render() {
  rendering = rendering.then(renderNow, renderNow);
  return rendering;
}

async function renderNow() {
  const view = await trackedView();
  const { state, updates, attention, notApplied, headline: summary } = popupSummary(view);
  currentUpdates = updates;
  document.body.dataset.state = state;
  // A live region: write only a changed headline, so a check with the same result is not read twice.
  if ($("summary").textContent !== summary) $("summary").textContent = summary;
  $("emptyHint").hidden = state !== "empty";
  $("check").hidden = state === "empty";
  // Rows are rebuilt: focus goes back to the same control of the same row.
  const active = document.activeElement;
  const focusKey = active && active.dataset && active.dataset.ctl && active.closest("[data-key]")?.dataset.key;
  $("updates").replaceChildren(...updates.map((v) => row(v, updateButton(v))), ...attention.map(attentionRow), ...notApplied.map((v) => row(v)));
  if (focusKey && !active.isConnected) {
    $("updates").querySelector(`[data-key="${CSS.escape(focusKey)}"] [data-ctl="${CSS.escape(active.dataset.ctl)}"]`)?.focus({ preventScroll: true });
  }
  // Update all from two updates on; with updates it is the primary action. While a
  // row's update runs here it waits: opening the tab closes this popup.
  $("updateAll").hidden = updates.length < 2;
  $("updateAll").setAttribute("aria-disabled", String(anyBusy()));
  // One filled action: Update all with updates listed, else Add this page, else Open Extainium.
  $("addPage").className = updates.length ? "" : "primary";
  $("open").className = updates.length || !$("addPage").hidden ? "" : "primary";
  const { lastCheck } = await chrome.storage.local.get("lastCheck");
  const tracked = state === "current" ? `${plural(view.length, "extension", "extensions")} tracked · ` : "";
  $("lastCheck").textContent = state === "empty" ? "" : tracked + checkLine(lastCheck, view, when);
  $("lastCheck").hidden = !$("lastCheck").textContent;
}

// #error is a persistent alert region; it is empty when there is nothing to say.
function showErrors(errors, title = "Check failed") {
  if (!errors.length) return $("error").replaceChildren();
  if (errors.length > 1) {
    return $("error").replaceChildren(
      h("strong", {}, `${errors.length} checks failed. Open Extainium to see which.`));
  }
  const f = friendly(errors[0]);
  $("error").replaceChildren(
    h("strong", {}, title), h("span", {}, f.text), h("span", { className: "detail" }, f.detail));
}

// aria-disabled, not disabled, so the button keeps focus while the check runs.
$("check").addEventListener("click", async () => {
  const button = $("check");
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  button.setAttribute("aria-busy", "true");
  button.textContent = "Checking…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "check" });
    showErrors(res.error ? [res.error] : res.errors);
  } catch (e) {
    showErrors([e.message]);
  } finally {
    button.removeAttribute("aria-disabled");
    button.removeAttribute("aria-busy");
    button.textContent = "Check all";
    await render();
  }
});

$("open").addEventListener("click", () => chrome.runtime.openOptionsPage());

// Update all runs in a new Extainium tab, not here: the popup closes at a
// permission prompt (desktop: crbug 41452827), at an install prompt or a tap
// elsewhere (Android), and its script with it, which would stop the queue
// after the first update. The tab (options.js, #update=) asks for missing
// hosts in its own click, then installs the keys one at a time, each card
// showing its progress and error. Opened at once in the click, before any await.
function openUpdateTab(entries) {
  const url = chrome.runtime.getURL("options.html") + updateAllHash(updateQueue(entries, chrome.runtime.id));
  chrome.tabs.create({ url }).then(() => window.close(), (e) => showErrors([e.message], "Update failed"));
}

$("updateAll").addEventListener("click", () => {
  if ($("updateAll").getAttribute("aria-disabled") === "true" || !currentUpdates.length) return;
  openUpdateTab(currentUpdates);
});

// Background changes (a check, an install the browser confirmed) show at once.
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") render();
});

// Add this page: on a store listing or GitHub repository page, open Extainium's
// Add with the page's canonical link filled in and the preview running
// (options.js, ?add=). activeTab makes the tab's URL visible once the user
// opened this popup. Host access the preview needs is asked for in that tab
// (Allow access), not here: a permission prompt closes the popup.
async function offerPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  // The worker writes the tab's badge; through activeTab it now sees the URL too.
  chrome.runtime.sendMessage({ type: "refresh-tab-badge", tabId: tab.id }).catch((e) => console.error(e));
  if (!pageListing(tab.url)) return;
  const button = $("addPage");
  button.textContent = githubListing(tab.url) ? "Add this repository to Extainium" : "Add this extension to Extainium";
  button.hidden = false;
  if (!currentUpdates.length) $("open").className = "";
  button.addEventListener("click", () => {
    chrome.tabs.create({ url: pageOptionsUrl(tab.url) }).then(() => window.close(), (e) => showErrors([e.message], "Could not open Extainium"));
  });
}

startTheme({ observe: false });
render();
offerPage().catch((e) => console.error("[Extainium] add this page:", e));
