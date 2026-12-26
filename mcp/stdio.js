// Newline-delimited JSON-RPC over a pair of streams, with bounded buffers.
import { BoundedWriter } from "./bounded-writer.js";

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const HIGH_WATER_BYTES = 1024 * 1024;
const STALL_TIMEOUT_MS = 30000;
const NEWLINE = 0x0a;

function stdioError(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

// onMessage(msg) resolves to the response to send, or null for none.
// onEnd(error) runs once: error is null when the input ended, otherwise its code is
// INPUT_FAILED, INPUT_LINE_TOO_LONG, OUTPUT_FAILED, OUTPUT_OVERFLOW or OUTPUT_STALLED.
//
// While more than highWaterBytes wait for the reader of output, input is paused.
// A client that writes requests without reading responses would then wait for us
// while we wait for it, so no output progress for stallTimeoutMs ends the transport.
export function createStdioTransport({
  input,
  output,
  onMessage,
  onEnd,
  maxLineBytes = MAX_LINE_BYTES,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
  highWaterBytes = HIGH_WATER_BYTES,
  stallTimeoutMs = STALL_TIMEOUT_MS,
}) {
  let ended = false;
  let failed = false;
  let stallTimer = null;
  let inFlight = 0;
  let partial = [];
  let partialBytes = 0;
  let onDrained = null;

  const writer = new BoundedWriter(output, {
    maxBufferedBytes,
    onProgress() {
      clearTimeout(stallTimer);
      stallTimer = null;
      throttle();
      checkDrained();
    },
  });

  function throttle() {
    if (ended) return;
    if (writer.bufferedBytes <= highWaterBytes) {
      input.resume();
      return;
    }
    input.pause();
    stallTimer ??= setTimeout(() => {
      end(stdioError("OUTPUT_STALLED", `The MCP client read no output for ${stallTimeoutMs}ms`));
    }, stallTimeoutMs);
  }

  function checkDrained() {
    if (onDrained && (failed || (inFlight === 0 && writer.bufferedBytes === 0))) onDrained();
  }

  function end(error) {
    if (error) failed = true;
    checkDrained();
    if (ended) return;
    ended = true;
    clearTimeout(stallTimer);
    input.off("data", onData);
    input.pause();
    partial = [];
    onEnd(error);
  }

  function send(msg) {
    if (failed) return;
    if (!writer.send(Buffer.from(JSON.stringify(msg) + "\n", "utf8"))) {
      end(stdioError("OUTPUT_OVERFLOW", `More than ${maxBufferedBytes} bytes wait for the MCP client to read them`));
      return;
    }
    throttle();
  }

  async function handleLine(line) {
    const trimmed = line.toString("utf8").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    inFlight++;
    try {
      const response = await onMessage(msg);
      if (response) send(response);
    } catch (e) {
      send({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32603, message: e.message } });
    } finally {
      inFlight--;
      checkDrained();
    }
  }

  function takeLine(tail) {
    const line = partial.length ? Buffer.concat([...partial, tail]) : tail;
    partial = [];
    partialBytes = 0;
    handleLine(line);
  }

  function onData(chunk) {
    let start = 0;
    while (!ended) {
      const newline = chunk.indexOf(NEWLINE, start);
      const tail = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      if (partialBytes + tail.length > maxLineBytes) {
        end(stdioError("INPUT_LINE_TOO_LONG", `An MCP message exceeds ${maxLineBytes} bytes`));
        return;
      }
      if (newline < 0) {
        if (tail.length) partial.push(tail);
        partialBytes += tail.length;
        return;
      }
      takeLine(tail);
      start = newline + 1;
    }
  }

  input.on("data", onData);
  input.on("end", () => {
    if (!ended && partialBytes) takeLine(Buffer.alloc(0));
    end(null);
  });
  input.on("error", (e) => end(stdioError("INPUT_FAILED", `Reading MCP input failed: ${e.message}`, e)));
  output.on("error", (e) => end(stdioError("OUTPUT_FAILED", `Writing MCP output failed: ${e.message}`, e)));

  return {
    send,
    // Resolves to true once running requests are answered and all output is
    // flushed; to false after a failure or timeoutMs.
    drain(timeoutMs) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        onDrained = () => {
          clearTimeout(timer);
          resolve(!failed);
        };
        checkDrained();
      });
    },
  };
}
