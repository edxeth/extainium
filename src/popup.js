import { applyProfile, getPinnedExtensions, getProfiles, installUpdate, installedOverview, requestUpdates, setExtensionEnabled, trackedView, whenQueued } from "./lib/manager.js";
import { PINNED_KEY, PROFILES_KEY } from "./lib/profiles.js";
import { getSettings } from "./lib/store.js";
import { friendly } from "./friendly.js";
import { canReloadSelf, cardId, checkLine, notAppliedSuffix, plural, popupPageOffer, popupRowErrors, popupSummary, popupUpdates, updateQueue, updateTabHash, waitingForBrowser } from "./ui-logic.js";
import { startTheme } from "./theme.js";
import { pageOptionsUrl } from "./page-button.js";
import { listingAction, listingIdentityChanged } from "./store-listing-state.js";
import { accessReviewOf, accessReviewText, nextHoldEnd, securityReviewOf, securityReviewText } from "./ui-logic.js";

const $ = (id) => document.getElementById(id);
const selfId = chrome.runtime.id;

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

// The rows' Update and Update all (ui-logic popupUpdates): a row updates
// here unless its record needs a host; Update all, and such a row, go to an
// Extensions tab (openUpdateTab).
const updates = popupUpdates({
  install: (key, onStep, onWait) => whenQueued(onWait, () => installUpdate(key, onStep)),
  openTab: openUpdateTab,
  onChange: () => render(),
});

// Keep live progress and the stored failure together, with one accessible note.
function rowNote(v, canRetry = false, shownCheck = null) {
  const live = updates.row(v.key);
  const errors = popupRowErrors(v, live, shownCheck);
  if (!live?.text && !errors.length) return null;
  return h("span", { id: `note-${cardId(v.key)}` },
    live?.text ? h("span", { className: "row-step" }, live.text) : null,
    errors.map((message) => {
      const f = friendly(message, { retry: canRetry ? "Update" : null });
      return h("span", { className: "row-error error" }, f.text,
        f.detail && f.detail !== f.text ? h("span", { className: "detail" }, f.detail) : null);
    }));
}

// A row updating here: the hand-off survives the popup closing (at the
// browser's prompt or a tap elsewhere): the browser keeps the download and the
// lib's sweep and install events resolve its entry; an update cut before its
// hand-off installs nothing, and the row offers it again.
function updateButton(v) {
  const busy = !!(updates.row(v.key) || {}).busy;
  return h("button", {
    className: "row-action primary", "data-ctl": "update", "aria-label": `Update ${titleOf(v)}`,
    // aria-disabled, not disabled, so the button keeps focus while it runs.
    "aria-disabled": String(updates.blocked(v)), "aria-busy": String(busy),
    onclick: () => updates.update(v).catch((e) => showErrors([e.message], "Update failed")),
  }, busy ? "Updating…" : "Update");
}

// A pending self-update the browser has not applied yet: reload Extainium to
// apply its pending update without restarting the browser.
function restartButton(v) {
  const version = v.pendingInstall && v.pendingInstall.version;
  return h("button", {
    className: "row-action primary", "data-ctl": "restart",
    "aria-label": `Restart Extainium to apply ${version || "the update"}`,
    onclick: () => chrome.runtime.reload(),
  }, "Restart");
}

function row(v, action = null) {
  // github: the release tag; cws, updateUrl: the CRX version.
  const latest = v.latest.tag || v.latest.version;
  const pending = waitingForBrowser(v);
  const note = rowNote(v, action?.dataset.ctl === "update");
  if (note && action) action.setAttribute("aria-describedby", note.id);
  return h("li", { "data-key": v.key },
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      h("span", { className: "versions-line" },
        h("span", { className: "visually-hidden" }, "Installed "), v.ext.version,
        h("span", { "aria-hidden": "true" }, " → "), h("span", { className: "visually-hidden" }, ", latest "),
        h("span", { className: "to" }, latest),
        v.sourceLabel ? ` · ${v.sourceLabel}` : null,
        v.state === "not-applied" ? notAppliedSuffix(v, selfId) : pending ? " · waiting for the browser" : null),
      note),
    action);
}

