#!/usr/bin/env node
// On-demand stdio MCP adapter for Extainium.
// Spawned by an MCP client (Claude Code, Codex, Cursor, etc.) and exits cleanly
// when stdin closes. No long-running daemon required.
import { MCP_RESOURCES } from "../src/lib/mcp-resources.js";
import crypto from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { createStdioTransport } from "./stdio.js";
import { createLoopbackWsServer } from "./ws.js";

function readManifestVersion() {
  const { version } = JSON.parse(fs.readFileSync(new URL("../src/manifest.json", import.meta.url), "utf8"));
  if (typeof version !== "string" || !version.trim()) throw new Error("Missing extension manifest version");
  return version.trim();
}

export const DEFAULT_PORT = 18473;
// Allow the bridge's 15 s maximum reconnect delay plus startup and authentication.
export const DEFAULT_CONNECT_TIMEOUT_MS = 25000;
const BRIDGE_PROTOCOL = 2;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
export const SERVER_INFO = Object.freeze({ name: "extainium", version: readManifestVersion() });
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_OUTSTANDING_REQUESTS = 64;
const SHUTDOWN_FLUSH_MS = 1000;
// Close code either end uses when it receives a frame that is not JSON.
const CLOSE_MALFORMED_JSON = 4002;

// A transport failure. code is stable; details may add closeCode and closeReason.
function transportError(code, message, { cause, ...details } = {}) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code, ...details });
}

// The stable properties of a transport failure for the MCP client; undefined for other errors.
function errorData(e) {
  if (typeof e.code !== "string") return undefined;
  const data = { code: e.code };
  if (e.outcome) data.outcome = e.outcome;
  if (e.closeCode !== undefined) data.closeCode = e.closeCode;
  if (e.closeReason) data.closeReason = e.closeReason;
  if (e.cause?.code) data.causeCode = e.cause.code;
  return data;
}

