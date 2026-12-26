import {
  VT_ORIGIN, addRepo, applyProfile, canBulkTrack, checkAll, checkRepo, checkVirusTotal, chooseAsset, clearRollbackCache, clearUpdateHistory, confirmIdentityChange, dismissInstallBlocked, environment, fileKeysView, forgetFileKey,
  getPinnedExtensions, getProfiles, getUpdateHistory, handOffState, importBackup, installFile, installRelease, installRollback, installUpdate, installedOverview, linkInstalledToGithub, listRollbackBuilds, previewAdd, refreshBadge,
  removeProfile, removeRepo, saveBackup, saveCurrentProfile, saveEncryptedBackup, setCheckInterval, setExtensionEnabled, setForgeToken, setGithubToken, setPrereleases, setTags, setTemplate, setTrackRolling, setVtApiKey, takeUpdateRequest, togglePinExtension, trackAllUnmanaged, trackInstalled, trackInstalledFile, trackedView,
  whenQueued, setMinReleaseAge, setPaused,
} from "./lib/manager.js";
import { getRepo, getSettings, MAX_TAG_LENGTH, MAX_TAGS_PER_RECORD, normalizeTags } from "./lib/store.js";
import { isPackageAsset, matchAssets } from "./lib/releases.js";
import { isReleaseSource } from "./lib/forges.js";
import { friendly } from "./friendly.js";
import {
  addOrigins, askOrigins, requestOrigins, canReloadSelf, cardId, checkLine, collectTags, extensionHealth, fileInstallStatus, filterAndSortView, hostOf, isConversionError, isFileInstallEvent, listFilter, lookupGate, notAppliedText,
  cardErrors, installLabelFor, runUpdateBatch, plural, popupUpdateOrigins, noPromptText, restartTip, updateTabToken, notesOf, noteSegments, nextHoldEnd, previewAfterLookup,
  isReleasePreview, linkOrigins, previewChoice, previewTitle, sourceLatest,
} from "./ui-logic.js";
import { bindSyncForm } from "./sync-form.js";
import { setTheme, startTheme } from "./theme.js";
import { pageListing } from "./lib/pages.js";
import { PAGE_BUTTON_PERMISSIONS, PAGE_NATIVE_KEY, getPageButtonNative, pageButtonGranted } from "./page-button.js";
import { MCP_SETTINGS_KEY, getMcpSettings, regenerateMcpToken, setMcpSettings, validatePort } from "./lib/mcp-bridge.js";
import { addListEntry, previewList, saveList } from "./lib/manager.js";
import { checkListFileSize, entryLabel, entrySourceLabel } from "./lib/sharelist.js";
import { listImportCounts, listImportOrigins, listImportSession } from "./ui-logic.js";
import { dismissAccessReview, dismissSecurityReview } from "./lib/manager.js";
import { accessReviewOf, accessReviewText, isSecurityReview, resumeInstall, reviewText, rollbackBlocked, rollbackReviewOf, securityReviewOf, securityReviewText } from "./ui-logic.js";
import { storeLinks } from "./ui-logic.js";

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

// Messages never float over the page. Each one shows in the flow, next to what raised it:
// - an inline status line under the control (Add, Install file, Track, token, Backup, Theme);
// - the card's own error line for a card action;
// - the status strip in the sticky header for results that belong to no control
//   (Check all, a removed repo). It pushes the page down rather than covering it.
// Messages stay until the next action in the same place (or Dismiss in the strip): nothing
// covers a control any more, so nothing has to go away on a timer, and a strip that
// collapsed on a timer would move the page under the user's finger.
// #message (status) and #messageAlert (alert) are persistent live regions; inline lines
// and card errors are announced through #announce / #announceAlert.
let stripOrigin = null; // focused when the strip message appeared; Dismiss returns focus there
function showMessage(text, isError = false, detail = "") {
  const on = !!text;
  stripOrigin = on ? document.activeElement : null;
  $("status").classList.toggle("show", on);
  $("status").classList.toggle("is-error", on && isError);
  $("messageClose").hidden = !on;
  $("message").replaceChildren(...(on && !isError ? [text] : []));
  $("messageAlert").replaceChildren(...(on && isError ? [text, detail ? h("span", { className: "detail" }, detail) : ""] : []));
}
$("messageClose").addEventListener("click", () => {
  const back = stripOrigin;
  showMessage("");
  if (back && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
});

// Inline status line: slot is the id of a .inline-status element under the control.
function say(slot, text, isError = false, detail = "") {
  const el = $(slot);
  el.classList.toggle("error", !!text && isError);
  el.replaceChildren(...(text ? [text, isError && detail && detail !== text ? h("span", { className: "detail" }, detail) : ""] : []));
  if (text) announce(text, isError);
}

// The sticky header's height (it grows with the strip) keeps focus scrolling clear of it.
new ResizeObserver(([e]) =>
  document.documentElement.style.setProperty("--appbar-h", `${Math.ceil(e.target.getBoundingClientRect().height)}px`)
).observe(document.querySelector(".appbar"));

// ---- tabs ----
const tabs = [$("tabList"), $("tabInstalled"), $("tabTools")];
function selectTab(tab, focus = false) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !on;
  }
  if (focus) tab.focus();
}
for (const t of tabs) {
  t.addEventListener("click", () => selectTab(t));
  t.addEventListener("keydown", (e) => {
    const i = tabs.indexOf(t);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    selectTab(tabs[(to + tabs.length) % tabs.length], true);
  });
}

const svg = (d) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", d);
  el.append(p);
  return el;
};
const CHEVRON = "M6 9l6 6 6-6";

// Screen-reader announcements for card progress and card errors: cards are
// rebuilt on each render, so their own lines are not live regions.
// Each region empties itself after a while, so browse mode does not find stale text later.
const announceTimers = {};
function announce(text, isError = false) {
  const id = isError ? "announceAlert" : "announce";
  clearTimeout(announceTimers[id]);
  $(id).textContent = text;
  if (text) announceTimers[id] = setTimeout(() => ($(id).textContent = ""), 10000);
}

// A running action marks its button aria-disabled instead of disabled, so the
// button keeps focus; the capture listener swallows clicks on it meanwhile. The same
// holds for a row's checkbox (a click on its label, or Space, reaches it as a click).
const busy = (b) => b && b.getAttribute("aria-disabled") === "true";
const setBusy = (b, on) => (on ? b.setAttribute("aria-disabled", "true") : b.removeAttribute("aria-disabled"));
document.addEventListener("click", (e) => {
  const b = e.target.closest && e.target.closest("button, input");
  if (busy(b)) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);

// The card control that started the running action; render() puts focus back on
// it when the old element is gone (cards are rebuilt on each render).
let focusMemo = null;
function ctlOf(el) {
  const card = el && el.closest && el.closest("[data-key]");
  return card && el.dataset.ctl ? { key: card.dataset.key, ctl: el.dataset.ctl } : null;
}

// Operations run one at a time across Extainium (this page, another page, the
// background check). An action whose operation has to wait says so where its
// result will show, until it runs.
const WAITING = "Waiting for another action…";

// Runs a UI action: marks the button busy, reports its result where it belongs, re-renders.
// where: the id of an inline status line, { card: key } for a card's own error line, or
// omitted for the header strip. A card action's result text goes to the strip (its card
// may be gone, e.g. after Remove). fn(wait) starts its operation synchronously, or, after
// an await, through whenQueued(wait, () => operation(...)), so a wait is shown.
async function act(button, fn, where) {
  if (button) setBusy(button, true);
  focusMemo = ctlOf(button || document.activeElement);
  const inline = typeof where === "string" ? where : null;
  const cardKey = where && where.card;
  if (inline) say(inline, "");
  else if (cardKey) clearCardError(cardKey);
  else showMessage("");
  $("pickerError").replaceChildren();
  if (inline === "fileStatus") watchFileInstall(null);
  const wait = () => {
    if (inline) say(inline, WAITING);
    else if (cardKey) {
      cardStatus.set(cardKey, { busy: true, text: WAITING });
      render();
    } else showMessage(WAITING);
    return () => {
      if (inline) say(inline, "");
      else if (cardKey) {
        cardStatus.delete(cardKey);
        render();
      } else showMessage("");
    };
  };
  try {
    const result = await whenQueued(wait, () => fn(wait));
    // Only a text result is a message; operations such as setPrereleases return their record.
    const msg = typeof result === "string" ? result : null;
    if (msg && inline) say(inline, msg);
    else if (msg) showMessage(msg);
  } catch (e) {
    console.error(e);
    const f = friendly(e);
    // The open sheet is modal: anything outside it is inert. Show the error in the sheet.
    if ($("pickerSection").open) $("pickerError").replaceChildren(f.text, h("span", { className: "detail" }, f.detail));
    else if (inline) say(inline, f.text, true, f.detail);
    else if (cardKey) {
      cardStatus.set(cardKey, { error: f });
      announce(f.text, true);
    } else showMessage(f.text, true, f.detail);
  } finally {
    if (button) setBusy(button, false);
    await render();
    focusMemo = null;
  }
}

const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const formatDate = (iso) => (iso ? dateFormat.format(new Date(iso)) : "");
const formatSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.ceil(n / 1024) + " KB");
// " · <size>", or nothing for a file of unknown size (GitLab's release links have none).
const sizeSuffix = (n) => (Number.isFinite(n) ? ` · ${formatSize(n)}` : "");

const STATE_LABEL = {
  "no-asset": "No asset",
  ambiguous: "Ambiguous asset",
  "not-installed": "Not installed",
  update: "Update available",
  current: "Up to date",
  unknown: "Version unknown",
  "not-offered": "Not offered",
  "identity-change": "New extension ID",
  "not-applied": "Not applied yet",
  paused: "Updates paused",
  waiting: "Update waiting",
};
const extOf = (name) => (name.match(/\.(crx|zip)$/i) || [])[1];

// Per-card progress and errors: key -> { busy, text, error: { text, detail } }.
const cardStatus = new Map();

// Runs an action of one tracked repo; its progress and errors show on the card.
// retry: the label of the button that retries it, named in download errors.
async function cardAct(key, fn, retry) {
  // A held rollback ends with the card's next action, unless that fails.
  const heldRollback = rollbackReviews.get(key);
  rollbackReviews.delete(key);
  focusMemo = ctlOf(document.activeElement);
  const set = (s) => {
    cardStatus.set(key, s);
    if (s.text) announce(s.text);
    render();
  };
  set({ busy: true, text: "Working…" });
  const wait = () => {
    set({ busy: true, text: WAITING });
    return () => set({ busy: true, text: "Working…" });
  };
  try {
    const text = await whenQueued(wait, () => fn((step) => set({ busy: true, text: step })));
    if (text) set({ text });
    else cardStatus.delete(key);
  } catch (e) {
    console.error(e);
    if (heldRollback) rollbackReviews.set(key, heldRollback);
    const error = friendly(e, { retry });
    announce(error.text, true);
    set({ error, checkError: e.checkError });
  }
  await render();
  focusMemo = null;
}

function clearCardError(key) {
  if (cardStatus.has(key) && !cardStatus.get(key).busy) cardStatus.delete(key);
}

// Choices typed or picked on a card, kept across renders: key -> value.
const templateDraft = new Map();
const releaseChoice = new Map();
const uninstallChoice = new Map();
// Remove with uninstall and a signing key needs a second tap: key -> timer.
const removeArmed = new Map();



// ---- asset picker ----

let picker = null; // { key }

function pickerRelease(record) {
  const releases = (record.releases || [])
    .filter((r) => record.includePrereleases || !r.prerelease)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  return releases.find((r) => r.assets.some((a) => isPackageAsset(a.name))) || releases.find((r) => r.assets.length) || null;
}

// The picker is a modal bottom sheet; focus returns to the control that opened it.
// opener: the element focused when the sheet opened; openerMemo finds the same control
// on its rebuilt card when the original element is gone.
let pickerOpener = null;
let openerMemo = null;
function queuePicker(key, opener = document.activeElement) {
  pickerOpener = opener;
  openerMemo = ctlOf(opener);
  picker = { key };
}
function openPicker(key) {
  queuePicker(key);
  return renderPicker();
}
async function renderPicker() {
  const sheet = $("pickerSection");
  sheet.hidden = !picker;
  if (!picker) {
    if (sheet.open) sheet.close();
    return;
  }
  const record = await getRepo(picker.key);
  const release = pickerRelease(record);
  const title = record.source === "customUrl" ? new URL(record.url).host : record.path || `${record.owner}/${record.repo}`;
  $("pickerTitle").textContent = `Choose asset · ${title}`;
  if (!release) {
    $("pickerRelease").textContent = "No release with assets found.";
    $("pickerAssets").replaceChildren();
    if (!sheet.open) sheet.showModal();
    return;
  }
  $("pickerRelease").textContent = `Release ${release.tag} · ${formatDate(release.publishedAt)}. Later releases use the same file name template.`;
  const assets = [...release.assets].sort((a, b) => isPackageAsset(b.name) - isPackageAsset(a.name));
  const visible = $("pickerAll").checked ? assets : assets.filter((a) => isPackageAsset(a.name));
  $("pickerAll").parentElement.querySelector("span").textContent = `Show all assets (${assets.length})`;
  $("pickerAssets").replaceChildren(
    ...visible.map((a) =>
      h("button", {
        className: "asset",
        onclick: (e) => act(e.currentTarget, async () => {
          await chooseAsset(picker.key, a.name, release.tag);
          picker = null;
        }),
      }, h("span", { className: "name" }, extOf(a.name) ? h("span", { className: "kind" }, extOf(a.name)) : null, a.name),
        Number.isFinite(a.size) ? h("span", { className: "muted" }, formatSize(a.size)) : null)
    ),
    ...(visible.length ? [] : [h("p", { className: "hint" }, "No .crx or .zip assets in this release.")])
  );
  if (!sheet.open) {
    $("pickerError").replaceChildren();
    sheet.showModal();
  }
}

