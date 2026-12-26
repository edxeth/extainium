// CWS and update-URL sources in the manager (contract: extainium-sources-contract.md,
// sections Sources, Permissions, Lib API, Background, Backup). The update
// servers answer with the real saved answers (test/fixtures/SOURCES.md); the
// CWS install uses the real Just Black CRX, whose size and hash the real
// answer announces.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { base64Encode, extensionIdFromSpki, generateSigningKey, packCrx3 } from "../src/lib/crx.js";
import { redirectTiming } from "../src/lib/net.js";
import * as manager from "../src/lib/manager.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";
import { CWS_ORIGINS, EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { updatesXml } from "../scripts/release-files.js";
import { fakeChrome, fakeGithub } from "./helpers/fake-chrome.js";
import {
  DARK_READER, JUST_BLACK, JUST_BLACK_CODEBASE, REAL_APPS, fixtureBytes, fixtureText, fakeUpdateServers,
} from "./helpers/fake-update.js";

const {
  addRepo, checkAll, checkRepo, dismissInstallBlocked, environment, exportBackup, importBackup, installFile, installRelease,
  installedOverview, linkInstalledToGithub, previewAdd, removeRepo, setTemplate, trackInstalled, trackedView,
} = manager;

const JB_KEY = `cws:${JUST_BLACK}`;
const JB_HASH = "97146df4dd16804575c8599cea9e7f49412f4e369f64c631e38c09bf111c7bb3"; // hash_sha256 of the real answer
const MV2_UBO = "cjpalhdlnbpafiamejdnhcphjbkeiagm";
const SUSPENDER = "klbibkeccnjlkjkiokjodocebajanakg";
const UBO = "fkgkibajhfbepljeaefdnfnegdcjomkh";
const UBO_UPDATE_URL = "https://cdn.jsdelivr.net/gh/gorhill/uBlock@master/dist/chromium/update.xml";
const CWS_URL = "https://clients2.google.com/service/update2/crx";
const RSA_CRX = fixtureBytes("signed-rsa.crx"); // node:crypto-signed, manifest version 1.0
const RSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-rsa.crx"];
const ECDSA_CRX = fixtureBytes("signed-ecdsa.crx");
const ECDSA_ID = JSON.parse(fixtureText("crx-fixtures.json"))["signed-ecdsa.crx"];
const zip = new Uint8Array(readFileSync(new URL("./fixtures/ext-root.zip", import.meta.url))); // manifest version 1.0
const hex = (b) => nodeCrypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OP = "extainium-op";
// The cleanup retry after a confirmed install and the refusal check wait for these.
Object.assign(manager.cleanupTiming, { retryMs: 5, settleMs: 1 });

// A browser profile at the current schema; CWS hosts granted unless grant is false.
function profile({ extensions = [], grant = true, platform = "android" } = {}) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  env.setPlatform(platform);
  if (grant) for (const o of CWS_ORIGINS) env.granted.add(o);
  return env;
}
const cwsExt = (id, version, name = "Ext") => ({ id, version, name, enabled: true, installType: "normal", updateUrl: CWS_URL });
const browserInstalls = (env, id, version, name = "Example") => {
  env.install(id, version, name);
  return manager.handleExtensionInstalled({ id, version, name, enabled: true });
};
// A synthetic app element in the real answer's form.
const appXml = (id, { version = "1.0", codebase = `https://clients2.googleusercontent.com/crx/blobs/X/${id.toUpperCase()}.crx`, hash = "0".repeat(64), size = 1 } = {}) =>
  `<app appid="${id}" cohort="1::" cohortname="" status="ok"><updatecheck _esbAllowlist="true" codebase="${codebase}" fp="1.${hash}" hash_sha256="${hash}" protected="0" size="${size}" status="ok" version="${version}"/></app>`;

for (const [key, source] of [
  [JB_KEY, newSourceRecord("cws", JUST_BLACK)],
  [`url:${UBO}`, newSourceRecord("updateUrl", UBO, { updateUrl: UBO_UPDATE_URL })],
]) {
  test(`a failed preliminary ${source.source} check records only a check error`, async () => {
    const env = profile({ grant: false });
    env.store[`repo:${key}`] = source;
    await assert.rejects(installRelease(key), (e) => {
      assert.match(e.message, /no host permission/);
      assert.equal(e.checkError, env.store[`repo:${key}`].error);
      return true;
    });
    const record = env.store[`repo:${key}`];
    assert.match(record.error, /no host permission/);
    assert.equal(record.installError, undefined);
  });
}

for (const install of [installRelease, manager.installUpdate]) {
  test(`a browser version lookup failure preserves the previous install failure via ${install === installRelease ? "installRelease" : "installUpdate"}`, async () => {
    const env = profile({ extensions: [cwsExt(JUST_BLACK, "1.0")] });
    const previous = { at: 1, version: "2.0", message: "verify archive: signature failed" };
    env.store[`repo:${JB_KEY}`] = {
      ...newSourceRecord("cws", JUST_BLACK), installError: previous,
      latest: { version: "2.0", codebase: JUST_BLACK_CODEBASE, size: null, hash: null },
    };
    env.userAgent = "No version";
    await assert.rejects(install(JB_KEY), /read browser version/);
    const record = env.store[`repo:${JB_KEY}`];
    assert.deepEqual(record.installError, previous);
    assert.match(record.error, /read browser version/);
  });
}

// ---- CWS: add, check, view ----

// Contract: check = GET update2/crx?response=updatecheck&acceptformat=crx3&prodversion=<browser>&x=id=..&v=..&uc.
test("adding a CWS link checks the store anonymously and the view shows the announced build", async () => {
  const env = profile();
  fakeGithub([]);
  const servers = fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  const key = await addRepo(`https://chromewebstore.google.com/detail/just-black/${JUST_BLACK}?hl=de`);
  assert.equal(key, JB_KEY);
  assert.equal(servers.cwsRequests.length, 1);
  const [req] = servers.cwsRequests;
  assert.deepEqual(req.params, { response: "updatecheck", acceptformat: "crx3", prodversion: "158.0.8127.100" });
  assert.deepEqual(req.xs, [{ id: JUST_BLACK, v: "0.0.0.0", uc: "" }]);
  assert.equal(req.credentials, "omit");
  const [view] = await trackedView();
  assert.equal(view.key, JB_KEY);
  assert.equal(view.source, "cws");
  assert.equal(view.record.extensionId, JUST_BLACK);
  assert.equal(view.title, "just black", "not installed: the link's name hint (sourceNameHint)");
  assert.equal(view.sourceLabel, "Chrome Web Store");
  assert.equal(view.sourceUrl, `https://chromewebstore.google.com/detail/${JUST_BLACK}`);
  assert.deepEqual(view.needsOrigins, []);
  assert.deepEqual(view.latest, { version: "3", codebase: JUST_BLACK_CODEBASE, size: 6593, hash: JB_HASH });
  assert.equal(view.state, "not-installed");
  assert.equal(view.pendingInstall, null);
  assert.equal(view.hasKey, false);
});

// Contract: CWS install = download codebase, check size and hash_sha256, verifyCrx with publisher proof, ID = record ID, hand-off.
test("installing a CWS record hands off the announced CRX after its checks; onInstalled commits it", async () => {
  const env = profile();
  fakeGithub([]);
  const crx = fixtureBytes("cws-just-black-3.crx");
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [JUST_BLACK_CODEBASE]: crx } });
  await addRepo(JUST_BLACK);
  const progress = [];
  const result = await installRelease(JB_KEY, undefined, (t) => progress.push(t));
  assert.deepEqual(result, { extensionId: JUST_BLACK, version: "3", name: "Just Black" });
  assert.ok(progress.length >= 2);
  assert.deepEqual(env.handedOff, [crx]);
  let [view] = await trackedView();
  assert.equal(view.pendingInstall.version, "3");
  assert.equal(view.title, "Just Black", "the name from the CRX manifest");
  await browserInstalls(env, JUST_BLACK, "3", "Just Black");
  [view] = await trackedView();
  assert.deepEqual(view.record.installed, { tag: null, digest: "sha256:" + JB_HASH, version: "3" });
  assert.equal(view.state, "current");
  assert.equal(view.pendingInstall, null);
});

test("a failed install is recorded on the record and the next successful install clears it", async () => {
  const env = profile();
  fakeGithub([]);
  const crx = fixtureBytes("cws-just-black-3.crx");
  const tampered = crx.slice();
  tampered[tampered.length - 100] ^= 1;
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [JUST_BLACK_CODEBASE]: tampered } });
  await addRepo(JUST_BLACK);
  await assert.rejects(installRelease(JB_KEY), /does not match the announced/);
  let record = env.store[`repo:${JB_KEY}`];
  assert.equal(record.installError.version, "3");
  assert.match(record.installError.message, /does not match the announced/);
  assert.ok(Number.isFinite(record.installError.at));
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [JUST_BLACK_CODEBASE]: crx } });
  await installRelease(JB_KEY);
  record = env.store[`repo:${JB_KEY}`];
  assert.equal("installError" in record, false, "the successful hand-off clears the failure");
});

