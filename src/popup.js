import { githubListing, pageListing, pageOptionsUrl } from "./web-store.js";
import { installRelease, trackedView } from "./lib/manager.js";
import { friendly } from "./friendly.js";
import { addOrigins, askOrigins, checkLine, plural, popupRowUpdate, popupSummary, popupUpdateAllState, popupUpdateOrigins } from "./ui-logic.js";
import { startTheme } from "./theme.js";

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

// Popup update actions: keys whose install is running and per-key errors.
const updating = new Set();
const updateErrors = new Map();
let updatingAll = false;
let currentUpdates = [];

function updateButton(v) {
  const title = titleOf(v);
  const { busy, blocked } = popupRowUpdate(v.key, updating, updatingAll);
  return h("button", {
    className: `row-action${blocked ? "" : " primary"}`,
    "data-ctl": "update", "aria-label": `Update ${title}`,
    "aria-disabled": String(blocked), "aria-busy": String(busy),
    onclick: () => {
      if (popupRowUpdate(v.key, updating, updatingAll).blocked) return;
      // chrome.permissions.request needs the click's gesture: ask before any await.
      const asked = askOrigins((req) => chrome.permissions.request(req), popupUpdateOrigins([v]), { required: false });
      runUpdates([v], asked, false);
    },
  }, busy ? "Updating…" : "Update");
}

async function runUpdates(entries, asked, all) {
  if (all) updatingAll = true;
  else for (const v of entries) updating.add(v.key);
  for (const v of entries) updateErrors.delete(v.key);
  await render();
  try {
    await asked;
    for (const v of entries) {
      updating.add(v.key);
      await render();
      try {
        await installRelease(v.key);
      } catch (e) {
        updateErrors.set(v.key, friendly(e, { retry: "Update" }));
      } finally {
        updating.delete(v.key);
        await render();
      }
    }
  } catch (e) {
    const first = entries[0];
    if (first) updateErrors.set(first.key, friendly(e, { retry: "Update" }));
  } finally {
    updatingAll = false;
    for (const v of entries) updating.delete(v.key);
    await render();
  }
}

function row(v, action = null) {
  // github: the release tag; cws, updateUrl: the CRX version.
  const latest = v.latest.tag || v.latest.version;
  const pending = v.pendingInstall && (v.pendingInstall.tag === latest || v.pendingInstall.version === latest);
  const error = updateErrors.get(v.key);
  return h("li", {},
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      h("span", { className: "versions-line" },
        h("span", { className: "visually-hidden" }, "Installed "), v.ext.version,
        h("span", { "aria-hidden": "true" }, " → "), h("span", { className: "visually-hidden" }, ", latest "),
        h("span", { className: "to" }, latest),
        v.sourceLabel ? ` · ${v.sourceLabel}` : null,
        v.state === "not-applied" ? " · not applied yet" : pending ? " · waiting for the browser" : null),
      error ? h("span", { className: "row-error error" }, error.text, error.detail && error.detail !== error.text ? h("span", { className: "detail" }, error.detail) : null) : null),
    action);
}

function updateRow(v) {
  return row(v, updateButton(v));
}

// Needs a look in Extainium: a release that would install as another extension, or a
// store or self-hosted record whose server offers no build to this browser.
function attentionRow(v) {
  const why = v.state === "identity-change"
    ? `${v.record.identityChange.tag || v.record.identityChange.asset} installs as a new extension. Review in Extainium.`
    : `${v.source === "cws" ? "The Chrome Web Store" : v.sourceLabel || "Its update server"} offers no build to this browser. Review in Extainium.`;
  return h("li", {},
    avatar(v),
    h("div", { className: "row-text" },
      h("strong", {}, titleOf(v)),
      h("span", { className: "versions-line attention" }, why)));
}

async function render() {
  const view = await trackedView();
  const { state, updates, attention, notApplied, headline: summary } = popupSummary(view);
  currentUpdates = updates;
  document.body.dataset.state = state;
  // A live region: write only a changed headline, so a check with the same result is not read twice.
  if ($("summary").textContent !== summary) $("summary").textContent = summary;
  $("emptyHint").hidden = state !== "empty";
  $("check").hidden = state === "empty";
  const updateAll = $("updateAll");
  const all = popupUpdateAllState(updates, updating, updatingAll);
  updateAll.hidden = all.hidden;
  updateAll.textContent = all.label;
  updateAll.setAttribute("aria-busy", String(all.busy));
  updateAll.setAttribute("aria-disabled", String(all.blocked));
  // With updates to install, Update all is the primary action; Open Extainium stays secondary.
  $("open").className = all.openPrimary ? "primary" : "";
  $("updates").replaceChildren(...updates.map(updateRow), ...attention.map(attentionRow), ...notApplied.map(row));
  const { lastCheck } = await chrome.storage.local.get("lastCheck");
  const tracked = state === "current" ? `${plural(view.length, "extension", "extensions")} tracked · ` : "";
  $("lastCheck").textContent = state === "empty" ? "" : tracked + checkLine(lastCheck, view, when);
  $("lastCheck").hidden = !$("lastCheck").textContent;
}

$("updateAll").addEventListener("click", () => {
  if (!currentUpdates.length || updatingAll || updating.size > 0) return;
  const entries = currentUpdates;
  // chrome.permissions.request needs the click's gesture: ask before any await.
  const asked = askOrigins((req) => chrome.permissions.request(req), popupUpdateOrigins(entries), { required: false });
  runUpdates(entries, asked, true);
});

// #error is a persistent alert region; it is empty when there is nothing to say.
function showErrors(errors) {
  if (!errors.length) return $("error").replaceChildren();
  if (errors.length > 1) {
    return $("error").replaceChildren(
      h("strong", {}, `${errors.length} checks failed. Open Extainium to see which.`));
  }
  const f = friendly(errors[0]);
  $("error").replaceChildren(
    h("strong", {}, "Check failed"), h("span", {}, f.text), h("span", { className: "detail" }, f.detail));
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

startTheme({ observe: false });
render();

// activeTab grants access only when the user opens this popup.
chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (tab?.id !== undefined) chrome.runtime.sendMessage({ type: "refresh-store-badge", tabId: tab.id }).catch(() => {});
  const listing = pageListing(tab?.url);
  if (!listing) return;
  const button = $("addCurrentStore");
  button.textContent = githubListing(tab?.url) ? "Add this repository to Extainium" : "Add this extension to Extainium";
  button.hidden = false;
  button.addEventListener("click", async () => {
    try {
      // The permission prompt needs this click; declined, the form is only filled in.
      const asked = askOrigins((req) => chrome.permissions.request(req), addOrigins(listing), { required: false });
      const granted = await asked;
      await chrome.tabs.create({ url: pageOptionsUrl(listing, { auto: granted }) });
      window.close();
    } catch (e) { showErrors([e.message]); }
  });
}).catch(() => {}); // Some mobile browsers do not expose activeTab here.
