// Client-side encrypted cross-device sync (AES-256-GCM + PBKDF2-SHA256)
// Supports encrypted backup files, secret GitHub Gist, and HTTPS WebDAV.
// Zero external dependencies; uses standard Web Crypto API.
//
// Every expected failure is an Error with a stable code (src/friendly.js maps
// codes, not wording):
//   passphrase  sync-passphrase-required
//   envelope    sync-envelope-invalid, sync-envelope-unsupported, sync-decrypt-failed
//   WebDAV URL  sync-webdav-url-invalid, sync-webdav-url-insecure, sync-webdav-url-credentials
//   Gist        sync-token-required, sync-gist-id-required, sync-gist-id-invalid,
//               sync-gist-public, sync-gist-truncated, sync-gist-file-missing
//   size        sync-upload-too-large, sync-download-too-large
//   push        sync-conflict (with remoteUpdatedAt)
//   request     sync-permission-missing (with neededOrigins, as net.js), sync-redirect,
//               sync-timeout, sync-network, sync-response-invalid
//   HTTP error  sync-auth-failed, sync-rate-limited, sync-not-found, sync-http-error (each with status)

import { base64Decode, base64Encode } from "./crx.js";
import { missingOriginsOf } from "./net.js";
import { originOf } from "./sources.js";

export const ENCRYPTED_FORMAT = "extainium-encrypted-sync";
export const ENCRYPTED_VERSION = 1;
export const PBKDF2_ITERATIONS = 250_000;
export const SYNC_FILENAME = "extainium-sync.enc.json";

// GitHub's API returns the first megabyte of a gist file inline and cuts the
// rest off; a backup is kept below that, so that pullFromGist gets it whole.
const MAX_GIST_BYTES = 900_000;
// The most that is sent to WebDAV and read from any answer.
const MAX_SYNC_BYTES = 16 * 1024 * 1024;
// How long one request may take, from its start to the end of its answer's body.
const REQUEST_TIMEOUT_MS = 60_000;

function syncError(code, message, props = {}) {
  return Object.assign(new Error(message), { code, ...props });
}

export function requirePassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < 1) {
    throw syncError("sync-passphrase-required", "sync passphrase is required");
  }
}

async function deriveKey(passphrase, salt, iterations) {
  requirePassphrase(passphrase);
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
  let env = input;
  if (typeof input === "string") {
    try {
      env = JSON.parse(input);
    } catch {
      throw syncError("sync-envelope-invalid", "encrypted sync envelope is not JSON");
    }
  }
  if (!isEncryptedEnvelope(env)) throw syncError("sync-envelope-invalid", "not an Extainium encrypted sync envelope");
  if (env.version !== ENCRYPTED_VERSION) throw syncError("sync-envelope-unsupported", `unsupported encrypted sync version: ${env.version}`);
  if (env.kdf !== "PBKDF2-SHA256" || env.cipher !== "AES-256-GCM") {
    throw syncError("sync-envelope-unsupported", `unsupported cipher/kdf: ${env.cipher}/${env.kdf}`);
  }
  const iterations = env.iterations;
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 5_000_000) {
    throw syncError("sync-envelope-invalid", `invalid PBKDF2 iterations: ${env.iterations}`);
  }
  const [salt, iv, ciphertext] = ["salt", "iv", "ciphertext"].map((name) => {
    try {
      if (typeof env[name] === "string") return base64Decode(env[name]);
    } catch { /* reported below */ }
    throw syncError("sync-envelope-invalid", `encrypted sync envelope: ${name} is not base64`);
  });
  const key = await deriveKey(passphrase, salt, iterations);
  let plainBuf;
  try {
    plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  } catch {
    throw syncError("sync-decrypt-failed", "decryption failed: wrong passphrase or corrupted data");
  }
  return new TextDecoder().decode(plainBuf);
}

// Returns required host origins for the configured sync provider.
// GitHub Gist uses api.github.com (already in host_permissions).
// WebDAV requires optional_host_permissions for the HTTPS server origin;
// throws validateWebDavUrl's error for a URL that cannot be used.
export function syncOrigins(config) {
  if (config.provider === "gist") return [];
  if (config.provider !== "webdav") throw syncError("sync-provider-invalid", "Unknown sync provider");
  return [originOf(validateWebDavUrl(config.webdavUrl))];
}