test("a CWS download that differs from the announcement, lacks the publisher proof or is another extension is not handed off", async () => {
  const crx = fixtureBytes("cws-just-black-3.crx");
  const tampered = crx.slice();
  tampered[tampered.length - 100] ^= 1;
  const cases = [
    ["one byte changed", { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, { [JUST_BLACK_CODEBASE]: tampered }, JUST_BLACK,
      new RegExp(`^install ${JB_KEY}: the download's sha256 [0-9a-f]{64} does not match the announced ${JB_HASH}$`)],
    ["one byte short", { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, { [JUST_BLACK_CODEBASE]: crx.slice(0, -1) }, JUST_BLACK,
      new RegExp(`^install ${JB_KEY}: downloaded 6592 bytes, the update server announced 6593$`)],
    ["self-signed", { [RSA_ID]: appXml(RSA_ID, { hash: hex(RSA_CRX), size: RSA_CRX.length }) },
      { [`https://clients2.googleusercontent.com/crx/blobs/X/${RSA_ID.toUpperCase()}.crx`]: RSA_CRX }, RSA_ID,
      /no Chrome Web Store publisher proof/],
    ["another extension's CRX", { [DARK_READER]: appXml(DARK_READER, { version: "3", codebase: JUST_BLACK_CODEBASE, hash: JB_HASH, size: 6593 }) },
      { [JUST_BLACK_CODEBASE]: crx }, DARK_READER,
      new RegExp(`^install cws:${DARK_READER}: the CRX installs as extension ${JUST_BLACK}, not as ${DARK_READER}$`)],
    ["another version than announced", { [JUST_BLACK]: appXml(JUST_BLACK, { version: "4", codebase: JUST_BLACK_CODEBASE, hash: JB_HASH, size: 6593 }) },
      { [JUST_BLACK_CODEBASE]: crx }, JUST_BLACK,
      new RegExp(`^install ${JB_KEY}: the CRX holds version "3", the update server announced 4$`)],
  ];
  for (const [name, cws, files, id, error] of cases) {
    const env = profile();
    fakeGithub([]);
    fakeUpdateServers({ cws, files });
    await addRepo(id);
    await assert.rejects(installRelease(`cws:${id}`), (e) => error.test(e.message), name);
    assert.equal(env.handedOff.length, 0, name);
  }
});

// Contract: noupdate with v=0.0.0.0 = not offered to this browser; never claimed removed.
test("a store answer of noupdate shows the extension as not offered, keeps the malware hint and installs nothing", async () => {
  const env = profile({ extensions: [cwsExt(MV2_UBO, "1.62.0", "uBlock Origin"), cwsExt(SUSPENDER, "7.1.8")] });
  fakeGithub([]);
  fakeUpdateServers({ cws: Object.fromEntries([MV2_UBO, SUSPENDER].map((id) => [id, REAL_APPS.get(id)])) });
  await trackInstalled(MV2_UBO);
  await trackInstalled(SUSPENDER);
  const views = await trackedView();
  assert.deepEqual(views.map((v) => [v.key, v.state, v.latest, v.record.unavailable]), [
    [`cws:${MV2_UBO}`, "not-offered", null, { malware: false }],
    [`cws:${SUSPENDER}`, "not-offered", null, { malware: true }],
  ]);
  assert.equal(views[0].title, "uBlock Origin");
  assert.deepEqual(views.map((v) => v.canInstall), [false, false]);
  const previous = { at: 1, version: "2", message: "verify archive: signature failed" };
  env.store[`repo:cws:${MV2_UBO}`].installError = previous;
  await assert.rejects(installRelease(`cws:${MV2_UBO}`), /^Error: install cws:\w+: the Chrome Web Store offers no build of this extension to this browser$/);
  assert.deepEqual(env.store[`repo:cws:${MV2_UBO}`].installError, previous);
  assert.equal(env.handedOff.length, 0);
});

test("adding an ID the store does not know fails with the store's status and keeps nothing", async () => {
  const env = profile();
  fakeGithub([]);
  fakeUpdateServers({ cws: { ["a".repeat(32)]: REAL_APPS.get("a".repeat(32)) } });
  await assert.rejects(addRepo("a".repeat(32)), /^Error: check cws:a{32}: the Chrome Web Store does not know this extension \(error-unknownApplication\)$/);
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")), []);
});

// Contract: batches split so each URL stays under 7000 bytes.
test("checkAll checks 200 CWS records in batches under 7000 characters, each ID once", async () => {
  const env = profile();
  fakeGithub([]);
  const ids = Array.from({ length: 200 }, (_, i) => hex(String(i)).slice(0, 32).replace(/[0-9a-f]/g, (c) => "abcdefghijklmnop"[parseInt(c, 16)]));
  for (const id of ids) env.store[`repo:cws:${id}`] = newSourceRecord("cws", id);
  const servers = fakeUpdateServers({ cws: Object.fromEntries(ids.map((id) => [id, appXml(id, { version: "2.0" })])) });
  const { errors } = await checkAll();
  assert.deepEqual(errors, []);
  assert.ok(servers.cwsRequests.length > 1);
  for (const r of servers.cwsRequests) assert.ok(r.url.length <= 7000, String(r.url.length));
  assert.deepEqual(servers.cwsRequests.flatMap((r) => r.ids).sort(), [...ids].sort());
  assert.ok((await trackedView()).every((v) => v.latest.version === "2.0"));
});

test("a failed store request gives each record of it an error naming the record and the status; GitHub records are still checked", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1", assets: [] }]);
  env.store["repo:o/r"] = newRecord("o", "r");
  env.store[`repo:${JB_KEY}`] = newSourceRecord("cws", JUST_BLACK);
  fakeUpdateServers({ status: 503 });
  const { errors } = await checkAll();
  assert.deepEqual(errors, [`check ${JB_KEY}: HTTP 503 from clients2.google.com`]);
  assert.equal(env.store[`repo:${JB_KEY}`].error, errors[0]);
  assert.ok(env.store["repo:o/r"].releases, "the GitHub record was checked");
});

test("a store answer that lists an extension not asked for is refused", async () => {
  profile();
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(DARK_READER) } });
  await assert.rejects(addRepo(JUST_BLACK), new RegExp(`^Error: check ${JB_KEY}: the update server's answer lists extension "${DARK_READER}", which was not asked for$`));
});

// Contract: new hosts are optional; the view lists the origins a record still needs.
test("without the CWS host permission nothing is fetched, the error names the origin and the view lists the origins", async () => {
  const env = profile({ grant: false });
  fakeGithub([]);
  const servers = fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  await assert.rejects(addRepo(JUST_BLACK), /^Error: check cws:\w+: no host permission for https:\/\/clients2\.google\.com\/\*$/);
  assert.equal(servers.cwsRequests.length, 0);
  env.store[`repo:${JB_KEY}`] = newSourceRecord("cws", JUST_BLACK);
  assert.deepEqual((await trackedView())[0].needsOrigins, CWS_ORIGINS);
  env.granted.add("https://*/*");
  assert.deepEqual((await trackedView())[0].needsOrigins, []);
});

test("adding a CWS ID that a GitHub record already follows is refused", async () => {
  const env = profile();
  fakeGithub([]);
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: JUST_BLACK };
  await assert.rejects(addRepo(JUST_BLACK), new RegExp(`^Error: add repo: extension ${JUST_BLACK} is already tracked as o/r$`));
});

// ---- self-hosted update URLs ----

const uboExt = (version = "1.76.0") => ({ id: UBO, version, name: "uBlock Origin", enabled: true, installType: "normal", updateUrl: UBO_UPDATE_URL });

// Contract: GET <update_url>?x=id%3D<id>%26v%3D<version>%26uc; its host as an optional permission.
test("tracking a self-hosted extension needs its host, then reads its update.xml (the real uBlock one) with its installed version", async () => {
  const env = profile({ extensions: [uboExt()] });
  fakeGithub([]);
  const servers = fakeUpdateServers({ files: { [UBO_UPDATE_URL]: fixtureText("ublock-jsdelivr-update.xml") } });
  let [row] = await installedOverview();
  assert.deepEqual({ kind: row.kind, canTrack: row.canTrack, needsOrigins: row.needsOrigins, updateHost: row.updateHost, trackedKey: row.trackedKey },
    { kind: "selfUpdating", canTrack: "updateUrl", needsOrigins: ["https://cdn.jsdelivr.net/*"], updateHost: "cdn.jsdelivr.net", trackedKey: null });
  await assert.rejects(trackInstalled(UBO), /^Error: check url:\w+: no host permission for https:\/\/cdn\.jsdelivr\.net\/\*$/);
  // Review F2 (owner decision): a missing permission does not delete the new
  // record; it keeps the error and the view asks for the origin.
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")), [`repo:url:${UBO}`]);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://cdn.jsdelivr.net/*"]);
  assert.deepEqual(servers.requests, [], "nothing fetched without the permission");
  env.granted.add("https://cdn.jsdelivr.net/*");
  await checkRepo(`url:${UBO}`).then(manager.refreshBadge); // as the card's check does
  assert.deepEqual(servers.requests, [`${UBO_UPDATE_URL}?x=id%3D${UBO}%26v%3D1.76.0%26uc`]);
  const [view] = await trackedView();
  assert.equal(view.source, "updateUrl");
  assert.equal(view.record.extensionId, UBO);
  assert.equal(view.title, "uBlock Origin");
  assert.equal(view.sourceLabel, "cdn.jsdelivr.net");
  assert.equal(view.sourceUrl, UBO_UPDATE_URL);
  assert.deepEqual(view.latest, { version: "1.77.0", codebase: "https://github.com/gorhill/uBlock/releases/download/1.77.0/uBlock0_1.77.0.chromium.crx", size: null, hash: null });
  assert.equal(view.state, "update");
  assert.deepEqual(view.needsOrigins, [], "github.com is a required host");
  assert.equal(env.badge, "1", "the badge counts updates of every source");
  [row] = await installedOverview();
  assert.deepEqual([row.kind, row.trackedKey, row.canTrack], ["tracked", `url:${UBO}`, null]);
});

const SELF_URL = "https://example.org/ext/update.xml";
const selfHosted = (id, version) => ({ id, version, name: "Example", enabled: true, installType: "normal", updateUrl: SELF_URL });
// updates.xml as Extainium's own release script writes it (scripts/release-files.js).
const serveUpdate = ({ appid, version, codebase, crx }) => fakeUpdateServers({ files: { [SELF_URL]: updatesXml({ appid, version, codebase }), [codebase]: crx } });

