// Client-side encrypted cross-device sync (AES-256-GCM + PBKDF2-SHA256)
// Supports encrypted backup files, private GitHub Gist, and HTTPS WebDAV.
// Zero external dependencies; uses standard Web Crypto API.

import { base64Decode, base64Encode } from "./crx.js";
import { originOf } from "./sources.js";

export const ENCRYPTED_FORMAT = "extainium-encrypted-sync";
export const ENCRYPTED_VERSION = 1;
export const PBKDF2_ITERATIONS = 250_000;
export const SYNC_FILENAME = "extainium-sync.enc.json";

async function deriveKey(passphrase, salt, iterations) {
  if (typeof passphrase !== "string" || passphrase.length < 1) {
    throw new Error("sync passphrase is required");
  }
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// Encrypts a UTF-8 plaintext string (e.g., exportBackup JSON) into a JSON-serializable envelope.
export async function encryptPayload(plaintext, passphrase, { iterations = PBKDF2_ITERATIONS } = {}) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, iterations);
  const encoded = new TextEncoder().encode(String(plaintext));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return {
    format: ENCRYPTED_FORMAT,
    version: ENCRYPTED_VERSION,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: base64Encode(salt),
    iv: base64Encode(iv),
    ciphertext: base64Encode(new Uint8Array(cipherBuf)),
    encryptedAt: new Date().toISOString(),
  };
}

export function isEncryptedEnvelope(obj) {
  return !!obj && typeof obj === "object" && obj.format === ENCRYPTED_FORMAT;
}

// Decrypts an encrypted envelope (object or JSON string) back to the plaintext string.
export async function decryptPayload(input, passphrase) {
  const env = typeof input === "string" ? JSON.parse(input) : input;
  if (!isEncryptedEnvelope(env)) throw new Error("not an Extainium encrypted sync envelope");
  if (env.version !== ENCRYPTED_VERSION) throw new Error(`unsupported encrypted sync version: ${env.version}`);
  if (env.kdf !== "PBKDF2-SHA256" || env.cipher !== "AES-256-GCM") {
    throw new Error(`unsupported cipher/kdf: ${env.cipher}/${env.kdf}`);
  }
  const iterations = Number(env.iterations);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 5_000_000) {
    throw new Error(`invalid PBKDF2 iterations: ${env.iterations}`);
  }
  const salt = base64Decode(env.salt);
  const iv = base64Decode(env.iv);
  const ciphertext = base64Decode(env.ciphertext);
  const key = await deriveKey(passphrase, salt, iterations);
  let plainBuf;
  try {
    plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  } catch {
    throw new Error("decryption failed: wrong passphrase or corrupted data");
  }
  return new TextDecoder().decode(plainBuf);
}

// Returns required host origins for the configured sync provider.
// GitHub Gist uses api.github.com (already in host_permissions).
// WebDAV requires optional_host_permissions for the HTTPS server origin.
export function syncOrigins(config) {
  if (!config || config.provider !== "webdav") return [];
  const url = String(config.webdavUrl || "").trim();
  if (!url) return [];
  let u;
  try { u = new URL(url); } catch { return []; }
  if (u.protocol !== "https:") return [];
  return [originOf(u.href)];
}

export function validateWebDavUrl(url) {
  const raw = String(url || "").trim();
  let u;
  try { u = new URL(raw); } catch { throw new Error("WebDAV URL is invalid"); }
  if (u.protocol !== "https:") throw new Error("WebDAV URL must use https://");
  return u.href;
}

// Pushes encrypted envelope JSON to a private GitHub Gist (creates one if gistId is empty).
export async function pushToGist({ token, gistId, payloadJson, fetchImpl = fetch }) {
  if (!token) throw new Error("GitHub token with 'gist' scope is required for Gist sync");
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const body = JSON.stringify({
    description: "Extainium encrypted sync backup",
    public: false,
    files: { [SYNC_FILENAME]: { content: payloadJson } },
  });
  const id = String(gistId || "").trim();
  const url = id ? `https://api.github.com/gists/${encodeURIComponent(id)}` : "https://api.github.com/gists";
  const method = id ? "PATCH" : "POST";
  const res = await fetchImpl(url, { method, headers, body, credentials: "omit", cache: "no-store" });
  if (!res.ok) throw new Error(`GitHub Gist push failed: HTTP ${res.status}`);
  const data = await res.json();
  return { gistId: data.id, updatedAt: data.updated_at || new Date().toISOString() };
}

