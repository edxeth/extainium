// Supported-page recognition (src/lib/pages.js): the one decision behind the
// popup's Add action, the per-tab badge and the page button.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { GITHUB_RESERVED, githubListing, pageListing, storeListing } from "../src/lib/pages.js";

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
