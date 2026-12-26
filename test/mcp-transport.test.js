// Bounds, backpressure and failure reporting of the MCP adapter's stdio and
// WebSocket transports, and the bridge's handling of frames that are not JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { getSettings } from "../src/lib/store.js";
import { createMcpBridge } from "../src/lib/mcp-bridge.js";
import { BoundedWriter } from "../mcp/bounded-writer.js";
import { createMcpAdapter } from "../mcp/server.js";
import { createStdioTransport } from "../mcp/stdio.js";
import { createLoopbackWsServer } from "../mcp/ws.js";

const TOKEN = "a".repeat(64);
const HELLO = JSON.stringify({ type: "hello", token: TOKEN, protocol: 2 });
const SERVER = fileURLToPath(new URL("../mcp/server.js", import.meta.url));

// Rejects instead of hanging, so that a deadlock is a failed test.
function within(ms, promise, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: nothing within ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// A client frame per RFC 6455 section 5.2; the zero mask leaves the payload readable.
function frame(text, { opcode = 1, fin = true } = {}) {
  const payload = Buffer.from(text);
  const head = payload.length < 126
    ? Buffer.from([0, 0x80 | payload.length])
    : Buffer.from([0, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  head[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([head, Buffer.alloc(4), payload]);
}

// An extension stand-in on a plain socket: unlike WebSocket it can stop reading,
// break off without a close frame and send any bytes. early is sent in the same
// packet as the handshake.
async function rawClient(port, { early = Buffer.alloc(0) } = {}) {
  const socket = net.connect(port, "127.0.0.1");
  const frames = [];
  const waiting = [];
  let buffer = Buffer.alloc(0);
  let chunks = [];
  let size = 0;
  let needed = 0; // joining a long frame's chunks only once it is complete
  let upgraded = false;
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size < needed) return;
    buffer = Buffer.concat(chunks);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        chunks = [buffer];
        return;
      }
      upgraded = true;
      buffer = buffer.subarray(end + 4);
    }
    needed = 0;
    while (buffer.length >= 2) {
      let length = buffer[1];
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) break;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) break;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) {
        needed = offset + length;
        break;
      }
      frames.push({ opcode: buffer[0] & 15, payload: buffer.subarray(offset, offset + length) });
      buffer = buffer.subarray(offset + length);
    }
    chunks = [buffer];
    size = buffer.length;
    for (const check of [...waiting]) check();
  });
  await once(socket, "connect");
  socket.write(Buffer.concat([
    Buffer.from("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"),
    early,
  ]));
  while (!upgraded) await within(3000, once(socket, "data"), "handshake");
  return {
    socket,
    frames,
    // The first frame that matches, also one already received.
    frame(match, what) {
      return within(3000, new Promise((resolve) => {
        const check = () => {
          const found = frames.find(match);
          if (!found) return;
          waiting.splice(waiting.indexOf(check), 1);
          resolve(found);
        };
        waiting.push(check);
        check();
      }), what);
    },
  };
}

const json = (f) => JSON.parse(f.payload.toString("utf8"));
const isRequest = (f) => f.opcode === 1 && json(f).method !== undefined;
const isWelcome = (f) => f.opcode === 1 && json(f).type === "welcome";
const isClose = (f) => f.opcode === 8;

async function startAdapter(t, options = {}) {
  const adapter = createMcpAdapter({ port: 0, token: TOKEN, connectTimeoutMs: 5000, requestTimeoutMs: 5000, log() {}, ...options });
  const { port } = await adapter.start();
  t.after(() => within(3000, adapter.close(), "adapter.close()"));
  return { adapter, port };
}

async function connected(t, options) {
  const { adapter, port } = await startAdapter(t, options);
  const client = await rawClient(port);
  t.after(() => client.socket.destroy());
  client.socket.write(frame(HELLO));
  await client.frame(isWelcome, "welcome");
  return { adapter, port, client };
}

