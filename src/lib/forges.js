// Release sources on GitLab (gitlab.com or a self-hosted GitLab) and on
// Forgejo / Gitea (codeberg.org or a self-hosted instance). Records of these
// sources behave like GitHub records (releases, file name template,
// pre-releases, asset choice, signing key for .zip assets); only the release
// list and the downloads come from another API, anonymously, through
// fetchFrom (net.js), so redirects and https are checked and the host
// permissions a record needs are named.
//   parseForgeInput: the forge links the add field accepts
//   forgeKey / forgeOrigins / forgeWebUrl / forgeLabel: a record's key,
//     host permissions, project page and source badge
//   fetchForgeReleases: the release list, in simplifyReleases' form
//   downloadForgeAsset: a release file

import { fetchFrom } from "./net.js";
import { releaseNotes } from "./releases.js";

// As sources.js originOf (not imported: sources.js imports this module).
const originOf = (url) => {
  const u = new URL(url);
  return `${u.protocol}//${u.hostname}/*`;
};

export const FORGE_SOURCES = ["gitlab", "forgejo"];
// Sources whose records follow releases (GitHub records have no source field).
export const isReleaseSource = (source) => source === undefined || source === "github" || source === "customUrl" || FORGE_SOURCES.includes(source);
export const isForgeSource = (source) => FORGE_SOURCES.includes(source);

// The instances known by host; any other needs the "gitlab:" or "forgejo:" prefix.
// Maps, so a host such as "constructor" finds nothing inherited.
export const KNOWN_FORGES = new Map([["gitlab.com", "gitlab"], ["codeberg.org", "forgejo"]]);
const LABELS = new Map([["gitlab.com", "GitLab"], ["codeberg.org", "Codeberg"]]);

// GitLab: a top group, at most 20 nested subgroups (Namespace
// NUMBER_OF_ANCESTORS_ALLOWED = 20; project namespaces are exempt) and the
// project: 22 segments (gitlab-foss lib/gitlab/path_regex.rb
// FULL_NAMESPACE_FORMAT_REGEX "(NS/){,20}NS" plus the project).
export const GITLAB_MAX_DEPTH = 22;
// Path segments as the forges allow them (gitlab-foss path_regex.rb,
// forgejo models/repo/repo.go IsUsableRepoName and modules/validation
// username patterns), ASCII only, at most 255 characters; "." and ".." are
// never a segment (no path traversal in the links built from them):
// - GitLab group: starts with a letter, digit, "_" or "." (older paths), does not end in ".";
// - GitLab project: the same, and may end in ".";
// - Forgejo owner: starts with a letter or digit;
// - Forgejo repository: any of letters, digits, "_", "-", "." (also first),
//   but not "-" alone.
// Neither forge allows a name ending in ".git" or ".atom" (the add field
// strips a trailing ".git" first, as a clone link has one).
const SEGMENT_RULES = {
  gitlab: { group: /^[A-Za-z0-9_.][A-Za-z0-9_.-]*(?<!\.)$/, project: /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/ },
  forgejo: { group: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/, project: /^[A-Za-z0-9_.-]+$/ },
};
const validSegment = (source, s, last) => s.length <= 255 && s !== "." && s !== ".." && s !== "-"
  && !/\.(?:git|atom)$/i.test(s) && SEGMENT_RULES[source][last ? "project" : "group"].test(s);
// A host name label (LDH, as the URL parser gives it: lowercase, IDNs as xn--).
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
// True for a URL host that names one machine: a DNS name or IPv4 address
// whose labels are all non-empty LDH labels, or an IPv6 address. No
// wildcard ("*", "*.example.org"), which would become a host permission for
// many sites, and no empty label.
const realHost = (hostname) => /^\[[0-9a-f:.]+\]$/.test(hostname)
  || (hostname.length <= 253 && hostname.split(".").every((l) => LABEL.test(l)));
// First path segments that are the instance's own pages, never a namespace.
const RESERVED = {
  gitlab: new Set(["-", "api", "admin", "dashboard", "explore", "groups", "help", "projects", "search", "users", "uploads", "assets", "oauth"]),
  forgejo: new Set(["-", "api", "admin", "assets", "attachments", "avatars", "explore", "notifications", "org", "repo", "user", "login"]),
};

const fail = (raw, why) => new Error(`parse source: ${why}: "${raw}"`);