$("pickerAll").addEventListener("change", renderPicker);
$("pickerCancel").addEventListener("click", () => {
  picker = null;
  renderPicker();
});
$("pickerSection").addEventListener("close", () => {
  picker = null;
  $("pickerSection").hidden = true;
  // A chosen asset can remove the opener (Choose asset is primary only without a template):
  // then the card's install button, else its More.
  const card = openerMemo && $("list").querySelector(`[data-key="${CSS.escape(openerMemo.key)}"]`);
  const again = card && (card.querySelector(`[data-ctl="${CSS.escape(openerMemo.ctl)}"]`) || card.querySelector('[data-ctl="install"], [data-ctl="more"]'));
  const target = pickerOpener && pickerOpener.isConnected ? pickerOpener : again;
  if (target) target.focus();
  pickerOpener = null;
  openerMemo = null;
});
$("pickerSection").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) $("pickerSection").close(); // tap on the backdrop
});

// ---- tracked list ----

const openDetails = new Set();
// Cards whose "What's new" is open; kept across renders like openDetails.
const openNotes = new Set();
// The list section shown ("all" or a listGroups id); kept across renders, back
// to "all" when its section empties or showCard needs a card.
const sections = listFilter();

const extIcon = (ext) => (ext && ext.icons && ext.icons.length ? [...ext.icons].sort((a, b) => b.size - a.size)[0].url : null);

// GitHub cards show the owner's picture with the extension icon as a corner badge; store and
// self-hosted cards have no owner picture, so the extension's own icon is the main image.
function avatar(v) {
  const { record, ext } = v;
  if ((v.source || "github") !== "github") {
    const icon = extIcon(ext);
    const initial = h("span", { className: "fallback", hidden: !!icon, "aria-hidden": "true" }, (v.title || "?").slice(0, 1));
    const img = icon ? h("img", { className: "owner", alt: "", width: 48, height: 48, src: icon, onerror: () => { img.hidden = true; initial.hidden = false; } }) : null;
    return h("div", { className: "avatar" }, img, initial);
  }
  const initial = h("span", { className: "fallback", hidden: true, "aria-hidden": "true" }, record.owner.slice(0, 1));
  const img = h("img", {
    className: "owner", alt: "", width: 48, height: 48, loading: "lazy", decoding: "async",
    src: `https://github.com/${encodeURIComponent(record.owner)}.png?size=96`,
    onerror: () => { img.hidden = true; initial.hidden = false; },
  });
  const icon = ext && ext.icons && ext.icons.length
    ? [...ext.icons].sort((a, b) => b.size - a.size)[0].url
    : null;
  return h("div", { className: "avatar" }, img, initial,
    icon ? h("img", { className: "ext", alt: "", width: 24, height: 24, src: icon, onerror: (e) => e.target.remove() }) : null);
}

// The identity-change notice: the release installs under another extension ID.
function identityNotice(key, change, title) {
  return h("div", { className: "notice" },
    h("p", {}, h("strong", {}, `${change.tag || change.asset} installs as a separate extension.`),
      " Its settings and data will not carry over from the installed one."),
    h("dl", { className: "facts" },
      h("dt", {}, "Current ID"), h("dd", {}, change.from),
      h("dt", {}, "New ID"), h("dd", {}, change.to),
      h("dt", {}, "Asset"), h("dd", {}, change.asset)),
    h("p", { className: "hint" }, change.tag === null
      ? "To update the current extension, choose a file signed with its original key."
      : "To keep the current extension, turn off pre-releases or choose another asset under More."),
    h("div", { className: "card-actions" },
      h("button", { "data-ctl": "identity", "aria-label": `Use the new ID for ${title}`, onclick: () => cardAct(key, async () => { await confirmIdentityChange(key); }) }, "Use the new ID")));
}

// The update of v asks for more access than the installed extension holds
// (review: ui-logic accessReviewOf): what is new, and Install anyway (hands off
// that build, agreeing to exactly this access; more asks again) or Not now.
// Also for a rollback (rollbackReviewOf), whose cached build needs no host.
// The hint says only what upstream Chromium's source supports (see DESIGN.md):
// the prompt shows permission warnings, Add grants the requested access before
// the update registers, withheld sites and file access stay as the user set
// them, and a disabled extension stays disabled.
function accessNotice(v, review, title, needs) {
  const { key } = v;
  return h("div", { className: "notice" },
    h("p", {}, h("strong", {}, `${title} ${review.version} asks for more access than ${review.fromVersion}.`), " ", accessReviewText(review)),
    h("p", { className: "hint" }, "Install anyway opens the browser's Add extension prompt. It shows the browser's own warnings, which leave out permissions that have none (such as storage). In upstream Chromium, Add grants this version's access, except sites you withheld and file access you have not allowed, and an extension that was off stays off."),
    h("div", { className: "card-actions" },
      h("button", { "data-ctl": "access-install", "aria-label": `Install ${title} ${review.version} anyway`, onclick: () => installReviewed(v, review, needs) }, "Install anyway"),
      h("button", { "data-ctl": "access-dismiss", "aria-label": `Not now for ${title}`, onclick: (e) => dismissReview(key, review, e) }, "Not now")));
}

// The scan of the build v's card asks about needs a confirmation (review:
// ui-logic securityReviewOf): what it found, and Install anyway, which counts
// for that one CRX, or Cancel.
function securityNotice(v, review, title, needs) {
  const { key } = v;
  return h("div", { className: "notice" },
    h("p", {}, h("strong", {}, `Check ${title} ${review.version} before you install it.`), ` ${securityReviewText(review)}`),
    review.findings.length ? h("ul", { className: "security-findings" }, review.findings.map((f) => h("li", {}, `[${f.severity}] ${f.message} (${f.file})`))) : null,
    review.acceptedAccess ? h("p", {}, `You already agreed to its new access. ${accessReviewText(review.acceptedAccess)}`) : null,
    h("div", { className: "card-actions" },
      h("button", { "data-ctl": "security-accept", "aria-label": `Install ${title} ${review.version} anyway despite security risk`, onclick: () => installReviewed(v, review, needs) }, "Install anyway"),
      h("button", { "data-ctl": "security-cancel", "aria-label": `Cancel install of ${title}`, onclick: (e) => dismissReview(key, review, e) }, "Cancel")));
}

// Install anyway on review, shown on v's card. A cached build needs no host.
function installReviewed(v, review, needs) {
  const asked = requestOrigins(review.rollbackId ? [] : needs, false);
  cardAct(v.key, async (progress) => {
    await asked;
    return holdReview(v.key, await resumeInstall(v, review, progress, { installRelease, installRollback }));
  }, "Install anyway");
}

function dismissReview(key, review, e) {
  act(e.currentTarget, async () => {
    if (review.rollbackId) rollbackReviews.delete(key);
    else await (isSecurityReview(review) ? dismissSecurityReview : dismissAccessReview)(key);
  }, { card: key });
}

// Install handed to the browser and not confirmed yet: still downloading, or
// after its prompt not applied yet (the lib cannot tell an accepted prompt
// whose update Chromium delays from a cancelled one); on desktop, when no
// prompt held the download (noPrompt), it says which setting to check if no
// prompt appeared; the entry stays until
// the browser's evidence resolves it or a browser start ends it. On desktop
// a Not applied yet line has a tip on applying it now (restartTip).
function pendingLine(v, title) {
  const pending = v.pendingInstall;
  if (pending.promptAt === null) {
    return h("p", { className: "card-status" }, h("span", { className: "spinner", "aria-hidden": "true" }),
      `Waiting for the browser to confirm ${pending.version}…`);
  }
  const tip = restartTip(env.platform, !pending.noPrompt);
  return [
    h("p", { className: "card-status" }, pending.noPrompt ? noPromptText(pending.version) : notAppliedText(title, pending.version)),
    tip ? h("p", { className: "hint" }, tip) : null,
    canReloadSelf(v, chrome.runtime.id)
      ? h("div", { className: "card-actions" },
          h("button", {
            className: "primary", "data-ctl": "restart",
            "aria-label": `Restart Extainium to apply ${pending.version}`,
            onclick: () => chrome.runtime.reload(),
          }, "Restart Extainium"))
      : null,
  ];
}

// "What's new": the release notes of the offered update (ui-logic notesOf),
// collapsed, as plain text; http(s) URLs become links (noteSegments). The
// notes are the author's text: never parsed or inserted as HTML.
function whatsNew(v, title) {
  const notes = notesOf(v);
  if (!notes) return null;
  const { key, latest } = v;
  return h("details", {
    className: "release-notes", open: openNotes.has(key),
    ontoggle: (e) => (e.target.open ? openNotes.add(key) : openNotes.delete(key)),
  },
  h("summary", { "data-ctl": "whats-new", "aria-label": `What's new in ${title} ${latest.tag}` }, h("span", {}, `What's new in ${latest.tag}`), svg(CHEVRON)),
  h("p", { className: "notes-text" }, noteSegments(notes).map((s) => (s.href
    ? h("a", { href: s.href, target: "_blank", rel: "noopener noreferrer" }, s.text)
    : s.text))));
}

