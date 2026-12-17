// Decisions of the extension pages (options.js, popup.js) that need no DOM, so
// the node tests cover them (test/ui-logic.test.js). Imports only from lib/.

import { CWS_ORIGINS, parseSourceInput } from "./lib/sources.js";

// "https://host/*" -> "host".
export const hostOf = (origin) => origin.replace(/^[a-z]+:\/\//, "").replace(/\/\*?$/, "");

// The host permissions the Add form requests in its submit gesture for input:
// a Chrome Web Store link or ID is checked at once and needs the store's
// hosts; anything else needs none (input that does not parse fails in addRepo).
export function addOrigins(input) {
  let parsed;
  try {
    parsed = parseSourceInput(input);
  } catch {
    return [];
  }
  return parsed.source === "cws" ? [...CWS_ORIGINS]
    : parsed.source === "updateUrl" ? [new URL(parsed.updateUrl).origin + "/*"] : [];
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
export function fileInstallStatus(state, watch, extVersion) {
  const what = `${watch.name} ${watch.version}`;
  if (state === "confirmed") return { kind: "added", text: `${what} added.` };
  if (state !== null) return { kind: "pending", text: notAppliedText(watch.name, watch.version) };
  if (extVersion === watch.version && watch.fromVersion !== watch.version) return { kind: "added", text: `${what} added.` };
  return { kind: "ended", text: `The browser has not reported ${what} as applied, and Extainium no longer follows it. If you still want it, install again.` };
}

// A store link may refer to a GitHub-managed ID as well as a store record.
export function listingPresentation(managed, installed) {
  return managed
    ? { label: "Open in Extainium", badge: "✓" }
    : { label: installed ? "Track this extension" : "Add to Extainium", badge: "+" };
}

export function storeTrackingChanged(changes) {
  return Object.entries(changes).some(([key, { oldValue, newValue }]) =>
    key.startsWith("repo:") && (oldValue?.extensionId || oldValue?.id) !== (newValue?.extensionId || newValue?.id));
}
