// Minimal RFC 6455 loopback-only WebSocket server (zero dependencies).
// Used exclusively by mcp/server.js to accept outbound connections from the
// Extainium extension on 127.0.0.1 (including via `adb reverse` on Android Titanium).
import http from "node:http";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { BoundedWriter } from "./bounded-writer.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
// How long a closing connection may take to flush and to be closed by the peer.
const CLOSE_GRACE_MS = 1000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function acceptKey(secWebSocketKey) {
  return crypto.createHash("sha1").update(secWebSocketKey + WS_GUID).digest("base64");
}

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Emits "message" (text), "error" (error) and once "close" (code, reason, cause).
class WsConnection extends EventEmitter {
  constructor(socket, { maxBufferedBytes }) {
    super();
    this.socket = socket;
    this.closed = false;
    this._socketError = undefined;
    this._pong = null;
    this._writer = new BoundedWriter(socket, { maxBufferedBytes, onProgress: () => this._onFlushed() });
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentBytes = 0;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      this._socketError = err;
      if (!this.closed) this.emit("error", err);
    });
    // HTTP server sockets stay half-open, so a peer that dies without a close
    // frame is noticed only here.
    socket.on("end", () => {
      if (!this.closed) socket.destroy();
    });
    socket.on("close", () => {
      clearTimeout(this._closeTimer);
      if (!this.closed) {
        this.closed = true;
        this.emit("close", 1006, "", this._socketError);
      }
    });
  }

  // Returns false when the connection is closed or its send buffer is full.
  send(text) {
    if (this.closed || this.socket.destroyed) return false;
    return this._writer.send(encodeFrame(0x1, Buffer.from(String(text), "utf8")));
  }

  close(code = 1000, reason = "", cause = undefined) {
    if (this.closed) return;
    this.closed = true;
    this._buffer = Buffer.alloc(0); // also ends the frame loop of _onData
    this._fragments = [];
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 123);
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      // A peer that stopped reading, or never closes its side, must not keep the socket open.
      this._closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_GRACE_MS);
      this._writer.send(encodeFrame(0x8, body), { force: true });
    }
    this.emit("close", code, reason, cause);
  }

  _onFlushed() {
    if (this.closed) {
      if (this._writer.bufferedBytes === 0) this.socket.end();
      return;
    }
    if (this._pong !== null && !this._writer.blocked) {
      const payload = this._pong;
      this._pong = null;
      this._writer.send(encodeFrame(0xA, payload));
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (!masked) {
        // RFC 6455 section 5.1: client-to-server frames MUST be masked.
        this.close(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_MESSAGE_BYTES)) {
          this.close(1009, "Message too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_MESSAGE_BYTES) {
        this.close(1009, "Message too large");
        return;
      }

      const frameLen = offset + 4 + payloadLen;
      if (this._buffer.length < frameLen) return;

      const mask = this._buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = this._buffer[offset + 4 + i] ^ mask[i & 3];
      }
      this._buffer = this._buffer.subarray(frameLen);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        // RFC 6455 section 5.5.3: only the latest ping needs an answer.
        if (this._writer.blocked) this._pong = payload;
        else this._writer.send(encodeFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue; // pong

      if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) {
          this._fragments = [payload];
          this._fragmentBytes = payload.length;
        } else {
          // Empty fragments would grow the list without counting toward the size limit.
          if (payload.length) this._fragments.push(payload);
          this._fragmentBytes += payload.length;
        }
        if (this._fragmentBytes > MAX_MESSAGE_BYTES) {
          this.close(1009, "Message too large");
          return;
        }
        if (fin) {
          const full = this._fragments.length === 1 ? this._fragments[0] : Buffer.concat(this._fragments);
          this._fragments = [];
          this._fragmentBytes = 0;
          this.emit("message", full.toString("utf8"));
        }
      } else {
        this.close(1003, "Unsupported opcode");
        return;
      }
    }
  }
}

export function createLoopbackWsServer({ port, host = "127.0.0.1", onConnection, maxBufferedBytes = MAX_BUFFERED_BYTES }) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Refusing to bind MCP WebSocket bridge to non-loopback host: ${host}`);
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("Upgrade Required");
  });

  const connections = new Set();
  server.on("upgrade", (req, socket, head) => {
    const key = req.headers["sec-websocket-key"];
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    if (upgrade !== "websocket" || typeof key !== "string" || !key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const headers = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      "",
      "",
    ];
    socket.write(headers.join("\r\n"));
    // Frames the client sent right after its handshake.
    if (head.length) socket.unshift(head);
    const conn = new WsConnection(socket, { maxBufferedBytes });
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    onConnection(conn, req);
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          resolve({ port: addr.port, host: addr.address });
        });
      });
    },
    close() {
      for (const conn of connections) conn.close(1001, "Server shutting down");
      connections.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
