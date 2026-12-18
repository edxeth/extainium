import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { INSTALL_NOTE, releaseNotes, versionSection } from "../scripts/release-notes.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const changelog = [
  "# Changelog",
  "",
  "Intro text.",
  "",
  "## [1.2.0] - 2026-12-18",
  "",
  "### Added",
  "",
  "- Added a thing. See [Use](README.md#use).",
  "",
  "### Credits",
  "",
  "- Thanks to @someone.",
  "",
  "## [1.1.0] - 2026-12-17",
  "",
  "### Fixed",
  "",
  "- Fixed another thing.",
  "",
  "[Unreleased]: https://github.com/o/r/compare/v1.2.0...HEAD",
  "[1.2.0]: https://github.com/o/r/compare/v1.1.0...v1.2.0",
  "[1.1.0]: https://github.com/o/r/releases/tag/v1.1.0",
  "",
].join("\n");

// Requirement: the release text is the version's CHANGELOG section without its heading.
test("versionSection returns the body of exactly that version, without heading or the next section", () => {
  assert.equal(
    versionSection(changelog, "1.2.0"),
    "### Added\n\n- Added a thing. See [Use](README.md#use).\n\n### Credits\n\n- Thanks to @someone."
  );
});

// Requirement: the last section does not carry the reference-link footer.
test("versionSection of the last version leaves out the reference footer", () => {
  assert.equal(versionSection(changelog, "1.1.0"), "### Fixed\n\n- Fixed another thing.");
});

// Requirement: fail before publishing on a missing, empty or ambiguous section.
test("versionSection refuses a missing, empty or duplicated section, naming the version", () => {
  assert.throws(() => versionSection(changelog, "1.3.0"), /CHANGELOG\.md has no section for 1\.3\.0/);
  assert.throws(() => versionSection(changelog, "1.2"), /no section for 1\.2\b/, "1.2 must not match 1.2.0");
  const empty = changelog.replace("## [1.1.0] - 2026-12-17\n\n### Fixed\n\n- Fixed another thing.\n", "## [1.1.0] - 2026-12-17\n\n");
  assert.throws(() => versionSection(empty, "1.1.0"), /section for 1\.1\.0 is empty/);
  // Review F4: subsection headings without any entry are still an empty release.
  const skeleton = changelog.replace("### Fixed\n\n- Fixed another thing.\n", "### Added\n\n### Fixed\n");
  assert.throws(() => versionSection(skeleton, "1.1.0"), /section for 1\.1\.0 is empty/);
  const twice = changelog + "\n## [1.2.0] - 2026-12-19\n\n- Again.\n";
  assert.throws(() => versionSection(twice, "1.2.0"), /2 sections for 1\.2\.0/);
});

test("a heading inside a fenced code block does not end the section", () => {
  const md = "## [2.0.0]\n\n\x60\x60\x60\n## [1.0.0] not a heading\n\x60\x60\x60\n\n## [1.0.0]\n\n- Old.\n";
  assert.equal(versionSection(md, "2.0.0"), "\x60\x60\x60\n## [1.0.0] not a heading\n\x60\x60\x60");
  assert.equal(versionSection(md, "1.0.0"), "- Old.");
});

// Requirement (review F2): only a matching closing fence ends a code block, so a nested shorter or other-marker fence keeps the section whole.
test("a fence closes only on the same marker at least as long, with nothing after it", () => {
  const md = "## [2.0.0]\n\n\x60\x60\x60\x60md\n\x60\x60\x60\n## [1.0.0] inside\n\x60\x60\x60\n~~~\n## [1.0.0] still inside\n\x60\x60\x60\x60 x\n\x60\x60\x60\x60\n\n- After.\n\n## [1.0.0]\n\n- Old.\n";
  assert.equal(
    versionSection(md, "2.0.0"),
    "\x60\x60\x60\x60md\n\x60\x60\x60\n## [1.0.0] inside\n\x60\x60\x60\n~~~\n## [1.0.0] still inside\n\x60\x60\x60\x60 x\n\x60\x60\x60\x60\n\n- After."
  );
  assert.equal(versionSection(md, "1.0.0"), "- Old.");
  const tilde = "## [2.0.0]\n\n~~~~\n~~~\n## [1.0.0] inside\n~~~~~\n\n## [1.0.0]\n\n- Old.\n";
  assert.equal(versionSection(tilde, "2.0.0"), "~~~~\n~~~\n## [1.0.0] inside\n~~~~~");
});