test("installing a self-hosted record verifies the CRX's ID and version and hands it off", async () => {
  const env = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  serveUpdate({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/ext/x.crx", crx: RSA_CRX });
  const key = await trackInstalled(RSA_ID);
  assert.deepEqual([(await trackedView())[0].state, (await trackedView())[0].canInstall], ["update", true]);
  assert.deepEqual(await installRelease(key), { extensionId: RSA_ID, version: "1.0", name: "Example" });
  assert.deepEqual(env.handedOff, [RSA_CRX]);
  await browserInstalls(env, RSA_ID, "1.0");
  assert.deepEqual((await trackedView())[0].record.installed, { tag: null, digest: "sha256:" + hex(RSA_CRX), version: "1.0" });
});

test("a self-hosted CRX of another ID or version than announced is refused", async () => {
  for (const [crx, version, error] of [
    [ECDSA_CRX, "1.0", new RegExp(`^install url:${RSA_ID}: the CRX installs as extension ${ECDSA_ID}, not as ${RSA_ID}$`)],
    [RSA_CRX, "9.9", new RegExp(`^install url:${RSA_ID}: the CRX holds version "1.0", the update server announced 9.9$`)],
  ]) {
    const env = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
    env.granted.add("https://example.org/*");
    fakeGithub([]);
    serveUpdate({ appid: RSA_ID, version, codebase: "https://example.org/ext/x.crx", crx });
    await trackInstalled(RSA_ID);
    await assert.rejects(installRelease(`url:${RSA_ID}`), (e) => error.test(e.message));
    assert.equal(env.handedOff.length, 0);
  }
});

test("noupdate for the installed version is current; an update.xml without the extension is an error", async () => {
  const env = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  const xml = (id) => `<?xml version="1.0"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0"><app appid="${id}"><updatecheck status="noupdate"/></app></gupdate>`;
  const servers = fakeUpdateServers({ files: { [SELF_URL]: xml(RSA_ID) } });
  await trackInstalled(RSA_ID);
  const [view] = await trackedView();
  assert.equal(view.state, "current");
  assert.equal(view.latest.version, "0.9");
  // Review F6: the view says that no downloadable build exists (no Reinstall).
  assert.deepEqual([view.latest.codebase, view.canInstall], [null, false]);
  await assert.rejects(installRelease(`url:${RSA_ID}`), /^Error: install url:\w+: the update server offers nothing newer than the installed version 0\.9$/);
  assert.equal(servers.requests.length, 2, "the install checked again");
  fakeUpdateServers({ files: { [SELF_URL]: xml(ECDSA_ID) } });
  const { errors } = await checkAll();
  assert.deepEqual(errors, [`check url:${RSA_ID}: example.org lists no update for this extension`]);
});

// ---- redirects to hosts without a permission (review F2) ----
// Chromium follows a redirect for an extension only to a host it holds a
// permission for, else fetch fails without saying why (measured, see
// fakeUpdateServers). Owner decision: the error names the destination's
// origin, the record remembers it and its view asks for it.

const MIRROR = "https://mirror.example.net/ext/update.xml";
test("an update check redirected to a host without a permission names that origin, keeps the new record and asks for the origin", async () => {
  const env = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({
    redirects: { [SELF_URL]: MIRROR },
    files: { [MIRROR]: updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/ext/x.crx" }) },
  });
  await assert.rejects(trackInstalled(RSA_ID),
    new RegExp(`^Error: check url:${RSA_ID}: example\\.org redirects to mirror\\.example\\.net, and there is no host permission for https://mirror\\.example\\.net/\\*$`));
  let [view] = await trackedView();
  assert.equal(view.key, `url:${RSA_ID}`, "the new record is kept");
  assert.match(view.record.error, /redirects to mirror\.example\.net/);
  assert.deepEqual(view.needsOrigins, ["https://mirror.example.net/*"]);
  env.granted.add("https://mirror.example.net/*");
  await checkRepo(`url:${RSA_ID}`);
  [view] = await trackedView();
  assert.deepEqual([view.needsOrigins, view.record.error, view.state, view.latest.version], [[], null, "update", "1.0"]);
});

test("a CRX download redirected to a host without a permission names that origin and hands off nothing; granted, it installs", async () => {
  const env = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  const codebase = "https://example.org/ext/x.crx";
  const blob = "https://objects.example.net/blob/x.crx";
  fakeUpdateServers({ files: { [SELF_URL]: updatesXml({ appid: RSA_ID, version: "1.0", codebase }), [blob]: RSA_CRX }, redirects: { [codebase]: blob } });
  const key = await trackInstalled(RSA_ID);
  await assert.rejects(installRelease(key),
    new RegExp(`^Error: download ${key} 1\\.0: example\\.org redirects to objects\\.example\\.net, and there is no host permission for https://objects\\.example\\.net/\\*$`));
  assert.equal(env.handedOff.length, 0);
  assert.deepEqual((await trackedView())[0].needsOrigins, ["https://objects.example.net/*"]);
  env.granted.add("https://objects.example.net/*");
  assert.deepEqual(await installRelease(key), { extensionId: RSA_ID, version: "1.0", name: "Example" });
  assert.deepEqual(env.handedOff, [RSA_CRX]);
});

test("without the webRequest API a redirect is not followed, even with https://*/*; a redirect to http is refused as not https", async () => {
  const env = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
  env.granted.add("https://example.org/*");
  env.granted.add("https://*/*");
  delete globalThis.chrome.webRequest;
  fakeGithub([]);
  const log = fakeUpdateServers({
    redirects: { [SELF_URL]: MIRROR },
    files: { [MIRROR]: updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/ext/x.crx" }) },
  });
  await assert.rejects(trackInstalled(RSA_ID),
    new RegExp(`^Error: check url:${RSA_ID}: example\\.org redirects, and the browser does not say where, so it is not followed$`));
  assert.ok(!log.requests.some((u) => u.startsWith(MIRROR)), "the unknown destination is not requested");
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")), [], "no permission can help: the record goes");

  const http = profile({ extensions: [selfHosted(RSA_ID, "0.9")] });
  http.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({ redirects: { [SELF_URL]: "http://example.org/ext/update.xml" } });
  await assert.rejects(trackInstalled(RSA_ID),
    new RegExp(`^Error: check url:${RSA_ID}: example\\.org redirects to http://example\\.org/ext/update\\.xml, which is not an https URL$`));
  assert.deepEqual(Object.keys(http.store).filter((k) => k.startsWith("repo:")), [], "no permission can help: the record goes");
});

// ---- the Installed list ----

test("installedOverview groups every installed extension by kind with its track action", async () => {
  const TITANIUM = "jlbggdgofbcndkkdimpeccablefilpkm";
  const ids = Array.from({ length: 7 }, (_, i) => String.fromCharCode(97 + i).repeat(32));
  const env = profile({ grant: false, extensions: [
    { ...cwsExt(ids[0], "1.0", "A store one"), icons: [{ size: 16, url: "chrome://extension-icon/a/16/0" }, { size: 128, url: "chrome://extension-icon/a/128/0" }] },
    { id: ids[1], version: "2", name: "B self", enabled: true, installType: "normal", updateUrl: "https://gitflic.ru/x/update.xml" },
    { id: ids[2], version: "3", name: "C plain", enabled: false, installType: "normal" },
    { id: ids[3], version: "4", name: "D unpacked", enabled: true, installType: "development" },
    { id: ids[4], version: "5", name: "E policy", enabled: true, installType: "admin", updateUrl: CWS_URL },
    { id: TITANIUM, version: "6", name: "Titanium", enabled: true, installType: "normal" },
    { id: ids[5], version: "7", name: "F linked", enabled: true, installType: "normal" },
    { id: ids[6], version: "8", name: "G http", enabled: true, installType: "normal", updateUrl: "http://example.org/u.xml" },
  ] });
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: ids[5] };
  const rows = Object.fromEntries((await installedOverview()).map((r) => [r.name, [r.kind, r.canTrack, r.trackedKey, r.needsOrigins, r.icon, r.updateHost]]));
  assert.deepEqual(rows, {
    "A store one": ["cws", "cws", null, CWS_ORIGINS, "chrome://extension-icon/a/128/0", "clients2.google.com"],
    "B self": ["selfUpdating", "updateUrl", null, ["https://gitflic.ru/*"], null, "gitflic.ru"],
    "C plain": ["unmanaged", "github", null, [], null, null],
    "D unpacked": ["unmanaged", "github", null, [], null, null],
    "E policy": ["browser", null, null, [], null, "clients2.google.com"],
    Titanium: ["browser", null, null, [], null, null],
    "F linked": ["tracked", null, "o/r", [], null, null],
    "G http": ["selfUpdating", "github", null, [], null, "example.org"],
  });
});

test("trackInstalled refuses browser-provided and unmanaged extensions and a second track", async () => {
  const env = profile({ extensions: [
    { id: "a".repeat(32), version: "1", name: "Policy", enabled: true, installType: "admin", updateUrl: CWS_URL },
    { id: "b".repeat(32), version: "1", name: "Plain", enabled: true, installType: "normal" },
    cwsExt(JUST_BLACK, "3", "Just Black"),
  ] });
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  await assert.rejects(trackInstalled("a".repeat(32)), /^Error: track a{32}: Policy cannot be tracked through its own update server: the browser provides it$/);
  await assert.rejects(trackInstalled("b".repeat(32)), /^Error: track b{32}: Plain cannot be tracked through its own update server: it has no update URL; link it to a repository instead$/);
  await assert.rejects(trackInstalled("c".repeat(32)), /^Error: track c{32}: no installed extension has this ID$/);
  assert.equal(await trackInstalled(JUST_BLACK), JB_KEY);
  await assert.rejects(trackInstalled(JUST_BLACK), new RegExp(`^Error: track ${JUST_BLACK}: ${JB_KEY} is already tracked$`));
  assert.equal((await trackedView())[0].state, "current");
  assert.equal(Object.keys(env.store).filter((k) => k.startsWith("repo:")).length, 1);
});

// Contract: linkInstalledToGithub adds a GitHub record for an unmanaged extension; identity rules unchanged.
test("linking an unmanaged extension to a GitHub repo follows its ID; an asset of another ID is an identity change", async () => {
  const PLAIN = "b".repeat(32);
  const env = profile({ extensions: [{ id: PLAIN, version: "0.5", name: "Plain", enabled: true, installType: "normal" }, cwsExt(JUST_BLACK, "3")] });
  const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
  const otherId = await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" })));
  fakeGithub([{ tag: "v1", assets: [{ name: "example.crx", bytes: await packCrx3(zip, pkcs8) }] }]);
  await assert.rejects(linkInstalledToGithub(PLAIN, JUST_BLACK), new RegExp(`^Error: link ${PLAIN}: not a supported repository: "${JUST_BLACK}"$`));
  await assert.rejects(linkInstalledToGithub(JUST_BLACK, "o/r"), new RegExp(`^Error: link ${JUST_BLACK} to o/r: Ext updates from its own update URL ${CWS_URL}; track it instead$`));
  assert.equal(await linkInstalledToGithub(PLAIN, "https://github.com/o/r"), "o/r");
  await assert.rejects(linkInstalledToGithub(PLAIN, "o/s"), new RegExp(`^Error: link ${PLAIN} to o/s: extension ${PLAIN} is already tracked as o/r$`));
  let [view] = await trackedView();
  assert.deepEqual([view.key, view.source, view.record.extensionId, view.title, view.sourceLabel, view.sourceUrl], ["o/r", "github", PLAIN, "Plain", "GitHub", "https://github.com/o/r"]);
  await setTemplate("o/r", "example.crx");
  [view] = await trackedView();
  assert.equal(view.state, "identity-change");
  assert.equal(view.canInstall, true, "a matching asset exists (the identity change is the state's business)");
  assert.deepEqual([view.record.identityChange.from, view.record.identityChange.to], [PLAIN, otherId]);
});

// AGENTS.md: every exported state-changing function runs under operation(), once.
test("the new operations take the operation lock once each", async () => {
  const PLAIN = "b".repeat(32);
  const env = profile({ extensions: [cwsExt(DARK_READER, "1"), { id: PLAIN, version: "1", name: "Plain", enabled: true, installType: "normal" }] });
  fakeGithub([]);
  fakeUpdateServers({
    cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK), [DARK_READER]: appXml(DARK_READER) },
    files: { [JUST_BLACK_CODEBASE]: fixtureBytes("cws-just-black-3.crx") },
  });
  const counted = async (name, call) => {
    const n = env.locks.requests.filter((x) => x === OP).length;
    await call();
    assert.equal(env.locks.requests.filter((x) => x === OP).length - n, 1, name);
  };
  await counted("addRepo (CWS)", () => addRepo(JUST_BLACK));
  await counted("installRelease (CWS)", () => installRelease(JB_KEY));
  await counted("trackInstalled", () => trackInstalled(DARK_READER));
  await counted("linkInstalledToGithub", () => linkInstalledToGithub(PLAIN, "o/r"));
  await counted("checkAll (all sources)", () => checkAll());
  await counted("dismissInstallBlocked", () => dismissInstallBlocked());
  assert.equal(env.locks.isHeld(OP), false);
});

// ---- Extainium updating itself ----

// Contract: the new instance's runtime.onInstalled (reason "update") confirms its own pending install.
test("Extainium tracks its own update URL, installs its next version, and the new instance confirms that install", async () => {
  const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
  const selfId = await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" })));
  const updateUrl = "https://github.com/edxeth/extainium/releases/latest/download/updates.xml";
  const codebase = "https://github.com/edxeth/extainium/releases/download/v1.0/extainium.crx";
  const env = profile({ platform: "desktop", extensions: [{ id: selfId, version: "0.9", name: "Extainium", enabled: true, installType: "normal", updateUrl }] });
  env.runtimeId = selfId;
  env.manifestVersion = "0.9";
  fakeGithub([]);
  fakeUpdateServers({ files: { [updateUrl]: updatesXml({ appid: selfId, version: "1.0", codebase }), [codebase]: await packCrx3(zip, pkcs8) } });
  assert.equal(await manager.confirmOwnInstall({ reason: "update", previousVersion: "0.8" }), false, "nothing waits");
  const key = await trackInstalled(selfId);
  assert.deepEqual((await trackedView())[0].needsOrigins, []);
  await installRelease(key);
  // The browser replaces the running Extainium: no management.onInstalled reaches the old instance.
  env.install(selfId, "1.0", "Extainium");
  env.manifestVersion = "1.0";
  assert.equal(await manager.confirmOwnInstall({ reason: "update", previousVersion: "0.9" }), true);
  const [view] = await trackedView();
  assert.equal(view.record.installed.version, "1.0");
  assert.equal(view.state, "current");
  assert.equal(view.pendingInstall, null);
});

// ---- the desktop flag hint ----

async function quickRefusedInstall(env, { fileGone = true } = {}) {
  // Without the flag Chromium's installer refuses at once and deletes the copy.
  env.onDownloadStarted = async (id) => { if (fileGone) env.files.get(id).exists = false; };
  await installFile(RSA_CRX, "x.crx");
  await sleep(50);
}

// Contract: desktop pending installs completed but never confirmed whose copy vanished at once -> installBlocked { at, hint: "flag" }.
test("on desktop, a hand-off that completed at once and whose copy the browser deleted sets installBlocked until dismissed", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  let e = await environment();
  assert.deepEqual(e, { platform: "desktop", browserVersion: "156.0.8078.79", installNeedsFlag: true, installBlocked: null });
  await quickRefusedInstall(env);
  e = await environment();
  assert.equal(e.installBlocked.hint, "flag");
  assert.ok(Number.isFinite(e.installBlocked.at));
  assert.deepEqual((await trackedView()).installBlocked, e.installBlocked);
  await dismissInstallBlocked();
  assert.equal((await environment()).installBlocked, null);
  assert.equal((await trackedView()).installBlocked, null);
});

