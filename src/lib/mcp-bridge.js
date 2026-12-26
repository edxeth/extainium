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
  installRelease,
  installUpdate,
  installedOverview,
  previewAdd,
  previewList,
  removeRepo,
  setMinReleaseAge,
  setPaused,
  setPrereleases,
  setTemplate,
  trackInstalled,
  trackedView,
} from "./manager.js";
import { forgeOrigins, isForgeSource } from "./forges.js";
import { missingOriginsOf } from "./net.js";
import { parseSourceInput } from "./sources.js";
import { getSettings, withStateLock } from "./store.js";
import { MIN_RELEASE_AGE_MAX_DAYS, checkMinReleaseAge } from "./hold.js";

export const MCP_SETTINGS_KEY = "mcpSettings";
export const MCP_RECONNECT_ALARM = "mcp-reconnect";
export const MCP_DEFAULT_PORT = 18473;
export const MCP_PROTOCOL_VERSION = 1;

const MIN_PORT = 1024;
const MAX_PORT = 65535;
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
    enabled: !!obj.enabled,
    port: obj.port === undefined ? MCP_DEFAULT_PORT : obj.port,
    token: typeof obj.token === "string" ? obj.token : "",
    allowMutations: !!obj.allowMutations,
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
    if ("enabled" in patch) next.enabled = !!patch.enabled;
    if ("allowMutations" in patch) next.allowMutations = !!patch.allowMutations;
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

// Tool catalog shared with the stdio adapter. Mutating tools are marked
// readOnly: false and are rejected unless allowMutations is enabled.
export const MCP_TOOLS = Object.freeze([
  {
    name: "list_tracked",
    description: "List all extensions tracked by Extainium with update state, installed version, latest release, and errors.",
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
    description: "Get detailed information for a single tracked extension, including cached releases, template, and release notes.",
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
    description: "Preview adding an extension from GitHub, GitLab, Forgejo, Chrome Web Store, Edge Add-ons, or a CRX update URL without modifying state.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        input: { type: "string", description: "Repo (owner/repo), URL, Chrome Web Store URL/ID, or update XML URL." },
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
    description: "List all tracked extensions that currently have a pending permission/access review or identity change, including the exact added permissions, host permissions, and content scripts.",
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
    description: "Check for updates for one tracked extension (by key) or all tracked extensions (when key is omitted). Requires mutating MCP tools to be enabled.",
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
    description: "Start tracking a new extension by repo, URL, or store ID. Requires mutating MCP tools to be enabled and host access already granted if needed.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        input: { type: "string", description: "Repo (owner/repo), URL, Chrome Web Store URL/ID, or update XML URL." },
        assetName: { type: "string", description: "Optional release asset filename to derive the template from. Requires tag." },
        tag: { type: "string", description: "Tag of the release that holds assetName. Required with assetName, not allowed without it." },
      },
      required: ["input"],
      additionalProperties: false,
    },
  },
  {
    name: "install_update",
    description: "Hand off the latest available update for a tracked extension to the browser. Never bypasses access review or browser confirmation prompts.",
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
    description: "Hand off a specific release tag (or latest build for non-release sources) of a tracked extension to the browser. Never bypasses access review or browser prompts.",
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
    description: "Start tracking an already-installed browser extension by its extension ID.",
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
    description: "Stop tracking an extension in Extainium (optionally also uninstalling it from the browser).",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Tracked extension key." },
        uninstall: { type: "boolean", description: "Also request browser uninstall (default false)." },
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
        template: { type: "string", description: "Asset filename template (e.g. 'ext-<VER>.zip')." },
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
    description: "Dismiss a pending permission access review notice on a tracked extension.",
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
  installUpdate,
  installRelease,
  trackInstalled,
  removeRepo,
  setPaused,
  setPrereleases,
  setTemplate,
  setMinReleaseAge,
  dismissAccessReview,
  getMcpSettings,
};

