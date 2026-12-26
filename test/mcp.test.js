import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MCP_SETTINGS,
  MCP_DEFAULT_PORT,
  createMcpBridge,
  dispatchTool,
  getMcpSettings,
  listToolsForSettings,
  regenerateMcpToken,
  setMcpSettings,
  validatePort,
} from "../src/lib/mcp-bridge.js";
import { createMcpAdapter, parseCliArgs } from "../mcp/server.js";
import { createLoopbackWsServer } from "../mcp/ws.js";
import { fakeChrome } from "./helpers/fake-chrome.js";

test("MCP settings default to disabled, read-only, and auto-generate a 256-bit token on enable", async () => {
  fakeChrome();
  const initial = await getMcpSettings();
  assert.deepEqual(initial, {
    enabled: false,
    port: MCP_DEFAULT_PORT,
    token: "",
    allowMutations: false,
  });

  const enabled = await setMcpSettings({ enabled: true });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.allowMutations, false);
  assert.match(enabled.token, /^[0-9a-f]{64}$/);

  const rotated = await regenerateMcpToken();
  assert.match(rotated.token, /^[0-9a-f]{64}$/);
  assert.notEqual(rotated.token, enabled.token);
});

test("validatePort accepts valid unprivileged ports and rejects invalid ports", () => {
  assert.equal(validatePort(18473), 18473);
  assert.equal(validatePort("1024"), 1024);
  assert.equal(validatePort("65535"), 65535);
  assert.throws(() => validatePort(80), /1024/);
  assert.throws(() => validatePort(70000), /65535/);
  assert.throws(() => validatePort("abc"), /1024/);
});

test("dispatchTool enforces disabled-by-default and read-only-by-default gates", async () => {
  fakeChrome();
  await assert.rejects(dispatchTool("list_tracked", {}), /disabled/i);

  await setMcpSettings({ enabled: true, allowMutations: false });
  const roTools = listToolsForSettings({ allowMutations: false }).map((t) => t.name);
  assert.ok(roTools.includes("list_tracked"));
  assert.ok(!roTools.includes("add_extension"));
  assert.ok(!roTools.includes("install_update"));

  await assert.rejects(dispatchTool("set_paused", { key: "o/r", paused: true }), /mutating MCP tools/i);

  const rwTools = listToolsForSettings({ allowMutations: true }).map((t) => t.name);
  assert.ok(rwTools.includes("add_extension"));
  assert.ok(rwTools.includes("install_update"));
});

test("MCP responses never leak GitHub token or signing keys", async () => {
  const env = fakeChrome();
  env.store.settings = { githubToken: "ghp_SUPER_SECRET_TOKEN_12345", theme: "dark", minReleaseAgeDays: 2 };
  env.store["key:owner/repo"] = "SUPER_SECRET_PKCS8_KEY";
  await setMcpSettings({ enabled: true, allowMutations: false });

  const envResult = await dispatchTool("get_environment", {});
  const serialized = JSON.stringify(envResult);
  assert.doesNotMatch(serialized, /ghp_SUPER_SECRET_TOKEN_12345/);
  assert.doesNotMatch(serialized, /SUPER_SECRET_PKCS8_KEY/);
  assert.equal(envResult.settings.hasGithubToken, true);
  assert.equal(envResult.settings.minReleaseAgeDays, 2);

  const shareList = await dispatchTool("export_share_list", {});
  assert.doesNotMatch(JSON.stringify(shareList), /ghp_SUPER_SECRET_TOKEN_12345|SUPER_SECRET_PKCS8_KEY/);
});