// The card's line for Pause updates and the minimum release age (v.hold).
function holdLine(v) {
  const { record, latest, state } = v;
  const version = latest && (latest.tag || latest.version);
  if (state === "waiting") {
    const when = new Date(v.hold.until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    return h("p", { className: "card-status hold" }, `Waiting: ${version} is offered from ${when}. Files & settings sets how long new versions wait.`);
  }
  if (state === "paused") return h("p", { className: "card-status hold" }, `Updates paused: ${version} is not offered. Turn off Pause updates under More to update.`);
  if (record.paused) return h("p", { className: "card-status hold" }, "Updates paused: a new version will not be offered. Turn it off under More.");
  return null;
}

// Pause updates (under More): the record is still checked, its updates are not offered.
const pauseSwitch = (key, record) => h("label", { className: "switch" },
  h("input", { type: "checkbox", "data-ctl": "pause", checked: !!record.paused, onchange: (e) => act(null, () => setPaused(key, e.target.checked), { card: key }) }),
  h("span", {}, "Pause updates"));

// An error with its raw message as a small secondary line.
const errorLine = (className, { text, detail }) =>
  h("p", { className: `error ${className}` }, text, detail && detail !== text ? h("span", { className: "detail" }, detail) : null);

// The Latest tile's value for a store or update-URL source (sourceLatest's result);
// unknown: the note while nothing is known yet.
const sourceLatestDd = (shown, unknown) => shown && !shown.note
  ? h("dd", {}, shown.version, shown.size ? h("span", { className: "sub" }, formatSize(shown.size)) : null)
  : h("dd", {}, "—", h("span", { className: "sub" }, shown ? shown.note : unknown));

const checkedAt = (record) => (record.checkedAt ? new Date(record.checkedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never");

let vtKeyConfigured = false;

function securitySection(rep, key, title) {
  if (!rep) return null;
  const tone = rep.riskLevel === "critical" || rep.riskLevel === "high" ? "err" : rep.riskLevel === "low" && rep.coverage ? "ok" : "warn";
  const { coverage } = rep;
  const omissions = coverage && [
    coverage.oversized && `${coverage.oversized} too large`,
    coverage.overLimit && `${coverage.overLimit} beyond the file limit`,
    coverage.failed && `${coverage.failed} unreadable`,
  ].filter(Boolean);
  const assessment = !coverage ? "coverage unknown" : rep.riskLevel === "incomplete" ? "incomplete" : `${rep.riskLevel} risk`;
  // The line below the badge already counts the skipped files.
  const found = rep.findings.filter((f) => f.category !== "coverage");
  const topFindings = found.slice(0, 6);
  const vtText = rep.vt && rep.vt.enabled
    ? (rep.vt.found ? `VirusTotal: ${rep.vt.malicious} malicious, ${rep.vt.suspicious} suspicious` : "VirusTotal: hash not seen yet")
    : null;
  return h("div", { className: "security-scan" },
    h("p", { className: `security-badge ${tone}` },
      `${key ? "Security scan" : `Scan of ${title}`}: ${assessment} (${plural(found.length, "finding", "findings")}, ${(rep.externalDomains || []).length} external domains)`),
    omissions?.length ? h("p", { className: "hint warn" },
      `Checked ${plural(rep.jsFileCount, "JavaScript file", "JavaScript files")}. Skipped: ${omissions.join(", ")}.`) : null,
    rep.diff && rep.diff.riskIncreased ? h("p", { className: "hint warn" }, "Risk level increased compared to the previously installed build.") : null,
    topFindings.length ? h("ul", { className: "security-findings" }, topFindings.map((f) => h("li", {}, `[${f.severity}] ${f.message}`))) : null,
    vtText ? h("p", { className: "meta" }, vtText) : null,
    key && vtKeyConfigured
      ? h("div", { className: "card-actions" },
          h("button", {
            "data-ctl": "vt-check",
            "aria-label": `Check VirusTotal hash for ${title}`,
            onclick: (e) => {
              const asked = requestOrigins([VT_ORIGIN], true);
              act(e.currentTarget, async () => {
                await asked;
                await checkVirusTotal(key, rep.sha256);
              }, { card: key });
            },
          }, "Check VirusTotal"))
      : null);
}

function card(v) {
  const { key, record, latest, ext, state, pendingInstall } = v;
  const status = cardStatus.get(key) || {};
  // github, gitlab, forgejo: a release asset with a template; cws, updateUrl: one CRX per version, no asset controls.
  const github = (v.source || "github") === "github";
  const releases = isReleaseSource(v.source);
  const title = ext ? ext.name : github ? record.repo : v.title;
  const name = v.repoName || title;
  const needs = v.needsOrigins || [];
  const titleId = `title-${key}`;
  const identity = state === "identity-change";
  const link = releases ? null : storeLinks(v);
  // An update held for a review: its notice holds the install actions.
  // Also on a held-back card for a release picked under More, and for a release
  // other than an installable latest (accessReviewOf and securityReviewOf decide).
  const review = !identity ? rollbackReviewOf(v, rollbackReviews.get(key), rollbackByRepo.get(key) || []) || securityReviewOf(v) || accessReviewOf(v) : null;
  const installLabel = installLabelFor(v, review);
  // A migration that could not convert the pattern asks for the asset again: a
  // to-do on the "No asset" card, not a failed check. Once a template is set it is stale.
  const converted = isConversionError(record.error);
  const { check: checkError, install, live } = cardErrors(record, status);
  const installError = install ? friendly(install, { retry: installLabel }) : null;
  const failed = !!checkError;

  const installed = ext
    ? h("dd", {}, ext.version, ext.enabled ? null : h("span", { className: "sub" }, "disabled"))
    : h("dd", {}, record.extensionId ? "Not installed" : "Not linked yet");
  const latestDd = !releases
    ? sourceLatestDd(sourceLatest(latest, record.unavailable), record.checkedAt ? "No version found" : "Not checked yet")
    : latest
    ? h("dd", {}, latest.tag,
        h("span", { className: "sub" },
          formatDate(latest.release.publishedAt), latest.release.prerelease ? " · pre-release" : "", " · ",
          h("a", { className: "notes", href: latest.release.htmlUrl, target: "_blank", rel: "noopener", "data-ctl": "notes", "aria-label": `notes for ${title} ${latest.tag}` }, "notes")))
    : h("dd", {}, "—", h("span", { className: "sub" },
        !record.releases ? "No release data yet" : record.template ? "No release matches the template" : "No asset chosen"));

  const templateInput = h("input", {
    type: "text", id: `template-${key}`, name: "template", "data-ctl": "template", defaultValue: record.template || "",
    placeholder: "name-{version}.zip", spellcheck: false, autocapitalize: "off", autocomplete: "off", "aria-describedby": `template-hint-${key}`,
    oninput: (e) => templateDraft.set(key, e.target.value),
  });
  // Typed text survives renders, also when the lib rejects the template.
  if (templateDraft.has(key)) templateInput.value = templateDraft.get(key);

  // Check (and Allow access) first ask for the hosts the record still needs, in the click
  // itself; declined, the check still runs and its error says what is needed now.
  const check = (e) => {
    const asked = requestOrigins(needs, false);
    act(e.currentTarget, async () => {
      await asked;
      await checkRepo(key).then(refreshBadge).catch((err) => {
        // checkRepo stores the error on the record, so the card's check-error line shows it.
        announce(friendly(err, { retry: "Check" }).text, true);
      });
    }, { card: key });
  };
  const checkButton = h("button", { "data-ctl": "check", "aria-label": `Check ${title}`, onclick: check }, "Check");
  const summary = h("summary", { "data-ctl": "more", "aria-label": `More for ${title}` }, h("span", {}, "More"), svg(CHEVRON));
  const detailsProps = {
    open: openDetails.has(key),
    ontoggle: (e) => (e.target.open ? openDetails.add(key) : openDetails.delete(key)),
  };

  const details = !releases
    ? h("details", detailsProps, summary,
        h("div", { className: "more" },
          h("div", { className: "card-actions" }, checkButton),
          pauseSwitch(key, record),
          tagsForm(key, record, title),
          rollbackControls(v, title),
          h("dl", { className: "facts" },
            h("dt", {}, "Source"), h("dd", {}, v.sourceLabel),
            h("dt", {}, "Extension ID"), h("dd", {}, record.extensionId || record.id || "unknown"),
            link.updateUrl ? [h("dt", {}, "Update URL"), h("dd", {}, link.updateUrl)] : null,
            h("dt", {}, "Checked"), h("dd", {}, checkedAt(record))),
          removeControls(key, record, false, name, title)))
    : h("details", detailsProps, summary,
    h("div", { className: "more" },
      h("div", { className: "card-actions" },
        h("button", { "data-ctl": "choose", "aria-label": `Choose asset for ${title}`, onclick: () => openPicker(key) }, "Choose asset"),
        checkButton),
      h("form", {
        onsubmit: (e) => {
          e.preventDefault();
          // Errors (e.g. an invalid template) show on this card.
          const template = e.target.elements.template.value.trim();
          cardAct(key, async () => {
            await setTemplate(key, template);
            templateDraft.delete(key);
          });
        },
      },
        h("label", { className: "group-label", htmlFor: `template-${key}` }, "Asset file name template"),
        h("div", { className: "field" },
          templateInput,
          h("button", { "data-ctl": "save", "aria-label": `Save template for ${title}` }, "Save")),
        h("p", { className: "hint field-hint", id: `template-hint-${key}` }, "Use {version} for the version and * for any text.")),
      h("label", { className: "switch" },
        h("input", { type: "checkbox", "data-ctl": "pre", checked: record.includePrereleases, onchange: (e) => act(null, () => setPrereleases(key, e.target.checked), { card: key }) }),
        h("span", {}, "Include pre-releases")),
      h("label", { className: "switch" },
        h("input", { type: "checkbox", "data-ctl": "rolling", checked: !!record.trackRolling, onchange: (e) => act(null, () => setTrackRolling(key, e.target.checked), { card: key }) }),
        h("span", {}, "Track rolling tags (detect re-published builds)")),
      pauseSwitch(key, record),
      tagsForm(key, record, title),
      identity ? null : olderReleases(key, record, title),
      identity ? null : rollbackControls(v, title),
      h("dl", { className: "facts" },
        github ? null : [h("dt", {}, "Source"), h("dd", {}, v.sourceLabel)],
        h("dt", {}, "Extension ID"), h("dd", {}, record.extensionId || "unknown"),
        h("dt", {}, "Signing"), h("dd", {}, v.hasKey ? "own key (zip assets)" : "author's key (crx assets)"),
        latest && latest.asset ? [h("dt", {}, "Asset"), h("dd", {}, latest.asset.name)] : null,
        h("dt", {}, "Checked"), h("dd", {}, checkedAt(record))),
      removeControls(key, record, v.hasKey, name, title)));

  // id: the Installed tab's "Tracked" link targets the card.
  return h("article", { className: `card state-${state}${status.busy ? " busy" : ""}`, id: cardId(key), tabIndex: -1, "data-key": key, "aria-busy": String(!!status.busy), "aria-labelledby": titleId },
    h("div", { className: "card-head" },
      avatar(v),
      h("div", { className: "title" },
        h("h3", { id: titleId }, title),
        h("p", { className: "source-line" },
          h("span", { className: "source" }, v.sourceLabel || "GitHub"),
          h("a", { href: github ? `https://github.com/${name}` : v.sourceUrl, target: "_blank", rel: "noopener", "data-ctl": "repo",
            "aria-label": releases ? null : `${link.label} of ${title}` }, releases ? name : link.label)),
        h("span", { className: `state ${state}${failed ? " failed" : ""}` }, failed ? "Error" : STATE_LABEL[state]))),
    cardBadges(v),
    h("dl", { className: "versions" },
      h("div", { className: "installed" }, h("dt", {}, "Installed"), installed),
      h("div", { className: "latest" }, h("dt", {}, "Latest"), latestDd)),
    holdLine(v),
    whatsNew(v, title),
    securitySection(v.securityReport, key, title),
    state === "ambiguous"
      ? h("div", { className: "candidates" }, h("p", { className: "meta" }, "Several assets match. Pick the one to install:"),
          latest.candidates.map((a) => h("button", { className: "asset", "data-ctl": `asset-${a.name}`, onclick: (e) => act(e.currentTarget, () => chooseAsset(key, a.name, latest.tag), { card: key }) },
            h("span", { className: "name" }, extOf(a.name) ? h("span", { className: "kind" }, extOf(a.name)) : null, a.name),
            Number.isFinite(a.size) ? h("span", { className: "muted" }, formatSize(a.size)) : null)))
      : null,
    converted && !record.template ? h("p", { className: "notice" }, record.error) : null,
    identity ? identityNotice(key, record.identityChange, title) : null,
    needs.length
      ? h("div", { className: "notice" },
          h("p", {}, `Extainium needs access to ${needs.map(hostOf).join(", ")} to check ${title} for updates.`),
          h("div", { className: "card-actions" },
            h("button", { "data-ctl": "grant", "aria-label": `Allow access for ${title}`, onclick: check }, "Allow access")))
      : null,
    checkError ? errorLine("check-error", friendly(checkError, { retry: "Check" })) : null,
    installError ? errorLine("install-error", installError) : null,
    status.text ? h("p", { className: "card-status" }, status.busy ? h("span", { className: "spinner", "aria-hidden": "true" }) : null, status.text) : null,
    !status.busy && !status.text && pendingInstall ? pendingLine(v, title) : null,
    live ? errorLine("card-error", live) : null,
    review && !status.busy ? (isSecurityReview(review) ? securityNotice : accessNotice)(v, review, title, needs) : null,
    (releases && !record.template) || installLabel
      ? h("div", { className: "card-actions" },
          releases && !record.template ? h("button", { className: "primary", "data-ctl": "choose-main", "aria-label": `Choose asset for ${title}`, onclick: () => openPicker(key) }, "Choose asset") : null,
          installLabel
            ? h("button", {
                className: state === "update" || state === "not-installed" ? "primary" : "",
                "data-ctl": "install", "aria-label": `${installLabel} ${title}`,
                // The card then shows the pending install until the browser confirms it.
                onclick: () => {
                  const asked = requestOrigins(needs, false);
                  cardAct(key, async (progress) => {
                    await asked;
                    return holdReview(key, await installRelease(key, undefined, progress));
                  }, installLabel);
                },
              }, installLabel)
            : null)
      : null,
    details);
}

function tagsForm(key, record, title) {
  const current = Array.isArray(record.tags) ? record.tags.join(", ") : "";
  return h("form", {
    onsubmit: (e) => {
      e.preventDefault();
      const input = e.target.elements.tags;
      const raw = input.value.split(",");
      try {
        normalizeTags(raw);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        input.setCustomValidity(error.message);
        input.reportValidity();
        return;
      }
      cardAct(key, async () => { await setTags(key, raw); });
    },
  },
    h("label", { className: "group-label", htmlFor: `tags-${key}` }, `Tags (comma-separated, up to ${MAX_TAGS_PER_RECORD} tags, ${MAX_TAG_LENGTH} characters each)`),
    h("div", { className: "field" },
      h("input", {
        type: "text", id: `tags-${key}`, name: "tags", "data-ctl": "tags",
        oninput: (e) => e.target.setCustomValidity(""),
        value: current, placeholder: "privacy, dev, media", autocapitalize: "off", autocomplete: "off", spellcheck: "false",
      }),
      h("button", { "data-ctl": "save-tags", "aria-label": `Save tags for ${title}` }, "Save")));
}

function cardBadges(v) {
  const health = extensionHealth(v);
  const tags = Array.isArray(v.tags) ? v.tags : [];
  if (!health.length && !tags.length) return null;
  return h("div", { className: "tag-row" },
    ...health.map((b) => h("span", { className: `health-badge ${b.tone}` }, b.label)),
    ...tags.map((t) => h("span", { className: "tag-chip" }, `#${t}`)));
}

const rollbackByRepo = new Map();
const rollbackChoice = new Map();
// Rollbacks held for a review: key -> installRollback's accessReview or
// securityReview, which names the cached build. Only while this page is open;
// the record's own reviews are about the source's builds.
const rollbackReviews = new Map();

// res: an install's result. One stopped for a review is announced; the card's
// notice shows it. Returns null, cardAct's empty status.
function holdReview(key, res) {
  const review = res.securityReview || res.accessReview;
  if (!review) return null;
  if (review.rollbackId) rollbackReviews.set(key, review);
  announce(reviewText(review));
  return null;
}

function rollbackControls(v, title) {
  const { key } = v;
  const builds = rollbackByRepo.get(key);
  if (!builds || !builds.length) return null;
  const options = builds.map((b) => h("option", { value: b.id },
    `${b.version || b.tag || "cached"}${b.tag && b.tag !== b.version ? ` (${b.tag})` : ""} · ${formatDate(b.cachedAt)}${Number.isFinite(b.size) ? ` · ${formatSize(b.size)}` : ""}`));
  const select = h("select", { id: `rollback-${key}`, "data-ctl": "rollback", "aria-describedby": `rollback-hint-${key}`,
    onchange: () => {
      rollbackChoice.set(key, select.value);
      announce(explain());
    } }, options);
  if (options.some((o) => o.value === rollbackChoice.get(key))) select.value = rollbackChoice.get(key);
  const button = h("button", {
    "data-ctl": "rollback-install", "aria-label": `Roll back ${title} to selected cached build`,
    onclick: () => cardAct(key, async (progress) => holdReview(key, await installRollback(key, select.value, progress)), "Roll back"),
  }, "Roll back");
  const hint = h("p", { className: "hint field-hint", id: `rollback-hint-${key}` });
  // A build the browser would refuse has its reason in place of the button.
  const explain = () => {
    const why = rollbackBlocked(v, builds.find((b) => b.id === select.value), chrome.runtime.id) || "";
    hint.textContent = why;
    hint.hidden = !why;
    button.hidden = !!why;
    return why;
  };
  explain();
  return h("div", {},
    h("label", { className: "group-label", htmlFor: `rollback-${key}` }, "Roll back to a cached CRX"),
    h("div", { className: "field" }, select, button),
    hint);
}

function olderReleases(key, record, title) {
  if (!record.template || !record.releases) return null;
  const options = record.releases
    .filter((r) => matchAssets(r, record.template).length === 1)
    .map((r) => h("option", { value: r.tag }, `${r.tag}${r.prerelease ? " (pre)" : ""} · ${formatDate(r.publishedAt)}`));
  if (!options.length) return null;
  const select = h("select", { id: `release-${key}`, "data-ctl": "release", onchange: () => releaseChoice.set(key, select.value) }, options);
  // The choice survives renders while that release is still listed.
  if (options.some((o) => o.value === releaseChoice.get(key))) select.value = releaseChoice.get(key);
  return h("div", {},
    h("label", { className: "group-label", htmlFor: `release-${key}` }, "Install a specific release"),
    h("div", { className: "field" }, select,
      h("button", {
        "data-ctl": "release-install", "aria-label": `Install selected release of ${title}`,
        onclick: () => cardAct(key, async (progress) => holdReview(key, await installRelease(key, select.value, progress)), "Install"),
      }, "Install")));
}

// What Remove does, for the current state of the uninstall switch.
function removeText(uninstall, hasKey) {
  if (uninstall) {
    return hasKey
      ? "Remove uninstalls the extension. Its signing key is deleted once no install waiting at the browser prompt uses it, within about 2 minutes. Installing it again later gives it a new ID and none of its data."
      : "Remove uninstalls the extension and stops tracking it.";
  }
  return hasKey
    ? "Remove stops tracking. The extension stays installed, and its signing key is kept: adding the repo again installs updates under the same ID, and exports still include the key."
    : "Remove stops tracking. The extension stays installed.";
}

const ARM_MS = 6000;
function disarm(key) {
  clearTimeout(removeArmed.get(key));
  removeArmed.delete(key);
}

function removeControls(key, record, hasKey, name, title) {
  const id = `remove-hint-${key}`;
  const canUninstall = !!(record.extensionId || record.id);
  const checked = canUninstall && !!uninstallChoice.get(key);
  const hint = h("p", { className: "hint", id }, removeText(checked, hasKey));
  const label = () => (removeArmed.has(key) ? "Tap again to delete the key" : uninstall.checked ? "Remove and uninstall" : "Remove");
  const sync = () => {
    button.textContent = label();
    button.setAttribute("aria-label", `${label()}, ${title}`);
    hint.textContent = removeText(uninstall.checked, hasKey);
  };
  const uninstall = h("input", {
    type: "checkbox", "data-ctl": "uninstall", checked, "aria-describedby": id,
    onchange: () => {
      uninstallChoice.set(key, uninstall.checked);
      disarm(key);
      sync();
    },
  });
  const button = h("button", {
    className: "danger", "data-ctl": "remove", "aria-describedby": id,
    onclick: (e) => {
      if (uninstall.checked && hasKey && !removeArmed.has(key)) {
        // Deleting the key cannot be undone: a second tap confirms. A confirm()
        // would use up the user gesture chrome.management.uninstall needs.
        removeArmed.set(key, setTimeout(() => {
          removeArmed.delete(key);
          if (button.isConnected) sync();
        }, ARM_MS));
        sync();
        announce("Tap again to delete the key.");
        return;
      }
      disarm(key);
      announce(""); // drop "Tap again to delete the key." once the second tap is in
      act(e.currentTarget, async () => {
        // With uninstall, the browser's own dialog confirms.
        if (!uninstall.checked && !confirm(`Remove ${name}?\n\n${removeText(false, hasKey)}`)) return;
        await removeRepo(key, uninstall.checked);
        uninstallChoice.delete(key);
        return `Removed ${name}.`;
      }, { card: key });
    },
  });
  sync();
  return h("div", { className: "remove" },
    h("div", { className: "remove-row" },
      canUninstall ? h("label", { className: "switch" }, uninstall, h("span", {}, "Also uninstall the extension")) : h("span"),
      button),
    hint);
}

// ---- Installed tab ----
// Every installed extension, grouped by kind, each row with one action: Track (store or own
// update server), Link repo (no update source), a link to its card (tracked), or
// none (provided by the browser).

let env = { platform: "android", installNeedsFlag: false }; // replaced by environment() at start
const installedStatus = new Map(); // extension id -> { busy, text, error }
const linkOpen = new Set(); // ids whose Link repo form is open
const linkDraft = new Map(); // id -> typed text, kept across renders

const GROUPS = [
  ["cws", "Chrome Web Store"],
  ["selfUpdating", "Updated from their own server"],
  ["unmanaged", "No update source"],
  ["tracked", "Tracked by Extainium"],
  ["browser", "Provided by the browser"],
];
// Group hints only where they add a fact the rows do not show.
function groupHint(kind) {
  const selfUpdates = env.platform !== "desktop";
  if (kind === "cws" || kind === "selfUpdating") {
    return selfUpdates
      ? "The browser updates these itself. Track one to see its updates in Extainium too."
      : "This browser does not update these. Track one to get its updates.";
  }
  if (kind === "unmanaged") return "Link the repository that publishes one to get its updates.";
  if (kind === "browser") return "Installed by the browser or by policy. Extainium cannot update them.";
  return null;
}
const BROWSER_SOURCE = { admin: "Installed by policy", sideload: "Installed by another program" };

function installedSource(x, tracked) {
  if (x.kind === "tracked") return (tracked && tracked.sourceLabel) || "Tracked";
  if (x.kind === "cws") return "Chrome Web Store";
  if (x.kind === "selfUpdating") return x.updateHost || "Own update server";
  if (x.kind === "unmanaged") return "No update source";
  return BROWSER_SOURCE[x.installType] || "Part of the browser";
}

async function showCard(key) {
  selectTab($("tabList"));
  const reveal = !document.getElementById(cardId(key)) && (listSearchQuery || listTagValue);
  if (reveal) {
    listSearchQuery = $("listSearch").value = "";
    listTagValue = $("listTagFilter").value = "";
  }
  if (sections.showAll() || reveal) await render();
  const el = document.getElementById(cardId(key));
  if (el) {
    el.scrollIntoView({ block: "start" });
    el.focus({ preventScroll: true });
  }
}

// Runs an action of one installed row; its result shows under the row (the row moves to
// "Tracked by Extainium" after Track, and keeps its status there). control: the button or
// checkbox used, read from the event before anything awaits. explain(error) -> { text, detail }.
async function rowAct(id, control, fn, explain = friendly) {
  setBusy(control, true);
  installedStatus.set(id, { busy: true, text: "Working…" });
  const wait = () => {
    installedStatus.set(id, { busy: true, text: WAITING });
    renderInstalledNow();
    return () => installedStatus.set(id, { busy: true, text: "Working…" });
  };
  try {
    await renderInstalledNow();
    const text = await whenQueued(wait, fn);
    installedStatus.set(id, { text });
    announce(text);
  } catch (e) {
    console.error(e);
    const error = explain(e);
    installedStatus.set(id, { error });
    announce(error.text, true);
  }
  setBusy(control, false);
  await render();
}

function installedRow(x, trackedByKey, pinnedSet = new Set()) {
  const tracked = x.trackedKey ? trackedByKey.get(x.trackedKey) : null;
  const status = installedStatus.get(x.id) || {};
  const icon = x.icon;
  const initial = h("span", { className: "fallback", hidden: !!icon, "aria-hidden": "true" }, (x.name || "?").slice(0, 1));
  const img = icon ? h("img", { className: "icon", alt: "", width: 32, height: 32, src: icon, onerror: () => { img.hidden = true; initial.hidden = false; } }) : null;
  const nameId = `ext-name-${x.id}`;
  const isSelf = x.id === chrome.runtime.id;
  const canToggle = !isSelf && x.mayDisable !== false;
  const pinned = pinnedSet.has(x.id);

  let action = null;
  if (x.kind === "tracked" && x.trackedKey) {
    action = h("a", {
      className: "row-link", href: `#${cardId(x.trackedKey)}`, "data-ctl": "open", "aria-label": `Tracked: show the card of ${x.name}`,
      onclick: (e) => { e.preventDefault(); showCard(x.trackedKey); },
    }, "Tracked", svg("M9 6l6 6-6 6"));
  } else if (x.canTrack === "cws" || x.canTrack === "updateUrl") {
    action = h("button", {
      "data-ctl": "track", "aria-label": `Track ${x.name}`,
      onclick: (e) => {
        // The permission prompt needs this click: ask before anything awaits.
        const asked = requestOrigins(x.needsOrigins, true);
        rowAct(x.id, e.currentTarget, async () => {
          await asked;
          await trackInstalled(x.id);
          return `Tracking ${x.name}. Its updates show on the Extensions tab.`;
        });
      },
    }, "Track");
  } else if (x.canTrack === "github") {
    const open = linkOpen.has(x.id);
    action = h("button", {
      "data-ctl": "link-toggle", "aria-expanded": String(open), "aria-controls": `link-${x.id}`,
      "aria-label": `Link repo to ${x.name}`,
      onclick: () => {
        open ? linkOpen.delete(x.id) : linkOpen.add(x.id);
        installedStatus.delete(x.id);
        renderInstalledNow().then(() => {
          const el = document.querySelector(`[data-id="${CSS.escape(x.id)}"] ${open ? '[data-ctl="link-toggle"]' : 'input'}`);
          if (el) el.focus();
        });
      },
    }, open ? "Cancel" : "Link repo");
  }

  const linkForm = x.canTrack === "github" && linkOpen.has(x.id)
    ? h("form", {
        className: "link-form", id: `link-${x.id}`,
        onsubmit: (e) => {
          e.preventDefault();
          const input = e.target.elements.repo;
          const text = input.value.trim();
          // The permission prompt needs this submit: ask before anything awaits. A decline links nothing.
          const asked = requestOrigins(linkOrigins(text), true);
          rowAct(x.id, e.submitter, async () => {
            await asked;
            const key = await linkInstalledToGithub(x.id, text);
            linkOpen.delete(x.id);
            linkDraft.delete(x.id);
            // As after Add: choose the release asset to follow. Focus returns to the row.
            queuePicker(key, document.querySelector(`[data-id="${CSS.escape(x.id)}"]`));
            return `Linked ${x.name} to ${text}. Choose the release asset to follow.`;
          });
        },
      },
        h("label", { className: "label", htmlFor: `link-input-${x.id}` }, "GitHub, GitLab or Codeberg repository"),
        h("div", { className: "field" },
          h("input", {
            type: "text", id: `link-input-${x.id}`, name: "repo", "data-ctl": "link-input", placeholder: "owner/repo or URL", required: true,
            autocapitalize: "off", autocomplete: "off", spellcheck: false, enterkeyhint: "go",
            value: linkDraft.get(x.id) || "", oninput: (e) => linkDraft.set(x.id, e.target.value),
          }),
          h("button", { className: "primary", "data-ctl": "link" }, "Link")))
    : null;

  const quickTools = h("div", { className: "ext-quick-actions" },
    h("label", { className: "ext-toggle", title: canToggle ? (x.enabled ? "Disable extension" : "Enable extension") : "Cannot be disabled" },
      h("input", {
        type: "checkbox", checked: !!x.enabled, disabled: !canToggle, "data-ctl": "toggle-enabled",
        "aria-label": `${x.enabled ? "Disable" : "Enable"} ${x.name}`,
        onchange: (e) => {
          const next = e.currentTarget.checked;
          // The browser's own reason: friendly() would read a cancelled prompt as a cancelled uninstall.
          rowAct(x.id, e.currentTarget, async () => {
            await setExtensionEnabled(x.id, next);
            return `${x.name} ${next ? "enabled" : "disabled"}.`;
          }, (err) => ({ text: `${x.name} was not ${next ? "enabled" : "disabled"}: ${err.message}` }));
        },
      })),
    x.optionsUrl ? h("button", {
      type: "button", className: "btn-mini", "data-ctl": "ext-options", title: "Open extension options",
      "aria-label": `Open options for ${x.name}`,
      onclick: () => chrome.tabs.create({ url: x.optionsUrl }),
    }, "Options") : null,
    !isSelf ? h("button", {
      type: "button", className: `btn-mini${pinned ? " is-pinned" : ""}`, "data-ctl": "pin",
      "aria-pressed": String(pinned), title: pinned ? "Unpin from popup quick toggles" : "Pin to popup quick toggles",
      onclick: (e) => rowAct(x.id, e.currentTarget, async () => {
        const res = await togglePinExtension(x.id);
        return res.pinned ? `Pinned ${x.name} to popup.` : `Unpinned ${x.name} from popup.`;
      }, (err) => ({ text: `${x.name} was not ${pinned ? "unpinned" : "pinned"}: ${err.message}` })),
    }, pinned ? "Pinned" : "Pin") : null,
    action);

  const disabledLabel = x.enabled ? null
    : x.disabledReason === "permissions_increase" ? " · disabled (needs permission review)"
    : " · disabled";

  return h("li", { className: `ext-row${status.busy ? " busy" : ""}${x.enabled ? "" : " is-disabled"}`, "data-id": x.id, "aria-labelledby": nameId },
    h("div", { className: "ext-main" },
      h("div", { className: "ext-icon" }, img, initial),
      h("div", { className: "row-text" },
        h("strong", { id: nameId }, x.name),
        h("span", { className: "meta" },
          h("span", { className: "version" }, x.version), " · ", installedSource(x, tracked),
          disabledLabel)),
      quickTools),
    linkForm,
    status.text ? h("p", { className: "card-status" }, status.busy ? h("span", { className: "spinner", "aria-hidden": "true" }) : null, status.text) : null,
    status.error ? errorLine("card-error", status.error) : null);
}

let installedRendering = Promise.resolve();
function renderInstalledNow() {
  installedRendering = installedRendering.then(renderInstalledInner, renderInstalledInner);
  return installedRendering;
}
// Profiles that cannot be read are said once, not at every render, and offer no old
// choice; the rows below still render.
let profilesUnread = false;
async function renderProfilesBar() {
  const sel = $("profileSelect");
  if (!sel) return;
  let profiles = [];
  let failure = null;
  try {
    profiles = await getProfiles();
  } catch (e) {
    failure = e;
  }
  if (failure && !profilesUnread) {
    console.error(failure);
    say("profileStatus", `Profiles could not be loaded: ${failure.message}`, true);
  } else if (!failure && profilesUnread) say("profileStatus", "");
  profilesUnread = !!failure;
  const prev = sel.value;
  sel.replaceChildren(
    h("option", { value: "" }, failure ? "Profiles unavailable" : profiles.length ? "Choose a profile…" : "No profiles saved yet"),
    ...profiles.map((p) => h("option", { value: p.name }, `${p.name} (${p.enabledIds.length} enabled)`)),
  );
  if (profiles.some((p) => p.name === prev)) sel.value = prev;
  if ($("profileApply")) $("profileApply").disabled = !sel.value;
  if ($("profileDelete")) $("profileDelete").disabled = !sel.value;
}
// A profile action's failure is shown as the lib words it: it names the extension, the
// cause and what was changed before. act() then renders, so the rows show what is left.
function profileAct(button, fn) {
  return act(button, async () => {
    try {
      return await fn();
    } catch (e) {
      console.error(e);
      say("profileStatus", e.message, true);
      return null;
    }
  }, "profileStatus");
}
if ($("profileSelect")) {
  $("profileSelect").addEventListener("change", () => {
    const v = $("profileSelect").value;
    if ($("profileApply")) $("profileApply").disabled = !v;
    if ($("profileDelete")) $("profileDelete").disabled = !v;
  });
}
if ($("profileSaveForm")) {
  $("profileSaveForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("profileName").value.trim();
    profileAct(e.submitter, async () => {
      const saved = await saveCurrentProfile(name);
      $("profileName").value = "";
      await renderProfilesBar();
      $("profileSelect").value = saved.name;
      if ($("profileApply")) $("profileApply").disabled = false;
      if ($("profileDelete")) $("profileDelete").disabled = false;
      return `Saved profile "${saved.name}" (${saved.enabledIds.length} enabled).`;
    });
  });
}
if ($("profileApply")) {
  $("profileApply").addEventListener("click", (e) => {
    const name = $("profileSelect").value;
    if (!name) return;
    profileAct(e.currentTarget, async () => {
      const res = await applyProfile(name);
      await renderInstalledNow();
      return `Applied "${res.name}": enabled ${res.enabled.length}, disabled ${res.disabled.length}${res.skipped.length ? `, ${res.skipped.length} locked` : ""}.`;
    });
  });
}
if ($("profileDelete")) {
  $("profileDelete").addEventListener("click", (e) => {
    const name = $("profileSelect").value;
    if (!name) return;
    profileAct(e.currentTarget, async () => {
      await removeProfile(name);
      await renderProfilesBar();
      return `Deleted profile "${name}".`;
    });
  });
}

let lastInstalledList = [];
async function renderInstalledInner() {
  const [list, view, pinned] = await Promise.all([installedOverview(), trackedView(), getPinnedExtensions(), renderProfilesBar()]);
  const pinnedSet = new Set(pinned);
  lastInstalledList = list;
  const unmanaged = list.filter(canBulkTrack);
  const trackAllBtn = $("trackAllUnmanaged");
  if (trackAllBtn) {
    trackAllBtn.hidden = unmanaged.length === 0;
    trackAllBtn.textContent = `Track all unmanaged (${unmanaged.length})`;
  }
  const trackedByKey = new Map(view.map((v) => [v.key, v]));
  // Rows are rebuilt: focus goes back to the same control of the same row, or to its
  // replacement (Track -> Tracked, Link -> Link repo).
  const active = document.activeElement;
  const row = active && active.closest && active.closest("#installedList [data-id]");
  const memo = row ? { id: row.dataset.id, ctl: active.dataset.ctl } : installedFocus;
  const groups = GROUPS.map(([kind, label]) => {
    const rows = list.filter((x) => x.kind === kind).sort((a, b) => a.name.localeCompare(b.name));
    if (!rows.length) return null;
    const hint = groupHint(kind);
    const headingId = `group-${kind}`;
    return h("section", { className: "ext-group", "aria-labelledby": headingId },
      h("h2", { id: headingId }, label, h("span", { className: "group-count" }, String(rows.length))),
      hint ? h("p", { className: "hint" }, hint) : null,
      h("ul", { className: "ext-rows" }, rows.map((x) => installedRow(x, trackedByKey, pinnedSet))));
  }).filter(Boolean);
  $("installedList").replaceChildren(...groups);
  $("installedInfo").textContent = list.length ? plural(list.length, "extension installed", "extensions installed") : "No other extensions are installed.";
  for (const b of $("installedList").querySelectorAll(".ext-row.busy button, .ext-row.busy input[type=checkbox]")) setBusy(b, true);
  if (memo && !(active && active.isConnected)) {
    const r = $("installedList").querySelector(`[data-id="${CSS.escape(memo.id)}"]`);
    const el = r && (r.querySelector(`[data-ctl="${CSS.escape(memo.ctl || "")}"]`) || r.querySelector('[data-ctl="open"], [data-ctl="track"], [data-ctl="link-toggle"]'));
    if (el) el.focus({ preventScroll: true });
  }
}
let installedFocus = null;
$("installedList").addEventListener("focusin", (e) => {
  const r = e.target.closest("[data-id]");
  installedFocus = r ? { id: r.dataset.id, ctl: e.target.dataset.ctl } : null;
});

// ---- desktop flag banner ----
// Shown while installs need the browser flag and the lib recorded a hand-off
// no prompt held (view.installBlocked). Dismiss makes the lib forget it; the
// next one shows it again.
function renderBanner(view) {
  const blocked = env.installNeedsFlag ? view.installBlocked : null;
  $("flagBanner").hidden = !blocked;
}
$("flagCopy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("flagPath").textContent);
    say("flagStatus", "Copied. Paste it into the address bar.");
  } catch (e) {
    say("flagStatus", "Copying was refused. Select the address above and copy it.", true, e.message);
  }
});
$("flagDismiss").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  if (button.getAttribute("aria-disabled") === "true") return;
  setBusy(button, true);
  try {
    await dismissInstallBlocked();
    $("flagBanner").hidden = true;
    $("tabList").focus();
  } catch (err) {
    console.error(err);
    const f = friendly(err);
    say("flagStatus", f.text, true, f.detail);
  }
  setBusy(button, false);
});

