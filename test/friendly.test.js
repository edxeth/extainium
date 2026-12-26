// friendly() turns the lib's error messages of the sources feature into plain
// text with the next step (review F8, closure review F15): one representative
// message of each source error kind, worded as src/lib throws it (the exact
// messages are asserted in sources.test.js and redirects.test.js), and the
// text the user sees. None may fall through to the generic text.

import { test } from "node:test";
import assert from "node:assert/strict";
import { friendly } from "../src/friendly.js";

const ID = "a".repeat(32);
const OTHER = "b".repeat(32);
const GENERIC = friendly("something no rule knows").text;

test("a popup row without a retry action does not direct users to a missing Update button", () => {
  for (const message of [`download url:${ID} 1.0: HTTP 503 from example.org`, "verify example.crx: digest mismatch",
    `install cws:${ID}: downloaded 1 bytes, the update server announced 2`]) {
    assert.doesNotMatch(friendly(message, { retry: null }).text, /Tap Update/);
  }
});

test("expected sync errors give recovery advice by code, independent of the diagnostic", () => {
  for (const kind of [
    "provider-invalid", "passphrase-required", "envelope-invalid", "envelope-unsupported", "decrypt-failed",
    "webdav-url-invalid", "webdav-url-insecure", "webdav-url-credentials", "token-required",
    "gist-id-required", "gist-id-invalid", "gist-public", "gist-truncated", "gist-file-missing",
    "gist-changed", "upload-too-large", "download-too-large", "permission-missing", "redirect",
    "timeout", "network", "response-invalid", "auth-failed", "rate-limited", "not-found", "http-error",
  ]) {
    const code = "sync-" + kind;
    const message = friendly({ code, message: "opaque diagnostic" }).text;
    assert.notEqual(message, GENERIC, code);
    assert.equal(friendly({ code, message: "Failed to fetch" }).text, message, code);
  }
});

