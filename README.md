# Extainium

Extainium manages extensions for Chromium-based browsers, much like
[Obtainium](https://github.com/ImranR98/Obtainium) manages Android apps.
Track releases on GitHub, GitLab, Forgejo (including Codeberg), and Gitea.
You can also track updates from the Chrome Web Store, Microsoft Edge Add-ons,
and extension authors' own update servers. The **Installed** tab lists your
extensions and shows where their updates come from.

Your browser must support Manifest V3 extensions. To install or update an
extension, Extainium downloads a `.crx` file. The browser must allow installs
from these downloads. If it only saves the file, the extension won't install.

[Google Chrome restricts off-store installs](https://developer.chrome.com/docs/extensions/how-to/distribute).
On Windows and macOS, self-hosted extensions require enterprise policies.
Chrome on Linux allows manual installs of packed extensions. That does not
guarantee that Chrome will install a download started by Extainium.

## Install

The steps below cover two browsers that support this install method:
[Titanium on Android](https://github.com/jqssun/android-titanium-browser) and
[ungoogled-chromium on desktop](https://github.com/ungoogled-software/ungoogled-chromium).

### Titanium (Android)

1. In Titanium, open the [latest release](../../releases/latest) and tap
   `extainium.crx`; in "Choose where to download" tap **Download**.
2. Open the main menu (⋮) > **Extensions** > **Open extensions menu**, tap ⋮ next
   to **Titanium** > **Options** (the "Titanium Extension" page).
3. Under **Extension marketplaces**, at **Install from file**, tap **Set**, pick
   `extainium.crx`, then tap **Go**.
4. Titanium may ask "Download file again?" (tap **Download**) and "Confirm
   download" (tap **Keep**). Then tap **Add extension** and **Got it**.
5. Extainium updates itself from this repo's latest release. An update takes
   effect once no Extainium tab is open; to update right away, tap **Update** on
   Titanium's extensions page (developer mode).

If Titanium lists Extainium under "Review 1 extension that may be unsafe",
tap **Keep this extension**. Titanium cannot verify the source because
Extainium updates outside the Chrome Web Store.

### ungoogled-chromium (desktop)

1. Open `chrome://flags/#extension-mime-request-handling`, set it to
   **Always prompt for install** and relaunch. Without it, extension files only
   download and nothing installs (Extainium shows a hint with this setting).
2. Open the [latest release](../../releases/latest) and click `extainium.crx`;
   click **Add extension**.
3. Extainium tracks itself through its own update address, so it updates like
   every other tracked extension (remove its card to stop that). On the
   **Installed** tab, click **Track** for each store or self-hosted extension
   you want Extainium to update; the browser asks once per host for access.
4. Each install or update shows the browser's **Add extension** prompt.

## Use

- **Track a repo:** type `owner/repo` or paste any github.com link of it and
  tap **Add**. Extainium shows a preview first (the latest release and its
  `.crx`/`.zip` files) and tracks nothing until you tap **Add to
  Extainium**; pick the release file there. Extainium remembers a file
  name template such as `uBlock0_{version}.chromium.crx` (`{version}` for the
  version, `*` for any text) to find the same file in later releases. Adding
  something already tracked shows its card instead.
- **What a preview costs:** the preview is a real lookup, made when you tap
  **Add** (or when a page handoff opens Extainium, see below): for a GitHub
  repo it asks the GitHub API for the release list (one request per 30
  releases, until a release that is not a pre-release and has a
  `.crx`/`.zip` file turns up, at most
  five). **Add to Extainium** does not reuse that answer: it runs the new
  entry's own first check, which reads the repo's `releases.atom` feed (no
  quota) and the API again, so the release, file and extension ID are
  current when tracking starts. Adding a repo therefore uses the preview's
  API requests plus those of one full API check (at most five each). A later
  check uses the API only when the feed calls for it (see How it works), so
  usually none while the feed shows no change. Without a token GitHub allows
  60 per hour
  (see GitHub token). GitLab, Codeberg, store and self-hosted previews are
  likewise asked again on **Add to Extainium**. Cancel, or editing the field,
  tracks nothing, but a lookup already sent has reached the server.
- **GitLab and Codeberg:** paste a gitlab.com project link (also in nested
  groups, such as `https://gitlab.com/group/subgroup/project`) or a
  codeberg.org repository link; it works like a GitHub repo (preview, release
  file, template, pre-releases, specific release, updates). For a self-hosted
  GitLab or Forgejo/Gitea, write `gitlab:` or `forgejo:` before its https
  link, for example `forgejo:https://git.example.org/owner/repo`. The
  browser asks once for access to the instance, and to a host a release file
  is served from (GitLab release files are links, often to other sites).
  Extainium asks their APIs without an account (no token is sent); when the
  request limit is used up, the card says until when. GitLab has no
  pre-release flag: an upcoming release counts as one. Install from file and
  Link repo still take GitHub repos only.
- **Finding things in the list:** the Extensions list has sections in this
  order: Updates, New (not installed yet), Needs attention (errors, items the
  store does not offer, a new extension ID), Held back (paused or waiting
  updates) and Up to date. The chips above
  it show one section at a time.
- **Updates:** a check runs every 6 hours and on demand (**Check all**); the
  toolbar badge counts available updates. Tap **Update** on a card, or on a
  row of the toolbar popup. Confirm each install in the browser. With two
  or more updates the popup offers **Update all**, which opens Extainium in a
  new tab and installs them there one at a time: the popup closes at a
  browser prompt, so it cannot run the whole list itself. A popup update that
  needs access to a site also continues in that tab, which asks for the
  access first (**Allow and update**). A failed update says why on its row or
  card and stays there until a later attempt succeeds.
- **More access:** before an update goes to the browser, Extainium compares
  the access the new version asks for (permissions, host permissions,
  content script sites) with what the installed extension holds, as the
  browser reports it (or as the package Extainium installed last asked, for
  what the browser does not report, such as content script sites). When the
  update wants more, the card says what is new ("Wants new access: read and
  change data on all websites; manage your downloads") and waits for
  **Install anyway** or **Not now**; a popup row or **Update all** stops
  there too and points to the card. The card names every new site (with
  its port, path and scheme where they matter) and permission. When
  Extainium has not yet seen the browser confirm an install of the running
  version, it cannot know where that version's content scripts run, and says
  that their sites may not be new. **Install anyway** opens the browser's
  **Add extension** prompt, which shows the browser's own warnings (some
  permissions have none). In upstream Chromium, adding it grants this
  version's access, except sites you withheld and file access you have not
  allowed, and an extension that was turned off stays off; Titanium's own
  install path was not checked.
  A first install has no comparison. A paused or waiting update is not
  compared until it is offered.
- **Pre-releases:** off by default; turn on **Include pre-releases** per repo under
  **More**. **Install a specific release** there installs any listed release.
- **Release notes:** when a GitHub, GitLab or Codeberg release is offered,
  its card shows **What's new in <tag>** with the release's notes as plain
  text (links open in a new tab). Extainium keeps at most 2000 characters of one release's notes per
  repo; the **notes** link shows the rest. Store and self-hosted extensions
  have no notes.
- **Holding updates back:** **Files & settings** > **Updates** > **Wait before
  offering an update (days)** accepts whole numbers from 0 to 365. The
  default is 0, so updates are available immediately. Extainium counts the
  days for a GitHub, GitLab, Forgejo, or Gitea release from its release date.
  For a store or self-hosted version, the wait starts when Extainium first
  finds that version. **Pause
  updates** under a card's **More** stops offering that extension's updates;
  it is still checked. A held update sits under **Held back**, its card says
  why (and when a waiting one is offered), and it counts nowhere as an
  update: not in the badge, the popup or **Update all**, and an Update tapped
  just before the pause or a longer wait took effect installs nothing.
  **Install a specific release** still installs any release. A store or
  self-hosted extension tracked before this setting existed counts from its
  last check. **Backup** keeps Pause updates, first-seen times and the
  release notes; importing onto an extension already tracked takes the
  backup's Pause updates.
- **Chrome Web Store and self-hosted extensions:** paste a Chrome Web Store link
  (or a 32-letter extension ID) into the same field (the preview shows the
  installed and the latest version before anything is tracked), or track an installed
  extension from the **Installed** list: store extensions update from the
  store, extensions with their own update address (uBlock Origin's CRX,
  Extainium itself) from that address. Microsoft Edge Add-ons listing links
  (`https://microsoftedge.microsoft.com/addons/detail/…`) work the same way:
  the item updates from Microsoft's update service (`edge.microsoft.com`)
  and keeps its signed extension ID; a bare extension ID always means the
  Chrome Web Store. The browser asks once for access to
  the store's or the update address's host, and again for a host that the
  update address or its download redirects to (Extainium names it; the
  `webRequest` permission, which shows no extra warning, lets it see where a
  redirect goes). Access to the store's or update address's host is asked on
  **Add**, before the preview: until you allow it, the preview contacts
  nothing and shows **Allow access**; declining tracks nothing. A redirect
  shows only in an allowed host's answer, so the preview has already asked
  that host (and any allowed hops before it) when it asks for the
  redirect's host; a host you have not allowed is never contacted. Once the
  host is allowed, the preview asks the update server
  about the extension ID (with the browser's version for the Chrome Web Store,
  with the installed version for an update address) before anything is
  tracked. After **Cancel** the access stays granted until Extainium gives
  back hosts no card needs (when you remove a card, or when Extainium
  itself is installed or updated). A store
  link's readable part, the slug before the ID (`…/detail/<slug>/<id>`),
  names an item that is not installed yet in the preview and on its card;
  it comes from the link, not from the store, and the browser's own name
  replaces it once the extension is installed. The ID alone decides what is
  tracked; a bare ID has no such name. A store item that the store does
  not offer to this browser (too old a browser, Manifest V2, removed or
  flagged) is shown as not offered. Unmanaged installed extensions can be
  linked to a GitHub repo.
- **Add from the page you are on:** on a Chrome Web Store or Edge Add-ons
  listing, or a GitHub, gitlab.com or codeberg.org repository or releases
  page, the toolbar icon shows **+**, or **✓** on a store listing of an
  extension you track (on GitHub always; on the store sites
  once Extainium has access to them, see the page button; on gitlab.com and
  codeberg.org once you track a project there). A gitlab.com subgroup page
  looks like a project page, so it shows **+** too; its preview then finds
  no project. The icon's tooltip and the popup's button name what a tap
  does: **Open in Extainium** for a tracked extension (also one tracked
  from another source, matched by its ID), **Track this extension** for an
  installed one you don't track yet, otherwise **Add this extension to
  Extainium** or **Add this repository to Extainium**. A tracked item's
  card opens directly; for anything else Extainium opens with
  the page's link filled in (a store listing's link keeps its slug, for the
  name above) and runs the preview right away, as **Add** would: a GitHub
  repo is looked up at once; when the item's update host is not allowed
  yet, the preview asks for it first (**Allow access**) and contacts nothing
  before; access for a redirect's host is asked as on **Add**, after the
  allowed hosts have answered. Reading the open tab's address on that tap
  uses the `activeTab` permission, which shows no install warning. Nothing
  is tracked until you confirm with **Add to Extainium** in the preview.
- **Page button (optional):** **Files & settings** > **Page button** adds an
  **Add to Extainium** button to Edge Add-ons listings and GitHub repository
  and release pages, and to gitlab.com and codeberg.org ones once Extainium
  has access to that site; it opens the same preview (or the tracked card).
  The button always says **Add to Extainium**: whether you track or have
  installed the extension shows only in Extainium's toolbar icon and popup,
  never on the page. Turning it on asks for the
  optional `scripting` permission and access to the two store sites;
  turning it off gives both back. On Chrome Web Store listings the button
  appears only if the browser lets extensions run scripts there. If it
  doesn't appear, open Extainium from the toolbar and choose **Add this
  extension to Extainium**. Three modes:
  - **Off** (default): only the toolbar icon and popup.
  - **On**: the separate **Add to Extainium** button; the store's **Add to
    Chrome** keeps the browser's own install flow.
  - **On** with **Use Add to Chrome** (off by default, Chrome Web Store
    only): when Extainium recognizes the listing's enabled **Add to Chrome**
    button, tapping it opens Extainium's preview (or the tracked card)
    instead of the browser's install dialog. Nothing is installed or tracked
    until you confirm in the preview. Extainium recognizes the English,
    German and Japanese Add labels in the current listing layout. If the
    label or layout is unfamiliar, or the button is disabled, the separate
    **Add to Extainium** button shows instead and
    **Add to Chrome** works as usual. Other store buttons (such as **Remove
    from Chrome**) are left alone. This uses no extra permission, and the
    browser's restrictions on store pages still apply: where scripts can't
    run there, **Add to Chrome** stays the browser's.
- **Install from file:** choose a local `.crx` or `.zip`. For a `.zip`,
  choose a new key, a tracked repo's key, or the key of an extension installed
  from a file (listed under **Kept keys**).
  Reuse the same key to keep the extension ID. A `.crx` ignores this choice.
  Select **Install file**. You can then track the extension with a GitHub repo.
- **Backup:** **Files & settings** > **Export** saves the list and signing keys;
  **Import** restores the list and keys. The backup also saves the minimum
  update age and rolling tracking settings, but not access tokens or your theme.
  Backups with custom URL sources use format 6. Otherwise, GitLab and Forgejo
  projects (including Codeberg and Gitea) require format 5. Retained signing
  keys require the same format as their sources, even after removal. Other
  backups use format 4. Older apps cannot import formats they don't support.
  If another entry already tracks
  the same extension ID, Extainium skips the imported entry and tells you why.
- **Share list:** **Files & settings** > **Share list** > **Export list**
  saves only what tracking needs (each extension's source, file name
  template, pre-release setting and name), without signing keys, token or
  install state, so it can be shared. **Import list** reads such a file; or
  paste one entry per line and tap **Check list**. Use the same forms as
  the **Add** field, including GitLab and Codeberg links and the `gitlab:`
  and `forgejo:` prefixes for self-hosted projects.
  Extainium shows which entries are new, already
  tracked, listed twice or not valid before **Add** adds the new ones, as the
  Add field does; each entry then says whether it was added and why not.
  An extension that Extainium packs from a `.zip` gets a new extension ID
  in another browser, since its key is not in the list. A tracked extension
  whose update address holds a password, the GitHub token or a key is left
  out of the list, and Export list names it.
- **Theme:** System, Light or Dark under **Files & settings**.
- **GitHub token (optional):** raises GitHub's limit from 60 to 5000 API requests
  per hour. A fine-grained token with no permissions is enough for public repos.

## How it works

- A `.crx` keeps its author's key and extension ID. Its CRX3 signatures (RSA
  and ECDSA P-256) are verified as Chromium does before install; a damaged or
  altered file is refused.
- A Chrome Web Store update is checked against the store's answer (size and
  SHA-256), must carry Google's publisher proof (Chromium's
  `kPublisherKeyHash`) and the tracked extension ID; a self-hosted update must
  have the tracked ID and the announced version (and the announced SHA-256,
  when the server sends one, as Microsoft Edge Add-ons does). Edge Add-ons
  announces its downloads at an http address; Extainium fetches them over https
  from Microsoft's matching host (`msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com`)
  and refuses any other http download. Update answers are read
  strictly (gupdate XML); anything else is refused.
