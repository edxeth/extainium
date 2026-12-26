// Opt-in local MCP bridge for Extainium.
//
// Runs inside the MV3 service worker ONLY when explicitly enabled in Options.
// Connects outbound over loopback WebSocket (ws://127.0.0.1:<port>/extainium-mcp)
// to an on-demand local stdio MCP adapter (mcp/server.js) started by an AI client.
// Never exposes signing keys, file keys, GitHub tokens, or backup exports.
// Never bypasses accessReview or browser install prompts.

import { MCP_RESOURCES } from "./mcp-resources.js";
import {
  addListEntry,
  addRepo,
  checkAll,
  checkRepo,
  dismissAccessReview,
  environment,
  exportList,
  handOffState,
  installedOverview,
  previewAdd,
  previewList,
  removeRepo,
  runBeforeDeadline,
  setMinReleaseAge,
  setPaused,
  setPrereleases,
  setTemplate,
  trackInstalled,
  trackedView,
} from "./manager.js";
import { installInPage, installReleaseTool, installUpdateTool } from "./mcp-install.js";
import { getSettings, withStateLock } from "./store.js";
import { MIN_RELEASE_AGE_MAX_DAYS } from "./hold.js";

export const MCP_SETTINGS_KEY = "mcpSettings";
export const MCP_RECONNECT_ALARM = "mcp-reconnect";
export const MCP_DEFAULT_PORT = 18473;
export const MCP_PROTOCOL_VERSION = 2;

const MIN_PORT = 1024;
const MAX_PORT = 65535;
// Close code either end uses when it receives a frame that is not JSON.
const CLOSE_MALFORMED_JSON = 4002;
const PING_INTERVAL_MS = 20_000;
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];

export const DEFAULT_MCP_SETTINGS = Object.freeze({
  enabled: false,
  port: MCP_DEFAULT_PORT,
  token: "",
  allowMutations: false,
});

// port as a number when it is a whole number from 1024 to 65535 (also as text,
// from the Options field). Throws code MCP_PORT_INVALID, naming the value, otherwise.
export function validatePort(port) {
  const n = typeof port === "string" && port.trim() !== "" ? Number(port) : port;
  if (!Number.isInteger(n) || n < MIN_PORT || n > MAX_PORT) {
    const error = new Error(`MCP port: not a whole number from ${MIN_PORT} to ${MAX_PORT}: ${JSON.stringify(port) ?? String(port)}`);
    error.code = "MCP_PORT_INVALID";
    throw error;
  }
  return n;
}

export function generateMcpToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Only an absent port becomes the default. An invalid one is kept as stored, so
// Options can show and repair it; validatePort refuses it wherever it is used.
export function normalizeMcpSettings(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled: obj.enabled === true,
    port: obj.port === undefined ? MCP_DEFAULT_PORT : obj.port,
    token: typeof obj.token === "string" ? obj.token : "",
    allowMutations: obj.allowMutations === true,
  };
}

export async function getMcpSettings() {
  const { [MCP_SETTINGS_KEY]: raw } = await chrome.storage.local.get(MCP_SETTINGS_KEY);
  return normalizeMcpSettings(raw);
}

export function setMcpSettings(patch) {
  return withStateLock(async () => {
    const current = await getMcpSettings();
    const next = { ...current };
    for (const field of ["enabled", "allowMutations"]) {
      if (!(field in patch)) continue;
      if (typeof patch[field] !== "boolean") throw new TypeError(`MCP ${field} must be a boolean`);
      next[field] = patch[field];
    }
    if ("port" in patch) next.port = validatePort(patch.port);
    if (patch.enabled) validatePort(next.port);
    if ("token" in patch) {
      if (typeof patch.token !== "string") throw new Error("MCP token must be a string");
      next.token = patch.token;
    }
    if (next.enabled && !next.token) next.token = generateMcpToken();
    await chrome.storage.local.set({ [MCP_SETTINGS_KEY]: next });
    return next;
  });
}

export function regenerateMcpToken() {
  return setMcpSettings({ token: generateMcpToken() });
}

const sourceInput = {
  type: "string",
  description: "GitHub owner/repo, GitHub/GitLab/Codeberg link, gitlab: or forgejo: project URL, Chrome Web Store link/ID, Edge Add-ons link or custom:https:// package/feed.",
};

