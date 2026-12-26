// The access an extension package asks for, and what an update adds to the
// access of the installed extension (before Extainium hands it off, manager.js).
// Pure functions, no chrome.* calls.
//
// An access is { permissions, hosts, scripts }, each a sorted list of strings
// without duplicates:
// - permissions: API permission names; an object permission such as
//   { "usbDevices": [...] } adds its name and one entry per argument,
//   "<name> <canonical JSON>", so a new argument is a new entry;
// - hosts: host permissions (Chromium's explicit hosts), one pattern per
//   scheme, "<scheme>://<host>[:<port>]/*": Chromium ignores their paths;
// - scripts: content script matches (Chromium's scriptable hosts), one
//   pattern per scheme, with their paths.
// Patterns follow Chromium's URLPattern (extensions/common/url_pattern.cc,
// Chromium main 2026-12): host permissions are valid for http, https, file,
// ftp, ws and wss, content script matches for http, https, file and ftp; "*"
// as scheme is http and https; <all_urls> is every scheme valid in its place;
// a port is "*" (also when left out) or 0-65535, a number only with a scheme
// that has a default port; file URLs ignore host and port; hosts may be IPv6
// literals in brackets; a subdomain wildcard never matches an IP address.
// Patterns Chromium would refuse are left out, as Chromium leaves out
// invalid host permissions (an invalid content script match fails the
// install). chrome:// and other schemes need browser switches and are left out.

const HOST_SCHEMES = ["http", "https", "file", "ftp", "ws", "wss"];
const SCRIPT_SCHEMES = ["http", "https", "file", "ftp"];
const DEFAULT_PORT = { http: 80, https: 443, ftp: 21, ws: 80, wss: 443 };

const isIp = (h) => h.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h);

// Pattern p of place ("host" or "script") as a list of one-scheme patterns
// { scheme, host: "*" (any) | name, sub (true for "*.<name>"), port: "*" | digits, path },
// [] when Chromium would refuse it.
function parsePattern(p, place) {
  if (typeof p !== "string") return [];
  const valid = place === "host" ? HOST_SCHEMES : SCRIPT_SCHEMES;
  if (p === "<all_urls>") return valid.map((scheme) => ({ scheme, host: scheme === "file" ? "" : "*", sub: false, port: "*", path: "/*" }));
  const m = /^(\*|[a-z][a-z0-9+.-]*):\/\/(.*)$/is.exec(p);
  if (!m) return [];
  const scheme = m[1].toLowerCase();
  const schemes = scheme === "*" ? ["http", "https"] : valid.includes(scheme) ? [scheme] : [];
  if (!schemes.length) return [];
  const rest = m[2];
  const cut = rest.indexOf("/");
  if (cut < 0) return [];
  const path = place === "host" ? "/*" : rest.slice(cut);
  if (scheme === "file") return [{ scheme, host: "", sub: false, port: "*", path }];
  const hostPort = rest.slice(0, cut).toLowerCase();
  let host;
  let port = "*";
  if (hostPort.startsWith("[")) {
    const end = hostPort.indexOf("]");
    if (end < 0) return [];
    host = hostPort.slice(0, end + 1);
    if (!/^\[[0-9a-f:.]+\]$/.test(host) || (host.match(/:/g) || []).length < 2) return [];
    const after = hostPort.slice(end + 1);
    if (after) {
      if (!after.startsWith(":")) return [];
      port = after.slice(1);
    }
  } else {
    const parts = hostPort.split(":");
    if (parts.length > 2) return [];
    [host] = parts;
    if (parts.length === 2) port = parts[1];
  }
  if (port !== "*") {
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || scheme === "*") return [];
    port = String(Number(port));
  }
  const sub = host.startsWith("*.");
  if (sub) host = host.slice(2);
  if (!host || (host !== "*" && /[*\s/\\?#@]/.test(host)) || (sub && host === "*")) return [];
  return schemes.map((s) => ({ scheme: s, host, sub, port, path }));
}

const format = ({ scheme, host, sub, port, path }) =>
  `${scheme}://${sub ? "*." : ""}${host}${port === "*" ? "" : `:${port}`}${path}`;

// Glob containment: true when every string glob b (with * for any text)
// matches is also matched by glob a. Exact: a subset construction over the
// two patterns' characters plus one character neither uses.
function globCovers(a, b) {
  if (a === b || a === "/*" || a === "*") return true;
  const chars = [...new Set([...a, ...b].filter((c) => c !== "*")), "\u0000"];
  const close = (g, states) => {
    const out = new Set(states);
    for (const s of out) if (g[s] === "*") out.add(s + 1);
    return out;
  };
  const step = (g, states, c) => {
    const next = new Set();
    for (const s of states) {
      if (g[s] === "*") next.add(s);
      else if (s < g.length && g[s] === c) next.add(s + 1);
    }
    return close(g, next);
  };
  const key = (x, y) => `${[...x].sort().join(",")}|${[...y].sort().join(",")}`;
  const start = [close(b, new Set([0])), close(a, new Set([0]))];
  const seen = new Set([key(...start)]);
  const queue = [start];
  while (queue.length) {
    const [bs, as] = queue.shift();
    if (bs.has(b.length) && !as.has(a.length)) return false;
    if (!bs.size) continue;
    for (const c of chars) {
      const pair = [step(b, bs, c), step(a, as, c)];
      const k = key(...pair);
      if (!seen.has(k)) {
        seen.add(k);
        queue.push(pair);
      }
    }
  }
  return true;
}

// True when one-scheme pattern a reaches every URL b reaches.
function coversOne(a, b) {
  if (a.scheme !== b.scheme || !globCovers(a.path, b.path)) return false;
  if (a.scheme === "file") return true;
  if (a.port !== "*" && a.port !== b.port) return false;
  if (a.host === "*") return true;
  if (b.host === "*") return false;
  if (b.host === a.host) return a.sub || !b.sub;
  return a.sub && !isIp(b.host) && b.host.endsWith(`.${a.host}`);
}

const parsedAll = (list, place) => list.flatMap((p) => parsePattern(p, place));
const strings = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === "string") : []);
const isHostEntry = (p) => p === "<all_urls>" || p.includes("://");
const uniqueSorted = (list) => [...new Set(list)].sort();
const canonical = (list, place) => uniqueSorted(parsedAll(list, place).map(format));