- A `.zip` is packed into a CRX signed with a key Extainium creates once per
  repo, so updates keep the same extension ID and the extension's data. The
  key of a `.zip` installed from a file without a repo is kept under
  **Files & settings** > **Kept keys** until the file is tracked or the key is
  forgotten.
- Removing a repo keeps its key, and it re-attaches if the repo is added again.
  Only **Remove and uninstall** deletes it (two taps), once no install signed
  with it is still downloading or waiting at the browser's prompt. An import
  never replaces a stored key with a different one.
- A GitHub check first reads the repo's `releases.atom` feed, which costs no API
  quota, and calls the GitHub API only when the feed shows a change, the asset
  template or pre-release setting changed, the last full check is over 24 hours
  old, or the feed is unavailable or not in GitHub's plain Atom form.
- A release or file that would install under a different extension ID than the
  installed one waits for your confirmation, because the extension's data does
  not carry over.
- Actions run one at a time across the options page, the popup and the
  background check. An action that has to wait says "Waiting for another
  action…". While Titanium's Add or uninstall prompt is open, other actions
  wait for your answer; closing the page releases them.

### Desktop (ungoogled-chromium)

The same hand-off installs on desktop ungoogled-chromium only with
`chrome://flags/#extension-mime-request-handling` set to "Always prompt for
install" (see Install). Without it the download completes within moments of
the browser naming the file, and nothing installs: with the default setting
the browser refuses the file and deletes it; with "Download as regular file"
it saves the file (after its Save dialog, when it asks where to save files).
Extainium notices that no **Add extension** prompt held the download and
shows a banner and a card line with the setting to check if no prompt
appeared, also when the page that started the install was closed meanwhile
(the background notes when the browser named the file). It does not say
which of the two happened: an **Add** or **Cancel** answered within a second
looks the same, and the downloaded file says nothing (anything may remove
it). The hint disappears when the browser reports an install, or when a
later download waits for its prompt. ungoogled-chromium does not update extensions by itself, so track
store and self-hosted extensions from the **Installed** list. Extainium tracks
itself through its own update address there (remove its card to stop that for
good); on Titanium the browser updates Extainium.

