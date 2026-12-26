// Custom direct-URL / JSON release source ("custom:<https-url>").
// Supports either:
//   - A JSON endpoint returning { version|tag_name, url|download_url|browser_download_url, sha256? }
//     (or custom dot-paths via versionPath / urlPath), or
//   - A direct .crx / .zip URL whose updates are detected via ETag / Last-Modified.
// Either way a check gives one release with one file. Its digest is the
// announced SHA-256 ("sha256:<64 lowercase hex>") or null, never an ETag, and
// its publishedAt the date the server gave or null, never the time of the check.

import { urlFileName } from "./forges.js";
import { sha256Hex } from "./github.js";
import { fetchFrom } from "./net.js";
import { isPackageAsset } from "./releases.js";
import { originOf } from "./sources.js";

const PACKAGE_RE = /\.(crx|zip)(?:[?#].*)?$/i;

export function parseCustomSourceInput(text) {
  const raw = String(text || "").trim();
  const m = /^(?:custom|json):(.+)$/i.exec(raw);
  if (!m) return null;
  const urlStr = m[1].trim();
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    throw new Error(`parse custom source: "${urlStr}" is not a valid URL`);
  }
  if (u.protocol !== "https:") throw new Error(`parse custom source: URL must use https: "${urlStr}"`);
  if (u.username || u.password) throw new Error(`parse custom source: URL must not include credentials`);
  if (u.href.length > 2048) throw new Error(`parse custom source: URL is too long`);
  const mode = PACKAGE_RE.test(u.pathname) ? "direct" : "json";
  return { source: "customUrl", url: u.href, mode };
}

export function customSourceOrigins(record) {
  return record && record.url ? [originOf(record.url)] : [];
}

export function resolveJsonPath(obj, path) {
  if (!obj || typeof obj !== "object" || !path) return undefined;
  let cur = obj;
  for (const part of String(path).split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    if (part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
    cur = cur[part];
  }
  return cur;
}

// An error about what the server answered (no host permission would help).
const answerError = (message, code) => Object.assign(new Error(message), { code, neededOrigins: [] });

// The package file name url names, or a default when it names none (a
// download endpoint). Throws for a name that does not decode (urlFileName).
function packageFileName(url) {
  let name;
  try {
    name = urlFileName(url);
  } catch (e) {
    throw Object.assign(e, { neededOrigins: [] });
  }
  return name && isPackageAsset(name) ? name : "extension.crx";
}

// value (a date as text) in ISO form, or null when it is absent or no date.
function isoDate(value) {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

// The release page value names (relative to the source's url), or url itself
// when value is no https URL: the UI links to it.
function releasePage(value, url) {
  const page = typeof value === "string" ? URL.parse(value, url) : null;
  return page && page.protocol === "https:" ? page.href : url;
}

// The tag of the build a direct URL serves, from what identifies it: its ETag,
// else its Last-Modified date; "latest" when the server gives neither (a new
// build cannot be told then). Holds no digit: updateState would read digits
// as a version and order two ETags by them.
async function directTag(etag, modifiedAt) {
  const validator = etag ? `etag:${etag}` : modifiedAt && `last-modified:${modifiedAt}`;
  if (!validator) return "latest";
  const hex = await sha256Hex(new TextEncoder().encode(validator));
  return "build-" + hex.slice(0, 16).replace(/./g, (c) => "abcdefghijklmnop"[parseInt(c, 16)]);
}

// The digest a JSON answer announces (sha256: hex; digest: hex or
// "sha256:<hex>") as "sha256:<lowercase hex>", or null when it announces none.
// Anything else could not be verified and throws.
function announcedDigest(data, url) {
  const value = data.sha256 ?? data.digest ?? null;
  if (value === null) return null;
  const m = typeof value === "string" ? /^(?:sha256:)?([0-9a-f]{64})$/i.exec(value.trim()) : null;
  if (!m) throw answerError(`fetch custom JSON ${url}: the announced digest is not a SHA-256 in hex: ${JSON.stringify(value).slice(0, 200)}`, "CUSTOM_DIGEST_INVALID");
  return `sha256:${m[1].toLowerCase()}`;
}

export async function checkCustomSource(record, { fetchFn = fetchFrom } = {}) {
  const url = record.url;
  const isDirect = PACKAGE_RE.test(new URL(url).pathname);

  if (isDirect) {
    const res = await fetchFn(url, { method: "HEAD", credentials: "omit", cache: "no-store" });
    const etag = res.headers.get("etag")?.replace(/^W\//, "").replace(/^"|"$/g, "") || null;
    const size = Number(res.headers.get("content-length")) || null;
    const publishedAt = isoDate(res.headers.get("last-modified"));
    const name = packageFileName(url);
    return {
      releases: [{
        tag: await directTag(etag, publishedAt),
        name: record.name || name,
        prerelease: false,
        publishedAt,
        updatedAt: publishedAt,
        htmlUrl: url,
        notes: null,
        assets: [{ name, url, size, digest: null }],
      }],
    };
  }

  const res = await fetchFn(url, { credentials: "omit", cache: "no-store", headers: { Accept: "application/json" } });
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw Object.assign(new Error(`fetch custom JSON ${url}: invalid JSON (${e.message})`), { neededOrigins: [] });
  }
  if (!data || typeof data !== "object") {
    throw Object.assign(new Error(`fetch custom JSON ${url}: response is not a JSON object`), { neededOrigins: [] });
  }

  const version = (record.versionPath ? resolveJsonPath(data, record.versionPath) : null)
    ?? data.version ?? data.tag_name ?? data.tag;
  const downloadUrl = (record.urlPath ? resolveJsonPath(data, record.urlPath) : null)
    ?? data.url ?? data.download_url ?? data.browser_download_url ?? data.crx_url;

  if (typeof version !== "string" || !version.trim()) {
    throw Object.assign(new Error(`fetch custom JSON ${url}: missing version field`), { neededOrigins: [] });
  }
  if (typeof downloadUrl !== "string" || !downloadUrl.trim()) {
    throw Object.assign(new Error(`fetch custom JSON ${url}: missing download url field`), { neededOrigins: [] });
  }
  let dl;
  try {
    dl = new URL(downloadUrl, url);
  } catch {
    throw Object.assign(new Error(`fetch custom JSON ${url}: invalid download url "${downloadUrl}"`), { neededOrigins: [] });
  }
  if (dl.protocol !== "https:") {
    throw Object.assign(new Error(`fetch custom JSON ${url}: download url must use https`), { neededOrigins: [] });
  }

  const digest = announcedDigest(data, url);
  const publishedAt = isoDate(data.published_at) ?? isoDate(data.publishedAt);
  const assetName = typeof data.filename === "string" && /\.(crx|zip)$/i.test(data.filename)
    ? data.filename
    : packageFileName(dl.href);

  return {
    releases: [{
      tag: version.trim(),
      name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : version.trim(),
      prerelease: data.prerelease === true,
      publishedAt,
      updatedAt: publishedAt,
      htmlUrl: releasePage(data.html_url, url),
      notes: typeof data.notes === "string" ? data.notes.slice(0, 2000) : (typeof data.changelog === "string" ? data.changelog.slice(0, 2000) : null),
      assets: [{ name: assetName, url: dl.href, size: Number.isFinite(data.size) ? data.size : null, digest }],
    }],
  };
}
