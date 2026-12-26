// The shareable list (Files & settings > Share list): what another profile
// needs to track the same extensions, and nothing else. Unlike the backup
// (store.js makeBackup) it has no signing keys, no token, no installed
// state, no errors and no caches, so it can be given to anyone.
//   makeShareList: the list file of a profile's records (format in DESIGN.md)
//   parseShareList: that file, or plain text with one GitHub/GitLab/Codeberg/
//     store link, owner/repo or extension ID per line, as entries, each valid or not
//   planShareList: which parsed entries a profile would add, and why not the others
// Pure; the operations are in manager.js (exportList, previewList, addListEntry).

import { forgeLabel, isForgeSource, parseForgeInput } from "./forges.js";
import { parseRepo, validateTemplate } from "./releases.js";
import { EDGE_UPDATE_URL, parseSourceInput } from "./sources.js";
import { BACKUP_FORMAT, repoKey, sourceOf } from "./store.js";

export const LIST_FORMAT = "extainium-list";
export const LIST_VERSION = 1;
// More lines than anyone tracks; each entry costs a check when added.
export const LIST_MAX_ENTRIES = 500;
// Size limits of the input (both forms): the whole text, in UTF-16 code units
// (file.text()'s string; a file over LIST_MAX_BYTES is not read at all), and
// one plain-text line. 500 entries with an update URL of 2048 characters fit.
export const LIST_MAX_CHARS = 2 * 1024 * 1024;
export const LIST_MAX_BYTES = 4 * LIST_MAX_CHARS; // UTF-8 can take 4 bytes per code unit read
export const LIST_MAX_LINE = 2100;
// GitHub's own limits: an account name has at most 39 characters, a repository name 100.
export const GITHUB_OWNER_MAX = 39;
export const GITHUB_REPO_MAX = 100;
const ID_RE = /^[a-p]{32}$/;
const NAME_MAX = 200;
const URL_MAX = 2048;
const show = (v) => (JSON.stringify(v) ?? String(v)).slice(0, 80);

// The list entry of a record. Built field by field from what tracking needs,
// never by copying the record, so nothing else (keys, state) can get in.
// name: the name to show for it, or null.
function entryOf(record, name) {
  const source = sourceOf(record);
  if (source === "github") {
    return { source, owner: record.owner, repo: record.repo, template: record.template, includePrereleases: record.includePrereleases, name };
  }
  if (isForgeSource(source)) {
    return { source, host: record.host, path: record.path, template: record.template, includePrereleases: record.includePrereleases, name };
  }
  if (source === "customUrl") {
    return {
      source,
      url: record.url,
      mode: record.mode === "direct" ? "direct" : "json",
      ...(record.versionPath ? { versionPath: record.versionPath } : {}),
      ...(record.urlPath ? { urlPath: record.urlPath } : {}),
      name,
    };
  }
  if (source === "cws") return { source, id: record.id, name };
  return { source, id: record.id, updateUrl: record.updateUrl, name };
}

// True when the entry would carry one of secrets (non-empty texts: the
// GitHub token, signing keys), as written or percent-decoded in its update URL.
function carries(entry, secrets) {
  const texts = Object.values(entry).filter((v) => typeof v === "string");
  for (const field of [entry.updateUrl, entry.url]) {
    if (field) {
      try {
        texts.push(decodeURIComponent(field));
      } catch {
        // not decodable: the text as written is checked
      }
    }
  }
  return secrets.some((s) => texts.some((t) => t.includes(s)));
}

// key with every secret in it (in any case: record keys are lowercase)
// replaced by "…", so naming the record left out never shows the secret.
function redact(key, secrets) {
  let out = key;
  for (const x of secrets) {
    const lower = x.toLowerCase();
    for (let i = out.toLowerCase().indexOf(lower); i >= 0; i = out.toLowerCase().indexOf(lower)) out = out.slice(0, i) + "…" + out.slice(i + x.length);
  }
  return out;
}

// Strips embedded URL credentials (user:pass@) from a custom:<url> key so
// omitted[] never echoes credentials back to the UI or MCP callers.
function redactKeyCredentials(key) {
  if (typeof key !== "string" || !key.startsWith("custom:")) return key;
  const raw = key.slice("custom:".length);
  try {
    const u = new URL(raw);
    if (!u.username && !u.password) return key;
    u.username = "";
    u.password = "";
    return `custom:${u.href}`;
  } catch {
    return `custom:${raw.replace(/\/\/[^/@]*@/, "//…@")}`;
  }
}

