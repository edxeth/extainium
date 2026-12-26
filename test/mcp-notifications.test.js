import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { HOLD_ALARM } from "../src/lib/manager.js";

test("the worker invalidates affected snapshots on handoff, permission and hold events", async () => {
  const env = fakeChrome();
  env.store.mcpSettings = { enabled: true, port: 19000, token: "a".repeat(64) };
  const sent = [];
  const opened = Promise.withResolvers();
  globalThis.WebSocket = class {
    constructor() { opened.resolve(); }
    readyState = 1;
    bufferedAmount = 0;
    send(text) { sent.push(JSON.parse(text).params.uri); }
  };
  const events = {};
  for (const [area, names] of Object.entries({
    runtime: ["onInstalled", "onStartup", "onMessage"],
    management: ["onInstalled", "onUninstalled", "onEnabled", "onDisabled"],
    permissions: ["onAdded", "onRemoved"], alarms: ["onAlarm"],
    downloads: ["onChanged"], storage: ["onChanged"], tabs: ["onUpdated"],
  })) {
    for (const name of names) {
      const listeners = [];
      chrome[area][name] = { addListener: (l) => listeners.push(l) };
      events[area + "." + name] = (arg) => listeners.forEach((l) => l(arg, "local"));
    }
  }
  await import("../src/background.js");
  await opened.promise;
  const changed = (key) => events["storage.onChanged"]({ [key]: {} });
  const expectUpdates = (...names) => assert.deepEqual(sent.splice(0).sort(), names.map((n) => "extainium://" + n).sort());
  for (const key of ["install:example", "runningCrx"]) {
    changed(key);
    expectUpdates("tracked");
  }
  changed("installBlocked");
  expectUpdates("tracked", "environment");
  events["alarms.onAlarm"]({ name: HOLD_ALARM });
  expectUpdates("tracked");
  for (const name of ["onAdded", "onRemoved"]) {
    events["permissions." + name]({ origins: ["https://example.org/*"], permissions: [] });
    expectUpdates("tracked", "installed");
  }
});
