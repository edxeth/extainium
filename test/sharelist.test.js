// The shareable list (src/lib/sharelist.js): the list file holds only what
// tracking needs (format in DESIGN.md "Shareable list"), and the import reads
// that file or plain text with one link, owner/repo or ID per line.
// Expected values come from the format in DESIGN.md and the add field's
// documented inputs (README "Use"), not from the module's own output.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  GITHUB_OWNER_MAX, GITHUB_REPO_MAX, LIST_FORMAT, LIST_MAX_BYTES, LIST_MAX_CHARS, LIST_MAX_ENTRIES, LIST_MAX_LINE, checkListEntry,
  checkListFileSize, entryLabel, makeShareList, parseShareList, planShareList,
} from "../src/lib/sharelist.js";
import { EDGE_UPDATE_URL } from "../src/lib/sources.js";
import { newRecord, newSourceRecord } from "../src/lib/store.js";

const idArb = fc.array(fc.constantFrom(..."abcdefghijklmnop"), { minLength: 32, maxLength: 32 }).map((a) => a.join(""));
const nameArb = fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,19}$/).filter((s) => !/\.git$/i.test(s));
const templateArb = fc.option(fc.constantFrom("ext-{version}.crx", "uBlock0_{version}.chromium.zip", "*-{version}-*.crx", "plain.zip"), { nil: null });
const updateUrlArb = fc.oneof(
  fc.constant(EDGE_UPDATE_URL),
  fc.tuple(fc.stringMatching(/^[a-z]{1,10}$/), fc.stringMatching(/^[a-z0-9/]{0,20}$/)).map(([h, p]) => `https://${h}.example/${p}update.xml`),
);
// Key material and other private state in the forms a record or the profile
// could hold it; the marker has a space, which no list field can contain.
const secretArb = fc.base64String({ minLength: 8, maxLength: 40 }).map((b) => `secret ${b}`);
const extrasArb = fc.record({
  keyPkcs8: secretArb, key: secretArb, fileKeys: fc.dictionary(idArb, secretArb, { maxKeys: 2 }),
  githubToken: secretArb, error: secretArb, installed: fc.record({ tag: secretArb, digest: fc.constant(null), version: secretArb }),
  releases: fc.array(fc.record({ tag: secretArb }), { maxLength: 2 }), latest: fc.record({ codebase: secretArb }),
  redirectOrigins: fc.array(secretArb, { maxLength: 2 }), pages: fc.constant([]), feed: fc.record({ newest: secretArb }),
  // Update control (hold.js): never in a list.
  paused: fc.oneof(fc.boolean(), secretArb), latestSeen: fc.record({ version: secretArb, at: fc.nat() }),
  latestNotes: fc.record({ tag: secretArb, text: secretArb }), minReleaseAgeDays: secretArb,
}, { requiredKeys: [] });
const githubRecordArb = fc.record({ owner: nameArb, repo: nameArb, template: templateArb, includePrereleases: fc.boolean(), extensionId: fc.option(idArb, { nil: null }) })
  .map(({ owner, repo, ...rest }) => ({ ...newRecord(owner, repo), ...rest }));
const sourceRecordArb = fc.oneof(
  fc.record({ id: idArb, name: fc.option(fc.string({ maxLength: 30 }), { nil: null }) }).map(({ id, name }) => newSourceRecord("cws", id, { name })),
  fc.record({ id: idArb, updateUrl: updateUrlArb, name: fc.option(fc.string({ maxLength: 30 }), { nil: null }) })
    .map(({ id, updateUrl, name }) => newSourceRecord("updateUrl", id, { updateUrl, name })),
);
const recordsArb = fc.array(fc.tuple(fc.oneof(githubRecordArb, sourceRecordArb), extrasArb).map(([r, x]) => ({ ...r, ...x })), { maxLength: 8 });

// The entry DESIGN.md's format gives a record (the oracle of the round trip).
const formatEntry = (r, name) => (r.source === "cws" ? { source: "cws", id: r.id, name }
  : r.source === "updateUrl" ? { source: "updateUrl", id: r.id, updateUrl: r.updateUrl, name }
    : { source: "github", owner: r.owner, repo: r.repo, template: r.template, includePrereleases: r.includePrereleases, name });
const ALLOWED = { github: ["source", "owner", "repo", "template", "includePrereleases", "name"], cws: ["source", "id", "name"], updateUrl: ["source", "id", "updateUrl", "name"] };