// The forge project a link names, or null when raw is not a forge link:
//   https://gitlab.com/<group>[/<subgroup>...]/<project>[/-/...]
//   https://codeberg.org/<owner>/<repo>[/...]
//   gitlab:<https URL or host/path> and forgejo:<https URL or host/path> for
//   a self-hosted instance (https only).
// Returns { source: "gitlab" | "forgejo", host (lowercase, with a port when
// given), path (as written, ".git" removed) }. Throws "parse source: ..."
// for a forge link that names no project, or a prefixed link that is not https.
export function parseForgeInput(text) {
  const raw = String(text).trim();
  const prefixed = /^(gitlab|forgejo):(?!\/\/)/i.exec(raw);
  let rest = prefixed ? raw.slice(prefixed[0].length) : raw;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (prefixed && scheme && scheme[1].toLowerCase() !== "https") throw fail(raw, "a self-hosted forge must be reached over https");
  let url;
  try {
    url = new URL(scheme ? rest : "https://" + rest);
  } catch {
    if (prefixed) throw fail(raw, "not a link to a project");
    return null;
  }
  if (!prefixed && !/^https?:$/.test(url.protocol)) return null;
  // A known instance also under www.; a prefixed one keeps its host as given.
  const host = prefixed ? url.host.toLowerCase() : url.host.toLowerCase().replace(/^www\./, "");
  const source = prefixed ? prefixed[1].toLowerCase() : KNOWN_FORGES.get(host);
  if (!source) return null;
  if (!realHost(url.hostname)) throw fail(raw, "the host is not a host name or IP address");
  if (url.username || url.password) throw fail(raw, "a link with a user name or password");
  let parts = url.pathname.split("/").filter(Boolean);
  if (source === "gitlab") {
    const dash = parts.indexOf("-");
    if (dash >= 0) parts = parts.slice(0, dash);
  } else {
    parts = parts.slice(0, 2);
  }
  if (parts.length) parts[parts.length - 1] = parts.at(-1).replace(/\.git$/i, "");
  if (parts.length < 2) throw fail(raw, `no project path in the ${source === "gitlab" ? "GitLab" : "Forgejo"} link`);
  if (source === "gitlab" && parts.length > GITLAB_MAX_DEPTH) throw fail(raw, `more than ${GITLAB_MAX_DEPTH} path levels in the GitLab link`);
  if (RESERVED[source].has(parts[0].toLowerCase())) throw fail(raw, `${parts[0]} is a page of ${host}, not a project`);
  parts.forEach((p, i) => {
    if (!validSegment(source, p, i === parts.length - 1)) throw fail(raw, `${JSON.stringify(p)} is not a project or group name`);
  });
  return { source, host, path: parts.join("/") };
}

// The record key: "gitlab:<host>/<path>" or "forgejo:<host>/<owner>/<repo>",
// lowercase. GitHub keys hold no ":", and "cws:" / "url:" are other prefixes.
export const forgeKey = (r) => `${r.source}:${r.host}/${r.path}`.toLowerCase();

// The forge source of a record key, or null: { source, host, path (lowercase) }.
export function parseForgeKey(key) {
  const m = /^(gitlab|forgejo):([^/]+)\/(.+)$/.exec(key);
  if (!m) return null;
  let parsed;
  try {
    parsed = parseForgeInput(`${m[1]}:https://${m[2]}/${m[3]}`);
  } catch {
    return null;
  }
  return parsed && forgeKey(parsed) === key ? { source: parsed.source, host: parsed.host, path: parsed.path } : null;
}

const base = (r) => `https://${r.host}`;
// The project page.
export const forgeWebUrl = (r) => `${base(r)}/${r.path}`;
// The source badge: "GitLab", "Codeberg", or a self-hosted instance's host.
export const forgeLabel = (r) => LABELS.get(r.host) || r.host;
// The project's name: its last path segment.
export const forgeName = (r) => r.path.split("/").at(-1);
// The host permissions of the forge's API and of its release pages.
export const forgeOrigins = (r) => [originOf(base(r) + "/")];

// The API URL of the first page of releases, newest first.
function releasesUrl(r) {
  if (r.source === "gitlab") return `${base(r)}/api/v4/projects/${encodeURIComponent(r.path)}/releases?per_page=30`;
  const [owner, repo] = r.path.split("/");
  return `${base(r)}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?limit=30`;
}

export class ForgeRateLimitError extends Error {}

// The URL of a release file or page: an absolute http(s) URL with a host, as
// the URL parser writes it, or null (a forge may answer anything).
function webUrl(v) {
  if (typeof v !== "string" || v.length > 2048) return null;
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) && u.hostname && realHost(u.hostname) && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
const isHttps = (url) => { const u = webUrl(url); return !!u && u.startsWith("https:"); };
// A release page on the instance itself, else null.
const pageUrl = (r, v) => { const u = webUrl(v); return u && new URL(u).origin === new URL(base(r)).origin ? u : null; };

