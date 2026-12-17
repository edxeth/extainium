// The access comparison of an update (src/lib/access.js): what a new package's
// manifest asks for beyond what the installed extension holds. The host model
// below follows Chromium's URLPattern (extensions/common/url_pattern.cc and its
// unit tests, Chromium main; researcher notes chromium-extension-permission-
// semantics-20261217-165827): host permissions ignore paths and are valid for
// http, https, file, ftp, ws, wss; content script matches keep their paths and
// are valid for http, https, file, ftp; "*" as scheme is http and https only;
// <all_urls> is every scheme valid in its place; a port is "*" or a number;
// subdomain wildcards never match IP addresses; file URLs ignore the host.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { accessIncrease, accessOf, accessOfInstalled, coversAccess, describeAccess, isEmptyAccess, mergeAccess } from "../src/lib/access.js";

const NONE = { permissions: [], hosts: [], scripts: [] };
const HOST_SCHEMES = ["http", "https", "file", "ftp", "ws", "wss"];
const SCRIPT_SCHEMES = ["http", "https", "file", "ftp"];
const DEFAULT_PORT = { http: 80, https: 443, ftp: 21, ws: 80, wss: 443 };

// ---- An independent model: does pattern p (in a host or script place) match url? ----
// url: { scheme, host, port: effective port number (file: 0), path }.
const isIp = (h) => h.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(h);
const globMatches = (glob, s) => new RegExp(`^${glob.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(s);
function patternMatches(p, url, place) {
  const valid = place === "host" ? HOST_SCHEMES : SCRIPT_SCHEMES;
  if (!valid.includes(url.scheme)) return false;
  if (p === "<all_urls>") return true;
  const m = /^(\*|[a-z]+):\/\/(\[[^\]]*\]|[^/:]*)(?::(\*|\d+))?(\/.*)$/.exec(p);
  if (!m) return false;
  const [, scheme, host, port, path] = m;
  if (scheme === "*" ? !["http", "https"].includes(url.scheme) : scheme !== url.scheme) return false;
  if (place === "script" && !globMatches(path, url.path)) return false;
  if (url.scheme === "file") return true;
  if (port !== undefined && port !== "*" && Number(port) !== url.port) return false;
  if (host === "*") return true;
  if (host.startsWith("*.")) return url.host === host.slice(2) || (!isIp(url.host) && url.host.endsWith(host.slice(1)));
  return url.host === host;
}

const BASES = ["x.com", "y.org"];
const IPS = ["[::1]", "[2001:db8::1]", "127.0.0.1"];
const nameArb = fc.oneof(
  fc.constantFrom(...BASES),
  fc.tuple(fc.constantFrom("a", "b"), fc.constantFrom(...BASES)).map(([l, b]) => `${l}.${b}`),
  fc.tuple(fc.constantFrom("a", "b"), fc.constantFrom("a", "b"), fc.constantFrom(...BASES)).map(([l, k, b]) => `${l}.${k}.${b}`),
);
const hostArb = fc.oneof({ arbitrary: fc.constant("*"), weight: 1 }, { arbitrary: nameArb, weight: 3 },
  { arbitrary: nameArb.map((h) => `*.${h}`), weight: 3 }, { arbitrary: fc.constantFrom(...IPS), weight: 1 });
const PATHS = ["/*", "/", "/a*", "/a/*", "/a/b", "/*b", "/a*b"];
// A valid pattern for place: Chromium accepts a number port only with a scheme that has a default port.
const patternArb = (place) => fc.oneof(
  { arbitrary: fc.constant("<all_urls>"), weight: 1 },
  { arbitrary: fc.constantFrom(...PATHS).map((path) => `file://${path}`), weight: 1 },
  {
    arbitrary: fc.record({
      scheme: fc.constantFrom("*", ...(place === "host" ? HOST_SCHEMES : SCRIPT_SCHEMES).filter((s) => s !== "file")),
      host: hostArb,
      port: fc.constantFrom("", ":*", ":8080", ":default"),
      path: fc.constantFrom(...PATHS),
    }).map(({ scheme, host, port, path }) => {
      const p = port === ":default" ? (scheme === "*" ? "" : `:${DEFAULT_PORT[scheme]}`) : scheme === "*" && port === ":8080" ? "" : port;
      return `${scheme}://${host}${p}${path}`;
    }),
    weight: 8,
  },
);
const permArb = fc.constantFrom("storage", "tabs", "downloads", "history", "alarms", "scripting");
const manifestArb = fc.record({
  mv: fc.constantFrom(2, 3),
  perms: fc.uniqueArray(permArb, { maxLength: 4 }),
  hosts: fc.array(patternArb("host"), { maxLength: 4 }),
  scripts: fc.array(patternArb("script"), { maxLength: 3 }),
}).map(({ mv, perms, hosts, scripts }) => (mv === 3
  ? { manifest_version: 3, permissions: perms, host_permissions: hosts, content_scripts: scripts.length ? [{ matches: scripts, js: ["c.js"] }] : undefined }
  : { manifest_version: 2, permissions: [...perms, ...hosts], content_scripts: scripts.length ? [{ matches: scripts, js: ["c.js"] }] : undefined }));