let rendering = Promise.resolve();
function render() {
  rendering = rendering.then(renderNow, renderNow);
  return rendering;
}

let rateTimer = 0;
// Re-renders when the soonest minimum-release-age wait ends, so that card turns into an update.
let holdTimer = 0;
// True while the minimum-age field holds an edit not saved yet; otherwise each
// render shows the stored setting (an import or another page may change it).
let minAgeEdited = false;

// "Sign a .zip with the key of": a new key, a tracked repo's key, or the key of an
// extension installed from a file without a repo. The choice survives re-renders
// while it is still listed.
function renderKeyChoice(view, fileKeys) {
  const select = $("fileKey");
  const chosen = select.value;
  const repoKeys = view.filter((v) => v.hasKey && v.repoName).map((v) => h("option", { value: v.key }, v.repoName));
  const files = fileKeys.map((f) => h("option", { value: f.value },
    f.name ? `${f.name} ${f.version} · ${f.extensionId}` : `Not installed · ${f.extensionId}`));
  select.replaceChildren(
    h("option", { value: "" }, "a new key"),
    // Grouped only next to file keys; alone, the repo options are listed directly.
    ...(files.length && repoKeys.length ? [h("optgroup", { label: "Tracked repos" }, repoKeys)] : repoKeys),
    ...(files.length ? [h("optgroup", { label: "Installed from a file" }, files)] : [])
  );
  select.value = [...select.options].some((o) => o.value === chosen) ? chosen : "";
}

