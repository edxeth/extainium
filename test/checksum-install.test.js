// How installing a release file uses the checksum file published next to it
// (manager.js installReleaseNow with integrity.js): a checksum that exists but
// cannot be read or does not match stops the install; only a release without a
// checksum for the file installs unverified. The CRX is the node:crypto-signed
// fixture; expected hashes come from node:crypto.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as manager from "../src/lib/manager.js";
import { friendly } from "../src/friendly.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fixtureBytes } from "./helpers/fake-update.js";
import { fakeForge, forgejoApiRelease } from "./helpers/fake-forge.js";

const { addRepo, installRelease, trackedView } = manager;
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

const CRX = fixtureBytes("signed-rsa.crx");
const HASH = createHash("sha256").update(CRX).digest("hex");
const OTHER_HASH = "0".repeat(64);
const KEY = "forgejo:codeberg.org/o/r";
const FILES = "https://codeberg.org/o/r/releases/download/1.0/";
const COMPANION = "ext-1.0.crx.sha256";

// A tracked Codeberg repo (its API publishes no digests) whose release holds
// ext-1.0.crx and the checksum file name, served from url with body: text or
// a () => Response.
async function tracked({ name = COMPANION, url = FILES + name, body, hooks }) {
  const env = fakeChrome({ hooks });
  env.store.schema = 2;
  env.granted.add("https://codeberg.org/*");
  fakeGithub([]);
  fakeForge({
    api: "https://codeberg.org/api/v1/repos/o/r/releases",
    pages: [[forgejoApiRelease({ tag: "1.0", assets: [{ name: "ext-1.0.crx", bytes: CRX }, { name, url }] })]],
    files: { [FILES + "ext-1.0.crx"]: CRX, [url]: typeof body === "string" ? new TextEncoder().encode(body) : body },
  });
  await addRepo("https://codeberg.org/o/r", { name: "ext-1.0.crx", tag: "1.0" });
  return env;
}

// The install fails with an error matching pattern, hands nothing to the
// browser and keeps the failure on the record.
async function assertRefused(env, key, pattern) {
  const error = await installRelease(key).then(() => assert.fail("the install succeeded"), (e) => e);
  assert.match(error.message, pattern);
  assert.equal(env.handedOff.length, 0);
  const [view] = await trackedView();
  assert.equal(view.record.installError.message, error.message);
  return { error, view };
}

test("a file that matches its checksum file is installed", async () => {
  const env = await tracked({ body: `${HASH}  ext-1.0.crx\n` });
  await installRelease(KEY);
  assert.deepEqual(env.handedOff, [CRX]);
});

test("a file that does not match its checksum file is not installed, and the UI says its check failed", async () => {
  const env = await tracked({ body: `${OTHER_HASH}  ext-1.0.crx\n` });
  const { error } = await assertRefused(env, KEY, new RegExp(`^verify ext-1\\.0\\.crx: .*${HASH}.*ext-1\\.0\\.crx\\.sha256.*${OTHER_HASH}`));
  assert.match(friendly(error.message).text, /^The download or its check failed\./);
});

test("a checksum file that cannot be downloaded stops the install", async () => {
  const env = await tracked({ body: () => new Response("busy", { status: 503 }) });
  await assertRefused(env, KEY, /^download ext-1\.0\.crx\.sha256: HTTP 503 from codeberg\.org$/);
});

test("a checksum file on a host without a permission stops the install, and the card asks for that host", async () => {
  const env = await tracked({ url: "https://sums.example.net/ext-1.0.crx.sha256", body: `${HASH}\n` });
  const { view } = await assertRefused(env, KEY, /^download ext-1\.0\.crx\.sha256: no host permission for https:\/\/sums\.example\.net\/\*$/);
  assert.deepEqual(view.needsOrigins, ["https://sums.example.net/*"]);
  env.granted.add("https://sums.example.net/*");
  await installRelease(KEY);
  assert.deepEqual(env.handedOff, [CRX]);
});

test("a storage failure while the checksum file is read stops the install", async () => {
  let failNext = false;
  const env = await tracked({
    body: () => {
      failNext = true;
      return new Response(`${HASH}\n`);
    },
    hooks: { beforeSet: () => {
      if (!failNext) return;
      failNext = false;
      throw new Error("storage write failed");
    } },
  });
  await assertRefused(env, KEY, /storage write failed/);
});

test("a GitHub checksum file that fails its own published digest stops the install", async () => {
  const env = fakeChrome();
  env.store.schema = 2;
  fakeGithub([{ tag: "1.0", assets: [
    { name: "ext-1.0.crx", bytes: CRX },
    { name: COMPANION, bytes: new TextEncoder().encode(`${HASH}\n`), digest: `sha256:${OTHER_HASH}` },
  ] }]);
  await addRepo("o/r", { name: "ext-1.0.crx", tag: "1.0" });
  await assertRefused(env, "o/r", /^verify ext-1\.0\.crx\.sha256: /);
});

for (const [what, name, body] of [
  ["an empty .sha256 file", COMPANION, ""],
  ["a .sha256 file that names only another file", COMPANION, `${HASH}  other.crx\n`],
  ["a SHA256SUMS that holds no checksum", "SHA256SUMS", "<!doctype html><title>Sign in</title>"],
]) {
  test(`${what} is an unusable checksum, not an absent one: the install stops`, async () => {
    const env = await tracked({ name, body });
    await assertRefused(env, KEY, new RegExp(`^verify ext-1\\.0\\.crx: ${name.replaceAll(".", "\\.")} holds no SHA-256`));
  });
}

for (const [what, name, body] of [
  ["a SHA256SUMS that lists only other files", "SHA256SUMS", `${OTHER_HASH}  other.crx\n`],
  ["a checksums.txt of another algorithm", "checksums.txt", `${"a".repeat(128)}  ext-1.0.crx\n`],
]) {
  test(`${what} publishes no SHA-256 for the file: it installs as without a checksum file`, async () => {
    const env = await tracked({ name, body });
    await installRelease(KEY);
    assert.deepEqual(env.handedOff, [CRX]);
  });
}
