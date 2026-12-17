// GitLab and Codeberg/Forgejo records under the update rules GitHub records
// follow (DESIGN.md: Held updates, What's new, Access review): release notes
// from the release description, the minimum release age from the release's
// publish date, Pause updates, and the access review before the hand-off.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { base64Encode, extensionIdFromSpki } from "../src/lib/crx.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import * as manager from "../src/lib/manager.js";
import { simplifyForgeReleases } from "../src/lib/forges.js";
import { newForgeRecord } from "../src/lib/store.js";
import { DAY_MS } from "../src/lib/hold.js";
import { accessReviewOf, listGroups, notesOf, popupSummary } from "../src/ui-logic.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import { fixtureText } from "./helpers/fake-update.js";
import { fakeForge, forgejoApiRelease, gitlabApiRelease } from "./helpers/fake-forge.js";

const { checkRepo, installRelease, installUpdate, setMinReleaseAge, setPaused, trackedView } = manager;
const T = { timeout: 20000 };

const zipOf = (manifest) => {
  const data = new TextEncoder().encode(JSON.stringify(manifest));
  return buildZip([{ name: "manifest.json", method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data }]);
};
const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  pkcs8: new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" })),
  id: await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }))),
};
const OLD = { manifest_version: 3, name: "Example", version: "1.0", permissions: ["storage"] };
const NEW = { ...OLD, version: "2.0" };

// The two forges, each with one project following zip asset x-{version}.zip
// signed with KEY, installed at 1.0.
const FORGES = {
  forgejo: {
    key: "forgejo:codeberg.org/o/r", host: "codeberg.org", path: "o/r", origin: "https://codeberg.org/*",
    api: "https://codeberg.org/api/v1/repos/o/r/releases",
    release: (tag, { at, body = "", bytes }) => forgejoApiRelease({ tag, publishedAt: at, body, assets: [{ name: `x-${tag}.zip`, bytes }] }),
  },
  gitlab: {
    key: "gitlab:gitlab.com/g/p", host: "gitlab.com", path: "g/p", origin: "https://gitlab.com/*",
    api: "https://gitlab.com/api/v4/projects/g%2Fp/releases",
    release: (tag, { at, body = "" }) => gitlabApiRelease({ tag, releasedAt: at, description: body, links: [{ name: `x-${tag}.zip`, url: `https://gitlab.com/g/p/-/releases/${tag}/downloads/x-${tag}.zip` }] }),
  },
};
const fileUrl = (source, tag) => (source === "gitlab"
  ? `https://gitlab.com/g/p/-/releases/${tag}/downloads/x-${tag}.zip`
  : `https://codeberg.org/o/r/releases/download/${tag}/x-${tag}.zip`);

// A profile tracking the project of source, installed at 1.0, whose API lists
// release "2.0" published at (ISO) with body, holding manifest next.
async function profile(source, { at = "2026-01-01T00:00:00Z", body = "", next = NEW } = {}) {
  const f = FORGES[source];
  const env = fakeChrome({ extensions: [{ id: KEY.id, name: "Example", version: "1.0", enabled: true, installType: "normal", permissions: ["storage"], hostPermissions: [] }] });
  env.store.schema = 2;
  env.granted.add(f.origin);
  fakeGithub([]);
  env.store["key:" + f.key] = base64Encode(KEY.pkcs8);
  env.store["repo:" + f.key] = {
    ...newForgeRecord(source, f.host, f.path), template: "x-{version}.zip", extensionId: KEY.id,
    installed: { tag: "1.0", digest: null, version: "1.0" },
  };
  const bytes = zipOf(next);
  fakeForge({ api: f.api, pages: [[f.release("2.0", { at, body, bytes })]], files: { [fileUrl(source, "2.0")]: bytes } });
  await checkRepo(f.key);
  return { env, key: f.key };
}
const viewOf = async (key) => (await trackedView()).find((v) => v.key === key);