// Tool catalog shared with the stdio adapter. Mutating tools are marked
// readOnly: false and are rejected unless allowMutations is enabled.
export const MCP_TOOLS = Object.freeze([
  {
    name: "list_tracked",
    description: "Use once for cached update status across all tracked extensions. Includes installed.version, latest.tag or latest.version, holds, errors and checkedAt. Filter extensions locally; no refresh.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_installed",
    description: "List all extensions currently installed in the browser and whether Extainium tracks them.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_extension",
    description: "Get cached notes and up to 20 releases for one tracked key. For version comparisons and holds use list_tracked alone.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key (from list_tracked)." },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "preview_add",
    description: "Preview a source without tracking it. Check needsPermission and origins for missing permissions. Raw update XML URLs are not accepted.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        input: sourceInput,
      },
      required: ["input"],
      additionalProperties: false,
    },
  },
  {
    name: "get_environment",
    description: "Get browser platform, version, and safe Extainium settings (never exposes tokens or signing keys).",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "export_share_list",
    description: "Export the safe shareable extension list JSON (sources, templates, prerelease settings; no keys or tokens).",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_pending_reviews",
    description: "List all tracked extensions that currently have a pending permission review, package security review or identity change, including the exact added permissions, host permissions, and content scripts.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "import_share_list",
    description: "Import a shareable extension list JSON or newline-separated list of repos/store URLs/IDs, adding any new entries that do not require additional host permissions.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Share-list JSON or newline-separated list of repos, store URLs, or extension IDs." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "check_updates",
    description: "Refresh cached status for one key or all tracked extensions. Inspect returned errors and states; checked does not mean every fetch succeeded.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Optional tracked extension key. Omit to check all." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "add_extension",
    description: "Track a source without installing it. Returns key on success. If needsPermission, grant origins in Options before retrying.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        input: sourceInput,
        assetName: { type: "string", description: "Optional release asset filename to derive the template from. Requires tag." },
        tag: { type: "string", description: "Tag of the release that holds assetName. Required with assetName, not allowed without it." },
      },
      required: ["input"],
      additionalProperties: false,
    },
  },
  {
    name: "install_update",
    description: "Hand off the latest available update for a tracked extension to the browser, through an Extainium tab. Reports the hand-off, not an install; reason says why nothing was handed off. Never bypasses access review or browser confirmation prompts.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "install_release",
    description: "Hand off a specific release tag (or latest build for non-release sources) of a tracked extension to the browser, through an Extainium tab. Reports the hand-off, not an install. Never bypasses access review or browser prompts.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
        tag: { type: "string", description: "Optional release tag (required for choosing a specific GitHub/GitLab/Forgejo release)." },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "track_installed",
    description: "Track an installed extension by ID via its store or update URL. If tracked and needsPermission are both true, grant access and recheck instead of adding again.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        extensionId: { type: "string", description: "Installed browser extension ID (from list_installed)." },
      },
      required: ["extensionId"],
      additionalProperties: false,
    },
  },
  {
    name: "remove_extension",
    description: "Stop tracking an extension. With uninstall: true, open Options for the user to confirm instead of removing anything.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
        uninstall: { type: "boolean", description: "Open Options for confirmation (default false). Confirming can permanently delete the signing key." },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "set_paused",
    description: "Pause or resume update offers for a tracked extension.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
        paused: { type: "boolean", description: "True to pause updates, false to resume." },
      },
      required: ["key", "paused"],
      additionalProperties: false,
    },
  },
  {
    name: "set_prereleases",
    description: "Include or exclude pre-releases for a tracked release-based extension.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
        includePrereleases: { type: "boolean", description: "True to include pre-releases." },
      },
      required: ["key", "includePrereleases"],
      additionalProperties: false,
    },
  },
  {
    name: "set_template",
    description: "Set the release asset filename template for a tracked release-based extension.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
        template: { type: "string", description: "Filename pattern, e.g. ext-{version}.zip. Use {version} for a version and * for any text." },
      },
      required: ["key", "template"],
      additionalProperties: false,
    },
  },
  {
    name: "set_min_release_age",
    description: "Set the minimum release age in days before updates are offered (0 to disable).",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 0, maximum: MIN_RELEASE_AGE_MAX_DAYS, description: `Number of days (0-${MIN_RELEASE_AGE_MAX_DAYS}).` },
      },
      required: ["days"],
      additionalProperties: false,
    },
  },
  {
    name: "dismiss_access_review",
    description: "Dismiss a pending access review without approving permissions or installing.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
]);

