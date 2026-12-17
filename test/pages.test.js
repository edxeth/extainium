// Supported-page recognition (src/lib/pages.js): the one decision behind the
// popup's Add action, the per-tab badge and the page button.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { GITHUB_RESERVED, forgeListing, githubListing, pageListing, repoListing, storeListing } from "../src/lib/pages.js";
import { parseSourceInput, sourceNameHint } from "../src/lib/sources.js";

const ID = "bdiifdefkgmcblbcghdlonllpjhhjgof";
const CWS = `https://chromewebstore.google.com/detail/${ID}`;
const EDGE = `https://microsoftedge.microsoft.com/addons/detail/${ID}`;

const CWS_SLUG = `https://chromewebstore.google.com/detail/kiss-translator/${ID}`;
const EDGE_SLUG = `https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}`;

// Requirement (#12, review F2): the store's slug is the display hint of an item not installed yet, so the
// canonical handoff keeps it; the suffix after the ID, the query and the fragment go.
test("store listings: CWS and Edge become the canonical link with their slug, without suffix, query or fragment", () => {
  for (const [input, want] of [
    [CWS, CWS],
    [`https://chromewebstore.google.com/detail/kiss-translator/${ID}?hl=en#reviews`, CWS_SLUG],
    [`https://chromewebstore.google.com/detail/${ID.toUpperCase()}`, CWS],
    [`https://chromewebstore.google.com/detail/kiss-translator/${ID}/reviews`, CWS_SLUG],
    [`https://chromewebstore.google.com/detail/kiss-translator/${ID.toUpperCase()}/support?hl=de`, CWS_SLUG],
    [`https://chromewebstore.google.com/detail/${ID}/reviews`, CWS],
    [`https://CHROMEWEBSTORE.google.com/detail/kiss-translator/${ID}`, CWS_SLUG],
    [EDGE, EDGE],
    [`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}/`, EDGE_SLUG],
    [`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}?hl=de-DE#x`, EDGE_SLUG],
    // a non-ASCII name: the slug stays percent-encoded as the browser reports it
    [`https://chromewebstore.google.com/detail/沉浸式翻译/${ID}`, `https://chromewebstore.google.com/detail/%E6%B2%89%E6%B5%B8%E5%BC%8F%E7%BF%BB%E8%AF%91/${ID}`],
    [`https://microsoftedge.microsoft.com/addons/detail/%C3%A9t%C3%A9/${ID}`, `https://microsoftedge.microsoft.com/addons/detail/%C3%A9t%C3%A9/${ID}`],
  ]) assert.equal(storeListing(input), want, input);
});

// Requirement (review F2): the handoff keeps the name hint direct Add takes from the same link. Safe
// punctuation stays (encoded, so it is one path segment); a repeated slash before "detail" is the same
// listing; a slug with no readable text is dropped and the listing still counts by its ID.
test("store listings: the canonical slug keeps direct Add's name hint, encoded as one segment, or is dropped", () => {
  for (const [slug, want, hint] of [
    ["it's-notes", "it%27s-notes", "it's notes"],
    ["it%27s-notes", "it%27s-notes", "it's notes"],
    ["a(b)", "a%28b%29", "a(b)"],
    ["u-block_origin", "u-block-origin", "u block origin"],
    ["%ZZ", null, null], ["%C3%28", null, null], ["%00", null, null], ["-_-", null, null],
    ["a%0Ab", "ab", "ab"],
    ["x".repeat(901), "x".repeat(75), "x".repeat(75)],
    // a hint that would be a dot segment or ID-shaped as the slug keeps a trailing "-", which the hint drops
    ["._", ".-", "."], ["..%00", "..-", ".."], [`${"a".repeat(32)}%00`, `${"a".repeat(32)}-`, "a".repeat(32)],
  ]) {
    for (const base of ["https://chromewebstore.google.com/detail/", "https://microsoftedge.microsoft.com/addons/detail/"]) {
      const got = storeListing(`${base}${slug}/${ID}`);
      assert.equal(got, want ? `${base}${want}/${ID}` : `${base}${ID}`, slug);
      assert.equal(sourceNameHint(got), hint, slug);
    }
  }
  const doubled = `https://chromewebstore.google.com//detail/just-black/${ID}`;
  assert.equal(storeListing(doubled), `https://chromewebstore.google.com/detail/just-black/${ID}`);
  assert.equal(sourceNameHint(storeListing(doubled)), "just black");
});