// What's new: the forge's release description is the release's notes, as GitHub's body.
test("the real Codeberg and GitLab answers give each release's description as plain-text notes", () => {
  const cb = JSON.parse(fixtureText("codeberg-libredirect-releases.json"));
  const cbRels = simplifyForgeReleases({ source: "forgejo", host: "codeberg.org", path: "LibRedirect/browser_extension" }, cb);
  assert.deepEqual(cbRels.map((r) => r.notes), cb.map((r) => r.body.replace(/\r\n/g, "\n").trim()));
  const gl = JSON.parse(fixtureText("gitlab-gnome-simple-pleasures-releases.json"));
  const glRels = simplifyForgeReleases({ source: "gitlab", host: "gitlab.gnome.org", path: "somepaulo/simple-pleasures" }, gl);
  assert.deepEqual(glRels.map((r) => r.notes), gl.map((r) => r.description.trim() || null));
});

for (const source of Object.keys(FORGES)) {
  test(`${source}: the update's notes are kept capped for the card, and only for the selected release`, T, async () => {
    const body = "Fixes\r\n" + "x".repeat(5000);
    const { env, key } = await profile(source, { body });
    const v = await viewOf(key);
    assert.equal(v.state, "update");
    assert.equal(v.record.latestNotes.tag, "2.0");
    assert.ok(v.record.latestNotes.text.startsWith("Fixes\nxxx"));
    assert.equal(v.record.latestNotes.text.length, 2000, "capped as GitHub's (NOTES_MAX_LENGTH)");
    assert.ok(v.record.latestNotes.text.endsWith("…"));
    assert.equal(notesOf(v), v.record.latestNotes.text, "What's new shows them");
    assert.ok(env.store["repo:" + key].releases.every((r) => !("notes" in r)), "the release cache holds no notes");
  });

  // Minimum release age: counted from the forge release's publish date, as GitHub's.
  test(`${source}: the minimum release age counts from the release's publish date; a held update is not installed`, T, async () => {
    const at = new Date(Date.now() - 2 * DAY_MS).toISOString();
    const { env, key } = await profile(source, { at });
    await setMinReleaseAge(7);
    const v = await viewOf(key);
    assert.deepEqual([v.state, v.hold], ["waiting", { kind: "waiting", until: Date.parse(at) + 7 * DAY_MS }]);
    assert.deepEqual(listGroups([v]).map((g) => g.id), ["held"]);
    assert.deepEqual(popupSummary([v]).updates, []);
    assert.equal(await installUpdate(key), null);
    const esc = (t) => t.replace(/[.()]/g, "\\$&");
    await assert.rejects(installRelease(key), new RegExp(`^Error: ${esc(`install ${key}: 2.0 is held back until ${new Date(Date.parse(at) + 7 * DAY_MS).toISOString()} (minimum release age)`)}$`));
    assert.equal(env.handedOff.length, 0);
    await setMinReleaseAge(1);
    assert.equal((await viewOf(key)).state, "update", "older than the setting: offered");
  });

  test(`${source}: Pause updates holds its update everywhere`, T, async () => {
    const { env, key } = await profile(source);
    await setPaused(key, true);
    const v = await viewOf(key);
    assert.equal(v.state, "paused");
    assert.deepEqual(popupSummary([v]).updates, []);
    assert.equal(await installUpdate(key), null);
    assert.equal(env.handedOff.length, 0);
  });

  // Access review: before the hand-off, and on the card and in the popup.
  test(`${source}: an update asking for more access is reviewed before the hand-off; its card shows the review and Install anyway installs it`, T, async () => {
    const { env, key } = await profile(source, { next: { ...NEW, permissions: ["storage", "downloads"] } });
    const res = await installRelease(key);
    assert.deepEqual([res.accessReview.tag, res.accessReview.permissions], ["2.0", ["downloads"]]);
    assert.equal(env.handedOff.length, 0);
    const v = await viewOf(key);
    assert.deepEqual(accessReviewOf(v), res.accessReview, "the card shows the review");
    const summary = popupSummary([v]);
    assert.deepEqual([summary.updates.length, summary.attention.map((x) => x.key)], [0, [key]], "the popup lists it for review, not for Update all");
    const done = await installRelease(key, accessReviewOf(v).tag, undefined, { acceptAccess: res.accessReview });
    assert.equal(done.accessReview, undefined);
    assert.equal(env.handedOff.length, 1);
  });
}