// Needs a look in Extainium: a release that would install as another extension, a
// store or self-hosted record whose server offers no build to this browser, or an
// update held because it asks for more access (its card asks).
function attentionRow(v) {
  const secReview = securityReviewOf(v);
  const review = !secReview ? accessReviewOf(v) : null;
  const why = review ? `${review.tag || review.version}: ${accessReviewText(review)} Review in Extainium.`
    : secReview ? `${secReview.tag || secReview.version || "Update"}: ${securityReviewText(secReview)} Review in Extainium.`
    : v.state === "identity-change"
    ? `${v.record.identityChange.tag || v.record.identityChange.asset} installs as a new extension. Review in Extainium.`
    : v.state === "not-installed"
      ? "Not installed yet. Install it in Extainium."
      : v.state === "no-asset" || v.state === "ambiguous"
        ? "Choose the release file in Extainium."
        : v.state === "unknown"
          ? "Extainium can’t tell whether an update is available. Review in Extainium."
          : v.state === "not-offered"
            ? `${v.source === "cws" ? "The Chrome Web Store" : v.sourceLabel || "Its update server"} offers no build to this browser. Review in Extainium.`
            : null;
  const shownCheck = why ? null : v.record.error;
  return h("li", { "data-key": v.key },
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      h("span", { className: "versions-line attention" }, why || `${friendly(shownCheck).text} Review in Extainium.`),
      rowNote(v, false, shownCheck)));
}

// An entry no other row lists (current or held now) that its row's Update
// left a note or an error on, or whose record keeps an install failure: that
// result, named, without an action.
function resultRow(v) {
  return h("li", { "data-key": v.key },
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      v.ext ? h("span", { className: "versions-line" }, h("span", { className: "visually-hidden" }, "Installed "), v.ext.version) : null,
      rowNote(v)));
}

// The updates listed now, for Update all.
let currentUpdates = [];

// Renders one at a time, so an older render never overwrites a newer one.
let rendering = Promise.resolve();
function render() {
  rendering = rendering.then(renderNow, renderNow);
  return rendering;
}

// Renders again when the soonest minimum-release-age wait ends: the hold
// alarm only refreshes the badge, which writes no storage to wake this page.
let holdTimer = 0;

async function renderNow() {
  const view = await trackedView();
  clearTimeout(holdTimer);
  const holdEnd = nextHoldEnd(view);
  if (holdEnd !== null) holdTimer = setTimeout(render, Math.min(Math.max(holdEnd - Date.now() + 1000, 0), 2 ** 31 - 1));
  const { state, updates: listed, attention, notApplied, results, headline: summary, heldLine } = popupSummary(view, (key) => !!updates.row(key));
  currentUpdates = listed;
  document.body.dataset.state = state;
  // A live region: write only a changed headline, so a check with the same result is not read twice.
  if ($("summary").textContent !== summary) $("summary").textContent = summary;
  $("held").textContent = heldLine;
  $("held").hidden = !heldLine;
  $("emptyHint").hidden = state !== "empty";
  $("check").hidden = state === "empty";
  // Rows are rebuilt: focus goes back to the same control of the same row.
  const active = document.activeElement;
  const focusKey = active && active.dataset && active.dataset.ctl && active.closest("[data-key]")?.dataset.key;
  $("updates").replaceChildren(...listed.map((v) => row(v, updateButton(v))), ...attention.map(attentionRow), ...notApplied.map((v) => row(v, canReloadSelf(v, selfId) ? restartButton(v) : null)), ...results.map(resultRow));
  if (focusKey && !active.isConnected) {
    $("updates").querySelector(`[data-key="${CSS.escape(focusKey)}"] [data-ctl="${CSS.escape(active.dataset.ctl)}"]`)?.focus({ preventScroll: true });
  }
  // Update all from two updates on; with updates it is the primary action. While a
  // row's update runs here it waits: opening the tab closes this popup.
  $("updateAll").hidden = listed.length < 2;
  $("updateAll").setAttribute("aria-disabled", String(updates.allBlocked()));
  // One filled action: Update all with updates listed, else Add this page, else Open Extainium.
  $("addPage").className = listed.length ? "" : "primary";
  // Opening the Add tab closes the popup: it waits like Update all.
  $("addPage").setAttribute("aria-disabled", String(updates.allBlocked()));
  $("open").className = listed.length || !$("addPage").hidden ? "" : "primary";
  const [{ lastCheck }, settings] = await Promise.all([chrome.storage.local.get("lastCheck"), getSettings()]);
  const tracked = state === "current" ? `${plural(view.length, "extension", "extensions")} tracked · ` : "";
  $("lastCheck").textContent = state === "empty" ? "" : tracked + checkLine(lastCheck, view, when, settings.checkIntervalHours);
  $("lastCheck").hidden = !$("lastCheck").textContent;
}

