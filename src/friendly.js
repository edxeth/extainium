// Maps the lib's developer error messages ("<operation> <subject>: <cause>") to
// a plain sentence with the next step. The raw message stays as a detail line.
// Patterns match the stable parts of the messages in src/lib/*.js.

const hostOf = (origin) => origin.replace(/^[a-z]+:\/\//, "").replace(/\/\*?$/, "");
// The stores' hosts read as "the Chrome Web Store" and "Microsoft Edge Add-ons"
// (its update service and its CRX delivery host); another server by its host name.
const serverName = (host) => (/(?:^|\.)(?:google\.com|googleusercontent\.com)$/.test(host) ? "the Chrome Web Store"
  : /^(?:edge\.microsoft\.com|msedgeextensions\.sf\.tlu\.dl\.delivery\.mp\.microsoft\.com)$/.test(host) ? "Microsoft Edge Add-ons" : host);
// serverName at the start of a sentence.
const ServerName = (host) => serverName(host).replace(/^the /, "The ");
// " as <key>" for a GitHub repo; a store, self-hosted or forge key is not worth reading.
const asKey = (key) => (/^(?:cws|url|gitlab|forgejo):/.test(key) ? "" : ` as ${key}`);

// A popup row or card without a retry button passes null.
const retryHint = ({ retry }) => retry === null ? "See the details below." : `Tap ${retry || "Update"} to retry.`;

const RULES = [
  [/^HTTP (\d+) from (\S+)$/, (m) =>
    `The request to ${m[2]} failed (HTTP ${m[1]}). Check the URL and try again.`],
  [/^read file name of /, () =>
    "Use a URL with a valid .crx or .zip file name, or provide filename in the JSON feed."],
  [/^fetch custom JSON /, () =>
    "The custom feed did not provide valid release details. Check the JSON feed."],
  // sharelist.js parseShareList / manager.js addListEntry, saveList. First: an
  // invalid line's message quotes the line, which may hold any words.
  [/^line \d+: longer than \d+ characters/, () => "This line is too long for a link, owner/repo or extension ID."],
  [/^line \d+: /, () => "Not a GitHub, GitLab or Codeberg project, a store link or an extension ID."],
  [/^entry #\d+: |^add list entry: /, () => "This entry is damaged, or not one this Extainium knows."],
  [/^import list: this is a backup file/, () => "This is a backup file. Import it under Backup."],
  [/^import list: version .* a newer Extainium/, () => "A newer Extainium made this list. Update Extainium, then import it again."],
  [/^import list: no entries/, () => "There is nothing to import. Put one link, owner/repo or extension ID on each line."],
  [/^import list: (?:the file has \d+ bytes|more than \d+ characters)/, () => "This is too large for a list. Split it into smaller lists."],
  [/^import list: more than (\d+) entries/, (m) => `The list is too long: import at most ${m[1]} entries at a time.`],
  [/^import list: /, () => "This is not an Extainium list. Choose a file made with Export list, or paste one link per line."],
  [/^save list /, () => "The list was not saved: the browser did not start the download. Tap Export list to try again."],
  // manager.js installRollback
  [/^rollback \S+: version (\S+) is lower than the installed (\S+)$/, (m) =>
    `The browser does not install ${m[1]} over the newer ${m[2]}, so nothing was installed.`],
  [/^rollback \S+: cached build not found/, () =>
    "That build is no longer cached, so nothing was installed. Choose another one under More."],
  // forges.js (GitLab, Forgejo): "fetch <key> releases: ...", before GitHub's rules,
  // whose wording they share. Keys read gitlab:<host>/<path>, forgejo:<host>/<owner>/<repo>.
  [/fetch (?:gitlab|forgejo):\S+ releases: (\S+) API rate limit exceeded(?: until (.+))?$/, (m) =>
    `${m[1]} limits how often Extainium may ask without an account. Try again ${m[2] ? `after ${m[2]}` : "later"}.`],
  [/fetch (?:gitlab|forgejo):([^/\s]+)\/(\S+) releases: HTTP 404/, (m) =>
    `${m[2]} was not found on ${m[1]}. Check the link; private projects are not supported.`],
  [/fetch (?:gitlab|forgejo):([^/\s]+)\/\S+ releases: HTTP (\d+)/, (m) =>
    `${m[1]} did not answer (HTTP ${m[2]}). Try again later.`],
  [/(?:fetch (?:gitlab|forgejo):\S+ releases|^download .+?): cannot reach (\S+) \(/, (m) =>
    `Cannot reach ${m[1]}. Check the connection, then try again.`],
  [/fetch (?:gitlab|forgejo):([^/\s]+)\/\S+ releases: (?:the answer is not|release #\d+ has no tag|next page link leaves)/, (m) =>
    `${m[1]} sent an answer Extainium cannot use. Try again later.`],
  [/^download .+?: not an https URL: /, () =>
    "This release file is not offered over https, so Extainium does not download it."],
  // forges.js parseForgeInput
  [/^parse source: a self-hosted forge must be reached over https/, () =>
    "Extainium reaches a self-hosted GitLab or Forgejo only over https. Use its https link."],
  [/^parse source: (?:no project path in the|more than \d+ path levels in the|.+ is a page of \S+, not a project|.+ is not a project or group name|not a link to a project|a link with a user name)/, () =>
    "Paste the project's own link, for example https://gitlab.com/group/project or https://codeberg.org/owner/repo."],
  [/^parse source: .* is not a GitHub, GitLab or Codeberg link/, () =>
    "Extainium knows github.com, gitlab.com and codeberg.org links. For a self-hosted GitLab or Forgejo, write gitlab: or forgejo: before its https link."],
  // github.js: RateLimitError
  [/rate limit exhausted until (.+?) \(/, (m) =>
    `GitHub's request limit is used up until ${m[1]}. Try again then, or add a GitHub token under Files & settings.`],
  [/^fetch (\S+) releases: HTTP 404/, (m) =>
    `${m[1]} was not found on GitHub. Check the owner/repo spelling; private repositories are not supported.`],
  [/^fetch \S+ releases: HTTP 401/, () =>
    "GitHub rejected the token. Replace or clear it under Files & settings."],
  [/^fetch \S+ releases: HTTP (\d+)/, (m) =>
    `GitHub did not answer the request (HTTP ${m[1]}). Try again later.`],
  // net.js fetchFrom: "check <key>: cannot reach <host> (<fetch error>)", also inside install and download, and as "preview <key>: ...".
  [/(?:^|: )(?:check|download|preview) (?:cws|url):\S+(?: \S+)?: cannot reach (\S+) \(/, (m) =>
    `Cannot reach ${serverName(m[1])}. Check the connection, then try again.`],
  // fetch() itself: offline, DNS, blocked. Names the server when the message says which.
  [/failed to fetch|networkerror|network error|load failed/i, (m, ctx, raw) =>
    `Cannot reach ${/google\.com|googleusercontent|\bcws\b|web ?store/i.test(raw) ? "the Chrome Web Store"
      : /github/i.test(raw) || !/https?:\/\/|\burl:/.test(raw) ? "GitHub" : "the update server"}. Check the connection, then try again.`],

  // ---- Sources (Chrome Web Store, self-hosted update URLs) ----
  // Patterns follow the messages of src/lib/manager.js and src/lib/sources.js (sources-lib
  // report, "New error messages"). A failed install re-checks first, so check messages can
  // arrive wrapped as "install <key>: check <key>: ...": those rules are not anchored.
  // The UI's own message when the permission prompt was declined (options.js requestOrigins).
  [/^grant access: (.+) was not granted/, (m) =>
    `Extainium was not allowed to reach ${m[1]}, so nothing changed. Try again and choose Allow.`],
  // net.js fetchFrom: the server redirects somewhere Extainium may not go.
  [/(\S+) redirects, and the browser does not say where, so it is not followed/, (m) =>
    `${ServerName(m[1])} forwards to an address this browser does not report, so Extainium does not follow it. Try again later.`],
  [/(\S+) redirects to (\S+), and there is no host permission for (\S+(?:, \S+)*)$/, (m) =>
    `${ServerName(m[1])} forwards to ${m[2]}. Allow Extainium to reach ${m[3].split(", ").map(hostOf).join(" and ")} when the browser asks, then check again.`],
  [/(\S+) redirects to (\S+), which is not an https URL/, (m) =>
    `${ServerName(m[1])} forwards to an address that is not https, so Extainium does not follow it.`],
  // check or install without the host permission (e.g. a record restored from a backup).
  [/: no host permission for (\S+(?:, \S+)*)$/, (m) =>
    `Extainium needs access to ${m[1].split(", ").map(hostOf).join(" and ")}, so nothing was checked or installed. Try again and choose Allow when the browser asks.`],
  // sources.js parseSourceInput
  [/^parse source: no extension ID .* in the Chrome Web Store link/, () =>
    "That Chrome Web Store link has no extension ID. Copy the link from the extension's own store page."],
  [/^parse source: .* is not an extension ID/, () =>
    "An extension ID has exactly 32 letters from a to p. Check the ID, or paste the store link instead."],
  // the update server is down or refuses
  [/(?:^|: )(?:check|preview) (?:cws|url):\S+: HTTP (\d+) from (\S+)/, (m) =>
    `${ServerName(m[2])} did not answer (HTTP ${m[1]}). Try again later.`],
  [/^download (?:cws|url):\S+ \S+: HTTP (\d+) from (\S+)/, (m, ctx) =>
    `The download from ${serverName(m[2])} failed (HTTP ${m[1]}). ${retryHint(ctx)}`],
  // store answers about the extension itself
  [/the Chrome Web Store does not know this extension/, () =>
    "The Chrome Web Store does not know this extension. It was removed from the store, or the ID is wrong."],
  [/^install cws:\S+: the Chrome Web Store offers no build of this extension to this browser/, () =>
    "The Chrome Web Store does not offer this extension to this browser. It may need a newer browser, still use Manifest V2, or be unlisted."],
  [/^install url:\S+: (\S+) offers no build of this extension to this browser/, (m) =>
    `${m[1]} offers no build of this extension to this browser, so there is nothing to install.`],
  [/^install url:\S+: the update server offers nothing newer than the installed version (\S+)/, (m) =>
    `Version ${m[1]} is already the newest one its update server offers.`],
  [/(?:^|: )(?:check|preview) url:\S+: (\S+) lists no update for this extension/, (m) =>
    `${ServerName(m[1])} does not list this extension in its update feed. The author may have moved it; check the extension's homepage.`],
  [/the announced codebase is not an https URL/, () =>
    "The update server points to a download that is not https, so Extainium does not use it."],
  // an answer that does not parse strictly or does not fit the request
  [/parse update manifest:|the update server's answer (?:lists extension|has no entry)|the update server answered (?:updatecheck )?status|the update server's answer has no <updatecheck>|the announced (?:version|size|hash_sha256) is not|the update server announced no (?:size|hash_sha256)|does not fit a URL of/, () =>
    "The update server sent an answer Extainium cannot use. Try again later; if it stays, the extension's update feed has changed."],
  // the download is not what the server announced
  [/^install (?:cws|url):\S+: (?:downloaded \d+ bytes, the update server announced|the download's sha256 \S+ does not match)/, (m, ctx) =>
    `The download was incomplete or changed on the way, so it was not installed. ${retryHint(ctx)}`],
  [/^install (?:cws|url):\S+: the download from (\S+) is not a CRX file/, (m) =>
    `${ServerName(m[1])} sent something that is not an extension file, so nothing was installed. Try again later.`],
  [/no proof is signed with Google's publisher key|publisher proof/, () =>
    "This file is not signed by the Chrome Web Store, so it was not installed."],
  [/^install (?:cws|url):\S+: the CRX installs as extension \S+, not as/, () =>
    "The download belongs to a different extension than the tracked one, so it was not installed."],
  [/^install (?:cws|url):\S+: the CRX holds version "([^"]*)", the update server announced (\S+)/, (m) =>
    `The download holds version ${m[1]}, not the announced ${m[2]}, so it was not installed. Try again later.`],
  [/^install (?:cws|url):\S+: not a GitHub repo, so there is no release/, () =>
    "Store and self-hosted extensions install only their newest version."],
  [/^(?:set template|set pre-releases) of \S+: \S+ is not a GitHub repo|^add repo: .+ is not a GitHub repo, so it has no release asset to choose/, () =>
    "Store and self-hosted extensions have no release files to choose from."],
  // tracking and linking installed extensions (Installed tab, Add)
  // One record per extension ID (issue #12): a new ID that a confirmation or a
  // chosen release's install would claim belongs to another record meanwhile.
  // Both also come from a local file signed with the repo's key (installFile),
  // with the same wording, so the remedy fits a release asset and a file alike.
  [/^confirm identity change of \S+: extension \S+ is already tracked as ([^\s;]+)/, (m) =>
    `The new ID is already tracked${asKey(m[1])}, so it was not adopted. Install a different file, or remove that card first.`],
  [/^install \S+(?: \S+)?: extension \S+ is already tracked as ([^\s;]+)/, (m) =>
    `This file belongs to an extension that is already tracked${asKey(m[1])}, so nothing was installed. Install a different file, or remove that card first.`],
  // add, link, track (also a tracked file) and any other operation that refuses a second record of an ID
  [/(?:^|: )extension \S+ is already tracked as ([^\s;]+)/, (m) =>
    `This extension is already tracked${asKey(m[1])}. Its card is on the Extensions tab.`],
  [/^(?:add repo|track \S+|link \S+ to \S+): (?:cws|url):\S+ is already tracked/, () =>
    "This extension is already tracked. Its card is on the Extensions tab."],
  // manager.js addRepo with the Add preview's file choice
  [/^add repo: the asset choice for \S+ is not \{ name, tag \}/, () =>
    "That file choice is not valid, so nothing was added. Tap Add again and choose a file."],
  [/^add repo: release \S+ of \S+ has no file /, () =>
    "That release file is no longer there. Tap Add again to see the current files."],
  [/^add repo: the file name template .* does not select exactly one file to install/, () =>
    "That file can no longer be told apart from the release's other files. Tap Add again and choose a file."],
  [/^track \S+: no installed extension has this ID/, () =>
    "This extension is no longer installed, so nothing was tracked."],
  [/^link \S+ to \S+: no installed extension has this ID/, () =>
    "This extension is no longer installed, so nothing was linked."],
  [/^track \S+: (.+) cannot be tracked through its own update server: the browser provides it/, (m) =>
    `${m[1]} is provided by the browser, so Extainium does not update it.`],
  [/^track \S+: (.+) cannot be tracked through its own update server: it has no update URL/, (m) =>
    `${m[1]} has no update server of its own. Use Link repo to follow its releases instead.`],
  [/^track \S+: (.+) cannot be tracked through its own update server: its update URL is not https/, (m) =>
    `${m[1]} updates over plain http, which Extainium does not trust. Use Link repo to follow its releases instead.`],
  [/^link \S+ to \S+: (.+) is provided by the browser$/, (m) =>
    `${m[1]} is provided by the browser, so it cannot be linked to a repo.`],
  [/^link \S+ to \S+: (.+) updates from its own update URL \S+; track it instead/, (m) =>
    `${m[1]} updates from its own server. Use Track instead.`],
  [/^link \S+: not a supported repository:/, () =>
    "Enter the extension's repository as owner/repo for GitHub, or paste a GitHub, GitLab or Forgejo link."],
  [/(?:^|: )read browser version:/, () =>
    "Extainium could not read this browser's version, which the Chrome Web Store check needs. Report this with the details below."],
  // ---- end of Sources ----

  // releases.js parseRepo
  [/^parse repo:/, () =>
    "Enter a repository as owner/repo or a github.com URL, for example gorhill/uBlock."],
  [/^(?:add repo|track \S+|link \S+ to \S+): (\S+) is already tracked/, (m) => `${m[1]} is already tracked.`],
  // manager.js: the repo was removed while its install or key ran
  [/^(?:install|sign) (\S+): the repo is no longer tracked/, (m) =>
    `${m[1]} is no longer tracked, so nothing was installed. Add it again to install it.`],
  [/^get tracked repo: "([^"]+)" is not tracked/, (m) =>
    `${m[1]} is no longer tracked, so nothing was installed. Add it again to install it.`],
  // manager.js installFile with a file key that is gone (e.g. moved to a tracked repo meanwhile)
  [/(?:^|: )no file key is stored for extension (\S+)/, (m) =>
    `The key of extension ${m[1]} is no longer stored. Choose the key again: once that extension is tracked, its key is listed under its repo.`],
  [/^track \S+: the file's key \(extension \S+\) is already the signing key of (\S+)/, (m) =>
    `That file's key already belongs to ${m[1]}. Track the file under ${m[1]} or sign it with another key.`],
  [/^confirm identity change of \S+: no identity change is pending/, () =>
    "There is no extension ID change waiting to be confirmed."],
  [/^migrate storage: unknown schema/, () =>
    "Extainium's saved data uses a format this version does not know. Update Extainium to a version that supports this data format."],
  [/^fetch \S+ releases: next page link leaves /, () =>
    "GitHub sent a repository link Extainium cannot follow. Try again later."],
  [/signing key was replaced meanwhile; try again/, () => "The signing key changed while this ran. Try again."],
  // manager.js saveBackup: the browser refused to start the download
  [/^save backup /, () => "The backup was not saved: the browser did not start the download. Tap Export to try again."],
  // store.js backup (before the template rule: a backup can carry a bad template)
  [/^import backup|^backup /, () =>
    "This file is not an Extainium backup, or it is damaged. Choose a file made with Export."],
  // hold.js checkMinReleaseAge (Files & settings > Updates)
  [/^set minimum release age: not a whole number of days from 0 to (\d+)/, (m) => `Enter a whole number of days from 0 to ${m[1]}; 0 offers updates at once.`],
  // manager.js refuseHeld: the card's Update after a pause or a longer wait took effect
  [/^install (\S+): updates are paused/, (m) => `Updates of ${m[1]} are paused, so nothing was installed. Turn off Pause updates under More to update.`],
  [/^install \S+: (\S+) is held back until (\S+) \(minimum release age\)/, (m) =>
    `${m[1]} is not offered before ${new Date(m[2]).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}, so nothing was installed. Files & settings sets how long new versions wait.`],
  // manager.js setPaused
  [/^pause updates of \S+: not true or false/, () => "Pause updates could not be changed. Reload the page and try again."],
  // releases.js asset template
  [/^(?:derive )?asset template:/, () =>
    "That file name template is not valid. Use {version} for the version and * for any text, for example uBlock0_{version}.chromium.zip."],
  // manager.js install guards
  [/confirm the identity change first/, () =>
    "This release installs as a separate extension. Tap Use the new ID on the card first, or choose another asset."],
  [/^install \S+: no release has an asset matching|^install \S+: no release /, () =>
    "No release has a file that matches the template. Choose the asset again under More."],
  [/^install \S+ \S+: template .* matches \d+ assets/, () =>
    "The template matches several files in this release. Choose the asset under More."],
  [/^install .*: tracked repo .* has no signing key/, () =>
    "That repo has no signing key yet. Sign the file with a new key instead."],
  [/^track \S+: a different signing key/, () =>
    "This repo already has another signing key, so the file cannot be tracked with it. Install the file again, signed with that repo's key."],
  // crx.js verifyCrx: the CRX's signature does not check out (before the download rule,
  // which keeps GitHub's digest check)
  [/^verify (?!zip:).*?: (?:the header has no signed crx_id|the signed crx_id has|an? (?:RSA|ECDSA) proof lacks|the key of (?:RSA|ECDSA) proof|the (?:RSA|ECDSA) signature of key|no proof's key derives)/, () =>
    "The file's signature does not check out: it may be damaged or tampered with, so it was not installed. Download it again, or ask its author."],
  // github.js getBytes / verify, install.js downloads
  [/^download \S+(?: \S+)?: interrupted$/, () =>
    "The download was interrupted, so nothing was installed. Check the connection, then try again."],
  [/^download \S+: the download did not start$/, () =>
    "The download did not start, so nothing was installed. Try the update again."],
  [/^update \S+: the browser did not apply (\S+)$/, (m) =>
    `The browser did not apply ${m[1]} after a restart. Try the update again.`],
  [/^download |^accept download|download of .* interrupted|download #\d+ of .* vanished|^verify (?!zip)/, (m, ctx) =>
    `The download or its check failed. ${retryHint(ctx)}`],
  // crx.js, zip.js: package parsing
  [/^parse CRX|^protobuf|^extension ID|^import signing key|^parse zip|^read zip entry|^verify zip|^read manifest|^normalize extension zip/, () =>
    "This is not a valid extension package (.crx or .zip), or the file is damaged."],
  // chrome.management.uninstall when the user cancels the browser dialog
  [/user cancell?ed|uninstall.*cancell?ed|cancell?ed.*uninstall/i, () => "Uninstall cancelled. The repo is still tracked."],
];

const SYNC_ERRORS = {
  "sync-provider-invalid": "Select GitHub Gist or WebDAV before syncing.",
  "sync-passphrase-required": "Enter the passphrase in Encrypted cross-device sync and try again.",
  "sync-envelope-invalid": "This encrypted backup is damaged or incomplete. Choose another copy.",
  "sync-envelope-unsupported": "This backup uses an unsupported encryption format. Check for an Extainium update.",
  "sync-decrypt-failed": "Check the passphrase. If it is correct, try another copy of the backup.",
  "sync-webdav-url-invalid": "Enter the full HTTPS address of the WebDAV backup file.",
  "sync-webdav-url-insecure": "Use an HTTPS address for WebDAV.",
  "sync-webdav-url-credentials": "Remove the username and password from the WebDAV address. Use the separate sign-in fields.",
  "sync-token-required": "Save a GitHub token with Gist write access before pushing.",
  "sync-gist-id-required": "Enter the Gist ID to pull an existing backup.",
  "sync-gist-id-invalid": "Enter only the Gist ID, not its full address.",
  "sync-gist-changed": "The saved Gist changed. Reload this page and check the destination before trying again.",
  "sync-conflict": "The remote backup is newer than this browser's last sync, or was never synced here. Use Preview pull to check it, then Pull sync or Force push.",
  "sync-gist-public": "Choose a secret Gist or clear the Gist ID to create one. Extainium will not upload to a public Gist.",
  "sync-gist-truncated": "GitHub returned an incomplete backup. Download the full file from the Gist and import it instead.",
  "sync-gist-file-missing": "This Gist has no Extainium backup. Check the Gist ID.",
  "sync-upload-too-large": "The encrypted backup is too large for this destination. Export an encrypted file instead.",
  "sync-download-too-large": "The server response is too large. Download the encrypted backup and import the file instead.",
  "sync-permission-missing": "Allow Extainium to access the sync server, then try again.",
  "sync-redirect": "The sync server redirected the request. Use the final HTTPS file address instead.",
  "sync-timeout": "Sync timed out. Check the remote backup before retrying a push.",
  "sync-network": "Could not reach the sync server. Check your connection and the server address.",
  "sync-response-invalid": "GitHub did not return a valid Gist. Check the destination and try again.",
  "sync-auth-failed": "Check your WebDAV sign-in or GitHub token and its Gist permissions.",
  "sync-rate-limited": "The sync server is limiting requests. Wait before trying again.",
  "sync-not-found": "The backup was not found. Check the WebDAV file address or Gist ID and your access.",
  "sync-http-error": "The server rejected the sync request. Check the destination and the HTTP status below.",
};

// friendly(error or message, { retry: label of the retry button }) -> { text, detail }
export function friendly(err, ctx = {}) {
  const raw = String((err && err.message) || err || "");
  // mcp-bridge.js validatePort (Files & settings > MCP server)
  if (err && err.code === "MCP_PORT_INVALID") return { text: "The MCP port is not valid. Enter a whole number from 1024 to 65535 under Local port, then tap Save.", detail: raw };
  if (err?.code === "VT_NETWORK") {
    return { text: "Cannot reach VirusTotal. Check your connection and site access, then try again.", detail: raw };
  }
  if (err?.code === "VT_HTTP") {
    if (err.status === 401) return { text: "VirusTotal rejected the API key. Check it in Files & settings.", detail: raw };
    if (err.status === 429) return { text: "VirusTotal’s request limit was reached. Try again later.", detail: raw };
    return { text: "VirusTotal could not complete the lookup. Try again later.", detail: raw };
  }
  if (err?.code === "VT_BUILD_CHANGED") {
    return { text: "The installed build could not be confirmed. Check the current scan before trying again.", detail: raw };
  }
  if (err?.code === "VT_ANALYSIS_UNAVAILABLE") {
    return { text: "VirusTotal analysis unavailable. Try again later.", detail: raw };
  }
  if (Object.hasOwn(SYNC_ERRORS, err?.code)) return { text: SYNC_ERRORS[err.code], detail: raw };
  if (err?.code === "INVALID_CHECK_INTERVAL") return { text: "Choose a check frequency from the list.", detail: raw };
  for (const [re, say] of RULES) {
    const m = raw.match(re);
    if (m) return { text: say(m, ctx, raw), detail: raw };
  }
  return { text: "Something unexpected went wrong. The details below help a bug report.", detail: raw };
}