// The list of records (store records of any source): { list, omitted }.
// nameOf(record): the name shown for it (a string) or null; secrets: texts
// that must never be in a list (the token, the signing keys); now: the export
// time. An entry that carries a secret, or credentials in its update URL (a
// record restored from a backup can have them), or that the import would
// refuse (checkListEntry), is left out: omitted lists [{ key, reason:
// "secret" | "credentials" | "invalid" }], never the value itself.
export function makeShareList(records, { nameOf = () => null, secrets = [], now = new Date() } = {}) {
  const hidden = secrets.filter((x) => typeof x === "string" && x.length);
  const entries = [];
  const omitted = [];
  for (const r of records) {
    const name = nameOf(r);
    const entry = entryOf(r, typeof name === "string" && name ? name.slice(0, NAME_MAX) : null);
    const key = repoKey(r);
    const safeKey = redact(redactKeyCredentials(key), hidden);
    if (carries(entry, hidden)) {
      omitted.push({ key: safeKey, reason: "secret" });
      continue;
    }
    if ((entry.updateUrl && hasCredentials(entry.updateUrl)) || (entry.url && hasCredentials(entry.url))) {
      omitted.push({ key: safeKey, reason: "credentials" });
      continue;
    }
    try {
      checkListEntry(entry);
    } catch {
      omitted.push({ key: safeKey, reason: "invalid" });
      continue;
    }
    entries.push(entry);
  }
  return { list: { format: LIST_FORMAT, version: LIST_VERSION, exportedAt: now.toISOString(), entries }, omitted };
}

// True when url has a user name or password (or does not parse).
function hasCredentials(url) {
  try {
    const u = new URL(url);
    return !!(u.username || u.password);
  } catch {
    return true;
  }
}

// Throws "import list: ..." when a file of size bytes is too big to read.
export function checkListFileSize(size) {
  if (size > LIST_MAX_BYTES) throw new Error(`import list: the file has ${size} bytes, more than ${LIST_MAX_BYTES}`);
}

// One entry of a list file, checked: the entry as entryOf makes it (unknown
// fields dropped), or throws naming the field and value.
export function checkListEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(`not an object: ${show(e)}`);
  if (e.name !== undefined && e.name !== null && !(typeof e.name === "string" && e.name.length <= NAME_MAX)) {
    throw new Error(`name is not null or a text of at most ${NAME_MAX} characters: ${show(e.name)}`);
  }
  const name = e.name || null;
  if (e.source === "github") {
    for (const [f, max] of [["owner", GITHUB_OWNER_MAX], ["repo", GITHUB_REPO_MAX]]) {
      if (typeof e[f] !== "string" || !/^[A-Za-z0-9_.-]+$/.test(e[f])) throw new Error(`${f} is not a GitHub name: ${show(e[f])}`);
      if (e[f].length > max) throw new Error(`${f} is longer than ${max} characters: ${show(e[f])}`);
    }
    const { owner, repo } = parseRepo(`${e.owner}/${e.repo}`);
    if (owner !== e.owner || repo !== e.repo) throw new Error(`not a GitHub repository: ${show(`${e.owner}/${e.repo}`)}`);
    return { source: "github", owner, repo, ...releaseSettings(e), name };
  }
  if (isForgeSource(e.source)) {
    // A project as the add field takes it (store.js parseForges does the same
    // for a backup): the link from host and path must name exactly that host
    // and path, so no user name, password, query, other scheme or page gets in.
    if (typeof e.host === "string" && typeof e.path === "string" && `https://${e.host}/${e.path}`.length > URL_MAX) {
      throw new Error(`host and path are longer than ${URL_MAX} characters: ${show(`${e.host}/${e.path}`)}`);
    }
    let parsed = null;
    try {
      parsed = typeof e.host === "string" && typeof e.path === "string" ? parseForgeInput(`${e.source}:https://${e.host}/${e.path}`) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.source !== e.source || parsed.host !== e.host || parsed.path !== e.path) {
      throw new Error(`host and path are not a ${e.source} project: ${show([e.host, e.path])}`);
    }
    return { source: e.source, host: e.host, path: e.path, ...releaseSettings(e), name };
  }
  if (e.source === "customUrl") {
    let u = null;
    try {
      u = typeof e.url === "string" && e.url.length <= URL_MAX ? new URL(e.url) : null;
    } catch {
      u = null;
    }
    if (!u || u.protocol !== "https:" || u.username || u.password) throw new Error(`url is not an https URL: ${show(e.url)}`);
    const mode = e.mode === "direct" ? "direct" : "json";
    return {
      source: "customUrl",
      url: u.href,
      mode,
      ...(typeof e.versionPath === "string" && e.versionPath.trim() ? { versionPath: e.versionPath.trim() } : {}),
      ...(typeof e.urlPath === "string" && e.urlPath.trim() ? { urlPath: e.urlPath.trim() } : {}),
      name,
    };
  }
  if (e.source !== "cws" && e.source !== "updateUrl") throw new Error(`source is not "github", "gitlab", "forgejo", "cws", "updateUrl" or "customUrl": ${show(e.source)}`);
  if (typeof e.id !== "string" || !ID_RE.test(e.id)) throw new Error(`id is not 32 letters a-p: ${show(e.id)}`);
  if (e.source === "cws") return { source: "cws", id: e.id, name };
  let u = null;
  try {
    u = typeof e.updateUrl === "string" && e.updateUrl.length <= URL_MAX ? new URL(e.updateUrl) : null;
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "https:" || u.username || u.password) throw new Error(`updateUrl is not an https URL: ${show(e.updateUrl)}`);
  return { source: "updateUrl", id: e.id, updateUrl: e.updateUrl, name };
}

