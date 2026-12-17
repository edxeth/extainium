// The access an extension package asks for, and what an update adds to the
// access of the installed extension (before Extainium hands it off, manager.js).
// Pure functions, no chrome.* calls.
//
// An access is { permissions: [API permission name], hosts: [host pattern] },
// both sorted and without duplicates. Host patterns are kept in a canonical
// form "<scheme>://<host>[:<port>]/*" with scheme "*", "http" or "https":
// Chromium's permission warnings name sites, not paths, so paths are dropped;
// "<all_urls>" is "*://*/*" and ws / wss count as http / https (the same
// sites). file:// and other schemes are dropped: file access needs the user's
// own "Allow access to file URLs" switch, whatever an update asks for.

const WEB = ["http", "https"];

// A host pattern as { schemes: ["http"|"https"], host: "*" | name, sub: true
// for "*.<host>", port: "*" | digits }, or null when it is no web pattern
// Chromium would accept (Chromium ignores those too).
function parsePattern(p) {
  if (typeof p !== "string") return null;
  if (p === "<all_urls>") return { schemes: WEB, host: "*", sub: false, port: "*" };
  const m = /^(\*|https?|wss?):\/\/([^/?#]*)(\/.*)?$/i.exec(p.trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const schemes = scheme === "*" ? WEB : [scheme.startsWith("ws") ? scheme.replace("ws", "http") : scheme];
  const hp = /^(\*|\*\.[^*:]+|[^*:]+)(?::(\*|\d{1,5}))?$/.exec(m[2].toLowerCase());
  if (!hp) return null;
  const sub = hp[1].startsWith("*.");
  const host = sub ? hp[1].slice(2) : hp[1];
  if (!host || /[\s\\]/.test(host)) return null;
  return { schemes, host, sub, port: hp[2] || "*" };
}

const format = ({ schemes, host, sub, port }) =>
  `${schemes.length > 1 ? "*" : schemes[0]}://${sub ? "*." : ""}${host}${port === "*" ? "" : `:${port}`}/*`;

// True when pattern a (parsed) reaches every URL of scheme s that b reaches.
function coversOne(a, b, s) {
  if (!a.schemes.includes(s)) return false;
  if (a.port !== "*" && a.port !== b.port) return false;
  if (a.host === "*") return true;
  if (a.sub) return b.host === a.host || b.host.endsWith(`.${a.host}`);
  return !b.sub && b.host === a.host;
}

const parsedHosts = (hosts) => hosts.map(parsePattern).filter(Boolean);

// True when the patterns of set (parsed) together reach every URL b reaches.
const coveredBy = (set, b) => b.schemes.every((s) => set.some((a) => coversOne(a, b, s)));

const strings = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === "string") : []);
const isHostEntry = (p) => p === "<all_urls>" || p.includes("://");
const uniqueSorted = (list) => [...new Set(list)].sort();
const canonicalHosts = (list) => uniqueSorted(parsedHosts(list).map(format));

// The access manifest (a parsed manifest.json) asks for at install: API
// permissions, host_permissions, for Manifest V2 the host patterns under
// permissions (Manifest V3 grants none from there), and content script
// matches. Optional permissions are not granted at install, so they do not count.
// An object entry of permissions (e.g. { "usbDevices": [...] }) counts by its key.
// scripts: false leaves content script matches out, to compare with
// chrome.management's hostPermissions, which list none (explicit hosts only).
export function accessOf(manifest, { scripts: withScripts = true } = {}) {
  const m = manifest && typeof manifest === "object" ? manifest : {};
  const raw = Array.isArray(m.permissions) ? m.permissions : [];
  const named = raw.flatMap((p) => (typeof p === "string" ? [p] : p && typeof p === "object" && !Array.isArray(p) ? Object.keys(p).slice(0, 1) : []));
  const mv2 = m.manifest_version !== 3;
  const scripts = Array.isArray(m.content_scripts) ? m.content_scripts : [];
  return {
    permissions: uniqueSorted(named.filter((p) => p && !isHostEntry(p))),
    hosts: canonicalHosts([
      ...strings(m.host_permissions),
      ...(mv2 ? named.filter(isHostEntry) : []),
      ...(withScripts ? scripts.flatMap((c) => (c && typeof c === "object" ? strings(c.matches) : [])) : []),
    ]),
  };
}