export async function dispatchTool(name, args = {}, deps = DEFAULT_DISPATCH_DEPS) {
  const d = { ...DEFAULT_DISPATCH_DEPS, ...deps };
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
        .filter((v) => v.record.accessReview || v.record.identityChange)
        .map((v) => ({
          key: v.key,
          title: v.title,
          state: v.state,
          installedVersion: v.ext?.version || v.record.installed?.version || null,
          latestTag: v.latest?.tag || null,
          identityChange: v.record.identityChange || null,
          accessReview: v.record.accessReview || null,
        }));
      return { count: pending.length, pending };
    }
    case "import_share_list": {
      const text = requireString(args, "text");
      const added = [];
      const skipped = [];
      const failed = [];
      for (const item of await d.previewList(text)) {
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
          added.push({ input, key: await d.addListEntry(item.entry) });
        } catch (e) {
          // One entry's failure (nothing of it stays tracked) does not stop the others.
          failed.push({ input, key, error: e instanceof Error ? e.message : String(e), origins: neededOriginsOf(e) });
        }
      }
      return { added, skipped, failed };
    }
    case "check_updates": {
      const key = args && args.key !== undefined ? requireString(args, "key") : null;
      if (key) {
        await d.checkRepo(key);
        const view = (await d.trackedView()).find((v) => v.key === key);
        return { checked: [key], extension: view ? sanitizeTrackedView(view) : null };
      }
      await d.checkAll();
      const views = await d.trackedView();
      return { checkedCount: views.length, extensions: views.map(sanitizeTrackedView) };
    }
    case "add_extension": {
      const input = requireString(args, "input");
      const assetChoice = args.assetName !== undefined || args.tag !== undefined
        ? { name: requireString(args, "assetName"), tag: requireString(args, "tag") }
        : null;
      // addRepo assumes a forge project's instance is granted: its error for a missing one names no origins.
      const parsed = parseSourceInput(input);
      const missing = isForgeSource(parsed.source) ? await missingOriginsOf(forgeOrigins(parsed)) : [];
      if (missing.length) return { added: false, ...permissionNeeded(missing) };
      try {
        const key = await d.addRepo(input, assetChoice);
        return { added: true, key, result: key };
      } catch (e) {
        const origins = neededOriginsOf(e);
        if (!origins.length) throw e;
        return { added: false, ...permissionNeeded(origins) };
      }
    }
    case "install_update": {
      const key = requireString(args, "key");
      const views = await d.trackedView();
      const view = views.find((v) => v.key === key);
      if (!view) throw new Error(`Tracked extension not found: ${key}`);
      if (view.needsOrigins && view.needsOrigins.length) {
        return {
          handedOff: false,
          needsPermission: true,
          origins: view.needsOrigins,
          message: `Host permission required (${view.needsOrigins.join(", ")}). Open Extainium Options to grant access.`,
        };
      }
      if (view.record && view.record.accessReview) {
        return {
          handedOff: false,
          needsAccessReview: true,
          accessReview: view.record.accessReview,
          message: "This update requests new permissions. Review and confirm it in Extainium.",
        };
      }
      const res = await d.installUpdate(key);
      if (!res) {
        return { handedOff: false, alreadyUpToDate: true, state: view.state };
      }
      if (res.accessReview) {
        return {
          handedOff: false,
          needsAccessReview: true,
          accessReview: res.accessReview,
          message: "This update requests new permissions. Review and confirm it in Extainium.",
        };
      }
      return {
        handedOff: true,
        extensionId: res.extensionId,
        version: res.version,
        name: res.name,
        message: "CRX handed off to the browser. Confirm the browser install prompt if shown.",
      };
    }
    case "install_release": {
      const key = requireString(args, "key");
      const tag = args && args.tag !== undefined ? requireString(args, "tag") : undefined;
      const views = await d.trackedView();
      const view = views.find((v) => v.key === key);
      if (!view) throw new Error(`Tracked extension not found: ${key}`);
      if (view.needsOrigins && view.needsOrigins.length) {
        return {
          handedOff: false,
          needsPermission: true,
          origins: view.needsOrigins,
          message: `Host permission required (${view.needsOrigins.join(", ")}). Open Extainium Options to grant access.`,
        };
      }
      // Never pass acceptAccess from MCP — access review must remain human-in-the-loop.
      const res = await d.installRelease(key, tag);
      if (res && res.accessReview) {
        return {
          handedOff: false,
          needsAccessReview: true,
          accessReview: res.accessReview,
          message: "This release requests new permissions. Review and confirm it in Extainium.",
        };
      }
      return {
        handedOff: true,
        extensionId: res.extensionId,
        version: res.version,
        name: res.name,
        message: "CRX handed off to the browser. Confirm the browser install prompt if shown.",
      };
    }
    case "track_installed": {
      const extensionId = requireString(args, "extensionId");
      try {
        const key = await d.trackInstalled(extensionId);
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
      await d.removeRepo(key, uninstall);
      return { removed: true, key, uninstalled: uninstall };
    }
    case "set_paused": {
      const key = requireString(args, "key");
      const paused = requireBoolean(args, "paused");
      await d.setPaused(key, paused);
      return { key, paused };
    }
    case "set_prereleases": {
      const key = requireString(args, "key");
      const includePrereleases = requireBoolean(args, "includePrereleases");
      await d.setPrereleases(key, includePrereleases);
      return { key, includePrereleases };
    }
    case "set_template": {
      const key = requireString(args, "key");
      const template = requireString(args, "template");
      await d.setTemplate(key, template);
      return { key, template };
    }
    case "set_min_release_age": {
      const days = checkMinReleaseAge(args && args.days);
      await d.setMinReleaseAge(days);
      return { minReleaseAgeDays: days };
    }
    case "dismiss_access_review": {
      const key = requireString(args, "key");
      await d.dismissAccessReview(key);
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
  let activePort = MCP_DEFAULT_PORT;
  let reconnectTimer = null;
  let pingTimer = null;
  let backoffIndex = 0;
  let generation = 0;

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

  function closeSocket() {
    clearTimers();
    if (ws) {
      const old = ws;
      ws = null;
      try {
        old.onopen = old.onmessage = old.onerror = old.onclose = null;
        if (old.readyState === 0 || old.readyState === 1) old.close(1000, "reconfigure");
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

  function schedulePing(gen, socket) {
    if (pingTimer !== null) clearTimer(pingTimer);
    pingTimer = setTimer(() => {
      if (gen !== generation || socket !== ws || socket.readyState !== 1) return;
      try {
        socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      } catch {
        // onclose will handle reconnect.
      }
      schedulePing(gen, socket);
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
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "pong" || msg.type === "welcome") return;
    if (msg.type === "ping") {
      if (gen === generation && socket === ws && socket.readyState === 1) {
        socket.send(JSON.stringify({ type: "pong", ts: msg.ts ?? Date.now() }));
      }
      return;
    }

    const { id, method, params } = msg;
    if (id === undefined || typeof method !== "string") return;

    const reply = (payload) => {
      if (gen === generation && socket === ws && socket.readyState === 1) {
        socket.send(JSON.stringify({ id, ...payload }));
      }
    };

    try {
      if (method === "tools/list") {
        const mcp = await loadSettings();
        reply({ result: { tools: listToolsForSettings(mcp) } });
      } else if (method === "tools/call") {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        const result = await dispatch(name, args);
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
      lastError = null;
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
      lastError = e.message;
      emitStatus();
      await clearAlarm();
      return status();
    }

    await ensureAlarm();

    if (!forceReconnect && ws && (ws.readyState === 0 || ws.readyState === 1) && state !== "disabled") {
      return status();
    }

    const gen = ++generation;
    closeSocket();
    state = "connecting";
    lastError = null;
    emitStatus();

    const url = `ws://127.0.0.1:${port}/extainium-mcp`;
    let socket;
    try {
      socket = new WebSocketCtor(url);
    } catch (e) {
      state = "disconnected";
      lastError = e instanceof Error ? e.message : String(e);
      emitStatus();
      scheduleReconnect(gen);
      return status();
    }

    ws = socket;

    socket.onopen = () => {
      if (gen !== generation || socket !== ws) return;
      state = "connected";
      lastError = null;
      backoffIndex = 0;
      emitStatus();
      try {
        socket.send(JSON.stringify({
          type: "hello",
          protocol: MCP_PROTOCOL_VERSION,
          token: mcp.token,
          version,
        }));
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        emitStatus();
      }
      schedulePing(gen, socket);
    };

    socket.onmessage = (event) => {
      if (gen !== generation || socket !== ws) return;
      handleMessage(socket, gen, event.data).catch(() => {});
    };

    socket.onerror = () => {
      if (gen !== generation || socket !== ws) return;
      lastError = `Unable to reach local MCP adapter on 127.0.0.1:${port}`;
      emitStatus();
    };

    socket.onclose = (event) => {
      if (gen !== generation || socket !== ws) return;
      ws = null;
      clearTimers();
      state = "disconnected";
      if (event && event.code === 4001) {
        lastError = "Authentication failed: token mismatch with local MCP adapter";
      }
      emitStatus();
      scheduleReconnect(gen);
    };

    return status();
  }

  function status() {
    return { state, port: activePort, lastError };
  }

  function stop() {
    generation++;
    closeSocket();
    state = "disabled";
    lastError = null;
    emitStatus();
    return clearAlarm();
  }

  function notifyResourceUpdated(uri) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify({
        type: "notification",
        method: "notifications/resources/updated",
        params: { uri },
      }));
      return true;
    } catch {
      return false;
    }
  }

  return { sync, status, stop, notifyResourceUpdated };
}