Chromium waits with an update of an extension that is running (its background
worker or one of its pages is active): after **Add extension** it says the
extension was added, but the old version keeps running until the extension
stops, at the latest until the browser restarts, without reporting the new
version. A cancelled prompt or a failed install reports nothing either, so
after the prompt Extainium's card says **Not applied yet**: "Chromium has not
applied <version> yet. If you clicked Add, it applies when <name> restarts, at
the latest after a browser restart. If you cancelled, install again.", with
**Install again**. It marks the update done only once the browser reports the
install or the new version; after a browser restart without it, the card
offers the update again. When two different builds of one version wait, the
browser's report does not say which one it installed, so Extainium records
only the version. Extainium never turns other extensions off or on.

For Extainium's own pending update, the popup row and card also offer
**Restart Extainium**: it reloads Extainium (`chrome.runtime.reload()`), which
applies Chromium's pending update without restarting the browser. If it is
still pending after that, restart the browser with `chrome://restart`. A
download the browser interrupted or an update a browser restart did not apply
is kept locally as a failed update on the card and popup, with the reason and a
retry hint, until the next successful hand-off.

### How the install works on Titanium

Titanium allows off-store CRX installs when the download is started by an
extension page. Extainium downloads the CRX through `chrome.downloads`; Titanium
then shows its "Add extension?" prompt. The download's file name has no
extension (e.g. `uBlock_Origin-1_77_0-1795526022241`): Chromium rates a `.crx`
file downloaded without a user gesture as dangerous and then asks "Confirm
download / Keep" before the prompt, while it recognises the CRX by its MIME type
whatever the name (Chromium 158: `download_file_types.asciipb` `crx` entry,
`download_target_determiner.cc` `GenerateSafeFileName`, `extensions::IsExtensionDownload`).
An install counts once the browser reports
it (`management.onInstalled` with the expected ID and version), not when the
download finishes. That event names no particular build; when two
different builds of one version wait, Extainium records only the version, and a
later install never ends an earlier one that may still apply. Because installs
run one at a time, a second one starts only
after the first one's download completed. If the page closes before an install's
download even started, the install counts as failed after ten minutes. The CRX copies in Downloads are deleted after the
install, or two minutes after the prompt of a declined or failed one, and
never while the download is still running. A release or file that would
install under another extension ID than the installed one waits for your
confirmation.