const TOOL_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));

export function sanitizeTrackedView(view) {
  const r = view.record || {};
  return {
    key: view.key,
    title: view.title,
    source: view.source,
    sourceLabel: view.sourceLabel,
    repoName: view.repoName,
    sourceUrl: view.sourceUrl,
    extensionId: r.extensionId || null,
    state: view.state,
    canInstall: !!view.canInstall,
    paused: !!r.paused,
    includePrereleases: !!r.includePrereleases,
    template: r.template || null,
    hold: view.hold || null,
    installed: view.ext
      ? { id: view.ext.id, name: view.ext.name, version: view.ext.version, enabled: !!view.ext.enabled }
      : null,
    latest: view.latest
      ? {
          tag: view.latest.tag || null,
          version: view.latest.version || null,
          publishedAt: view.latest.release?.publishedAt || null,
          assetName: view.latest.asset?.name || null,
        }
      : null,
    pendingInstall: view.pendingInstall || null,
    accessReview: r.accessReview || null,
    identityChange: r.identityChange || null,
    needsOrigins: view.needsOrigins || [],
    error: r.error || null,
    checkedAt: r.checkedAt || null,
  };
}

export function sanitizeTrackedDetail(view) {
  const base = sanitizeTrackedView(view);
  const r = view.record || {};
  const releases = Array.isArray(r.releases)
    ? r.releases.slice(0, 20).map((rel) => ({
        tag: rel.tag,
        name: rel.name || null,
        prerelease: !!rel.prerelease,
        publishedAt: rel.publishedAt || null,
        assets: Array.isArray(rel.assets) ? rel.assets.map((a) => ({ name: a.name, size: a.size ?? null })) : [],
      }))
    : [];
  return {
    ...base,
    notes: view.notes || null,
    releases,
  };
}

export function sanitizeInstalledRow(row) {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    enabled: !!row.enabled,
    installType: row.installType || null,
    kind: row.kind,
    trackedKey: row.trackedKey || null,
    canTrack: row.canTrack || null,
    needsOrigins: row.needsOrigins || [],
    updateHost: row.updateHost || null,
  };
}

function requireString(args, field) {
  const val = args && args[field];
  if (typeof val !== "string" || !val.trim()) throw new Error(`${field} must be a non-empty string`);
  return val.trim();
}

function requireBoolean(args, field) {
  const val = args && args[field];
  if (typeof val !== "boolean") throw new Error(`${field} must be a boolean`);
  return val;
}

// The host permissions a failed manager operation says would let it succeed
// (error.neededOrigins, see net.js), [] when none would.
const neededOriginsOf = (e) => e?.neededOrigins || [];

// The part of a tool result that says the user has to grant origins first.
const permissionNeeded = (origins) => ({
  needsPermission: true,
  origins,
  message: `Host permission required (${origins.join(", ")}). Open Extainium Options to grant access.`,
});

const DEFAULT_DISPATCH_DEPS = {
  trackedView,
  installedOverview,
  previewAdd,
  previewList,
  addListEntry,
  environment,
  getSettings,
  exportList,
  checkAll,
  checkRepo,
  addRepo,
  handOffState,
  trackInstalled,
  removeRepo,
  setPaused,
  setPrereleases,
  setTemplate,
  setMinReleaseAge,
  dismissAccessReview,
  getMcpSettings,
};

