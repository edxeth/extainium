import { test } from "node:test";
import assert from "node:assert/strict";
import { openPopup, until } from "./helpers/popup-page.js";
import { newRecord } from "../src/lib/store.js";

test("the popup does not call a successful check of an incomparable release a failed check", async () => {
  const id = "a".repeat(32);
  const { $ } = await openPopup({
    extensions: [{ id, name: "Example", version: "5", enabled: true, installType: "normal" }],
    seed: (env) => {
      env.store["repo:o/r"] = {
        ...newRecord("o", "r"), extensionId: id, template: "addon.crx", checkedAt: Date.now(),
        releases: [{ tag: "nightly", assets: [{ name: "addon.crx", digest: null, size: 9 }] }],
      };
    },
  });
  await until(() => $("updates").children.length, "the tracked extension's row");
  assert.match($("updates").textContent, /Extainium can’t tell whether an update is available\./);
});