// Filter chips: All and each non-empty section, with counts. A chip rebuilt
// by its own click keeps the focus.
function renderFilters(chips) {
  const bar = $("listFilters");
  bar.hidden = !chips.length;
  bar.replaceChildren(...chips.map((g) => h("button", {
    type: "button", className: "filter", "data-filter": g.id, "aria-pressed": String(g.pressed),
    onclick: async () => {
      sections.select(g.id);
      await render();
      const again = bar.querySelector(`[data-filter="${CSS.escape(g.id)}"]`);
      if (again) again.focus({ preventScroll: true });
    },
  }, g.label, h("span", { className: "filter-count" }, String(g.count)))));
}

let listSearchQuery = "";
let listTagValue = "";
let listSortValue = "default";

// The cards in sections (listGroups), each with a heading and a muted count.
function renderList(view) {
  const toolbar = $("listToolbar");
  if (toolbar) toolbar.hidden = !view.length;
  const tagSelect = $("listTagFilter");
  if (tagSelect) {
    const tags = collectTags(view);
    if (listTagValue && !tags.includes(listTagValue)) listTagValue = "";
    tagSelect.replaceChildren(
      h("option", { value: "" }, "All tags"),
      ...tags.map((t) => h("option", { value: t }, `#${t}`)),
    );
    tagSelect.value = listTagValue;
  }
  const filtered = filterAndSortView(view, { query: listSearchQuery, tag: listTagValue, sort: listSortValue });
  if (listSortValue !== "default") {
    renderFilters([]);
    $("list").replaceChildren(
      filtered.length
        ? h("section", { className: "card-group" },
            h("h2", {}, "Extensions", h("span", { className: "group-count" }, String(filtered.length))),
            h("div", { className: "card-grid" }, filtered.map(card)))
        : h("p", { className: "meta" }, "No tracked extensions match the current search or tag filter."),
    );
    return;
  }
  const { chips, shown } = sections.view(filtered);
  renderFilters(chips);
  $("list").replaceChildren(...(shown.length
    ? shown.map((g) => {
        const headingId = `list-group-${g.id}`;
        return h("section", { className: "card-group", "aria-labelledby": headingId },
          h("h2", { id: headingId }, g.label, h("span", { className: "group-count" }, String(g.items.length))),
          h("div", { className: "card-grid" }, g.items.map(card)));
      })
    : view.length
      ? [h("p", { className: "meta" }, "No tracked extensions match the current search or tag filter.")]
      : []));
}

function renderSchedule(settings, lastCheck, view) {
  $("checkInterval").value = String(settings.checkIntervalHours);
  const when = (at) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  $("checkInfo").textContent = checkLine(lastCheck, view, when, settings.checkIntervalHours);
}

async function renderHistory() {
  const box = $("historyList");
  if (!box) return;
  const entries = await getUpdateHistory();
  if (!entries.length) {
    box.replaceChildren(h("p", { className: "hint" }, "No update history recorded yet."));
    return;
  }
  const items = entries.slice(0, 50).map((e) => {
    const ver = e.fromVersion && e.toVersion && e.fromVersion !== e.toVersion
      ? `${e.fromVersion} → ${e.toVersion}`
      : (e.toVersion || e.fromVersion || "");
    const changes = [];
    if (e.addedPermissions.length) changes.push(`+perms: ${e.addedPermissions.join(", ")}`);
    if (e.addedHosts.length) changes.push(`+hosts: ${e.addedHosts.join(", ")}`);
    if (e.addedScripts.length) changes.push(`+scripts: ${e.addedScripts.join(", ")}`);
    if (e.removedPermissions.length) changes.push(`-perms: ${e.removedPermissions.join(", ")}`);
    if (e.removedHosts.length) changes.push(`-hosts: ${e.removedHosts.join(", ")}`);
    if (e.removedScripts.length) changes.push(`-scripts: ${e.removedScripts.join(", ")}`);
    return h("div", { className: "history-row" },
      h("strong", {}, e.name),
      " · ",
      h("span", { className: "muted" }, `${e.action}${ver ? ` ${ver}` : ""} · ${new Date(e.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`),
      changes.length ? h("div", { className: "hint" }, changes.join(" · ")) : null);
  });
  box.replaceChildren(...items);
}