export async function dispatchTool(name, args = {}, deps = DEFAULT_DISPATCH_DEPS, deadline) {
  const run = (fn, ...values) => runBeforeDeadline(deadline, fn, ...values);
  const d = {
    ...DEFAULT_DISPATCH_DEPS,
    // The operation lock for an install is acquired in the extension tab.
    installUpdate: (key) => installInPage({ key, deadline }),
    installRelease: (key, tag) => installInPage({ key, release: true, tag, deadline }),
    ...deps,
  };
  const spec = TOOL_BY_NAME.get(name);
  if (!spec) throw new Error(`Unknown MCP tool: ${name}`);

  const mcp = await d.getMcpSettings();
  if (!mcp.enabled) throw new Error("Extainium MCP bridge is disabled");
  if (!spec.readOnly && !mcp.allowMutations) {
    throw new Error(`Tool "${name}" requires mutating MCP tools to be enabled in Extainium Options`);
  }

  switch (name) {
    case "list_tracked": {
      const views = await d.trackedView();
      return {
        installBlocked: views.installBlocked || null,
        extensions: views.map(sanitizeTrackedView),
      };
    }
    case "list_installed": {
      const rows = await d.installedOverview();
      return { extensions: rows.map(sanitizeInstalledRow) };
    }
    case "get_extension": {
      const key = requireString(args, "key");
      const views = await d.trackedView();
      const view = views.find((v) => v.key === key);
      if (!view) throw new Error(`Tracked extension not found: ${key}`);
      return sanitizeTrackedDetail(view);
    }
    case "preview_add": {
      const input = requireString(args, "input");
      try {
        const preview = await d.previewAdd(input);
        return preview.needsOrigins?.length ? { ...preview, ...permissionNeeded(preview.needsOrigins) } : preview;
      } catch (e) {
        const origins = neededOriginsOf(e);
        if (!origins.length) throw e;
        return permissionNeeded(origins);
      }
    }
    case "get_environment": {
      const [env, settings] = await Promise.all([d.environment(), d.getSettings()]);
      return {
        platform: env.platform,
        installBlocked: env.installBlocked || null,
        browserVersion: env.browserVersion,
        settings: {
          minReleaseAgeDays: settings.minReleaseAgeDays,
          theme: settings.theme,
          hasGithubToken: !!settings.githubToken,
          mcpAllowMutations: !!mcp.allowMutations,
        },
      };
    }
    case "export_share_list": {
      return JSON.parse(await d.exportList()); // the list file's text
    }
    case "get_pending_reviews": {
      const views = await d.trackedView();
      const pending = views
        .filter((v) => v.record.accessReview || v.record.securityReview || v.record.identityChange)
        .map((v) => ({
          key: v.key,
          title: v.title,
          state: v.state,
          installedVersion: v.ext?.version || v.record.installed?.version || null,
          latestTag: v.latest?.tag || null,
          identityChange: v.record.identityChange || null,
          accessReview: v.record.accessReview || null,
          needsSecurityReview: !!v.record.securityReview,
        }));
      return { count: pending.length, pending };
    }
    case "import_share_list": {
      const text = requireString(args, "text");
      const added = [];
      const skipped = [];
      const failed = [];
      for (const item of await run(d.previewList, text)) {
        const { text: input, key } = item;
        if (item.status !== "add") {
          skipped.push({ input, key, status: item.status, ...(item.error ? { error: item.error } : {}) });
          continue;
        }
        if (item.needsOrigins.length) {
          skipped.push({ input, key, status: "needs-permission", origins: item.needsOrigins });
          continue;
        }
        try {
          added.push({ input, key: await run(d.addListEntry, item.entry) });
        } catch (e) {
          if (e.code === "OPERATION_EXPIRED") throw e;
          // One entry's failure (nothing of it stays tracked) does not stop the others.
          failed.push({ input, key, error: e instanceof Error ? e.message : String(e), origins: neededOriginsOf(e) });
        }
      }
      return { added, skipped, failed };
    }
    case "check_updates": {
      const key = args && args.key !== undefined ? requireString(args, "key") : null;
      if (key) {
        try {
          await run(d.checkRepo, key);
        } catch (e) {
          if (!e.neededOrigins?.length) throw e;
          return { checked: [], ...permissionNeeded(e.neededOrigins) };
        }
        const view = (await d.trackedView()).find((v) => v.key === key);
        return { checked: [key], extension: view ? sanitizeTrackedView(view) : null };
      }
      await run(d.checkAll);
      const views = await d.trackedView();
      return { checkedCount: views.length, extensions: views.map(sanitizeTrackedView) };
    }
    case "add_extension": {
      const input = requireString(args, "input");
      const assetChoice = args.assetName !== undefined || args.tag !== undefined
        ? { name: requireString(args, "assetName"), tag: requireString(args, "tag") }
        : null;
      try {
        const key = await run(d.addRepo, input, assetChoice);
        return { added: true, key, result: key };
      } catch (e) {
        const origins = neededOriginsOf(e);
        if (!origins.length) throw e;
        return { added: false, ...permissionNeeded(origins) };
      }
    }
    case "install_update":
      return installUpdateTool(requireString(args, "key"), d);
    case "install_release": {
      const key = requireString(args, "key");
      return installReleaseTool(key, args.tag !== undefined ? requireString(args, "tag") : undefined, d);
    }
    case "track_installed": {
      const extensionId = requireString(args, "extensionId");
      try {
        const key = await run(d.trackInstalled, extensionId);
        return { tracked: true, key, result: key };
      } catch (e) {
        const origins = neededOriginsOf(e);
        if (!origins.length) throw e;
        // The manager keeps a record that only waits for a host, so its card can ask for it.
        const row = (await d.installedOverview()).find((r) => r.id === extensionId);
        const key = row?.trackedKey || null;
        return { tracked: !!key, key, ...permissionNeeded(origins) };
      }
    }
    case "remove_extension": {
      const key = requireString(args, "key");
      const uninstall = args && args.uninstall !== undefined ? requireBoolean(args, "uninstall") : false;
      if (uninstall) {
        const view = (await d.trackedView()).find((v) => v.key === key);
        if (!view) throw new Error(`Tracked extension not found: ${key}`);
        if (!view.ext) throw new Error(`Cannot uninstall ${key}: the extension is not installed`);
        // Titanium requires a user gesture. Never fall back to untracking.
        await chrome.tabs.create({ url: chrome.runtime.getURL("options.html#uninstall=" + view.ext.id) });
        return {
          key, removed: false, uninstalled: false, needsConfirmation: true,
          message: "In Extainium Options, review the extension, select Also uninstall the extension, then tap Remove and uninstall.",
        };
      }
      await run(d.removeRepo, key, false);
      return { removed: true, key, uninstalled: false };
    }
    case "set_paused": {
      const key = requireString(args, "key");
      const paused = requireBoolean(args, "paused");
      await run(d.setPaused, key, paused);
      return { key, paused };
    }
    case "set_prereleases": {
      const key = requireString(args, "key");
      const includePrereleases = requireBoolean(args, "includePrereleases");
      await run(d.setPrereleases, key, includePrereleases);
      return { key, includePrereleases };
    }
    case "set_template": {
      const key = requireString(args, "key");
      const template = requireString(args, "template");
      await run(d.setTemplate, key, template);
      return { key, template };
    }
    case "set_min_release_age": {
      const days = args?.days;
      await run(d.setMinReleaseAge, days);
      return { minReleaseAgeDays: days };
    }
    case "dismiss_access_review": {
      const key = requireString(args, "key");
      await run(d.dismissAccessReview, key);
      return { key, dismissed: true };
    }
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

export { MCP_RESOURCES };

export async function readResource(uri, deps = {}) {
  const map = {
    "extainium://tracked": "list_tracked",
    "extainium://installed": "list_installed",
    "extainium://environment": "get_environment",
    "extainium://share-list": "export_share_list",
  };
  const tool = map[uri];
  if (!tool) throw new Error(`Unknown MCP resource: ${uri}`);
  const data = await dispatchTool(tool, {}, deps);
  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function listToolsForSettings(mcp) {
  return MCP_TOOLS.filter((t) => t.readOnly || mcp.allowMutations).map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
}

// Manages the outbound loopback WebSocket connection from the MV3 service worker
// to the local on-demand stdio MCP adapter.
export function createMcpBridge(overrides = {}) {
  const WebSocketCtor = overrides.WebSocket ?? globalThis.WebSocket;
  const loadSettings = overrides.getMcpSettings ?? getMcpSettings;
  const dispatch = overrides.dispatchTool ?? dispatchTool;
  const alarms = overrides.alarms ?? (typeof chrome !== "undefined" ? chrome.alarms : null);
  const setTimer = overrides.setTimeout ?? setTimeout;
  const clearTimer = overrides.clearTimeout ?? clearTimeout;
  const version = overrides.version ?? (typeof chrome !== "undefined" && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : "0.0.0");
  const onStatusChange = typeof overrides.onStatusChange === "function" ? overrides.onStatusChange : null;

  let ws = null;
  let state = "disabled"; // "disabled" | "disconnected" | "connecting" | "connected"
  let lastError = null;
  let lastErrorCode = null;
  let activePort = MCP_DEFAULT_PORT;
  let connectedPort = null;
  let connectedToken = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let backoffIndex = 0;
  let generation = 0;

  function setError(message, code = null) {
    lastError = message;
    lastErrorCode = code;
  }

  function emitStatus() {
    if (!onStatusChange) return;
    try {
      onStatusChange(status());
    } catch {
      // Ignore listener errors.
    }
  }

  function clearTimers() {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer !== null) {
      clearTimer(pingTimer);
      pingTimer = null;
    }
  }

  function closeSocket(code = 1000, reason = "reconfigure") {
    clearTimers();
    connectedPort = null;
    connectedToken = null;
    if (ws) {
      const old = ws;
      ws = null;
      try {
        old.onopen = old.onmessage = old.onerror = old.onclose = null;
        if (old.readyState === 0 || old.readyState === 1) old.close(code, reason);
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
  }

  async function clearAlarm() {
    if (alarms && typeof alarms.clear === "function") {
      try {
        await alarms.clear(MCP_RECONNECT_ALARM);
      } catch {
        // Ignore alarm errors.
      }
    }
  }

  async function ensureAlarm() {
    if (alarms && typeof alarms.create === "function") {
      try {
        alarms.create(MCP_RECONNECT_ALARM, { periodInMinutes: 1 });
      } catch {
        // Ignore alarm errors.
      }
    }
  }

  // Browser WebSockets have no drain event. Stop this connection rather than
  // queuing more replies if the adapter is no longer reading.
  function send(socket, data) {
    if (socket !== ws || socket.readyState !== 1) return false;
    const text = JSON.stringify(data);
    try {
      if (socket.bufferedAmount >= 16 * 1024 * 1024) {
        setError("The local MCP adapter is not reading messages", "SEND_BUFFER_FULL");
      } else {
        socket.send(text);
        return true;
      }
    } catch (e) {
      setError(e.message, "SEND_FAILED");
    }
    closeSocket(4003, "Send failed");
    state = "disconnected";
    emitStatus();
    scheduleReconnect(generation);
    return false;
  }

  function schedulePing(gen, socket) {
    if (pingTimer !== null) clearTimer(pingTimer);
    pingTimer = setTimer(() => {
      if (gen !== generation || socket !== ws || socket.readyState !== 1) return;
      if (send(socket, { type: "ping", ts: Date.now() })) schedulePing(gen, socket);
    }, PING_INTERVAL_MS);
  }

  function scheduleReconnect(gen) {
    if (reconnectTimer !== null) clearTimer(reconnectTimer);
    const delay = RECONNECT_BACKOFF_MS[Math.min(backoffIndex, RECONNECT_BACKOFF_MS.length - 1)];
    backoffIndex = Math.min(backoffIndex + 1, RECONNECT_BACKOFF_MS.length - 1);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (gen !== generation) return;
      sync().catch(() => {});
    }, delay);
  }

  async function handleMessage(socket, gen, rawData) {
    let msg;
    try {
      msg = JSON.parse(typeof rawData === "string" ? rawData : String(rawData));
    } catch {
      closeSocket(CLOSE_MALFORMED_JSON, "Malformed JSON");
      state = "disconnected";
      setError("The local MCP adapter sent a frame that is not JSON", "MALFORMED_JSON");
      emitStatus();
      scheduleReconnect(gen);
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if ((msg.type === "welcome" && msg.protocol !== MCP_PROTOCOL_VERSION)
        || (msg.method !== undefined && !Number.isSafeInteger(msg.deadline))) {
      closeSocket(4004, "Bridge protocol 2 required");
      state = "disconnected";
      setError("Update the Extainium extension and adapter together", "PROTOCOL_MISMATCH");
      emitStatus();
      scheduleReconnect(gen);
      return;
    }
    if (msg.type === "pong" || msg.type === "welcome") return;
    if (msg.type === "ping") {
      if (gen === generation && socket === ws && socket.readyState === 1) {
        send(socket, { type: "pong", ts: msg.ts ?? Date.now() });
      }
      return;
    }

    const { id, method, params } = msg;
    if (id === undefined || typeof method !== "string") return;

    const reply = (payload) => {
      if (gen === generation && socket === ws && socket.readyState === 1) {
        send(socket, { id, ...payload });
      }
    };

    try {
      if (Date.now() >= msg.deadline) {
        reply({ error: { code: -32000, message: "Request expired before dispatch" } });
        return;
      }
      if (method === "tools/list") {
        const mcp = await loadSettings();
        reply({ result: { tools: listToolsForSettings(mcp) } });
      } else if (method === "tools/call") {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        const result = await dispatch(name, args, undefined, msg.deadline);
        reply({ result });
      } else if (method === "resources/list") {
        reply({ result: { resources: MCP_RESOURCES } });
      } else if (method === "resources/read") {
        const uri = params && params.uri;
        const result = await (overrides.readResource ?? readResource)(uri);
        reply({ result });
      } else {
        reply({ error: { code: -32601, message: `Unsupported bridge method: ${method}` } });
      }
    } catch (e) {
      reply({ error: { code: -32000, message: e instanceof Error ? e.message : String(e) } });
    }
  }

  async function sync({ forceReconnect = false } = {}) {
    const mcp = await loadSettings();
    activePort = mcp.port;
    if (!mcp.enabled || !mcp.token) {
      generation++;
      closeSocket();
      await clearAlarm();
      state = "disabled";
      setError(null);
      emitStatus();
      return status();
    }

    let port;
    try {
      port = validatePort(mcp.port);
    } catch (e) {
      // No retry: only a settings change repairs the port, and that syncs again.
      generation++;
      closeSocket();
      state = "disconnected";
      setError(e.message, e.code);
      emitStatus();
      await clearAlarm();
      return status();
    }

    await ensureAlarm();

    if (
      !forceReconnect
      && ws
      && (ws.readyState === 0 || ws.readyState === 1)
      && state !== "disabled"
      && connectedPort === mcp.port
      && connectedToken === mcp.token
    ) {
      return status();
    }

    const gen = ++generation;
    closeSocket();
    connectedPort = mcp.port;
    connectedToken = mcp.token;
    state = "connecting";
    setError(null);
    emitStatus();

    const url = `ws://127.0.0.1:${port}/extainium-mcp`;
    let socket;
    try {
      socket = new WebSocketCtor(url);
    } catch (e) {
      state = "disconnected";
      setError(e instanceof Error ? e.message : String(e));
      emitStatus();
      scheduleReconnect(gen);
      return status();
    }

    ws = socket;

    socket.onopen = () => {
      if (gen !== generation || socket !== ws) return;
      state = "connected";
      setError(null);
      backoffIndex = 0;
      emitStatus();
      if (send(socket, { type: "hello", protocol: MCP_PROTOCOL_VERSION, token: mcp.token, version })) {
        schedulePing(gen, socket);
      }
    };

    socket.onmessage = (event) => {
      if (gen !== generation || socket !== ws) return;
      handleMessage(socket, gen, event.data).catch((e) => {
        if (gen !== generation || socket !== ws) return;
        closeSocket(4003, "Message failed");
        state = "disconnected";
        setError(e.message, "MESSAGE_FAILED");
        emitStatus();
        scheduleReconnect(gen);
      });
    };

    socket.onerror = () => {
      if (gen !== generation || socket !== ws) return;
      setError(`Unable to reach local MCP adapter on 127.0.0.1:${port}`);
      emitStatus();
    };

    socket.onclose = (event) => {
      if (gen !== generation || socket !== ws) return;
      ws = null;
      clearTimers();
      state = "disconnected";
      if (event && event.code === 4001) {
        setError("Authentication failed: token mismatch with local MCP adapter");
      } else if (event?.code === 4004) {
        setError("Update the Extainium extension and adapter together", "PROTOCOL_MISMATCH");
      } else if (event && event.code === CLOSE_MALFORMED_JSON) {
        setError("The local MCP adapter received a frame that is not JSON", "MALFORMED_JSON");
      }
      emitStatus();
      scheduleReconnect(gen);
    };

    return status();
  }

  function status() {
    return { state, port: activePort, lastError, lastErrorCode };
  }

  function stop() {
    generation++;
    closeSocket();
    state = "disabled";
    setError(null);
    emitStatus();
    return clearAlarm();
  }

  function notifyResourceUpdated(uri) {
    return !!ws && send(ws, { type: "notification", method: "notifications/resources/updated", params: { uri } });
  }

  return { sync, status, stop, notifyResourceUpdated };
}