function rpcError(id, e) {
  const data = errorData(e);
  return { jsonrpc: "2.0", id, error: { code: -32000, message: e.message, ...(data && { data }) } };
}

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
  maxOutstandingRequests = MAX_OUTSTANDING_REQUESTS,
  maxBufferedBytes = undefined,
} = {}) {
  if (!token) {
    throw new Error(
      "EXTAINIUM_MCP_TOKEN is required. Enable the MCP bridge in Extainium Options and copy the bearer token.",
    );
  }

  for (const [name, ms] of Object.entries({ connectTimeoutMs, requestTimeoutMs })) {
    if (!Number.isInteger(ms) || ms < 1 || ms > 2 ** 31 - 1) throw new Error(`Invalid ${name}: ${ms}`);
  }
  const subscriptions = new Set();
  let activeConn = null;
  let nextRpcId = 1;
  let outstanding = 0; // waiting for the extension to connect or to answer
  const pending = new Map();
  const waiters = [];

  function flushWaiters(conn) {
    while (waiters.length) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      w.resolve(conn);
    }
  }

  function rejectPending(error) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(transportError(error.code, `${error.message}. Outcome unknown; check state before retrying.`, {
        ...error, cause: error.cause, outcome: "unknown",
      }));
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
        reject(transportError(
          "CONNECT_TIMEOUT",
          `Timed out waiting for the Extainium browser extension on 127.0.0.1:${boundPort}. `
          + "Ensure the MCP bridge is enabled in Extainium Options with a matching port and token "
          + "(and run `adb reverse tcp:" + boundPort + " tcp:" + boundPort + "` for Android Titanium).",
        ));
      }, connectTimeoutMs);
      waiters.push(entry);
    });
  }

  async function callExtension(method, params = {}) {
    if (outstanding >= maxOutstandingRequests) {
      throw transportError("TOO_MANY_REQUESTS", `${outstanding} requests already wait for the Extainium extension`);
    }
    outstanding++;
    try {
      return await requestExtension(method, params);
    } finally {
      outstanding--;
    }
  }

  async function requestExtension(method, params) {
    const conn = await waitForExtension();
    const id = nextRpcId++;
    const deadline = Date.now() + requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(transportError("REQUEST_TIMEOUT", `Extainium bridge request "${method}" timed out after ${requestTimeoutMs}ms. Outcome unknown; check state before retrying.`, { outcome: "unknown" }));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      const sent = conn.send(JSON.stringify({ id, method, params, deadline }));
      if (!sent) {
        clearTimeout(timer);
        pending.delete(id);
        reject(conn.closed
          ? transportError("EXTENSION_DISCONNECTED", "Extainium extension connection closed before sending request")
          : transportError("SEND_BUFFER_FULL", `The Extainium extension is not reading; request "${method}" was not sent`));
      }
    });
  }

  const wsServer = createLoopbackWsServer({
    port,
    host: "127.0.0.1",
    maxBufferedBytes,
    onConnection(conn) {
      let authed = false;
      const authTimer = setTimeout(() => {
        if (!authed) conn.close(4001, "Hello timeout");
      }, 5000);

      conn.on("message", (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          // The parser's message quotes the frame, which can hold the token.
          conn.close(CLOSE_MALFORMED_JSON, "Malformed JSON", transportError("MALFORMED_JSON", "The Extainium extension sent a frame that is not JSON"));
          return;
        }
        if (!msg || typeof msg !== "object") return;

        if (!authed) {
          clearTimeout(authTimer);
          if (msg.type !== "hello" || !tokensEqual(msg.token, token)) {
            conn.close(4001, "Authentication failed");
            return;
          }
          if (msg.protocol !== BRIDGE_PROTOCOL) {
            conn.close(4004, "Bridge protocol 2 required");
            if (!activeConn) {
              for (const waiter of waiters.splice(0)) {
                clearTimeout(waiter.timer);
                waiter.reject(transportError("PROTOCOL_MISMATCH", "Update the Extainium extension and adapter together"));
              }
            }
            return;
          }
          authed = true;
          if (activeConn && activeConn !== conn) {
            activeConn.close(1000, "Replaced by newer extension connection");
          }
          activeConn = conn;
          conn.send(JSON.stringify({ type: "welcome", protocol: BRIDGE_PROTOCOL }));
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
            onNotification({ jsonrpc: "2.0", method: msg.method, params: msg.params || {} });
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

      conn.on("close", (closeCode, closeReason, closeCause) => {
        clearTimeout(authTimer);
        if (activeConn === conn) {
          activeConn = null;
          const cause = closeCause ?? (closeCode === CLOSE_MALFORMED_JSON
            ? transportError("MALFORMED_JSON", "The Extainium extension received a frame that is not JSON")
            : undefined);
          rejectPending(transportError("EXTENSION_DISCONNECTED", `Extainium extension disconnected (${closeCode}${closeReason ? ` ${closeReason}` : ""})`, { closeCode, closeReason, cause }));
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
        return rpcError(id, e);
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
        return rpcError(id, e);
      }
    }

    if (method === "tools/list") {
      try {
        const res = await callExtension("tools/list", {});
        return { jsonrpc: "2.0", id, result: { tools: res.tools || [] } };
      } catch (e) {
        return rpcError(id, e);
      }
    }

    if (method === "tools/call") {
      const name = params && typeof params.name === "string" ? params.name : "";
      const args = (params && typeof params.arguments === "object" && !Array.isArray(params.arguments) && params.arguments) || {};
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
        const data = errorData(e);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: e.message }],
            ...(data && { _meta: { "extainium/error": data }, structuredContent: { error: e.message, outcome: data.outcome ?? "not_started" } }),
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
      const error = transportError("ADAPTER_SHUTDOWN", "MCP adapter shutting down");
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(error);
      }
      rejectPending(error);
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

  let transport;
  let adapter;
  try {
    adapter = createMcpAdapter({ ...opts, onNotification: (msg) => transport.send(msg) });
    await adapter.start();
  } catch (e) {
    process.stderr.write(`[extainium-mcp] ${e.message}\n`);
    process.exit(1);
  }

  let shuttingDown = false;
  const shutdown = async (error) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (error) process.stderr.write(`[extainium-mcp] ${error.code}: ${error.message}\n`);
    // Closing the adapter answers the running requests; drain flushes those answers.
    const [, flushed] = await Promise.all([adapter.close(), transport.drain(SHUTDOWN_FLUSH_MS)]);
    if (!error && !flushed) process.stderr.write("[extainium-mcp] OUTPUT_NOT_FLUSHED: shutdown left unsent responses\n");
    process.exit(error || !flushed ? 1 : 0);
  };

  transport = createStdioTransport({
    input: process.stdin,
    output: process.stdout,
    onMessage: (msg) => adapter.handleMcpMessage(msg),
    onEnd: shutdown,
  });
  process.on("SIGINT", () => shutdown(null));
  process.on("SIGTERM", () => shutdown(null));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
