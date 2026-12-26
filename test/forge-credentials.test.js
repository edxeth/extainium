// Forge access tokens (settings.forgeTokens, one per instance host): a token
// is sent only to the exact origin (https, host and port) of the instance it
// is configured for. A release may name files anywhere, so neither a file on
// another origin nor a redirect to one gets it (PR #26 findings 1 and 2).
// All tokens are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import * as manager from "../src/lib/manager.js";
import { downloadForgeAsset } from "../src/lib/forges.js";
import { redirectTiming } from "../src/lib/net.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fakeForge, forgejoApiRelease, gitlabApiRelease } from "./helpers/fake-forge.js";
import { fakeUpdateServers, fixtureBytes } from "./helpers/fake-update.js";

const { addRepo, installRelease } = manager;
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });
redirectTiming.waitMs = 300;

const CRX = fixtureBytes("signed-rsa.crx");
const TOKENS = { gitlab: "glpat-SYNTHETIC-gitlab", forgejo: "SYNTHETIC-forgejo" };
// The header each forge's API documents for an access token.
const AUTH = { gitlab: ["private-token", TOKENS.gitlab], forgejo: ["authorization", `token ${TOKENS.forgejo}`] };

// Logs every request with the headers that carry any of TOKENS.
function logCredentials() {
  const prev = globalThis.fetch;
  const log = [];
  globalThis.fetch = (input, init = {}) => {
    const url = String(input);
    if (!url.startsWith("blob:")) log.push([url, [...new Headers(init.headers || {})].filter(([, v]) => Object.values(TOKENS).some((t) => v.includes(t)))]);
    return prev(input, init);
  };
  return log;
}

test("a release file gets the instance's token exactly when its URL is on the instance's origin (property)", async () => {
  const caseArb = fc.record({
    source: fc.constantFrom("gitlab", "forgejo"),
    hostname: fc.constantFrom("gitlab.com", "codeberg.org", "git.example.org"),
    port: fc.constantFrom("", ":8443"), // the instance's, as a record's host has it
    file: fc.record({
      place: fc.constantFrom("same", "same", "uppercase", "subdomain", "suffix", "other"),
      port: fc.constantFrom("", ":443", ":8443", ":9443"),
      head: fc.boolean(),
    }),
  });
  await fc.assert(fc.asyncProperty(caseArb, async ({ source, hostname, port, file }) => {
    fakeChrome().granted.add("https://*/*");
    const fileHost = { same: hostname, uppercase: hostname.toUpperCase(), subdomain: `files.${hostname}`, suffix: `${hostname}.evil.example`, other: "evil.example" }[file.place];
    globalThis.fetch = async () => new Response(CRX, { status: 200 });
    const log = logCredentials();
    await downloadForgeAsset({ name: "x.crx", url: `https://${fileHost}${file.port}/${hostname}${port}/x.crx` },
      { head: file.head, source, host: hostname + port, token: TOKENS[source] });
    const sameOrigin = ["same", "uppercase"].includes(file.place) && (file.port || ":443") === (port || ":443");
    assert.deepEqual(log.map(([, sent]) => sent), [sameOrigin ? [AUTH[source]] : []]);
  }));
});

const FORGES = {
  gitlab: {
    link: "https://gitlab.com/g/p", key: "gitlab:gitlab.com/g/p", api: "https://gitlab.com/api/v4/projects/g%2Fp/releases",
    own: "https://gitlab.com/g/p/-/releases/1.0/downloads/x-1.0.crx", otherForge: "https://codeberg.org/o/r/releases/download/1.0/x-1.0.crx",
    release: (url) => gitlabApiRelease({ tag: "1.0", links: [{ name: "x-1.0.crx", url }] }),
  },
  forgejo: {
    link: "https://codeberg.org/o/r", key: "forgejo:codeberg.org/o/r", api: "https://codeberg.org/api/v1/repos/o/r/releases",
    own: "https://codeberg.org/o/r/releases/download/1.0/x-1.0.crx", otherForge: "https://gitlab.com/g/p/-/releases/1.0/downloads/x-1.0.crx",
    release: (url) => forgejoApiRelease({ tag: "1.0", assets: [{ name: "x-1.0.crx", url }] }),
  },
};
const MIRROR = "https://mirror.example.org/x-1.0.crx";

for (const [source, f] of Object.entries(FORGES)) {
  // Adds the project whose release file is at url and installs it; returns the requests' credentials by URL.
  const addAndInstall = async (url, { files, redirects = {} }) => {
    const env = fakeChrome();
    env.store.schema = 2;
    env.store.settings = { forgeTokens: { "gitlab.com": TOKENS.gitlab, "codeberg.org": TOKENS.forgejo } };
    for (const h of ["gitlab.com", "codeberg.org", "mirror.example.org"]) env.granted.add(`https://${h}/*`);
    fakeGithub([]);
    fakeForge({ api: f.api, pages: [[f.release(url)]], files });
    fakeUpdateServers({ redirects });
    const log = logCredentials();
    await addRepo(f.link, { name: "x-1.0.crx", tag: "1.0" });
    await installRelease(f.key);
    assert.equal(env.handedOff.length, 1);
    const of = (u) => log.filter(([sent]) => sent.split("?")[0] === u).map(([, creds]) => creds);
    assert.ok(of(f.api).length && of(f.api).every((c) => c.length === 1 && c[0].join() === AUTH[source].join()), "the instance's API gets its token");
    return of;
  };

  test(`${source}: adding and installing a release file on another host sends that host no token, also when it is another forge with a token`, async () => {
    const of = await addAndInstall(f.otherForge, { files: { [f.otherForge]: CRX } });
    assert.deepEqual(of(f.otherForge), [[], []], "the header read and the download");
  });

  test(`${source}: a release file on the instance gets the token; the other host it redirects to does not`, async () => {
    const of = await addAndInstall(f.own, { files: { [MIRROR]: CRX }, redirects: { [f.own]: MIRROR } });
    assert.deepEqual(of(f.own), [[AUTH[source]], [AUTH[source]]]);
    assert.deepEqual(of(MIRROR), [[], []]);
  });
}