test("installBlocked stays unset on Android, with Titanium's helper, when the copy remains, and is cleared by a confirmed install", async () => {
  const android = profile();
  fakeGithub([]);
  assert.deepEqual(await environment(), { platform: "android", browserVersion: "158.0.8127.100", installNeedsFlag: false, installBlocked: null });
  await quickRefusedInstall(android);
  assert.equal((await environment()).installBlocked, null, "Android");
  const titanium = profile({ platform: "desktop", extensions: [{ id: "jlbggdgofbcndkkdimpeccablefilpkm", version: "1", name: "Titanium", enabled: true, installType: "normal" }] });
  fakeGithub([]);
  assert.equal((await environment()).installNeedsFlag, false);
  await quickRefusedInstall(titanium);
  assert.equal((await environment()).installBlocked, null, "Titanium's helper");
  const cleared = profile({ platform: "desktop" });
  fakeGithub([]);
  await quickRefusedInstall(cleared);
  assert.ok((await environment()).installBlocked);
  await installFile(ECDSA_CRX, "y.crx");
  await browserInstalls(cleared, ECDSA_ID, "1.0");
  assert.equal((await environment()).installBlocked, null, "installs work now");
});

// Review F9: the refusal check must not depend on the hand-off's page staying
// open: the candidate is stored on the install entry and the sweep (service
// worker) judges it.
test("on desktop, a refused install whose page went away before its download ended is detected by the sweep", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  env.newDownloadState = "in_progress";
  const { promise: started, resolve } = Promise.withResolvers();
  env.onDownloadStarted = async () => resolve();
  installFile(RSA_CRX, "x.crx"); // its page goes away below; it never ends
  await started;
  while (!env.changedListeners.size) await sleep(1);
  env.locks.abandon(OP);
  // No prompt held the download: it completed at once, the installer refused
  // and deleted the copy, and no page heard of it.
  const f = env.files.get(1);
  Object.assign(f, { state: "complete", endTime: new Date(Date.parse(f.startTime) + 15).toISOString(), exists: false });
  await manager.sweepDownloads(Date.now() + 1000); // the next sweep
  const { installBlocked } = await environment();
  assert.equal(installBlocked && installBlocked.hint, "flag");
});

// ---- a hand-off no Add extension prompt held (extension-mime-request-handling not "Always prompt for install") ----
// Chromium 158 (download_item_impl.cc, chrome_download_manager_delegate.cc,
// crx_installer.cc; ungoogled add-flag-to-configure-extension-downloading.patch):
// a prompt holds the download "in_progress" until it is answered. "Download as
// regular file" runs no installer (the download completes once its file is
// written, the copy stays); the default setting'\''s installer refuses at once
// and deletes the copy. A Cancel or Add answered within INSTALL_REFUSED_MS, or
// another process removing the file, look the same through chrome.downloads,
// so Extainium only reads "no prompt held it" and says what to check if no
// prompt appeared; the copy is no evidence (review 2026-12-17 F1, F4).

// Brief 2026-12-17: the card and the banner name the setting.
test("on desktop, a CRX that completed at once after its file was named reads as unprompted: the hand-off and the banner say so", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  const res = await installFile(RSA_CRX, "x.crx"); // completes at once, the copy stays
  assert.equal(await manager.handOffState(res.token), "no-prompt");
  const { installBlocked } = await environment();
  assert.equal(installBlocked && installBlocked.hint, "flag");
  assert.equal(installBlocked.extensionId, RSA_ID);
  assert.deepEqual(env.removed, [], "the copy is Extainium'\''s to delete only after the grace period");
});

// Brief 2026-12-17: a card of a tracked record says it too (trackedView pendingInstall).
test("on desktop, an unprompted store install marks the card'\''s pending install", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [JUST_BLACK_CODEBASE]: fixtureBytes("cws-just-black-3.crx") } });
  await addRepo(JUST_BLACK);
  await installRelease(JB_KEY);
  await sleep(50);
  const [view] = await trackedView();
  assert.equal(view.state, "not-applied");
  assert.equal(view.pendingInstall.noPrompt, true);
  assert.equal((await environment()).installBlocked?.hint, "flag");
  assert.equal(env.removed.length, 0);
});

// Brief 2026-12-17 + probe on ungoogled-chromium 158.0.8127.88: a fresh
// profile asks where to save the plain download; the item has filename ""
// until the user picks a place, then completes within milliseconds.
test("on desktop, a plain download that waited for the browser'\''s Save dialog counts from when its file was named", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  env.newDownloadState = "in_progress";
  env.onDownloadStarted = async (id) => {
    Object.assign(env.files.get(id), { filename: "", startTime: new Date(Date.now() - 30000).toISOString() }); // the Save dialog is open
  };
  const handing = installFile(RSA_CRX, "x.crx");
  while (!env.changedListeners.size) await sleep(1);
  await sleep(manager.INSTALL_REFUSED_MS + 100); // the user picks a place
  const f = env.files.get(1);
  f.filename = "/home/u/Downloads/Example-1_0";
  env.emitChanged({ id: 1, filename: { previous: "", current: f.filename } });
  await sleep(5);
  Object.assign(f, { state: "complete", endTime: new Date().toISOString() });
  env.emitChanged({ id: 1, state: { previous: "in_progress", current: "complete" } });
  const res = await handing;
  await sleep(50);
  assert.equal(await manager.handOffState(res.token), "no-prompt");
  assert.equal((await environment()).installBlocked?.hint, "flag");
});

// Brief 2026-12-17: not while the prompt waits, nor once it was answered.
test("on desktop, a download held by the Add extension prompt is not read as unprompted", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  env.newDownloadState = "in_progress"; // the file is named; the prompt holds the completion
  const handing = installFile(RSA_CRX, "x.crx");
  while (!env.changedListeners.size) await sleep(1);
  await sleep(30);
  await manager.sweepDownloads(Date.now() + 60000);
  assert.equal((await environment()).installBlocked, null, "the prompt is not answered yet");
  // Cancelled after a second and a half: the copy stays (crx_installer.cc OnInstallPromptDone deletes nothing).
  const f = env.files.get(1);
  Object.assign(f, { state: "complete", endTime: new Date(Date.now() + 1500).toISOString() });
  env.emitChanged({ id: 1, state: { previous: "in_progress", current: "complete" } });
  const res = await handing;
  await sleep(50);
  await manager.sweepDownloads(Date.now() + 60000);
  assert.equal(await manager.handOffState(res.token), "pending");
  assert.equal((await environment()).installBlocked, null);
});

