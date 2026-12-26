// The life of a package's security report (manager.js "Security reports"): scanned
// before the hand-off, shown and looked up only for the build the browser is
// known to run, compared with the last confirmed build, gone with the extension.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import fc from "fast-check";
import { extensionIdFromSpki, packCrx3, zipFromCrx } from "../src/lib/crx.js";
import { buildZip, crc32 } from "../src/lib/zip.js";
import * as manager from "../src/lib/manager.js";
import { fakeChrome, fakeGithub, v1Backup } from "./helpers/fake-chrome.js";

const { checkVirusTotal, importBackup, installFile, installRelease, removeRepo, setVtApiKey, trackInstalledFile, trackedView } = manager;
const K = "o/r";
Object.assign(manager.cleanupTiming, { retryMs: 1, settleMs: 1 });
const sha256 = (bytes) => nodeCrypto.createHash("sha256").update(bytes).digest("hex");

const { privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
const ID = await extensionIdFromSpki(new Uint8Array(nodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" })));

// A CRX of extension ID at version whose script is js.
function build(version, js) {
  const file = (name, text) => {
    const data = new TextEncoder().encode(text);
    return { name, method: 0, flags: 0, mtime: 0, mdate: 0, crc: crc32(data), uncompSize: data.length, data };
  };
  return packCrx3(buildZip([
    file("manifest.json", JSON.stringify({ manifest_version: 3, name: "Example", version, background: { service_worker: "bg.js" } })),
    file("bg.js", js),
  ]), PKCS8);
}
const RISKY = 'fetch("https://discord.com/api/webhooks/1/a");';
const CLEAN1 = await build("1.0", 'fetch("https://api.one.net/");');
const REBUILT1 = await build("1.0", 'fetch("https://rebuilt.one.net/");');
const RISKY2 = await build("2.0", RISKY);
const RISKY3 = await build("3.0", RISKY + "// three");

// o/r tracked, its releases v0, v1, ... offering crxs.
async function tracking(...crxs) {
  const env = fakeChrome();
  await track(crxs);
  return env;
}
async function track(crxs) {
  fakeGithub(crxs.map((bytes, n) => ({ tag: `v${n}`, publishedAt: `2026-01-0${n + 1}T00:00:00Z`, assets: [{ name: "example.crx", bytes, digest: "sha256:" + sha256(bytes) }] })));
  await importBackup(v1Backup([{
    owner: "o", repo: "r", pattern: "^example\\.crx$", includePrereleases: false, extensionId: ID, keyPkcs8: null,
    installed: null, releases: null, etag: null, checkedAt: null, error: null, addedAt: 1,
  }]));
}
function browserInstalls(env, version) {
  env.install(ID, version);
  return manager.handleExtensionInstalled({ id: ID, version, name: "Example", enabled: true });
}
function browserUninstalls(env) {
  env.extensions = env.extensions.filter((e) => e.id !== ID);
  return manager.handleExtensionUninstalled(ID);
}
const shown = async () => (await trackedView())[0].securityReport;
// installRelease as the user does it: a build held for its scan is confirmed.
async function install(key, tag) {
  const res = await installRelease(key, tag);
  return res.securityReview ? installRelease(key, tag, undefined, { acceptSecurityRisk: res.securityReview }) : res;
}

// VirusTotal behind the current fetch: answers every hash with malicious: 1, after during().
function virusTotal(during = async () => {}) {
  const asked = [];
  const next = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://www.virustotal.com/")) return next(url, init);
    asked.push(String(url).split("/").at(-1));
    await during();
    return new Response(JSON.stringify({ data: { attributes: { last_analysis_stats: { malicious: 1, suspicious: 0, harmless: 60, undetected: 5 } } } }), { status: 200 });
  };
  return asked;
}

test("a file installed without a repo is scanned, and its report returned names the CRX handed off", async () => {
  const env = fakeChrome();
  const { securityReport } = await installFile(RISKY2, "local.crx");
  assert.equal(securityReport.sha256, sha256(env.handedOff[0]));
  assert.equal(securityReport.riskLevel, "critical");
});

test("a standalone ZIP signed with a kept file key reports the signed CRX hash", async () => {
  const env = fakeChrome();
  env.store["filekey:" + ID] = Buffer.from(PKCS8).toString("base64");
  const file = await installFile(zipFromCrx(RISKY2), "local.zip", "file:" + ID);
  assert.equal(file.securityReport.sha256, sha256(env.handedOff[0]));
  assert.equal(file.securityReport.riskLevel, "critical");
});

test("accepting the third identical attempt keeps its scan and VirusTotal lookup", async () => {
  const env = await tracking(CLEAN1);
  for (let i = 0; i < 3; i++) await install(K, "v0");
  await browserInstalls(env, "1.0");
  assert.equal((await shown())?.sha256, sha256(CLEAN1));
  await manager.reconcileInstalls({ startedAt: Date.now() + 1000 });
  await setVtApiKey("key");
  const asked = virusTotal();
  await checkVirusTotal(K, sha256(CLEAN1));
  assert.deepEqual(asked, [sha256(CLEAN1)]);
});

test("a fresh install after three identical attempts gets its own confirmed scan", async () => {
  const env = await tracking(CLEAN1);
  for (let i = 0; i < 3; i++) await install(K, "v0");
  await browserInstalls(env, "1.0");
  await browserUninstalls(env);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  assert.equal((await shown())?.sha256, sha256(CLEAN1));
});

test("a restart ends old prompts before a later reinstall", async () => {
  const env = await tracking(CLEAN1);
  for (let i = 0; i < 3; i++) await install(K, "v0");
  await browserInstalls(env, "1.0");
  await manager.reconcileInstalls({ startedAt: Date.now() + 1000 });
  await browserUninstalls(env);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  assert.equal((await shown())?.sha256, sha256(CLEAN1));
});

test("uninstall cannot disambiguate a third prompt even after two install events", async () => {
  const env = await tracking(CLEAN1, REBUILT1, await build("1.0", "// third"));
  for (const tag of ["v0", "v1", "v2"]) await install(K, tag);
  await browserInstalls(env, "1.0");
  await browserInstalls(env, "1.0");
  await browserUninstalls(env);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  assert.equal(await shown(), null);
});

test("uninstalling between overlapping prompts cannot confirm the wrong remaining build", async () => {
  const env = await tracking(CLEAN1, REBUILT1, await build("1.0", "// third"));
  for (const tag of ["v0", "v1", "v2"]) await install(K, tag);
  await browserInstalls(env, "1.0");
  await browserUninstalls(env);
  await browserInstalls(env, "1.0");
  assert.equal(await shown(), null);
});

test("three same-version prompts cannot identify the second accepted build by version alone", async () => {
  const env = await tracking(CLEAN1, REBUILT1);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  const original = await shown();
  for (const tag of ["v0", "v1", "v0"]) await install(K, tag);
  await browserInstalls(env, "1.0");
  await browserInstalls(env, "1.0");
  assert.equal(await shown(), null);
  await setVtApiKey("key");
  const asked = virusTotal();
  await assert.rejects(checkVirusTotal(K, original.sha256), { code: "VT_BUILD_CHANGED" });
  assert.deepEqual(asked, []);
});

for (const [initial, later, accepted] of [
  [["v0", "v1", "v2"], "v0", 2],
  [["v0", "v0", "v0"], "v1", 1],
]) {
  test(`a new hand-off cannot resolve older unanswered prompts (${initial.join(", ")} then ${later})`, async () => {
    const env = await tracking(CLEAN1, REBUILT1, await build("1.0", "// third"), RISKY2);
    for (const tag of initial) await install(K, tag);
    for (let i = 0; i < accepted; i++) await browserInstalls(env, "1.0");
    await install(K, later);
    for (let i = accepted; i < initial.length; i++) await browserInstalls(env, "1.0");
    assert.equal(await shown(), null);
    await install(K, "v3");
    await browserInstalls(env, "2.0");
    assert.equal((await shown()).sha256, sha256(RISKY2));
  });
}

test("a failed report write surfaces the error and cannot show the old report on the new build", async () => {
  const env = await tracking(CLEAN1, RISKY2);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  await install(K, "v1");
  const failure = new Error("storage write failed");
  env.hooks.beforeSet = async (data) => {
    if (data.securityReports) throw failure;
  };
  await assert.rejects(browserInstalls(env, "2.0"), (error) => error === failure);
  assert.equal(await shown(), null);
});

test("a failure to produce the report fails the install before anything is handed off or recorded", async () => {
  const env = await tracking(CLEAN1);
  const failure = new Error("storage read failed");
  env.hooks.beforeGet = async (keys) => {
    if (keys === "securityReports") throw failure;
  };
  for (const attempt of [() => install(K), () => installFile(CLEAN1, "local.crx")]) {
    await assert.rejects(attempt(), (error) => error === failure);
  }
  assert.equal(env.handedOff.length, 0);
  assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith("install:")), []);
});