// The access chrome.management reports for an installed extension (its
// ExtensionInfo permissions and hostPermissions), or null when it lists
// neither field (the browser gave no data).
export function accessOfInstalled(ext) {
  if (!ext || typeof ext !== "object" || (!Array.isArray(ext.permissions) && !Array.isArray(ext.hostPermissions))) return null;
  return { permissions: uniqueSorted(strings(ext.permissions)), hosts: canonicalHosts(strings(ext.hostPermissions)) };
}

// The union of accesses a and b.
export function mergeAccess(a, b) {
  return { permissions: uniqueSorted([...a.permissions, ...b.permissions]), hosts: canonicalHosts([...a.hosts, ...b.hosts]) };
}

// What access after has that before lacks: the permissions before does not
// hold, and the host patterns of after that reach a URL before's patterns
// together do not; a reported pattern that another reported one covers is
// left out.
export function accessIncrease(before, after) {
  const held = new Set(before.permissions);
  const have = parsedHosts(before.hosts);
  const added = parsedHosts(after.hosts).filter((p) => !coveredBy(have, p));
  const kept = added.filter((p, i) => !added.some((q, j) => j !== i && coveredBy([q], p) && !(coveredBy([p], q) && j > i)));
  return {
    permissions: uniqueSorted(after.permissions.filter((p) => !held.has(p))),
    hosts: uniqueSorted(kept.map(format)),
  };
}

// True when accepted (an increase the user agreed to) includes all of increase.
export function coversAccess(accepted, increase) {
  const ok = new Set(accepted.permissions);
  const hosts = parsedHosts(accepted.hosts);
  return increase.permissions.every((p) => ok.has(p)) && parsedHosts(increase.hosts).every((p) => coveredBy(hosts, p));
}

export const isEmptyAccess = (a) => !a.permissions.length && !a.hosts.length;

// Chromium's install warnings for API permissions (chrome/app/generated_resources.grd,
// IDS_EXTENSION_PROMPT_WARNING_*), in lower case to follow "Wants new access:".
// Permissions Chromium shows no warning for are named as they are.
const PERMISSION_WORDS = {
  bookmarks: "read and change your bookmarks",
  clipboardRead: "read data you copy and paste",
  clipboardWrite: "modify data you copy and paste",
  contentSettings: "change your settings that control websites' access to features such as cookies, JavaScript, plugins, geolocation, microphone, camera etc.",
  debugger: "access the page debugger backend",
  declarativeNetRequest: "block content on any page",
  declarativeNetRequestFeedback: "read your browsing history",
  desktopCapture: "capture content of your screen",
  downloads: "manage your downloads",
  "downloads.open": "open downloaded files",
  geolocation: "detect your physical location",
  history: "read and change your browsing history",
  management: "manage your apps, extensions, and themes",
  nativeMessaging: "communicate with cooperating native applications",
  notifications: "display notifications",
  privacy: "change your privacy-related settings",
  proxy: "read and change all your data on all websites",
  tabs: "read your browsing history",
  topSites: "read a list of your most frequently visited websites",
  webNavigation: "read your browsing history",
};

const MAX_SITES = 4;
const siteName = (p) => (p.host === "*" ? null : p.sub ? `all ${p.host} sites` : p.host);

// increase in plain words: a list of phrases, the sites first ("read and
// change data on all websites" or on the named sites), then each permission;
// phrases that read the same appear once.
export function describeAccess(increase) {
  const hosts = parsedHosts(increase.hosts);
  const phrases = [];
  if (hosts.some((p) => p.host === "*")) phrases.push("read and change data on all websites");
  else if (hosts.length) {
    const sites = [...new Set(hosts.map(siteName))];
    const shown = sites.length > MAX_SITES + 1 ? [...sites.slice(0, MAX_SITES), `${sites.length - MAX_SITES} more sites`] : sites;
    phrases.push(`read and change data on ${shown.join(", ")}`);
  }
  for (const p of increase.permissions) phrases.push(PERMISSION_WORDS[p] || `the "${p}" permission`);
  return [...new Set(phrases)];
}