// JSON with sorted object keys, so equal arguments read the same.
const canonicalJson = (v) => (Array.isArray(v) ? `[${v.map(canonicalJson).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null");

// The permission entries of a manifest permissions list (strings and objects).
function permissionEntries(raw) {
  const out = [];
  for (const p of raw) {
    if (typeof p === "string") {
      if (p && !isHostEntry(p)) out.push(p);
    } else if (p && typeof p === "object" && !Array.isArray(p)) {
      for (const [name, args] of Object.entries(p).slice(0, 1)) {
        out.push(name);
        for (const arg of Array.isArray(args) ? args : [args]) out.push(`${name} ${canonicalJson(arg)}`);
      }
    }
  }
  return out;
}

// The access manifest (a parsed manifest.json) asks for at install: API
// permissions, host_permissions, for Manifest V2 the host patterns under
// permissions (Manifest V3 grants none from there), and content script
// matches. Optional permissions are not granted at install, so they do not count.
export function accessOf(manifest) {
  const m = manifest && typeof manifest === "object" ? manifest : {};
  const raw = Array.isArray(m.permissions) ? m.permissions : [];
  const mv2 = m.manifest_version !== 3;
  const scripts = Array.isArray(m.content_scripts) ? m.content_scripts : [];
  return {
    permissions: uniqueSorted(permissionEntries(raw)),
    hosts: canonical([...strings(m.host_permissions), ...(mv2 ? strings(raw).filter(isHostEntry) : [])], "host"),
    scripts: canonical(scripts.flatMap((c) => (c && typeof c === "object" ? strings(c.matches) : [])), "script"),
  };
}

// The access chrome.management reports for an installed extension (its
// ExtensionInfo permissions and hostPermissions), or null when it lists
// neither field. Management lists no content script matches (scripts: [])
// and no permission arguments, so those are not known from it.
export function accessOfInstalled(ext) {
  if (!ext || typeof ext !== "object" || (!Array.isArray(ext.permissions) && !Array.isArray(ext.hostPermissions))) return null;
  return { permissions: uniqueSorted(strings(ext.permissions)), hosts: canonical(strings(ext.hostPermissions), "host"), scripts: [] };
}

const listOf = (a, k) => strings(a && a[k]);

// The union of accesses a and b.
export function mergeAccess(a, b) {
  return {
    permissions: uniqueSorted([...listOf(a, "permissions"), ...listOf(b, "permissions")]),
    hosts: canonical([...listOf(a, "hosts"), ...listOf(b, "hosts")], "host"),
    scripts: canonical([...listOf(a, "scripts"), ...listOf(b, "scripts")], "script"),
  };
}

// The patterns of list (parsed) that no pattern of have covers, without those
// another such pattern covers.
function uncovered(list, have) {
  const added = list.filter((p) => !have.some((a) => coversOne(a, p)));
  const kept = added.filter((p, i) => !added.some((q, j) => j !== i && coversOne(q, p) && !(coversOne(p, q) && j > i)));
  return uniqueSorted(kept.map(format));
}

// What access after has that before lacks: the permission entries before
// does not hold; the host permissions that reach a URL before's host
// permissions do not; the content script matches that reach a URL (path
// included) neither before's scripts nor its host permissions reach.
export function accessIncrease(before, after) {
  const held = new Set(listOf(before, "permissions"));
  const beforeHosts = parsedAll(listOf(before, "hosts"), "host");
  const beforeScripts = [...parsedAll(listOf(before, "scripts"), "script"), ...beforeHosts.filter((h) => SCRIPT_SCHEMES.includes(h.scheme))];
  return {
    permissions: uniqueSorted(listOf(after, "permissions").filter((p) => !held.has(p))),
    hosts: uncovered(parsedAll(listOf(after, "hosts"), "host"), beforeHosts),
    scripts: uncovered(parsedAll(listOf(after, "scripts"), "script"), beforeScripts),
  };
}

export const isEmptyAccess = (a) => !listOf(a, "permissions").length && !listOf(a, "hosts").length && !listOf(a, "scripts").length;

// Bidirectional permission/host/script diff between two access objects.
export function accessDiff(before, after) {
  return {
    added: accessIncrease(before, after),
    removed: accessIncrease(after, before),
  };
}

// True when accepted (an increase the user agreed to) includes all of increase.
export const coversAccess = (accepted, increase) => isEmptyAccess(accessIncrease(accepted, increase));

// Chromium's install warnings for API permissions (chrome/app/generated_resources.grd,
// IDS_EXTENSION_PROMPT_WARNING_*), and plain words for some that carry no
// warning; in lower case to follow "Wants new access:".
const PERMISSION_WORDS = {
  activeTab: "use the page you are on when you click it",
  alarms: "schedule tasks",
  bookmarks: "read and change your bookmarks",
  clipboardRead: "read data you copy and paste",
  clipboardWrite: "modify data you copy and paste",
  contentSettings: "change your settings that control websites' access to features such as cookies, JavaScript, plugins, geolocation, microphone, camera etc.",
  contextMenus: "add items to menus",
  cookies: "read and change cookies of the sites it can reach",
  debugger: "access the page debugger backend",
  declarativeNetRequest: "block content on any page",
  declarativeNetRequestFeedback: "read your browsing history",
  desktopCapture: "capture content of your screen",
  downloads: "manage your downloads",
  "downloads.open": "open downloaded files",
  geolocation: "detect your physical location",
  history: "read and change your browsing history",
  idle: "detect when you are away from the device",
  management: "manage your apps, extensions, and themes",
  nativeMessaging: "communicate with cooperating native applications",
  notifications: "display notifications",
  offscreen: "open hidden pages",
  privacy: "change your privacy-related settings",
  proxy: "read and change all your data on all websites",
  scripting: "insert scripts into the sites it can reach",
  sidePanel: "show a side panel",
  storage: "store data in the browser",
  tabs: "read your browsing history",
  topSites: "read a list of your most frequently visited websites",
  unlimitedStorage: "store an unlimited amount of data",
  webNavigation: "read your browsing history",
  webRequest: "see the network requests of the sites it can reach",
  webRequestBlocking: "block or change the network requests of the sites it can reach",
};

function permissionWords(p) {
  const space = p.indexOf(" ");
  if (space > 0) return `use "${p.slice(0, space)}" with ${p.slice(space + 1)}`;
  return PERMISSION_WORDS[p] || `use the browser's "${p}" feature`;
}

