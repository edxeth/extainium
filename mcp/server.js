#!/usr/bin/env node
// On-demand stdio MCP adapter for Extainium.
// Spawned by an MCP client (Claude Code, Codex, Cursor, etc.) and exits cleanly
// when stdin closes. No long-running daemon required.
import { MCP_RESOURCES } from "../src/lib/mcp-resources.js";
import crypto from "node:crypto";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { createLoopbackWsServer } from "./ws.js";

export const DEFAULT_PORT = 18473;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
export const SERVER_INFO = Object.freeze({ name: "extainium", version: "0.4.0" });
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseCliArgs(argv, env = process.env) {
  let port = env.EXTAINIUM_MCP_PORT ? Number(env.EXTAINIUM_MCP_PORT) : DEFAULT_PORT;
  let token = env.EXTAINIUM_MCP_TOKEN || "";
  let connectTimeoutMs = env.EXTAINIUM_MCP_CONNECT_TIMEOUT_MS
    ? Number(env.EXTAINIUM_MCP_CONNECT_TIMEOUT_MS)
    : DEFAULT_CONNECT_TIMEOUT_MS;
  let requestTimeoutMs = env.EXTAINIUM_MCP_REQUEST_TIMEOUT_MS
    ? Number(env.EXTAINIUM_MCP_REQUEST_TIMEOUT_MS)
    : DEFAULT_REQUEST_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) port = Number(argv[++i]);
    else if (arg === "--token" && argv[i + 1]) token = argv[++i];
    else if (arg === "--connect-timeout-ms" && argv[i + 1]) connectTimeoutMs = Number(argv[++i]);
    else if (arg === "--request-timeout-ms" && argv[i + 1]) requestTimeoutMs = Number(argv[++i]);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid EXTAINIUM_MCP_PORT: ${port}`);
  }
  return { port, token, connectTimeoutMs, requestTimeoutMs };
}

export function createMcpAdapter({
  port = DEFAULT_PORT,
  token = "",
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  log = (msg) => process.stderr.write(`[extainium-mcp] ${msg}\n`),
  onNotification = null,
} = {}) {
  if (!token) {
    throw new Error(
      "EXTAINIUM_MCP_TOKEN is required. Enable the MCP bridge in Extainium Options and copy the bearer token.",
    );
  }

  const subscriptions = new Set();
  let activeConn = null;
  let nextRpcId = 1;
  const pending = new Map();
  const waiters = [];

  function flushWaiters(conn) {
    while (waiters.length) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      w.resolve(conn);
    }
  }

  function rejectPending(reason) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  }

  function waitForExtension() {
    if (activeConn && !activeConn.closed) return Promise.resolve(activeConn);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(
          `Timed out waiting for the Extainium browser extension on 127.0.0.1:${boundPort}. `
          + "Ensure the MCP bridge is enabled in Extainium Options with a matching port and token "
          + "(and run `adb reverse tcp:" + boundPort + " tcp:" + boundPort + "` for Android Titanium).",
        ));
      }, connectTimeoutMs);
      waiters.push(entry);
    });
  }

  async function callExtension(method, params = {}) {
    const conn = await waitForExtension();
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Extainium bridge request "${method}" timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      const sent = conn.send(JSON.stringify({ id, method, params }));
      if (!sent) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("Extainium extension connection closed before sending request"));
      }
    });
  }

  const wsServer = createLoopbackWsServer({
    port,
    host: "127.0.0.1",
    onConnection(conn) {
      let authed = false;
      const authTimer = setTimeout(() => {
        if (!authed) conn.close(4001, "Hello timeout");
      }, 5000);

      conn.on("message", (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (!msg || typeof msg !== "object") return;

        if (!authed) {
          clearTimeout(authTimer);
          if (msg.type !== "hello" || !tokensEqual(msg.token, token)) {
            conn.close(4001, "Authentication failed");
            return;
          }
          authed = true;
          if (activeConn && activeConn !== conn) {
            try { activeConn.close(1000, "Replaced by newer extension connection"); } catch {}
          }
          activeConn = conn;
          conn.send(JSON.stringify({ type: "welcome", protocol: 1 }));
          flushWaiters(conn);
          return;
        }

        if (msg.type === "ping") {
          conn.send(JSON.stringify({ type: "pong", ts: msg.ts ?? Date.now() }));
          return;
        }
        if (msg.type === "pong") return;
        if (msg.type === "notification" && typeof msg.method === "string") {
          if (msg.method === "notifications/resources/updated" && !subscriptions.has(msg.params?.uri)) return;
          if (typeof onNotification === "function") {
            try {
              onNotification({ jsonrpc: "2.0", method: msg.method, params: msg.params || {} });
            } catch {}
          }
          return;
        }

        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || "Bridge error"));
          else entry.resolve(msg.result);
        }
      });

      conn.on("close", () => {
        clearTimeout(authTimer);
        if (activeConn === conn) {
          activeConn = null;
          rejectPending("Extainium extension disconnected");
        }
      });

      conn.on("error", (err) => {
        log(`WebSocket error: ${err.message}`);
      });
    },
  });

  let boundPort = port;

  async function handleMcpMessage(msg) {
    if (!msg || typeof msg !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (typeof method !== "string") {
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: missing method" } };
    }

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return null;
    }

    if (method === "initialize") {
      const protocolVersion = (params && typeof params.protocolVersion === "string" && params.protocolVersion)
        || DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {}, resources: { subscribe: true } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "resources/list") {
      try {
        const res = await callExtension("resources/list", {});
        return { jsonrpc: "2.0", id, result: { resources: res.resources || [] } };
      } catch (e) {
        return { jsonrpc: "2.0", id, error: { code: -32000, message: e.message } };
      }
    }

    if (method === "resources/subscribe" || method === "resources/unsubscribe") {
      if (isNotification) return null;
      const uri = params?.uri;
      if (typeof uri !== "string" || !uri) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing resource uri" } };
      }
      if (!MCP_RESOURCES.some((resource) => resource.uri === uri)) {
        return { jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found", data: { uri } } };
      }
      if (method === "resources/subscribe") subscriptions.add(uri);
      else subscriptions.delete(uri);
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "resources/read") {
      const uri = params && typeof params.uri === "string" ? params.uri : "";
      if (!uri) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing resource uri" } };
      }
      try {
        const res = await callExtension("resources/read", { uri });
        return { jsonrpc: "2.0", id, result: { contents: res.contents || [] } };
      } catch (e) {
        return { jsonrpc: "2.0", id, error: { code: -32000, message: e.message } };
      }
    }

    if (method === "tools/list") {
      try {
        const res = await callExtension("tools/list", {});
        return { jsonrpc: "2.0", id, result: { tools: res.tools || [] } };
      } catch (e) {
        return { jsonrpc: "2.0", id, error: { code: -32000, message: e.message } };
      }
    }

    if (method === "tools/call") {
      const name = params && typeof params.name === "string" ? params.name : "";
      const args = (params && typeof params.arguments === "object" && params.arguments) || {};
      if (!name) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } };
      }
      try {
        const data = await callExtension("tools/call", { name, arguments: args });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          },
        };
      } catch (e) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: e.message }],
          },
        };
      }
    }

    if (isNotification) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return {
    async start() {
      const addr = await wsServer.listen();
      boundPort = addr.port;
      return addr;
    },
    handleMcpMessage,
    isExtensionConnected() {
      return Boolean(activeConn && !activeConn.closed);
    },
    async close() {
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error("MCP adapter shutting down"));
      }
      rejectPending("MCP adapter shutting down");
      await wsServer.close();
    },
  };
}

async function runCli() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2), process.env);
  } catch (e) {
    process.stderr.write(`[extainium-mcp] ${e.message}\n`);
    process.exit(1);
  }

  const writeOut = (obj) => {
    if (obj) process.stdout.write(JSON.stringify(obj) + "\n");
  };

  let adapter;
  try {
    adapter = createMcpAdapter({ ...opts, onNotification: writeOut });
    await adapter.start();
  } catch (e) {
    process.stderr.write(`[extainium-mcp] ${e.message}\n`);
    process.exit(1);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeOut({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    adapter.handleMcpMessage(msg).then(writeOut, (err) => {
      writeOut({
        jsonrpc: "2.0",
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32603, message: err.message },
      });
    });
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl.close();
    await adapter.close();
    process.exit(0);
  };

  rl.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