// The quick toggles: the last snapshot loaded, drawn with the filter's text. Typing
// only redraws; what changes the snapshot (the listeners below) loads it again.
let quick = { installed: [], pinned: [], profiles: [] };
const pendingToggles = new Map(); // extension ID -> the state asked for
let quickLoad = null; // the load that runs now
let quickStale = false; // something changed since it started

// Loads one at a time; a change during a load repeats it before anything is drawn.
function refreshQuick() {
  quickStale = true;
  quickLoad ??= loadQuick();
  return quickLoad;
}

async function loadQuick() {
  try {
    let results;
    while (quickStale) {
      quickStale = false;
      results = await Promise.allSettled([installedOverview(), getPinnedExtensions(), getProfiles()]);
    }
    // One part that cannot be read leaves the others usable, and offers nothing old.
    const [installed, pinned, profiles] = results.map((r) => (r.status === "fulfilled" ? r.value : []));
    quick = { installed, pinned, profiles };
    drawProfiles();
    drawQuick();
    showQuickLoadError(results.filter((r) => r.status === "rejected").map((r) => r.reason.message).join("; "));
  } finally {
    quickLoad = null;
  }
}

// Says a load failure once, not again at every refresh over a newer error.
const QUICK_LOAD_FAILED = "Quick toggles could not be loaded";
let quickLoadError = "";
function showQuickLoadError(message) {
  if (message === quickLoadError) return;
  quickLoadError = message;
  if (message) showQuickError(QUICK_LOAD_FAILED, message);
  else clearError(QUICK_LOAD_FAILED);
}

function drawProfiles() {
  const select = $("quickProfile");
  const chosen = select.value; // kept while its profile is being applied
  select.hidden = !quick.profiles.length;
  select.replaceChildren(
    h("option", { value: "" }, "Profile…"),
    ...quick.profiles.map((p) => h("option", { value: p.name }, p.name)),
  );
  select.value = quick.profiles.some((p) => p.name === chosen) ? chosen : "";
}

function drawQuick() {
  const list = $("quickList");
  const q = $("quickFilter").value.trim().toLowerCase();
  const candidates = quick.installed.filter((x) => x.id !== selfId);
  const shown = q
    ? candidates.filter((x) => x.name.toLowerCase().includes(q) || x.id.includes(q)).slice(0, 12)
    : candidates.filter((x) => quick.pinned.includes(x.id));
  // Rows are rebuilt: focus goes back to the same extension's toggle.
  const active = document.activeElement;
  const focusId = list.contains(active) ? active.dataset.id : null;
  list.replaceChildren(...shown.map(quickRow));
  if (focusId) focusToggle(focusId);
}

const focusToggle = (id) => [...$("quickList").children].map((li) => li.lastChild).find((el) => el.dataset.id === id)?.focus({ preventScroll: true });

function quickRow(x) {
  const pending = pendingToggles.has(x.id);
  return h("li", { className: `quick-row${x.enabled ? "" : " is-disabled"}` },
    h("div", { className: "row-text" },
      h("strong", {}, x.name),
      h("span", { className: "versions-line" }, x.version, x.enabled ? null : " · disabled")),
    h("input", {
      type: "checkbox", className: "quick-toggle", "data-id": x.id,
      checked: pending ? pendingToggles.get(x.id) : x.enabled, disabled: pending || !x.mayDisable,
      "aria-label": `${x.enabled ? "Disable" : "Enable"} ${x.name}`,
      onchange: (e) => toggleExtension(x.id, e.target),
    }));
}

async function toggleExtension(id, input) {
  const focused = document.activeElement === input;
  pendingToggles.set(id, input.checked);
  input.disabled = true;
  await quickChange("Toggle failed", () => setExtensionEnabled(id, input.checked));
  pendingToggles.delete(id);
  drawQuick();
  // Disabling it dropped its focus; focus the user moved elsewhere stays there.
  if (focused && document.activeElement === document.body) focusToggle(id);
}