const CASES = [
  ["HTTP 404 from builds.example", "The request to builds.example failed (HTTP 404). Check the URL and try again."],
  ["read file name of https://builds.example/get: expected a .crx or .zip filename", "Use a URL with a valid .crx or .zip file name, or provide filename in the JSON feed."],
  ["fetch custom JSON https://builds.example/latest: missing version field", "The custom feed did not provide valid release details. Check the JSON feed."],
  // install/update failures kept on the record (manager.js installError)
  ["download o/r 1.0: interrupted", "The download was interrupted, so nothing was installed. Check the connection, then try again."],
  ["download o/r: the download did not start", "The download did not start, so nothing was installed. Try the update again."],
  ["update o/r: the browser did not apply 1.0", "The browser did not apply 1.0 after a restart. Try the update again."],
  // network and HTTP (net.js fetchFrom)
  [`check cws:${ID}: cannot reach clients2.google.com (Failed to fetch)`, "Cannot reach the Chrome Web Store. Check the connection, then try again."],
  [`check url:${ID}: cannot reach example.org (Failed to fetch)`, "Cannot reach example.org. Check the connection, then try again."],
  [`check url:${ID}: HTTP 503 from example.org`, "example.org did not answer (HTTP 503). Try again later."],
  // the Add preview (manager.js previewAdd) words its failures as "preview <key>: ..."
  [`preview cws:${ID}: cannot reach clients2.google.com (Failed to fetch)`, "Cannot reach the Chrome Web Store. Check the connection, then try again."],
  [`preview cws:${ID}: HTTP 503 from clients2.google.com`, "The Chrome Web Store did not answer (HTTP 503). Try again later."],
  [`preview url:${ID}: edge.microsoft.com lists no update for this extension`,
    "Microsoft Edge Add-ons does not list this extension in its update feed. The author may have moved it; check the extension's homepage."],
  [`install cws:${ID}: check cws:${ID}: HTTP 500 from clients2.google.com`, "The Chrome Web Store did not answer (HTTP 500). Try again later."],
  [`download url:${ID} 1.0: HTTP 404 from example.org`, "The download from example.org failed (HTTP 404). Tap Update to retry."],
  // Edge Add-ons: its update service and CRX host read as the store's name
  [`check url:${ID}: HTTP 503 from edge.microsoft.com`, "Microsoft Edge Add-ons did not answer (HTTP 503). Try again later."],
  [`download url:${ID} 1.0: HTTP 403 from msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com`,
    "The download from Microsoft Edge Add-ons failed (HTTP 403). Tap Update to retry."],
  // redirects (net.js redirectFailure, fetchFrom)
  [`check url:${ID}: example.org redirects to mirror.example.net, and there is no host permission for https://mirror.example.net/*`,
    "example.org forwards to mirror.example.net. Allow Extainium to reach mirror.example.net when the browser asks, then check again."],
  [`download url:${ID} 1.0: example.org redirects to objects.example.net, and there is no host permission for https://objects.example.net/*`,
    "example.org forwards to objects.example.net. Allow Extainium to reach objects.example.net when the browser asks, then check again."],
  [`check url:${ID}: example.org redirects, and the browser does not say where, so it is not followed`,
    "example.org forwards to an address this browser does not report, so Extainium does not follow it. Try again later."],
  [`check url:${ID}: example.org redirects to http://example.org/ext/update.xml, which is not an https URL`,
    "example.org forwards to an address that is not https, so Extainium does not follow it."],
  // permissions
  [`check url:${ID}: no host permission for https://cdn.jsdelivr.net/*`,
    "Extainium needs access to cdn.jsdelivr.net, so nothing was checked or installed. Try again and choose Allow when the browser asks."],
  ["grant access: clients2.google.com, clients2.googleusercontent.com was not granted",
    "Extainium was not allowed to reach clients2.google.com, clients2.googleusercontent.com, so nothing changed. Try again and choose Allow."],
  // input
  [`parse source: no extension ID (32 letters a-p) in the Chrome Web Store link "https://chromewebstore.google.com/detail/x"`,
    "That Chrome Web Store link has no extension ID. Copy the link from the extension's own store page."],
  [`parse source: "${"z".repeat(32)}" is not an extension ID: an ID has 32 letters a-p`,
    "An extension ID has exactly 32 letters from a to p. Check the ID, or paste the store link instead."],
  // the server's answer about the extension
  [`check cws:${ID}: the Chrome Web Store does not know this extension (error-unknownApplication)`,
    "The Chrome Web Store does not know this extension. It was removed from the store, or the ID is wrong."],
  [`install cws:${ID}: the Chrome Web Store offers no build of this extension to this browser`,
    "The Chrome Web Store does not offer this extension to this browser. It may need a newer browser, still use Manifest V2, or be unlisted."],
  [`install url:${ID}: example.org offers no build of this extension to this browser`,
    "example.org offers no build of this extension to this browser, so there is nothing to install."],
  [`install url:${ID}: the update server offers nothing newer than the installed version 0.9`, "Version 0.9 is already the newest one its update server offers."],
  [`check url:${ID}: example.org lists no update for this extension`,
    "example.org does not list this extension in its update feed. The author may have moved it; check the extension's homepage."],
  [`check url:${ID}: edge.microsoft.com lists no update for this extension`,
    "Microsoft Edge Add-ons does not list this extension in its update feed. The author may have moved it; check the extension's homepage."],
  [`check url:${ID}: the announced codebase is not an https URL: "http://example.org/x.crx"`,
    "The update server points to a download that is not https, so Extainium does not use it."],
  [`check url:${ID}: the update server answered status "restricted"`,
    "The update server sent an answer Extainium cannot use. Try again later; if it stays, the extension's update feed has changed."],
  [`check cws:${ID}: parse update manifest: not well-formed`,
    "The update server sent an answer Extainium cannot use. Try again later; if it stays, the extension's update feed has changed."],
  // the download
  [`install cws:${ID}: downloaded 4 bytes, the update server announced 5`,
    "The download was incomplete or changed on the way, so it was not installed. Tap Update to retry."],
  [`install url:${ID}: the download's sha256 ${"0".repeat(64)} does not match the announced ${"1".repeat(64)}`,
    "The download was incomplete or changed on the way, so it was not installed. Tap Update to retry."],
  [`install url:${ID}: the download from example.org is not a CRX file`,
    "example.org sent something that is not an extension file, so nothing was installed. Try again later."],
  [`verify cws:${ID} 3: it has no Chrome Web Store publisher proof: no proof is signed with Google's publisher key`,
    "This file is not signed by the Chrome Web Store, so it was not installed."],
  [`install cws:${ID}: the CRX installs as extension ${OTHER}, not as ${ID}`,
    "The download belongs to a different extension than the tracked one, so it was not installed."],
  [`install url:${ID}: the CRX holds version "1", the update server announced 2`,
    "The download holds version 1, not the announced 2, so it was not installed. Try again later."],
  // tracking and linking
  [`add repo: extension ${ID} is already tracked as o/r`, "This extension is already tracked as o/r. Its card is on the Extensions tab."],
  // a GitHub file whose extension another record follows (manager.js linkNow), and a preview's file choice that no longer fits
  [`link a/b: extension ${ID} is already tracked as cws:${ID}`, "This extension is already tracked. Its card is on the Extensions tab."],
  [`add repo: release v1.0 of o/r has no file "ext.crx"`, "That release file is no longer there. Tap Add again to see the current files."],
  ["add repo: the file name template ext-{version}.crx of o/r does not select exactly one file to install", "That file can no longer be told apart from the release's other files. Tap Add again and choose a file."],
  // issue #12: a malformed or falsey Add preview file choice (manager.js addRepo) is refused before any record exists
  ['add repo: the asset choice for o/r is not { name, tag }: false', "That file choice is not valid, so nothing was added. Tap Add again and choose a file."],
  ['add repo: the asset choice for gitlab:gitlab.com/g/p is not { name, tag }: {"name":"ext.crx"}', "That file choice is not valid, so nothing was added. Tap Add again and choose a file."],
  // issue #12: a store or self-hosted source added with a file choice (manager.js addRepo)
  [`add repo: https://chromewebstore.google.com/detail/x/${ID} is not a GitHub repo, so it has no release asset to choose`,
    "Store and self-hosted extensions have no release files to choose from."],
  // issue #12: one record per extension ID, also when tracking a file, confirming a new ID or installing a chosen release
  [`track o/r: extension ${ID} is already tracked as cws:${ID}`, "This extension is already tracked. Its card is on the Extensions tab."],
  // review F6: these come from a chosen release (installRelease) and equally from a
  // local file signed with the repo's key (installFile), so the remedy names neither
  [`confirm identity change of o/r: extension ${ID} is already tracked as a/b`,
    "The new ID is already tracked as a/b, so it was not adopted. Install a different file, or remove that card first."],
  [`install o/r v1.0: extension ${ID} is already tracked as cws:${ID}`,
    "This file belongs to an extension that is already tracked, so nothing was installed. Install a different file, or remove that card first."],
  [`install o/r: extension ${ID} is already tracked as a/b`,
    "This file belongs to an extension that is already tracked as a/b, so nothing was installed. Install a different file, or remove that card first."],
  [`track ${ID}: no installed extension has this ID`, "This extension is no longer installed, so nothing was tracked."],
  [`link ${ID}: not a supported repository: "abc"`, "Enter the extension's repository as owner/repo for GitHub, or paste a GitHub, GitLab or Forgejo link."],
  [`install url:${ID}: check url:${ID}: example.org lists no update for this extension`,
    "example.org does not list this extension in its update feed. The author may have moved it; check the extension's homepage."],
  [`preview cws:${ID}: read browser version: no Chrome/<version> in the user agent "x"`,
    "Extainium could not read this browser's version, which the Chrome Web Store check needs. Report this with the details below."],
  [`track o/s: the file's key (extension ${ID}) is already the signing key of o/r`,
    "That file's key already belongs to o/r. Track the file under o/r or sign it with another key."],
  [`get tracked repo: "o/r" is not tracked`,
    "o/r is no longer tracked, so nothing was installed. Add it again to install it."],
  [`forget file key: no file key is stored for extension ${ID}`,
    `The key of extension ${ID} is no longer stored. Choose the key again: once that extension is tracked, its key is listed under its repo.`],
  [`confirm identity change of o/r: no identity change is pending`,
    "There is no extension ID change waiting to be confirmed."],
  ["migrate storage: unknown schema 9",
    "Extainium's saved data uses a format this version does not know. Update Extainium to a version that supports this data format."],
  ["fetch o/r releases: next page link leaves https://api.github.com: https://evil.test/",
    "GitHub sent a repository link Extainium cannot follow. Try again later."],
  ["derive asset template: name contains {version}",
    "That file name template is not valid. Use {version} for the version and * for any text, for example uBlock0_{version}.chromium.zip."],
];

