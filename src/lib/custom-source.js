// Custom direct-URL / JSON release source ("custom:<https-url>").
// Supports either:
//   - A JSON endpoint returning { version|tag_name, url|download_url|browser_download_url, sha256? }
//     (or custom dot-paths via versionPath / urlPath), or
//   - A direct .crx / .zip URL whose updates are detected via ETag / Last-Modified.

import { fetchFrom } from "./net.js";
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

function fileNameFromUrl(url, fallback = "extension.crx") {
  try {
    const seg = decodeURIComponent(new URL(url).pathname.split("/").at(-1) || "");
    if (/\.(crx|zip)$/i.test(seg)) return seg;
  } catch {}
  return fallback;
}

export async function checkCustomSource(record, { fetchFn = fetchFrom } = {}) {
  const url = record.url;
  const isDirect = PACKAGE_RE.test(new URL(url).pathname);

  if (isDirect) {
    const res = await fetchFn(url, { method: "HEAD", credentials: "omit", cache: "no-store" });
    const etag = res.headers.get("etag")?.replace(/^W\//, "").replace(/^"|"$/g, "") || null;
    const lastMod = res.headers.get("last-modified") || null;
    const validLastMod = lastMod && Number.isFinite(Date.parse(lastMod));
    const size = Number(res.headers.get("content-length")) || null;
    const tag = etag || (validLastMod ? new Date(lastMod).toISOString() : "latest");
    const publishedAt = validLastMod
      ? new Date(lastMod).toISOString()
      : new Date().toISOString();
    const name = fileNameFromUrl(url);
    return {
      releases: [{
        tag,
        name: record.name || name,
        prerelease: false,
        publishedAt,
        updatedAt: publishedAt,
        htmlUrl: url,
        notes: null,
        assets: [{ name, url, size, digest: etag ? `etag:${etag}` : null }],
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
  if (dl.username || dl.password) {
    throw Object.assign(new Error(`fetch custom JSON ${url}: download url must not include credentials`), { neededOrigins: [] });
  }

  const rawDigest = typeof data.sha256 === "string" ? data.sha256.trim()
    : (typeof data.digest === "string" ? data.digest.trim() : null);
  const digest = rawDigest
    ? (rawDigest.toLowerCase().startsWith("sha256:") ? rawDigest.toLowerCase() : `sha256:${rawDigest.toLowerCase()}`)
    : null;
  const rawPublishedAt = typeof data.published_at === "string" ? data.published_at
    : (typeof data.publishedAt === "string" ? data.publishedAt : null);
  const publishedAt = rawPublishedAt && Number.isFinite(Date.parse(rawPublishedAt))
    ? new Date(rawPublishedAt).toISOString()
    : new Date().toISOString();
  let htmlUrl = url;
  if (typeof data.html_url === "string" && data.html_url.trim()) {
    try {
      const hu = new URL(data.html_url.trim(), url);
      if (/^https?:$/.test(hu.protocol) && !hu.username && !hu.password) htmlUrl = hu.href;
    } catch {}
  }
  const assetName = typeof data.filename === "string" && /\.(crx|zip)$/i.test(data.filename)
    ? data.filename
    : fileNameFromUrl(dl.href);

  return {
    releases: [{
      tag: version.trim(),
      name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : version.trim(),
      prerelease: data.prerelease === true,
      publishedAt,
      updatedAt: publishedAt,
      htmlUrl,
      notes: typeof data.notes === "string" ? data.notes.slice(0, 2000) : (typeof data.changelog === "string" ? data.changelog.slice(0, 2000) : null),
      assets: [{ name: assetName, url: dl.href, size: Number.isFinite(data.size) ? data.size : null, digest }],
    }],
  };
}