async function renderNow() {
  const [view, settings, cachedBuilds] = await Promise.all([trackedView(), getSettings(), listRollbackBuilds().catch(() => [])]);
  vtKeyConfigured = !!settings.vtApiKey.trim();
  rollbackByRepo.clear();
  for (const b of cachedBuilds) {
    const list = rollbackByRepo.get(b.repoKey) || [];
    list.push(b);
    rollbackByRepo.set(b.repoKey, list);
  }
  // Cards are rebuilt; focus goes back to the same control of the same card.
  const active = document.activeElement;
  const memo = ctlOf(active) || (!active || active === document.body ? focusMemo : null);
  // A focused card itself (showCard) is focused again once rebuilt.
  const focusedCard = active && active.matches && active.matches("#list .card[data-key]") ? active.dataset.key : null;
  renderList(view);
  renderBanner(view);
  // Busy cards keep their buttons focusable; the click guard ignores them.
  for (const b of $("list").querySelectorAll(".card.busy button")) setBusy(b, true);
  if (memo && !(active && active.isConnected)) {
    const el = $("list").querySelector(`[data-key="${CSS.escape(memo.key)}"] [data-ctl="${CSS.escape(memo.ctl)}"]`);
    if (el) el.focus({ preventScroll: true });
  }
  if (focusedCard && !active.isConnected) {
    const again = $("list").querySelector(`.card[data-key="${CSS.escape(focusedCard)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
  await followFileInstall();
  $("empty").hidden = view.length > 0;
  const updates = view.filter((v) => v.state === "update").length;
  $("updateCount").hidden = !updates;
  $("updateCount").textContent = plural(updates, "update", "updates");
  const fileKeys = await fileKeysView();
  renderKeyChoice(view, fileKeys);
  renderFileKeys(fileKeys);
  const { lastCheck, rateLimit } = await chrome.storage.local.get(["lastCheck", "rateLimit"]);
  renderSchedule(settings, lastCheck, view);
  // After the reset time the stored count is stale: say so, and re-render at the reset.
  clearTimeout(rateTimer);
  const resetAt = rateLimit && new Date(rateLimit.reset).toLocaleTimeString(undefined, { timeStyle: "short" });
  $("rateInfo").textContent = !rateLimit
    ? ""
    : rateLimit.reset > Date.now()
      ? `GitHub API: ${rateLimit.remaining}/${rateLimit.limit} requests left, resets ${resetAt}.`
      : `GitHub API: the limit reset at ${resetAt}; ${rateLimit.limit} requests per hour are available again.`;
  if (rateLimit && rateLimit.reset > Date.now()) rateTimer = setTimeout(render, Math.min(rateLimit.reset - Date.now() + 1000, 2 ** 31 - 1));
  clearTimeout(holdTimer);
  const holdEnd = nextHoldEnd(view);
  if (holdEnd !== null) holdTimer = setTimeout(render, Math.min(Math.max(holdEnd - Date.now() + 1000, 0), 2 ** 31 - 1));
  if (!minAgeEdited) $("minAge").value = String(settings.minReleaseAgeDays);
  await renderInstalledNow();
  await renderPicker();
  await renderHistory();

  // An MCP uninstall request only reveals the control. The user must choose
  // uninstall and tap Remove, including the usual signing-key confirmation.
  const target = /^#uninstall=([a-p]{32})$/.exec(location.hash);
  if (target && !addingFromPage) {
    history.replaceState(null, "", location.pathname + location.search);
    const item = view.find((v) => v.ext?.id === target[1]);
    const control = item && $(cardId(item.key))?.querySelector('[data-ctl="uninstall"]');
    if (!control) return showMessage("The extension is no longer available to uninstall.", true);
    selectTab($("tabList"));
    control.closest("details").open = true;
    control.scrollIntoView({ block: "center" });
    control.focus({ preventScroll: true });
  }
}

// ---- top-level actions ----

$("checkAll").addEventListener("click", (e) =>
  act(e.currentTarget, async () => {
    document.body.classList.add("checking");
    $("checkAll").textContent = "Checking…";
    try {
      const { updates, errors } = await checkAll();
      if (errors.length) {
        showMessage(`Check finished: ${plural(errors.length, "error", "errors")}. See the cards marked Error.`, true);
        return;
      }
      return `Check finished: ${plural(updates, "update", "updates")}.`;
    } finally {
      document.body.classList.remove("checking");
      $("checkAll").textContent = "Check all";
    }
  })
);

// ---- Add preview ----
// Add looks the input up (the lib's previewAdd) without tracking anything; the
// preview's Add to Extainium tracks it (addRepo, with the chosen release asset).
// preview: { input, token, data: previewAdd's result, assetName } while one shows.
let preview = null;
// A lookup's result shows only while the field holds its text and no newer lookup or Cancel came.
const lookups = lookupGate();

function setPreview(next) {
  preview = next;
  renderPreview();
}

function cancelPreview() {
  lookups.cancel();
  setPreview(null);
  $("addInput").value = "";
  say("addStatus", "");
  $("addInput").focus();
}

// The preview's Installed / Latest tiles, as on a card.
function previewVersions(d) {
  // GitHub, GitLab, Forgejo and custom sources: the release; a preview waiting for host access has none yet.
  if (isReleasePreview(d)) {
    const r = d.release;
    return h("dl", { className: "versions" },
      h("div", { className: "latest" }, h("dt", {}, "Latest release"), r
        ? h("dd", {}, r.tag, h("span", { className: "sub" }, formatDate(r.publishedAt), r.prerelease ? " · pre-release" : "", " · ",
            h("a", { className: "notes", href: r.htmlUrl, target: "_blank", rel: "noopener", "aria-label": `notes for ${r.tag}` }, "notes")))
        : h("dd", {}, "—", h("span", { className: "sub" }, d.needsOrigins.length ? "Not checked yet" : "No release with files found"))));
  }
  const latest = d.needsOrigins.length ? h("dd", {}, "—", h("span", { className: "sub" }, "Not checked yet"))
    : sourceLatestDd(sourceLatest(d.latest, d.unavailable), "No version found");
  return h("dl", { className: "versions" },
    h("div", { className: "installed" }, h("dt", {}, "Installed"), h("dd", {}, d.installed ? d.installed.version : "Not installed")),
    h("div", { className: "latest" }, h("dt", {}, "Latest"), latest));
}

// The release asset to follow: the package files of the previewed release.
function previewAssets(state) {
  const files = state.data.release ? state.data.release.assets.filter((a) => a.package) : [];
  if (!files.length) {
    return state.data.release ? h("p", { className: "hint" }, "No .crx or .zip file in this release. After adding, choose a file under Choose asset.") : null;
  }
  const select = h("select", { id: "previewAsset", onchange: () => { state.assetName = select.value; } },
    files.map((a) => h("option", { value: a.name }, `${a.name}${sizeSuffix(a.size)}`)));
  select.value = state.assetName;
  return h("div", {},
    h("label", { className: "label", htmlFor: "previewAsset" }, "Release file to follow"),
    select,
    h("p", { className: "hint field-hint" }, "Later releases use the same file name template."));
}

function renderPreview() {
  const box = $("addPreview");
  const hadFocus = box.contains(document.activeElement);
  const state = preview;
  box.hidden = !state;
  if (!state) {
    box.replaceChildren();
    if (hadFocus) $("addInput").focus();
    return;
  }
  const d = state.data;
  const github = d.kind === "github";
  const forge = d.kind === "forge"; // GitLab or Forgejo: a release preview as GitHub's, with host access first
  const release = isReleasePreview(d);
  const title = previewTitle(d);
  const icon = github ? `https://github.com/${encodeURIComponent(d.owner)}.png?size=96` : release ? null : d.installed && d.installed.icon;
  const initial = h("span", { className: "fallback", hidden: !!icon, "aria-hidden": "true" }, (github ? d.owner : title).slice(0, 1));
  const img = icon ? h("img", { className: "owner", alt: "", width: 48, height: 48, decoding: "async", src: icon, onerror: () => { img.hidden = true; initial.hidden = false; } }) : null;
  const needs = d.needsOrigins;
  const primary = needs.length
    ? h("button", {
        className: "primary", "data-ctl": "preview-grant",
        // The permission prompt needs this click: ask before anything awaits.
        onclick: (e) => runPreview(e.currentTarget, state.input, requestOrigins(needs, false), { assetName: state.assetName, needs }),
      }, "Allow access")
    : h("button", { className: "primary", "data-ctl": "preview-add", onclick: confirmPreview }, "Add to Extainium");
  box.replaceChildren(...[
    h("div", { className: "card-head" },
      h("div", { className: "avatar" }, img, initial),
      h("div", { className: "title" },
        h("h2", { id: "previewTitle" }, title),
        h("p", { className: "source-line" },
          h("span", { className: "source" }, github ? "GitHub" : d.sourceLabel),
          github
            ? h("a", { href: `https://github.com/${d.owner}/${d.repo}`, target: "_blank", rel: "noopener" }, title)
            : forge ? h("a", { href: d.sourceUrl, target: "_blank", rel: "noopener" }, title)
            : d.kind === "customUrl" ? h("a", { href: d.sourceUrl, target: "_blank", rel: "noopener" }, d.url)
            : title !== d.id ? h("span", { className: "preview-id" }, d.id) : null),
        !release && !needs.length ? h("span", { className: `state ${d.state}` }, STATE_LABEL[d.state]) : null)),
    previewVersions(d),
    needs.length ? h("p", { className: "notice" }, `Extainium needs access to ${needs.map(hostOf).join(", ")} to look ${github || forge ? "this project" : "this extension"} up.`) : null,
    release ? previewAssets(state) : null,
    h("div", { className: "card-actions" },
      primary,
      h("button", { "data-ctl": "preview-cancel", onclick: cancelPreview }, "Cancel")),
  ].filter(Boolean));
  if (hadFocus) primary.focus({ preventScroll: true });
}

// Looks input up; asked: the promise of the permission request made in the
// click; kept: { assetName, needs } of the preview whose Allow access asked
// (previewAfterLookup), else null.
async function runPreview(button, input, asked, kept = null) {
  const run = lookups.start(input);
  let existing = null;
  await act(button, async () => {
    const granted = await asked; // declined: the preview names the hosts it still needs
    let data;
    try {
      data = await previewAdd(input);
    } catch (e) {
      if (!lookups.isCurrent(run)) return null; // the text changed meanwhile
      setPreview(null);
      throw e;
    }
    if (!lookups.isCurrent(run)) return null;
    if (data.kind === "existing") {
      existing = data.key;
      setPreview(null);
      return null;
    }
    const next = previewAfterLookup(data, kept, granted);
    setPreview({ input, token: run, data: next.data, assetName: next.assetName });
    announce(next.data.needsOrigins && next.data.needsOrigins.length ? "Allow access to look this up." : "Check what was found, then add it to Extainium.");
    return null;
  }, "addStatus");
  if (existing && lookups.isCurrent(run)) {
    $("addInput").value = "";
    await showCard(existing);
    say("addStatus", "This is tracked already. Its card is shown below.");
  }
}

function confirmPreview(e) {
  const { input, data, assetName } = preview;
  const releases = isReleasePreview(data);
  const asset = previewChoice(data, assetName);
  let added = null;
  let existing = null;
  act(e.currentTarget, async () => {
    try {
      added = await addRepo(input, asset);
    } catch (err) {
      if (err.trackedKey) {
        // The chosen file installs as an extension another card follows: show that card.
        existing = err.trackedKey;
        lookups.cancel();
        setPreview(null);
        $("addInput").value = "";
      } else if (err.neededOrigins && err.neededOrigins.length && preview && preview.data === data) {
        // A host became necessary since the lookup (a forge's file on another host, or a
        // redirect): the preview asks for it, keeping the release and the chosen file, and
        // its Allow access looks the input up again.
        setPreview({ ...preview, data: { ...data, needsOrigins: err.neededOrigins } });
      }
      throw err;
    }
    lookups.cancel();
    setPreview(null);
    $("addInput").value = "";
    // Without a package file in the release, the asset is chosen next, as before the preview.
    if (releases && data.kind !== "customUrl" && !asset) {
      queuePicker(added, $("addInput"));
      added = null;
    }
    // A store item known only by its ID is named by its source.
    const title = previewTitle(data);
    return `Added ${data.kind === "source" && title === data.id ? data.sourceLabel : title}.`;
  }, "addStatus").then(() => (added || existing) && showCard(added || existing));
}

$("addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("addInput").value.trim();
  // A store item is looked up right away, so its hosts are asked for in this submit
  // gesture, before anything awaits. Input that does not parse fails inside previewAdd.
  runPreview(e.submitter, input, requestOrigins(addOrigins(input), false));
});
// A preview belongs to the text it was made for.
$("addInput").addEventListener("input", () => {
  lookups.edit($("addInput").value);
  if (preview && !lookups.isCurrent(preview.token)) setPreview(null);
});

// The install from a file handed to the browser: { id, version, name, token,
// fromVersion, shown }, or null. Its status line follows the lib's state as the
// cards do (fileInstallStatus, on each render) until the browser confirms it
// (management.onInstalled with its ID and version, or the lib's state) or the
// lib ends it: the line then says so instead of keeping "not applied yet".
let fileWatch = null;
function watchFileInstall(next) {
  fileWatch = next;
}
// The text of fileInstallStatus's status, with the desktop tip on applying a pending install now.
const fileStatusText = (status) => [status.text, restartTip(env.platform, status.kind === "pending")].filter(Boolean).join(" ");
async function followFileInstall() {
  const watch = fileWatch;
  if (!watch) return;
  const state = await handOffState(watch.token);
  const ext = state === null ? await chrome.management.get(watch.id).catch(() => null) : null;
  if (fileWatch !== watch) return;
  const next = fileInstallStatus(state, watch, ext && ext.version);
  if (next.kind === "pending" || next.kind === "no-prompt") {
    if (watch.shown !== next.kind) say("fileStatus", fileStatusText(next));
    watch.shown = next.kind;
    return;
  }
  say("fileStatus", next.text);
  watchFileInstall(null);
}
function fileInstallAdded(info) {
  if (!isFileInstallEvent(info, fileWatch)) return;
  say("fileStatus", fileInstallStatus("confirmed", fileWatch, info.version).text);
  watchFileInstall(null);
}

let fileResult = null;
$("fileInstall").addEventListener("click", (e) =>
  act(e.currentTarget, async (wait) => {
    $("fileScan").replaceChildren();
    const file = $("fileInput").files[0];
    if (!file) {
      say("fileStatus", "Choose a .crx or .zip file first.", true);
      return;
    }
    const signWith = $("fileKey").value || null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const res = await whenQueued(wait, () => installFile(bytes, file.name, signWith));
    $("fileScan").replaceChildren(securitySection(res.securityReport, null, file.name));
    // A zip installed without a repo keeps its key in the file-key store; tracking takes it
    // from there, so the page does not hold on to the private key.
    fileResult = res.repoKey ? res : { ...res, keyPkcs8: null };
    $("fileTrack").hidden = !!res.repoKey; // a CRX is never attached to the selected repo
    $("fileResult").textContent = `${res.name} ${res.installed.version} → ID ${res.extensionId}.`;
    const name = res.name || file.name;
    const watch = { id: res.extensionId, version: res.installed.version, name, token: res.token, fromVersion: res.fromVersion, shown: "pending" };
    if (res.confirmed) return fileInstallStatus("confirmed", watch, null).text;
    watchFileInstall(watch);
    return fileStatusText(fileInstallStatus("pending", watch, null));
  }, "fileStatus")
);

// Kept file keys with Forget. Deleting a key cannot be undone: a second tap confirms.
const forgetArmed = new Map(); // extension ID -> timer
function renderFileKeys(fileKeys) {
  const refocus = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.forget;
  for (const id of forgetArmed.keys()) if (!fileKeys.some((f) => f.extensionId === id)) disarmForget(id);
  $("fileKeys").hidden = !fileKeys.length;
  $("fileKeyList").replaceChildren(...fileKeys.map((f) => {
    const title = f.name ? `${f.name} ${f.version}` : "Not installed";
    const label = () => (forgetArmed.has(f.extensionId) ? "Tap again to delete the key" : "Forget");
    const button = h("button", {
      className: "btn danger", "data-forget": f.extensionId, "aria-label": `${label()}, ${title}, ${f.extensionId}`,
      onclick: (e) => {
        if (!forgetArmed.has(f.extensionId)) {
          forgetArmed.set(f.extensionId, setTimeout(() => {
            disarmForget(f.extensionId);
            render();
          }, ARM_MS));
          button.textContent = label();
          button.setAttribute("aria-label", `${label()}, ${title}, ${f.extensionId}`);
          announce("Tap again to delete the key.");
          return;
        }
        disarmForget(f.extensionId);
        announce("");
        act(e.currentTarget, async () => {
          await forgetFileKey(f.extensionId);
          return `Forgot the key of ${f.name || f.extensionId}.`;
        }, "keysStatus");
      },
    }, label());
    return h("li", {}, h("span", { className: "key-name" }, title, h("span", { className: "meta" }, f.extensionId)), button);
  }));
  if (refocus) {
    const again = $("fileKeyList").querySelector(`[data-forget="${CSS.escape(refocus)}"]`);
    if (again && document.activeElement !== again) again.focus({ preventScroll: true });
  }
}
function disarmForget(id) {
  clearTimeout(forgetArmed.get(id));
  forgetArmed.delete(id);
}

$("fileTrackForm").addEventListener("submit", (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    const key = await trackInstalledFile($("fileTrackInput").value, fileResult);
    $("fileTrack").hidden = true;
    $("fileTrackInput").value = "";
    queuePicker(key, $("fileInstall"));
    // The Track form is gone now: the result shows under Install file.
    say("fileStatus", `Tracking ${key}. Choose the release asset to follow.`);
  }, "trackStatus");
});