const rawHosts = (m) => [...(m.host_permissions || []), ...(m.manifest_version === 2 ? m.permissions.filter((p) => p.includes("://") || p === "<all_urls>") : [])];
const rawScripts = (m) => (m.content_scripts || []).flatMap((c) => c.matches);
const rawPerms = (m) => m.permissions.filter((p) => !p.includes("://") && p !== "<all_urls>");

// Every URL the generated patterns can tell apart.
const UNIVERSE = (() => {
  const hosts = new Set(["fresh.net", ...IPS]);
  for (const b of BASES) for (const h of [b, `a.${b}`, `b.${b}`, `a.a.${b}`, `a.b.${b}`, `b.a.${b}`, `b.b.${b}`]) hosts.add(h).add(`q.${h}`);
  const paths = ["/", "/a", "/a/", "/a/b", "/ab", "/b", "/z", "/zb", "/a/zb", "/azb", "/a/b/c"];
  const urls = [];
  for (const scheme of HOST_SCHEMES) {
    if (scheme === "file") { for (const path of paths) urls.push({ scheme, host: "", port: 0, path }); continue; }
    for (const host of hosts) for (const port of [DEFAULT_PORT[scheme], 8080, 9090]) for (const path of paths) urls.push({ scheme, host, port, path });
  }
  return urls;
})();
// The URLs a manifest's explicit hosts reach, and those its scripts or hosts reach (Chromium's effective hosts).
const reachedBy = (patterns, place) => UNIVERSE.filter((u) => patterns.some((p) => patternMatches(p, u, place)));
const explicitOf = (m) => new Set(reachedBy(rawHosts(m), "host"));
const scriptableOf = (m) => new Set([...reachedBy(rawScripts(m), "script"), ...explicitOf(m)]);

test("identical manifests report no new access", () => {
  fc.assert(fc.property(manifestArb, (m) => {
    assert.deepEqual(accessIncrease(accessOf(m), accessOf(structuredClone(m))), NONE);
  }));
});

test("an update that asks for a subset of the installed access reports nothing", () => {
  fc.assert(fc.property(manifestArb, fc.func(fc.boolean()), (m, keep) => {
    const sub = { ...m, permissions: m.permissions.filter((p, i) => keep(i)), host_permissions: (m.host_permissions || []).filter((p, i) => keep(i + 10)),
      content_scripts: m.content_scripts && [{ matches: m.content_scripts[0].matches.filter((p, i) => keep(i + 20)), js: ["c.js"] }] };
    assert.deepEqual(accessIncrease(accessOf(m), accessOf(sub)), NONE);
  }));
});

// Explicit hosts: new exactly where the update's host permissions reach URLs the installed ones do not.
test("host permissions are new exactly where they reach URLs the installed host permissions cannot", () => {
  fc.assert(fc.property(manifestArb, manifestArb, (old, next) => {
    const added = accessIncrease(accessOf(old), accessOf(next)).hosts;
    const before = explicitOf(old);
    const wanted = [...explicitOf(next)].filter((u) => !before.has(u));
    for (const u of wanted) assert.ok(added.some((p) => patternMatches(p, u, "host")), `${JSON.stringify(u)} is new and not reported in ${JSON.stringify(added)}`);
    for (const p of added) assert.ok(wanted.some((u) => patternMatches(p, u, "host")), `${p} reported, but reaches nothing new`);
  }));
});

