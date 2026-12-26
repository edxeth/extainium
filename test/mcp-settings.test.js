// The MCP bridge's port setting and its set_min_release_age tool
// (src/lib/mcp-bridge.js), and the text Options shows for a refused port.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { createMcpBridge, dispatchTool, getMcpSettings, setMcpSettings } from "../src/lib/mcp-bridge.js";
import { friendly } from "../src/friendly.js";
import { fakeChrome } from "./helpers/fake-chrome.js";

const TOKEN = "a".repeat(64);
const PORT_INVALID = { code: "MCP_PORT_INVALID" };

// A bridge on the stored settings whose sockets are only recorded.
function recordedBridge() {
  const sockets = [];
  const alarms = new Set();
  const bridge = createMcpBridge({
    WebSocket: class {
      readyState = 0;
      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    },
    alarms: { create: (name) => alarms.add(name), clear: async (name) => alarms.delete(name) },
  });
  return { bridge, sockets, alarms };
}

test("non-boolean switch values cannot opt into MCP or mutations", async () => {
  const env = fakeChrome();
  for (const field of ["enabled", "allowMutations"]) {
    env.store.mcpSettings = { enabled: true, token: TOKEN, allowMutations: true, [field]: "false" };
    await assert.rejects(dispatchTool("set_min_release_age", { days: 7 }), /disabled|requires mutating/);
    await assert.rejects(setMcpSettings({ [field]: "false" }), TypeError);
  }
});

// Every JSON value storage can hold that is no whole number from 1024 to 65535.
const outOfRange = fc.oneof(fc.integer({ max: 1023 }), fc.integer({ min: 65536 }));
const invalidPort = fc.oneof(
  outOfRange,
  outOfRange.map(String),
  fc.double({ min: 1024, max: 65535, noNaN: true }).filter((n) => !Number.isInteger(n)),
  fc.constantFrom(null, true, false, "", " ", "abc", "18473x", [], [18473], {}),
);

test("property: a stored invalid port opens no connection, ends the open one and is not replaced by the default", async () => {
  await fc.assert(fc.asyncProperty(invalidPort, async (port) => {
    const env = fakeChrome();
    env.store.mcpSettings = { enabled: true, port: 19000, token: TOKEN, allowMutations: false };
    const { bridge, sockets, alarms } = recordedBridge();
    try {
      await bridge.sync();
      assert.deepEqual(sockets.map((s) => s.url), ["ws://127.0.0.1:19000/extainium-mcp"]);

      env.store.mcpSettings = { ...env.store.mcpSettings, port };
      const status = await bridge.sync({ forceReconnect: true }); // as background.js does on a settings change
      assert.equal(sockets.length, 1, "no socket for the invalid port");
      assert.equal(sockets[0].readyState, 3, "the socket of the old port is closed");
      assert.equal(status.state, "disconnected");
      assert.ok(status.lastError);
      assert.equal(alarms.size, 0, "no retry until the setting changes");
      assert.deepEqual((await getMcpSettings()).port, port);
    } finally {
      await bridge.stop();
    }
  }));
});

test("settings without a port connect to 18473", async () => {
  const env = fakeChrome();
  env.store.mcpSettings = { enabled: true, token: TOKEN };
  const { bridge, sockets } = recordedBridge();
  try {
    await bridge.sync();
    assert.deepEqual(sockets.map((s) => s.url), ["ws://127.0.0.1:18473/extainium-mcp"]);
  } finally {
    await bridge.stop();
  }
});

test("an invalid stored port refuses enabling, allows disabling, and a valid port repairs it", async () => {
  const env = fakeChrome();
  const stored = { enabled: false, port: 80, token: TOKEN, allowMutations: false };
  env.store.mcpSettings = stored;
  await assert.rejects(setMcpSettings({ enabled: true }), PORT_INVALID);
  await assert.rejects(setMcpSettings({ port: "" }), PORT_INVALID);
  assert.deepEqual(env.store.mcpSettings, stored, "a refused change writes nothing");

  env.store.mcpSettings = { ...stored, enabled: true };
  await setMcpSettings({ enabled: false });
  assert.deepEqual(env.store.mcpSettings, stored);

  await setMcpSettings({ port: "19000" });
  await setMcpSettings({ enabled: true });
  assert.deepEqual(env.store.mcpSettings, { ...stored, enabled: true, port: 19000 });
});

test("Options explains a refused port by the error's code, not its wording", () => {
  const generic = friendly("something no rule knows").text;
  assert.notEqual(friendly(Object.assign(new Error("reworded"), PORT_INVALID)).text, generic);
});

test("set_min_release_age stores whole days from 0 to 365 and refuses anything else", async () => {
  const env = fakeChrome();
  await setMcpSettings({ enabled: true, allowMutations: true });
  for (const days of [365, 0]) {
    await dispatchTool("set_min_release_age", { days });
    assert.equal(env.store.settings.minReleaseAgeDays, days);
  }
  for (const days of [-1, 366, 1.5, "7", null, undefined]) {
    await assert.rejects(dispatchTool("set_min_release_age", { days }));
    assert.equal(env.store.settings.minReleaseAgeDays, 0, `after ${days}`);
  }
});
