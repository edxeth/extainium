// The popup's quick toggles, their filter and the profile switch (src/popup.js).

import { test } from "node:test";
import assert from "node:assert/strict";
import { openPopup, settle, until } from "./helpers/popup-page.js";

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const ext = (id, name, enabled = true) => ({ id, name, version: "1.0", enabled, installType: "normal" });
const profile = (name, enabledIds = []) => ({ name, enabledIds, updatedAt: 1 });
const extensions = [ext(A, "Alpha"), ext(B, "Beta"), ext(C, "Gamma", false)];
const seed = (env) => { env.store.pinnedExtensions = [A, B]; env.store.extensionProfiles = [profile("Focus", [A])]; };

const names = ($) => $("quickList").children.map((li) => li.all().find((e) => e.tag === "strong").textContent);
const toggle = ($, name) => $("quickList").all().find((e) => e.tag === "input" && e.getAttribute("aria-label").endsWith(` ${name}`));
const choices = ($) => ($("quickProfile").hidden ? [] : $("quickProfile").children.map((o) => o.value).filter(Boolean));
const type = ($, text) => { $("quickFilter").value = text; $("quickFilter").fire("input"); };
async function open(options = {}) {
  const popup = await openPopup({ extensions, seed, ...options });
  await until(() => $list(popup).length === 2, "the pinned extensions' rows");
  await settle();
  return popup;
}
const $list = ({ $ }) => $("quickList").children;

test("a quick toggle cannot be used again until the browser answers, also when its row is redrawn; a refusal restores it, its focus and says why", async () => {
  const { $ } = await open();
  const answer = Promise.withResolvers();
  let asked = 0;
  chrome.management.setEnabled = () => { asked++; return answer.promise; };
  toggle($, "Alpha").focus();
  toggle($, "Alpha").checked = false;
  toggle($, "Alpha").fire("change");
  await until(() => asked, "the browser is asked");
  assert.equal(toggle($, "Alpha").disabled, true);
  type($, "alp");
  await settle();
  assert.equal(toggle($, "Alpha").disabled, true);
  assert.equal(toggle($, "Alpha").checked, false, "the redrawn row keeps the wanted state");
  answer.reject(new Error("User cancelled"));
  await until(() => $("error").textContent.includes("User cancelled"), "the error");
  assert.doesNotMatch($("error").textContent, /uninstall/i);
  await until(() => !toggle($, "Alpha").disabled, "the toggle is offered again");
  assert.equal(toggle($, "Alpha").checked, true);
  assert.equal(document.activeElement, toggle($, "Alpha"));
  assert.equal(asked, 1);
});

test("a queued toggle succeeding leaves the first toggle's refusal visible", async () => {
  const { $ } = await open();
  const setEnabled = chrome.management.setEnabled;
  chrome.management.setEnabled = async (id, enabled) => {
    if (id === A) throw new Error("Alpha blocked by policy");
    return setEnabled(id, enabled);
  };
  for (const name of ["Alpha", "Beta"]) {
    toggle($, name).checked = false;
    toggle($, name).fire("change");
  }
  await until(() => !toggle($, "Alpha").disabled && !toggle($, "Beta").disabled, "both toggles finish");
  assert.equal(toggle($, "Alpha").checked, true);
  assert.equal(toggle($, "Beta").checked, false);
  assert.match($("error").textContent, /Alpha blocked by policy/);
});

test("a profile that fails partway shows its error, the changes it made and can be chosen again", async () => {
  const { env, $ } = await open({ seed(env) {
    env.store.pinnedExtensions = [A, B];
    env.store.extensionProfiles = [profile("Focus")];
  } });
  chrome.management.setEnabled = async (id, enabled) => {
    if (id === B) throw new Error("blocked by policy");
    // No management event: the refresh must not depend on one.
    env.extensions.find((e) => e.id === id).enabled = enabled;
  };
  $("quickProfile").value = "Focus";
  $("quickProfile").fire("change");
  await until(() => $("error").textContent.includes("blocked by policy"), "the profile's error");
  assert.ok($("error").textContent.includes(B));
  await until(() => !toggle($, "Alpha").checked, "Alpha shows as disabled");
  assert.equal(toggle($, "Beta").checked, true);
  assert.equal($("quickProfile").value, "");
  assert.equal($("quickProfile").disabled, false);
});

test("the filter searches names and IDs in the loaded list without asking the browser", async () => {
  const { $ } = await open();
  let calls = 0;
  for (const [api, method] of [[chrome.management, "getAll"], [chrome.storage.local, "get"]]) {
    const original = api[method];
    api[method] = (...args) => { calls++; return original(...args); };
  }
  type($, "GAMMA");
  assert.deepEqual(names($), ["Gamma"]);
  type($, B.slice(0, 8));
  assert.deepEqual(names($), ["Beta"]);
  type($, "");
  assert.deepEqual(names($), ["Alpha", "Beta"]);
  await settle();
  assert.equal(calls, 0);
});

test("pins, profiles and extension changes made elsewhere show, and a burst of them never loads twice at once", async () => {
  const { env, $ } = await open();
  await chrome.storage.local.set({ pinnedExtensions: [C], extensionProfiles: [profile("Work")] });
  await until(() => names($).join() === "Gamma" && choices($).join() === "Work", "the new pin and profile");

  let running = 0, most = 0;
  const getAll = chrome.management.getAll;
  chrome.management.getAll = async () => {
    most = Math.max(most, ++running);
    const list = await getAll();
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return list;
  };
  for (const enabled of [true, false, true]) {
    env.extensions.find((e) => e.id === C).enabled = enabled;
    env.emit(enabled ? "onEnabled" : "onDisabled", { id: C });
    await new Promise((r) => setTimeout(r, 1));
  }
  await until(() => toggle($, "Gamma").checked, "the last state");
  await until(() => running === 0, "the loads end");
  assert.equal(most, 1);
});

test("profiles that cannot be read show an error and no old choices, and the toggles still work", async () => {
  const { env, $ } = await open();
  assert.deepEqual(choices($), ["Focus"]);
  await chrome.storage.local.set({ extensionProfiles: "damaged", pinnedExtensions: [B, C] });
  await until(() => $("error").textContent.length > 0, "the error");
  assert.deepEqual(choices($), []);
  assert.deepEqual(names($), ["Beta", "Gamma"]);
  toggle($, "Gamma").checked = true;
  toggle($, "Gamma").fire("change");
  await until(() => env.extensions.find((e) => e.id === C).enabled && !toggle($, "Gamma").disabled, "Gamma is enabled");
  assert.equal(toggle($, "Gamma").checked, true);
});