// Content scripts: new exactly where they reach URLs (with paths) that neither the installed scripts nor its host permissions reach.
test("content script matches are new exactly where they reach URLs the installed scripts and hosts cannot", () => {
  fc.assert(fc.property(manifestArb, manifestArb, (old, next) => {
    const added = accessIncrease(accessOf(old), accessOf(next)).scripts;
    const before = scriptableOf(old);
    const wanted = reachedBy(rawScripts(next), "script").filter((u) => !before.has(u));
    for (const u of wanted) assert.ok(added.some((p) => patternMatches(p, u, "script")), `${JSON.stringify(u)} is new and not reported in ${JSON.stringify(added)}`);
    for (const p of added) assert.ok(wanted.some((u) => patternMatches(p, u, "script")), `${p} reported, but reaches nothing new`);
  }));
});

test("API permissions are new exactly when the installed manifest lacks them", () => {
  fc.assert(fc.property(manifestArb, manifestArb, (old, next) => {
    const want = [...new Set(rawPerms(next))].filter((p) => !rawPerms(old).includes(p)).sort();
    assert.deepEqual(accessIncrease(accessOf(old), accessOf(next)).permissions, want);
  }));
});

test("a broader update reports at least what a narrower one does, and more installed access never reports more", () => {
  fc.assert(fc.property(manifestArb, manifestArb, manifestArb, (old, next, extra) => {
    const base = accessOf(old);
    const narrow = accessIncrease(base, accessOf(next));
    const broad = accessIncrease(base, mergeAccess(accessOf(next), accessOf(extra)));
    assert.ok(coversAccess(broad, narrow), `${JSON.stringify(broad)} reports less than ${JSON.stringify(narrow)}`);
    const less = accessIncrease(mergeAccess(base, accessOf(extra)), accessOf(next));
    assert.ok(coversAccess(narrow, less), `more installed access reported ${JSON.stringify(less)} beyond ${JSON.stringify(narrow)}`);
  }));
});

test("an accepted increase covers every increase it contains and nothing more", () => {
  fc.assert(fc.property(manifestArb, manifestArb, (old, next) => {
    const added = accessIncrease(accessOf(old), accessOf(next));
    assert.ok(coversAccess(added, added));
    assert.ok(coversAccess(added, NONE));
    assert.equal(coversAccess(added, mergeAccess(added, { permissions: ["nativeMessaging"], hosts: [], scripts: [] })), false);
  }));
});

// Stored accesses are read back from their canonical strings (lastAccess, reviews).
test("an access survives its stored form", () => {
  fc.assert(fc.property(manifestArb, (m) => {
    const a = accessOf(m);
    assert.deepEqual(accessIncrease(a, JSON.parse(JSON.stringify(a))), NONE);
    assert.deepEqual(accessIncrease(JSON.parse(JSON.stringify(a)), a), NONE);
  }));
});

// Review F2, F3: the cases the first comparator missed.
test("path, capability, scheme, file and IPv6 changes count", () => {
  const scripts = (...matches) => ({ manifest_version: 3, content_scripts: [{ matches }] });
  const hosts = (...h) => ({ manifest_version: 3, host_permissions: h });
  const grows = (a, b) => !isEmptyAccess(accessIncrease(accessOf(a), accessOf(b)));
  assert.ok(grows(scripts("https://example.com/public/*"), scripts("https://example.com/*")), "a script path broadened");
  assert.ok(grows(scripts("https://example.com/*"), hosts("https://example.com/*")), "a script site becomes a host permission");
  assert.ok(!grows(hosts("https://example.com/*"), scripts("https://example.com/*")), "a script on a host the extension holds");
  assert.ok(grows(hosts("*://*/*"), hosts("<all_urls>")), "<all_urls> adds file, ftp, ws, wss");
  assert.ok(grows(hosts("https://example.com/*"), hosts("wss://example.com/*")));
  assert.ok(grows(hosts(), hosts("file:///*")));
  assert.ok(grows(hosts(), hosts("http://[2607:f8b0:4005:805::200e]/*")));
  assert.ok(grows(hosts("https://*.example.com/*"), hosts("https://example.com:8443/*")) === false);
  assert.ok(grows(hosts("https://example.com:443/*"), hosts("https://example.com/*")), "a port opened to all ports");
  assert.ok(!grows(hosts("<all_urls>"), hosts("https://*/*", "ws://x.com/*", "file:///a/*")));
  assert.ok(grows(hosts("*://*.example.com/*"), hosts("https://[::1]/*")), "a domain wildcard does not reach an IP address");
  assert.ok(grows(hosts("https://*.127.0.0.1/*"), hosts("https://127.0.0.1/*")) === false, "an exact IP host still matches");
  assert.ok(grows(scripts("https://*.0.1/*"), scripts("https://127.0.0.1/*")), "a subdomain wildcard never reaches an IP address");
});