// The template and pre-release setting of a GitHub or forge entry, checked.
function releaseSettings(e) {
  const template = e.template ?? null;
  if (template !== null) {
    if (typeof template !== "string") throw new Error(`template is not null or a text: ${show(template)}`);
    try {
      validateTemplate(template);
    } catch (err) {
      throw new Error(`template: ${err.message}`);
    }
  }
  // Omitted: off. Given: true or false, nothing else.
  const includePrereleases = e.includePrereleases === undefined ? false : e.includePrereleases;
  if (typeof includePrereleases !== "boolean") throw new Error(`includePrereleases is not true/false: ${show(includePrereleases)}`);
  return { template, includePrereleases };
}

// The entry of one line of a plain list (parseSourceInput's forms), checked
// as a file's entry is (checkListEntry: the same limits).
function lineEntry(line) {
  if (line.length > LIST_MAX_LINE) throw new Error(`longer than ${LIST_MAX_LINE} characters`);
  const parsed = parseSourceInput(line);
  if (parsed.source === "github") return checkListEntry({ source: "github", owner: parsed.owner, repo: parsed.repo, template: null, includePrereleases: false, name: null });
  if (isForgeSource(parsed.source)) return checkListEntry({ source: parsed.source, host: parsed.host, path: parsed.path, template: null, includePrereleases: false, name: null });
  if (parsed.source === "customUrl") return checkListEntry({ source: "customUrl", url: parsed.url, mode: parsed.mode, name: null });
  if (parsed.source === "cws") return checkListEntry({ source: "cws", id: parsed.id, name: null });
  return checkListEntry({ source: "updateUrl", id: parsed.id, updateUrl: parsed.updateUrl, name: null });
}

// What a list file's entry is shown as: owner/repo, host/path or the ID when
// they are texts, else the entry number. Never throws, whatever JSON the entry is.
function fileLabel(e, n) {
  const text = (v) => (typeof v === "string" ? v : "?");
  if (e && typeof e === "object" && !Array.isArray(e)) {
    if (e.source === "github" && (typeof e.owner === "string" || typeof e.repo === "string")) return `${text(e.owner)}/${text(e.repo)}`.slice(0, 80);
    if (isForgeSource(e.source) && (typeof e.host === "string" || typeof e.path === "string")) return `${text(e.host)}/${text(e.path)}`.slice(0, 80);
    if (e.source === "customUrl" && typeof e.url === "string") return e.url.slice(0, 80);
    if (typeof e.id === "string") return e.id.slice(0, 80);
  }
  return `Entry #${n}`;
}

