import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  ENCRYPTED_FORMAT,
  ENCRYPTED_VERSION,
  SYNC_FILENAME,
  decryptPayload,
  encryptPayload,
  isEncryptedEnvelope,
  pullFromGist,
  pullFromWebDav,
  pushToGist,
  pushToWebDav,
  syncOrigins,
} from "../src/lib/crypto-sync.js";
import { fakeChrome } from "./helpers/fake-chrome.js";

const DAV_URL = "https://dav.example.com/sync.json";
const code = (expected) => (e) => {
  assert.equal(e.code, expected, e.stack);
  return true;
};

// A profile that granted the WebDAV host, and a fetch that logs its requests
// and answers each with answer(url, init).
function remote(answer) {
  const env = fakeChrome();
  env.granted.add("https://dav.example.com/*");
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, ...init });
    return answer(url, init);
  };
  return { env, requests, fetchImpl };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
// A gist as GitHub's API returns it.
const gist = (content, { file = {}, ...rest } = {}) => ({
  id: "gist123", public: false, truncated: false, updated_at: "2026-12-26T00:00:00Z",
  files: { [SYNC_FILENAME]: { content, truncated: false, ...file } }, ...rest,
});
// The four remote calls, each with valid arguments (a push: of a caller that knows gist()'s version).
const seen = { updatedAt: "2026-12-26T00:00:00Z" };
const CALLS = {
  "Gist push": (o) => pushToGist({ token: "t", gistId: "gist123", payloadJson: "{}", seen, ...o }),
  "Gist pull": (o) => pullFromGist({ token: "t", gistId: "gist123", ...o }),
  "WebDAV push": (o) => pushToWebDav({ url: DAV_URL, payloadJson: "{}", seen, ...o }),
  "WebDAV pull": (o) => pullFromWebDav({ url: DAV_URL, ...o }),
};

// The outcome of call() with a mocked clock that runs for two minutes.
async function within2Minutes(t, call) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pending = true;
  const result = call().finally(() => { pending = false; });
  result.catch(() => {});
  for (let s = 0; pending && s < 120; s++) {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending, false, "still pending after two minutes");
  return result;
}