test("a pending, failed or unapplied build neither shows its report nor becomes the build the next one is compared with", async () => {
  const env = await tracking(CLEAN1, RISKY2, RISKY3);
  await install(K, "v0");
  assert.equal(await shown(), null, "nothing is confirmed yet");
  await browserInstalls(env, "1.0");
  assert.equal((await shown()).sha256, sha256(CLEAN1));

  await install(K, "v1");
  assert.equal((await shown()).sha256, sha256(CLEAN1), "pending");
  await manager.reconcileInstalls({ startedAt: Date.now() + 1000 });
  assert.equal((await shown()).sha256, sha256(CLEAN1), "the browser started without applying it");
  env.newDownloadState = "interrupted";
  await assert.rejects(install(K, "v1"), /interrupted/);
  assert.equal((await shown()).sha256, sha256(CLEAN1), "failed");

  env.newDownloadState = "complete";
  await install(K, "v2");
  await browserInstalls(env, "3.0");
  const report = await shown();
  assert.equal(report.sha256, sha256(RISKY3));
  assert.equal(report.diff.riskIncreased, true);
  assert.deepEqual(report.diff.addedDomains, ["discord.com"]);
});

test("a build is compared with the one it replaced, also when that was confirmed after its hand-off", async () => {
  const env = await tracking(CLEAN1, RISKY2, RISKY3);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  await install(K, "v1");
  await install(K, "v2");
  await browserInstalls(env, "2.0");
  await browserInstalls(env, "3.0");
  assert.deepEqual((await shown()).diff, { addedFindings: [], addedDomains: [], riskIncreased: false });
});

