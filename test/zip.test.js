import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { buildZip, normalizeExtensionZip, parseZip, readEntry, readManifest, verifyZip } from "../src/lib/zip.js";

const enc = new TextEncoder();

async function deflateRaw(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function stored(name, text) {
  const data = enc.encode(text);
  return { name, flags: 0x800, method: 0, mtime: 0, mdate: 33, crc: crc32(data), compSize: data.length, uncompSize: data.length, data };
}

// Round-trip: every field buildZip writes is read back by parseZip, in order.
// Names without nameBytes are written as UTF-8, flagged as such when not ASCII (APPNOTE bit 11).
test("property: parseZip inverts buildZip", () => {
  const entry = fc.record({
    name: fc.string({ unit: "grapheme", minLength: 1, maxLength: 40 }),
    flags: fc.constantFrom(0, 0x800, 0x2, 0x802),
    method: fc.constantFrom(0, 8),
    mtime: fc.integer({ min: 0, max: 0xffff }),
    mdate: fc.integer({ min: 0, max: 0xffff }),
    crc: fc.integer({ min: 0, max: 0xffffffff }),
    uncompSize: fc.integer({ min: 0, max: 0xffffffff }),
    data: fc.uint8Array({ maxLength: 300 }),
  });
  fc.assert(
    fc.property(fc.array(entry, { maxLength: 8 }), (entries) => {
      const parsed = parseZip(buildZip(entries));
      assert.deepEqual(parsed, entries.map((e) => {
        const nameBytes = enc.encode(e.name);
        const flags = e.flags | (nameBytes.some((b) => b >= 0x80) ? 0x800 : 0);
        return { ...e, nameBytes, flags, compSize: e.data.length };
      }));
    })
  );
});

test("parseZip rejects bytes without a central directory", () => {
  assert.throws(() => parseZip(enc.encode("not a zip at all, just text bytes")), /no end-of-central-directory/);
});

test("readManifest inflates a deflated manifest.json", async () => {
  const json = enc.encode('{"name":"Demo","version":"1.2.3"}');
  const data = await deflateRaw(json);
  const zip = buildZip([{ name: "manifest.json", flags: 0, method: 8, mtime: 0, mdate: 0, crc: crc32(json), compSize: data.length, uncompSize: json.length, data }]);
  assert.deepEqual(await readManifest(parseZip(zip)), { name: "Demo", version: "1.2.3" });
});

// Release zips often wrap the extension in a folder; Chromium needs manifest.json at the root.
test("normalizeExtensionZip moves the shallowest manifest folder to the root", async () => {
  const zip = buildZip([
    stored("ext/manifest.json", '{"name":"Wrapped","version":"2.0"}'),
    stored("ext/js/a.js", "x"),
    stored("ext/vendor/manifest.json", "{}"),
    stored("README.md", "outside"),
  ]);
  const out = await normalizeExtensionZip(zip);
  assert.deepEqual(parseZip(out.bytes).map((e) => e.name), ["manifest.json", "js/a.js", "vendor/manifest.json"]);
  assert.equal(out.manifest.version, "2.0");
});

const fixture = (name) => new Uint8Array(readFileSync(new URL("./fixtures/" + name, import.meta.url)));
const has = (hay, needle) => Buffer.from(hay).includes(Buffer.from(needle, "latin1"));

// F8: archives built by Python's zipfile (test/fixtures/make-zip-fixtures.py).
test("normalizing a wrapped zip keeps CP437 name bytes and their flag, so the manifest's file reference still resolves", async () => {
  const { bytes, manifest } = await normalizeExtensionZip(fixture("wrapped-cp437.zip"));
  assert.equal(manifest.background.service_worker, "caf\u00e9.js");
  assert.ok(has(bytes, "caf\x82.js"), "original CP437 bytes kept");
  assert.ok(!has(bytes, "caf\xc3\xa9.js"), "not re-encoded as UTF-8");
  const entry = parseZip(bytes).find((e) => e.name === "caf\u00e9.js");
  assert.ok(entry, "CP437 name decodes to café.js");
  assert.equal(entry.flags & 0x800, 0);
});

test("normalizing a wrapped zip keeps UTF-8 names with the UTF-8 flag", async () => {
  const { bytes } = await normalizeExtensionZip(fixture("wrapped-utf8.zip"));
  const entry = parseZip(bytes).find((e) => e.name === "na\u00efve.js");
  assert.ok(entry);
  assert.equal(entry.flags & 0x800, 0x800);
});

// F8: one folder, two name encodings (CP437 manifest.json, UTF-8 background.js);
// Python's reader lists both under "café/". Each entry keeps its own bytes and flag.
test("normalizing a wrapped zip with mixed name encodings keeps every file of the folder", async () => {
  const { bytes, manifest } = await normalizeExtensionZip(fixture("wrapped-mixed-encoding.zip"));
  const entries = parseZip(bytes);
  assert.deepEqual(entries.map((e) => [e.name, e.flags & 0x800]), [["manifest.json", 0], ["background.js", 0x800]]);
  assert.equal(manifest.background.service_worker, "background.js");
});

// F9: Python's reader rejects a local header name that differs from the central directory's.
test("a zip whose local and central names differ is rejected with an error naming both", async () => {
  await assert.rejects(normalizeExtensionZip(fixture("local-name-mismatch.zip")), (e) => {
    assert.match(e.message, /manifest\.json/);
    assert.match(e.message, /manifest\.jsox/);
    return true;
  });
});

// F9: integrity checks; Python's reader rejects both fixtures.
test("a zip entry with a wrong CRC-32 is rejected with an error naming the entry", async () => {
  await assert.rejects(normalizeExtensionZip(fixture("bad-crc.zip")), /CRC-32.*manifest\.json|manifest\.json.*CRC-32/);
});

test("a zip entry whose size differs from its declared size is rejected with an error naming the entry", async () => {
  await assert.rejects(normalizeExtensionZip(fixture("bad-size.zip")), /background\.js/);
});

test("a valid root zip from Python's zipfile passes the integrity checks", async () => {
  const { manifest } = await normalizeExtensionZip(fixture("ext-root.zip"));
  assert.equal(manifest.version, "1.0");
});

test("normalizeExtensionZip fails when no manifest.json exists", async () => {
  await assert.rejects(normalizeExtensionZip(buildZip([stored("a.txt", "x")])), /no manifest.json/);
});

const ZIP_BUDGET = 256 * 1024 * 1024;

// Runs fn while counting the platform DecompressionStream's work: streams opened and bytes it put out.
async function watchInflation(fn) {
  const Native = globalThis.DecompressionStream;
  const seen = { streams: 0, bytes: 0 };
  globalThis.DecompressionStream = class {
    constructor(format) {
      seen.streams++;
      const inner = new Native(format);
      this.writable = inner.writable;
      this.readable = inner.readable.pipeThrough(new TransformStream({
        transform(chunk, controller) { seen.bytes += chunk.length; controller.enqueue(chunk); },
      }));
    }
  };
  try {
    const outcome = await fn().then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    return { ...outcome, seen };
  } finally {
    globalThis.DecompressionStream = Native;
  }
}

async function deflated(name, content, uncompSize = content.length) {
  const data = await deflateRaw(content);
  return { name, flags: 0, method: 8, mtime: 0, mdate: 0, crc: crc32(content), compSize: data.length, uncompSize, data };
}

// Archive budget (F3 regression): when the headers together declare more than ZIP_BUDGET,
// verifyZip rejects before inflating any entry, also when an earlier entry is valid.
test("verifyZip inflates nothing when the entries' declared sizes together exceed the 256 MiB budget", async () => {
  const entries = [
    await deflated("small.js", enc.encode("x".repeat(16))),
    await deflated("big.js", new Uint8Array(16 * 1024 * 1024), ZIP_BUDGET - 15),
  ];
  const { ok, error, seen } = await watchInflation(() => verifyZip(entries));
  assert.equal(ok, false);
  assert.match(error.message, /^verify zip: /);
  assert.deepEqual(seen, { streams: 0, bytes: 0 });
});

// Declared sizes that sum to the budget plus delta, for exact and one-off boundaries.
const sizesSummingTo = (target) =>
  fc.array(fc.integer({ min: 0, max: target }), { maxLength: 5 }).map((cuts) => {
    const points = [0, ...cuts.toSorted((a, b) => a - b), target];
    return points.slice(1).map((p, i) => p - points[i]);
  });

// Archive budget boundary: verifyZip starts inflating iff the declared sizes sum to at most
// ZIP_BUDGET, and accepts iff every header is accurate.
test("property: verifyZip reads entries only within the archive budget and accepts only accurate headers", async () => {
  const one = enc.encode("a");
  const data = await deflateRaw(one);
  const sizes = fc.oneof(
    fc.array(fc.oneof(fc.constant(1), fc.integer({ min: 0, max: 0xffffffff })), { minLength: 1, maxLength: 6 }),
    fc.integer({ min: -1, max: 1 }).chain((delta) => sizesSummingTo(ZIP_BUDGET + delta)),
  );
  await fc.assert(
    fc.asyncProperty(sizes, async (declared) => {
      const entries = declared.map((uncompSize, i) => ({
        name: `f${i}`, flags: 0, method: 8, mtime: 0, mdate: 0, crc: crc32(one), compSize: data.length, uncompSize, data,
      }));
      const remaining = declared.reduce((left, n) => left - n, ZIP_BUDGET);
      const { ok, seen } = await watchInflation(() => verifyZip(entries));
      assert.equal(seen.streams > 0, remaining >= 0);
      assert.equal(ok, declared.every((n) => n === 1));
    })
  );
});

// Inaccurate headers: an entry's output never exceeds its declared size. readEntry returns the
// content iff its declared size is at least the real one (and within the limit); verifyZip
// accepts iff the declared size equals it. Both stored (0) and deflated (8) entries.
test("property: readEntry and verifyZip hold entries to their declared sizes", async () => {
  // Random bytes, or a run of zeros (drawn as its length) that deflates far below its size.
  const content = fc.oneof(fc.uint8Array({ maxLength: 3000 }), fc.nat(200000));
  const declaredFor = (len) => fc.oneof(
    fc.integer({ min: Math.max(0, len - 2), max: len + 2 }),
    fc.integer({ min: 0, max: 0xffffffff }),
    fc.constantFrom(ZIP_BUDGET, ZIP_BUDGET + 1),
  );
  const cases = fc.tuple(content, fc.constantFrom(0, 8)).chain(([drawn, method]) =>
    declaredFor(typeof drawn === "number" ? drawn : drawn.length).map((declared) => ({ drawn, method, declared })));
  await fc.assert(
    fc.asyncProperty(cases, async ({ drawn, method, declared }) => {
      const bytes = typeof drawn === "number" ? new Uint8Array(drawn) : drawn;
      const entry = method === 8
        ? await deflated("e", bytes, declared)
        : { name: "e", flags: 0, method: 0, mtime: 0, mdate: 0, crc: crc32(bytes), compSize: bytes.length, uncompSize: declared, data: bytes };
      if (bytes.length <= declared && declared <= ZIP_BUDGET) {
        assert.deepEqual(await readEntry(entry), bytes);
      } else {
        await assert.rejects(readEntry(entry), /^Error: read zip entry e:/);
      }
      if (declared === bytes.length) await verifyZip([entry]);
      else await assert.rejects(verifyZip([entry]), /^Error: (verify zip|read zip entry e):/);
    })
  );
});

// A header that understates a large entry stops inflation near its declared size.
test("readEntry stops inflating once the output passes the declared size", async () => {
  const entry = await deflated("bomb.js", new Uint8Array(64 * 1024 * 1024), 1000);
  const { ok, error, seen } = await watchInflation(() => readEntry(entry));
  assert.equal(ok, false);
  assert.match(error.message, /bomb\.js/);
  assert.ok(seen.bytes < 1024 * 1024, `inflated ${seen.bytes} bytes for a 1000-byte header`);
});
