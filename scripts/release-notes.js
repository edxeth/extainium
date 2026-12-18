// Release notes for scripts/release.sh and for backfilling older GitHub releases.
//   node scripts/release-notes.js <version> <owner/repo>
//     prints the CHANGELOG.md section of <version> (without its heading), with
//     relative links pointing at the files in tag v<version>, plus the reference-link
//     definitions it uses, then the install note.
// Fails, printing nothing, when the section is missing, has no entries (headings only) or is listed twice.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const INSTALL_NOTE = "Install: download extainium.crx below, then in Titanium open the extensions menu > Titanium > Options > Install from file and pick it. Installed copies update themselves from this repo's latest release.";

const escapeRe = (s) => s.replace(/[.*+?^$\x7b}()|[\]\\]/g, "\\$&");
const isReferenceDefinition = (line) => /^ {0,3}\[[^\]]+\]:\s*\S/.test(line);
const referenceDefinition = /^( {0,3}\[([^\]]+)\]:\s*)(<[^>]*>|\S+)(.*)$/;
const labelKey = (label) => label.trim().replace(/\s+/g, " ").toLowerCase();
const isHeading = (line) => /^ {0,3}#{1,6}(\s|$)/.test(line);
const withoutCodeSpans = (line) => line.replace(/(\x60+)[\s\S]*?\1/g, "");

function checkVersion(version) {
  if (!/^\d+(\.\d+){0,3}$/.test(version)) throw new Error("release notes: not an extension version: " + JSON.stringify(version));
}

// Lines of the document with whether each is inside a fenced code block.
// A block opens on 3+ backticks or tildes (a backtick fence's info has no backtick)
// and closes only on the same marker, at least as long, followed by nothing but spaces.
function scan(markdown) {
  let fence = null;
  return markdown.split(/\r?\n/).map((text) => {
    if (fence) {
      if (fence.test(text)) fence = null;
      return { text, code: true };
    }
    const open = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(text);
    if (!open || (open[1][0] === "\x60" && open[2].includes("\x60"))) return { text, code: false };
    fence = new RegExp("^ {0,3}" + escapeRe(open[1][0]) + "{" + open[1].length + ",}[ \\t]*$");
    return { text, code: true };
  });
}

export function versionSection(changelog, version) {
  checkVersion(version);
  const lines = scan(changelog);
  const heading = new RegExp("^##\\s+\\[?" + escapeRe(version) + "\\]?(\\s|$)");
  const starts = lines.flatMap((l, i) => (!l.code && heading.test(l.text) ? [i] : []));
  if (starts.length === 0) throw new Error("release notes: CHANGELOG.md has no section for " + version);
  if (starts.length > 1) throw new Error("release notes: CHANGELOG.md has " + starts.length + " sections for " + version);
  let end = lines.findIndex((l, i) => i > starts[0] && !l.code && /^#{1,2}\s/.test(l.text));
  if (end === -1) end = lines.length;
  const body = lines.slice(starts[0] + 1, end);
  // The reference footer follows the last section: drop trailing link definitions.
  while (body.length && (body.at(-1).text.trim() === "" || (!body.at(-1).code && isReferenceDefinition(body.at(-1).text)))) body.pop();
  const text = body.map((l) => l.text).join("\n").trim();
  if (!body.some((l) => l.code || (l.text.trim() !== "" && !isHeading(l.text)))) throw new Error("release notes: the CHANGELOG.md section for " + version + " is empty");
  return text;
}

// A link target relative to the repository root, as GitHub resolves it in CHANGELOG.md.
function absoluteTarget(target, base) {
  if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) return target;
  const url = new URL(target.replace(/^\/+/, ""), base).href;
  if (!url.startsWith(base)) throw new Error("release notes: link leaves the repository: " + JSON.stringify(target));
  return url;
}

function absoluteLinks(markdown, base) {
  return scan(markdown).map(({ text, code }) => code ? text : absoluteDefinition(text, base) ?? text.replace(
    /(\x60+)[\s\S]*?\1|(\]\(\s*)(<[^>]*>|[^\s)]+)/g,
    (match, ticks, open, target) => {
      if (ticks) return match;
      const bare = target.startsWith("<") ? target.slice(1, -1) : target;
      const url = absoluteTarget(bare, base);
      return open + (target.startsWith("<") ? "<" + url + ">" : url);
    },
  )).join("\n");
}

// A reference definition line with its destination made absolute, or undefined for another line.
function absoluteDefinition(line, base) {
  const m = referenceDefinition.exec(line);
  if (!m) return undefined;
  const target = m[3].startsWith("<") ? "<" + absoluteTarget(m[3].slice(1, -1), base) + ">" : absoluteTarget(m[3], base);
  return m[1] + target + m[4];
}

// The changelog's reference definitions (first one per label wins) that the section uses
// but does not define itself, such as [text][label], [label][] or [label] with a footer definition.
function usedDefinitions(changelog, section) {
  const defined = new Map();
  for (const { text, code } of scan(changelog)) {
    const m = !code && referenceDefinition.exec(text);
    if (m && !defined.has(labelKey(m[2]))) defined.set(labelKey(m[2]), text.trim());
  }
  const own = new Set();
  const used = new Set();
  for (const { text, code } of scan(section)) {
    if (code) continue;
    const m = referenceDefinition.exec(text);
    if (m) { own.add(labelKey(m[2])); continue; }
    for (const u of withoutCodeSpans(text).matchAll(/\[([^[\]]+)\](?:\[([^[\]]*)\])?(?![(:])/g)) used.add(labelKey(u[2] || u[1]));
  }
  return [...used].filter((k) => defined.has(k) && !own.has(k)).map((k) => defined.get(k));
}

export function releaseNotes(changelog, version, repo) {
  checkVersion(version);
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error("release notes: not owner/repo: " + JSON.stringify(repo));
  const base = "https://github.com/" + repo + "/blob/v" + version + "/";
  const section = versionSection(changelog, version);
  const definitions = usedDefinitions(changelog, section);
  const body = definitions.length ? section + "\n\n" + definitions.join("\n") : section;
  return absoluteLinks(body, base) + "\n\n" + INSTALL_NOTE + "\n";
}

function main(args) {
  if (args.length !== 2) throw new Error("usage: release-notes.js <version> <owner/repo>");
  const changelog = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "CHANGELOG.md"), "utf8");
  process.stdout.write(releaseNotes(changelog, args[0], args[1]));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