## Privacy

Extainium connects to GitHub: `api.github.com`, `github.com` (release
feeds and download links) and GitHub's release download hosts
(`objects.githubusercontent.com`, `release-assets.githubusercontent.com`);
GitHub previews and cards also show the owner's picture from GitHub.
Only after you allow the host, it also
connects to the Chrome Web Store's update hosts (`clients2.google.com`,
`clients2.googleusercontent.com`, without cookies), to Microsoft Edge
Add-ons' update and download hosts (`edge.microsoft.com`,
`msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com`), to the extension's
own update address, or to a GitLab or Forgejo instance (`gitlab.com`,
`codeberg.org` or your own) and the hosts its release
files are served from, without cookies or a token. It does so for an item
you track, and for one you preview: the preview asks the same server before
anything is tracked, and **Add to Extainium** asks it again (see What a
preview costs). The page handoff reads the address of the tab you are on
(GitHub, the store sites when the page button is on, and gitlab.com and
codeberg.org when you track a project there) only to show the
**+** or **✓** badge and fill in the Add field; the site is never told
whether you track or have installed its extension. With **Use Add to
Chrome** on, the page button's script also looks for the store's own
**Add to Chrome** button on Chrome Web Store listings; it sends nothing to
the store, but the store can notice that its button did not start an
install. Extainium sends no data anywhere else. The optional token is kept in
`chrome.storage.local` and sent only to `api.github.com`. The backup file
contains the signing keys of your `.zip`-based extensions: keep it private.
Without those keys a reinstall gets a new extension ID and loses its data.