// Review 2026-12-17 F1: the copy says nothing about why nothing installed (a
// refusal, another process, or an accepted installer delete it; a saved file
// or a cancelled prompt keep it), so every quick completion reads the same.
test("on desktop, a quick completion reads the same whether its copy stays, was removed before the first check, or the installer deleted it", async () => {
  const states = [];
  for (const gone of [false, true]) {
    const env = profile({ platform: "desktop" });
    fakeGithub([]);
    env.onDownloadStarted = async (id) => { if (gone) env.files.get(id).exists = false; };
    const res = await installFile(RSA_CRX, "x.crx");
    await sleep(50);
    await manager.sweepDownloads(Date.now() + 20000);
    states.push([await manager.handOffState(res.token), (await environment()).installBlocked?.hint]);
  }
  assert.deepEqual(states, [["no-prompt", "flag"], ["no-prompt", "flag"]]);
});

// Review 2026-12-17 F2: the hand-off'\''s page closed while the Save dialog was
// open; the service worker notes when the browser named the file.
test("on desktop, a plain save after a Save dialog is read as unprompted also when its page went away before the file was named", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  env.newDownloadState = "in_progress";
  env.onDownloadStarted = async (id) => {
    Object.assign(env.files.get(id), { filename: "", startTime: new Date(Date.now() - 30000).toISOString() });
  };
  installFile(RSA_CRX, "x.crx");
  while (!env.changedListeners.size) await sleep(1);
  await sleep(5);
  env.locks.abandon(OP);
  env.changedListeners.clear(); // the page is gone
  const f = env.files.get(1);
  f.filename = "/home/u/Downloads/Example-1_0";
  await manager.noteDownloadChanged({ id: 1, filename: { previous: "", current: f.filename } }); // background.js
  Object.assign(f, { state: "complete", endTime: new Date(Date.now() + 5).toISOString() });
  await manager.sweepDownloads(Date.now() + 60000);
  assert.equal((await environment()).installBlocked?.hint, "flag");
  assert.equal((await trackedView()).installBlocked?.extensionId, RSA_ID);
});

// Review 2026-12-17 F3: the sweep that finds a page-less completion may come
// minutes later (re-armed while the download was in progress).
test("on desktop, an unprompted completion the sweep finds minutes later still raises the notice", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  env.newDownloadState = "in_progress";
  installFile(RSA_CRX, "x.crx");
  while (!env.changedListeners.size) await sleep(1);
  env.locks.abandon(OP);
  await manager.sweepDownloads(Date.now() + 30000); // still downloading
  const f = env.files.get(1);
  Object.assign(f, { state: "complete", endTime: new Date(Date.parse(f.startTime) + 15).toISOString(), exists: false });
  await manager.sweepDownloads(Date.now() + 3 * 60000);
  assert.equal((await environment()).installBlocked?.hint, "flag");
});

// Review 2026-12-17 F4: a retry'\''s prompt is open: the card does not repeat the
// earlier hand-off'\''s notice; once a prompt held a download, the setting works.
test("on desktop, an open retry hides the card'\''s unprompted notice, and a held prompt retracts the banner", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [JUST_BLACK_CODEBASE]: fixtureBytes("cws-just-black-3.crx") } });
  await addRepo(JUST_BLACK);
  await installRelease(JB_KEY); // unprompted
  await sleep(50);
  assert.equal((await trackedView())[0].pendingInstall.noPrompt, true);
  env.newDownloadState = "in_progress"; // the retry'\''s prompt is open
  const retry = installRelease(JB_KEY);
  while (!env.changedListeners.size) await sleep(1);
  await sleep(10);
  assert.equal((await trackedView())[0].pendingInstall.noPrompt, false, "a prompt may be open now");
  const f = env.files.get(2);
  Object.assign(f, { state: "complete", endTime: new Date(Date.now() + 1500).toISOString() }); // cancelled after 1.5 s
  env.emitChanged({ id: 2, state: { previous: "in_progress", current: "complete" } });
  await retry;
  await sleep(50);
  assert.equal((await environment()).installBlocked, null, "a prompt held the retry: the setting works");
});

// Review 2026-12-17 F5: the page'\''s onStarted write waits for storage; the
// browser names the file meanwhile, and the prompt is answered after 1.1 s.
test("on desktop, a file named while the hand-off'\''s start was being recorded is timed from the naming", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  env.newDownloadState = "in_progress";
  env.hooks.beforeSet = async (obj) => {
    if (Object.values(obj).some((v) => v && v.token && v.downloadId === 1 && !v.targetAt && !v.downloadDone)) await sleep(1200);
  };
  env.onDownloadStarted = async (id) => {
    env.emitChanged({ id, filename: { previous: "", current: env.files.get(id).filename } });
    setTimeout(() => {
      Object.assign(env.files.get(id), { state: "complete", endTime: new Date().toISOString() });
      env.emitChanged({ id, state: { previous: "in_progress", current: "complete" } });
    }, 1100);
  };
  const res = await installFile(RSA_CRX, "x.crx");
  await sleep(50);
  assert.equal(await manager.handOffState(res.token), "pending");
  assert.equal((await environment()).installBlocked, null);
});

// Review 2026-12-17 F6: an entry stored by an earlier version (refusalCandidate:
// within 3 s of its start) is not read under the new rule.
test("on desktop, a refusal candidate stored by an earlier version raises no notice after the upgrade", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  await environment();
  const start = Date.now() - 5000;
  env.store["install:old"] = {
    token: "old", repoKey: null, extensionId: RSA_ID, version: "1.0", installed: { version: "1.0", tag: null, digest: null },
    at: start, downloadId: 7, startedAt: start, downloadDone: true, promptAt: start + 2000, promptSeq: 1,
    promptFrom: start + 2000, promptTo: start + 2000, confirmedAt: null, fileGone: false, removeError: null, refusalCandidate: true,
  };
  env.files.set(7, { state: "complete", exists: true, startTime: new Date(start).toISOString(), endTime: new Date(start + 2000).toISOString() }); // cancelled after 2 s
  await manager.sweepDownloads(Date.now() + 20000);
  assert.equal(await manager.handOffState("old"), "pending");
  assert.equal((await environment()).installBlocked, null);
});


// Closure review F9 (repro sweep-races.mjs, first case): a hand-off's
// onStarted write is queued for the state lock ahead of the sweep, so the
// sweep's entries differ from what it saw before taking the lock; it judges
// the entries it reads under the lock.
test("on desktop, a sweep judges a refused download whose start was recorded just before the sweep took the lock", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  await environment();
  const STATE = "extainium-state";
  const { promise: held, resolve: release } = Promise.withResolvers();
  const { promise: got, resolve: acquired } = Promise.withResolvers();
  const locker = navigator.locks.request(STATE, async () => { acquired(); await held; });
  await got;
  const now = Date.now();
  const entry = {
    token: "late", repoKey: null, extensionId: RSA_ID, version: "1.0", installed: { version: "1.0", tag: null, digest: null },
    at: now, downloadId: null, downloadDone: false, promptAt: null, confirmedAt: null, fileGone: false,
  };
  env.store["install:late"] = entry;
  const started = navigator.locks.request(STATE, async () => {
    env.store["install:late"] = { ...entry, downloadId: 42, startedAt: now };
    env.files.set(42, { state: "complete", exists: false, startTime: new Date(now).toISOString(), endTime: new Date(now + 15).toISOString() });
  });
  const sweeping = manager.sweepDownloads();
  while ((await navigator.locks.query()).pending.filter((x) => x.name === STATE).length < 2) await sleep(1);
  release();
  await Promise.all([locker, started, sweeping]);
  await manager.sweepDownloads(Date.now() + 1000); // the next sweep, after the browser's file check could run
  assert.equal((await environment()).installBlocked?.hint, "flag");
});

// Closure review F13 (repro sweep-races.mjs, second case): an older refusal
// candidate judged after a newer install was confirmed is retired.
test("on desktop, an old refusal candidate does not set installBlocked after a later install was confirmed", async () => {
  const env = profile({ platform: "desktop" });
  fakeGithub([]);
  const old = await installFile(RSA_CRX, "a.crx");
  await sleep(30); // the page's own check still sees the copy
  const newer = await installFile(ECDSA_CRX, "b.crx");
  await browserInstalls(env, newer.extensionId, "1.0");
  assert.equal((await environment()).installBlocked, null);
  env.files.get(1).exists = false; // the old copy is gone only now
  await manager.sweepDownloads();
  assert.equal((await environment()).installBlocked, null, "installs work: the newer one was confirmed");
  assert.equal(Object.values(env.store).some((e) => e && e.token === old.token && e.refusalCandidate), false, "the old candidate is retired");
});

// ---- backup format 4 ----

test("a backup carries CWS and update-URL records and restores them; an existing record keeps its state", async () => {
  const env = profile({ extensions: [uboExt()] });
  env.granted.add("https://cdn.jsdelivr.net/*");
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [UBO_UPDATE_URL]: fixtureText("ublock-jsdelivr-update.xml") } });
  await addRepo(JUST_BLACK);
  await trackInstalled(UBO);
  const text = await exportBackup();
  const backup = JSON.parse(text);
  assert.equal(backup.version, 4); // no forge records: format 4
  assert.deepEqual(backup.repos, []);
  assert.deepEqual(backup.sources.map(({ addedAt, latestSeen, ...s }) => s), [
    { source: "cws", id: JUST_BLACK, name: null, installed: null },
    { source: "updateUrl", id: UBO, updateUrl: UBO_UPDATE_URL, name: "uBlock Origin", installed: null },
  ]);
  // When each version was first seen (the minimum release age counts from it) goes along.
  assert.deepEqual(backup.sources.map((s) => s.latestSeen.version), ["3", "1.77.0"]);
  assert.deepEqual(backup.settings, { minReleaseAgeDays: 0, checkIntervalHours: 6 });
  const fresh = profile({ extensions: [uboExt()] });
  fresh.granted.add("https://cdn.jsdelivr.net/*");
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [UBO_UPDATE_URL]: fixtureText("ublock-jsdelivr-update.xml") } });
  const { count, errors } = await importBackup(text);
  assert.equal(count, 2);
  assert.deepEqual(errors, []);
  const views = await trackedView();
  assert.deepEqual(views.map((v) => [v.key, v.state]), [[JB_KEY, "not-installed"], [`url:${UBO}`, "update"]]);
  assert.deepEqual(views.map((v) => v.record.latestSeen), backup.sources.map((s) => s.latestSeen), "the import's check keeps the first-seen times");
  fresh.store[`repo:${JB_KEY}`] = { ...fresh.store[`repo:${JB_KEY}`], name: "Kept" };
  await importBackup(text);
  assert.equal(fresh.store[`repo:${JB_KEY}`].name, "Kept");
});

