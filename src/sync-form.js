import { getSyncConfig, previewSyncPull, requirePassphrase, setSyncConfig, syncOrigins, syncPull, syncPush, whenQueued } from "./lib/manager.js";
import { plural, requestOrigins } from "./ui-logic.js";

export function bindSyncForm($, act, say, showImportResult) {
  let previousGistId = "";
  // The refused push that Force push may repeat: { config, force }, or null.
  let conflict = null;
  function setConflict(next) {
    conflict = next;
    $("syncForcePush").hidden = !next;
  }
  function updateSyncProviderUI() {
    const provider = $("syncProvider")?.value || "gist";
    if ($("syncGistFields")) $("syncGistFields").hidden = provider !== "gist";
    if ($("syncWebDavFields")) $("syncWebDavFields").hidden = provider !== "webdav";
  }

  function readSyncFormConfig() {
    return {
      provider: $("syncProvider").value,
      gistId: $("syncGistId").value.trim(),
      webdavUrl: $("syncWebDavUrl").value.trim(),
      webdavUser: $("syncWebDavUser").value.trim(),
    };
  }

  getSyncConfig().then((cfg) => {
    if (!$("syncProvider")) return;
    $("syncProvider").value = cfg.provider || "gist";
    previousGistId = cfg.gistId;
    $("syncGistId").value = cfg.gistId;
    $("syncWebDavUrl").value = cfg.webdavUrl || "";
    $("syncWebDavUser").value = cfg.webdavUser || "";
    updateSyncProviderUI();
    if (cfg.lastSyncAt) {
      say("syncStatus", `Last ${cfg.lastSyncAction || "sync"}: ${new Date(cfg.lastSyncAt).toLocaleString()}`);
    }
  });

  if ($("syncProvider")) $("syncProvider").addEventListener("change", updateSyncProviderUI);
  if ($("syncForm")) {
    $("syncForm").addEventListener("submit", (e) => {
      e.preventDefault();
      act(e.submitter, async () => {
        const config = readSyncFormConfig();
        await setSyncConfig(config, previousGistId);
        if (config.provider === "gist") previousGistId = config.gistId;
        return "Sync settings saved.";
      }, "syncStatus");
    });
  }

  // A conflict is about one destination: another one needs its own push first.
  for (const id of ["syncProvider", "syncGistId", "syncWebDavUrl", "syncWebDavUser"]) {
    $(id).addEventListener("input", () => setConflict(null));
  }

  async function push(pass, options) {
    setConflict(null);
    try {
      return await syncPush(pass, options);
    } catch (e) {
      const unchanged = JSON.stringify(readSyncFormConfig()) === JSON.stringify(options.config);
      if (e.code === "sync-conflict" && unchanged) setConflict({ config: options.config, force: e.force });
      throw e;
    }
  }

  // On a click of button id: run(passphrase, options) with the form as it was
  // at the click, then show(its result, config).
  function bindTransfer(id, run, show, choose = () => ({ config: readSyncFormConfig() })) {
    $(id).addEventListener("click", (e) =>
      act(e.currentTarget, async (wait) => {
        const { config, force } = choose();
        const pass = $("syncPassphrase").value;
        requirePassphrase(pass);
        const options = { config, force, previousGistId, webdavPassword: $("syncWebDavPass").value };
        await requestOrigins(syncOrigins(config), true);
        return show(await whenQueued(wait, () => run(pass, options)), config);
      }, "syncStatus")
    );
  }
  const place = (res) => (res.provider === "webdav" ? "WebDAV" : "GitHub Gist");

  function showPush(res, config) {
    if (res.provider === "webdav") return "Encrypted backup pushed to WebDAV.";
    previousGistId = res.gistId;
    if ($("syncGistId").value.trim() === config.gistId) $("syncGistId").value = res.gistId;
    return `Encrypted backup pushed to secret Gist ${res.gistId}.`;
  }
  bindTransfer("syncPush", push, showPush);
  bindTransfer("syncForcePush", push, showPush, () => conflict);

  bindTransfer("syncPreview", previewSyncPull, (res) => {
    const changed = res.remoteUpdatedAt ? `, changed ${new Date(res.remoteUpdatedAt).toLocaleString()}` : "";
    const warnings = res.warnings.length ? ` ${plural(res.warnings.length, "warning", "warnings")}: ${res.warnings.join(" ")}` : "";
    return `Backup on ${place(res)}${changed}: ${plural(res.totalRepos, "extension", "extensions")} (${res.newRepos} new, ${res.existingRepos} already tracked). Nothing was imported.${warnings}`;
  });

  bindTransfer("syncPull", syncPull, async (res, config) => {
    if (res.provider === "gist") previousGistId = config.gistId;
    setConflict(null);
    await showImportResult(res);
    return `Encrypted backup pulled from ${place(res)} (${plural(res.count, "extension", "extensions")} imported).`;
  });
}
