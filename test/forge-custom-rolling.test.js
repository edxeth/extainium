import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCustomSourceInput, resolveJsonPath, customSourceOrigins } from "../src/lib/custom-source.js";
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