// Review F4: one record per extension ID, as addRepo and trackInstalled keep it:
// an incoming record of an ID that an existing or earlier imported record
// follows is skipped with a warning.
test("importing a backup skips a record whose extension ID another record already follows, with a warning", async () => {
  const env = profile();
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  env.store["repo:o/r"] = { ...newRecord("o", "r"), extensionId: JUST_BLACK };
  const backup = {
    format: "extainium-backup", version: 4, exportedAt: "2026-11-24T00:00:00.000Z", keys: {}, fileKeys: {},
    repos: [{ owner: "p", repo: "q", template: null, includePrereleases: false, extensionId: DARK_READER, installed: null, addedAt: 1 }],
    sources: [
      { source: "cws", id: JUST_BLACK, name: "Just Black", installed: null, addedAt: 1 },
      { source: "cws", id: DARK_READER, name: "Dark Reader", installed: null, addedAt: 1 },
      { source: "updateUrl", id: UBO, updateUrl: UBO_UPDATE_URL, name: "uBlock Origin", installed: null, addedAt: 1 },
      { source: "cws", id: UBO, name: "uBlock Origin", installed: null, addedAt: 1 },
    ],
  };
  const { count, warnings } = await importBackup(JSON.stringify(backup));
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")).sort(), ["repo:o/r", "repo:p/q", `repo:url:${UBO}`]);
  assert.deepEqual(warnings, [
    `cws:${JUST_BLACK}: extension ${JUST_BLACK} is already tracked as o/r; cws:${JUST_BLACK} was not imported`,
    `cws:${DARK_READER}: extension ${DARK_READER} is already tracked as p/q; cws:${DARK_READER} was not imported`,
    `cws:${UBO}: extension ${UBO} is already tracked as url:${UBO}; cws:${UBO} was not imported`,
  ]);
  assert.equal(count, 2, "the records imported");
  // A backup of the same profile, imported again, changes nothing and warns about nothing.
  const again = await importBackup(await exportBackup());
  assert.deepEqual(again.warnings, []);
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("repo:")).sort(), ["repo:o/r", "repo:p/q", `repo:url:${UBO}`]);
});

// Closure review F11 (repro backup-orphan-key.mjs): which records are imported
// is decided before any key moves; the key of a skipped record stays a file
// key (selectable for file installs), never an orphan repo key.
test("importing a backup whose GitHub record is skipped for a duplicate ID keeps that record's key as a file key", async () => {
  const env = profile();
  fakeGithub([]);
  fakeUpdateServers({ cws: {} });
  const newKey = () => {
    const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    return { b64: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"), spki: new Uint8Array(publicKey.export({ type: "spki", format: "der" })) };
  };
  const stored = newKey(); // already a file key here
  const fresh = newKey(); // only in the backup
  const storedId = await extensionIdFromSpki(stored.spki);
  const freshId = await extensionIdFromSpki(fresh.spki);
  env.store[`filekey:${storedId}`] = stored.b64;
  env.store[`repo:cws:${storedId}`] = newSourceRecord("cws", storedId);
  env.store[`repo:cws:${freshId}`] = newSourceRecord("cws", freshId);
  const gh = (repo, extensionId) => ({ owner: "o", repo, template: null, includePrereleases: false, extensionId, installed: null, addedAt: 1 });
  const backup = {
    format: "extainium-backup", version: 4, exportedAt: "2026-11-24T00:00:00.000Z",
    repos: [gh("r", storedId), gh("s", freshId)], sources: [], keys: { "o/r": stored.b64, "o/s": fresh.b64 }, fileKeys: {},
  };
  const { count, warnings } = await importBackup(JSON.stringify(backup));
  assert.equal(count, 0);
  assert.deepEqual(warnings, [
    `o/r: extension ${storedId} is already tracked as cws:${storedId}; o/r was not imported`,
    `o/s: extension ${freshId} is already tracked as cws:${freshId}; o/s was not imported`,
  ]);
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("key:")), [], "no repo key without its repo");
  assert.deepEqual((await manager.fileKeysView()).map((k) => k.extensionId).sort(), [storedId, freshId].sort());
  assert.equal(env.store[`filekey:${storedId}`], stored.b64);
  assert.equal(env.store[`filekey:${freshId}`], fresh.b64);
});

test("a version 4 backup with a malformed source entry is refused naming the entry and field", async () => {
  profile();
  fakeGithub([]);
  const base = { format: "extainium-backup", version: 4, exportedAt: "2026-11-24T00:00:00.000Z", repos: [], keys: {}, fileKeys: {} };
  for (const [entry, error] of [
    [{ source: "amo", id: JUST_BLACK }, /^Error: import backup: sources #1: source is not "cws" or "updateUrl": "amo"$/],
    [{ source: "cws", id: "x" }, /^Error: import backup: sources #1: id is not 32 letters a-p: "x"$/],
    [{ source: "updateUrl", id: UBO, updateUrl: "http://h/u.xml" }, /^Error: import backup: sources #1 \(url:\w+\): updateUrl is not an https URL: "http:\/\/h\/u.xml"$/],
    [{ source: "cws", id: JUST_BLACK, installed: "3" }, /sources #1 \(cws:\w+\): installed is not null/],
    [{ source: "cws", id: JUST_BLACK, name: 5 }, /sources #1 \(cws:\w+\): name is not null/],
  ]) {
    await assert.rejects(importBackup(JSON.stringify({ ...base, sources: [entry] })), error, JSON.stringify(entry));
  }
  await assert.rejects(importBackup(JSON.stringify({ ...base, sources: [{ source: "cws", id: JUST_BLACK }, { source: "cws", id: JUST_BLACK }] })), /sources #2 \(cws:\w+\): listed twice/);
  await assert.rejects(importBackup(JSON.stringify(base)), /^Error: import backup: sources is not a list$/);
});

// Phone run 0.1.20: removing the last store record left Extainium holding Google's
// hosts. Optional host permissions no record needs any more are given back.
test("removing the last record that needs an optional host gives that permission back; others stay", async () => {
  const env = profile();
  fakeGithub([]);
  const OTHER = "a".repeat(32);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK), [OTHER]: appXml(OTHER) } });
  env.granted.add("https://cdn.example.org/*"); // granted for a record that no longer exists
  env.granted.add("https://*/*"); // broad grant: covers no CWS origin pattern exactly, needed by nothing
  await addRepo(JUST_BLACK);
  await addRepo(OTHER);

  await removeRepo(JB_KEY, false);
  for (const o of CWS_ORIGINS) assert.ok(env.granted.has(o), `${o} stays: another store record needs it`);
  assert.ok(!env.granted.has("https://cdn.example.org/*"), "an origin no record needs is given back");

  await removeRepo(`cws:${OTHER}`, false);
  for (const o of CWS_ORIGINS) assert.ok(!env.granted.has(o), `${o} is given back with the last store record`);
  assert.ok(!env.granted.has("https://*/*"), "the broad grant is given back when nothing needs it");
  const required = JSON.parse(readFileSync(new URL("../src/manifest.json", import.meta.url), "utf8")).host_permissions;
  for (const o of required) assert.ok(env.granted.has(o), `required ${o} is never removed`);
});

// ---- Microsoft Edge Add-ons ----

const EDGE_ITEM = "odfafepnkmbhccpbejgmiehpchacaeak"; // the ID of the real Edge answer (fixture)
const EDGE_DELIVERY = "https://msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com/*";

// An Edge listing becomes an update-URL record checked with Microsoft's update service; the install verifies the CRX as for any update URL.
test("an Edge listing adds an update-server record and installs its signed CRX", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  env.granted.add("https://example.org/*");
  fakeGithub([]);
  fakeUpdateServers({ files: {
    [EDGE_UPDATE_URL]: updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/edge.crx" }),
    "https://example.org/edge.crx": RSA_CRX,
  } });
  const key = await addRepo(`https://microsoftedge.microsoft.com/addons/detail/example/${RSA_ID}`);
  assert.equal(key, `url:${RSA_ID}`);
  const [view] = await trackedView();
  assert.equal(view.record.updateUrl, EDGE_UPDATE_URL);
  assert.equal(view.sourceLabel, "Microsoft Edge Add-ons");
  assert.equal(view.sourceUrl, `https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`);
  assert.equal(view.canInstall, true);
  await installRelease(key);
  assert.deepEqual(env.handedOff, [RSA_CRX]);
});

// The real Edge answer announces an http codebase: the check keeps Microsoft's https host for it and asks for that host.
test("checking an Edge item with the real answer records the https delivery URL and needs its host", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([]);
  const servers = fakeUpdateServers({ files: { [EDGE_UPDATE_URL]: fixtureText("edge-update.xml") } });
  const key = await addRepo(`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${EDGE_ITEM}`);
  assert.equal(key, `url:${EDGE_ITEM}`);
  const req = new URL(servers.requests[0]);
  assert.equal(req.origin + req.pathname, "https://edge.microsoft.com/extensionwebstorebase/v1/crx");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(req.searchParams.get("x"))), { id: EDGE_ITEM, v: "0.0.0.0", uc: "" });
  const [view] = await trackedView();
  assert.equal(view.state, "not-installed");
  assert.equal(view.latest.version, "2026.1127.77.4");
  assert.equal(new URL(view.latest.codebase).origin, "https://msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com");
  assert.deepEqual(view.needsOrigins, [EDGE_DELIVERY]);
  assert.equal(view.canInstall, true);
});

// Microsoft answers error-unknownApplication for an ID it does not list (seen live 2026-12-17).
test("an Edge listing whose ID Microsoft does not know is not tracked and names the update service", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([]);
  fakeUpdateServers({ files: { [EDGE_UPDATE_URL]: `<?xml version="1.0" encoding="utf-8"?><gupdate xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" server="prod" protocol="2.0" xmlns="http://www.google.com/update2/response"><daystart elapsed_days="2907" elapsed_seconds="54096" /><app appid="${RSA_ID}" status="error-unknownApplication" /></gupdate>` } });
  await assert.rejects(addRepo(`https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`), new RegExp(`check url:${RSA_ID}: edge\\.microsoft\\.com lists no update for this extension$`));
  assert.equal((await trackedView()).length, 0);
  assert.equal(Object.keys(env.store).filter((k) => k.startsWith("repo:")).length, 0);
});