// text: a list file (makeShareList, version 1) or plain text with one
// owner/repo, GitHub, GitLab or Codeberg link (or a prefixed self-hosted
// one), Chrome Web Store or Edge Add-ons link or extension ID per line
// (blank lines and lines starting with "#" are skipped).
// Returns [{ n, where, text, entry, error }], one per entry in order: n is
// the line (plain text) or entry number (file), where "line <n>" or "entry
// #<n>", text what it was written as,
// entry the checked entry (as makeShareList writes it) or null, error why
// it is not valid, or null. A problem of the whole text throws "import
// list: ...": not a list file, a backup, a newer version, more than
// LIST_MAX_CHARS characters or LIST_MAX_ENTRIES entries, or nothing in it.
// A line over LIST_MAX_LINE characters is an invalid entry.
export function parseShareList(text) {
  const raw = String(text);
  if (raw.length > LIST_MAX_CHARS) throw new Error(`import list: more than ${LIST_MAX_CHARS} characters (${raw.length})`);
  let items;
  if (raw.trimStart().startsWith("{")) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      throw new Error(`import list: not JSON (${e.message})`);
    }
    if (data && data.format === BACKUP_FORMAT) throw new Error("import list: this is a backup file; import it under Backup");
    if (!data || data.format !== LIST_FORMAT) throw new Error(`import list: not an ${LIST_FORMAT} file`);
    if (data.version !== LIST_VERSION) throw new Error(`import list: version ${show(data.version)} is not ${LIST_VERSION}; a newer Extainium made it`);
    if (!Array.isArray(data.entries)) throw new Error("import list: entries is not a list");
    if (data.entries.length > LIST_MAX_ENTRIES) throw new Error(`import list: more than ${LIST_MAX_ENTRIES} entries (${data.entries.length})`);
    items = data.entries.map((e, i) => {
      const label = fileLabel(e, i + 1);
      try {
        return { n: i + 1, where: `entry #${i + 1}`, text: label, entry: checkListEntry(e), error: null };
      } catch (err) {
        return { n: i + 1, where: `entry #${i + 1}`, text: label, entry: null, error: `entry #${i + 1}: ${err.message}` };
      }
    });
  } else {
    const lines = raw.split(/\r\n|\r|\n/).map((t, i) => ({ n: i + 1, text: t.trim() })).filter((l) => l.text && !l.text.startsWith("#"));
    if (lines.length > LIST_MAX_ENTRIES) throw new Error(`import list: more than ${LIST_MAX_ENTRIES} entries (${lines.length})`);
    items = lines.map(({ n, text: t }) => {
      try {
        return { n, where: `line ${n}`, text: t.slice(0, 200), entry: lineEntry(t), error: null };
      } catch (err) {
        return { n, where: `line ${n}`, text: t.slice(0, 200), entry: null, error: `line ${n}: ${err.message}` };
      }
    });
  }
  if (!items.length) throw new Error("import list: no entries");
  return items;
}

// The items of parseShareList with what adding them would do in a profile
// with records: { ...item, key, status, trackedAs }:
// - "add": not tracked; key is the record key it gets;
// - "tracked": a record of that key, or of that extension ID, exists
//   (trackedAs: its key);
// - "duplicate": an earlier entry of the list has that key or extension ID
//   (one record per extension ID: an Edge and a Chrome Web Store entry of one
//   ID are the same extension);
// - "invalid": entry is null (error says why); key null.
// A GitHub or forge entry's extension ID is known only once its file is
// linked: the add itself refuses it then.
export function planShareList(items, records) {
  const byKey = new Map(records.map((r) => [repoKey(r), r]));
  const byId = new Map(records.filter((r) => r.extensionId).map((r) => [r.extensionId, r]));
  const listed = new Set(); // keys and extension IDs of earlier entries
  return items.map((item) => {
    if (!item.entry) return { ...item, key: null, status: "invalid", trackedAs: null };
    const key = repoKey(item.entry);
    const id = item.entry.source === "cws" || item.entry.source === "updateUrl" ? item.entry.id : null;
    const tracked = byKey.get(key) || (id && byId.get(id));
    if (tracked) return { ...item, key, status: "tracked", trackedAs: repoKey(tracked) };
    if (listed.has(key) || (id && listed.has(id))) return { ...item, key, status: "duplicate", trackedAs: null };
    listed.add(key);
    if (id) listed.add(id);
    return { ...item, key, status: "add", trackedAs: null };
  });
}

// The words for an entry: its name (as the list gives it), with owner/repo,
// the project path or the ID after it, else that alone.
export function entryLabel(entry) {
  const what = entry.source === "github" ? `${entry.owner}/${entry.repo}`
    : isForgeSource(entry.source) ? entry.path
      : entry.source === "customUrl" ? entry.url : entry.id;
  return entry.name ? `${entry.name} (${what})` : what;
}

// The source an entry is tracked through, in words.
export function entrySourceLabel(entry) {
  if (entry.source === "github") return "GitHub";
  if (isForgeSource(entry.source)) return forgeLabel(entry);
  if (entry.source === "customUrl") return new URL(entry.url).hostname;
  if (entry.source === "cws") return "Chrome Web Store";
  if (entry.updateUrl === EDGE_UPDATE_URL) return "Microsoft Edge Add-ons";
  return new URL(entry.updateUrl).hostname;
}