// Requirement (review F3): reference links used by the section keep their definitions, pinned to the tag; unrelated footer links stay out.
test("releaseNotes keeps the reference definitions the section uses, with absolute tagged destinations", () => {
  const md = "## [1.0.0] - 2026-12-18\n\n- See [instructions][use], [Design][] and [notes].\n- Code \x60[x][unused]\x60.\n\n"
    + "## [0.9.0]\n\n- Old.\n\n"
    + "[Unreleased]: https://github.com/o/r/compare/v1.0.0...HEAD\n[1.0.0]: https://github.com/o/r/compare/v0.9.0...v1.0.0\n"
    + "[USE]: README.md#use \"Use\"\n[design]: ./DESIGN.md\n[notes]: https://example.org/n\n[unused]: X.md\n";
  assert.equal(
    releaseNotes(md, "1.0.0", "o/r"),
    "- See [instructions][use], [Design][] and [notes].\n- Code \x60[x][unused]\x60.\n\n"
      + "[USE]: https://github.com/o/r/blob/v1.0.0/README.md#use \"Use\"\n[design]: https://github.com/o/r/blob/v1.0.0/DESIGN.md\n[notes]: https://example.org/n\n\n"
      + INSTALL_NOTE + "\n"
  );
});

// Requirement: relative README links work on the release page, pinned to the release tag.
test("releaseNotes points relative links at the file in the tagged tree and keeps the install guidance", () => {
  assert.equal(
    releaseNotes(changelog, "1.2.0", "o/r"),
    "### Added\n\n- Added a thing. See [Use](https://github.com/o/r/blob/v1.2.0/README.md#use).\n\n"
      + "### Credits\n\n- Thanks to @someone.\n\n" + INSTALL_NOTE + "\n"
  );
});

test("releaseNotes leaves absolute links, anchors and code spans alone, and resolves ./ and / paths from the repo root", () => {
  const md = "## [1.0.0]\n\n"
    + "- [a](https://example.org/x) [b](#top) [c](mailto:x@example.org) \x60[d](README.md)\x60\n"
    + "- [e](./docs/x.md \"T\") [f](/DESIGN.md) ![g](img/p.png)\n";
  assert.equal(
    releaseNotes(md, "1.0.0", "o/r"),
    "- [a](https://example.org/x) [b](#top) [c](mailto:x@example.org) \x60[d](README.md)\x60\n"
      + "- [e](https://github.com/o/r/blob/v1.0.0/docs/x.md \"T\") [f](https://github.com/o/r/blob/v1.0.0/DESIGN.md) "
      + "![g](https://github.com/o/r/blob/v1.0.0/img/p.png)\n\n" + INSTALL_NOTE + "\n"
  );
});

test("releaseNotes refuses a link that leaves the repository and a malformed version or repo", () => {
  assert.throws(() => releaseNotes("## [1.0.0]\n\n[x](../other/README.md)\n", "1.0.0", "o/r"), /link leaves the repository: "\.\.\/other\/README\.md"/);
  assert.throws(() => releaseNotes(changelog, "v1.2.0", "o/r"), /not an extension version: "v1\.2\.0"/);
  assert.throws(() => releaseNotes(changelog, "1.2.0", "o"), /not owner\/repo: "o"/);
  assert.throws(() => releaseNotes(changelog, "1.2.0", "o/r/x"), /not owner\/repo: "o\/r\/x"/);
});

// Invariant: with any section bodies, each version's section comes back unchanged.
test("every section of a generated changelog comes back as written", () => {
  const line = fc.oneof(
    fc.constant(""),
    fc.constant("### Added"),
    fc.string({ minLength: 1, maxLength: 30 }).map((s) => "- " + s.replace(/[\r\n\x60]/g, " ")),
  );
  const body = fc.array(line, { minLength: 1, maxLength: 8 })
    .map((ls) => ls.join("\n").trim())
    .filter((b) => b.split("\n").some((l) => l !== "" && !l.startsWith("#")));
  fc.assert(fc.property(fc.array(body, { minLength: 1, maxLength: 5 }), (bodies) => {
    const versions = bodies.map((_, i) => "0.1." + (bodies.length - i));
    const md = "# Changelog\n\n" + bodies.map((b, i) => "## [" + versions[i] + "] - 2026-01-01\n\n" + b + "\n").join("\n")
      + "\n" + versions.map((v) => "[" + v + "]: https://github.com/o/r/releases/tag/v" + v).join("\n") + "\n";
    bodies.forEach((b, i) => assert.equal(versionSection(md, versions[i]), b));
  }));
});

