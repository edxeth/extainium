export const MCP_RESOURCES = Object.freeze([
  {
    uri: "extainium://tracked",
    name: "Tracked Extensions",
    description: "Live sanitized list of all extensions tracked by Extainium.",
    mimeType: "application/json",
  },
  {
    uri: "extainium://installed",
    name: "Installed Extensions",
    description: "Live list of extensions installed in the browser and their tracking status.",
    mimeType: "application/json",
  },
  {
    uri: "extainium://environment",
    name: "Extainium Environment",
    description: "Browser platform, version, and safe Extainium settings.",
    mimeType: "application/json",
  },
  {
    uri: "extainium://share-list",
    name: "Shareable Extension List",
    description: "Safe shareable extension list JSON (no signing keys or tokens).",
    mimeType: "application/json",
  },
]);