test("a build that may not be the one installed is not what the next one is compared with", async () => {
  const env = await tracking(CLEAN1, await build("2.0", "// other"), RISKY2, RISKY3);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  await install(K, "v1");
  await install(K, "v2");
  await browserInstalls(env, "2.0"); // either of the two
  await install(K, "v3");
  await browserInstalls(env, "3.0");
  assert.deepEqual((await shown()).diff.addedDomains, ["discord.com"]);
});

for (const [what, change] of [
  ["an install from elsewhere", (env) => browserInstalls(env, "1.5")],
  // Chromium may apply a pending rebuild of the running version at its start without any event.
  ["a browser start with a rebuild pending", async () => {
    await install(K, "v1");
    await manager.reconcileInstalls({ startedAt: Date.now() + 1000 });
  }],
]) {
  test(`no report is shown or looked up after ${what}, as the running build is not known`, async () => {
    const env = await tracking(CLEAN1, REBUILT1);
    await install(K, "v0");
    await browserInstalls(env, "1.0");
    assert.equal((await shown()).sha256, sha256(CLEAN1));
    await setVtApiKey("key");
    const asked = virusTotal();
    await change(env);
    assert.equal(await shown(), null);
    await assert.rejects(checkVirusTotal(K, sha256(CLEAN1)), { code: "VT_BUILD_CHANGED" });
    assert.deepEqual(asked, []);
  });
}

test("VirusTotal is asked only for the hash the user was shown", async () => {
  const env = await tracking(CLEAN1, RISKY2);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  await setVtApiKey("key");
  const asked = virusTotal();
  await install(K, "v1");
  await browserInstalls(env, "2.0");
  await assert.rejects(checkVirusTotal(K, sha256(CLEAN1)), { code: "VT_BUILD_CHANGED" });
  assert.deepEqual(asked, []);
  await checkVirusTotal(K, sha256(RISKY2));
  assert.deepEqual(asked, [sha256(RISKY2)]);
  assert.equal((await shown()).vt.malicious, 1);
});

for (const [what, change, after] of [
  ["updated", (env) => browserInstalls(env, "2.0"), sha256(RISKY2)],
  ["uninstalled", browserUninstalls, undefined],
]) {
  test(`a VirusTotal result is dropped when the extension is ${what} during the lookup`, async () => {
    const env = await tracking(CLEAN1, RISKY2);
    await install(K, "v0");
    await browserInstalls(env, "1.0");
    await install(K, "v1");
    await setVtApiKey("key");
    virusTotal(() => change(env));
    await assert.rejects(checkVirusTotal(K, sha256(CLEAN1)), { code: "VT_BUILD_CHANGED" });
    const report = await shown();
    assert.equal(report?.sha256, after);
    assert.equal(report?.vt ?? null, null);
  });
}

test("installing the running build again keeps its comparison and VirusTotal result", async () => {
  const env = await tracking(CLEAN1, RISKY2);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  await install(K, "v1");
  await browserInstalls(env, "2.0");
  await setVtApiKey("key");
  virusTotal();
  await checkVirusTotal(K, sha256(RISKY2));
  await install(K, "v1");
  await browserInstalls(env, "2.0");
  const report = await shown();
  assert.equal(report.vt.malicious, 1);
  assert.equal(report.diff.riskIncreased, true);
});

test("a tracked file shows the report of its confirmed install, also after a first attempt to track it failed", async () => {
  const env = fakeChrome();
  const file = await installFile(CLEAN1, "local.crx");
  await browserInstalls(env, "1.0");
  globalThis.fetch = async () => new Response("no", { status: 500 });
  await assert.rejects(trackInstalledFile(K, file));
  fakeGithub([{ tag: "v1", assets: [] }]);
  await trackInstalledFile(K, file);
  assert.equal((await shown()).sha256, sha256(CLEAN1));
});