// Requirement: the CLI prints the notes for the backfill of every published version.
test("the CLI prints the notes of each released version of CHANGELOG.md", () => {
  for (const v of ["0.1.17", "0.1.18", "0.1.19", "0.1.20", "0.1.21", "0.2.0", "0.3.0"]) {
    const out = execFileSync("node", [join(root, "scripts/release-notes.js"), v, "edxeth/extainium"], { encoding: "utf8" });
    assert.ok(!out.includes("## [" + v + "]"), v + ": heading left in");
    assert.ok(!/^\[[^\]]+\]: /m.test(out), v + ": reference footer left in");
    assert.ok(!/\]\((?!https?:|#|mailto:)/.test(out), v + ": relative link left in");
    assert.ok(out.endsWith(INSTALL_NOTE + "\n"), v + ": install guidance missing");
  }
  const bad = spawnSync("node", [join(root, "scripts/release-notes.js"), "9.9.9", "edxeth/extainium"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /no section for 9\.9\.9/);
});

// release.sh with fake git, gh, npm and build.sh: what reaches "gh release create".
function runRelease(changelogText, version) {
  const dir = mkdtempSync(join(tmpdir(), "release-sh-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "bin"));
    copyFileSync(join(root, "scripts/release.sh"), join(dir, "scripts/release.sh"));
    copyFileSync(join(root, "scripts/release-notes.js"), join(dir, "scripts/release-notes.js"));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
    writeFileSync(join(dir, "CHANGELOG.md"), changelogText);
    writeFileSync(join(dir, "src/manifest.json"), JSON.stringify({ version }));
    const log = join(dir, "calls.log");
    const fake = {
      "bin/git": 'case "$1" in remote) echo https://github.com/o/r.git;; rev-parse) echo abc123;; branch) echo origin/main;; esac\n',
      "bin/npm": 'echo "npm $*" >> "$LOG"\n',
      "bin/gh": 'echo "gh $*" >> "$LOG"\n'
        + 'if [ "$2" = view ]; then exit 1; fi\n'
        + 'while [ $# -gt 0 ]; do if [ "$1" = --notes-file ]; then cp "$2" "$LOG.notes"; fi; shift; done\n',
      "build.sh": 'echo "build" >> "$LOG"\n',
    };
    for (const [f, body] of Object.entries(fake)) {
      writeFileSync(join(dir, f), "#!/bin/bash\n" + body);
      chmodSync(join(dir, f), 0o755);
    }
    chmodSync(join(dir, "scripts/release.sh"), 0o755);
    const r = spawnSync("bash", [join(dir, "scripts/release.sh")], {
      encoding: "utf8",
      env: { ...process.env, PATH: join(dir, "bin") + ":" + process.env.PATH, LOG: log, EXTAINIUM_REPO: "" },
    });
    return {
      status: r.status,
      stderr: r.stderr,
      calls: existsSync(log) ? readFileSync(log, "utf8") : "",
      notes: existsSync(log + ".notes") ? readFileSync(log + ".notes", "utf8") : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Requirement: release.sh publishes the generated notes with --notes-file.
test("release.sh creates the release with the generated notes file", () => {
  const r = runRelease(changelog, "1.2.0");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /^gh release create v1\.2\.0 --repo o\/r --target abc123 --title v1\.2\.0 --notes-file \S+ dist\/extainium\.crx dist\/extainium\.zip dist\/updates\.xml$/m);
  assert.equal(r.notes, releaseNotes(changelog, "1.2.0", "o/r"));
});

// Requirement: a missing section stops the release before tests, build or publishing.
test("release.sh stops before npm test, build and gh release create when the section is missing", () => {
  const r = runRelease(changelog, "1.3.0");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no section for 1\.3\.0/);
  assert.doesNotMatch(r.calls, /npm|build|release create/);
});
