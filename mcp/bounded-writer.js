// Writes to a Node stream without exceeding a byte limit. After write() returns
// false, chunks wait here until "drain". The owner handles the stream's errors.
export class BoundedWriter {
  #stream;
  #maxBufferedBytes;
  #onProgress;
  #queue = [];
  #head = 0;
  #blocked = false;
  #bufferedBytes = 0;

  // onProgress runs after the stream has flushed a chunk.
  constructor(stream, { maxBufferedBytes, onProgress = () => {} }) {
    this.#stream = stream;
    this.#maxBufferedBytes = maxBufferedBytes;
    this.#onProgress = onProgress;
    stream.on("drain", () => {
      this.#blocked = false;
      this.#pump();
    });
  }

  // Bytes accepted by send() that the stream has not flushed yet.
  get bufferedBytes() {
    return this.#bufferedBytes;
  }

  get blocked() {
    return this.#blocked;
  }

  // Returns false, and takes nothing, when the chunk would exceed the limit. A
  // single chunk over the limit is still accepted while nothing else is buffered.
  // force is for a connection's last frame.
  send(chunk, { force = false } = {}) {
    if (!force && this.#bufferedBytes > 0 && this.#bufferedBytes + chunk.length > this.#maxBufferedBytes) return false;
    this.#bufferedBytes += chunk.length;
    this.#queue.push(chunk);
    this.#pump();
    return true;
  }

  #pump() {
    while (!this.#blocked && this.#head < this.#queue.length) {
      const chunk = this.#queue[this.#head];
      this.#queue[this.#head++] = undefined;
      // Array.shift() on every chunk would make draining a long queue quadratic.
      if (this.#head > 1024 && this.#head * 2 > this.#queue.length) {
        this.#queue = this.#queue.slice(this.#head);
        this.#head = 0;
      }
      this.#blocked = this.#stream.write(chunk, (err) => {
        if (err) return;
        this.#bufferedBytes -= chunk.length;
        this.#onProgress();
      }) === false;
    }
    if (this.#head === this.#queue.length) {
      this.#queue = [];
      this.#head = 0;
    }
  }
}