// The errors do not quote the URL: it may hold a password.
export function validateWebDavUrl(url) {
  const raw = String(url || "").trim();
  let u;
  try { u = new URL(raw); } catch { throw syncError("sync-webdav-url-invalid", "WebDAV URL is invalid"); }
  if (u.protocol !== "https:") throw syncError("sync-webdav-url-insecure", "WebDAV URL must use https://");
  if (u.username || u.password) throw syncError("sync-webdav-url-credentials", "WebDAV URL must not contain a user name or password");
  return u.href;
}

// The body of res as text, at most MAX_SYNC_BYTES of it.
async function readBody(what, res) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  while (true) {
    let chunk;
    try {
      chunk = await reader.read();
    } catch (e) {
      throw syncError("sync-network", `${what} failed: the connection was lost (${e.message})`);
    }
    if (chunk.done) return text + decoder.decode();
    total += chunk.value.length;
    if (total > MAX_SYNC_BYTES) throw syncError("sync-download-too-large", `${what} failed: the answer is over ${MAX_SYNC_BYTES} bytes`);
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function httpError(what, res) {
  const { status, headers } = res;
  // GitHub answers its limits with 403 too, told apart by these headers.
  const limited = status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")));
  const code = limited ? "sync-rate-limited"
    : status === 401 || status === 403 ? "sync-auth-failed"
      : status === 404 ? "sync-not-found" : "sync-http-error";
  return syncError(code, `${what} failed: HTTP ${status}`, { status });
}

// Sends one request and returns { res, text } (text only with read: true). As
// in net.js, only a host the extension holds a permission for is asked. A
// redirect is an error, not followed: a sync address is where the user's
// backup and credentials go. The time limit covers the body too.
async function request(what, fetchImpl, url, init, { read = true } = {}) {
  const missing = await missingOriginsOf([originOf(url)]);
  if (missing.length) {
    throw syncError("sync-permission-missing", `${what} failed: no host permission for ${missing.join(", ")}`, { neededOrigins: missing });
  }
  const { host } = new URL(url);
  const exchange = async (signal) => {
    let res;
    try {
      res = await fetchImpl(url, { ...init, credentials: "omit", cache: "no-store", redirect: "manual", signal });
    } catch (e) {
      throw syncError("sync-network", `${what} failed: cannot reach ${host} (${e.message})`);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      throw syncError("sync-redirect", `${what} failed: ${host} redirects, which sync does not follow`);
    }
    if (!res.ok) throw httpError(what, res);
    return { res, text: read ? await readBody(what, res) : null };
  };
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(syncError("sync-timeout", `${what} failed: ${host} did not finish within ${REQUEST_TIMEOUT_MS / 1000} s`)), REQUEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([exchange(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort(); // ends a request that timed out, and a body that is not read
  }
}

function checkUploadSize(what, payloadJson, limit) {
  const size = new TextEncoder().encode(payloadJson).length;
  if (size > limit) throw syncError("sync-upload-too-large", `${what} failed: the backup has ${size} bytes, more than ${limit}`);
}

// A push replaces only a backup its caller knows. remote: the backup stored
// now, { updatedAt (null: the server does not say) }, or null when there is
// none. seen: { updatedAt } of the newest one the caller may replace (its last
// push or pull there, or one the user agreed to overwrite), or null.
function checkConflict(what, remote, seen) {
  if (!remote) return;
  const { updatedAt } = remote;
  if (seen && (updatedAt === seen.updatedAt || Date.parse(updatedAt) <= Date.parse(seen.updatedAt))) return;
  throw syncError("sync-conflict",
    `${what} stopped: the remote backup (changed ${updatedAt || "at an unknown time"}) is not the one last synced here (${seen?.updatedAt || "none"})`,
    { remoteUpdatedAt: updatedAt });
}

const GISTS = "https://api.github.com/gists";
const isGistId = (id) => typeof id === "string" && /^[A-Za-z0-9]+$/.test(id);

function gistUrl(id) {
  if (!isGistId(id)) throw syncError("sync-gist-id-invalid", `not a Gist ID: ${id}`);
  return `${GISTS}/${id}`;
}

function gistHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

// Sends a Gist API request and returns the gist it answers.
async function requestGist(what, fetchImpl, url, init) {
  const { text } = await request(what, fetchImpl, url, init);
  let gist;
  try {
    gist = JSON.parse(text);
  } catch {
    throw syncError("sync-response-invalid", `${what} failed: GitHub did not return JSON`);
  }
  if (!isGistId(gist?.id)) throw syncError("sync-response-invalid", `${what} failed: the answer is not a gist`);
  return gist;
}

// The sync file of a gist the API answered, or undefined; never a part of it.
function gistFile(gist) {
  const file = gist.files?.[SYNC_FILENAME];
  if (file ? file.truncated : gist.truncated) {
    throw syncError("sync-gist-truncated", `GitHub returned only a part of ${SYNC_FILENAME} in Gist ${gist.id}`);
  }
  return file;
}

// Pushes encrypted envelope JSON to a secret GitHub Gist (creates one if gistId
// is empty). A public gist, or a backup newer than seen (checkConflict), is
// refused before anything is written to it.
export async function pushToGist({ token, gistId, payloadJson, seen = null, fetchImpl = fetch }) {
  const what = "GitHub Gist push";
  if (!token) throw syncError("sync-token-required", "GitHub token with 'gist' scope is required for Gist sync");
  const id = String(gistId || "").trim();
  const url = id ? gistUrl(id) : GISTS;
  checkUploadSize(what, payloadJson, MAX_GIST_BYTES);
  const headers = gistHeaders(token);
  if (id) {
    const current = await requestGist(what, fetchImpl, url, { method: "GET", headers });
    if (current.public !== false) throw syncError("sync-gist-public", `${what} failed: Gist ${id} is public`);
    // A gist whose file list is cut off may hold a backup too.
    const stored = current.files?.[SYNC_FILENAME] || current.truncated;
    checkConflict(what, stored ? { updatedAt: current.updated_at || null } : null, seen);
  }
  let saved;
  try {
    saved = await requestGist(what, fetchImpl, url, {
      method: id ? "PATCH" : "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Extainium encrypted sync backup",
        ...(id ? {} : { public: false }), // an update cannot change it
        files: { [SYNC_FILENAME]: { content: payloadJson } },
      }),
    });
  } catch (e) {
    // GitHub hides from a token what it may not write.
    if (e.status === 404) e.code = "sync-auth-failed";
    throw e;
  }
  gistFile(saved);
  return { gistId: saved.id, updatedAt: saved.updated_at || new Date().toISOString() };
}

// Pulls encrypted envelope JSON from a GitHub Gist.
export async function pullFromGist({ token, gistId, fetchImpl = fetch }) {
  const id = String(gistId || "").trim();
  if (!id) throw syncError("sync-gist-id-required", "Gist ID is required to pull");
  const gist = await requestGist("GitHub Gist pull", fetchImpl, gistUrl(id), { method: "GET", headers: gistHeaders(token) });
  const file = gistFile(gist);
  if (typeof file?.content !== "string") {
    throw syncError("sync-gist-file-missing", `Gist ${id} does not contain ${SYNC_FILENAME}`);
  }
  return { payloadJson: file.content, updatedAt: gist.updated_at || null };
}

function basicAuthHeader(username, password) {
  if (!username && !password) return null;
  const bytes = new TextEncoder().encode(`${username || ""}:${password || ""}`);
  return `Basic ${base64Encode(bytes)}`;
}

// The time an HTTP date header names, as an ISO string; null when absent or not a date.
function headerTime(res, name) {
  const ms = Date.parse(res.headers.get(name) ?? "");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Pushes encrypted envelope JSON to an HTTPS WebDAV endpoint via PUT. A backup
// newer than seen (checkConflict) is not replaced.
export async function pushToWebDav({ url, username, password, payloadJson, seen = null, fetchImpl = fetch }) {
  const what = "WebDAV push";
  const href = validateWebDavUrl(url);
  checkUploadSize(what, payloadJson, MAX_SYNC_BYTES);
  const auth = basicAuthHeader(username, password);
  const headers = auth ? { Authorization: auth } : {};
  let remote = null;
  try {
    const { res } = await request(what, fetchImpl, href, { method: "HEAD", headers }, { read: false });
    remote = { updatedAt: headerTime(res, "last-modified") };
  } catch (e) {
    if (e.code !== "sync-not-found") throw e; // no backup there yet
  }
  checkConflict(what, remote, seen);
  const { res } = await request(what, fetchImpl, href, {
    method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: payloadJson,
  }, { read: false });
  // The server's clock, which later Last-Modified answers are compared with.
  return { updatedAt: headerTime(res, "last-modified") || headerTime(res, "date") || new Date().toISOString() };
}

// Pulls encrypted envelope JSON from an HTTPS WebDAV endpoint via GET.
export async function pullFromWebDav({ url, username, password, fetchImpl = fetch }) {
  const href = validateWebDavUrl(url);
  const headers = { Accept: "application/json" };
  const auth = basicAuthHeader(username, password);
  if (auth) headers.Authorization = auth;
  const { res, text } = await request("WebDAV pull", fetchImpl, href, { method: "GET", headers });
  return { payloadJson: text, updatedAt: headerTime(res, "last-modified") };
}