let nextId = 1;
const listTools = (adapter) => adapter.handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
const callTool = (adapter, args = {}) => adapter.handleMcpMessage({
  jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "list_tracked", arguments: args },
});

test("an older extension cannot accept requests without queue deadlines", async (t) => {
  const { port } = await startAdapter(t);
  const peer = await rawClient(port);
  t.after(() => peer.socket.destroy());
  peer.socket.write(frame(JSON.stringify({ type: "hello", token: TOKEN, protocol: 1 })));
  const reply = await peer.frame((f) => isWelcome(f) || isClose(f), "protocol response");
  assert.ok(isClose(reply));
  assert.equal(reply.payload.readUInt16BE(0), 4004);
});

test("an expired request never reaches dispatch and a legacy adapter is disconnected", async (t) => {
  const hello = Promise.withResolvers();
  const server = createLoopbackWsServer({ port: 0, onConnection(conn) {
    conn.once("message", () => hello.resolve(conn));
  } });
  const { port } = await server.listen();
  const dispatch = t.mock.fn();
  const bridge = createMcpBridge({
    getMcpSettings: async () => ({ enabled: true, port, token: TOKEN, allowMutations: true }),
    dispatchTool: dispatch,
  });
  t.after(async () => { await bridge.stop(); await server.close(); });
  await bridge.sync();
  const conn = await within(3000, hello.promise, "hello");
  const request = { id: 1, method: "tools/call", params: { name: "check_updates" } };
  const reply = once(conn, "message");
  conn.send(JSON.stringify({ ...request, deadline: Date.now() - 1 }));
  const [answer] = await within(1000, reply, "expiry reply");
  assert.ok(JSON.parse(answer).error);
  const closed = once(conn, "close");
  conn.send(JSON.stringify(request));
  assert.equal((await within(1000, closed, "legacy adapter close"))[0], 4004);
  assert.equal(dispatch.mock.callCount(), 0);
});

test("a sent call times out with an unknown outcome but cannot start after expiry in the manager queue", { timeout: 10000 }, async (t) => {
  const env = fakeChrome();
  const { adapter, port } = await startAdapter(t, { requestTimeoutMs: 1000 });
  env.store.mcpSettings = { enabled: true, port, token: TOKEN, allowMutations: true };
  const bridge = createMcpBridge();
  t.after(() => bridge.stop());
  await bridge.sync();
  let response;
  await navigator.locks.request("extainium-op", async () => {
    const call = adapter.handleMcpMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_min_release_age", arguments: { days: 7 } },
    });
    response = await call;
    assert.ok((await navigator.locks.query()).pending.some((l) => l.name === "extainium-op"));
  });
  await navigator.locks.request("extainium-op", () => {});
  assert.equal((await getSettings()).minReleaseAgeDays, 0);
  assert.equal(response.result.structuredContent.outcome, "unknown");
});

test("a frame that is not JSON closes the extension's connection and fails its requests with the cause", async (t) => {
  const { adapter, client } = await connected(t);
  const list = listTools(adapter);
  const call = callTool(adapter);
  await client.frame(isRequest, "request");
  client.socket.write(frame("{not json"));

  const close = await client.frame(isClose, "close frame");
  assert.equal(close.payload.readUInt16BE(0), 4002);
  const { error } = await within(1000, list, "tools/list");
  assert.equal(error.data.code, "EXTENSION_DISCONNECTED");
  assert.equal(error.data.closeCode, 4002);
  assert.equal(error.data.causeCode, "MALFORMED_JSON");
  const { result } = await within(1000, call, "tools/call");
  assert.equal(result.isError, true);
  assert.deepEqual(result._meta["extainium/error"], error.data);
});