test("removing a repo deletes its report and the scan of its pending hand-off", async () => {
  const env = await tracking(CLEAN1, RISKY2);
  await install(K, "v0");
  await browserInstalls(env, "1.0");
  await install(K, "v1");
  await removeRepo(K, false);
  assert.doesNotMatch(JSON.stringify(env.store), /api\.one\.net|discord\.com/, "no scan result is left in storage");
  await track([CLEAN1, RISKY2]);
  assert.equal(await shown(), null);
});

for (const [what, uninstall] of [
  ["in the browser", browserUninstalls],
  ["with its card", async () => { await removeRepo(K, true); await track([CLEAN1, RISKY2]); }],
]) {
  test(`an extension uninstalled ${what} leaves no report to compare its next install with`, async () => {
    const env = await tracking(CLEAN1, RISKY2);
    await install(K, "v1");
    await browserInstalls(env, "2.0");
    await uninstall(env);
    const { securityReport } = await installFile(RISKY3, "local.crx"); // the same domain as RISKY2
    assert.deepEqual(securityReport.diff.addedDomains, ["discord.com"]);
  });
}

// Requirement: a report (and a VirusTotal result in it) is shown only for the build that runs,
// whatever the order of hand-offs, answered and dismissed prompts, installs from elsewhere,
// browser starts, uninstalls and lookups. Not generated: accepting a prompt whose hand-off earlier
// evidence already ended (settleInstalled: an older version, or not the newest prompt of the
// version installed). The browser's event names only a version, so such an install is
// attributed to the hand-off still pending, in record.installed and runningCrx alike.
test("property: the report shown is always the running build's", async () => {
  const crxs = [CLEAN1, REBUILT1, RISKY2, await build("4.0", RISKY + "// four")];
  const versions = ["1.0", "1.0", "2.0", "4.0"];
  const command = fc.oneof(
    { weight: 4, arbitrary: fc.record({ op: fc.constant("handOff"), n: fc.nat(crxs.length - 1) }) },
    { weight: 4, arbitrary: fc.record({ op: fc.constant("accept"), n: fc.nat(3) }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constantFrom("installElsewhere", "uninstall", "restart") }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant("lookup"), during: fc.option(fc.nat(3), { nil: null }) }) },
  );
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 12 }), async (commands) => {
    const env = await tracking(...crxs);
    await setVtApiKey("key");
    let prompts = []; // builds whose prompt is unanswered, oldest first
    let running = null; // { version, hash } the browser runs; hash null: not Extainium's build
    const installed = async (version, hash) => {
      running = { version, hash };
      prompts = prompts.filter((n, i) => Number(versions[n]) > Number(version)
        || (versions[n] === version && !prompts.slice(i + 1).some((m) => versions[m] === version)));
      await browserInstalls(env, version);
    };
    const accept = async (i) => {
      if (i >= prompts.length) return;
      const n = prompts[i];
      if (running && Number(running.version) > Number(versions[n])) return; // Chromium refuses a downgrade
      prompts = prompts.slice(i + 1); // the older prompts were dismissed to reach this one
      await installed(versions[n], sha256(crxs[n]));
    };
    let during = async () => {};
    virusTotal(() => during());
    for (const c of commands) {
      if (c.op === "handOff") {
        await install(K, `v${c.n}`);
        prompts.push(c.n);
      } else if (c.op === "accept") await accept(c.n);
      else if (c.op === "uninstall") {
        running = null;
        await browserUninstalls(env);
      } else if (c.op === "installElsewhere") {
        if (running && Number(running.version) >= 3) continue;
        await installed("3.0", null);
      } else if (c.op === "restart") {
        // It applies the newest prompted build of the running version or a newer one, without an event.
        const n = running && prompts.findLast((m) => Number(versions[m]) >= Number(running.version));
        if (n != null) {
          running = { version: versions[n], hash: sha256(crxs[n]) };
          env.install(ID, running.version);
        }
        prompts = [];
        await manager.reconcileInstalls({ startedAt: Date.now() + 1000 });
      } else {
        const before = await shown();
        if (!before) continue;
        during = () => (c.during === null ? undefined : accept(c.during));
        await checkVirusTotal(K, before.sha256).catch((e) => assert.equal(e.code, "VT_BUILD_CHANGED"));
      }
      const report = await shown();
      if (!report) continue;
      assert.equal(report.sha256, running && running.hash);
      if (report.vt) assert.ok(report.vt.permalink.endsWith(report.sha256));
    }
  }));
});