describe("encrypted cross-device sync", () => {
  it("encrypts and decrypts payloads with AES-256-GCM + PBKDF2-SHA256", async () => {
    const secret = JSON.stringify({ format: "extainium-backup", keys: { "a/b": "PRIVATE_KEY" } });
    const env = await encryptPayload(secret, "correct horse battery staple", { iterations: 20_000 });
    assert.equal(env.format, ENCRYPTED_FORMAT);
    assert.equal(env.version, ENCRYPTED_VERSION);
    assert.equal(isEncryptedEnvelope(env), true);
    assert.ok(!env.ciphertext.includes("PRIVATE_KEY"));

    const roundTrip = await decryptPayload(JSON.stringify(env), "correct horse battery staple");
    assert.equal(roundTrip, secret);
  });

  it("rejects wrong passphrase and tampered ciphertext", async () => {
    const env = await encryptPayload("hello", "right-pass", { iterations: 20_000 });
    await assert.rejects(() => decryptPayload(env, "wrong-pass"), code("sync-decrypt-failed"));

    const tampered = { ...env, ciphertext: env.ciphertext.slice(0, -4) + "AAAA" };
    await assert.rejects(() => decryptPayload(tampered, "right-pass"), code("sync-decrypt-failed"));
  });

  it("requires a passphrase to encrypt and to decrypt", async () => {
    await assert.rejects(encryptPayload("hello", ""), code("sync-passphrase-required"));
    const env = await encryptPayload("hello", "pass", { iterations: 20_000 });
    await assert.rejects(decryptPayload(env, ""), code("sync-passphrase-required"));
  });

  it("names a damaged envelope and one of another format version", async () => {
    const env = await encryptPayload("hello", "pass", { iterations: 20_000 });
    for (const text of ["", "<html>login</html>", "null", "{}"]) {
      await assert.rejects(decryptPayload(text, "pass"), code("sync-envelope-invalid"), text);
    }
    for (const patch of [{ version: 2 }, { kdf: "scrypt" }, { cipher: "AES-128-CBC" }]) {
      await assert.rejects(decryptPayload({ ...env, ...patch }, "pass"), code("sync-envelope-unsupported"));
    }
  });

  // The remote controls every field: none may cause an uncoded error or yield other plaintext.
  it("rejects an envelope with any field replaced with a coded error (property)", async () => {
    const env = await encryptPayload("hello", "pass", { iterations: 10_000 });
    const field = fc.constantFrom("format", "version", "kdf", "iterations", "cipher", "salt", "iv", "ciphertext");
    const value = fc.oneof(fc.constantFrom(undefined, null, "", "null", "!", 0, -1, 1e9, [], {}), fc.string(), fc.base64String(), fc.integer({ max: 9_999 }));
    await fc.assert(fc.asyncProperty(field, value, async (name, v) => {
      fc.pre(v !== env[name]);
      await assert.rejects(decryptPayload({ ...env, [name]: v }, "pass"), (e) => {
        assert.match(String(e.code), /^sync-(envelope-invalid|envelope-unsupported|decrypt-failed)$/, e.stack);
        return true;
      });
    }));
  });

  it("asks for no origin for Gist, and names what is wrong with a WebDAV URL", () => {
    assert.deepEqual(syncOrigins({ provider: "gist", webdavUrl: "not a url" }), []);
    const origins = (webdavUrl) => () => syncOrigins({ provider: "webdav", webdavUrl });
    for (const url of ["", undefined, "dav.example.com/a.json", "https://"]) assert.throws(origins(url), code("sync-webdav-url-invalid"));
    assert.throws(origins("http://dav.example.com/a.json"), code("sync-webdav-url-insecure"));
    // The message is shown and may be reported: it must not repeat the password.
    assert.throws(origins("https://me:hunter2@dav.example.com/a.json"), (e) => code("sync-webdav-url-credentials")(e) && !e.message.includes("hunter2"));
  });

  it("gives the WebDAV host's origin exactly for https URLs without credentials (property)", () => {
    const urlArb = fc.record({
      scheme: fc.constantFrom("https", "HTTPS", "http", "ftp"),
      user: fc.constantFrom("", "u"),
      password: fc.constantFrom("", "p"),
      host: fc.domain(),
      port: fc.constantFrom("", ":443", ":8443"),
      path: fc.webPath(),
    });
    fc.assert(fc.property(urlArb, ({ scheme, user, password, host, port, path }) => {
      const auth = user || password ? `${user}:${password}@` : "";
      const origins = () => syncOrigins({ provider: "webdav", webdavUrl: `${scheme}://${auth}${host}${port}${path}` });
      if (scheme.toLowerCase() === "https" && !auth) assert.deepEqual(origins(), [`https://${host.toLowerCase()}/*`]);
      else assert.throws(origins, /WebDAV URL/);
    }));
  });

  it("pushes and pulls encrypted payloads via Gist and WebDAV", async () => {
    remote();
    let stored = null;
    const fakeGistFetch = async (url, init) => {
      if (init.method === "POST") {
        const body = JSON.parse(init.body);
        stored = body.files[SYNC_FILENAME].content;
        return new Response(JSON.stringify({ id: "gist123", updated_at: "2026-12-26T00:00:00Z" }), { status: 201 });
      }
      return new Response(JSON.stringify({
        id: "gist123",
        updated_at: "2026-12-26T00:00:00Z",
        files: { [SYNC_FILENAME]: { content: stored } },
      }), { status: 200 });
    };

    const pushed = await pushToGist({ token: "ghp_test", gistId: "", payloadJson: "{\"ok\":1}", fetchImpl: fakeGistFetch });
    assert.equal(pushed.gistId, "gist123");
    const pulled = await pullFromGist({ token: "ghp_test", gistId: "gist123", fetchImpl: fakeGistFetch });
    assert.equal(pulled.payloadJson, "{\"ok\":1}");

    let davBody = null;
    const fakeDavFetch = async (url, init) => {
      if (init.method === "HEAD") return new Response(null, { status: 404 });
      if (init.method === "PUT") {
        assert.ok(init.headers.Authorization.startsWith("Basic "));
        davBody = init.body;
        return new Response(null, { status: 204 });
      }
      return new Response(davBody, { status: 200 });
    };
    await pushToWebDav({ url: "https://dav.example.com/sync.json", username: "u", password: "p", payloadJson: "{\"dav\":true}", fetchImpl: fakeDavFetch });
    const davPulled = await pullFromWebDav({ url: "https://dav.example.com/sync.json", username: "u", password: "p", fetchImpl: fakeDavFetch });
    assert.equal(davPulled.payloadJson, "{\"dav\":true}");
  });

  it("updates a secret gist in place, and never writes to a public one", async () => {
    const secret = remote((url, init) => json(gist(init.method === "PATCH" ? JSON.parse(init.body).files[SYNC_FILENAME].content : "old")));
    assert.equal((await CALLS["Gist push"](secret)).gistId, "gist123");
    assert.deepEqual(secret.requests.map((r) => [r.method, r.url]), [
      ["GET", "https://api.github.com/gists/gist123"], ["PATCH", "https://api.github.com/gists/gist123"],
    ]);

    const open = remote(() => json(gist("old", { public: true })));
    await assert.rejects(CALLS["Gist push"](open), code("sync-gist-public"));
    assert.deepEqual(open.requests.map((r) => r.method), ["GET"]);
  });

  // A lost remote backup may hold the only copy of a signing key. Times are whole
  // seconds, as in Last-Modified; null: the server names none.
  it("push replaces a remote backup only when it is not newer than the one the caller knows (property)", async () => {
    const second = fc.option(fc.integer({ min: 1_700_000_000, max: 1_700_000_003 }));
    const iso = (s) => (s === null ? null : new Date(s * 1000).toISOString());
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("Gist push", "WebDAV push"), fc.option(fc.record({ at: second })), fc.option(fc.record({ at: second })),
      async (name, stored, known) => {
        const r = remote((url, { method }) => {
          if (url !== DAV_URL) return json(gist("old", { updated_at: iso(stored && stored.at), ...(stored ? {} : { files: {} }) }));
          if (method === "HEAD" && !stored) return new Response(null, { status: 404 });
          return new Response(null, { headers: stored?.at ? { "last-modified": new Date(stored.at * 1000).toUTCString() } : {} });
        });
        const push = CALLS[name]({ ...r, seen: known && { updatedAt: iso(known.at) } });
        // Without a time only a caller that was told so (Force push) may replace it.
        const allowed = !stored || (known !== null && (stored.at === null ? known.at === null : known.at !== null && stored.at <= known.at));
        if (allowed) await push;
        else await assert.rejects(push, (e) => code("sync-conflict")(e) && e.remoteUpdatedAt === iso(stored.at));
        assert.equal(r.requests.some((q) => q.method === "PUT" || q.method === "PATCH"), allowed);
      },
    ));
  });

  it("does not take a gist whose file list is cut off for one without a backup", async () => {
    const r = remote(() => json(gist("", { files: {}, truncated: true })));
    await assert.rejects(CALLS["Gist push"]({ ...r, seen: null }), code("sync-conflict"));
    assert.deepEqual(r.requests.map((q) => q.method), ["GET"]);
  });

  // GitHub's API returns at most 1 MB of a gist file inline: a larger backup could not be pulled.
  it("refuses a Gist upload over 1 MB of UTF-8 before any request", async () => {
    for (const payloadJson of ["x".repeat(1_000_001), "\u00e9".repeat(500_001)]) {
      const r = remote(() => json(gist("")));
      await assert.rejects(CALLS["Gist push"]({ ...r, payloadJson }), code("sync-upload-too-large"));
      assert.equal(r.requests.length, 0);
    }
  });

  it("rejects a gist file that GitHub returned truncated, on pull and after a push", async () => {
    const r = remote(() => json(gist("{\"ciphertext\":\"AA", { file: { truncated: true } })));
    await assert.rejects(CALLS["Gist pull"](r), code("sync-gist-truncated"));
    await assert.rejects(CALLS["Gist push"](r), code("sync-gist-truncated"));
    // A gist of over 300 files leaves files out of its list.
    const many = remote(() => json(gist("", { files: {}, truncated: true })));
    await assert.rejects(CALLS["Gist pull"](many), code("sync-gist-truncated"));
  });

  it("names a missing token, a missing or malformed Gist ID, and a gist without a backup", async () => {
    const r = remote(() => json(gist("")));
    await assert.rejects(CALLS["Gist push"]({ ...r, token: "" }), code("sync-token-required"));
    await assert.rejects(CALLS["Gist pull"]({ ...r, gistId: " " }), code("sync-gist-id-required"));
    // ".." would turn the request into one of another API path.
    for (const gistId of ["..", "https://gist.github.com/me/gist123"]) {
      await assert.rejects(CALLS["Gist push"]({ ...r, gistId }), code("sync-gist-id-invalid"));
      await assert.rejects(CALLS["Gist pull"]({ ...r, gistId }), code("sync-gist-id-invalid"));
    }
    assert.equal(r.requests.length, 0);
    await assert.rejects(CALLS["Gist pull"](remote(() => json(gist("", { files: {} })))), code("sync-gist-file-missing"));
  });

  it("rejects a Gist answer that is not a gist", async () => {
    for (const body of ["<html>", "null", "{}"]) {
      const r = remote(() => new Response(body, { status: 200 }));
      await assert.rejects(CALLS["Gist pull"](r), code("sync-response-invalid"));
      await assert.rejects(CALLS["Gist push"]({ ...r, gistId: "" }), code("sync-response-invalid"));
    }
  });

  for (const [name, call] of Object.entries(CALLS)) {
    it(`${name} sends nothing to a host without a permission, and names the origin`, async () => {
      const r = remote(() => json(gist("")));
      r.env.granted.clear();
      const origin = name.startsWith("Gist") ? "https://api.github.com/*" : "https://dav.example.com/*";
      await assert.rejects(call(r), (e) => {
        assert.deepEqual(e.neededOrigins, [origin]);
        return code("sync-permission-missing")(e);
      });
      assert.equal(r.requests.length, 0);
    });

    it(`${name} rejects a redirect`, async () => {
      // As Chromium answers redirect: "manual"; any other mode follows it or hides it.
      const r = remote((url, init) => (init.redirect === "manual"
        ? { type: "opaqueredirect", status: 0, ok: false, url, headers: new Headers(), body: null }
        : json(gist("followed"))));
      await assert.rejects(call(r), code("sync-redirect"));
      assert.equal(r.requests.length, 1);
    });

    it(`${name} names the kind of HTTP error and network failure`, async () => {
      const answers = [
        [401, {}, "sync-auth-failed"],
        [403, {}, "sync-auth-failed"],
        [403, { "x-ratelimit-remaining": "0" }, "sync-rate-limited"],
        [403, { "retry-after": "60" }, "sync-rate-limited"],
        [429, {}, "sync-rate-limited"],
        [404, {}, "sync-not-found"],
        [500, {}, "sync-http-error"],
      ];
      for (const [status, headers, expected] of answers) {
        await assert.rejects(call(remote(() => new Response("no", { status, headers }))), (e) => {
          assert.equal(e.status, status);
          return code(expected)(e);
        });
      }
      await assert.rejects(call(remote(() => { throw new TypeError("Failed to fetch"); })), code("sync-network"));
    });

    it(`${name} gives up on a server that does not answer, and aborts the request`, { timeout: 5000 }, async (t) => {
      const r = remote(() => new Promise(() => {}));
      await assert.rejects(within2Minutes(t, () => call(r)), code("sync-timeout"));
      assert.equal(r.requests[0].signal.aborted, true);
    });
  }

  // GitHub answers 404 when a token may not write gists (it lacks the gist scope).
  it("reports a write that GitHub answers with 404 as a token problem", async () => {
    const denied = remote((url, init) => (init.method === "GET" ? json(gist("old")) : new Response("{}", { status: 404 })));
    await assert.rejects(CALLS["Gist push"](denied), code("sync-auth-failed"));
    await assert.rejects(CALLS["Gist push"]({ ...denied, gistId: "" }), code("sync-auth-failed"));
  });

  for (const name of ["Gist push", "Gist pull", "WebDAV pull"]) {
    it(`${name} gives up on a body that trickles without end`, { timeout: 5000 }, async (t) => {
      const r = remote(() => new Response(new ReadableStream({
        async pull(c) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          c.enqueue(new Uint8Array([32]));
        },
      })));
      await assert.rejects(within2Minutes(t, () => CALLS[name](r)), code("sync-timeout"));
    });
  }

  it("reports a connection lost while the backup is read as a network failure", async () => {
    const r = remote(() => new Response(new ReadableStream({ pull: (c) => c.error(new TypeError("network error")) })));
    await assert.rejects(CALLS["WebDAV pull"](r), code("sync-network"));
  });

  it("limits the size of a WebDAV backup in both directions", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const r = remote(() => new Response(new ReadableStream({
      pull(c) { if (sent++ < 64) c.enqueue(chunk); else c.close(); },
    })));
    await assert.rejects(CALLS["WebDAV pull"](r), code("sync-download-too-large"));
    assert.ok(sent < 64, "the rest is not read");

    const push = remote(() => new Response(null, { status: 204 }));
    await assert.rejects(CALLS["WebDAV push"]({ ...push, payloadJson: "x".repeat(64 * 1024 * 1024) }), code("sync-upload-too-large"));
    assert.equal(push.requests.length, 0);
  });
});
