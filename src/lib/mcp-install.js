// The MCP tools install_update and install_release. The service worker has no
// object URLs and Titanium installs only from an extension page's download
// (install.js), so the worker opens src/mcp-install.html for the hand-off and
// answers the tool with what it gave. The browser's "Add extension?" prompt
// and Extainium's access review stay the user's: no request carries an accepted
// access, and no answer says "installed", only what the browser reported.

import { handingOffLatest, offersUpdate } from "./manager.js";
import { isReleaseSource } from "./forges.js";
import { sameVersion } from "./releases.js";

export const INSTALL_PAGE = "mcp-install.html";
// Page to worker: TAKE_REQUEST { token } is answered with the request (once),
// REPORT_RESULT { token, result | error } ends it.
export const TAKE_REQUEST = "mcp-install-take";
export const REPORT_RESULT = "mcp-install-result";
// How long a tool call waits for the page: on desktop the hand-off lasts until
// the user answers the browser's prompt. Below the adapter's request timeout
// (mcp/server.js, 30 s), so the client gets an answer.
export const installPageTiming = { answerMs: 20_000 };

const coded = (code, message) => Object.assign(new Error(message), { code });

// The parts of an install error the worker needs, as a message can carry them.
export const errorParts = (e) => ({ message: e.message, code: e.code, neededOrigins: e.neededOrigins, held: e.held, handOffToken: e.handOffToken });

// Worker: runs request ({ key } for the offered update, { key, release: true,
// tag? } for a release) in a new extension tab. Resolves with the manager's
// result (null: no update offered any more), or { inProgress: true } when the
// page took it and has not ended by the deadline; it then goes on by itself.
// The request lives here only: a page without its token, opened again or
// after the call ended gets nothing.
export async function installInPage(request) {
  const token = crypto.randomUUID();
  const page = chrome.runtime.getURL(INSTALL_PAGE);
  const { promise, resolve, reject } = Promise.withResolvers();
  let taken = false;
  let tabId = null;
  const onMessage = (msg, sender, respond) => {
    if (!msg || msg.token !== token || sender.id !== chrome.runtime.id) return;
    if (tabId === null || sender.tab?.id !== tabId || String(sender.url).split("#")[0] !== page) return;
    if (msg.type === TAKE_REQUEST && !taken) {
      taken = true;
      respond(request);
    } else if (msg.type === REPORT_RESULT && taken) {
      if (msg.error) reject(Object.assign(new Error(msg.error.message), msg.error));
      else resolve(msg.result);
    }
  };
  const onRemoved = (id) => {
    if (id === tabId) reject(coded("INSTALL_PAGE_CLOSED", `install ${request.key}: its Extainium tab was closed before the hand-off ended; list_tracked shows whether the browser has it`));
  };
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.tabs.onRemoved.addListener(onRemoved);
  const timer = setTimeout(() => {
    if (taken) resolve({ inProgress: true });
    else reject(coded("INSTALL_PAGE_TIMEOUT", `install ${request.key}: the Extainium tab for the hand-off did not start`));
  }, installPageTiming.answerMs);
  try {
    tabId = (await chrome.tabs.create({ url: `${page}#${token}` })).id;
    return await promise;
  } finally {
    clearTimeout(timer);
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  }
}

// Why trackedView entry v's update is not handed off. reason: "current" (the
// only one that is alreadyUpToDate), "paused" or "waiting" (hold),
// "in-progress" (the browser has it and has not reported an install),
// "no-prompt" (it has it, and no prompt held it), "identity-change",
// "not-installed", "unavailable" (no installable build known: state says
// more) or "changed" (offered again since).
function notHandedOff(v) {
  const no = (reason, message, more = {}) => ({
    handedOff: false, reason, state: v.state, ...more, ...(v.pendingInstall ? { pendingInstall: v.pendingInstall } : {}), message,
  });
  if (v.hold) {
    return no(v.hold.kind, v.hold.kind === "paused" ? "Updates are paused for this extension."
      : `The update is held back until ${new Date(v.hold.until).toISOString()} (minimum release age).`, { hold: v.hold });
  }
  if (v.state === "current") return no("current", "The latest known version is installed.", { alreadyUpToDate: true });
  if (v.state === "identity-change") {
    return no("identity-change", "The release would install as another extension. Review it in Extainium.", { identityChange: v.record.identityChange });
  }
  if (v.state === "not-applied" || (["update", "not-installed"].includes(v.state) && handingOffLatest(v))) {
    return v.pendingInstall.noPrompt
      ? no("no-prompt", "The browser took the file, apparently without an install prompt, and has not applied it. See its card in Extainium.")
      : no("in-progress", "The browser already has this version and has not reported an install. Its prompt may be open, cancelled, or accepted and waiting for a restart. install_release hands it off again.", { inProgress: true });
  }
  if (v.state === "not-installed") return no("not-installed", "The extension is not installed, so there is no update. Use install_release.");
  if (offersUpdate(v)) return no("changed", "The update changed during the call. Try again.");
  return no("unavailable", "Extainium knows no installable update for this extension.");
}