// Requirement: a list never contains signing keys, tokens, installed state, errors or caches, whatever a record holds.
test("a list made of records holding keys, tokens and state contains none of them, only the format's fields", () => {
  fc.assert(fc.property(recordsArb, (records) => {
    const { list, omitted } = makeShareList(records);
    assert.deepEqual(omitted, []);
    const text = JSON.stringify(list);
    assert.ok(!text.includes("secret "), text);
    assert.deepEqual(Object.keys(list).sort(), ["entries", "exportedAt", "format", "version"]);
    for (const e of list.entries) assert.deepEqual(Object.keys(e).sort(), [...ALLOWED[e.source]].sort());
  }));
});

// Round trip: an exported list reads back as the same sources, templates, pre-release settings and names, in order.
test("a list file reads back as the entries of its records", () => {
  const names = fc.option(fc.string({ minLength: 1, maxLength: 60 }), { nil: null });
  fc.assert(fc.property(recordsArb, fc.array(names, { minLength: 8, maxLength: 8 }), (records, picked) => {
    if (!records.length) return; // nothing to read: parseShareList refuses an empty list (tested below)
    const nameOf = (r) => picked[records.indexOf(r)];
    const items = parseShareList(JSON.stringify(makeShareList(records, { nameOf }).list));
    assert.deepEqual(items.map((i) => i.error), records.map(() => null));
    assert.deepEqual(items.map((i) => i.entry), records.map((r, i) => formatEntry(r, picked[i])));
    assert.deepEqual(items.map((i) => i.n), records.map((_, i) => i + 1));
  }));
});

// Requirement: plain text with one GitHub/store link, owner/repo or extension ID per line.
test("plain text lines in every add-field form read as entries, skipping blank and # lines", () => {
  const line = fc.oneof(
    fc.tuple(nameArb, nameArb, fc.constantFrom("", "https://github.com/", "github.com/", "https://www.github.com/"), fc.constantFrom("", "/releases", "/releases/tag/v1", ".git"))
      .map(([o, r, pre, post]) => ({ text: pre ? `${pre}${o}/${r}${post}` : `${o}/${r}`, entry: { source: "github", owner: o, repo: r, template: null, includePrereleases: false, name: null } })),
    fc.tuple(idArb, fc.constantFrom("", "https://chromewebstore.google.com/detail/some-name/", "https://chrome.google.com/webstore/detail/"), fc.boolean())
      .map(([id, pre, upper]) => ({ text: `${pre}${upper ? id.toUpperCase() : id}`, entry: { source: "cws", id, name: null } })),
    idArb.map((id) => ({ text: `https://microsoftedge.microsoft.com/addons/detail/name/${id}`, entry: { source: "updateUrl", id, updateUrl: EDGE_UPDATE_URL, name: null } })),
  );
  const filler = fc.constantFrom("", "   ", "# a comment", "  # indented comment");
  fc.assert(fc.property(fc.array(fc.tuple(fc.array(filler, { maxLength: 2 }), line, fc.constantFrom("\n", "\r\n", "\r")), { minLength: 1, maxLength: 10 }), (parts) => {
    const lines = [];
    const expected = [];
    for (const [fill, l] of parts) {
      lines.push(...fill);
      lines.push(`  ${l.text} `);
      expected.push({ n: lines.length, entry: l.entry });
    }
    const eol = parts[0][2];
    const items = parseShareList(lines.join(eol));
    assert.deepEqual(items.map(({ n, entry, error }) => ({ n, entry, error })), expected.map((e) => ({ ...e, error: null })));
  }));
});

// Hostile input: plain text never throws per line; a bad line is one invalid entry naming its line.
test("any plain text gives one item per non-blank, non-comment line, each valid or naming its line", () => {
  const text = fc.array(fc.string({ maxLength: 40 }), { minLength: 1, maxLength: 20 }).map((ls) => ls.join("\n")).filter((t) => !t.trimStart().startsWith("{"));
  fc.assert(fc.property(text, (t) => {
    const kept = t.split(/\r\n|\r|\n/).map((l, i) => [i + 1, l.trim()]).filter(([, l]) => l && !l.startsWith("#"));
    let items;
    try {
      items = parseShareList(t);
    } catch (e) {
      assert.equal(kept.length, 0, e.message);
      assert.match(e.message, /^import list: no entries/);
      return;
    }
    assert.deepEqual(items.map((i) => i.n), kept.map(([n]) => n));
    for (const i of items) {
      assert.ok((i.entry === null) !== (i.error === null));
      if (i.error) assert.ok(i.error.startsWith(`line ${i.n}: `), i.error);
      else assert.doesNotThrow(() => checkListEntry(i.entry));
    }
  }));
});

