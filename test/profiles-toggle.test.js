import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it, beforeEach } from "node:test";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { diffProfile, listPinned, listProfiles, saveProfileRecord, deleteProfileRecord, togglePinnedId } from "../src/lib/profiles.js";

describe("extension profiles & quick toggles", () => {
  beforeEach(() => {
    fakeChrome();
  });

  it("saves, updates, lists, and deletes profiles", async () => {
    const p1 = await saveProfileRecord("Dev", ["bbb", "aaa", "aaa"], 100);
    assert.deepEqual(p1.enabledIds, ["aaa", "bbb"]);
    await saveProfileRecord("Minimal", ["aaa"], 200);
    assert.deepEqual((await listProfiles()).map((p) => p.name), ["Dev", "Minimal"]);

    // Case-insensitive overwrite
    await saveProfileRecord("dev", ["ccc"], 300);
    const list = await listProfiles();
    assert.equal(list.length, 2);
    assert.deepEqual(list.find((p) => p.name === "dev").enabledIds, ["ccc"]);

    assert.equal(await deleteProfileRecord("Minimal"), true);
    assert.equal(await deleteProfileRecord("nonexistent"), false);
    assert.equal((await listProfiles()).length, 1);
  });

  it("computes diffProfile without disabling self or locked extensions", () => {
    const installed = [
      { id: "self", enabled: true, mayDisable: true },
      { id: "a", enabled: true, mayDisable: true },
      { id: "b", enabled: false, mayDisable: true },
      { id: "locked", enabled: true, mayDisable: false },
    ];
    const diff = diffProfile({ name: "Focus", enabledIds: ["b"] }, installed, "self");
    assert.deepEqual(diff.toEnable, ["b"]);
    assert.deepEqual(diff.toDisable, ["a"]);
    assert.deepEqual(diff.skipped, ["locked"]);
  });

  it("toggles pinned extension IDs", async () => {
    assert.deepEqual(await listPinned(), []);
    const r1 = await togglePinnedId("ext1");
    assert.equal(r1.pinned, true);
    assert.deepEqual(await listPinned(), ["ext1"]);
    const r2 = await togglePinnedId("ext1");
    assert.equal(r2.pinned, false);
    assert.deepEqual(await listPinned(), []);
  });

  it("options.js and popup.js re-render on chrome.management onEnabled/onDisabled", () => {
    const optionsSrc = fs.readFileSync(new URL("../src/options.js", import.meta.url), "utf8");
    const popupSrc = fs.readFileSync(new URL("../src/popup.js", import.meta.url), "utf8");
    assert.ok(optionsSrc.includes("chrome.management.onEnabled.addListener(() => render())"));
    assert.ok(optionsSrc.includes("chrome.management.onDisabled.addListener(() => render())"));
    assert.ok(popupSrc.includes("refreshPage(); render();"));
  });
});