const needsPermission = (origins) => ({
  handedOff: false, reason: "needs-permission", needsPermission: true, origins,
  message: `Host permission required (${origins.join(", ")}). Open Extainium Options to grant access.`,
});
const needsReview = (accessReview) => ({
  handedOff: false, reason: "needs-access-review", needsAccessReview: true, accessReview,
  message: "This version requests new permissions. Review and confirm it in Extainium.",
});

// v's stored access review, unless it is of another build or installed
// version than the offered update's (the hand-off then compares again).
function reviewOfUpdate({ record, latest, ext, source }) {
  const r = record && record.accessReview;
  if (!r) return null;
  if (latest && (isReleaseSource(source) ? r.tag !== latest.tag : !sameVersion(r.version, latest.version))) return null;
  return ext && !sameVersion(ext.version, r.fromVersion) ? null : r;
}

async function viewOf(key, d) {
  const view = (await d.trackedView()).find((v) => v.key === key);
  if (!view) throw new Error(`Tracked extension not found: ${key}`);
  return view;
}

const HAND_OFF_MESSAGES = {
  pending: "CRX handed off to the browser, which has not reported an install. Confirm its install prompt if shown.",
  confirmed: "CRX handed off, and the browser reported this version.",
  "no-prompt": "CRX handed off, but apparently no install prompt appeared: the browser may have saved or refused the file. See its card in Extainium.",
  ended: "CRX handed off, and Extainium no longer follows it. Compare installedVersion with version.",
};

// The tool's answer for the hand-off run() makes. d: the bridge's dispatch deps.
async function handOffAnswer(key, d, run) {
  let res;
  try {
    res = await run();
  } catch (e) {
    if (e.neededOrigins?.length) return needsPermission(e.neededOrigins);
    if (e.held) return notHandedOff(await viewOf(key, d));
    // Bookkeeping failed after the download started: a retry could prompt twice.
    if (e.handOffToken) e.message += "; the browser may still show its install prompt";
    throw e;
  }
  if (!res) return notHandedOff(await viewOf(key, d));
  if (res.accessReview) return needsReview(res.accessReview);
  if (res.securityReview) {
    return {
      handedOff: false, reason: "needs-security-review", needsSecurityReview: true,
      message: "The package scan requires review in Extainium. Nothing was handed to the browser.",
    };
  }
  if (res.inProgress) {
    const { state, pendingInstall } = await viewOf(key, d);
    return {
      handedOff: false, reason: "in-progress", inProgress: true, state, pendingInstall,
      message: "The hand-off goes on in its Extainium tab. Answer the browser's install prompt if shown; list_tracked shows the outcome.",
    };
  }
  // The browser's evidence for this very hand-off, and the version it runs now.
  const handOffState = (await d.handOffState(res.token)) || "ended";
  const { ext } = await viewOf(key, d);
  return {
    handedOff: true, handOffState, extensionId: res.extensionId, version: res.version, installedVersion: ext ? ext.version : null,
    name: res.name, message: HAND_OFF_MESSAGES[handOffState],
  };
}

export async function installUpdateTool(key, d) {
  const view = await viewOf(key, d);
  if (view.needsOrigins && view.needsOrigins.length) return needsPermission(view.needsOrigins);
  if (!offersUpdate(view)) return notHandedOff(view);
  const review = reviewOfUpdate(view);
  if (review) return needsReview(review);
  return handOffAnswer(key, d, () => d.installUpdate(key));
}

export async function installReleaseTool(key, tag, d) {
  const view = await viewOf(key, d);
  if (view.needsOrigins && view.needsOrigins.length) return needsPermission(view.needsOrigins);
  return handOffAnswer(key, d, () => d.installRelease(key, tag));
}
