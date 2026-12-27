# Changelog

All notable changes to Extainium are listed here. Versions match the
`version` in `src/manifest.json` and the GitHub releases.

## [0.5.0] - 2026-12-27

### New Features

- **Package scanning**: Extainium scans packages on your device before
  installation and asks you to confirm when it finds something critical.
  You can also look up a build on VirusTotal with your own API key.
- **More sources**: link installed extensions to GitLab and Forgejo
  projects, track a direct HTTPS package or JSON feed, and follow builds
  republished under the same tag.
- **Encrypted sync**: keep an encrypted backup in a file, a secret GitHub
  Gist or on a WebDAV server.
- **Profiles and quick toggles**: turn extensions on or off from the popup,
  and save sets of enabled extensions as profiles.
- **Search, tags and check schedules**: find and sort tracked extensions,
  and choose how often to check for updates.
- **Cached builds**: reinstall a recent build without downloading it again.
- **Local MCP bridge**: let an AI agent on your computer check your
  extensions. It is off by default. See
  [MCP setup and tools](docs/mcp.md).

Thanks to [@hongkongkiwi](https://github.com/hongkongkiwi) for the checksum,
rollback and history features in [#24](https://github.com/edxeth/extainium/pull/24)
and for search, tags, sorting, health badges, bulk tracking and check
schedules in [#25](https://github.com/edxeth/extainium/pull/25). They also
contributed the new source and update options in
[#26](https://github.com/edxeth/extainium/pull/26),
encrypted sync in [#27](https://github.com/edxeth/extainium/pull/27),
extension profiles, quick toggles and popup search in
[#28](https://github.com/edxeth/extainium/pull/28), the security scanner and
optional VirusTotal checks in [#29](https://github.com/edxeth/extainium/pull/29),
and the local MCP bridge in [#23](https://github.com/edxeth/extainium/pull/23)
and [#30](https://github.com/edxeth/extainium/pull/30).

### Added

- Extainium scans packages locally before installation and tells you when
  it couldn't check every script. A critical finding pauses a tracked
  install or rollback for confirmation. A high score alone does not.
- With your own VirusTotal API key, choose **Check VirusTotal** on a card
  to look up the installed build by its SHA-256 hash. The file stays on
  your device. A saved malicious detection also pauses reinstallation of
  that exact build for confirmation.
- You can link installed extensions to GitLab and Forgejo projects and
  save a separate access token for each server. Tokens stay on that server’s
  origin, even when release files are hosted elsewhere.
- Track a direct HTTPS package or a JSON feed with `custom:https://…`.
  Extainium checks any SHA-256 the feed supplies before installation.
  Custom URLs stay out of share lists.
- Turn on rolling tag tracking to detect a newer build published under
  the same tag. Backups preserve this setting and the installed release date.
- When a release file has no GitHub digest, Extainium checks its SHA-256
  against a matching checksum in the release. If a published checksum file
  cannot be downloaded or the hash does not match, installation stops.
- Under **More**, you can reinstall a cached build without downloading it
  again. Extainium keeps up to two builds per tracked extension. To restore
  an older version, first uninstall the extension in the browser, which
  deletes its data. Removing the tracking record also deletes its cache.
- **Files & settings** now shows recent installs, updates, rollbacks and
  permission changes. You can clear the history and the cached builds
  separately.
- Search tracked extensions by name, repository, ID or tag. Filter by tag
  or sort by name, recent updates or what needs attention. Backups include
  your tags.
- Badges flag extensions that are unavailable, have an old release or
  can access a broad range of sites.
- In **Installed**, track all eligible Chrome Web Store and self-hosted
  extensions at once. Declining access adds nothing. If a check fails,
  Extainium names the extension and tells you whether it kept the record.
- In **Files & settings**, choose how often to check for updates, from
  hourly to weekly, or select **Manual only**. The default is still every
  six hours. Backups include your choice.
- Connect a local [MCP client](docs/mcp.md) to check tracked extensions,
  follow changes and see pending permission reviews. The bridge is off by
  default. Changes require a separate opt-in, and you still confirm
  installations in the browser. Uninstall requests open the extension’s
  removal controls in Options for you to review. If you tried the preview
  bridge, update the extension and local adapter together. Protocol 2
  prevents queued changes from starting after the request deadline. If a
  call already started, check the result in Extainium before retrying.
- In **Installed**, turn extensions on or off and pin them to the popup.
  Search the popup by name or extension ID to switch an unpinned extension.
- Save the set of enabled extensions as a profile in **Installed**. Apply
  it there or from the popup. If the browser refuses a change, Extainium
  stops, names the extension and shows how many changes it already made.
- In **Files & settings**, save an encrypted backup to a file or sync it
  through a secret GitHub Gist or an HTTPS WebDAV server. Preview a remote
  backup before importing it. Keep your passphrase safe: you need it to
  restore the backup, including your signing keys.

### Changed

- Backups containing custom URL sources or their retained signing keys
  use format 6. Restore them with a version that supports custom sources.
  Other backups still use format 4 or 5.
- The extension description now names Chromium-based browsers instead of
  Titanium alone. The [README](README.md) explains why the browser must
  allow installs from downloaded `.crx` files. Browser support
  has not changed.

## [0.4.0] - 2026-12-18

### New Features

- **Restart Extainium**: when Extainium's own update is waiting, restart
  just the extension from the popup or its card instead of the whole
  browser.

Thanks to [@hongkongkiwi](https://github.com/hongkongkiwi) for
[#18](https://github.com/edxeth/extainium/pull/18), which addressed
[#19](https://github.com/edxeth/extainium/issues/19), and for the
self-update and install failure tracking in
[#21](https://github.com/edxeth/extainium/pull/21).

### Added

- When Extainium's own update is waiting to apply, use **Restart Extainium**
  in the popup or on its card to reload the extension without restarting
  the browser.
- The popup and extension card now show why an install or update failed,
  even after you reopen them or pause updates. The message clears when
  Extainium hands a new install to the browser or the browser confirms one.
  Checking for updates or reviewing new permissions keeps the message.

### Fixed

- A malware warning now appears on the card and in the Add preview even
  when the extension is already installed. Extainium no longer offers a
  flagged build for installation.
- Chrome Web Store updates now ask for access to the download host when
  it differs from the update server. Cleanup keeps permissions needed by
  queued additions.
- Installed extensions with a plain-HTTP `update_url` can now be linked
  to a GitHub repository.
- Extainium keeps browser installation confirmations while reporting
  download or storage failures separately. Confirmation no longer waits
  for a retry to delete the downloaded copy.
- A failed alarm setup no longer prevents the remaining startup checks.
- Extainium rejects ZIP archives that declare more than 256 MiB in total
  before unpacking them. Each file must also fit its declared size.
- Backup errors no longer expose signing key material. More errors explain
  what to do next, including when saved data requires a newer version.
- The popup no longer says everything is up to date when an extension
  needs attention. When versions cannot be compared, it no longer says
  the check failed.
- On Android, **Update all** pauses when the current download can open
  an installer prompt, not because of an older attempt. If Extainium
  cannot read the installer state, it stops and shows the error.

## [0.3.0] - 2026-12-18

Thanks to [@hongkongkiwi](https://github.com/hongkongkiwi) for the reports
and pull requests behind these changes:

- **Open in Extainium** and **Track this extension** on store listings
  build on [#14](https://github.com/edxeth/extainium/pull/14).
- Refusing a second card for one extension ID and naming store items in the
  Add preview come from the review findings in [#12](https://github.com/edxeth/extainium/issues/12) and
  [#13](https://github.com/edxeth/extainium/pull/13).
- **Use Add to Chrome** answers the request in [#1](https://github.com/edxeth/extainium/issues/1).

### New Features

- **Open or track from a store listing**: on a store listing of an extension
  you already track, the toolbar popup offers **Open in Extainium**, which
  opens its card. For an installed extension you don't track yet, it offers
  **Track this extension**. The site is not told whether you track or have
  installed the extension. See [Use](README.md#use).
- **Use Add to Chrome (optional)**: on Chrome Web Store listings, the
  store's **Add to Chrome** button can open Extainium's preview instead of
  the browser's install dialog. It is off by default. When Extainium does
  not recognize the button, the separate **Add to Extainium** button and
  the toolbar remain. See [Use](README.md#use).

### Added

- Added **✓** and **Open in Extainium** on a store listing of an extension
  you already track (from any source, matched by its ID): the toolbar icon
  shows **✓** and the popup's button opens its card. For an installed
  extension you don't track yet the popup offers **Track this extension**.
  Other supported pages keep **+**. The page button keeps its generic label
  so the site doesn't learn your tracking status, and tracking still
  requires confirmation in the preview.
- Added **Use Add to Chrome**, an optional setting under the page button
  (off by default, Chrome Web Store only): when Extainium recognizes a
  listing's enabled **Add to Chrome** button, tapping it opens Extainium's
  preview or card instead of the browser's install dialog. Nothing is
  installed without confirmation. Extainium recognizes the English, German
  and Japanese button labels in the current listing layout. Otherwise the
  separate **Add to Extainium** button shows. No new permissions; browser
  restrictions on store pages still apply.
- Added names for store items that are not installed yet: the readable part
  of a Chrome Web Store or Edge Add-ons link (`…/detail/<name>/<id>`) names
  the item in the Add preview and on its card, also when the link comes
  from the page you are on, instead of only its extension ID. The browser's
  name replaces it once the extension is installed; the ID still decides
  what is tracked.

### Changed

- Changed the optional **Add to Extainium** button to include Chrome Web
  Store listings where the browser allows it. The toolbar remains available
  when the browser restricts changes to store pages. A browser that refuses
  the button on the Chrome Web Store keeps it on the other sites.

### Fixed

- Fixed duplicate tracking when confirming an ID change, installing a
  release or tracking a local file. If another card already tracks the ID,
  Extainium now refuses the change and keeps any pending ID change for review.
- Fixed invalid release file choices creating a tracked entry. Extainium
  now asks you to choose a valid file before adding the repository.
- Fixed the ID change notice of an extension installed from a local file
  suggesting pre-releases or another release file; it now says to choose a
  file signed with the extension's original key.
- Fixed a GitHub, GitLab or Codeberg card showing up to date after a browser restart that may
  have applied a different build of the same version than the one Extainium
  last confirmed. The card now offers the latest release again unless it is
  older than the confirmed one, and keeps showing a hand-off that is still
  uncertain.
- Fixed the check for new access before an update relying on the access
  recorded for a build that may no longer be running (after such a restart,
  or after the browser installed that version from outside Extainium). An
  update that asks for access the running build may not hold is now shown
  for review again.
- Fixed the result of a popup row's **Update** disappearing when its
  re-check found the extension already current; the row now stays with its
  message or error.
- Fixed Edge Add-ons cards labelling their store listing link **Update
  feed** and showing the listing as **Update URL**; the link now reads
  **Store page** and the facts show the Edge update address.

## [0.2.0] - 2026-12-17

Thanks to [@hongkongkiwi](https://github.com/hongkongkiwi) for these contributions.
We adapted the following work from their pull requests and
[their fork of Extainium](https://github.com/hongkongkiwi-browser/extainium):

- Microsoft Edge Add-ons listings, from [#4](https://github.com/edxeth/extainium/pull/4).
- Store versions with a leading zero, such as `1.03`, from
  [#5](https://github.com/edxeth/extainium/pull/5). They reported the bug in [#2](https://github.com/edxeth/extainium/issues/2).
- **Add this page**, the **+** badge and the page button, from
  [#3](https://github.com/edxeth/extainium/pull/3), [#7](https://github.com/edxeth/extainium/pull/7) and the GitHub page support in
  [#11](https://github.com/edxeth/extainium/pull/11).
- **Update** and **Update all** in the toolbar popup, from
  [#8](https://github.com/edxeth/extainium/issues/8) and [#9](https://github.com/edxeth/extainium/pull/9).
- The order of install prompts that share a timestamp, from
  [#6](https://github.com/edxeth/extainium/pull/6). A later change orders them by when the browser
  finished each download.
- The CI workflow that runs the tests and builds a development package,
  from the fork's
  [`ci.yml`](https://github.com/hongkongkiwi-browser/extainium/commit/626634c036f8b1353897ab867765bb27da257417).

The Add preview and the sections of the Extensions list follow their
proposal in [#10](https://github.com/edxeth/extainium/issues/10) and [#11](https://github.com/edxeth/extainium/pull/11).

### New Features

- **GitLab and Codeberg releases**: follow, install and update extensions
  from gitlab.com, codeberg.org and self-hosted GitLab or Forgejo releases,
  like GitHub repos. See [Use](README.md#use).
- **Microsoft Edge Add-ons**: install and update extensions from Edge
  Add-ons listings. See [Use](README.md#use).
- **Preview before Add, and Add this page**: see what a link points to
  before tracking it, and add the store listing or repository you are on
  from the toolbar popup. See [Use](README.md#use).
- **Review of updates that want new access**: an update that asks for more
  permissions or sites waits on its card until you allow it.

### Added

- Added Microsoft Edge Add-ons: paste an Edge Add-ons listing link into the
  Add field to install and update that extension from Microsoft's update
  service. A bare extension ID still means the Chrome Web Store.
- Added GitLab and Codeberg release sources: paste a gitlab.com project link
  (nested groups included) or a codeberg.org repository link into the Add
  field to follow its releases like a GitHub repo (preview, file choice, file
  name template, pre-releases, a specific release, updates). A self-hosted
  GitLab or Forgejo works with `gitlab:` or `forgejo:` before its https
  link. The browser asks once for access to the instance (and to a host a
  release file is served from). Their APIs are used without an account; a
  used-up request limit says until when. Pause updates, the minimum release
  age (counted from the release date), What's new (the release description)
  and the access review work for them as for GitHub repos. A backup that
  holds GitLab or Codeberg projects (or their signing keys) uses format 5,
  which older Extainium versions do not import; any other backup stays
  format 4. The popup's Add this page, the **+** badge and the page button
  also work on gitlab.com project and codeberg.org repository pages (the
  badge and the button once Extainium has access to that site).
- Added a preview to Add: Extainium first shows what it found (the latest
  GitHub release with a choice of its .crx/.zip files, or a store
  extension's installed and latest version) and tracks it only after **Add to
  Extainium**. Adding something already tracked shows its card instead.
- Added sections to the Extensions list (Updates, New, Needs attention, Up to
  date) with counts, and chips that show one section at a time.
- Added update buttons to the toolbar popup: each listed update has an
  **Update** button, and with two or more updates **Update all** opens
  Extainium in a new tab and installs them there one at a time, so the list
  keeps going when a browser prompt closes the popup. An update that needs
  access to a site continues in that tab, which asks for it first. A failed
  update says why on its row or card.
- Added adding from the page you are on: on a Chrome Web Store or Edge
  Add-ons listing or a GitHub repository or releases page, the toolbar icon
  shows **+** and the popup offers **Add this extension to Extainium** (or
  **Add this repository**), which opens Extainium with the link filled in and
  the preview running. This uses the `activeTab` permission, which shows no
  warning and does not disable Extainium on update.
- Added an optional page button (**Files & settings** > **Page button**): an
  **Add to Extainium** button on Edge Add-ons listings and GitHub repository
  pages. Turning it on asks for the optional `scripting` permission and
  access to the two store sites; turning it off gives them back. In 0.2.0,
  Chrome Web Store listings use the toolbar instead.
- Added release notes to GitHub cards: when a release is offered, **What's
  new in `<tag>`** opens its notes (plain text, links clickable) before you
  update. Long notes are cut; the notes link on the card has the full text.
- Added **Wait before offering an update** under **Files & settings** >
  **Updates** (0 days by default): a newer version is offered only once it
  is that many days old, counted from the GitHub release date, or from when
  Extainium first found a store or self-hosted version. Until then the card
  says from when; it is not counted in the badge, the popup or Update all.
- Added **Pause updates** under a card's **More**: the extension is still
  checked, but no update is offered until you turn it off. Paused and waiting
  updates are listed under **Held back**. **Install a specific release**
  still installs any release. Backups keep both settings and the release
  notes; restoring onto a tracked store extension takes its pause too.
  The toolbar popup says under its headline how many updates are held back
  (such as "2 updates held back"), also when it reads "All up to date".
- Added a check before every update: when the new version asks for more
  access than the installed one (new permissions, more sites, content scripts
  on more sites), Extainium does not hand it to the browser silently. The
  card says what is new in plain words ("Wants new access: read and change
  data on all websites; manage your downloads") with **Install anyway** and
  **Not now**; updates from the popup and from **Update all** stop there too.
  A first install is not checked: the browser's prompt lists everything.
- Added a shareable list under **Files & settings** > **Share list**:
  **Export list** saves the tracked extensions (sources, file name
  templates, pre-release settings, names) without signing keys, token or
  install state. **Import list** reads such a file, and the paste field takes
  one GitHub or store link, `owner/repo` or extension ID per line. Extainium
  first shows which entries are new, already tracked, listed twice or not
  valid, adds the new ones as Add does (asking once for the sites they need),
  and says per entry what happened. An extension whose update address holds
  a password, the GitHub token or a key is left out of the list and named.
  The full backup is unchanged.
- Added a tip on desktop where a card or the Install from file line says
  Chromium has not applied an update yet: apply it at once by restarting
  the browser with `chrome://restart`, which reopens your tabs. The Developer-mode
  **Update** button in `chrome://extensions` does not apply waiting updates
  in ungoogled-chromium 158, so the tip does not suggest it. Not shown on
  Android.

### Changed

- Changed how Extainium follows redirects of update checks and downloads,
  including GitHub's: it now follows them one step at a time and only to
  https sites it may reach. A redirect to a new site fails and the card or
  the Add preview offers **Allow access** for that site, instead of the
  browser following it on its own. The GitHub token is sent only to
  api.github.com. If the browser does not report where a redirect leads,
  Extainium does not follow it and says so.

### Fixed

- Fixed store extensions whose version has a leading zero (such as `1.03`,
  which the Chrome Web Store serves for some older extensions) failing every
  check. The browser shows such a version as `1.3`; Extainium now treats both
  spellings as the same version.
- Fixed extension versions with parts above 65535 being refused; Extainium
  now accepts every version Chromium installs.
- Fixed an update started from the toolbar popup (or from any Extainium
  page that closed before the download finished) showing "Waiting for the
  browser to confirm…" and counting in the toolbar badge for minutes after
  you answered the browser's prompt. The service worker now records the end of
  the download as soon as the browser reports it, instead of waiting for the
  next periodic sweep.
- Fixed a card that kept "Chromium has not applied `<version>` yet" after the
  browser installed that version, for example after a cancelled prompt and a
  second install of the same file. A card now counts as installed only when
  the browser runs exactly that file.
- Fixed the wording when no "Add extension" prompt appeared on desktop:
  the card and the notice now say the browser saved or refused the file and
  name the setting to change (`chrome://flags/#extension-mime-request-handling`,
  **Always prompt for install**), instead of "If you clicked Add".
- Fixed turning on **Include pre-releases** showing `[object Object]` as a
  message.
- Fixed a newer pending install being forgotten when two builds of one
  extension were handed to the browser close together and the browser then
  installed the older one. Extainium now orders the prompts by when the
  browser finished each download and keeps every prompt whose order is
  uncertain pending.
- Fixed an install being lost when the Extainium page closed right after
  the download started, before the browser had given it an ID. Extainium now
  finds that download and follows it.
- Fixed a GitHub entry's file name template or **Include pre-releases**
  switching it to an extension that another entry already follows. The
  change is now refused with "This extension is already tracked", and the
  old setting stays.

## [0.1.21] - 2026-11-24

### Fixed

- Fixed Extainium keeping access to a site after the last tracked extension
  that needed it was removed (for example Google's update servers after
  removing the last Chrome Web Store entry). Removing an entry now gives back
  site access no remaining entry needs, and an update of Extainium gives back
  access left over from older versions.

## [0.1.20] - 2026-11-24

### Added

- Added automatic tracking of Extainium itself on desktop ungoogled-chromium,
  so it updates like any other tracked extension. Removing its card stops this
  for good. On Titanium the browser keeps updating Extainium itself.

### Fixed

#### Updates Chromium holds back no longer show as failed
Refs: `16802e7`, `1195602`, `63d50b3`

Chromium waits to apply an update while the extension is running, even after
it says the extension was added. Extainium used to show "The browser has not
confirmed …, install again" in that case, although the update was accepted.

The card now says **Not applied yet**: Chromium applies the update when the
extension restarts, at the latest after a browser restart, and **Install
again** stays available in case the prompt was cancelled. The card switches to
up to date only when the browser reports the new version. Extainium never turns
other extensions off or on.

## [0.1.19] - 2026-11-24

### Added

- Added Chrome Web Store tracking: paste a store link or extension ID, or track
  an installed store extension with one tap. Updates are checked with
  Google's update service and verified (size, SHA-256, Google's signature and
  the extension ID) before they are installed.
- Added tracking of extensions that update from their own server (their
  `update_url`), such as uBlock Origin's GitHub build and Bypass Paywalls
  Clean.
- Added the **Installed** tab, which lists every installed extension by where
  its updates come from, with one action each: Track, Link repo, or a link to
  its card.
- Added support for desktop ungoogled-chromium, which does not update
  extensions by itself. Installs need
  `chrome://flags/#extension-mime-request-handling` set to "Always prompt for
  install"; Extainium shows that setting when an install was blocked.
- Added a two-column layout for desktop screens.
- Added site access requests for these sources: the browser asks once per site
  when you track a store or self-hosted extension. If a redirect fails
  because a site needs access, Extainium can ask for that access.
  This version checks HTTPS on the final URL and on redirects the browser
  reports. It cannot check redirects the browser does not report.

### Changed

- Changed backups to format 4, which carries the new kinds of entries. Older
  backup files still import; an imported entry for an extension already
  tracked is skipped with a note.

## [0.1.18] - 2026-11-24

### Changed

- No functional changes. Published to check that installed copies update
  themselves from the latest GitHub release.

## [0.1.17] - 2026-11-24

First public release. Extainium is a fork of jqssun's
[Titanium extension](https://github.com/jqssun/android-titanium-extension).

### Added

- Added tracking of GitHub repositories: pick a release file (`.crx` or
  `.zip`) once, and a file name template such as
  `uBlock0_{version}.chromium.crx` finds it in later releases.
- Added update checks every 6 hours and on demand, with an update count on the
  toolbar icon and one-tap install or update.
- Added per-repo pre-releases and installing any listed release.
- Added stable extension IDs for `.zip` releases: Extainium signs them with a
  key it keeps per repo, so updates keep the extension's settings and data.
- Added CRX signature checks (RSA and ECDSA, as Chromium does) before any
  install; a damaged or altered file is refused.
- Added install from a local `.crx` or `.zip`, with an optional link to a repo
  afterwards, and a list of kept keys under **Files & settings**.
- Added backup export and import, including the signing keys.
- Added an optional GitHub token, which raises GitHub's limit from 60 to 5000
  requests per hour. Checks read the free release feed first, so most checks
  use none of that limit.
- Added a Theme setting (System, Light, Dark) and pages designed for phones.
- Added self-updates from this repository's latest release.
- Added clean-up of the downloaded `.crx` copies after each install.

[Unreleased]: https://github.com/edxeth/extainium/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/edxeth/extainium/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/edxeth/extainium/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/edxeth/extainium/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/edxeth/extainium/compare/v0.1.21...v0.2.0
[0.1.21]: https://github.com/edxeth/extainium/compare/v0.1.20...v0.1.21
[0.1.20]: https://github.com/edxeth/extainium/compare/v0.1.19...v0.1.20
[0.1.19]: https://github.com/edxeth/extainium/compare/v0.1.18...v0.1.19
[0.1.18]: https://github.com/edxeth/extainium/compare/v0.1.17...v0.1.18
[0.1.17]: https://github.com/edxeth/extainium/releases/tag/v0.1.17