test("an unauthenticated connection's bad frame closes only that connection", async (t) => {
  const { adapter, port, client } = await connected(t);
  const list = listTools(adapter);
  const { payload } = await client.frame(isRequest, "request");

  const stranger = await rawClient(port);
  t.after(() => stranger.socket.destroy());
  // The hello after the bad frame must not take over from the connected extension.
  stranger.socket.write(Buffer.concat([frame("{not json"), frame(HELLO)]));
  await stranger.frame(isClose, "close frame");

  client.socket.write(frame(JSON.stringify({ id: JSON.parse(payload).id, result: { tools: [] } })));
  assert.deepEqual((await within(1000, list, "tools/list")).result, { tools: [] });
});

test("the bridge closes the connection on a frame that is not JSON, reports why, and reconnects", async (t) => {
  const hello = Promise.withResolvers();
  const server = createLoopbackWsServer({ port: 0, onConnection(conn) {
    conn.once("message", () => hello.resolve(conn));
  } });
  const { port } = await server.listen();
  const timers = [];
  const statuses = [];
  const bridge = createMcpBridge({
    getMcpSettings: async () => ({ enabled: true, port, token: TOKEN, allowMutations: false }),
    alarms: null,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    onStatusChange: (s) => statuses.push(s),
  });
  t.after(async () => { await bridge.stop(); await server.close(); });

  await bridge.sync();
  const conn = await within(3000, hello.promise, "hello");
  const closed = once(conn, "close");
  conn.send("{not json");
  const [code] = await within(1000, closed, "close");
  assert.equal(code, 4002);
  assert.equal(bridge.status().state, "disconnected");
  assert.equal(bridge.status().lastErrorCode, "MALFORMED_JSON");
  assert.equal(statuses.at(-1).lastErrorCode, "MALFORMED_JSON");

  for (const timer of timers.filter((x) => x.fn)) timer.fn();
  await within(1000, (async () => {
    while (bridge.status().state !== "connected") await new Promise((r) => setTimeout(r, 5));
  })(), "reconnect");
  assert.equal(bridge.status().lastErrorCode, null);
});

test("a request fails with the cause when the extension reports a frame that is not JSON", async (t) => {
  const { adapter, client } = await connected(t);
  const list = listTools(adapter);
  await client.frame(isRequest, "request");
  client.socket.write(frame(Buffer.from([4002 >> 8, 4002 & 0xff]), { opcode: 8 }));
  const { error } = await within(1000, list, "tools/list");
  assert.equal(error.data.closeCode, 4002);
  assert.equal(error.data.causeCode, "MALFORMED_JSON");
});

test("requests fail at once when the extension's socket ends without a close frame", async (t) => {
  const { adapter, client } = await connected(t);
  const list = listTools(adapter);
  await client.frame(isRequest, "request");
  client.socket.end();
  const { error } = await within(1000, list, "tools/list");
  assert.equal(error.data.code, "EXTENSION_DISCONNECTED");
  assert.equal(error.data.closeCode, 1006);
  assert.equal(adapter.isExtensionConnected(), false);
});

test("a hello in fragments, sent together with the handshake, authenticates", async (t) => {
  const { port } = await startAdapter(t);
  const early = Buffer.concat([
    frame(HELLO.slice(0, 10), { fin: false }),
    frame("", { opcode: 0, fin: false }),
    frame(HELLO.slice(10), { opcode: 0 }),
  ]);
  const client = await rawClient(port, { early });
  t.after(() => client.socket.destroy());
  await client.frame(isWelcome, "welcome");
});

test("requests beyond the limit fail at once, and a finished request frees its place", async (t) => {
  // No extension connects: requests that wait for one count too.
  const { adapter } = await startAdapter(t, { maxOutstandingRequests: 2, connectTimeoutMs: 200 });
  const waiting = [listTools(adapter), listTools(adapter)];
  const refused = await within(100, listTools(adapter), "third request");
  assert.equal(refused.error.data.code, "TOO_MANY_REQUESTS");
  for (const { error } of await Promise.all(waiting)) assert.equal(error.data.code, "CONNECT_TIMEOUT");
  assert.equal((await listTools(adapter)).error.data.code, "CONNECT_TIMEOUT");
});

