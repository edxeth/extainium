// Decisions of the extension pages (options.js, popup.js) that need no DOM, so
// the node tests cover them (test/ui-logic.test.js). Imports only from lib/.

import { CWS_ORIGINS, EDGE_UPDATE_URL, originOf, parseSourceInput } from "./lib/sources.js";
import { compareVersions, isExtensionVersion, sameVersion } from "./lib/releases.js";
import { describeAccess } from "./lib/access.js";
import { forgeOrigins, isForgeSource, isReleaseSource } from "./lib/forges.js";
import { customSourceOrigins } from "./lib/custom-source.js";
import { pageListing } from "./lib/pages.js";

// "https://host/*" -> "host".
export const hostOf = (origin) => origin.replace(/^[a-z]+:\/\//, "").replace(/\/\*?$/, "");

// Edge links to its store listing, but the card's Update URL is the feed.
export function storeLinks(v) {
  if (v.source !== "updateUrl") return { label: "Store page", updateUrl: null };
  const { updateUrl } = v.record;
  return { label: updateUrl === EDGE_UPDATE_URL ? "Store page" : "Update feed", updateUrl };
}

// The host permissions the Add form requests in its submit gesture for input:
// a Chrome Web Store link or ID is checked at once and needs the store's
// hosts, an Edge Add-ons link its update service's host, a GitLab or Forgejo
// link its instance's host; anything else needs none (input that does not
// parse fails in previewAdd).
export function addOrigins(input) {
  let parsed;
  try {
    parsed = parseSourceInput(input);
  } catch {
    return [];
  }
  return parsed.source === "cws" ? [...CWS_ORIGINS]
    : parsed.source === "updateUrl" ? [originOf(parsed.updateUrl)]
    : parsed.source === "customUrl" ? customSourceOrigins(parsed)
    : isForgeSource(parsed.source) ? forgeOrigins(parsed) : [];
}

// The host permissions the Installed tab's link form requests in its submit
// gesture: a GitLab or Forgejo project's instance. GitHub's hosts are required
// ones, and input the form refuses (a store item, a custom source, text that
// does not parse) fails in linkInstalledToGithub without a prompt.
export function linkOrigins(input) {
  let parsed;
  try {
    parsed = parseSourceInput(input);
  } catch {
    return [];
  }
  return isForgeSource(parsed.source) ? forgeOrigins(parsed) : [];
}

// Requests origins with request (chrome.permissions.request, which needs the
// user gesture: call this synchronously in the click handler, before any
// await) and returns a promise of whether they were granted; [] asks nothing.
// required: a decline rejects with "grant access: <hosts> was not granted"
// (Add and Track, which change nothing then); otherwise the action goes on and
// the lib reports what it really needs (Check and Install: a remembered
// redirect origin may be stale, closure review F12).
export function askOrigins(request, origins, { required }) {
  if (!origins || !origins.length) return Promise.resolve(true);
  return request({ origins }).then((granted) => {
    if (!granted && required) throw new Error(`grant access: ${origins.map(hostOf).join(", ")} was not granted`);
    return granted;
  });
}

// True when previewAdd's answer data previews a release with files to choose
// from (GitHub, GitLab, Forgejo or a custom source), not a store item.
export const isReleasePreview = (data) => ["github", "forge", "customUrl"].includes(data.kind);

// addRepo's asset choice for preview data and its chosen file, or null when
// there is none (a store item, or a release without a package file).
export const previewChoice = (data, assetName) => (isReleasePreview(data) && assetName ? { name: assetName, tag: data.release.tag } : null);

// Call before the first await in a click handler to keep the user gesture.
export const requestOrigins = (origins, required) => askOrigins((req) => chrome.permissions.request(req), origins, { required });

// The Add preview after a lookup (options.js runPreview): data: previewAdd's
// answer; kept: { assetName, needs } of the preview whose Allow access started
// the lookup, else null; granted: whether the browser granted kept.needs.
// Returns { data, assetName }. The release file chosen before stays chosen
// while the release still offers it (else the first package file); hosts the
// user declined stay asked for, also one the lookup itself does not reach (a
// release file's redirect destination, which only Add meets).
export function previewAfterLookup(data, kept, granted) {
  const files = isReleasePreview(data) && data.release ? data.release.assets.filter((a) => a.package) : [];
  const keptFile = kept && kept.assetName && files.some((a) => a.name === kept.assetName) ? kept.assetName : null;
  const assetName = keptFile || (files.length ? files[0].name : null);
  if (!kept || granted || !kept.needs.length) return { data, assetName };
  return { data: { ...data, needsOrigins: [...new Set([...(data.needsOrigins || []), ...kept.needs])] }, assetName };
}

// The DOM id of record key's card. Injective: every character other than a-z,
// 0-9 becomes _<hex code>_ ("_" included), so "a/b-c" and "a-b/c" differ.
export const cardId = (key) => `card-${key.replace(/[^a-z0-9]/gi, (c) => `_${c.codePointAt(0).toString(16)}_`)}`;

// True when the card of trackedView entry v offers Install / Update /
// Reinstall / Install again: the lib says a downloadable build exists
// (canInstall), no identity change waits for confirmation and the update is
// not held back (paused, or younger than the minimum release age). A
// "not-applied" card keeps it: the prompt may have been cancelled.
export const offersInstall = (v) => !!v.canInstall && !["identity-change", "paused", "waiting"].includes(v.state);

// Use the same label for the card button and the retry hint, or neither.
export function installLabelFor(v, review) {
  if (review || !offersInstall(v)) return null;
  if (v.state === "update") return "Update";
  if (v.state === "not-installed") return "Install";
  return v.state === "not-applied" ? "Install again" : "Reinstall";
}

// The card and Add preview keep the installed version in its own tile.
// A "noupdate" answer can also repeat it as latest alongside a malware flag.
export function sourceLatest(latest, unavailable) {
  if (unavailable) return { note: unavailable.malware ? "Not offered: the store flags it as malware" : "Not offered to this browser" };
  return latest ? { version: latest.version, size: latest.size } : null;
}

// Set by the storage migration when a 0.1 regex pattern had no template form:
// a to-do on the card, not a failed check.
export const isConversionError = (msg) => /could not be converted to a file name template/.test(msg || "");

// The number of cards marked Error: records whose last check failed, from the
// records themselves, so a fix by any operation shows at once.
export const checkErrorCount = (view) => view.filter((v) => v.record.error && !isConversionError(v.record.error)).length;

export const plural = (n, one, many) => `${n} ${new Intl.PluralRules("en").select(n) === "one" ? one : many}`;

// The pages' last-check line: when checkAll last ran (lastCheck.at, or null
// before the first) and how many cards show an error now (checkErrorCount).
// when(at) formats the time.
export function checkLine(lastCheck, view, when, hours) {
  if (!lastCheck) {
    if (hours === 0) return "Not checked yet. Manual checks only.";
    return `Not checked yet. Checks run every ${hours === 1 ? "hour" : `${hours} hours`}.`;
  }
  const errors = checkErrorCount(view);
  return `Last checked ${when(lastCheck.at)}${errors ? ` · ${plural(errors, "error", "errors")}` : ""}`;
}

// The Add field's lookups (previewAdd runs while the user may type on):
// start(input) returns a token for a lookup of input; its result may show
// only while isCurrent(token): no newer lookup started, the field's text was
// not changed to another text (edit(text) on every input event), and no
// cancel() came since. A token once dropped stays dropped.
export function lookupGate() {
  let current = null;
  return {
    start(input) {
      current = { input: String(input).trim() };
      return current;
    },
    edit(text) {
      if (current && String(text).trim() !== current.input) current = null;
    },
    cancel() {
      current = null;
    },
    isCurrent: (token) => token !== null && token === current,
  };
}

// The Extensions list's sections, in display order: [id, label].
export const LIST_GROUPS = [
  ["updates", "Updates"],
  ["new", "New"],
  ["attention", "Needs attention"],
  ["held", "Held back"],
  ["current", "Up to date"],
];

// The section of trackedView entry v: "updates" (an update, or one not
// applied yet), "new" (not installed yet, or an asset to choose before the
// first install), "attention" (an identity change, a server that offers no
// build, versions that do not compare, an asset to choose again for an
// installed extension, or a failed check of an entry that would otherwise be
// up to date), "held" (an update held back: paused, or younger than the
// minimum release age) or "current".
export function listGroupOf(v) {
  if (v.state === "update" || v.state === "not-applied") return "updates";
  if (v.state === "paused" || v.state === "waiting") return "held";
  if (v.state === "not-installed") return "new";
  if (v.state === "no-asset" || v.state === "ambiguous") return v.ext ? "attention" : "new";
  if (v.state === "identity-change" || v.state === "not-offered" || v.state === "unknown") return "attention";
  return checkErrorCount([v]) ? "attention" : "current";
}

// The non-empty sections of view in display order: [{ id, label, items }],
// items in view order.
export function listGroups(view) {
  return LIST_GROUPS
    .map(([id, label]) => ({ id, label, items: view.filter((v) => listGroupOf(v) === id) }))
    .filter((g) => g.items.length);
}

// The Extensions list's section filter ("all" or a listGroups id), kept
// across renders. select(id): a chip's click. view(view): { chips: [{ id,
// label, count, pressed }] (All and each non-empty section; none for an
// empty list), shown: the listGroups sections to show }; a chosen section
// that emptied goes back to All and stays there. showAll(): showCard needs a
// card whatever its section; true when the filter changed (render again).
export function listFilter() {
  let current = "all";
  return {
    get current() {
      return current;
    },
    select(id) {
      current = id;
    },
    view(view) {
      const groups = listGroups(view);
      if (!groups.some((g) => g.id === current)) current = "all";
      const chips = view.length ? [{ id: "all", label: "All", items: view }, ...groups] : [];
      return {
        chips: chips.map((g) => ({ id: g.id, label: g.label, count: g.items.length, pressed: g.id === current })),
        shown: current === "all" ? groups : groups.filter((g) => g.id === current),
      };
    },
    showAll() {
      const changed = current !== "all";
      current = "all";
      return changed;
    },
  };
}

// The Add preview's title for previewAdd's answer d: owner/repo, a forge
// project's path, a custom source's host, or for a store or update-URL item the installed name, else
// the listing's name hint (d.name, optional, from the store link), else the
// extension ID. The ID stays the identity: a title other than d.id shows it beside.
export function previewTitle(d) {
  if (d.kind === "github") return `${d.owner}/${d.repo}`;
  if (d.kind === "forge") return d.path;
  if (d.kind === "customUrl") return d.title;
  if (d.installed && d.installed.name) return d.installed.name;
  return typeof d.name === "string" && d.name.trim() ? d.name.trim() : d.id;
}

// A card action can report the same check or install failure the record
// already shows. Keep unrelated failures, even after another action fails.
export function cardErrors(record, status) {
  const check = isConversionError(record.error) ? null : record.error;
  const install = status.busy ? null : record.installError?.message;
  const detail = status.error?.detail;
  const repeated = (check && (check === detail || check === status.checkError)) || (install && install === detail);
  return { check, install, live: repeated ? null : status.error };
}

export function popupRowErrors(v, live, shownCheck = null) {
  const current = shownCheck && live?.error?.checkError === shownCheck ? null : live?.error;
  const stored = v.record?.installError?.message;
  const messages = current ? [current.message || String(current)] : [];
  if (stored && stored !== messages[0]) messages.push(stored);
  return messages;
}

// The popup's headline for trackedView's view: { state: "empty" | "update" |
// "attention" | "not-applied" | "failed" | "current", updates, attention (entries that
// need a look in Extainium: an identity change, a server that offers no
// build to this browser, or an update whose latest build waits for an access
// or security review on its card), notApplied (handed off, not applied by the browser
// yet: trackedView's "not-applied"), held (updates held back: trackedView's
// "paused" and "waiting"; the headline does not count them), headline,
// heldLine ("<n> updates held back", "" when none), results (the other
// entries, such as current or held ones, for which hasResult(key) is true:
// the popup's row Update left a note or an error there, or whose record keeps
// an install failure (installError); listed with that note only, without an
// action). "failed" replaces "current" when results keep stored failures: its
// headline counts them, so a stored failure never reads "All up to date". }.
export function popupSummary(view, hasResult = () => false) {
  const reviewing = (v) => v.state === "update" && heldLatest(v);
  const updates = view.filter((v) => v.state === "update" && !reviewing(v));
  const attention = view.filter((v) => {
    if (v.state === "update") return reviewing(v);
    if (["not-applied", "paused", "waiting"].includes(v.state)) return false;
    return ["identity-change", "not-offered", "unknown", "not-installed", "no-asset", "ambiguous"].includes(v.state)
      || !!(v.record && v.record.error && !isConversionError(v.record.error));
  });
  const notApplied = view.filter((v) => v.state === "not-applied");
  const held = view.filter((v) => v.state === "paused" || v.state === "waiting");
  const listed = new Set([...updates, ...attention, ...notApplied]);
  const results = view.filter((v) => !listed.has(v) && (hasResult(v.key) || v.record?.installError));
  const failed = results.filter((v) => v.record?.installError);
  const state = !view.length ? "empty" : updates.length ? "update" : attention.length ? "attention" : notApplied.length ? "not-applied"
    : failed.length ? "failed" : "current";
  const headline = state === "empty"
    ? "No tracked extensions"
    : state === "update"
      ? `${plural(updates.length, "update", "updates")} available`
      : state === "attention"
        ? `${plural(attention.length, "extension needs", "extensions need")} attention`
        : state === "not-applied"
          ? `${plural(notApplied.length, "update", "updates")} not applied yet`
          : state === "failed"
            ? `${plural(failed.length, "install", "installs")} failed`
            : "All up to date";
  const heldLine = held.length ? `${plural(held.length, "update", "updates")} held back` : "";
  return { state, updates, attention, notApplied, held, results, headline, heldLine };
}

// The soonest end of a minimum-release-age wait in view (ms), or null: the
// Extensions page and the popup render again then, so that entry turns into an update.
export function nextHoldEnd(view) {
  const ends = view.filter((v) => v.state === "waiting" && v.hold).map((v) => v.hold.until);
  return ends.length ? Math.min(...ends) : null;
}

// cardAct displays failures on the card. A started download can still
// prompt on Android. Read that exact token outside cardAct:
// if the browser state is unreadable, the whole queue must stop.
export async function runUpdateBatch(keys, platform, { cardAct, installUpdate, handOffState }) {
  let skipped = 0;
  let held = 0;
  for (const key of keys) {
    let token;
    await cardAct(key, async (progress) => {
      let done;
      try {
        done = await installUpdate(key, progress);
      } catch (error) {
        // The card displays the failure, but a started download may still prompt.
        token = error.handOffToken;
        throw error;
      }
      if (!done) skipped++;
      else if (done.accessReview || done.securityReview) held++;
      else token = done.token;
    }, "Update");
    // A matching CRX may already run, or an earlier same-version event may
    // have confirmed and retired this entry. Neither rules out a new prompt.
    if (platform === "android" && token && await handOffState(token) !== "no-prompt") {
      return { skipped, held, promptStopped: true };
    }
  }
  return { skipped, held, promptStopped: false };
}

// The release notes the card of trackedView entry v shows under "What's
// new": v.notes (a GitHub record's latest release) while that release is an
// update, held or not, or a hand-off not applied yet; else null.
export const notesOf = (v) => (v.notes && ["update", "paused", "waiting", "not-applied"].includes(v.state) ? v.notes : null);

// Release notes text as segments to render, in order: { text } as plain text
// or { text, href } as a link, where href === text is an http(s) URL that
// parses; the texts joined give the input back. A URL ends before white
// space, < > " ' ` ( ) [ ] { } and drops trailing . , ; : ! ? * _ ~ so
// Markdown such as [label](url) and "see url." link the URL alone. Callers
// render text as text nodes, never as HTML.
const NOTE_URL = /https?:\/\/[^\s<>"'`()[\]{}]+/g;
export function noteSegments(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(NOTE_URL)) {
    const url = m[0].replace(/[.,;:!?*_~]+$/, "");
    let ok = false;
    try {
      const u = new URL(url);
      ok = (u.protocol === "https:" || u.protocol === "http:") && !!u.hostname;
    } catch {
      ok = false;
    }
    if (!ok) continue;
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: url, href: url });
    at = m.index + url.length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

// The host permissions (origin patterns) the Extensions tab that runs the
// popup's Update all asks for in its Allow and update click: the union of
// needsOrigins over the entries.
export const popupUpdateOrigins = (entries) => [...new Set(entries.flatMap((v) => v.needsOrigins || []))];

// The Extensions page URL fragment that carries the token of the popup's
// update request (the lib's requestUpdates; the keys stay in session
// storage), and back: updateTabToken(hash) gives the token of such a
// fragment, null for any other fragment.
export const updateTabHash = (token) => `#update=${token}`;
export const updateTabToken = (hash) => (hash.startsWith("#update=") ? hash.slice("#update=".length) : null);

// The popup's update actions, without the DOM (popup.js renders from it):
// install(key, onStep(text), onWait() -> onRun) runs one update in the popup
// (the lib's installUpdate through whenQueued) and resolves with its result,
// or null when nothing was left to update; openTab(entries) hands entries to
// an Extensions tab and closes the popup; onChange() after every change.
// A row whose record needs a host goes to the tab too: a permission prompt
// would close the popup. Opening the tab closes the popup, so it waits while
// an update runs in the popup, and once it is opening nothing else starts.
// The guards read this state, never the rendered buttons (they lag behind).
// row(key): { busy, text, error } of the row's last Update, or null.
export function popupUpdates({ install, openTab, onChange = () => {} }) {
  const rows = new Map();
  let opening = false;
  const running = () => [...rows.values()].some((s) => s.busy);
  const inTab = (v) => (v.needsOrigins || []).length > 0;
  const set = (key, s) => {
    if (s) rows.set(key, s);
    else rows.delete(key);
    onChange();
  };
  async function toTab(entries) {
    opening = true;
    onChange();
    try {
      await openTab(entries);
    } catch (e) {
      opening = false;
      onChange();
      throw e;
    }
  }
  const api = {
    row: (key) => rows.get(key) || null,
    // True while Update all can not start: an update runs here, or the tab is opening.
    allBlocked: () => opening || running(),
    // True while v's Update can not start.
    blocked: (v) => opening || !!(rows.get(v.key) || {}).busy || (inTab(v) && running()),
    // v's Update. Resolves once it ended here, or the tab was opened.
    async update(v) {
      if (api.blocked(v)) return;
      if (inTab(v)) return toTab([v]);
      set(v.key, { busy: true, text: "" });
      try {
        const done = await install(v.key, (text) => set(v.key, { busy: true, text }),
          () => {
            set(v.key, { busy: true, text: "Waiting for another action…" });
            return () => set(v.key, { busy: true, text: "" });
          });
        set(v.key, done ? (done.accessReview ? { text: "It wants new access. Review it in Extainium." }
          : done.securityReview ? { text: "Its security scan needs your review in Extainium." } : null) : { text: "Nothing to update any more." });
      } catch (error) {
        set(v.key, { error });
      }
    },
    // Update all of entries (the updates listed now).
    async updateAll(entries) {
      if (api.allBlocked() || !entries.length) return;
      return toTab(entries);
    },
  };
  return api;
}

// The popup's page action, without the DOM (popup.js renders from it):
// activeTab() -> the active tab of the popup's window or null; listingAction(url)
// -> { label, badge } or null (src/store-listing-state.js); show(s) with
// s = { tabId, url, action } or null (hidden); openTab(url) opens Extainium's
// Add for the page (pageOptionsUrl), which opens a tracked item's card or
// previews before anything is tracked.
// refresh() looks the active tab up again (on navigation, focus or a status
// change); only the newest lookup shows, so a slow older one cannot overwrite
// it. click() first waits for the lookups still running (a status change),
// then rechecks: when the newest lookup changed the label or the page it
// opens nothing (the new label shows); on another tab or another page than
// the one shown it opens nothing and shows the current page instead.
// Resolves true when it opened the tab.
export function popupPageOffer({ activeTab, listingAction, show, openTab }) {
  let shown = null;
  let seq = 0;
  let opening = false;
  let pending = null; // the newest refresh while it runs
  // The page a URL stands for: a listing's canonical link, so a fragment or query change keeps it.
  const pageOf = (url) => pageListing(url) || url;
  const set = (s) => {
    shown = s;
    show(s);
  };
  // Same tab, page and action: a click on a stands for b.
  const same = (a, b) => !!a && !!b && a.tabId === b.tabId && pageOf(a.url) === pageOf(b.url)
    && a.action.label === b.action.label && a.action.badge === b.action.badge;
  function refresh() {
    const p = lookup(++seq);
    pending = p;
    const done = () => { if (pending === p) pending = null; };
    p.then(done, done);
    return p;
  }
  async function lookup(mine) {
    try {
      const tab = await activeTab();
      if (mine !== seq) return;
      const action = tab && tab.url ? await listingAction(tab.url) : null;
      if (mine !== seq) return;
      set(action ? { tabId: tab.id, url: tab.url, action } : null);
    } catch (e) {
      if (mine !== seq) return;
      set(null);
      throw e;
    }
  }
  return {
    current: () => shown,
    refresh,
    async click() {
      const was = shown;
      if (!was || opening) return false;
      opening = true;
      try {
        for (;;) {
          // The refresh's caller handles its failure, which hides the action.
          while (pending) await pending.catch(() => {});
          if (!same(shown, was)) return false;
          const tab = await activeTab();
          if (pending) continue;
          if (!same(shown, was)) return false;
          if (!tab || tab.id !== was.tabId || !tab.url || pageOf(tab.url) !== pageOf(was.url)) {
            await refresh();
            return false;
          }
          await openTab(tab.url);
          return true;
        }
      } finally {
        opening = false;
      }
    },
  };
}

// The keys of the popup's update entries in the order Update all installs
// them: as listed, but Extainium itself (selfId: chrome.runtime.id) last,
// since its applied update ends the page that runs the queue.
export function updateQueue(entries, selfId) {
  const isSelf = (v) => (v.record.extensionId || v.record.id) === selfId;
  return [...entries.filter((v) => !isSelf(v)), ...entries.filter(isSelf)].map((v) => v.key);
}

// The status line of a hand-off the browser has not confirmed (cards and the
// install from a file): whether the prompt was accepted is not known.
export const notAppliedText = (name, version) =>
  `Chromium has not applied ${version} yet. If you clicked Add, it applies when ${name} restarts, at the latest after a browser restart. If you cancelled, install again.`;

// The status line of a desktop hand-off no "Add extension" prompt held (the
// lib's noPrompt). Whether a prompt appeared and was answered at once, or the
// browser saved or refused the file without one, is not known, so it says
// what to check if none appeared.
export const noPromptText = (version) =>
  `Chromium has not applied ${version}. If no "Add extension" prompt appeared, the browser saved or refused the file instead of installing it: open chrome://flags/#extension-mime-request-handling, set it to Always prompt for install, relaunch the browser, then install again. If you cancelled the prompt, install again.`;

// The tip under a desktop hand-off that is Not applied yet (notApplied: after
// its prompt, and not read as unprompted), or null: on Android (Titanium)
// there is no such page, and nothing waits for a restart while the download
// runs or when no prompt held it. ungoogled-chromium 158 (checked
// 2026-12-17) applies an update it delayed for a running extension at its
// next start, and chrome://restart reopens the tabs; Developer mode's Update
// button in chrome://extensions does not apply it there (ungoogled's
// disable-webstore-urls.patch stops ExtensionDownloader's update checks, and
// the store check never finished), though upstream Chromium's would.
export const restartTip = (platform, notApplied) => (platform === "desktop" && notApplied
  ? "To apply it now, restart the browser: open chrome://restart, which reopens your tabs."
  : null);

// The install-from-file status after the lib's handOffState(token) state
// ("confirmed" | "pending" | "no-prompt" | null) for watch { version, name, fromVersion: the
// extension's version at the hand-off, or null }, extVersion: the version the
// browser reports now, or null. Returns { kind, text }: "added" on the
// browser's evidence (confirmed, or ended while the browser runs that version
// and ran another at the hand-off; a same-version rebuild is added only by its
// install event, which the page hears itself); "ended" when it ended without
// that evidence; "no-prompt" (noPromptText) while no prompt held its
// download; "pending" (notAppliedText) otherwise.
// Versions compare by value (sameVersion): the browser reports a manifest's
// "1.03" as "1.3".
export function fileInstallStatus(state, watch, extVersion) {
  const what = `${watch.name} ${watch.version}`;
  if (state === "confirmed") return { kind: "added", text: `${what} added.` };
  if (state === "no-prompt") return { kind: "no-prompt", text: noPromptText(watch.version) };
  if (state !== null) return { kind: "pending", text: notAppliedText(watch.name, watch.version) };
  if (sameVersion(extVersion, watch.version) && !sameVersion(watch.fromVersion, watch.version)) return { kind: "added", text: `${what} added.` };
  return { kind: "ended", text: `The browser has not reported ${what} as applied, and Extainium no longer follows it. If you still want it, install again.` };
}

// True when management.onInstalled's info is the install of the file
// followed by watch ({ id, version }, or null).
export const isFileInstallEvent = (info, watch) => !!watch && info.id === watch.id && sameVersion(info.version, watch.version);

// True when trackedView entry v's pending hand-off (pendingInstall) is its
// latest build: a release build (GitHub, GitLab, Forgejo) by its release tag, exactly (another release
// can hold the same manifest version); a store or update-URL build by version
// value (the CRX may spell "1.3" what the update server announced as "1.03").
export function waitingForBrowser(v) {
  if (!v.pendingInstall) return false;
  if (isReleaseSource(v.source)) return v.pendingInstall.tag === v.latest.tag;
  return sameVersion(v.pendingInstall.version, v.latest.version);
}

// True when trackedView entry v is Extainium's own record (selfId is
// chrome.runtime.id). A source record keeps its ID in extensionId and id; a
// GitHub/forge record linked to Extainium keeps it in extensionId.
export const isSelfEntry = (v, selfId) => !!selfId && !!v && !!v.record
  && (v.record.extensionId === selfId || v.record.id === selfId);

// True when v is Extainium's own hand-off after its prompt (not read as
// unprompted) that the browser has not applied yet: reloading Extainium applies
// its pending update (chrome.runtime.reload), without restarting the browser.
export const canReloadSelf = (v, selfId) => isSelfEntry(v, selfId) && v.state === "not-applied"
  && !!v.pendingInstall && v.pendingInstall.promptAt !== null && !v.pendingInstall.noPrompt;

// The popup row's pending status tail: a self-update that a reload can apply
// says to restart; other pending hand-offs keep the plain not-applied text.
export const notAppliedSuffix = (v, selfId) => canReloadSelf(v, selfId)
  ? " · not applied yet · restart to apply"
  : " · not applied yet";

// ---- Share list import (lib previewList items) ----

// The host permissions the import asks for in its click: every host an entry
// to add still lacks (previewList's needsOrigins), each once, in list order.
export const listImportOrigins = (items) => [...new Set(items.flatMap((i) => (i.status === "add" ? i.needsOrigins : [])))];

// The number of entries of each planShareList status, for the preview's summary.
export function listImportCounts(items) {
  const counts = { add: 0, tracked: 0, duplicate: 0, invalid: 0 };
  for (const i of items) counts[i.status]++;
  return counts;
}

// ---- An update that asks for more access or whose scan needs a
// confirmation (lib manager.js reviewBuildNow) ----

// The accessReview of trackedView entry v that its card shows, or null: the
// review is of the extension that runs now, at the version it was compared
// with, and its build can still be installed (a GitHub release still listed,
// another source's latest version). Otherwise the next install compares again.
// GitLab and Forgejo records are release records as GitHub's.
// A held-back update (state "paused" or "waiting") shows only a review the
// user asked for with Install a specific release (explicit), which works
// while held; the update itself starts none while held (the lib skips it).
// A GitHub review needs its own release listed, not an installable latest
// (a pre-release picked by hand may be the only one).
export const accessReviewOf = (v) => shownReview(v, v.record?.accessReview);

// The same for its securityReview, which can also be of a first install.
export const securityReviewOf = (v) => shownReview(v, v.record?.securityReview);

export const isSecurityReview = (review) => "riskLevel" in review;

// True while v's extension is as it was when review was made: at the version
// it names, or not installed for a review without one.
const stillRuns = (v, review) => (v.ext
  ? v.ext.id === review.extensionId && sameVersion(v.ext.version, review.fromVersion)
  : (review.fromVersion ?? null) === null);

function shownReview(v, r) {
  if (!r || v.state === "identity-change" || !stillRuns(v, r)) return null;
  if ((v.state === "paused" || v.state === "waiting") && !r.explicit) return null;
  if (isReleaseSource(v.source)) return (v.record.releases || []).some((rel) => rel.tag === r.tag) ? r : null;
  return v.canInstall && v.latest && sameVersion(v.latest.version, r.version) ? r : null;
}

// Why the browser would refuse cached build (listRollbackBuilds) for trackedView
// entry v, with what the user can do, or null: Chromium installs no version
// lower than the installed one. installRollback decides again at the install.
// selfId: chrome.runtime.id; uninstalling Extainium would delete the cache.
export function rollbackBlocked(v, build, selfId) {
  if (!v.ext || v.ext.id !== build.extensionId || !isExtensionVersion(build.version) || !isExtensionVersion(v.ext.version)) return null;
  if (compareVersions(build.version, v.ext.version) >= 0) return null;
  const why = `The browser does not install ${build.version} over the newer ${v.ext.version}.`;
  return isSelfEntry(v, selfId) ? why
    : `${why} To go back, uninstall the extension on the browser's extensions page first, which deletes its data, then roll back here. Remove on this card would delete the cached builds too.`;
}

// review (installRollback's accessReview or securityReview, or undefined)
// while v's card shows it, else null: the extension still runs the version it
// was compared with and its build is still in builds (listRollbackBuilds of v).
export function rollbackReviewOf(v, review, builds) {
  if (!review || v.state === "identity-change" || !stillRuns(v, review)) return null;
  return builds.some((b) => b.id === review.rollbackId) ? review : null;
}

// "Install anyway" on review, shown on v's card: installs the build it is
// about, agreeing to what the review shows and nothing else. A rollback's is the
// cached build the user picked, never the source's build of the same tag or version.
export function resumeInstall(v, review, progress, { installRelease, installRollback }) {
  const accept = isSecurityReview(review) ? { acceptSecurityRisk: review } : { acceptAccess: review };
  if (review.rollbackId) return installRollback(v.key, review.rollbackId, progress, accept);
  return installRelease(v.key, isReleaseSource(v.source) ? review.tag : undefined, progress, accept);
}

// True when v's latest build waits for a review (accessReviewOf, securityReviewOf).
function heldLatest(v) {
  const r = securityReviewOf(v) || accessReviewOf(v);
  return !!r && (isReleaseSource(v.source) ? !!v.latest && r.tag === v.latest.tag : true);
}

// Why review holds its build, in one or two sentences.
export const reviewText = (review) => (isSecurityReview(review) ? securityReviewText(review) : accessReviewText(review));

export function securityReviewText(review) {
  const scan = review.riskLevel === "critical" ? [`The security scan found critical risk (score ${review.score}).`] : [];
  const vt = review.malicious ? [`VirusTotal: ${plural(review.malicious, "engine flags", "engines flag")} this file as malicious.`] : [];
  return [...scan, ...vt].join(" ");
}

// review's new access in one sentence: "Wants new access: <phrase>; <phrase>."
export const accessReviewText = (review) => `Wants new access: ${describeAccess(review).join("; ")}.`;

// The Share list import on the options page, without the DOM: which check's
// result is shown, and one queue for all its adds. onChange() after each change.
// - check(load): load() is the promise of previewList's items; a newer check
//   or close() makes it stale: it then resolves to null (its error is dropped
//   too) and the newer run stays. Otherwise the new run replaces (closes) the old.
// - run.enqueue(indexes, add, ready): adds items[indexes] one at a time after
//   every earlier add of the run (the batch and each retry) and after ready
//   (the permission request made in the click). add(entry, wanted) is the
//   add operation; wanted() is false once the run is closed, which the
//   operation asks when it holds the lock. A closed run starts no further add.
//   An entry already queued, adding or added is not queued again. Resolves
//   to { added, of, closed }.
// Entry states (run.state[i], null until queued): queued, adding, added,
// skipped (it was tracked meanwhile: "is already tracked"), failed with
// needs (the hosts it still lacks, from the error's neededOrigins); error: the Error.
export function listImportSession({ onChange = () => {} } = {}) {
  let generation = 0;
  let run = null;
  const stop = () => {
    if (run) run.closed = true;
    run = null;
  };
  const newRun = (items) => {
    const r = { items, state: items.map(() => null), started: false, closed: false, queued: 0, tail: Promise.resolve() };
    r.busy = () => r.queued > 0;
    r.enqueue = (indexes, add, ready = Promise.resolve()) => {
      r.started = true;
      const todo = indexes.filter((i) => !r.state[i] || !["queued", "adding", "added"].includes(r.state[i].status));
      if (!todo.length) return Promise.resolve({ added: 0, of: 0, closed: r.closed });
      for (const i of todo) r.state[i] = { status: "queued" };
      r.queued += todo.length;
      onChange();
      const job = r.tail.then(async () => {
        await Promise.resolve(ready).catch(() => false);
        let added = 0;
        for (const i of todo) {
          if (r.closed) {
            r.queued--;
            continue;
          }
          r.state[i] = { status: "adding" };
          onChange();
          try {
            const key = await add(r.items[i].entry, () => !r.closed);
            r.state[i] = key === null ? null : { status: "added" };
            if (key !== null) added++;
          } catch (error) {
            const tracked = /is already tracked/.test(error.message);
            r.state[i] = { status: tracked ? "skipped" : "failed", error, needs: tracked ? [] : error.neededOrigins || [] };
          }
          r.queued--;
          onChange();
        }
        return { added, of: todo.length, closed: r.closed };
      });
      r.tail = job.catch(() => {});
      return job;
    };
    return r;
  };
  return {
    get run() {
      return run;
    },
    async check(load) {
      const g = ++generation;
      stop();
      onChange();
      let items;
      try {
        items = await load();
      } catch (e) {
        if (g !== generation) return null;
        throw e;
      }
      if (g !== generation) return null;
      run = newRun(items);
      onChange();
      return run;
    },
    close() {
      generation++;
      stop();
      onChange();
    },
  };
}

// ---- Search, tags, sorting & health indicators ----

export function collectTags(view) {
  const set = new Set();
  for (const v of view) {
    for (const t of v.tags || []) set.add(t);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

const STATUS_RANK = {
  update: 0,
  "not-applied": 1,
  "identity-change": 2,
  "not-offered": 3,
  "no-asset": 4,
  ambiguous: 5,
  unknown: 6,
  "check-failed": 7, // not a state: a "current" entry listGroupOf puts under attention
  "not-installed": 8,
  paused: 9,
  waiting: 10,
  current: 11,
};

// The entries of view that match query and carry tag, sorted by sort:
// "default" (view order), "name", "status" (STATUS_RANK) or "updated" (newest
// first: the latest release's publication date, else when a check first found
// the latest version (latestSeen); entries with neither come last, newest
// added first, since a check or an add is no update).
export function filterAndSortView(view, { query = "", tag = "", sort = "default" } = {}) {
  const q = String(query || "").trim().toLowerCase();
  const tagLower = String(tag || "").trim().toLowerCase();
  let list = view.filter((v) => {
    if (tagLower && !(v.tags || []).includes(tagLower)) return false;
    if (!q) return true;
    const hay = [
      v.title,
      v.key,
      v.repoName,
      v.sourceLabel,
      v.record?.extensionId,
      ...(v.tags || []),
    ].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  });
  if (sort === "name") {
    list = [...list].sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  } else if (sort === "updated") {
    const ts = (v) => {
      const pubRaw = v.latest?.release?.publishedAt ?? v.latest?.publishedAt;
      const pub = pubRaw ? Date.parse(pubRaw) : NaN;
      return Number.isFinite(pub) ? pub : v.record?.latestSeen?.at ?? 0;
    };
    const added = (v) => v.record?.addedAt ?? 0;
    list = [...list].sort((a, b) => ts(b) - ts(a) || added(b) - added(a) || (a.title || "").localeCompare(b.title || ""));
  } else if (sort === "status") {
    const rank = (v) => STATUS_RANK[v.state === "current" && listGroupOf(v) === "attention" ? "check-failed" : v.state] ?? 99;
    list = [...list].sort((a, b) => rank(a) - rank(b) || (a.title || "").localeCompare(b.title || ""));
  }
  return list;
}

const BROAD_HOSTS = new Set(["<all_urls>", "*://*/*", "https://*/*", "http://*/*"]);
const STALE_MS = 365 * 24 * 60 * 60 * 1000;

export function extensionHealth(v, now = Date.now()) {
  const badges = [];
  if (v.record?.unavailable || v.state === "not-offered") {
    badges.push({ kind: "delisted", label: "Delisted / unavailable", tone: "err" });
  }
  const pubRaw = v.latest?.release?.publishedAt ?? v.latest?.publishedAt;
  const pubAt = pubRaw ? Date.parse(pubRaw) : NaN;
  if (Number.isFinite(pubAt) && now - pubAt > STALE_MS) {
    const years = Math.floor((now - pubAt) / STALE_MS);
    badges.push({ kind: "stale", label: years >= 2 ? `Stale (${years}y)` : "Stale (1y+)", tone: "warn" });
  }
  const hosts = [
    ...(v.ext?.hostPermissions || []),
    ...(v.access?.hosts || []),
  ];
  if (hosts.some((h) => BROAD_HOSTS.has(h))) {
    badges.push({ kind: "broad", label: "Broad site access", tone: "warn" });
  }
  return badges;
}