// ---- leading-zero versions ----

const KILL_REFERRER = "bbanejjnomfdapclboglpaldknagccia";
// The store offers "1.03" (fixture); the browser reports the installed build as "1.3".
test("the store's 1.03 is current for the browser's 1.3 and an update over 1.2", async () => {
  const app = fixtureText("kill-referrer-update.xml").match(/<app [\s\S]*<\/app>/)[0];
  for (const [installed, state] of [["1.3", "current"], ["1.2", "update"], ["1.4", "current"]]) {
    profile({ extensions: [cwsExt(KILL_REFERRER, installed, "Kill the Referrer")] });
    fakeGithub([]);
    fakeUpdateServers({ cws: { [KILL_REFERRER]: app } });
    await addRepo(KILL_REFERRER);
    const [view] = await trackedView();
    assert.deepEqual([view.latest.version, view.state], ["1.03", state], installed);
  }
});

// ---- Add preview (previewAdd: read-only, read as the first check reads the server) ----

const storeSnapshot = (env) => JSON.stringify(env.store);

test("previewAdd reports a malware flag even when the extension is installed", async () => {
  const MAL = "b".repeat(32);
  profile({ extensions: [cwsExt(MAL, "1.0", "Flagged")] });
  fakeGithub([]);
  const app = `<app appid="${MAL}" status="ok"><updatecheck status="ok" _malware="true" codebase="https://clients2.googleusercontent.com/crx/blobs/X/${MAL.toUpperCase()}.crx" version="2.0" size="1" hash_sha256="${"0".repeat(64)}"/></app>`;
  fakeUpdateServers({ cws: { [MAL]: app } });
  const p = await previewAdd(MAL);
  assert.deepEqual([p.state, p.unavailable], ["not-offered", { malware: true }]);
});

test("previewAdd reads a store item as the first check will, writes nothing, and then finds the record", async () => {
  const env = profile({ extensions: [cwsExt(JUST_BLACK, "2", "Just Black")] });
  fakeGithub([]);
  const servers = fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  const before = storeSnapshot(env);
  const p = await previewAdd(`https://chromewebstore.google.com/detail/just-black/${JUST_BLACK}`);
  assert.deepEqual(p, {
    kind: "source", key: JB_KEY, source: "cws", id: JUST_BLACK, sourceLabel: "Chrome Web Store",
    installed: { name: "Just Black", version: "2", icon: null }, needsOrigins: [],
    latest: { version: "3", size: 6593 }, unavailable: null, state: "update",
  });
  assert.deepEqual(servers.cwsRequests.map((r) => r.xs), [[{ id: JUST_BLACK, v: "0.0.0.0", uc: "" }]], "the check's request");
  assert.equal(storeSnapshot(env), before, "the preview writes nothing");
  await addRepo(JUST_BLACK);
  assert.equal((await trackedView())[0].state, p.state, "the first check agrees with the preview");
  assert.deepEqual(await previewAdd(JUST_BLACK), { kind: "existing", key: JB_KEY });
});

// The CWS request names v=0.0.0.0, so "noupdate" means "not offered", also for an installed item.
test("previewAdd shows a store item the store does not offer as not offered, as the check stores it", async () => {
  const env = profile({ extensions: [cwsExt(SUSPENDER, "7", "The Great Suspender")] });
  fakeGithub([]);
  fakeUpdateServers({ cws: { [SUSPENDER]: REAL_APPS.get(SUSPENDER) } });
  const p = await previewAdd(SUSPENDER);
  assert.deepEqual([p.latest, p.unavailable, p.state], [null, { malware: true }, "not-offered"]);
  assert.equal(Object.keys(env.store).filter((k) => k.startsWith("repo:")).length, 0);
  await addRepo(SUSPENDER);
  const [view] = await trackedView();
  assert.deepEqual([view.latest, view.record.unavailable, view.state], [null, { malware: true }, "not-offered"]);
});

test("previewAdd without the store's hosts asks the server nothing and names the hosts to request", async () => {
  const env = profile({ grant: false });
  fakeGithub([]);
  const servers = fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  const p = await previewAdd(JUST_BLACK);
  assert.deepEqual([p.kind, p.needsOrigins, p.latest, p.unavailable, p.state], ["source", CWS_ORIGINS, null, null, "unknown"]);
  assert.deepEqual(servers.requests, []);
  for (const o of CWS_ORIGINS) env.granted.add(o);
  assert.deepEqual((await previewAdd(JUST_BLACK)).latest, { version: "3", size: 6593 });
});

// Edge items are update-URL records: the request names the installed version, so "noupdate" means up to date.
test("previewAdd of an Edge listing asks Microsoft's update service with the installed version", async () => {
  const env = profile({ extensions: [{ id: RSA_ID, version: "1.0", name: "Example", enabled: true, installType: "normal", icons: [{ size: 16, url: "small.png" }, { size: 128, url: "big.png" }] }] });
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([]);
  const noupdate = updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/edge.crx" }).replace(/<updatecheck [^>]*\/>/, '<updatecheck status="noupdate"/>');
  const servers = fakeUpdateServers({ files: { [EDGE_UPDATE_URL]: noupdate } });
  const p = await previewAdd(`https://microsoftedge.microsoft.com/addons/detail/example/${RSA_ID}`);
  assert.equal(Object.fromEntries(new URLSearchParams(new URL(servers.requests[0]).searchParams.get("x"))).v, "1.0");
  assert.deepEqual([p.key, p.source, p.sourceLabel, p.installed, p.latest, p.state], [
    `url:${RSA_ID}`, "updateUrl", "Microsoft Edge Add-ons", { name: "Example", version: "1.0", icon: "big.png" }, { version: "1.0", size: null }, "current",
  ]);
});

// Microsoft answers error-unknownApplication for an ID it does not list (seen live 2026-12-17).
test("previewAdd of an Edge listing Microsoft does not know fails as the check does, naming the preview", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([]);
  fakeUpdateServers({ files: { [EDGE_UPDATE_URL]: `<?xml version="1.0" encoding="utf-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0" server="prod"><app appid="${RSA_ID}" status="error-unknownApplication" /></gupdate>` } });
  await assert.rejects(previewAdd(`https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`), new RegExp(`^Error: preview url:${RSA_ID}: edge\\.microsoft\\.com lists no update for this extension$`));
  assert.equal(Object.keys(env.store).filter((k) => k.startsWith("repo:")).length, 0);
});

test("previewAdd of an extension ID that a GitHub repo already follows finds that repo", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  assert.deepEqual(await previewAdd(`https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`), { kind: "existing", key: "o/r" });
});

test("previewAdd lists the newest stable release's assets of a GitHub repo without tracking it", async () => {
  const env = profile();
  fakeGithub([
    { tag: "v2.0-beta", prerelease: true, publishedAt: "2026-03-01T00:00:00Z", assets: [{ name: "ext-2.0-beta.crx", bytes: new Uint8Array([9]) }] },
    { tag: "v1.2.3", publishedAt: "2026-02-01T00:00:00Z", assets: [{ name: "ext-1.2.3.crx", bytes: new Uint8Array([1, 2, 3]) }, { name: "notes.txt", bytes: new Uint8Array([4]) }] },
    { tag: "v1.0", publishedAt: "2026-01-01T00:00:00Z", assets: [{ name: "ext-1.0.zip", bytes: new Uint8Array([5]) }] },
  ]);
  const before = storeSnapshot(env);
  const p = await previewAdd("https://github.com/o/r");
  assert.deepEqual(p, {
    kind: "github", key: "o/r", owner: "o", repo: "r", needsOrigins: [],
    release: {
      tag: "v1.2.3", publishedAt: "2026-02-01T00:00:00Z", htmlUrl: "https://github.com/o/r/releases/tag/v1.2.3", prerelease: false,
      assets: [{ name: "ext-1.2.3.crx", size: 3, package: true }, { name: "notes.txt", size: 1, package: false }],
    },
  });
  assert.equal(storeSnapshot(env), before, "the preview writes nothing");
  await addRepo("o/r");
  assert.deepEqual(await previewAdd("https://github.com/O/R/releases"), { kind: "existing", key: "o/r" });
});

test("addRepo with the preview's asset choice sets the template and links the extension in the same operation", async () => {
  profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX, digest: `sha256:${hex(RSA_CRX)}` }] }]);
  assert.equal(await addRepo("o/r", { name: "ext-1.0.crx", tag: "v1.0" }), "o/r");
  const [view] = await trackedView();
  assert.deepEqual([view.record.template, view.record.extensionId, view.latest.tag, view.state], ["ext-{version}.crx", RSA_ID, "v1.0", "not-installed"]);
});

test("addRepo with an asset choice it cannot use tracks nothing", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await assert.rejects(addRepo("o/r", { name: "ext.crx" }), /^Error: add repo: the asset choice for o\/r is not \{ name, tag \}/);
  await assert.rejects(addRepo(JUST_BLACK, { name: "ext.crx", tag: "v1.0" }), /^Error: add repo: \S+ is not a GitHub repo/);
  // The asset's head is not a CRX: linking fails after the first check, and the repo is removed again.
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: new Uint8Array(64) }] }]);
  await assert.rejects(addRepo("o/r", { name: "ext.crx", tag: "v1.0" }));
  assert.equal(Object.keys(env.store).filter((k) => k.startsWith("repo:")).length, 0);
});

