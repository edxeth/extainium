// Decisions of the extension pages (options.js, popup.js) that need no DOM, so
// the node tests cover them (test/ui-logic.test.js). Imports only from lib/.

import { CWS_ORIGINS, originOf, parseSourceInput } from "./lib/sources.js";
import { sameVersion } from "./lib/releases.js";

// "https://host/*" -> "host".
export const hostOf = (origin) => origin.replace(/^[a-z]+:\/\//, "").replace(/\/\*?$/, "");

// The host permissions the Add form requests in its submit gesture for input:
// a Chrome Web Store link or ID is checked at once and needs the store's
// hosts, an Edge Add-ons link its update service's host; anything else needs
// none (input that does not parse fails in previewAdd).
export function addOrigins(input) {
  let parsed;
  try {
    parsed = parseSourceInput(input);
  } catch {
    return [];
  }
  return parsed.source === "cws" ? [...CWS_ORIGINS]
    : parsed.source === "updateUrl" ? [originOf(parsed.updateUrl)] : [];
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

// The DOM id of record key's card. Injective: every character other than a-z,
// 0-9 becomes _<hex code>_ ("_" included), so "a/b-c" and "a-b/c" differ.
export const cardId = (key) => `card-${key.replace(/[^a-z0-9]/gi, (c) => `_${c.codePointAt(0).toString(16)}_`)}`;

// True when the card of trackedView entry v offers Install / Update /
// Reinstall / Install again: the lib says a downloadable build exists
// (canInstall) and no identity change waits for confirmation. A "not-applied"
// card keeps it: the prompt may have been cancelled.
export const offersInstall = (v) => !!v.canInstall && v.state !== "identity-change";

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
export function checkLine(lastCheck, view, when) {
  if (!lastCheck) return "Not checked yet. Checks run every 6 hours.";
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
  ["current", "Up to date"],
];

// The section of trackedView entry v: "updates" (an update, or one not
// applied yet), "new" (not installed yet, or an asset to choose before the
// first install), "attention" (an identity change, a server that offers no
// build, versions that do not compare, an asset to choose again for an
// installed extension, or a failed check of an entry that would otherwise be
// up to date) or "current".
export function listGroupOf(v) {
  if (v.state === "update" || v.state === "not-applied") return "updates";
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

// The popup's headline for trackedView's view: { state: "empty" | "update" |
// "attention" | "not-applied" | "current", updates, attention (entries that
// need a look in Extainium: an identity change, or a server that offers no
// build to this browser), notApplied (handed off, not applied by the browser
// yet: trackedView's "not-applied"), headline }.
export function popupSummary(view) {
  const updates = view.filter((v) => v.state === "update");
  const attention = view.filter((v) => v.state === "identity-change" || v.state === "not-offered");
  const notApplied = view.filter((v) => v.state === "not-applied");
  const state = !view.length ? "empty" : updates.length ? "update" : attention.length ? "attention" : notApplied.length ? "not-applied" : "current";
  const headline = state === "empty"
    ? "No tracked extensions"
    : state === "update"
      ? `${plural(updates.length, "update", "updates")} available`
      : state === "attention"
        ? `${plural(attention.length, "extension needs", "extensions need")} attention`
        : state === "not-applied"
          ? `${plural(notApplied.length, "update", "updates")} not applied yet`
          : "All up to date";
  return { state, updates, attention, notApplied, headline };
}

// The host permissions (origin patterns) the Extensions tab that runs the
// popup's Update all asks for in its Allow and update click: the union of
// needsOrigins over the entries.
export const popupUpdateOrigins = (entries) => [...new Set(entries.flatMap((v) => v.needsOrigins || []))];

// The Extensions page URL fragment that has the page install the updates of
// record keys one at a time (popup Update all), and back: updateAllKeys(hash)
// gives the keys of such a fragment, null for any other fragment.
export const updateAllHash = (keys) => `#update=${keys.map(encodeURIComponent).join(",")}`;
export function updateAllKeys(hash) {
  const m = /^#update=(.+)$/s.exec(hash);
  if (!m) return null;
  try {
    return m[1].split(",").map(decodeURIComponent);
  } catch (e) {
    throw new Error(`update all ${hash}: ${e.message}`);
  }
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

// The install-from-file status after the lib's handOffState(token) state
// ("confirmed" | "pending" | null) for watch { version, name, fromVersion: the
// extension's version at the hand-off, or null }, extVersion: the version the
// browser reports now, or null. Returns { kind, text }: "added" on the
// browser's evidence (confirmed, or ended while the browser runs that version
// and ran another at the hand-off; a same-version rebuild is added only by its
// install event, which the page hears itself); "ended" when it ended without
// that evidence; "pending" (notAppliedText) otherwise.
// Versions compare by value (sameVersion): the browser reports a manifest's
// "1.03" as "1.3".
export function fileInstallStatus(state, watch, extVersion) {
  const what = `${watch.name} ${watch.version}`;
  if (state === "confirmed") return { kind: "added", text: `${what} added.` };
  if (state !== null) return { kind: "pending", text: notAppliedText(watch.name, watch.version) };
  if (sameVersion(extVersion, watch.version) && !sameVersion(watch.fromVersion, watch.version)) return { kind: "added", text: `${what} added.` };
  return { kind: "ended", text: `The browser has not reported ${what} as applied, and Extainium no longer follows it. If you still want it, install again.` };
}

// True when management.onInstalled's info is the install of the file
// followed by watch ({ id, version }, or null).
export const isFileInstallEvent = (info, watch) => !!watch && info.id === watch.id && sameVersion(info.version, watch.version);

// True when trackedView entry v's pending hand-off (pendingInstall) is its
// latest build: a GitHub build by its release tag, exactly (another release
// can hold the same manifest version); a store or update-URL build by version
// value (the CRX may spell "1.3" what the update server announced as "1.03").
export function waitingForBrowser(v) {
  if (!v.pendingInstall) return false;
  if (v.source === "github") return v.pendingInstall.tag === v.latest.tag;
  return sameVersion(v.pendingInstall.version, v.latest.version);
}