// The sites of parsed one-scheme patterns, one label per site (host, port,
// path for scripts) with its schemes: "all websites", "all <name> sites",
// "<name>", "local files", then ":<port>", the path unless "/*", and the
// schemes unless they are http and https.
function siteLabels(patterns, withPath) {
  const groups = new Map();
  for (const p of patterns) {
    const name = p.scheme === "file" ? "local files" : p.host === "*" ? "all websites" : p.sub ? `all ${p.host} sites` : p.host;
    const label = `${name}${p.port === "*" ? "" : `:${p.port}`}${withPath && p.path !== "/*" ? ` (path ${p.path})` : ""}`;
    if (!groups.has(label)) groups.set(label, new Set());
    groups.get(label).add(p.scheme);
  }
  return [...groups].map(([label, schemes]) => {
    const list = HOST_SCHEMES.filter((s) => schemes.has(s));
    const web = schemes.has("http") && schemes.has("https");
    const others = list.filter((s) => !(web && (s === "http" || s === "https")) && s !== "file");
    if (!others.length) return label;
    return web ? `${label} (also over ${others.join(", ")})` : `${label} (over ${others.join(", ")} only)`;
  });
}

// increase in plain words: a list of phrases naming everything in it: every
// site with its port, path and schemes, then each permission. Phrases that
// read the same appear once. scriptsUnknown (a review's) says that the
// installed version's content script sites are not known.
export function describeAccess(increase) {
  const phrases = [];
  const hosts = parsedAll(listOf(increase, "hosts"), "host");
  const scripts = parsedAll(listOf(increase, "scripts"), "script");
  if (hosts.length) phrases.push(`read and change data on ${siteLabels(hosts, false).join(", ")}`);
  if (scripts.length) {
    phrases.push(`run scripts in pages on ${siteLabels(scripts, true).join(", ")}${increase.scriptsUnknown
      ? " (Extainium cannot see where the installed version runs its scripts, so this may not be new)" : ""}`);
  }
  for (const p of listOf(increase, "permissions")) phrases.push(permissionWords(p));
  return [...new Set(phrases)];
}
