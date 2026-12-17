// The access comparison of an update (src/lib/access.js): what a new package's
// manifest asks for beyond what the installed extension holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { accessIncrease, accessOf, accessOfInstalled, coversAccess, describeAccess, isEmptyAccess, mergeAccess } from "../src/lib/access.js";

const NONE = { permissions: [], hosts: [] };

// ---- An independent model of Chromium's match patterns (URLPattern) for web URLs ----
// A URL is { scheme: "http" | "https", host, port: "" (default) | digits }.
function patternMatches(pattern, url) {
  if (pattern === "<all_urls>") return true;
  const m = /^(\*|https?):\/\/([^/:]+)(?::(\*|\d+))?\/.*$/.exec(pattern);
  if (!m) return false;
  const [, scheme, host, port] = m;
  if (scheme !== "*" && scheme !== url.scheme) return false;
  if (port !== undefined && port !== "*" && port !== url.port) return false;
  if (host === "*") return true;
  if (host.startsWith("*.")) return url.host === host.slice(2) || url.host.endsWith(host.slice(1));
  return url.host === host;
}

const BASES = ["x.com", "y.org"];
const hostArb = fc.oneof(
  fc.constantFrom(...BASES),
  fc.tuple(fc.constantFrom("a", "b"), fc.constantFrom(...BASES)).map(([l, b]) => `${l}.${b}`),
  fc.tuple(fc.constantFrom("a", "b"), fc.constantFrom("a", "b"), fc.constantFrom(...BASES)).map(([l, k, b]) => `${l}.${k}.${b}`),
);
const patternArb = fc.oneof(
  { arbitrary: fc.constant("<all_urls>"), weight: 1 },
  {
    arbitrary: fc.record({
      scheme: fc.constantFrom("*", "http", "https"),
      host: fc.oneof({ arbitrary: fc.constant("*"), weight: 1 }, { arbitrary: hostArb, weight: 3 }, { arbitrary: hostArb.map((h) => `*.${h}`), weight: 3 }),
      port: fc.constantFrom("", ":*", ":8080"),
      path: fc.constantFrom("/*", "/", "/path/*"),
    }).map(({ scheme, host, port, path }) => `${scheme}://${host}${port}${path}`),
    weight: 8,
  },
);
const permArb = fc.constantFrom("storage", "tabs", "downloads", "history", "alarms", "scripting");
// A manifest: MV3 with host_permissions, or MV2 with hosts in permissions; content scripts in both.
const manifestArb = fc.record({
  mv: fc.constantFrom(2, 3),
  perms: fc.uniqueArray(permArb, { maxLength: 4 }),
  hosts: fc.array(patternArb, { maxLength: 4 }),
  scripts: fc.array(patternArb, { maxLength: 3 }),
}).map(({ mv, perms, hosts, scripts }) => (mv === 3
  ? { manifest_version: 3, permissions: perms, host_permissions: hosts, content_scripts: scripts.length ? [{ matches: scripts, js: ["c.js"] }] : undefined }
  : { manifest_version: 2, permissions: [...perms, ...hosts], content_scripts: scripts.length ? [{ matches: scripts, js: ["c.js"] }] : undefined }));
const rawHosts = (m) => [...(m.host_permissions || []), ...(m.manifest_version === 2 ? m.permissions.filter((p) => p.includes("://") || p === "<all_urls>") : []),
  ...(m.content_scripts || []).flatMap((c) => c.matches)];
const rawPerms = (m) => m.permissions.filter((p) => !p.includes("://") && p !== "<all_urls>");

// Every URL the patterns can tell apart: the generated hosts, a fresh subdomain of each, a fresh host; both schemes; three ports.
const UNIVERSE = (() => {
  const hosts = new Set(["fresh.net"]);
  for (const b of BASES) for (const h of [b, `a.${b}`, `b.${b}`, `a.a.${b}`, `a.b.${b}`, `b.a.${b}`, `b.b.${b}`]) hosts.add(h).add(`q.${h}`);
  return [...hosts].flatMap((host) => ["http", "https"].flatMap((scheme) => ["", "8080", "9090"].map((port) => ({ scheme, host, port }))));
})();
const matchedBy = (patterns) => UNIVERSE.filter((u) => patterns.some((p) => patternMatches(p, u)));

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