// Pulls encrypted envelope JSON from a GitHub Gist.
export async function pullFromGist({ token, gistId, fetchImpl = fetch }) {
  const id = String(gistId || "").trim();
  if (!id) throw new Error("Gist ID is required to pull");
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(`https://api.github.com/gists/${encodeURIComponent(id)}`, {
    method: "GET", headers, credentials: "omit", cache: "no-store",
  });
  if (!res.ok) throw new Error(`GitHub Gist pull failed: HTTP ${res.status}`);
  const data = await res.json();
  const file = data.files && data.files[SYNC_FILENAME];
  if (!file || typeof file.content !== "string") {
    throw new Error(`Gist ${id} does not contain ${SYNC_FILENAME}`);
  }
  if (file.truncated) {
    throw new Error(`Gist ${id} file ${SYNC_FILENAME} is truncated (>1 MB); use local encrypted backup or WebDAV`);
  }
  return { payloadJson: file.content, updatedAt: data.updated_at || null };
}

// Fetches only the Gist's updated_at timestamp for conflict detection before push.
export async function fetchGistMeta({ token, gistId, fetchImpl = fetch }) {
  const id = String(gistId || "").trim();
  if (!id) return null;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(`https://api.github.com/gists/${encodeURIComponent(id)}`, {
    method: "GET", headers, credentials: "omit", cache: "no-store",
  });
  if (!res.ok) return null;
  const data = await res.json();
  return { gistId: data.id || id, updatedAt: data.updated_at || null };
}

function basicAuthHeader(username, password) {
  if (!username && !password) return null;
  const bytes = new TextEncoder().encode(`${username || ""}:${password || ""}`);
  return `Basic ${base64Encode(bytes)}`;
}

// Pushes encrypted envelope JSON to an HTTPS WebDAV endpoint via PUT.
export async function pushToWebDav({ url, username, password, payloadJson, fetchImpl = fetch }) {
  const href = validateWebDavUrl(url);
  const headers = { "Content-Type": "application/json" };
  const auth = basicAuthHeader(username, password);
  if (auth) headers.Authorization = auth;
  const res = await fetchImpl(href, {
    method: "PUT", headers, body: payloadJson, credentials: "omit", cache: "no-store",
  });
  if (!res.ok) throw new Error(`WebDAV push failed: HTTP ${res.status}`);
  return { updatedAt: new Date().toISOString() };
}

// Pulls encrypted envelope JSON from an HTTPS WebDAV endpoint via GET.
export async function pullFromWebDav({ url, username, password, fetchImpl = fetch }) {
  const href = validateWebDavUrl(url);
  const headers = { Accept: "application/json" };
  const auth = basicAuthHeader(username, password);
  if (auth) headers.Authorization = auth;
  const res = await fetchImpl(href, {
    method: "GET", headers, credentials: "omit", cache: "no-store",
  });
  if (!res.ok) throw new Error(`WebDAV pull failed: HTTP ${res.status}`);
  const payloadJson = await res.text();
  return { payloadJson, updatedAt: res.headers.get("last-modified") || null };
}

// Sends a HEAD request to a WebDAV endpoint to read Last-Modified for conflict detection.
export async function headWebDav({ url, username, password, fetchImpl = fetch }) {
  const href = validateWebDavUrl(url);
  const headers = {};
  const auth = basicAuthHeader(username, password);
  if (auth) headers.Authorization = auth;
  const res = await fetchImpl(href, {
    method: "HEAD", headers, credentials: "omit", cache: "no-store",
  });
  if (!res.ok) return null;
  return { updatedAt: res.headers.get("last-modified") || null };
}