test("an extension that stops reading gets no more than the send buffer, and every accepted request once it reads again", async (t) => {
  const { adapter, client } = await connected(t, { maxBufferedBytes: 1024 * 1024 });
  client.socket.pause();
  // 32 MiB in total: more than the kernel's socket buffers and the send buffer hold.
  const calls = Array.from({ length: 64 }, (_, n) => callTool(adapter, { n, fill: "x".repeat(512 * 1024) }));
  const settled = [];
  calls.forEach((call, n) => call.then((r) => settled.push({ n, code: r.result._meta?.["extainium/error"].code })));
  await new Promise((r) => setTimeout(r, 200));
  const refused = settled.filter((s) => s.code === "SEND_BUFFER_FULL").map((s) => s.n);
  assert.equal(refused.length, settled.length);
  assert.ok(refused.length > 0);

  const accepted = calls.map((_, n) => n).filter((n) => !refused.includes(n));
  assert.ok(accepted.length > 0);
  client.socket.resume();
  await client.frame((f) => isRequest(f) && json(f).params.arguments.n === accepted.at(-1), "last accepted request");
  const requests = client.frames.filter(isRequest).map(json);
  assert.deepEqual(requests.map((r) => r.params.arguments.n), accepted);
  for (const { id } of requests) client.socket.write(frame(JSON.stringify({ id, result: { id } })));
  for (const n of accepted) {
    const { result } = await within(3000, calls[n], `call ${n}`);
    assert.equal(result.isError, undefined);
  }
});

test("pings to a connection that is not reading are answered once, for the latest", async (t) => {
  let conn;
  const server = createLoopbackWsServer({ port: 0, onConnection: (c) => { conn = c; } });
  const { port } = await server.listen();
  t.after(() => server.close());
  const client = await rawClient(port);
  t.after(() => client.socket.destroy());
  while (!conn) await new Promise((r) => setTimeout(r, 5));
  client.socket.pause();
  conn.send("x".repeat(16 * 1024 * 1024));
  const received = once(conn, "message");
  for (let n = 0; n < 1000; n++) client.socket.write(frame(String(n), { opcode: 9 }));
  client.socket.write(frame("after the pings"));
  await within(1000, received, "message after the pings");
  client.socket.resume();
  await client.frame((f) => f.opcode === 10 && f.payload.toString() === "999", "pong for the latest ping");
  assert.equal(client.frames.filter((f) => f.opcode === 10).length, 1);
});

test("closing the adapter finishes although a peer neither reads nor closes", async (t) => {
  const { adapter, client, port } = await connected(t);
  client.socket.pause();
  callTool(adapter, { fill: "x".repeat(16 * 1024 * 1024) });
  const idle = net.connect(port, "127.0.0.1"); // never sends a handshake
  idle.on("error", () => {});
  t.after(() => idle.destroy());
  await once(idle, "connect");
  await within(3000, adapter.close(), "adapter.close()");
});

function startCli(t) {
  const child = spawn(process.execPath, [SERVER, "--port", "0"], {
    env: { ...process.env, EXTAINIUM_MCP_TOKEN: TOKEN }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdin.on("error", () => {});
  const closed = once(child, "close");
  return { child, closed, stderr: () => stderr };
}

test("the CLI answers everything it read before it exits, also to a client that reads late", async (t) => {
  const { child, closed } = startCli(t);
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d) => { out += d; }).pause();
  const count = 5000; // the answers exceed a 64 KiB pipe
  for (let id = 1; id <= count; id++) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n");
  child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: count + 1, method: "tools/list" })); // no final newline
  await new Promise((r) => setTimeout(r, 500));
  child.stdout.resume();
  const [code] = await within(5000, closed, "exit");
  assert.equal(code, 0);
  const answers = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(answers.length, count + 1);
  assert.ok(answers.every((a, i) => a.id === i + 1));
  assert.equal(answers.at(-1).error.data.code, "ADAPTER_SHUTDOWN");
});

