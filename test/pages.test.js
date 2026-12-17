// Supported-page recognition (src/lib/pages.js): the one decision behind the
// popup's Add action, the per-tab badge and the page button.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { GITHUB_RESERVED, forgeListing, githubListing, pageListing, repoListing, storeListing } from "../src/lib/pages.js";
import { parseSourceInput } from "../src/lib/sources.js";

const ID = "bdiifdefkgmcblbcghdlonllpjhhjgof";
const CWS = `https://chromewebstore.google.com/detail/${ID}`;
const EDGE = `https://microsoftedge.microsoft.com/addons/detail/${ID}`;

test("store listings: CWS and Edge, with or without slug, become the canonical link without query or fragment", () => {
  for (const [input, want] of [
    [CWS, CWS],
    [`https://chromewebstore.google.com/detail/kiss-translator/${ID}?hl=en#reviews`, CWS],
    [`https://chromewebstore.google.com/detail/${ID.toUpperCase()}`, CWS],
    [`https://chromewebstore.google.com/detail/kiss-translator/${ID}/reviews`, CWS],
    [`https://CHROMEWEBSTORE.google.com/detail/${ID}`, CWS],
    [EDGE, EDGE],
    [`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}/`, EDGE],
    [`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${ID}?hl=de-DE`, EDGE],
  ]) assert.equal(storeListing(input), want, input);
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
  assert.equal(pageListing(`https://chromewebstore.google.com/detail/x/${ID}`), CWS);
  assert.equal(pageListing("https://github.com/o/r/releases"), "https://github.com/o/r");
  assert.equal(pageListing("https://evil.test/o/r"), null);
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
  assert.equal(pageListing(`https://chromewebstore.google.com/detail/x/${ID}`), CWS);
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
