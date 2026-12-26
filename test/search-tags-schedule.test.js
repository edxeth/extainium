import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkCheckIntervalHours, makeBackup, normalizeTags, parseBackup, newRecord } from "../src/lib/store.js";
import { collectTags, extensionHealth, filterAndSortView } from "../src/ui-logic.js";

describe("tags, check interval, search/sort, and health badges", () => {
  it("normalizes and deduplicates tags", () => {
    assert.deepEqual(normalizeTags([" Privacy ", "DEV", "privacy", "", "  "]), ["privacy", "dev"]);
    assert.deepEqual(normalizeTags(null), []);
  });

  it("validates checkIntervalHours", () => {
    assert.equal(checkCheckIntervalHours(0), 0);
    assert.equal(checkCheckIntervalHours(6), 6);
    assert.equal(checkCheckIntervalHours("24"), 24);
    assert.throws(() => checkCheckIntervalHours(5), /check interval/);
    assert.throws(() => checkCheckIntervalHours(-1), /check interval/);
  });

  it("round-trips tags and checkIntervalHours through backup", async () => {
    const rec = { ...newRecord("gorhill", "uBlock"), tags: ["privacy", "blocker"] };
    const backup = makeBackup([rec], {}, new Date("2026-12-26T00:00:00Z"), {}, { minReleaseAgeDays: 2, checkIntervalHours: 12 });
    const parsed = await parseBackup(JSON.stringify(backup));
    assert.deepEqual(parsed.repos[0].tags, ["privacy", "blocker"]);
    assert.equal(parsed.settings.checkIntervalHours, 12);
    assert.equal(parsed.settings.minReleaseAgeDays, 2);
  });

  it("filters by query and tag and sorts by name, updated, and status", () => {
    const items = [
      { key: "a/alpha", title: "Alpha", state: "current", tags: ["dev"], record: { extensionId: "aaa" }, latest: { publishedAt: "2025-01-01T00:00:00Z" } },
      { key: "b/beta", title: "Beta", state: "update", tags: ["privacy", "dev"], record: { extensionId: "bbb" }, latest: { publishedAt: "2026-06-01T00:00:00Z" } },
      { key: "c/gamma", title: "Gamma", state: "not-installed", tags: ["media"], record: { extensionId: "ccc" }, latest: { publishedAt: "2024-01-01T00:00:00Z" } },
    ];
    assert.deepEqual(collectTags(items), ["dev", "media", "privacy"]);
    assert.deepEqual(filterAndSortView(items, { query: "beta" }).map((x) => x.key), ["b/beta"]);
    assert.deepEqual(filterAndSortView(items, { tag: "privacy" }).map((x) => x.key), ["b/beta"]);
    assert.deepEqual(filterAndSortView(items, { sort: "name" }).map((x) => x.title), ["Alpha", "Beta", "Gamma"]);
    assert.deepEqual(filterAndSortView(items, { sort: "updated" }).map((x) => x.title), ["Beta", "Alpha", "Gamma"]);
    assert.deepEqual(filterAndSortView(items, { sort: "status" }).map((x) => x.title), ["Beta", "Gamma", "Alpha"]);
  });

  it("computes delisted, stale, and broad-access health badges", () => {
    const now = Date.parse("2026-12-26T00:00:00Z");
    const badges = extensionHealth({
      state: "not-offered",
      record: { unavailable: true },
      latest: { publishedAt: "2024-01-01T00:00:00Z" },
      ext: { hostPermissions: ["<all_urls>"] },
    }, now);
    assert.deepEqual(badges.map((b) => b.kind), ["delisted", "stale", "broad"]);
  });
});