test("the CLI reports a failed flush rather than claiming success on shutdown", async (t) => {
  const { child, stderr } = startCli(t);
  child.stdout.pause();
  const exit = once(child, "exit");
  child.stdin.end(JSON.stringify({ id: "x".repeat(900000), method: "ping" }));
  const [code] = await within(5000, exit, "exit");
  child.stdout.resume();
  assert.equal(code, 1);
  assert.match(stderr(), /OUTPUT_NOT_FLUSHED/);
});

test("the browser stops sending when the adapter stops reading", async (t) => {
  let socket;
  const bridge = createMcpBridge({
    getMcpSettings: async () => ({ enabled: true, port: 19000, token: TOKEN }),
    WebSocket: class {
      constructor() { socket = this; }
      readyState = 1;
      bufferedAmount = 32 * 1024 * 1024;
      send() { this.sent = true; }
      close() { this.readyState = 3; }
    },
  });
  t.after(() => bridge.stop());
  await bridge.sync();
  assert.equal(bridge.notifyResourceUpdated("extainium://tracked"), false);
  assert.equal(socket.readyState, 3);
  assert.equal(socket.sent, undefined);
  assert.equal(bridge.status().lastErrorCode, "SEND_BUFFER_FULL");
});

test("the CLI exits with a diagnostic when its output is closed", async (t) => {
  const { child, closed, stderr } = startCli(t);
  child.stdout.destroy();
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
  const [code] = await within(5000, closed, "exit");
  assert.equal(code, 1);
  assert.match(stderr(), /\bOUTPUT_FAILED\b/);
});

// A stream whose reader takes one chunk per release(). It records a write made
// after write() returned false and before "drain".
function manualStream(highWaterMark) {
  const taken = [];
  let release = null;
  let mustWait = false;
  const stream = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      taken.push(chunk);
      release = callback;
    },
  });
  const write = stream.write.bind(stream);
  const state = { stream, taken, wroteBeforeDrain: false };
  stream.prependListener("drain", () => { mustWait = false; });
  stream.write = (...args) => {
    if (mustWait) state.wroteBeforeDrain = true;
    const more = write(...args);
    if (!more) mustWait = true;
    return more;
  };
  state.release = async () => {
    const callback = release;
    release = null;
    callback?.();
    await new Promise((r) => setImmediate(r));
    return callback !== null;
  };
  return state;
}

test("BoundedWriter delivers exactly the accepted chunks, in order, within its limit and only after drain", async () => {
  const step = fc.oneof(
    { weight: 3, arbitrary: fc.record({ size: fc.integer({ min: 1, max: 40 }) }) },
    { weight: 1, arbitrary: fc.constant("release") },
  );
  await fc.assert(fc.asyncProperty(
    fc.array(step, { maxLength: 60 }), fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 50 }),
    async (steps, maxBufferedBytes, highWaterMark) => {
      const out = manualStream(highWaterMark);
      const writer = new BoundedWriter(out.stream, { maxBufferedBytes });
      const accepted = [];
      let waiting = []; // sizes the reader has not taken, by the test's own count
      const sum = () => waiting.reduce((a, b) => a + b, 0);
      let n = 0;
      for (const s of steps) {
        if (s === "release") {
          if (await out.release()) waiting.shift();
        } else {
          const chunk = Buffer.alloc(s.size, n++);
          const fits = waiting.length === 0 || sum() + s.size <= maxBufferedBytes;
          assert.equal(writer.send(chunk), fits);
          if (fits) {
            accepted.push(chunk);
            waiting.push(s.size);
          }
        }
        assert.equal(writer.bufferedBytes, sum());
      }
      while (await out.release()) waiting.shift();
      assert.deepEqual(waiting, []);
      assert.equal(writer.bufferedBytes, 0);
      assert.deepEqual(out.taken, accepted);
      assert.equal(out.wroteBeforeDrain, false);
    },
  ));
});

