import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { checkCustomSource, parseCustomSourceInput, resolveJsonPath, customSourceOrigins } from "../src/lib/custom-source.js";
import { fetchForgeReleases } from "../src/lib/forges.js";
import { setForgeToken } from "../src/lib/manager.js";
import { makeShareList } from "../src/lib/sharelist.js";
import { BACKUP_VERSION, makeBackup, newCustomSourceRecord, parseBackup } from "../src/lib/store.js";
import { parseSourceInput } from "../src/lib/sources.js";
import { updateState } from "../src/lib/releases.js";

describe("custom direct-URL / JSON source", () => {
  it("parses custom: direct package URLs and JSON metadata URLs", () => {
    const direct = parseCustomSourceInput("custom:https://example.com/builds/ext-latest.crx");
    assert.deepEqual(direct, { source: "customUrl", url: "https://example.com/builds/ext-latest.crx", mode: "direct" });

    const json = parseCustomSourceInput("custom:https://example.com/releases/latest.json");
    assert.deepEqual(json, { source: "customUrl", url: "https://example.com/releases/latest.json", mode: "json" });

    assert.equal(parseCustomSourceInput("https://example.com/latest.json"), null);
    assert.throws(() => parseCustomSourceInput("custom:http://example.com/ext.crx"), /https/i);

    const viaSources = parseSourceInput("custom:https://example.com/latest.json");
    assert.equal(viaSources.source, "customUrl");
    assert.deepEqual(customSourceOrigins(viaSources), ["https://example.com/*"]);
  });

  it("resolves dot-paths safely without prototype traversal", () => {
    const data = { release: { tag: "2.1.0", download: { url: "https://example.com/a.crx" } } };
    assert.equal(resolveJsonPath(data, "release.tag"), "2.1.0");
    assert.equal(resolveJsonPath(data, "release.download.url"), "https://example.com/a.crx");
    assert.equal(resolveJsonPath(data, "__proto__.polluted"), undefined);
    assert.equal(resolveJsonPath(data, "constructor.name"), undefined);
  });
});

describe("rolling tag update detection", () => {
  it("detects re-published rolling builds via publishedAt when trackRolling is enabled", () => {
    const base = {
      latest: {
        tag: "nightly",
        release: { tag: "nightly", publishedAt: "2026-06-02T00:00:00Z" },
        asset: { name: "ext.crx", digest: null },
      },
      installed: {
        tag: "nightly",
        digest: null,
        version: "1.0.0",
        publishedAt: "2026-06-01T00:00:00Z",
      },
    };
    const ext = { version: "1.0.0" };
    assert.equal(updateState({ ...base, trackRolling: false }, ext), "current");
    assert.equal(updateState({ ...base, trackRolling: true }, ext), "update");

    // Same publishedAt stays current
    assert.equal(updateState({
      ...base,
      installed: { ...base.installed, publishedAt: "2026-06-02T00:00:00Z" },
      trackRolling: true,
    }, ext), "current");
  });
});

describe("custom source & forge hardening", () => {
  beforeEach(() => {
    fakeChrome();
  });

  it("checkCustomSource rejects credentialed download_url, sanitizes html_url, and preserves sha256", async () => {
    const rec = { source: "customUrl", url: "https://ext.example.com/feed.json", mode: "json" };
    await assert.rejects(
      () => checkCustomSource(rec, {
        fetchFn: async () => ({
          ok: true,
          json: async () => ({ version: "1.0.0", download_url: "https://user:secret@ext.example.com/app.crx" }),
        }),
      }),
      /must not include credentials/i,
    );

    const hash = "a".repeat(64);
    const okRes = await checkCustomSource(rec, {
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          version: "2.0.0",
          download_url: "https://ext.example.com/app-2.0.0.crx",
          sha256: hash,
          html_url: "https://user:pass@ext.example.com/release",
          published_at: "2026-06-01T12:00:00Z",
        }),
      }),
    });
    assert.equal(okRes.releases[0].assets[0].digest, `sha256:${hash}`);
    assert.equal(okRes.releases[0].htmlUrl, "https://ext.example.com/feed.json");
    assert.equal(okRes.releases[0].publishedAt, "2026-06-01T12:00:00.000Z");
  });

  it("setForgeToken rejects prototype-polluting or invalid host names", async () => {
    await assert.rejects(() => setForgeToken("__proto__", "tok"), /invalid host/i);
    await assert.rejects(() => setForgeToken("constructor", "tok"), /invalid host/i);
    await assert.rejects(() => setForgeToken("bad/host", "tok"), /invalid host/i);
  });

  it("fetchForgeReleases drops asset URLs with embedded credentials", async () => {
    const origFetch = globalThis.fetch;
    try {
      const env = fakeChrome();
      env.granted.add("https://codeberg.org/*");
      globalThis.fetch = async () => new Response(JSON.stringify([{
        tag_name: "v1.0.0",
        assets: [
          { name: "bad.crx", browser_download_url: "https://u:p@codeberg.org/bad.crx", size: 10 },
          { name: "good.crx", browser_download_url: "https://codeberg.org/good.crx", size: 20 },
        ],
      }]), { status: 200, headers: { "content-type": "application/json" } });
      const res = await fetchForgeReleases({ source: "forgejo", host: "codeberg.org", path: "org/ext" });
      assert.equal(res.releases.length, 1);
      assert.equal(res.releases[0].assets.length, 1);
      assert.equal(res.releases[0].assets[0].name, "good.crx");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("makeShareList redacts embedded URL credentials from omitted customUrl keys", () => {
    const rec = newCustomSourceRecord("https://alice:s3cr3tPass@ext.example.com/app.crx", { mode: "direct" });
    const { list, omitted } = makeShareList([rec], () => null, []);
    assert.equal(list.entries.length, 0);
    assert.equal(omitted.length, 1);
    assert.equal(omitted[0].reason, "credentials");
    assert.ok(!omitted[0].key.includes("alice"));
    assert.ok(!omitted[0].key.includes("s3cr3tPass"));
  });

  it("backup v6 round-trips customSources and preserves trackRolling false/true", async () => {
    const cFalse = { ...newCustomSourceRecord("https://ext.example.com/stable.json", { mode: "json" }), trackRolling: false };
    const cTrue = { ...newCustomSourceRecord("https://ext.example.com/rolling.json", { mode: "json" }), trackRolling: true };
    const backup = makeBackup([cFalse, cTrue], {}, new Date("2026-06-01T00:00:00Z"));
    assert.equal(backup.version, BACKUP_VERSION);
    const parsed = await parseBackup(JSON.stringify(backup));
    const pFalse = parsed.repos.find((r) => r.url.includes("stable.json"));
    const pTrue = parsed.repos.find((r) => r.url.includes("rolling.json"));
    assert.equal(pFalse.trackRolling, false);
    assert.equal(pTrue.trackRolling, true);
  });
});