// Contract: a bad entry of a list file is reported alone; its neighbours still import.
test("a list file with bad entries reports each one and keeps the good ones", () => {
  const good = { source: "cws", id: "a".repeat(32), name: "Good" };
  const bad = [
    [{ source: "cws", id: "z".repeat(32) }, /id is not 32 letters/],
    [{ source: "github", owner: "a b", repo: "r" }, /owner/],
    [{ source: "github", owner: "o", repo: "r", template: "dir/{name}.crx" }, /template/],
    [{ source: "github", owner: "o", repo: "r", includePrereleases: "yes" }, /includePrereleases/],
    [{ source: "updateUrl", id: "b".repeat(32), updateUrl: "http://example.org/u.xml" }, /updateUrl/],
    [{ source: "updateUrl", id: "b".repeat(32), updateUrl: "https://user:pw@example.org/u.xml" }, /updateUrl/],
    [{ source: "zip", id: "b".repeat(32) }, /source/],
    [{ source: "cws", id: "b".repeat(32), name: "x".repeat(201) }, /name/],
    ["text", /not an object/],
    [null, /not an object/],
  ];
  for (const [entry, error] of bad) {
    const items = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [good, entry, good] }));
    assert.equal(items.length, 3);
    assert.deepEqual(items[0].entry, good);
    assert.equal(items[1].entry, null);
    assert.match(items[1].error, /^entry #2: /);
    assert.match(items[1].error, error, JSON.stringify(entry));
  }
  // Fields outside the format never come through.
  const [item] = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [{ ...good, keyPkcs8: "k", installed: { version: "1" } }] }));
  assert.deepEqual(item.entry, good);
});

// Contract: a backup, another format, a newer version, an empty or an oversized list is refused as a whole.
test("a backup, a newer list version, an empty or oversized list is refused as a whole", () => {
  const cases = [
    [JSON.stringify({ format: "extainium-backup", version: 4, repos: [], keys: {} }), /backup file; import it under Backup/],
    [JSON.stringify({ format: LIST_FORMAT, version: 2, entries: [] }), /version 2 is not 1/],
    [JSON.stringify({ format: "other", entries: [] }), /not an extainium-list file/],
    ["{ not json", /not JSON/],
    [JSON.stringify({ format: LIST_FORMAT, version: 1, entries: {} }), /entries is not a list/],
    [JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [] }), /no entries/],
    ["\n# only a comment\n\n", /no entries/],
    [Array.from({ length: LIST_MAX_ENTRIES + 1 }, (_, i) => `o/r${i}`).join("\n"), /more than 500 entries/],
  ];
  for (const [text, error] of cases) {
    assert.throws(() => parseShareList(text), (e) => e.message.startsWith("import list: ") && error.test(e.message), text.slice(0, 60));
  }
  assert.equal(parseShareList(Array.from({ length: LIST_MAX_ENTRIES }, (_, i) => `o/r${i}`).join("\n")).length, LIST_MAX_ENTRIES);
});

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);
const ID_C = "c".repeat(32);

// Requirement: show which entries are already tracked or invalid; one record per extension ID.
test("the plan marks tracked entries (by key or extension ID), repeats within the list and invalid lines", () => {
  const records = [
    { ...newRecord("Gorhill", "uBlock"), extensionId: ID_C },
    newSourceRecord("updateUrl", ID_A, { updateUrl: "https://example.org/u.xml" }),
  ];
  const text = [
    "gorhill/ublock", // tracked: same key, other case
    `https://chromewebstore.google.com/detail/x/${ID_A}`, // tracked: url: record of that ID
    ID_C, // tracked: the GitHub record's extension ID
    ID_B, // new
    `https://chromewebstore.google.com/detail/${ID_B}`, // repeat of the line before
    `https://microsoftedge.microsoft.com/addons/detail/${ID_B}`, // same extension ID through Edge
    "o/r", // new
    "O/R", // repeat (keys are lowercase)
    "not a link",
  ].join("\n");
  const plan = planShareList(parseShareList(text), records);
  assert.deepEqual(plan.map((p) => [p.status, p.key, p.trackedAs]), [
    ["tracked", "gorhill/ublock", "gorhill/ublock"],
    ["tracked", `cws:${ID_A}`, `url:${ID_A}`],
    ["tracked", `cws:${ID_C}`, "gorhill/ublock"],
    ["add", `cws:${ID_B}`, null],
    ["duplicate", `cws:${ID_B}`, null],
    ["duplicate", `url:${ID_B}`, null],
    ["add", "o/r", null],
    ["duplicate", "o/r", null],
    ["invalid", null, null],
  ]);
});

