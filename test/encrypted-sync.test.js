import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { fakeChrome } from "./helpers/fake-chrome.js";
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
import { makeBackup, newRecord, getSyncConfig, setSettings, setSyncConfig } from "../src/lib/store.js";
import { previewSyncPull, syncPull, syncPush } from "../src/lib/manager.js";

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
    await assert.rejects(() => decryptPayload(env, "wrong-pass"), /decryption failed/i);

    const tampered = { ...env, ciphertext: env.ciphertext.slice(0, -4) + "AAAA" };
    await assert.rejects(() => decryptPayload(tampered, "right-pass"), /decryption failed/i);
  });

  it("computes syncOrigins only for HTTPS WebDAV", () => {
    assert.deepEqual(syncOrigins({ provider: "gist" }), []);
    assert.deepEqual(syncOrigins({ provider: "webdav", webdavUrl: "https://dav.example.com/a/b.json" }), ["https://dav.example.com/*"]);
    assert.deepEqual(syncOrigins({ provider: "webdav", webdavUrl: "http://dav.example.com/a.json" }), []);
  });

  it("pushes and pulls encrypted payloads via Gist and WebDAV", async () => {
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

  it("pullFromGist rejects truncated Gist payloads instead of returning partial data", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({
      id: "abc123",
      updated_at: "2026-01-01T00:00:00Z",
      files: { [SYNC_FILENAME]: { truncated: true, content: "{\"partial\":" } },
    }), { status: 200 });
    await assert.rejects(() => pullFromGist({ token: "ghp_test", gistId: "abc123", fetchImpl }), /truncated/i);
  });

  it("syncPush detects remote-newer conflicts unless force: true, and syncPull advances lastSyncAt past remoteUpdatedAt", async () => {
    fakeChrome();
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const backup = makeBackup([newRecord("owner", "repo")], {}, new Date(1000));
    const envelope = await encryptPayload(JSON.stringify(backup), "passphrase-123", { iterations: 20_000 });
    await setSettings({ githubToken: "ghp_sync_test" });
    await setSyncConfig({ provider: "gist", gistId: "gist123", lastSyncAt: "2026-01-01T00:00:00Z" });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (init && init.method === "PATCH") {
        return new Response(JSON.stringify({ id: "gist123", updated_at: futureIso }), { status: 200 });
      }
      return new Response(JSON.stringify({
        id: "gist123",
        updated_at: futureIso,
        files: { [SYNC_FILENAME]: { content: JSON.stringify(envelope) } },
      }), { status: 200 });
    };
    try {
      await assert.rejects(() => syncPush("passphrase-123"), (err) => err && err.conflict === true);
      const preview = await previewSyncPull("passphrase-123");
      assert.equal(preview.totalRepos, 1);
      assert.equal(preview.newRepos, 1);
      await syncPull("passphrase-123");
      const cfg = await getSyncConfig();
      assert.ok(Date.parse(cfg.lastSyncAt) >= Date.parse(futureIso));
      const forced = await syncPush("passphrase-123", { force: true });
      assert.equal(forced.gistId, "gist123");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