// Runs a change, says why it failed, and loads what it left, also after a failure.
async function quickChange(failed, change) {
  clearError(failed);
  try {
    await change();
  } catch (e) {
    showQuickError(failed, e.message);
  }
  await refreshQuick();
}

$("quickFilter").addEventListener("input", drawQuick);
$("quickProfile").addEventListener("change", async (e) => {
  const select = e.target;
  if (!select.value) return;
  const focused = document.activeElement === select;
  select.disabled = true;
  await quickChange("Profile failed", () => applyProfile(select.value));
  select.value = "";
  select.disabled = false;
  if (focused && document.activeElement === document.body) select.focus({ preventScroll: true });
});

// #error is a persistent alert region; it is empty when there is nothing to say.
let errorTitle = "";
const clearError = (title) => { if (errorTitle === title) showErrors([]); };
// Browser toggle errors aren't update or uninstall errors, even on cancellation.
function showQuickError(title, message) {
  errorTitle = title;
  $("error").replaceChildren(h("strong", {}, title), h("span", {}, message));
}
function showErrors(errors, title = "Check failed") {
  errorTitle = errors.length ? title : "";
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
// after the first update. The keys go to the tab through the lib's
// requestUpdates (session storage, one-time token in the URL), so only this
// click starts a queue; the tab (options.js runUpdateAll) asks for missing
// hosts in its own click, then installs the keys one at a time.
async function openUpdateTab(entries) {
  const token = await requestUpdates(updateQueue(entries, chrome.runtime.id));
  await chrome.tabs.create({ url: chrome.runtime.getURL("options.html") + updateTabHash(token) });
  window.close();
}

$("updateAll").addEventListener("click", () => {
  updates.updateAll(currentUpdates).catch((e) => showErrors([e.message], "Update all failed"));
});

// The page action: on a store listing or a GitHub, GitLab or Codeberg
// repository page, the label listingAction (store-listing-state.js) gives the
// active tab of this window: Open in Extainium for an item tracked from any
// source, Track this extension for an installed untracked one, else Add this
// page. Its click opens Extainium at ?add=<canonical link> (options.js), which
// opens a tracked item's card or previews before anything is tracked; nothing
// is tracked here. activeTab makes the tab's URL visible once the user opened
// this popup. Host access the preview needs is asked for in that tab (Allow
// access), not here: a permission prompt closes the popup. Nothing goes to the
// page: the label lives in this popup only.
async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

const pageOffer = popupPageOffer({
  activeTab,
  listingAction,
  show: (s) => {
    const button = $("addPage");
    button.hidden = !s;
    button.textContent = s ? s.action.label : "";
    $("open").className = currentUpdates.length || s ? "" : "primary";
  },
  openTab: async (url) => {
    await chrome.tabs.create({ url: pageOptionsUrl(url) });
    window.close();
  },
});
const refreshPage = () => pageOffer.refresh().catch((e) => console.error("[Extainium] page action:", e));

$("addPage").addEventListener("click", () => {
  // Opening the tab closes the popup: it waits like Update all.
  if (updates.allBlocked()) return;
  pageOffer.click().catch((e) => showErrors([e.message], "Could not open Extainium"));
});

// Background changes (a check, an install the browser confirmed) show at once;
// a change to what is tracked looks the page up again.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  render();
  if (listingIdentityChanged(changes)) refreshPage();
  if (changes[PINNED_KEY] || changes[PROFILES_KEY]) refreshQuick();
});
// Navigation, another tab or window, and installs change the page's label.
chrome.tabs.onActivated.addListener(refreshPage);
chrome.tabs.onUpdated.addListener((_id, _change, tab) => {
  if (tab.active) refreshPage();
});
chrome.windows.onFocusChanged.addListener(refreshPage);
for (const event of ["onInstalled", "onUninstalled", "onEnabled", "onDisabled"]) {
  chrome.management[event].addListener(refreshPage);
  chrome.management[event].addListener(refreshQuick);
}

startTheme({ observe: false });
render();
refreshQuick();
// The worker writes the tab's badge; through activeTab it now sees the URL too.
activeTab().then((tab) => tab && chrome.runtime.sendMessage({ type: "refresh-tab-badge", tabId: tab.id }))
  .catch((e) => console.error("[Extainium] tab badge:", e));
refreshPage();