test("install_update and install_release enforce human-in-the-loop for permissions and access review", async () => {
  fakeChrome();
  await setMcpSettings({ enabled: true, allowMutations: true });

  const fakeViewNeedsPerm = {
    key: "owner/repo",
    title: "Repo",
    source: "github",
    sourceLabel: "GitHub",
    state: "update",
    canInstall: true,
    paused: false,
    includePrereleases: false,
    needsOrigins: ["https://example.org/*"],
    record: { accessReview: null, releases: [] },
  };

  const permRes = await dispatchTool("install_update", { key: "owner/repo" }, {
    trackedView: async () => [fakeViewNeedsPerm],
    installUpdate: async () => { throw new Error("should not run"); },
  });
  assert.equal(permRes.handedOff, false);
  assert.equal(permRes.needsPermission, true);
  assert.deepEqual(permRes.origins, ["https://example.org/*"]);

  const fakeViewNeedsReview = {
    ...fakeViewNeedsPerm,
    needsOrigins: [],
    record: { accessReview: { version: "2.0.0", newPermissions: ["downloads"] }, releases: [] },
  };
  const reviewRes = await dispatchTool("install_update", { key: "owner/repo" }, {
    trackedView: async () => [fakeViewNeedsReview],
    installUpdate: async () => { throw new Error("should not run"); },
  });
  assert.equal(reviewRes.handedOff, false);
  assert.equal(reviewRes.needsAccessReview, true);

  let calledWithAcceptAccess = false;
  const releaseReviewRes = await dispatchTool("install_release", { key: "owner/repo", tag: "v2.0.0" }, {
    trackedView: async () => [{ ...fakeViewNeedsPerm, needsOrigins: [] }],
    installRelease: async (_key, _tag, _onProgress, options) => {
      if (options && options.acceptAccess) calledWithAcceptAccess = true;
      return { accessReview: { version: "2.0.0" } };
    },
  });
  assert.equal(calledWithAcceptAccess, false);
  assert.equal(releaseReviewRes.handedOff, false);
  assert.equal(releaseReviewRes.needsAccessReview, true);
});

test("createLoopbackWsServer refuses non-loopback host bindings", () => {
  assert.throws(
    () => createLoopbackWsServer({ port: 0, host: "0.0.0.0", onConnection() {} }),
    /non-loopback/i,
  );
});

test("parseCliArgs parses env and flags", () => {
  const parsed = parseCliArgs(["--port", "19000", "--token", "abc"], {});
  assert.equal(parsed.port, 19000);
  assert.equal(parsed.token, "abc");
  const fromEnv = parseCliArgs([], { EXTAINIUM_MCP_PORT: "18500", EXTAINIUM_MCP_TOKEN: "xyz" });
  assert.equal(fromEnv.port, 18500);
  assert.equal(fromEnv.token, "xyz");
});

test("end-to-end loopback WebSocket bridge: auth rejection, initialize, tools/list, and tools/call", { timeout: 10000 }, async () => {
  fakeChrome();
  const token = "a".repeat(64);
  const notifications = [];
  const adapter = createMcpAdapter({
    port: 0,
    token,
    connectTimeoutMs: 3000,
    requestTimeoutMs: 3000,
    log() {},
    onNotification: (n) => notifications.push(n),
  });
  const { port } = await adapter.start();

  try {
    // 1. Wrong token is rejected with close code 4001.
    const rejected = Promise.withResolvers();
    const badBridge = createMcpBridge({
      onStatusChange(status) {
        if (status.state === "disconnected" && status.lastError) rejected.resolve();
      },
      getMcpSettings: async () => ({ enabled: true, port, token: "b".repeat(64), allowMutations: false }),
      dispatchTool,
      alarms: null,
    });
    try {
      await badBridge.sync(true);
      await rejected.promise;
      assert.equal(adapter.isExtensionConnected(), false);
      assert.match(badBridge.status().lastError || "", /Authentication failed/i);
    } finally {
      await badBridge.stop();
    }

    // 2. Valid token connects and serves MCP requests end-to-end.
    await setMcpSettings({ enabled: true, port, token, allowMutations: true });
    let pausedArg = null;
    const customDispatch = (name, args) => dispatchTool(name, args, {
      setPaused: async (key, paused) => { pausedArg = { key, paused }; },
    });

    const bridge = createMcpBridge({
      getMcpSettings,
      dispatchTool: customDispatch,
      alarms: null,
    });

    try {
      await bridge.sync(true);
      const init = await adapter.handleMcpMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      });
      assert.equal(init.result.serverInfo.name, "extainium");
      assert.deepEqual(init.result.capabilities, { tools: {}, resources: { subscribe: true } });

      const ping = await adapter.handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "ping" });
      assert.deepEqual(ping.result, {});

      const list = await adapter.handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      const names = list.result.tools.map((t) => t.name);
      assert.ok(names.includes("list_tracked"));
      assert.ok(names.includes("get_pending_reviews"));
      assert.ok(names.includes("import_share_list"));
      assert.ok(names.includes("set_paused"));

      const resList = await adapter.handleMcpMessage({ jsonrpc: "2.0", id: 31, method: "resources/list" });
      const uris = resList.result.resources.map((r) => r.uri);
      assert.ok(uris.includes("extainium://tracked"));
      assert.ok(uris.includes("extainium://environment"));

      const resRead = await adapter.handleMcpMessage({
        jsonrpc: "2.0",
        id: 32,
        method: "resources/read",
        params: { uri: "extainium://environment" },
      });
      assert.equal(resRead.result.contents.length, 1);
      assert.equal(resRead.result.contents[0].uri, "extainium://environment");
      assert.equal(JSON.parse(resRead.result.contents[0].text).settings.mcpAllowMutations, true);

      const reviewsCall = await adapter.handleMcpMessage({
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: { name: "get_pending_reviews", arguments: {} },
      });
      assert.equal(reviewsCall.result.isError, undefined);
      assert.equal(reviewsCall.result.structuredContent.count, 0);

      const uri = "extainium://tracked";
      const subscription = (method, params) => adapter.handleMcpMessage({
        jsonrpc: "2.0", id: 34, method, params,
      });
      // A round trip on the same socket ensures earlier updates have arrived.
      const flush = () => subscription("resources/list", {});
      assert.equal(bridge.notifyResourceUpdated(uri), true);
      await flush();
      assert.deepEqual(notifications, []);
      assert.equal((await subscription("resources/subscribe", {})).error.code, -32602);
      assert.equal((await subscription("resources/subscribe", { uri: "extainium://missing" })).error.code, -32002);
      assert.deepEqual((await subscription("resources/subscribe", { uri })).result, {});
      assert.equal(bridge.notifyResourceUpdated("extainium://environment"), true);
      assert.equal(bridge.notifyResourceUpdated(uri), true);
      await flush();
      assert.deepEqual(notifications, [
        { jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } },
      ]);
      assert.deepEqual((await subscription("resources/unsubscribe", { uri })).result, {});
      assert.equal(bridge.notifyResourceUpdated(uri), true);
      await flush();
      assert.equal(notifications.length, 1);

      const envCall = await adapter.handleMcpMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "get_environment", arguments: {} },
      });
      assert.equal(envCall.result.isError, undefined);
      assert.equal(envCall.result.structuredContent.settings.mcpAllowMutations, true);

      const pauseCall = await adapter.handleMcpMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "set_paused", arguments: { key: "owner/repo", paused: true } },
      });
      assert.deepEqual(pausedArg, { key: "owner/repo", paused: true });
      assert.deepEqual(pauseCall.result.structuredContent, { key: "owner/repo", paused: true });

      const arrayArgsCall = await adapter.handleMcpMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "get_environment", arguments: ["bad"] },
      });
      assert.equal(arrayArgsCall.result.isError, undefined);
    } finally {
      await bridge.stop();
    }
  } finally {
    await adapter.close();
  }
});