test("each kind of source error gets its own plain text with the next step", () => {
  for (const [message, text] of CASES) {
    const f = friendly(new Error(message));
    assert.notEqual(f.text, GENERIC, message);
    assert.equal(f.text, text, message);
    assert.equal(f.detail, message, "the lib's message stays as the detail");
  }
});

// The shareable list's errors, as src/lib/sharelist.js throws them for real
// input, each get their own text; an invalid line is never read as its words.
test("each kind of list import error gets its own plain text", async () => {
  const { checkListFileSize, parseShareList } = await import("../src/lib/sharelist.js");
  const thrown = (text) => {
    try {
      parseShareList(text);
    } catch (e) {
      return e.message;
    }
    throw new Error(`no error for ${text}`);
  };
  const cases = [
    [parseShareList("network error\nfailed to fetch")[0].error, "Not a GitHub, GitLab or Codeberg project, a store link or an extension ID."],
    [parseShareList('{"format":"extainium-list","version":1,"entries":[{"source":"cws","id":"x"}]}')[0].error, "This entry is damaged, or not one this Extainium knows."],
    [thrown('{"format":"extainium-backup","version":4}'), "This is a backup file. Import it under Backup."],
    [thrown('{"format":"extainium-list","version":2,"entries":[]}'), "A newer Extainium made this list. Update Extainium, then import it again."],
    [thrown("# nothing"), "There is nothing to import. Put one link, owner/repo or extension ID on each line."],
    [thrown(Array.from({ length: 501 }, (_, i) => `o/r${i}`).join("\n")), "The list is too long: import at most 500 entries at a time."],
    [thrown("{ nope"), "This is not an Extainium list. Choose a file made with Export list, or paste one link per line."],
    [thrown("o/r\n" + " ".repeat(3 * 1024 * 1024)), "This is too large for a list. Split it into smaller lists."],
    [(() => { try { checkListFileSize(1e9); } catch (e) { return e.message; } })(), "This is too large for a list. Split it into smaller lists."],
    [parseShareList("o/" + "r".repeat(3000))[0].error, "This line is too long for a link, owner/repo or extension ID."],
    ["save list l.json: Invalid filename", "The list was not saved: the browser did not start the download. Tap Export list to try again."],
  ];
  for (const [message, text] of cases) assert.equal(friendly(new Error(message)).text, text, message);
});