getSettings().then((s) => {
  $("token").value = s.githubToken;
  $("vtKey").value = s.vtApiKey;
});
$("vtKeyForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const val = $("vtKey").value.trim();
  const asked = val ? requestOrigins([VT_ORIGIN], false) : Promise.resolve(true);
  act(e.submitter, async () => {
    await asked;
    await setVtApiKey(val);
    return val ? "VirusTotal API key saved." : "VirusTotal API key cleared (feature disabled).";
  }, "vtKeyStatus");
});
if ($("listSearch")) {
  $("listSearch").addEventListener("input", (e) => {
    listSearchQuery = e.target.value;
    render();
  });
}
if ($("listTagFilter")) {
  $("listTagFilter").addEventListener("change", (e) => {
    listTagValue = e.target.value;
    render();
  });
}
if ($("listSort")) {
  $("listSort").addEventListener("change", (e) => {
    listSortValue = e.target.value;
    render();
  });
}
if ($("trackAllUnmanaged")) {
  $("trackAllUnmanaged").addEventListener("click", (e) => {
    const unmanaged = lastInstalledList.filter(canBulkTrack);
    const origins = [...new Set(unmanaged.flatMap((x) => x.needsOrigins))];
    const asked = requestOrigins(origins, true);
    act(e.currentTarget, async (wait) => {
      await asked;
      const { tracked, failed } = await whenQueued(wait, () => trackAllUnmanaged(unmanaged.map((x) => x.id)));
      if (!tracked.length && !failed.length) return "No unmanaged extensions to track.";
      const parts = [];
      if (tracked.length) parts.push(`Tracked ${plural(tracked.length, "extension", "extensions")}`);
      if (!failed.length) return `${parts.join(", ")}.`;
      parts.push(`${failed.length} failed`);
      const details = failed.map(({ name, error, retained, needsAccess }) => {
        const next = needsAccess ? "Tracking saved. Allow access on the extension card."
          : retained ? "Tracking saved. Retry from the extension card." : "Not tracked.";
        return `${name}: ${error}. ${next}`;
      });
      say("trackAllStatus", `${parts.join(", ")}.\n${details.join("\n")}`, true);
    }, "trackAllStatus");
  });
}
if ($("checkInterval")) {
  $("checkInterval").addEventListener("change", (e) => {
    const hours = e.target.value;
    act(null, async () => {
      await setCheckInterval(hours);
      return "Check frequency saved.";
    }, "checkIntervalStatus");
  });
}
$("minAge").addEventListener("input", () => { minAgeEdited = true; });
$("minAgeForm").addEventListener("submit", (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    const days = $("minAge").valueAsNumber;
    await setMinReleaseAge(days);
    minAgeEdited = false;
    return days ? `Saved. An update is offered once it is ${plural(days, "day", "days")} old.` : "Saved. Updates are offered at once.";
  }, "minAgeStatus");
});

startTheme({ observe: true }).then((theme) => ($("theme").value = theme));
$("theme").addEventListener("change", (e) => act(null, () => setTheme(e.target.value), "themeStatus"));
$("tokenForm").addEventListener("submit", (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    await setGithubToken($("token").value.trim());
    return "Token saved.";
  }, "tokenStatus");
});
if ($("forgeTokenForm")) {
  $("forgeTokenForm").addEventListener("submit", (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const host = $("forgeTokenHost").value.trim().toLowerCase();
      const val = $("forgeTokenValue").value.trim();
      await setForgeToken(host, val);
      $("forgeTokenValue").value = "";
      return val ? `Token saved for ${host}.` : `Token removed for ${host}.`;
    }, "forgeTokenStatus");
  });
}

$("export").addEventListener("click", (e) =>
  act(e.currentTarget, async () => {
    const day = new Date().toISOString().slice(0, 10);
    // Resolves once the file is written, or with the reason it was not (the browser may
    // first ask where to save). A failure to start the download throws.
    const { saved, error } = await saveBackup(`extainium-backup-${day}.json`);
    if (!saved) {
      say("backupStatus", "The backup was not saved. Tap Export to try again.", true, error);
      return;
    }
    return "Backup saved to Downloads. It contains signing keys.";
  }, "backupStatus")
);
$("import").addEventListener("click", () => $("importInput").click());
$("importInput").addEventListener("change", (e) =>
  act(null, async (wait) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    $("importResult").replaceChildren();
    const text = await file.text();
    const pass = $("syncPassphrase").value;
    const res = await whenQueued(wait, () => importBackup(text, pass));
    await showImportResult(res); // shown under the Import button
  }, "backupStatus")
);

bindSyncForm($, act, say, showImportResult);

if ($("exportEncrypted")) {
  $("exportEncrypted").addEventListener("click", (e) =>
    act(e.currentTarget, async () => {
      const pass = $("syncPassphrase").value;
      const day = new Date().toISOString().slice(0, 10);
      const { saved, error } = await saveEncryptedBackup(`extainium-backup-${day}.enc.json`, pass);
      if (!saved) {
        say("syncStatus", "Encrypted backup was not saved.", true, error);
        return;
      }
      return "Encrypted backup saved to Downloads.";
    }, "syncStatus")
  );
}

// Conflicts, warnings and check errors of the last import stay under Backup
// until the next import.
// lib import warnings "<key>: extension <id> is already tracked as <other>; <key> was not imported"
// and "<key>: extension <id> already has another file key; the backup's key of <key> was not
// imported" in words; other warnings stay as the lib wrote them.
function importWarning(w) {
  const m = /^(\S+): extension \S+ is already tracked as (\S+); \S+ was not imported/.exec(w);
  if (m) return `${m[1]} was skipped: this extension is already tracked as ${m[2]}.`;
  const k = /^(\S+): extension (\S+) already has another file key; the backup's key of \S+ was not imported/.exec(w);
  return k ? `${k[1]}: the backup's signing key was not restored, because extension ${k[2]} already has another key here.` : w;
}

async function showImportResult({ count, errors, conflicts, warnings }) {
  // Conflicts carry the lowercase storage key; show owner/repo as written.
  const names = new Map((await trackedView()).map((v) => [v.key, v.repoName || v.title]));
  const box = (title, items, className = "notice") =>
    h("div", { className }, h("strong", {}, title), h("ul", {}, items.map((t) => h("li", {}, t))));
  const errorItem = (e) => {
    const f = friendly(e);
    return [f.text, h("span", { className: "detail" }, f.detail)];
  };
  const parts = [
    conflicts.length
      ? box(`Kept the current signing key for ${plural(conflicts.length, "repo", "repos")}`,
          conflicts.map((c) => `${names.get(c.key) || c.key}: kept ID ${c.keptId}. The backup had another key (ID ${c.backupId}), which was not imported.`))
      : null,
    warnings.length ? box(plural(warnings.length, "warning", "warnings"), warnings.map(importWarning)) : null,
    errors.length
      ? box(`${plural(errors.length, "repo", "repos")} could not be checked`, errors.map(errorItem), "error error-list")
      : null,
  ].filter(Boolean);
  $("importResult").replaceChildren(
    h("p", { className: "result-title" }, `Restored ${plural(count, "repo", "repos")}`, parts.length ? null : h("span", { className: "muted" }, " · no key conflicts")),
    ...parts);
}

// ---- Share list (lib/sharelist.js: manager exportList, previewList, addListEntry) ----

// Chip words and .state classes of a list entry: previewList's status, then the add's.
const LIST_STATE = {
  add: ["New", "update"], tracked: ["Tracked", ""], duplicate: ["Listed twice", ""], invalid: ["Not valid", "failed"],
  queued: ["Waiting", ""], adding: ["Adding…", ""], added: ["Added", "current"], skipped: ["Skipped", ""], failed: ["Not added", "failed"],
};
// The list shown under Share list (ui-logic listImportSession: the newest check wins, and one
// queue runs the batch and the retries). It stays until Cancel/Close or the next list.
const listSession = listImportSession({ onChange: () => renderListPreview() });

function renderListPreview() {
  const box = $("listPreview");
  const run = listSession.run;
  box.hidden = !run;
  if (!run) {
    box.replaceChildren();
    return;
  }
  const { items, state, started } = run;
  const busy = run.busy();
  const counts = listImportCounts(items);
  const others = [
    counts.tracked && `${counts.tracked} tracked already`,
    counts.duplicate && `${counts.duplicate} listed twice`,
    counts.invalid && `${counts.invalid} not valid`,
  ].filter(Boolean);
  const added = state.filter((s) => s && s.status === "added").length;
  const title = !started ? `${counts.add} to add` : busy ? `Adding: ${added} of ${counts.add} added` : `Added ${added} of ${counts.add}`;
  const hosts = started ? [] : listImportOrigins(items);
  const row = (item, i) => {
    const s = state[i] || { status: item.status };
    const [word, cls] = LIST_STATE[s.status];
    const error = s.error ? friendly(s.error) : item.status === "invalid" ? friendly(item.error) : null;
    const meta = [item.where.replace(/^./, (c) => c.toUpperCase()), item.entry && entrySourceLabel(item.entry), item.trackedAs && item.trackedAs !== item.key ? `tracked as ${item.trackedAs}` : null];
    return h("li", {},
      h("div", { className: "key-name" },
        h("strong", {}, item.entry ? entryLabel(item.entry) : item.text),
        h("span", { className: "meta" }, meta.filter(Boolean).join(" · "))),
      h("span", { className: `state ${cls}` }, word),
      error ? h("p", { className: "error" }, error.text, h("span", { className: "detail" }, error.detail)) : null,
      s.status === "failed" && s.needs.length
        ? h("button", {
            className: "btn",
            // The permission prompt needs this click: ask before anything awaits.
            onclick: (e) => addListEntries(e.currentTarget, [i], requestOrigins(s.needs, false)),
          }, "Allow access and add")
        : null);
  };
  box.replaceChildren(...[
    h("p", { className: "result-title" }, title, others.length ? h("span", { className: "muted" }, ` · ${others.join(" · ")}`) : null),
    hosts.length ? h("p", { className: "hint" }, `Adding asks for access to ${hosts.map(hostOf).join(", ")}.`) : null,
    h("ul", { className: "key-list list-entries", "aria-label": "List entries" }, items.map(row)),
    h("div", { className: "actions" },
      !started && counts.add
        ? h("button", {
            className: "btn primary",
            // The hosts of every entry to add are asked for in this click, before anything awaits.
            onclick: (e) => addListEntries(e.currentTarget, items.flatMap((x, i) => (x.status === "add" ? [i] : [])), requestOrigins(hosts, false)),
          }, `Add ${counts.add}`)
        : null,
      h("button", { className: "btn", onclick: () => { listSession.close(); say("listStatus", ""); } }, busy || (!started && counts.add) ? "Cancel" : "Close")),
  ].filter(Boolean));
}

// Queues items[indexes] of the shown run behind its earlier adds; asked: the promise of the
// permission request made in the click. Each result shows on its row; Cancel/Close starts no
// further add (an add waiting for the lock then adds nothing).
function addListEntries(button, indexes, asked) {
  const run = listSession.run;
  if (!run) return;
  act(button, async (wait) => {
    // declined: an entry that needs a host fails, naming it, with Allow access and add
    const res = await run.enqueue(indexes, (entry, wanted) => whenQueued(wait, () => addListEntry(entry, wanted)), asked);
    if (res.closed || !res.of) return null;
    return res.added === res.of ? `Added ${plural(res.added, "entry", "entries")}.`
      : `Added ${res.added} of ${res.of}. Each entry that was not added says why.`;
  }, "listStatus");
}

// Looks a list up (load(): the promise of its text), writing nothing, and shows what adding it
// would do; a newer check or Close drops this one's result.
function checkList(button, load) {
  act(button, async (wait) => {
    const run = await listSession.check(async () => {
      const text = await load();
      return whenQueued(wait, () => previewList(text));
    });
    if (!run) return null;
    const add = listImportCounts(run.items).add;
    if (add) announce(`${add} to add. Check the entries, then tap Add ${add}.`);
    return add ? null : "Nothing to add: each entry is tracked already, listed twice or not valid.";
  }, "listStatus");
}

// Why Export list left a record out (lib makeShareList's omitted reasons), and the words for
// the records left out, by key only: the secret itself is never shown.
const OMIT_WHY = {
  secret: "its update address, project path or name holds the GitHub token or a signing key",
  credentials: "its update address holds a user name or password",
  invalid: "a list could not bring it back",
};
const omittedText = (omitted) => `Left out: ${omitted.map((o) => `${o.key} (${OMIT_WHY[o.reason]})`).join("; ")}.`;

$("exportList").addEventListener("click", (e) =>
  act(e.currentTarget, async () => {
    const day = new Date().toISOString().slice(0, 10);
    const { saved, error, omitted } = await saveList(`extainium-list-${day}.json`);
    if (!saved) {
      say("listStatus", "The list was not saved. Tap Export list to try again.", true, error);
      return;
    }
    return ["List saved to Downloads. It has no signing keys.", omitted.length ? omittedText(omitted) : ""].filter(Boolean).join(" ");
  }, "listStatus")
);
$("importList").addEventListener("click", () => $("importListInput").click());
$("importListInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  // A file over the size limit is refused before it is read.
  if (file) checkList(null, () => (checkListFileSize(file.size), file.text()));
});
$("listForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("listText").value;
  checkList(e.submitter, async () => text);
});

