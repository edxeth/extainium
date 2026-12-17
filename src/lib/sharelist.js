// The shareable list (Files & settings > Share list): what another profile
// needs to track the same extensions, and nothing else. Unlike the backup
// (store.js makeBackup) it has no signing keys, no token, no installed
// state, no errors and no caches, so it can be given to anyone.
//   makeShareList: the list file of a profile's records (format in DESIGN.md)
//   parseShareList: that file, or plain text with one GitHub/store link,
//     owner/repo or extension ID per line, as entries, each valid or not
//   planShareList: which parsed entries a profile would add, and why not the others
// Pure; the operations are in manager.js (exportList, previewList, addListEntry).

import { parseRepo, validateTemplate } from "./releases.js";
import { EDGE_UPDATE_URL, parseSourceInput } from "./sources.js";
import { BACKUP_FORMAT, repoKey, sourceOf } from "./store.js";

export const LIST_FORMAT = "extainium-list";
export const LIST_VERSION = 1;
// More lines than anyone tracks; each entry costs a check when added.
export const LIST_MAX_ENTRIES = 500;
const ID_RE = /^[a-p]{32}$/;
const NAME_MAX = 200;
const show = (v) => (JSON.stringify(v) ?? String(v)).slice(0, 80);

// The list entry of a record. Built field by field from what tracking needs,
// never by copying the record, so nothing else (keys, state) can get in.
// name: the name to show for it, or null.
function entryOf(record, name) {
  const source = sourceOf(record);
  if (source === "github") {
    return { source, owner: record.owner, repo: record.repo, template: record.template, includePrereleases: record.includePrereleases, name };
  }
  if (source === "cws") return { source, id: record.id, name };
  return { source, id: record.id, updateUrl: record.updateUrl, name };
}

// The list file of records (store records of any source); nameOf(record): the
// name shown for it (a string) or null. now: the export time.
export function makeShareList(records, nameOf = () => null, now = new Date()) {
  return {
    format: LIST_FORMAT,
    version: LIST_VERSION,
    exportedAt: now.toISOString(),
    entries: records.map((r) => {
      const name = nameOf(r);
      return entryOf(r, typeof name === "string" && name ? name.slice(0, NAME_MAX) : null);
    }),
  };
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
    for (const f of ["owner", "repo"]) {
      if (typeof e[f] !== "string" || !/^[A-Za-z0-9_.-]+$/.test(e[f])) throw new Error(`${f} is not a GitHub name: ${show(e[f])}`);
    }
    const { owner, repo } = parseRepo(`${e.owner}/${e.repo}`);
    if (owner !== e.owner || repo !== e.repo) throw new Error(`not a GitHub repository: ${show(`${e.owner}/${e.repo}`)}`);
    const template = e.template ?? null;
    if (template !== null) {
      if (typeof template !== "string") throw new Error(`template is not null or a text: ${show(template)}`);
      try {
        validateTemplate(template);
      } catch (err) {
        throw new Error(`template: ${err.message}`);
      }
    }
    const includePrereleases = e.includePrereleases ?? false;
    if (typeof includePrereleases !== "boolean") throw new Error(`includePrereleases is not true/false: ${show(includePrereleases)}`);
    return { source: "github", owner, repo, template, includePrereleases, name };
  }
  if (e.source !== "cws" && e.source !== "updateUrl") throw new Error(`source is not "github", "cws" or "updateUrl": ${show(e.source)}`);
  if (typeof e.id !== "string" || !ID_RE.test(e.id)) throw new Error(`id is not 32 letters a-p: ${show(e.id)}`);
  if (e.source === "cws") return { source: "cws", id: e.id, name };
  let u = null;
  try {
    u = typeof e.updateUrl === "string" && e.updateUrl.length <= 2048 ? new URL(e.updateUrl) : null;
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "https:" || u.username || u.password) throw new Error(`updateUrl is not an https URL: ${show(e.updateUrl)}`);
  return { source: "updateUrl", id: e.id, updateUrl: e.updateUrl, name };
}

// The entry of one line of a plain list (parseSourceInput's forms).
function lineEntry(line) {
  const parsed = parseSourceInput(line);
  if (parsed.source === "github") return { source: "github", owner: parsed.owner, repo: parsed.repo, template: null, includePrereleases: false, name: null };
  if (parsed.source === "cws") return { source: "cws", id: parsed.id, name: null };
  return { source: "updateUrl", id: parsed.id, updateUrl: parsed.updateUrl, name: null };
}

// text: a list file (makeShareList, version 1) or plain text with one
// owner/repo, GitHub link, Chrome Web Store or Edge Add-ons link or extension
// ID per line (blank lines and lines starting with "#" are skipped).
// Returns [{ n, where, text, entry, error }], one per entry in order: n is
// the line (plain text) or entry number (file), where "line <n>" or "entry
// #<n>", text what it was written as,
// entry the checked entry (as makeShareList writes it) or null, error why
// it is not valid, or null. A problem of the whole text throws "import
// list: ...": not a list file, a backup, a newer version, more than
// LIST_MAX_ENTRIES entries, or nothing in it.
export function parseShareList(text) {
  const raw = String(text);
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
      const label = e && typeof e === "object"
        ? (e.source === "github" ? `${e.owner}/${e.repo}` : String(e.id)).slice(0, 80)
        : show(e);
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
// A GitHub entry's extension ID is known only once its file is linked: the
// add itself refuses it then.
export function planShareList(items, records) {
  const byKey = new Map(records.map((r) => [repoKey(r), r]));
  const byId = new Map(records.filter((r) => r.extensionId).map((r) => [r.extensionId, r]));
  const listed = new Set(); // keys and extension IDs of earlier entries
  return items.map((item) => {
    if (!item.entry) return { ...item, key: null, status: "invalid", trackedAs: null };
    const key = repoKey(item.entry);
    const id = item.entry.source === "github" ? null : item.entry.id;
    const tracked = byKey.get(key) || (id && byId.get(id));
    if (tracked) return { ...item, key, status: "tracked", trackedAs: repoKey(tracked) };
    if (listed.has(key) || (id && listed.has(id))) return { ...item, key, status: "duplicate", trackedAs: null };
    listed.add(key);
    if (id) listed.add(id);
    return { ...item, key, status: "add", trackedAs: null };
  });
}

// The words for an entry: its name or owner/repo, the ID when it has a name.
export function entryLabel(entry) {
  if (entry.source === "github") return `${entry.owner}/${entry.repo}`;
  return entry.name ? `${entry.name} (${entry.id})` : entry.id;
}

// The source an entry is tracked through, in words.
export function entrySourceLabel(entry) {
  if (entry.source === "github") return "GitHub";
  if (entry.source === "cws") return "Chrome Web Store";
  if (entry.updateUrl === EDGE_UPDATE_URL) return "Microsoft Edge Add-ons";
  return new URL(entry.updateUrl).hostname;
}