// Invariant: whatever the list and the profile, the entries to add have distinct keys and IDs, none tracked yet.
test("entries planned to add never repeat a key or an extension ID and are not tracked", () => {
  const smallId = fc.constantFrom(ID_A, ID_B, ID_C, "d".repeat(32));
  const smallName = fc.constantFrom("o", "O", "p");
  const lineArb = fc.oneof(
    fc.tuple(smallName, smallName).map(([o, r]) => `${o}/${r}`),
    smallId,
    smallId.map((id) => `https://microsoftedge.microsoft.com/addons/detail/${id}`),
    fc.constant("??"),
  );
  const recArb = fc.oneof(
    fc.tuple(smallName, smallName, fc.option(smallId, { nil: null })).map(([o, r, id]) => ({ ...newRecord(o, r), extensionId: id })),
    smallId.map((id) => newSourceRecord("cws", id)),
  );
  fc.assert(fc.property(fc.array(lineArb, { minLength: 1, maxLength: 12 }), fc.uniqueArray(recArb, { maxLength: 4, selector: (r) => r.extensionId || `${r.owner}/${r.repo}`.toLowerCase() }), (lines, records) => {
    const adds = planShareList(parseShareList(lines.join("\n")), records).filter((p) => p.status === "add");
    const keys = adds.map((p) => p.key);
    const ids = adds.filter((p) => p.entry.source !== "github").map((p) => p.entry.id);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(new Set(ids).size, ids.length);
    const trackedKeys = new Set(records.map((r) => (r.source ? `${r.source === "cws" ? "cws" : "url"}:${r.id}` : `${r.owner}/${r.repo}`.toLowerCase())));
    const trackedIds = new Set(records.map((r) => r.extensionId).filter(Boolean));
    for (const k of keys) assert.ok(!trackedKeys.has(k), k);
    for (const id of ids) assert.ok(!trackedIds.has(id), id);
  }));
});

// Review F1 (P0): a record restored from a backup can hold the token or a key in its update URL
// (userinfo, query, path) or a name; such an entry is left out, named by its key only, and
// every entry that is written reads back without an error.
test("an entry carrying the token, a key or credentials is left out of the list, and the rest reads back", () => {
  const tokenArb = fc.stringMatching(/^[A-Za-z0-9_]{20,40}$/);
  const placeArb = fc.constantFrom("none", "userinfo-password", "userinfo-user", "query", "path", "encoded", "name", "user-only");
  const entryArb = fc.tuple(idArb, placeArb, fc.boolean());
  fc.assert(fc.property(tokenArb, fc.uniqueArray(entryArb, { maxLength: 6, selector: (e) => e[0] }), (token, specs) => {
    const records = specs.map(([id, place, cws]) => {
      const enc = token.split("").map((c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
      const url = {
        none: "https://example.org/u.xml", "userinfo-password": `https://user:${token}@example.org/u.xml`, "userinfo-user": `https://${token}@example.org/u.xml`,
        query: `https://example.org/u.xml?access_token=${token}`, path: `https://example.org/${token}/u.xml`, encoded: `https://example.org/u.xml?t=${enc}`,
        name: "https://example.org/u.xml", "user-only": "https://someone@example.org/u.xml",
      }[place];
      const name = place === "name" ? `Ext ${token}` : null;
      return cws && place === "name" ? newSourceRecord("cws", id, { name }) : newSourceRecord("updateUrl", id, { updateUrl: url, name });
    });
    const { list, omitted } = makeShareList(records, { secrets: ["", token], nameOf: (r) => r.name });
    const text = JSON.stringify(list);
    assert.ok(!text.includes(token));
    assert.ok(!JSON.stringify(omitted).includes(token), "the reason never shows the secret");
    const expectOut = specs.filter(([, place]) => place !== "none").map(([id, place, cws]) => (cws && place === "name" ? `cws:${id}` : `url:${id}`));
    assert.deepEqual(omitted.map((o) => o.key).sort(), expectOut.sort());
    if (list.entries.length) assert.ok(parseShareList(text).every((i) => i.error === null));
  }));
});

// Review F3: any JSON value as an entry, also one whose fields cannot be made text, stays inside its entry.
test("any JSON entry is one item; a malformed one is invalid and its neighbours stay valid", () => {
  const odd = fc.record({ toString: fc.constant(null), valueOf: fc.constant(null) });
  const fieldArb = fc.oneof(fc.jsonValue(), odd);
  const entryArb = fc.oneof(
    fc.jsonValue(),
    fc.record({ source: fc.constantFrom("github", "cws", "updateUrl", "x"), id: fieldArb, owner: fieldArb, repo: fieldArb, name: fieldArb, updateUrl: fieldArb,
      includePrereleases: fieldArb, template: fieldArb }, { requiredKeys: ["source"] }),
  );
  const good = { source: "cws", id: ID_A, name: null };
  fc.assert(fc.property(fc.array(entryArb, { maxLength: 6 }), (entries) => {
    const items = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [good, ...entries, good] }));
    assert.equal(items.length, entries.length + 2);
    assert.deepEqual([items[0].entry, items.at(-1).entry], [good, good]);
    for (const i of items) {
      assert.equal(typeof i.text, "string");
      assert.ok((i.entry === null) !== (i.error === null));
    }
  }));
  const [, bad] = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [good, { source: "cws", id: { toString: null, valueOf: null } }] }));
  assert.match(bad.error, /^entry #2: id is not 32 letters/);
});