// Re-render on background changes, but not while the user types in the list.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const typing = document.activeElement && document.activeElement.matches("#list input[type=text], #installedList input[type=text]");
  if (!typing) render();
  else if (changes.settings) {
    // Update the schedule without rebuilding the field being edited.
    Promise.all([getSettings(), chrome.storage.local.get("lastCheck"), trackedView()])
      .then(([settings, { lastCheck }, view]) => renderSchedule(settings, lastCheck, view));
  }
});
chrome.management.onInstalled.addListener((info) => {
  fileInstallAdded(info);
  render();
});
chrome.management.onUninstalled.addListener(() => render());
// Applying a profile switches many extensions at once: events that arrive before the next
// render starts share it.
let enabledRenderQueued = false;
function renderEnabledChange() {
  if (enabledRenderQueued) return;
  enabledRenderQueued = true;
  const run = () => {
    enabledRenderQueued = false;
    // Rebuilding the tracked cards would discard an unsaved tag edit.
    return document.activeElement?.matches("#list input[type=text]") ? renderInstalledNow() : renderNow();
  };
  rendering = rendering.then(run, run);
}
chrome.management.onEnabled.addListener(renderEnabledChange);
chrome.management.onDisabled.addListener(renderEnabledChange);

// An Add handoff and an update request never run together, so a crafted URL
// cannot pair an Add link with an update.
const addingFromPage = new URLSearchParams(location.search).has("add");
if (addingFromPage) openAddFromPage();
environment().then((e) => {
  env = e;
  document.body.dataset.platform = e.platform;
  render();
  // Never start Update all with the provisional Android platform.
  if (!addingFromPage) runUpdateAll();
}, (error) => {
  // Without a platform we cannot safely sequence browser prompts.
  const { text, detail } = friendly(error);
  showMessage(text, true, detail);
});

// The popup's Add this page and the page button open this page at
// ?add=<canonical link> (page-button.js pageOptionsUrl): the link goes into the
// Add field and the preview runs as after pressing Add; host access it needs
// is offered there (Allow access). Only a supported page's link is taken. The
// query is dropped first, so a reload does not look it up again.
function openAddFromPage() {
  const params = new URLSearchParams(location.search);
  if (!params.has("add")) return;
  history.replaceState(null, "", location.pathname);
  const input = pageListing(params.get("add"));
  if (!input) return say("addStatus", "That page is not a store listing or a GitHub, GitLab or Codeberg repository.", true);
  selectTab($("tabList"));
  $("addInput").value = input;
  runPreview(null, input, Promise.resolve(true));
}

$("clearHistory")?.addEventListener("click", (e) =>
  act(e.currentTarget, async () => {
    await clearUpdateHistory();
    await renderHistory();
    return "History cleared.";
  }, { status: "historyStatus" })
);
$("clearRollback")?.addEventListener("click", (e) =>
  act(e.currentTarget, async () => {
    await clearRollbackCache();
    await render();
    return "Rollback cache cleared.";
  }, { status: "historyStatus" })
);

// ---- page button (Files & settings) ----
// The switch asks for "scripting" and the store hosts in its click; the worker
// registers or removes the content script (page-button.js), one at a time.
// Use Add to Chrome, the second switch, is available only while the button is
// on; the worker stores it and clears it when the button goes off.
let nativeBusy = false;
async function showPageButton() {
  const [on, native] = await Promise.all([pageButtonGranted(), getPageButtonNative()]);
  $("pageButton").checked = on;
  $("pageButtonNative").checked = on && native;
  $("pageButtonNative").disabled = !on || nativeBusy;
}
$("pageButton").addEventListener("change", (e) => {
  const box = e.currentTarget;
  const on = box.checked;
  // chrome.permissions.request needs this click: ask before anything awaits.
  const asked = on ? chrome.permissions.request(PAGE_BUTTON_PERMISSIONS) : Promise.resolve(true);
  box.disabled = true;
  act(null, async () => {
    try {
      if (!(await asked)) return "Not turned on: the access was not granted.";
      const res = await chrome.runtime.sendMessage({ type: "page-button-set", on });
      if (res.error) throw new Error(`page button: ${res.error}`);
      return res.on ? "On. Reload supported pages to see the button." : "Off. Store site access was given back.";
    } finally {
      box.disabled = false;
      await showPageButton();
    }
  }, "pageButtonStatus");
});
$("pageButtonNative").addEventListener("change", (e) => {
  const on = e.currentTarget.checked;
  nativeBusy = true;
  e.currentTarget.disabled = true;
  act(null, async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: "page-button-native-set", on });
      if (res.error) throw new Error(`use add to chrome: ${res.error}`);
      if (on && !res.native) return "Not turned on: turn on the page button first.";
      return res.native
        ? "On. Reload Chrome Web Store listings: Add to Chrome opens Extainium’s preview. Nothing installs automatically."
        : "Off. Add to Chrome on the store works as before.";
    } finally {
      nativeBusy = false;
      await showPageButton();
    }
  }, "pageButtonStatus");
});
// Another tab, or the worker clearing it when access was taken back.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && PAGE_NATIVE_KEY in changes) showPageButton().catch((e) => say("pageButtonStatus", e.message, true));
});
// The access can also be taken back in the browser's settings.
chrome.permissions.onAdded.addListener(() => showPageButton());
chrome.permissions.onRemoved.addListener(() => showPageButton());
showPageButton().catch((e) => say("pageButtonStatus", e.message, true));

// ---- MCP server (opt-in local bridge) ----
function formatMcpStatus(st, mcp) {
  if (!mcp.enabled) return "Disabled.";
  if (!st || !st.state) return `Enabled on 127.0.0.1:${mcp.port}.`;
  if (st.state === "connected") return `Connected to local MCP adapter on 127.0.0.1:${st.port}.`;
  if (st.state === "connecting") return `Connecting to 127.0.0.1:${st.port}…`;
  return st.lastError
    ? `Waiting for local MCP adapter (${st.lastError}).`
    : `Waiting for local MCP adapter on 127.0.0.1:${st.port}.`;
}

// The bridge's status line; an enabled bridge with an invalid stored port says how to repair it.
function sayMcpStatus(st, mcp, isError = false) {
  if (mcp.enabled) {
    try {
      validatePort(mcp.port);
    } catch (e) {
      const f = friendly(e);
      say("mcpStatus", f.text, true, f.detail);
      return;
    }
  }
  say("mcpStatus", formatMcpStatus(st, mcp), isError);
}

async function showMcpSettings() {
  const mcp = await getMcpSettings();
  $("mcpEnabled").checked = mcp.enabled;
  $("mcpAllowMutations").checked = mcp.allowMutations;
  $("mcpAllowMutations").disabled = !mcp.enabled;
  $("mcpPort").value = String(mcp.port);
  $("mcpToken").value = mcp.token || "";
  $("mcpCopyToken").disabled = !mcp.token;
  $("mcpCopyConfig").disabled = !mcp.token;
  $("mcpReconnect").disabled = !mcp.enabled;
  let st = null;
  try {
    st = await chrome.runtime.sendMessage({ type: "mcp-status" });
  } catch {
    st = null;
  }
  sayMcpStatus(st, mcp);
}

$("mcpEnabled").addEventListener("change", (e) => {
  const box = e.currentTarget;
  const on = box.checked;
  act(null, async () => {
    let mcp;
    try {
      mcp = await setMcpSettings({ enabled: on });
    } catch (error) {
      box.checked = !on; // nothing was saved
      throw error;
    }
    await showMcpSettings();
    return mcp.enabled ? `MCP bridge enabled on 127.0.0.1:${mcp.port}.` : "MCP bridge disabled.";
  }, "mcpStatus");
});

$("mcpAllowMutations").addEventListener("change", (e) => {
  const allowMutations = e.currentTarget.checked;
  act(null, async () => {
    await setMcpSettings({ allowMutations });
    await showMcpSettings();
    return allowMutations ? "Mutating MCP tools enabled." : "MCP bridge set to read-only.";
  }, "mcpStatus");
});

$("mcpPortForm").addEventListener("submit", (e) => {
  e.preventDefault();
  act(null, async () => {
    const mcp = await setMcpSettings({ port: $("mcpPort").value });
    await showMcpSettings();
    return `MCP port saved (${mcp.port}).`;
  }, "mcpStatus");
});

$("mcpCopyToken").addEventListener("click", () => {
  act(null, async () => {
    const token = $("mcpToken").value;
    if (!token) throw new Error("Enable the MCP bridge first to generate a token.");
    await navigator.clipboard.writeText(token);
    return "Bearer token copied to clipboard.";
  }, "mcpStatus");
});

$("mcpRegenToken").addEventListener("click", () => {
  act(null, async () => {
    await regenerateMcpToken();
    await showMcpSettings();
    return "Bearer token regenerated. Update your MCP client configuration.";
  }, "mcpStatus");
});

$("mcpReconnect").addEventListener("click", () => {
  act(null, async () => {
    const mcp = await getMcpSettings();
    validatePort(mcp.port);
    const st = await chrome.runtime.sendMessage({ type: "mcp-reconnect" });
    if (st && st.error) throw new Error(st.error);
    return formatMcpStatus(st, mcp);
  }, "mcpStatus");
});

$("mcpCopyConfig").addEventListener("click", () => {
  act(null, async () => {
    const mcp = await getMcpSettings();
    if (!mcp.token) throw new Error("Enable the MCP bridge first to generate a token.");
    validatePort(mcp.port);
    const snippet = JSON.stringify({
      mcpServers: {
        extainium: {
          command: "node",
          args: ["/path/to/extainium/mcp/server.js"],
          env: {
            EXTAINIUM_MCP_PORT: String(mcp.port),
            EXTAINIUM_MCP_TOKEN: mcp.token,
          },
        },
      },
    }, null, 2);
    await navigator.clipboard.writeText(snippet);
    return "MCP client config snippet copied. Replace /path/to/extainium with your local checkout path.";
  }, "mcpStatus");
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && MCP_SETTINGS_KEY in changes) showMcpSettings().catch((e) => say("mcpStatus", e.message, true));
});
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "mcp-status-changed") {
    getMcpSettings().then((mcp) => sayMcpStatus(msg.status, mcp, Boolean(msg.status && msg.status.lastError))).catch(() => {});
  }
});
showMcpSettings().catch((e) => say("mcpStatus", e.message, true));

// The popup's Update all (and a row's Update that needs host access) opens
// this page at #update=<token> (popup.js): the popup dies at a permission or
// install prompt, this tab does not. The token names the keys the popup's
// click stored (the lib's requestUpdates/takeUpdateRequest, used once), so a
// page opened with a fragment another extension made runs nothing. The
// fragment is dropped first, so a reload does not start the queue again.
// Hosts the records still need are asked for in a click here (Allow and
// update; Cancel ends the queue; a decline still runs it, and a record that
// needs the host fails on its card). Then the records are updated one at a
// time through the cards with the lib's installUpdate, which skips, under the
// operation lock, a record no longer offering its update (installed or handed
// off meanwhile, also by another tab or the popup). The queue's own notice at
// the top of the list holds its buttons and status, so no other action's
// message replaces them.
async function runUpdateAll() {
  const token = updateTabToken(location.hash);
  if (token === null) return;
  history.replaceState(null, "", location.pathname + location.search);
  const box = h("section", { className: "notice", "aria-live": "polite", "aria-label": "Update all" });
  $("panelList").prepend(box);
  const close = h("button", { "data-ctl": "update-all-close", onclick: () => box.remove() }, "Close");
  const show = (text, ...buttons) => box.replaceChildren(h("p", {}, text), buttons.length ? h("div", { className: "card-actions" }, buttons) : "");
  try {
    await updateRequestedKeys(token, show, close);
  } catch (error) {
    // Permission and installer-state reads can fail. Replace the progress
    // notice with the failure instead of starting another installation.
    const { text, detail } = friendly(error);
    box.replaceChildren(errorLine("", { text: "Update all stopped. " + text, detail }), close);
  }
}

async function updateRequestedKeys(token, show, close) {
  const keys = await takeUpdateRequest(token);
  if (!keys) return show("This update request was already used or has expired. Use Update all in the toolbar popup again.", close);
  const missing = popupUpdateOrigins((await trackedView()).filter((v) => keys.includes(v.key)));
  if (missing.length) {
    // chrome.permissions.request needs a gesture: the popup's click is gone with the popup.
    const go = await new Promise((resolve, reject) => {
      const allow = h("button", {
        className: "primary", "data-ctl": "allow-update-all",
        onclick: (e) => {
          setBusy(e.currentTarget, true);
          askOrigins((req) => chrome.permissions.request(req), missing, { required: false }).then(() => resolve(true), reject);
        },
      }, "Allow and update");
      const cancel = h("button", { "data-ctl": "cancel-update-all", onclick: () => resolve(false) }, "Cancel");
      show(`To update, Extainium needs access to ${missing.map(hostOf).join(", ")}.`, allow, cancel);
    });
    if (!go) return show("Update all cancelled. Nothing was installed.", close);
  }
  show(`Updating ${plural(keys.length, "extension", "extensions")} one at a time. Each card shows its progress.`);
  const { skipped, held, promptStopped } = await runUpdateBatch(keys, env.platform, { cardAct, installUpdate, handOffState });
  const status = promptStopped
    ? "Updates paused. Wait for the browser to finish this installation or answer its prompt before updating the rest"
    : "Updates finished";
  show(`${status}${skipped ? `; ${plural(skipped, "extension had", "extensions had")} nothing to update any more` : ""}${held ? `; ${plural(held, "update waits", "updates wait")} for your review on the card` : ""}. A card that failed says why.`, close);
}