// Issue #12: the listing link's slug names an item that is not installed, in the preview and on its card, until the browser names it.
test("a store listing's slug names an uninstalled item in the preview and the record; the installed name wins", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([]);
  fakeUpdateServers({
    cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) },
    files: { [EDGE_UPDATE_URL]: updatesXml({ appid: RSA_ID, version: "1.0", codebase: "https://example.org/edge.crx" }) },
  });
  const cwsLink = `https://chromewebstore.google.com/detail/just-black/${JUST_BLACK}`;
  const edgeLink = `https://microsoftedge.microsoft.com/addons/detail/u-block_origin/${RSA_ID}`;
  const before = storeSnapshot(env);
  assert.deepEqual([(await previewAdd(cwsLink)).name, (await previewAdd(edgeLink)).name], ["just black", "u block origin"]);
  assert.equal("name" in (await previewAdd(JUST_BLACK)), false, "no slug, no hint");
  assert.equal(storeSnapshot(env), before, "the previews write nothing");
  await addRepo(cwsLink);
  await addRepo(edgeLink);
  assert.deepEqual([env.store[`repo:${JB_KEY}`].name, env.store[`repo:url:${RSA_ID}`].name], ["just black", "u block origin"]);
  assert.equal(env.store[`repo:${JB_KEY}`].extensionId, JUST_BLACK, "the ID stays the identity");
  const title = async (key) => (await trackedView()).find((v) => v.key === key).title;
  assert.equal(await title(JB_KEY), "just black");
  await browserInstalls(env, JUST_BLACK, "3", "Just Black");
  assert.equal(await title(JB_KEY), "Just Black", "the browser's name wins once installed");
  // Installed before the add: the browser's name, in the preview (installed.name only) and the record.
  await removeRepo(JB_KEY);
  for (const o of CWS_ORIGINS) env.granted.add(o); // a removal may release the hosts
  const p = await previewAdd(cwsLink);
  assert.deepEqual([p.installed.name, "name" in p], ["Just Black", false]);
  await addRepo(cwsLink);
  assert.equal(env.store[`repo:${JB_KEY}`].name, "Just Black");
  // A bare ID names nothing: the card shows the ID.
  await removeRepo(`url:${RSA_ID}`);
  env.granted.add("https://edge.microsoft.com/*");
  await addRepo(`https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`);
  assert.equal(await title(`url:${RSA_ID}`), RSA_ID);
});

// Contract: assetChoice is null or { name, tag }; any other value, also a falsey one, is refused before a record is created.
test("addRepo refuses a malformed asset choice, also false, 0 or an empty string, and tracks nothing", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  const servers = fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) } });
  for (const choice of [false, 0, "", "ext.crx", [], { name: "ext.crx", tag: 1 }]) {
    await assert.rejects(addRepo("o/r", choice), new RegExp(`^Error: add repo: the asset choice for o/r is not \\{ name, tag \\}: ${JSON.stringify(choice).replace(/[[\]{}]/g, "\\$&")}$`), JSON.stringify(choice));
    await assert.rejects(addRepo(JUST_BLACK, choice), new RegExp(`^Error: add repo: ${JUST_BLACK} is not a GitHub repo, so it has no release asset to choose$`), JSON.stringify(choice));
  }
  assert.deepEqual(Object.keys(env.store).filter((k) => /^(?:repo|key):/.test(k)), []);
  assert.deepEqual(servers.requests, [], "nothing was asked");
  // null and an omitted choice still add.
  assert.equal(await addRepo("o/r", null), "o/r");
  assert.equal(await addRepo(JUST_BLACK), JB_KEY);
});

// ---- review round 1 of the Add preview: one record per ID, a usable choice, full rollback, pagination, isolated checks ----

const repoKeys = (env) => Object.keys(env.store).filter((k) => k.startsWith("repo:")).sort();

// AGENTS.md: one record per extension ID. A GitHub CRX whose ID another record follows is refused, naming that record.
test("adding a GitHub repo whose chosen CRX installs as an already tracked extension is refused and names the existing record", async () => {
  const env = profile();
  env.store[`repo:cws:${RSA_ID}`] = newSourceRecord("cws", RSA_ID);
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  const e = await addRepo("o/r", { name: "ext.crx", tag: "v1.0" }).catch((x) => x);
  assert.match(e.message, new RegExp(`^link o/r: extension ${RSA_ID} is already tracked as cws:${RSA_ID}$`));
  assert.equal(e.trackedKey, `cws:${RSA_ID}`);
  assert.deepEqual(repoKeys(env), [`repo:cws:${RSA_ID}`]);
  // GitHub repo against GitHub repo, also through Choose asset on a repo already tracked.
  delete env.store[`repo:cws:${RSA_ID}`];
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }], { owner: "a", repo: "b" });
  await addRepo("a/b", { name: "ext.crx", tag: "v1.0" });
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.crx", bytes: RSA_CRX }] }]);
  await assert.rejects(addRepo("o/r", { name: "ext.crx", tag: "v1.0" }), /already tracked as a\/b$/);
  await addRepo("o/r");
  await assert.rejects(manager.chooseAsset("o/r", "ext.crx", "v1.0"), /^Error: link o\/r: extension \w+ is already tracked as a\/b$/);
  assert.equal(env.store["repo:o/r"].extensionId, null);
});

// A pre-release switch that the one-record-per-ID rule refuses leaves the setting as it was.
test("turning on pre-releases is undone when the pre-release installs as an extension another record follows", async () => {
  const env = profile();
  env.store[`repo:cws:${RSA_ID}`] = newSourceRecord("cws", RSA_ID);
  fakeGithub([
    { tag: "v1.0", publishedAt: "2026-01-01T00:00:00Z", assets: [{ name: "ext.crx", bytes: ECDSA_CRX }] },
    { tag: "v2.0b1", prerelease: true, publishedAt: "2026-02-01T00:00:00Z", assets: [{ name: "ext.crx", bytes: RSA_CRX }] },
  ]);
  await addRepo("o/r", { name: "ext.crx", tag: "v1.0" });
  assert.equal(env.store["repo:o/r"].extensionId, ECDSA_ID);
  await assert.rejects(manager.setPrereleases("o/r", true), new RegExp(`already tracked as cws:${RSA_ID}$`));
  assert.equal(env.store["repo:o/r"].includePrereleases, false);
  assert.equal(env.store["repo:o/r"].extensionId, ECDSA_ID);
});

test("an asset choice that no longer names one file of the release is refused and tracks nothing", async () => {
  const env = profile();
  // The file was replaced after the preview.
  const gh = fakeGithub([{ tag: "v1.0", assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }] }]);
  gh.releases = [{ tag: "v1.0", assets: [{ name: "different.crx", bytes: RSA_CRX }] }];
  await assert.rejects(addRepo("o/r", { name: "ext-1.0.crx", tag: "v1.0" }), /^Error: add repo: release v1\.0 of o\/r has no file "ext-1\.0\.crx"$/);
  assert.deepEqual(repoKeys(env), []);
  // Its template matches two files of the release.
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext-1.0.crx", bytes: RSA_CRX }, { name: "ext-2.0.crx", bytes: RSA_CRX }] }]);
  await assert.rejects(addRepo("o/r", { name: "ext-1.0.crx", tag: "v1.0" }), /^Error: add repo: the file name template ext-\{version\}\.crx of o\/r does not select exactly one file/);
  assert.deepEqual(repoKeys(env), []);
});

test("a failed add removes the signing key it generated and keeps one that was there before", async () => {
  const env = profile();
  fakeGithub([{ tag: "v1.0", assets: [{ name: "ext.zip", bytes: new Uint8Array([0]) }] }]);
  const setBadgeText = chrome.action.setBadgeText;
  chrome.action.setBadgeText = async () => { throw new Error("badge unavailable"); };
  try {
    await assert.rejects(addRepo("o/r", { name: "ext.zip", tag: "v1.0" }), /badge unavailable/);
    assert.deepEqual(Object.keys(env.store).filter((k) => /^(?:repo|key):/.test(k)), [], "no record, no new key");
    const kept = base64Encode((await generateSigningKey()).pkcs8);
    env.store["key:o/r"] = kept;
    await assert.rejects(addRepo("o/r", { name: "ext.zip", tag: "v1.0" }), /badge unavailable/);
    assert.equal(env.store["key:o/r"], kept, "a key kept from before stays");
    assert.deepEqual(repoKeys(env), []);
  } finally {
    chrome.action.setBadgeText = setBadgeText;
  }
});

// The preview showed no missing host; at Add the server redirects to a new one: nothing stays tracked, and the error names the host to allow.
test("a store add that fails for a newly needed host tracks nothing and names that host", async () => {
  const env = profile();
  env.granted.add("https://edge.microsoft.com/*");
  fakeGithub([]);
  const waitMs = redirectTiming.waitMs;
  redirectTiming.waitMs = 100;
  try {
    fakeUpdateServers({ redirects: { [EDGE_UPDATE_URL]: "https://mirror.example.net/feed" } });
    const e = await addRepo(`https://microsoftedge.microsoft.com/addons/detail/${RSA_ID}`).catch((x) => x);
    assert.match(e.message, /mirror\.example\.net/);
    assert.deepEqual(e.neededOrigins, ["https://mirror.example.net/*"]);
    assert.deepEqual(repoKeys(env), []);
  } finally {
    redirectTiming.waitMs = waitMs;
  }
});

// The first check pages on until a package file; the preview must find the same one.
test("previewAdd pages on past releases without a package file", async () => {
  profile();
  fakeGithub([
    { tag: "v2", publishedAt: "2026-02-01T00:00:00Z", assets: [{ name: "notes.txt", bytes: new Uint8Array([1]) }] },
    { tag: "v1", publishedAt: "2026-01-01T00:00:00Z", assets: [{ name: "ext.crx", bytes: RSA_CRX }] },
  ], { pageSize: 1 });
  const p = await previewAdd("o/r");
  assert.deepEqual([p.release.tag, p.release.assets.map((a) => a.package)], ["v1", [true]]);
});

// Each source's check result is stored when it arrives, not after the slowest server (as before querySources).
test("a stalled update server does not hold back storing the store's check results", async () => {
  const env = profile({ extensions: [uboExt()] });
  env.granted.add("https://cdn.jsdelivr.net/*");
  fakeGithub([]);
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [UBO_UPDATE_URL]: fixtureText("ublock-jsdelivr-update.xml") } });
  await addRepo(JUST_BLACK);
  await trackInstalled(UBO);
  env.store[`repo:${JB_KEY}`].latest = null;
  let release;
  const stalled = new Promise((resolve) => { release = resolve; });
  fakeUpdateServers({ cws: { [JUST_BLACK]: REAL_APPS.get(JUST_BLACK) }, files: { [UBO_UPDATE_URL]: () => stalled } });
  const done = checkAll();
  for (let i = 0; i < 100 && !env.store[`repo:${JB_KEY}`].latest; i++) await sleep(10);
  const stored = env.store[`repo:${JB_KEY}`].latest;
  release(new Response(fixtureText("ublock-jsdelivr-update.xml")));
  await done;
  assert.equal(stored && stored.version, "3", "stored while the other server was still silent");
});