test("store listings: non-https, look-alike hosts, ports, other store pages and junk are refused", () => {
  for (const input of [
    null, undefined, 42, "", ID, "javascript:alert(1)",
    `http://chromewebstore.google.com/detail/${ID}`,
    `http://microsoftedge.microsoft.com/addons/detail/${ID}`,
    `https://chromewebstore.google.com.evil.test/detail/${ID}`,
    `https://evil-chromewebstore.google.com/detail/${ID}`,
    `https://chromewebstore.google.com:8443/detail/${ID}`,
    `https://microsoftedge.microsoft.com.evil.test/addons/detail/${ID}`,
    `https://evil.test/detail/${ID}`,
    `https://evil.test/?u=https://chromewebstore.google.com/detail/${ID}`,
    "https://chromewebstore.google.com/",
    "https://chromewebstore.google.com/category/extensions",
    `https://chromewebstore.google.com/detail/${ID.slice(1)}`,
    "https://microsoftedge.microsoft.com/addons/",
    `https://microsoftedge.microsoft.com/addons/detail/a/b/${ID}`,
    // the old store host is an Add input (parseSourceInput), but no listing page now
    `https://chrome.google.com/webstore/detail/${ID}`,
  ]) assert.equal(storeListing(input), null, String(input));
});

test("GitHub: repository root and releases pages become https://github.com/<owner>/<repo>", () => {
  for (const [input, want] of [
    ["https://github.com/gorhill/uBlock", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock/", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock.git", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock.GIT", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock?tab=readme#install", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock/releases", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock/releases/latest", "https://github.com/gorhill/uBlock"],
    ["https://github.com/gorhill/uBlock/releases/tag/1.77.0?x=1", "https://github.com/gorhill/uBlock"],
    ["https://GITHUB.com/o-1/r_2.js", "https://github.com/o-1/r_2.js"],
  ]) assert.equal(githubListing(input), want, input);
});

test("GitHub: GitHub's own pages, other repository pages, non-https and look-alike hosts are refused", () => {
  for (const input of [
    "https://github.com/", "https://github.com/gorhill",
    "https://github.com/gorhill/uBlock/issues", "https://github.com/gorhill/uBlock/tree/master/src",
    "https://github.com/gorhill/uBlock/blob/master/README.md",
    "https://github.com/settings/profile", "https://github.com/orgs/uBlockOrigin/repositories",
    "https://github.com/topics/adblock", "https://github.com/marketplace/actions", "https://github.com/sponsors/gorhill",
    "https://github.com/Settings/profile", "https://github.com/users/o/projects",
    "https://github.com/gorhill/.git",
    "http://github.com/gorhill/uBlock", "https://github.com.evil.test/gorhill/uBlock", "https://www.github.com/gorhill/uBlock",
    "https://gist.github.com/gorhill/abc", "https://github.com:444/gorhill/uBlock", "https://gitlab.com/o/r",
    "https://github.com/o%20x/r", "javascript:alert(1)", "gorhill/uBlock", null,
  ]) assert.equal(githubListing(input), null, String(input));
});

test("pageListing is the store listing, else the GitHub listing", () => {
  assert.equal(pageListing(`https://chromewebstore.google.com/detail/x/${ID}/reviews`), `https://chromewebstore.google.com/detail/x/${ID}`);
  assert.equal(pageListing("https://github.com/o/r/releases"), "https://github.com/o/r");
  assert.equal(pageListing("https://evil.test/o/r"), null);
});