// The model: a host is new access when the update matches a URL the installed patterns do not.
test("host access is new exactly where the update matches URLs the installed extension cannot reach", () => {
  fc.assert(fc.property(manifestArb, manifestArb, (old, next) => {
    const added = accessIncrease(accessOf(old), accessOf(next)).hosts;
    const before = new Set(matchedBy(rawHosts(old)));
    const wanted = matchedBy(rawHosts(next)).filter((u) => !before.has(u));
    // Sound: every newly reachable URL is named by a reported pattern.
    for (const u of wanted) assert.ok(added.some((p) => patternMatches(p, u)), `${JSON.stringify(u)} is new and not reported in ${JSON.stringify(added)}`);
    // Exact: every reported pattern names some newly reachable URL.
    for (const p of added) assert.ok(wanted.some((u) => patternMatches(p, u)), `${p} reported, but reaches nothing new`);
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
    const more = mergeAccess(added, { permissions: ["nativeMessaging"], hosts: [] });
    assert.equal(coversAccess(added, more), false);
  }));
});

test("<all_urls> and *://*/* cover every web host pattern, and https://*/* does not cover http hosts", () => {
  for (const all of ["<all_urls>", "*://*/*"]) {
    const before = accessOf({ manifest_version: 3, host_permissions: [all] });
    for (const p of ["https://*/*", "http://example.com/*", "*://*.example.com/*", "https://example.com:8080/x", "<all_urls>", "*://*/*", "ws://example.com/*", "wss://*/*"]) {
      assert.deepEqual(accessIncrease(before, accessOf({ manifest_version: 3, host_permissions: [p] })).hosts, [], `${all} ⊇ ${p}`);
    }
  }
  const https = accessOf({ manifest_version: 3, host_permissions: ["https://*/*"] });
  assert.equal(accessIncrease(https, accessOf({ manifest_version: 3, host_permissions: ["<all_urls>"] })).hosts.length, 1);
  assert.equal(accessIncrease(https, accessOf({ manifest_version: 3, host_permissions: ["http://example.com/*"] })).hosts.length, 1);
});

// Chromium: MV3 grants no hosts listed under permissions; optional permissions are not granted at install.
test("hosts count from host_permissions (MV3), permissions (MV2) and content script matches, never from optional_permissions", () => {
  assert.deepEqual(accessOf({ manifest_version: 3, permissions: ["https://a.com/*", "storage"], optional_permissions: ["downloads"], optional_host_permissions: ["<all_urls>"] }),
    { permissions: ["storage"], hosts: [] });
  assert.deepEqual(accessOf({ manifest_version: 2, permissions: ["https://a.com/*", "tabs"] }).hosts.length, 1);
  assert.deepEqual(accessOf({ manifest_version: 3, content_scripts: [{ matches: ["https://b.com/*"] }] }).hosts.length, 1);
});

test("manifests and management data of any shape read without throwing, as lists of strings", () => {
  fc.assert(fc.property(fc.anything(), (junk) => {
    for (const a of [accessOf(junk), accessOf({ manifest_version: 2, permissions: junk, host_permissions: junk, content_scripts: junk }), accessOfInstalled(junk) || NONE]) {
      assert.ok(Array.isArray(a.permissions) && a.permissions.every((p) => typeof p === "string"));
      assert.ok(Array.isArray(a.hosts) && a.hosts.every((p) => typeof p === "string"));
    }
  }));
});

// chrome.management's ExtensionInfo: permissions (API names) and hostPermissions (patterns).
test("installed access is read from chrome.management, or null when it lists neither field", () => {
  const ext = { id: "x", permissions: ["storage", "tabs"], hostPermissions: ["https://a.com/*"] };
  const installed = accessOfInstalled(ext);
  assert.deepEqual(accessIncrease(installed, accessOf({ manifest_version: 3, permissions: ["tabs"], host_permissions: ["https://a.com/*"] })), NONE);
  assert.equal(accessOfInstalled({ id: "x" }), null);
});

test("the description names all websites once and drops the hosts it includes", () => {
  const lines = describeAccess({ permissions: [], hosts: ["*://*/*", "https://a.com/*"] });
  assert.equal(lines.length, 1);
  assert.equal(describeAccess(NONE).length, 0);
  assert.ok(isEmptyAccess(NONE));
  assert.ok(!isEmptyAccess({ permissions: ["tabs"], hosts: [] }));
  // Two permissions with the same browser warning read as one phrase.
  assert.equal(describeAccess({ permissions: ["tabs", "webNavigation"], hosts: [] }).length, 1);
});