// Review F4: size limits for both forms: the whole input, a line, the file before it is read, GitHub names.
test("oversized input is refused: the whole text or file, a line, a GitHub owner or repo name", () => {
  assert.throws(() => parseShareList("o/r\n" + " ".repeat(LIST_MAX_CHARS)), /^Error: import list: more than \d+ characters/);
  assert.throws(() => parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [], pad: "x".repeat(LIST_MAX_CHARS) })), /more than \d+ characters/);
  assert.throws(() => checkListFileSize(LIST_MAX_BYTES + 1), /^Error: import list: the file has \d+ bytes/);
  assert.doesNotThrow(() => checkListFileSize(LIST_MAX_BYTES));
  const owner = "a".repeat(GITHUB_OWNER_MAX);
  const repo = "r".repeat(GITHUB_REPO_MAX);
  const lines = parseShareList([`${owner}/${repo}`, `${owner}a/r`, `o/${repo}r`, `https://github.com/${owner}a/r`, "o/" + "r".repeat(LIST_MAX_LINE)].join("\n"));
  assert.deepEqual(lines.map((i) => i.error === null), [true, false, false, false, false]);
  assert.match(lines[1].error, /owner is longer than 39/);
  assert.match(lines[4].error, /^line 5: longer than 2100 characters/);
  const file = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [
    { source: "github", owner, repo }, { source: "github", owner: owner + "a", repo: "r" }, { source: "github", owner: "o", repo: repo + "r" },
  ] }));
  assert.deepEqual(file.map((i) => i.error === null), [true, false, false]);
});

// Review F7: the list's name of a GitHub entry is shown, with owner/repo.
test("an entry's label has the list's name with owner/repo or the ID", () => {
  assert.equal(entryLabel({ source: "github", owner: "o", repo: "r", name: "Display name" }), "Display name (o/r)");
  assert.equal(entryLabel({ source: "github", owner: "o", repo: "r", name: null }), "o/r");
  assert.equal(entryLabel({ source: "cws", id: ID_A, name: "N" }), `N (${ID_A})`);
});

// Review F8: a given pre-release setting must be true or false; omitted means off.
test("a pre-release setting that is given but not true/false is an invalid entry", () => {
  for (const v of [null, 0, "false", []]) {
    const [item] = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [{ source: "github", owner: "o", repo: "r", includePrereleases: v }] }));
    assert.equal(item.entry, null, JSON.stringify(v));
    assert.match(item.error, /includePrereleases is not true\/false/);
  }
  const [omitted] = parseShareList(JSON.stringify({ format: LIST_FORMAT, version: 1, entries: [{ source: "github", owner: "o", repo: "r" }] }));
  assert.equal(omitted.entry.includePrereleases, false);
});