// Property (handoff contract, review F2): direct Add of a listing link and Add of its handoff (options.html?add=,
// judged again with pageListing, then parsed) name the same ID with the same hint. Every listing direct Add
// accepts on these hosts is a page; the canonical link is <base>[<segment>/]<id> without the suffix, query
// or fragment, and maps to itself.
test("property: direct Add and the page handoff of any store listing give the same ID and name hint", () => {
  // any segment text, literal or encoded: punctuation, %XX (valid or not), dot segments, empty (repeated slash)
  const segChar = fc.oneof(fc.constantFrom(..."aZ9-_.~'()!*,;=:@$&+ %"), fc.constantFrom("%27", "%2F", "%00", "%C3%A9", "%E2%80%AE", "%ZZ", "%C3", "%20"),
    fc.string({ unit: "grapheme", minLength: 1, maxLength: 1 }));
  const seg = fc.array(segChar, { maxLength: 12 }).map((a) => a.join(""));
  const listings = fc.tuple(
    fc.constantFrom("https://chromewebstore.google.com/detail/", "https://chromewebstore.google.com//detail/", "https://microsoftedge.microsoft.com/addons/detail/"),
    fc.option(seg, { nil: null }), fc.constantFrom("", "/", "/reviews", "?hl=en&q=secret", "#x", "/support?a=b#c"));
  fc.assert(fc.property(listings, ([base, slug, tail]) => {
    const link = `${base}${slug === null ? "" : slug + "/"}${ID}${tail}`;
    let direct = null;
    try {
      direct = parseSourceInput(link);
    } catch { /* not an Add input */ }
    const got = storeListing(link);
    const directId = direct && direct.source !== "github" ? direct.id : null;
    if (directId === null) return got === null;
    const canonical = base.replace("//detail", "/detail");
    return got !== null && got.startsWith(canonical) && /^(?:[^/?#]+\/)?[a-p]{32}$/.test(got.slice(canonical.length))
      && parseSourceInput(got).id === directId && sourceNameHint(got) === sourceNameHint(link)
      && pageListing(got) === got;
  }), { numRuns: 1000 });
});

const name = fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,20}$/).filter((s) => !s.toLowerCase().endsWith(".git"));
const owner = name.filter((s) => !GITHUB_RESERVED.has(s.toLowerCase()));

// Property: every repository root or releases URL of a non-reserved owner maps to its repo URL.
test("property: repo root and releases URLs of any owner/repo map to the repo URL", () => {
  fc.assert(fc.property(owner, name, fc.constantFrom("", "/", ".git", "/releases", "/releases/tag/v1.0", "?a=b", "#x"),
    (o, r, tail) => githubListing(`https://github.com/${o}/${r}${tail}`) === `https://github.com/${o}/${r}`));
});

// Property: any other host, any non-https scheme and any reserved first segment is not a page.
test("property: other hosts, other schemes and reserved owners are never a page", () => {
  const host = fc.domain().filter((d) => !["github.com", "chromewebstore.google.com", "microsoftedge.microsoft.com"].includes(d));
  fc.assert(fc.property(host, name, name, (h, o, r) => pageListing(`https://${h}/${o}/${r}`) === null
    && pageListing(`https://${h}/detail/${ID}`) === null));
  fc.assert(fc.property(fc.constantFrom("http", "ftp", "ws", "file"), name, name, (scheme, o, r) =>
    pageListing(`${scheme}://github.com/${o}/${r}`) === null
    && pageListing(`${scheme}://chromewebstore.google.com/detail/${ID}`) === null));
  fc.assert(fc.property(fc.constantFrom(...GITHUB_RESERVED), name, (o, r) => githubListing(`https://github.com/${o}/${r}`) === null));
});

// ---- GitLab (gitlab.com) and Codeberg (codeberg.org) project pages ----

test("GitLab and Codeberg: project root and releases pages become the project link", () => {
  for (const [input, want] of [
    ["https://gitlab.com/g/p", "https://gitlab.com/g/p"],
    ["https://gitlab.com/g/p/", "https://gitlab.com/g/p"],
    ["https://gitlab.com/g/p.git", "https://gitlab.com/g/p"],
    ["https://gitlab.com/Group/Sub.Group/ext-project?tab=readme#top", "https://gitlab.com/Group/Sub.Group/ext-project"],
    ["https://gitlab.com/g/p/-/releases", "https://gitlab.com/g/p"],
    ["https://gitlab.com/g/sub/p/-/releases/v1.0", "https://gitlab.com/g/sub/p"],
    ["https://gitlab.com/g/p/-/releases/permalink/latest", "https://gitlab.com/g/p"],
    ["https://GITLAB.com/g/p", "https://gitlab.com/g/p"],
    ["https://codeberg.org/LibRedirect/browser_extension", "https://codeberg.org/LibRedirect/browser_extension"],
    ["https://codeberg.org/LibRedirect/browser_extension/", "https://codeberg.org/LibRedirect/browser_extension"],
    ["https://codeberg.org/o/r.git", "https://codeberg.org/o/r"],
    ["https://codeberg.org/o/r/releases", "https://codeberg.org/o/r"],
    ["https://codeberg.org/o/r/releases/tag/v3.5.1?x=1", "https://codeberg.org/o/r"],
    ["https://codeberg.org/o/r/releases/latest", "https://codeberg.org/o/r"],
  ]) {
    assert.equal(forgeListing(input), want, input);
    assert.equal(pageListing(input), want, input);
    assert.equal(repoListing(input), want, input);
  }
});