// When an exhausted rate limit is reset, from the answer's headers: Retry-After
// (seconds; GitLab, Forgejo), else GitLab's RateLimit-Reset (epoch seconds).
function resetTime(headers, now) {
  const after = headers && headers.get("retry-after");
  if (after && /^\d+$/.test(after.trim())) return new Date(now + Number(after) * 1000);
  const reset = headers && headers.get("ratelimit-reset");
  if (reset && /^\d+$/.test(reset.trim())) return new Date(Number(reset) * 1000);
  return null;
}

// The headers that send token, the access token of the instance r ({ source,
// host }), with a request of url: none unless url is on the instance's exact
// origin (https, host and port), as a release may name files anywhere.
function forgeAuthHeaders({ source, host }, url, token) {
  if (!token || new URL(url).origin !== new URL(base({ host })).origin) return {};
  return source === "gitlab" ? { "PRIVATE-TOKEN": token } : { Authorization: `token ${token}` };
}

// fetchFrom for an API request: HTTP 429 (both forges' answer to an
// exhausted anonymous limit) is a ForgeRateLimitError naming when it resets.
async function apiGet(r, url, what, token = "") {
  try {
    return await fetchFrom(url, {
      credentials: "omit",
      cache: "no-store",
      headers: { Accept: "application/json", ...forgeAuthHeaders(r, url, token) },
    });
  } catch (e) {
    if (e.status === 429) {
      const at = resetTime(e.headers, Date.now());
      throw Object.assign(new ForgeRateLimitError(`fetch ${what}: ${r.host} API rate limit exceeded${at ? ` until ${at.toLocaleTimeString()}` : ""}`), { neededOrigins: [] });
    }
    throw Object.assign(new Error(`fetch ${what}: ${e.message}`), { neededOrigins: e.neededOrigins || [] });
  }
}

// The rel="next" URL of a Link header, or null. Only an API URL of the same
// instance is followed.
function nextLink(r, res, what) {
  const link = res.headers.get("link");
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/^\s*<([^>]*)>\s*;\s*rel="next"\s*$/);
    if (!m) continue;
    const prefix = `${base(r)}/api/${r.source === "gitlab" ? "v4/projects/" : "v1/repos/"}`;
    if (!m[1].startsWith(prefix)) throw new Error(`fetch ${what}: next page link leaves ${prefix}: ${m[1]}`);
    return m[1];
  }
  return null;
}

// The decoded file name of an absolute URL's path, or null when the path ends
// in "/". Throws (error.code "FILE_NAME_ENCODING") when its percent-encoding is
// not UTF-8 text.
export function urlFileName(url) {
  const name = new URL(url).pathname.split("/").at(-1);
  try {
    return decodeURIComponent(name) || null;
  } catch (e) {
    throw Object.assign(new Error(`read file name of ${url}: ${e.message}`), { code: "FILE_NAME_ENCODING" });
  }
}

// urlFileName of a GitLab link's URL (any text), or null when it gives none:
// the link's own name, or its URL as written, then names the file.
function fileNameOf(url) {
  if (!URL.canParse(url)) return null;
  try {
    return urlFileName(url);
  } catch (e) {
    if (e.code !== "FILE_NAME_ENCODING") throw e;
    return null;
  }
}

const isPackageName = (name) => /\.(crx|zip)$/i.test(name || "");
const text = (v) => (typeof v === "string" ? v : null);

// A GitLab release in simplifyReleases' form. GitLab has no pre-release flag:
// an upcoming release (released_at in the future) counts as one. Its files are
// the release's asset links (GitLab's generated source archives are not
// files of the release); a link's name is its file name unless it does not
// end in .crx or .zip and the link's URL does: then the URL's file name, as
// installing tells a CRX from a zip by the name. No size or digest is known.
// notes: releaseNotes of the description (Markdown, kept as plain text).
function gitlabRelease(r, rel) {
  const links = (rel.assets && Array.isArray(rel.assets.links)) ? rel.assets.links : [];
  return {
    tag: rel.tag_name,
    name: text(rel.name) || rel.tag_name,
    prerelease: rel.upcoming_release === true,
    publishedAt: text(rel.released_at) || text(rel.created_at),
    updatedAt: null,
    htmlUrl: pageUrl(r, rel._links && rel._links.self) || `${forgeWebUrl(r)}/-/releases/${encodeURIComponent(rel.tag_name)}`,
    notes: releaseNotes(rel.description),
    // A link whose URL is not an absolute http(s) URL is no file Extainium can fetch: left out.
    assets: links.filter((l) => l && webUrl(l.url)).map((l) => {
      const fromUrl = [l.direct_asset_url, l.url].map((u) => (typeof u === "string" ? fileNameOf(u) : null)).find(isPackageName);
      const name = typeof l.name === "string" && l.name ? l.name : fileNameOf(l.url) || l.url;
      return { name: !isPackageName(name) && fromUrl ? fromUrl : name, url: webUrl(l.url), size: null, digest: null };
    }),
  };
}