function stdio(t, options = {}) {
  const input = options.input ?? new PassThrough();
  const output = new PassThrough({ highWaterMark: 100 }); // a pipe that holds little
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  const transport = createStdioTransport({ input, output, onMessage: async (msg) => msg, onEnd: end, ...options });
  t.after(() => { input.destroy(); output.destroy(); });
  return { input, output, transport, ended };
}

test("the stdio transport reads the same messages however the input is split into chunks", async (t) => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.string({ unit: "binary", maxLength: 20 }), { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 12 }), fc.boolean(),
    async (texts, cuts, finalNewline) => {
      const received = [];
      const { input, ended } = stdio(t, { onMessage: async (msg) => { received.push(msg.text); return null; } });
      const bytes = Buffer.from(texts.map((text) => JSON.stringify({ text })).join("\n") + (finalNewline ? "\n" : ""));
      const at = [0, ...cuts.map((c) => c % (bytes.length + 1)).sort((a, b) => a - b), bytes.length];
      for (let i = 1; i < at.length; i++) input.write(bytes.subarray(at[i - 1], at[i]));
      input.end();
      assert.equal(await ended, null);
      assert.deepEqual(received, texts.map((text) => JSON.parse(JSON.stringify(text))));
    },
  ));
});

test("a client that reads slowly holds back the input, and gets every answer in order", async (t) => {
  // One request per turn of the event loop, as from a real pipe.
  const input = Readable.from((async function* () {
    for (let id = 0; id < 5000; id++) {
      yield Buffer.from(JSON.stringify({ id }) + "\n");
      await new Promise((r) => setImmediate(r));
    }
  })());
  let handled = 0;
  const { output, transport, ended } = stdio(t, {
    input,
    highWaterBytes: 1000,
    onMessage: async (msg) => { handled++; return msg; },
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(handled > 0 && handled < 500, `${handled} handled while no answer was read`);
  let out = "";
  output.setEncoding("utf8").on("data", (d) => { out += d; });
  assert.equal(await within(3000, ended, "end"), null);
  assert.equal(await transport.drain(1000), true);
  const ids = out.trim().split("\n").map((l) => JSON.parse(l).id);
  assert.equal(ids.length, 5000);
  assert.ok(ids.every((id, i) => id === i));
});

test("drain waits for requests that still run when the input ends", async (t) => {
  let answer;
  const { input, output, transport, ended } = stdio(t, { onMessage: () => new Promise((resolve) => { answer = resolve; }) });
  input.end("{}\n");
  await within(1000, ended, "end");
  setTimeout(() => answer({ id: 1 }), 20);
  assert.equal(await transport.drain(1000), true);
  assert.equal(output.read()?.toString(), '{"id":1}\n');
});

test("a client that writes requests and never reads ends the transport instead of deadlocking", async (t) => {
  const { input, transport, ended } = stdio(t, { highWaterBytes: 1000, stallTimeoutMs: 50 });
  for (let id = 0; id < 5000; id++) input.write(JSON.stringify({ id }) + "\n");
  assert.equal((await within(1000, ended, "end")).code, "OUTPUT_STALLED");
  assert.equal(await transport.drain(1000), false);
});

test("messages for a client that does not read end the transport at the buffer limit", async (t) => {
  const { transport, ended } = stdio(t, { maxBufferedBytes: 100_000 });
  for (let n = 0; n < 2000; n++) transport.send({ method: "notifications/x", n, fill: "x".repeat(100) });
  assert.equal((await within(100, ended, "end")).code, "OUTPUT_OVERFLOW");
});

test("an input line over the limit ends the transport before the line is complete, many short lines do not", async (t) => {
  let handled = 0;
  const { input, ended } = stdio(t, { maxLineBytes: 1000, onMessage: async () => { handled++; return null; } });
  for (let n = 0; n < 50; n++) {
    input.write(" ".repeat(50));
    input.write("{}\n");
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(handled, 50);
  for (let n = 0; n < 11; n++) input.write("x".repeat(100));
  assert.equal((await within(100, ended, "end")).code, "INPUT_LINE_TOO_LONG");
});
