// Local static security scanner for CRX / ZIP extension packages + optional VirusTotal SHA-256 lookup.
// Zero external dependencies; VirusTotal lookup is strictly opt-in and never runs without a user-configured API key.

import { isCrx, zipFromCrx } from "./crx.js";
import { parseZip, readEntry } from "./zip.js";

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
    re: /<script[^>]+src\s*=\s*["']https?:\/\//i,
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
const RISK_ORDER = { low: 0, medium: 1, high: 2, critical: 3 };

function computeRiskLevel(score, findings) {
  if (findings.some((f) => f.severity === "critical") || score >= 60) return "critical";
  if (score >= 30) return "high";
  if (score >= 12) return "medium";
  return "low";
}

async function sha256Hex(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Analyzes an extension manifest.json object for risky permissions, combinations, and CSP weaknesses.
export function scanManifest(manifest) {
  const findings = [];
  if (!manifest || typeof manifest !== "object") return findings;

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
  if (csp && /unsafe-eval/i.test(csp)) {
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

// Performs a full offline static security scan on raw CRX or ZIP archive bytes.
export async function scanArchive(archiveBytes, { maxJsFiles = 80, maxJsBytes = 1024 * 1024 } = {}) {
  const bytes = archiveBytes instanceof Uint8Array ? archiveBytes : new Uint8Array(archiveBytes);
  const sha256 = await sha256Hex(bytes);
  const zipBytes = isCrx(bytes) ? zipFromCrx(bytes) : bytes;
  const entries = parseZip(zipBytes);

  const findings = [];
  const domainSet = new Set();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let jsFileCount = 0;

  // 1. Scan manifest.json
  const manifestEntry = entries.find((e) => e.name === "manifest.json" || e.name.endsWith("/manifest.json"));
  if (manifestEntry) {
    try {
      const mBytes = await readEntry(manifestEntry);
      const manifest = JSON.parse(decoder.decode(mBytes));
      findings.push(...scanManifest(manifest));
    } catch {
      // Malformed manifest is caught by the package verifier
    }
  }

  // 2. Scan JS / MJS files
  let skippedJsFiles = 0;
  for (const entry of entries) {
    if (!/\.(?:m?js)$/i.test(entry.name)) continue;
    if (jsFileCount >= maxJsFiles) {
      skippedJsFiles++;
      continue;
    }
    if (entry.uncompSize > maxJsBytes) {
      skippedJsFiles++;
      findings.push({
        severity: "low",
        category: "coverage",
        message: `Skipped oversized script (${Math.round(entry.uncompSize / 1024)} KB exceeds ${Math.round(maxJsBytes / 1024)} KB scan limit)`,
        file: entry.name,
      });
      continue;
    }
    jsFileCount++;
    try {
      const contentBytes = await readEntry(entry);
      const text = decoder.decode(contentBytes);
      const res = scanScriptText(entry.name, text);
      findings.push(...res.findings);
      for (const d of res.domains) domainSet.add(d);
    } catch {
      // Skip unreadable entry
    }
  }

  if (jsFileCount >= maxJsFiles && skippedJsFiles > 0) {
    findings.push({
      severity: "low",
      category: "coverage",
      message: `${skippedJsFiles} script file(s) were not scanned (limit: ${maxJsFiles} files / ${Math.round(maxJsBytes / 1024)} KB each)`,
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
  const riskLevel = computeRiskLevel(score, uniqueFindings);

  return {
    scannedAt: Date.now(),
    sha256,
    riskLevel,
    score,
    findings: uniqueFindings.slice(0, 100),
    externalDomains: [...domainSet].sort().slice(0, 200),
    fileCount: entries.length,
    jsFileCount,
    skippedJsFiles,
    vt: null,
  };
}

// Returns true when a security report should pause before browser hand-off for explicit confirmation.
export function shouldGateSecurityReport(report) {
  if (!report || typeof report !== "object") return false;
  if (report.riskLevel === "critical") return true;
  if (report.vt && Number(report.vt.malicious) > 0) return true;
  return false;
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

  const res = await fetchImpl(`https://www.virustotal.com/api/v3/files/${hash}`, {
    method: "GET",
    credentials: "omit",
    cache: "no-store",
    headers: { "x-apikey": key, Accept: "application/json" },
  });
  if (res.status === 404) {
    return { enabled: true, found: false, malicious: 0, suspicious: 0, harmless: 0, undetected: 0, permalink: `https://www.virustotal.com/gui/file/${hash}` };
  }
  if (!res.ok) throw new Error(`VirusTotal lookup failed: HTTP ${res.status}`);
  const data = await res.json();
  const stats = data?.data?.attributes?.last_analysis_stats || {};
  return {
    enabled: true,
    found: true,
    malicious: Number(stats.malicious || 0),
    suspicious: Number(stats.suspicious || 0),
    harmless: Number(stats.harmless || 0),
    undetected: Number(stats.undetected || 0),
    permalink: `https://www.virustotal.com/gui/file/${hash}`,
  };
}

// --- Storage helpers (chrome.storage.local) ---

export async function listSecurityReports() {
  const data = await chrome.storage.local.get(SECURITY_REPORTS_KEY);
  const map = data[SECURITY_REPORTS_KEY];
  return map && typeof map === "object" ? map : {};
}

export async function getSecurityReport(repokey) {
  const map = await listSecurityReports();
  return map[repokey] || null;
}

export async function saveSecurityReport(repokey, report) {
  if (!repokey || !report) return;
  const map = await listSecurityReports();
  map[repokey] = report;
  await chrome.storage.local.set({ [SECURITY_REPORTS_KEY]: map });
}

export async function deleteSecurityReport(repokey) {
  if (!repokey) return;
  const map = await listSecurityReports();
  if (!(repokey in map)) return;
  delete map[repokey];
  await chrome.storage.local.set({ [SECURITY_REPORTS_KEY]: map });
}