test("GitLab and Codeberg: their own pages, other project pages, single names, self-hosted instances and look-alikes are refused", () => {
  for (const input of [
    "https://gitlab.com/", "https://gitlab.com/g", "https://gitlab.com/g/p/-/issues", "https://gitlab.com/g/p/-/tree/main/src",
    "https://gitlab.com/g/p/-/blob/main/README.md", "https://gitlab.com/g/p/-/merge_requests/1",
    "https://gitlab.com/explore/projects", "https://gitlab.com/users/sign_in", "https://gitlab.com/dashboard/projects",
    "https://gitlab.com/groups/g/-/epics", "https://gitlab.com/-/profile/preferences", "https://gitlab.com/help/user/index",
    "https://gitlab.com/snippets/123", "https://gitlab.com/search/x", "https://gitlab.com/api/v4/projects",
    "https://gitlab.com/import/github/status", "https://gitlab.com/files/note/1", "https://gitlab.com/profile/keys",
    "https://codeberg.org/", "https://codeberg.org/o", "https://codeberg.org/o/r/issues", "https://codeberg.org/o/r/src/branch/main",
    "https://codeberg.org/o/r/pulls/1", "https://codeberg.org/user/login", "https://codeberg.org/explore/repos",
    "https://codeberg.org/org/x/teams", "https://codeberg.org/repo/create", "https://codeberg.org/api/v1/repos",
    "http://gitlab.com/g/p", "http://codeberg.org/o/r", "https://www.gitlab.com/g/p", "https://gitlab.com:8443/g/p",
    "https://gitlab.com.evil.test/g/p", "https://evil.test/?u=https://codeberg.org/o/r",
    // self-hosted instances need the gitlab: or forgejo: prefix in the Add field: no page of theirs is recognized
    "https://gitlab.gnome.org/somepaulo/simple-pleasures", "https://git.example.org/o/r",
    "https://gitlab.com/g/p%20x", "javascript:alert(1)", null,
  ]) {
    assert.equal(forgeListing(input), null, String(input));
    assert.equal(pageListing(input), null, String(input));
  }
});

test("repoListing is a GitHub, GitLab or Codeberg repository page, never a store listing", () => {
  assert.equal(repoListing("https://github.com/o/r/releases"), "https://github.com/o/r");
  assert.equal(repoListing(`https://chromewebstore.google.com/detail/x/${ID}`), null);
  assert.equal(pageListing(`https://chromewebstore.google.com/detail/x/${ID}`), `https://chromewebstore.google.com/detail/x/${ID}`);
});

const glName = fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,9}[A-Za-z0-9])?$/).filter((s) => !s.toLowerCase().endsWith(".git"));
const FORGE_PAGES_RESERVED = ["-", "api", "admin", "dashboard", "explore", "groups", "help", "projects", "search", "users", "uploads", "assets", "oauth",
  "files", "import", "jwt", "login", "profile", "public", "s", "sitemap", "snippets", "unsubscribes", "v2",
  "attachments", "avatars", "notifications", "org", "repo", "user"];
const glPath = fc.array(glName, { minLength: 2, maxLength: 22 }).filter((p) => !FORGE_PAGES_RESERVED.includes(p[0].toLowerCase()));

// Property: the link of a page is the project's, and it is a page itself and an Add input of that project
// (options.html?add= judges it again with pageListing, and the preview parses it).
test("property: any GitLab project's or Codeberg repo's root and releases pages map to one link, which maps to itself and parses as that project", () => {
  fc.assert(fc.property(glPath, fc.constantFrom("", "/", ".git", "/-/releases", "/-/releases/v1.0", "?a=b", "#x"), (parts, tail) => {
    const want = `https://gitlab.com/${parts.join("/")}`;
    const got = forgeListing(want + tail);
    return got === want && forgeListing(got) === got
      && JSON.stringify(parseSourceInput(got)) === JSON.stringify({ source: "gitlab", host: "gitlab.com", path: parts.join("/") });
  }));
  fc.assert(fc.property(glPath.map((p) => p.slice(0, 2)), fc.constantFrom("", "/", ".git", "/releases", "/releases/tag/v1.0", "?a=b"), ([o, r], tail) => {
    const want = `https://codeberg.org/${o}/${r}`;
    const got = forgeListing(want + tail);
    return got === want && forgeListing(got) === got
      && JSON.stringify(parseSourceInput(got)) === JSON.stringify({ source: "forgejo", host: "codeberg.org", path: `${o}/${r}` });
  }));
});