test("createMcpBridge reconnects when port or token changes on sync()", async () => {
  const urls = [];
  const tokens = [];
  class FakeWs {
    constructor(url) {
      urls.push(url);
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === "hello") tokens.push(msg.token);
    }
    close() {
      this.readyState = 3;
    }
  }
  let settings = { enabled: true, port: 18473, token: "tok-1", allowMutations: false };
  const bridge = createMcpBridge({
    WebSocket: FakeWs,
    getMcpSettings: async () => settings,
    alarms: null,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  await bridge.sync();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(urls.length, 1);
  assert.deepEqual(tokens, ["tok-1"]);

  // Rotate token without forceReconnect: sync() must reconnect.
  settings = { ...settings, token: "tok-2" };
  await bridge.sync();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(urls.length, 2);
  assert.deepEqual(tokens, ["tok-1", "tok-2"]);

  // Change port without forceReconnect: sync() must reconnect.
  settings = { ...settings, port: 19999 };
  await bridge.sync();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(urls.length, 3);
  assert.ok(urls[2].includes(":19999/"));
  await bridge.stop();
});

test("import_share_list handles planShareList add status and passes item.entry to addListEntry", async () => {
  await setMcpSettings({ enabled: true, allowMutations: true });
  const receivedEntries = [];
  const result = await dispatchTool("import_share_list", { text: "owner/repo\nexisting/repo" }, {
    previewList: async () => [
      { status: "add", key: "owner/repo", text: "owner/repo", entry: { source: "github", owner: "owner", repo: "repo" }, needsOrigins: [] },
      { status: "tracked", key: "existing/repo", text: "existing/repo", entry: { source: "github", owner: "existing", repo: "repo" }, needsOrigins: [] },
    ],
    addListEntry: async (entry) => {
      receivedEntries.push(entry);
      return `${entry.owner}/${entry.repo}`;
    },
  });
  assert.deepEqual(receivedEntries[0], { source: "github", owner: "owner", repo: "repo" });
  assert.equal(result.added.length, 1);
  assert.equal(result.added[0].key, "owner/repo");
  assert.equal(result.skipped.length, 1);
  assert.equal(result.failed.length, 0);
});