## Build

Use Node.js 22 or later and `zip` for the build. The XML tests also need `python3`.

```sh
npm install
npm test
./build.sh      # dist/extainium.zip and dist/extainium.crx
```

`build.sh` signs the CRX with `$EXTAINIUM_PEM` (default
`~/.config/extainium/extainium.pem`) and creates that key, mode 600, if it is
missing. The key fixes the extension ID: a build signed with your own key is a
separate extension from the published one.

Two optional environment variables turn on self-hosted updates:

- `EXTAINIUM_UPDATE_URL` is inserted as `update_url` into the built manifest
  (`src/manifest.json` is not changed). Titanium checks that URL for updates. On
  ungoogled-chromium, Extainium tracks its own update URL.
- `EXTAINIUM_CODEBASE` is the URL of the published `extainium.crx`; the build
  then writes `dist/updates.xml`, the
  [update manifest](https://developer.chrome.com/docs/extensions/how-to/distribute/host-on-linux#update_manifest)
  for it.

`scripts/release.sh` sets both for this repo's GitHub releases, builds, and
publishes `extainium.crx`, `extainium.zip` and `updates.xml` as release
`v<version>`. Sign in with `gh` and set a new version in `src/manifest.json`.
Add one nonempty `## [<version>]` section to `CHANGELOG.md` for the release
notes. Commit and push your changes. The working tree must be clean.
The script reads the GitHub repository from `origin`. Set `EXTAINIUM_REPO`
to `owner/repo` to override the release destination and update URLs.

Layout: `src/lib/` holds the logic as ES modules shared by the extension and
the tests; `src/options.*` and `src/popup.*` are the UI; `mcp/` holds the
on-demand stdio MCP adapter; `DESIGN.md` records the UI decisions.

## MCP Server (opt-in)

External AI agents (Claude Code, Codex, Cursor, etc.) can inspect and
optionally manage tracked extensions via an opt-in local MCP bridge (disabled
by default, no long-running daemon, works on desktop Chromium and Android
Titanium via `adb reverse`). See [MCP setup and tools](docs/mcp.md).

## Credits and license

Extainium is a fork of the
[Titanium extension](https://github.com/jqssun/android-titanium-extension) by
jqssun, whose CRX3 packer and zip handling it builds on. GPL-2.0, see
[LICENSE](LICENSE).