// Review F4: object permissions count by their arguments (usbDevices, socket).
test("an object permission with a new argument counts", () => {
  const usb = (...devices) => ({ manifest_version: 2, permissions: [{ usbDevices: devices }] });
  const a = accessOf(usb({ vendorId: 1000, productId: 1 }));
  assert.ok(!isEmptyAccess(accessIncrease(a, accessOf(usb({ vendorId: 1000, productId: 1 }, { vendorId: 1000, productId: 2 })))));
  assert.ok(isEmptyAccess(accessIncrease(a, accessOf(usb({ productId: 1, vendorId: 1000 })))), "key order does not matter");
  // chrome.management reports only the name: its arguments are not known to be held.
  assert.ok(!isEmptyAccess(accessIncrease(accessOfInstalled({ permissions: ["usbDevices"], hostPermissions: [] }), a)));
});

// Chromium: MV3 grants no hosts listed under permissions; optional permissions are not granted at install.
test("hosts count from host_permissions (MV3) and permissions (MV2), scripts from content scripts, never optional ones", () => {
  assert.deepEqual(accessOf({ manifest_version: 3, permissions: ["https://a.com/*", "storage"], optional_permissions: ["downloads"], optional_host_permissions: ["<all_urls>"] }),
    { permissions: ["storage"], hosts: [], scripts: [] });
  assert.equal(accessOf({ manifest_version: 2, permissions: ["https://a.com/*", "tabs"] }).hosts.length, 1);
  assert.deepEqual(accessOf({ manifest_version: 3, content_scripts: [{ matches: ["https://b.com/x/*"] }] }).scripts, ["https://b.com/x/*"]);
});

test("manifests and management data of any shape read without throwing, as lists of strings", () => {
  fc.assert(fc.property(fc.anything(), (junk) => {
    for (const a of [accessOf(junk), accessOf({ manifest_version: 2, permissions: junk, host_permissions: junk, content_scripts: junk }), accessOfInstalled(junk) || NONE]) {
      for (const k of ["permissions", "hosts", "scripts"]) assert.ok(Array.isArray(a[k]) && a[k].every((p) => typeof p === "string"), k);
    }
  }));
});

test("installed access is read from chrome.management, or null when it lists neither field", () => {
  const installed = accessOfInstalled({ id: "x", permissions: ["storage", "tabs"], hostPermissions: ["https://a.com/*"] });
  assert.deepEqual(accessIncrease(installed, accessOf({ manifest_version: 3, permissions: ["tabs"], host_permissions: ["https://a.com/*"] })), NONE);
  assert.equal(accessOfInstalled({ id: "x" }), null);
});

// Review F7: Install anyway approves what the description names, so it names all of it.
test("the description names every reported site, scheme, port and path", () => {
  fc.assert(fc.property(manifestArb, manifestArb, (old, next) => {
    const added = accessIncrease(accessOf(old), accessOf(next));
    const text = describeAccess(added).join("; ");
    for (const p of [...added.hosts, ...added.scripts]) {
      const m = /^([a-z]+):\/\/(\[[^\]]*\]|[^/:]*)(?::(\d+))?(\/.*)$/.exec(p);
      if (m[2] && m[2] !== "*") assert.ok(text.includes(m[2].replace(/^\*\./, "")), `${p} not named in ${text}`);
      if (m[3]) assert.ok(text.includes(`:${m[3]}`), `port of ${p} not named`);
      if (!["http", "https"].includes(m[1])) assert.ok(text.includes(m[1]), `scheme of ${p} not named`);
    }
    for (const p of added.scripts) {
      const path = /\/\/[^/]*(\/.*)$/.exec(p)[1];
      if (path !== "/*") assert.ok(text.includes(path), `path of ${p} not named`);
    }
    for (const p of added.permissions) assert.ok(text.includes(p) || describeAccess({ ...NONE, permissions: [p] }).length === 1);
  }));
  const six = ["a", "b", "c", "d", "private", "secret"].map((x) => `https://${x}.example/*`);
  assert.ok(describeAccess({ ...NONE, hosts: six }).join(" ").includes("secret.example"));
  assert.equal(describeAccess(NONE).length, 0);
  assert.equal(describeAccess({ ...NONE, permissions: ["tabs", "webNavigation"] }).length, 1, "two permissions with one browser warning");
});
