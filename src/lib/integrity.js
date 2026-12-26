// SHA-256 digest and checksum-file verification for downloaded release assets.

const HEX64 = /^[0-9a-f]{64}$/i;

// Computes lowercase hex SHA-256 of a Uint8Array / ArrayBuffer.
export async function sha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Parses SHA256SUMS / checksums.txt / *.sha256 text into { byName: Map<name, hex>, bare: hex|null }.
// Supports:
//   "<64hex>  filename" or "<64hex> *filename" or "<64hex> filename"
//   "SHA256 (filename) = <64hex>" (BSD format; "SHA2-256(filename)= <64hex>" from openssl 3)
//   "<64hex>" (bare hash in a single-file *.sha256 asset)
export function parseSha256Sums(text) {
  const byName = new Map();
  let bare = null;
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (HEX64.test(line)) {
      if (!bare) bare = line.toLowerCase();
      continue;
    }
    const bsd = /^SHA(?:2-)?256\s*\((.+)\)\s*=\s*([0-9a-f]{64})$/i.exec(line);
    if (bsd) {
      const name = bsd[1].trim().replace(/^\.\//, "");
      byName.set(name, bsd[2].toLowerCase());
      const base = name.split("/").pop();
      if (base && base !== name && !byName.has(base)) byName.set(base, bsd[2].toLowerCase());
      continue;
    }
    const gnu = /^([0-9a-f]{64})\s+[* ]?(.+)$/i.exec(line);
    if (gnu) {
      const name = gnu[2].trim().replace(/^\.\//, "");
      byName.set(name, gnu[1].toLowerCase());
      const base = name.split("/").pop();
      if (base && base !== name && !byName.has(base)) byName.set(base, gnu[1].toLowerCase());
    }
  }
  return { byName, bare };
}

const CHECKSUM_FILE_NAMES = new Set([
  "sha256sums",
  "sha256sums.txt",
  "checksums.txt",
  "checksums.sha256",
  "sha256.txt",
]);

// Finds the best checksum asset in release.assets for assetName, or null.
export function findChecksumAsset(release, assetName) {
  const assets = (release && Array.isArray(release.assets)) ? release.assets : [];
  if (!assets.length || !assetName) return null;
  const lower = String(assetName).toLowerCase();
  const companion = assets.find((a) => {
    const n = String(a.name || "").toLowerCase();
    return n === `${lower}.sha256` || n === `${lower}.sha256sum`;
  });
  if (companion) return companion;
  return assets.find((a) => CHECKSUM_FILE_NAMES.has(String(a.name || "").toLowerCase())) || null;
}

// The SHA-256 (lowercase hex) published for asset: its asset.digest
// ("sha256:<hex>") or, without one, its entry in checksumText, the text of
// release file checksumAssetName (null: no such file was read). null when none
// is published: no digest, and no checksum file or a shared one that does not
// list the asset. Throws when one is published but unusable: a digest of
// another form, the asset's own .sha256 file without its hash, or a file named
// for SHA-256 that holds none (an error page, an empty file).
export function extractExpectedSha256(asset, checksumText = null, checksumAssetName = null) {
  if (asset.digest) {
    const digest = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
    if (!digest) throw new Error(`verify ${asset.name}: unsupported digest "${asset.digest}"`);
    return digest[1].toLowerCase();
  }
  if (checksumText === null) return null;
  const { byName, bare } = parseSha256Sums(checksumText);
  if (byName.has(asset.name)) return byName.get(asset.name);
  const lowerName = asset.name.toLowerCase();
  for (const [k, v] of byName) {
    if (k.toLowerCase() === lowerName) return v;
  }
  const checksumName = String(checksumAssetName).toLowerCase();
  const own = checksumName === `${lowerName}.sha256` || checksumName === `${lowerName}.sha256sum`;
  if (own && bare) return bare;
  if (own || (!byName.size && !bare && checksumName.includes("sha256"))) {
    throw new Error(`verify ${asset.name}: ${checksumAssetName} holds no SHA-256 for it`);
  }
  return null;
}

// Verifies bytes against expectedHex, which source published. Throws on a
// mismatch and when expectedHex is no SHA-256, so also when it is missing.
export async function verifySha256(bytes, expectedHex, name = "asset", source = "the expected digest") {
  const expected = String(expectedHex).trim().toLowerCase();
  if (!HEX64.test(expected)) throw new Error(`verify ${name}: invalid expected sha256 digest "${expectedHex}"`);
  const actual = await sha256Hex(bytes);
  if (actual !== expected) {
    throw Object.assign(new Error(`verify ${name}: sha256 digest mismatch: ${actual} does not match ${source} ${expected}`), { code: "ASSET_DIGEST_MISMATCH" });
  }
  return { verified: true, sha256: actual };
}
