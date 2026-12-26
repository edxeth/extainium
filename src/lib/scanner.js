// Local static security scanner for CRX / ZIP extension packages + optional VirusTotal SHA-256 lookup.
// Zero external dependencies; VirusTotal lookup is strictly opt-in and never runs without a user-configured API key.

import { isCrx, zipFromCrx } from "./crx.js";
import { sha256Hex } from "./integrity.js";
import { normalizeExtensionZip, parseZip, readEntry, readManifest } from "./zip.js";

export const SECURITY_REPORTS_KEY = "securityReports";
export const VT_ORIGIN = "https://www.virustotal.com/*";

const HIGH_RISK_PERMS = new Set([
  "debugger",
  "nativeMessaging",
  "proxy",
  "webRequestBlocking",
  "cookies",
  "clipboardRead",
  "management",
  "downloads",
  "history",
  "privacy",
  "browsingData",
]);

const BROAD_HOSTS = new Set(["<all_urls>", "*://*/*", "https://*/*", "http://*/*"]);

const SCRIPT_RULES = [
  {
    id: "dynamic-eval",
    severity: "high",
    category: "code-execution",
    message: "Uses dynamic code evaluation (eval / new Function)",
    re: /\b(?:eval|Function)\s*\(/,
  },
  {
    id: "remote-script-injection",
    severity: "high",
    category: "code-execution",
    message: "Injects remote <script> elements",
    // Stop at either tag boundary so adjacent tags never rescan the same suffix.
    re: /<script[^<>]+src\s*=\s*["']https?:\/\//i,
  },
  {
    id: "webhook-exfil",
    severity: "critical",
    category: "exfiltration",
    message: "References a Discord/Telegram webhook or Pastebin raw endpoint",
    re: /(?:discord(?:app)?\.com\/api\/webhooks\/|api\.telegram\.org\/bot|pastebin\.com\/raw\/)/i,
  },
  {
    id: "wallet-drainer",
    severity: "high",
    category: "crypto-risk",
    message: "Interacts with Web3 wallet signing/transaction APIs",
    re: /\b(?:eth_sendTransaction|eth_signTypedData|personal_sign|window\.ethereum)\b/,
  },
  {
    id: "cookie-access",
    severity: "medium",
    category: "privacy",
    message: "Reads document.cookie or chrome.cookies",
    re: /\b(?:document\.cookie|chrome\.cookies|browser\.cookies)\b/,
  },
  {
    id: "obfuscated-eval",
    severity: "high",
    category: "obfuscation",
    message: "Combines base64 decoding (atob) with dynamic execution",
    re: /\batob\s*\([^)]{0,120}\)/,
    requireAlso: /\b(?:eval|Function)\s*\(/,
  },
];

const URL_RE = /\b(?:https?|wss?):\/\/([a-z0-9.-]+(?::\d+)?)(?:\/[^\s"'`<>)]*)?/gi;

const SEVERITY_WEIGHT = { critical: 40, high: 20, medium: 10, low: 3 };
// "incomplete" (nothing above low found, but scripts were omitted) ranks as low.
const RISK_ORDER = { incomplete: 0, low: 0, medium: 1, high: 2, critical: 3 };

function computeRiskLevel(score, findings) {
  if (findings.some((f) => f.severity === "critical")) return "critical";
  if (score >= 30) return "high";
  if (score >= 12) return "medium";
  return "low";
}

// Analyzes an extension manifest.json object for risky permissions, combinations, and CSP weaknesses.
export function scanManifest(manifest) {
  const findings = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw Object.assign(new Error("Cannot scan manifest.json: expected a JSON object."), { code: "INVALID_MANIFEST" });
  }

  const perms = new Set([
    ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
  ].filter((p) => typeof p === "string"));

  const hosts = new Set([
    ...(Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
    ...[...perms].filter((p) => p.includes("://") || p === "<all_urls>"),
  ]);

  const hasBroadHosts = [...hosts].some((h) => BROAD_HOSTS.has(h));
  if (hasBroadHosts) {
    findings.push({
      severity: "medium",
      category: "permissions",
      message: "Requests broad host access across all websites",
      file: "manifest.json",
    });
  }

  for (const p of perms) {
    if (HIGH_RISK_PERMS.has(p)) {
      findings.push({
        severity: p === "debugger" || p === "nativeMessaging" || p === "proxy" ? "high" : "medium",
        category: "permissions",
        message: `Requests sensitive permission "${p}"`,
        file: "manifest.json",
      });
    }
  }

  if (hasBroadHosts && perms.has("cookies")) {
    findings.push({
      severity: "high",
      category: "permissions",
      message: "Combines cookies permission with broad all-site host access",
      file: "manifest.json",
    });
  }
  if (hasBroadHosts && perms.has("clipboardRead")) {
    findings.push({
      severity: "high",
      category: "permissions",
      message: "Combines clipboardRead with broad all-site host access",
      file: "manifest.json",
    });
  }

  const csp = typeof manifest.content_security_policy === "string"
    ? manifest.content_security_policy
    : (manifest.content_security_policy?.extension_pages || "");
  // Compared as a whole keyword: 'wasm-unsafe-eval' does not permit eval.
  if (String(csp).toLowerCase().split(/[\s;,]+/).includes("'unsafe-eval'")) {
    findings.push({
      severity: "high",
      category: "csp",
      message: "Content Security Policy permits 'unsafe-eval'",
      file: "manifest.json",
    });
  }

  if (manifest.externally_connectable) {
    const matches = manifest.externally_connectable.matches || [];
    if (Array.isArray(matches) && matches.some((m) => BROAD_HOSTS.has(m))) {
      findings.push({
        severity: "medium",
        category: "manifest",
        message: "externally_connectable allows messages from all websites",
        file: "manifest.json",
      });
    }
  }

  if (Array.isArray(manifest.content_scripts)) {
    const broadCs = manifest.content_scripts.some((cs) => cs && Array.isArray(cs.matches) && cs.matches.some((m) => BROAD_HOSTS.has(m)));
    if (broadCs) {
      findings.push({
        severity: "medium",
        category: "manifest",
        message: "Injects content scripts into all websites",
        file: "manifest.json",
      });
    }
  }

  if (Array.isArray(manifest.web_accessible_resources)) {
    const broadWar = manifest.web_accessible_resources.some((war) => war && typeof war === "object" && Array.isArray(war.matches) && war.matches.some((m) => BROAD_HOSTS.has(m)));
    if (broadWar) {
      findings.push({
        severity: "low",
        category: "manifest",
        message: "Exposes web_accessible_resources to all websites",
        file: "manifest.json",
      });
    }
  }

  return findings;
}

// Scans a single JS/MJS file's text for suspicious patterns and extracts external hostnames.
export function scanScriptText(filename, text) {
  const findings = [];
  const domains = new Set();
  if (typeof text !== "string" || !text) return { findings, domains: [] };

  for (const rule of SCRIPT_RULES) {
    if (rule.re.test(text) && (!rule.requireAlso || rule.requireAlso.test(text))) {
      findings.push({
        id: rule.id,
        severity: rule.severity,
        category: rule.category,
        message: rule.message,
        file: filename,
      });
    }
  }

  URL_RE.lastIndex = 0;
  let m;
  while ((m = URL_RE.exec(text)) !== null) {
    const host = m[1].toLowerCase();
    if (host && host !== "localhost" && !host.startsWith("127.0.0.1") && !host.endsWith(".example.com") && host !== "www.w3.org") {
      domains.add(host);
    }
  }

  return { findings, domains: [...domains].sort() };
}

// The entries an install of the package uses: a ZIP wrapping the extension in a
// folder is unwrapped as the installer does; a CRX is installed as it is.
async function installedEntries(bytes) {
  if (isCrx(bytes)) return parseZip(zipFromCrx(bytes));
  const entries = parseZip(bytes);
  if (entries.some((e) => e.name === "manifest.json")) return entries;
  return parseZip((await normalizeExtensionZip(bytes)).bytes);
}

// Performs a full offline static security scan on raw CRX or ZIP archive bytes.
// sha256: the archive's hex digest, when the caller already has it.
// Throws when the archive or its manifest cannot be read. Scripts left out of the
// scan are counted in coverage: oversized (over maxJsBytes), overLimit (past the
// first maxJsFiles) and failed (entry unreadable); jsFileCount counts the scanned
// ones and skippedJsFiles the sum of the omissions. Omissions are also listed as
// "coverage" findings, which do not count for score: they are no sign of risk.
// With omissions, riskLevel is "incomplete" where it would be "low".
export async function scanArchive(archiveBytes, { maxJsFiles = 80, maxJsBytes = 1024 * 1024, sha256 } = {}) {
  const bytes = archiveBytes instanceof Uint8Array ? archiveBytes : new Uint8Array(archiveBytes);
  const digest = sha256 ?? await sha256Hex(bytes);
  const entries = await installedEntries(bytes);

  const findings = scanManifest(await readManifest(entries));
  const domainSet = new Set();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const coverage = { oversized: 0, overLimit: 0, failed: 0 };
  const omissions = [];
  let jsFileCount = 0;

  for (const entry of entries) {
    if (!/\.(?:m?js)$/i.test(entry.name)) continue;
    if (entry.uncompSize > maxJsBytes) {
      coverage.oversized++;
      omissions.push({
        severity: "low",
        category: "coverage",
        message: `Skipped oversized script (${Math.round(entry.uncompSize / 1024)} KB exceeds ${Math.round(maxJsBytes / 1024)} KB scan limit)`,
        file: entry.name,
      });
      continue;
    }
    if (jsFileCount + coverage.failed >= maxJsFiles) {
      coverage.overLimit++;
      continue;
    }
    let content;
    try {
      content = decoder.decode(await readEntry(entry));
    } catch {
      coverage.failed++;
      continue;
    }
    const res = scanScriptText(entry.name, content);
    findings.push(...res.findings);
    for (const d of res.domains) domainSet.add(d);
    jsFileCount++;
  }

  if (coverage.overLimit > 0) {
    omissions.push({
      severity: "low",
      category: "coverage",
      message: `${coverage.overLimit} script file(s) were not scanned (limit: ${maxJsFiles} files)`,
      file: "archive",
    });
  }

  // Deduplicate identical findings by (category, message, file)
  const seen = new Set();
  const uniqueFindings = [];
  for (const f of findings) {
    const key = `${f.severity}|${f.category}|${f.message}|${f.file || ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueFindings.push(f);
    }
  }

  const score = uniqueFindings.reduce((acc, f) => acc + (SEVERITY_WEIGHT[f.severity] || 0), 0);
  const foundLevel = computeRiskLevel(score, uniqueFindings);
  const skippedJsFiles = coverage.oversized + coverage.overLimit + coverage.failed;
  const riskLevel = foundLevel === "low" && skippedJsFiles > 0 ? "incomplete" : foundLevel;

  return {
    scannedAt: Date.now(),
    sha256: digest,
    riskLevel,
    score,
    // Most severe first, so no cut-off list hides what set the risk level.
    findings: [...uniqueFindings, ...omissions].sort((a, b) => SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity]).slice(0, 100),
    externalDomains: [...domainSet].sort().slice(0, 200),
    fileCount: entries.length,
    jsFileCount,
    coverage,
    skippedJsFiles,
    vt: null,
  };
}

// True when the build of report may be handed to the browser only after the
// user explicitly confirmed it: critical risk, or detections by VirusTotal.
export function shouldGateSecurityReport(report) {
  return report.riskLevel === "critical" || (report.vt?.malicious ?? 0) > 0;
}

// Compares a previous security report with a new one to highlight newly introduced risks or domains.
export function diffSecurityReports(prev, next) {
  if (!next) return { addedFindings: [], addedDomains: [], riskIncreased: false };
  const prevKeys = new Set((prev?.findings || []).map((f) => `${f.category}|${f.message}`));
  const prevDomains = new Set(prev?.externalDomains || []);
  const addedFindings = (next.findings || []).filter((f) => !prevKeys.has(`${f.category}|${f.message}`));
  const addedDomains = (next.externalDomains || []).filter((d) => !prevDomains.has(d));
  const riskIncreased = prev ? (RISK_ORDER[next.riskLevel] || 0) > (RISK_ORDER[prev.riskLevel] || 0) : false;
  return { addedFindings, addedDomains, riskIncreased };
}

// Optional VirusTotal v3 SHA-256 hash lookup.
// Strictly opt-in: if no API key is configured, returns { enabled: false, skipped: true } with ZERO network requests.
export async function lookupVirusTotal(sha256, apiKey, { fetchImpl = fetch } = {}) {
  const key = String(apiKey || "").trim();
  if (!key) return { enabled: false, skipped: true };
  const hash = String(sha256 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid SHA-256 hash for VirusTotal lookup");

  let res, data;
  try {
    res = await fetchImpl(`https://www.virustotal.com/api/v3/files/${hash}`, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { "x-apikey": key, Accept: "application/json" },
    });
    if (res.ok) data = await res.json();
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      throw Object.assign(new Error("VirusTotal returned invalid JSON.", { cause }), { code: "VT_ANALYSIS_UNAVAILABLE" });
    }
    throw Object.assign(new Error("Cannot reach VirusTotal.", { cause }), { code: "VT_NETWORK" });
  }
  if (res.status === 404) {
    return { enabled: true, found: false, malicious: 0, suspicious: 0, harmless: 0, undetected: 0, permalink: `https://www.virustotal.com/gui/file/${hash}` };
  }
  if (!res.ok) {
    throw Object.assign(new Error(`VirusTotal lookup failed: HTTP ${res.status}`), { code: "VT_HTTP", status: res.status });
  }
  const stats = data?.data?.attributes?.last_analysis_stats;
  if (!["malicious", "suspicious", "harmless", "undetected"].every(
    (field) => Number.isSafeInteger(stats?.[field]) && stats[field] >= 0,
  )) {
    throw Object.assign(new Error("VirusTotal returned incomplete or invalid analysis counts."), { code: "VT_ANALYSIS_UNAVAILABLE" });
  }
  return {
    enabled: true,
    found: true,
    malicious: stats.malicious,
    suspicious: stats.suspicious,
    harmless: stats.harmless,
    undetected: stats.undetected,
    permalink: `https://www.virustotal.com/gui/file/${hash}`,
  };
}

// --- Storage helpers (chrome.storage.local) ---
// SECURITY_REPORTS_KEY: { [extensionId]: report }, the report of the last
// build of each extension the browser confirmed (manager.js "Security
// reports" decides when one is stored, shown and deleted). overlapVersion
// can stand alone if overlapping prompts preceded the first confirmed scan.
// saveSecurityReport and deleteSecurityReport: call only inside withStateLock.

export async function listSecurityReports() {
  const data = await chrome.storage.local.get(SECURITY_REPORTS_KEY);
  const map = data[SECURITY_REPORTS_KEY];
  return map && typeof map === "object" ? map : {};
}

export async function getSecurityReport(extensionId) {
  const map = await listSecurityReports();
  return map[extensionId] || null;
}

export async function saveSecurityReport(extensionId, report) {
  const map = await listSecurityReports();
  map[extensionId] = report;
  await chrome.storage.local.set({ [SECURITY_REPORTS_KEY]: map });
}

export async function deleteSecurityReport(extensionId) {
  const map = await listSecurityReports();
  if (!(extensionId in map)) return;
  delete map[extensionId];
  await chrome.storage.local.set({ [SECURITY_REPORTS_KEY]: map });
}