// A Forgejo / Gitea release in simplifyReleases' form (no digest is published);
// notes: releaseNotes of the body.
function forgejoRelease(r, rel) {
  return {
    tag: rel.tag_name,
    name: text(rel.name) || rel.tag_name,
    prerelease: rel.prerelease === true,
    publishedAt: text(rel.published_at) || text(rel.created_at),
    updatedAt: null,
    htmlUrl: pageUrl(r, rel.html_url) || `${forgeWebUrl(r)}/releases/tag/${encodeURIComponent(rel.tag_name)}`,
    notes: releaseNotes(rel.body),
    assets: (Array.isArray(rel.assets) ? rel.assets : []).filter((a) => a && typeof a.name === "string" && webUrl(a.browser_download_url))
      .map((a) => ({ name: a.name, url: webUrl(a.browser_download_url), size: Number.isFinite(a.size) ? a.size : null, digest: null })),
  };
}

// The releases of one API answer (a JSON list), drafts dropped. Throws
// "fetch <what>: ..." for an answer of another shape.
export function simplifyForgeReleases(r, json, what = `${forgeKey(r)} releases`) {
  if (!Array.isArray(json)) throw new Error(`fetch ${what}: the answer is not a list of releases`);
  return json.filter((rel) => !(rel && rel.draft === true)).map((rel, i) => {
    if (!rel || typeof rel.tag_name !== "string" || !rel.tag_name) throw new Error(`fetch ${what}: release #${i + 1} has no tag`);
    return r.source === "gitlab" ? gitlabRelease(r, rel) : forgejoRelease(r, rel);
  });
}

// Reads release pages of forge record r ({ source, host, path }) newest first,
// following Link rel="next" until enough(releasesSoFar) holds or maxPages
// were read. Every error carries neededOrigins (net.js fetchFrom's; [] once
// the server answered). Returns { pages: [{ url, next, releases }], releases (all pages) }.
export async function fetchForgeReleases(r, { enough = () => true, maxPages = 5, token = "" } = {}) {
  const what = `${forgeKey(r)} releases`;
  let url = releasesUrl(r);
  const pages = [];
  for (let i = 0; url && i < maxPages; i++) {
    const res = await apiGet(r, url, what, token);
    let page;
    try {
      let json;
      try {
        json = await res.json();
      } catch (e) {
        throw new Error(`fetch ${what}: the answer is not JSON (${e.message})`);
      }
      page = { url, next: nextLink(r, res, what), releases: simplifyForgeReleases(r, json, what) };
    } catch (e) {
      throw Object.assign(e, { neededOrigins: [] }); // the server answered
    }
    pages.push(page);
    if (enough(pages.flatMap((p) => p.releases))) break;
    url = page.next;
  }
  return { pages, releases: pages.flatMap((p) => p.releases) };
}

// Downloads a release file (asset: { name, url }) through fetchFrom; head:
// only the first 64 KiB, enough for a CRX header (a server that ignores the
// Range header sends it all). token: the access token of the instance source
// and host name, sent only to that instance (forgeAuthHeaders). Errors read
// "download <name>: ..." and carry neededOrigins.
export async function downloadForgeAsset(asset, { head = false, token = "", source = "", host = "" } = {}) {
  const what = `download ${asset.name}`;
  if (!isHttps(asset.url)) throw Object.assign(new Error(`${what}: not an https URL: ${asset.url}`), { neededOrigins: [] });
  try {
    const headers = {
      ...(head ? { Range: "bytes=0-65535" } : {}),
      ...forgeAuthHeaders({ source, host }, asset.url, token),
    };
    // A custom URL may serve a different build at the same address.
    const init = Object.keys(headers).length ? { headers } : {};
    if (source === "customUrl") init.cache = "no-store";
    const res = await fetchFrom(asset.url, init);
    return new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    throw Object.assign(new Error(`${what}: ${e.message}`), { neededOrigins: e.neededOrigins || [] });
  }
}

// The host permission a release file's URL needs, or null for one that is not https.
// Never throws: a release cache from before this check may hold any text.
export const assetOrigin = (asset) => (asset && isHttps(asset.url) ? originOf(asset.url) : null);
