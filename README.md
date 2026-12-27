# Extainium

Keep your browser extensions up to date without revisiting each project's
release page. Extainium checks for updates, shows what changed, and flags
new permissions before you install.

[Download extainium.crx](https://github.com/edxeth/extainium/releases/latest/download/extainium.crx)
· [Release notes](CHANGELOG.md)

## Install

Use [Titanium on Android](https://github.com/jqssun/android-titanium-browser)
or [ungoogled-chromium on desktop](https://github.com/ungoogled-software/ungoogled-chromium).
Other browsers may save the file without installing it.
[Google Chrome restricts installs outside the Chrome Web Store](https://developer.chrome.com/docs/extensions/how-to/distribute).

### Titanium (Android)

1. Download `extainium.crx` in Titanium.
2. Open **⋮ > Extensions > Open extensions menu**.
3. Next to **Titanium**, tap **⋮ > Options**.
4. Under **Extension marketplaces**, tap **Set** next to **Install from file**.
5. Choose `extainium.crx` and tap **Go**.
6. If Titanium asks you to download the file again, tap **Download**, then **Keep**.
7. Tap **Add extension**, then **Got it**.

Titanium updates Extainium automatically. Close any open Extainium tabs
so the update can take effect.

### ungoogled-chromium (desktop)

1. Open `chrome://flags/#extension-mime-request-handling`.
2. Select **Always prompt for install** and relaunch the browser.
3. Download `extainium.crx` and select **Add extension**.

If you already downloaded the file before changing the setting, download it again.

## Use

**Already installed?** Open **Installed** to see where each extension gets
its updates. Select **Track** next to one you want Extainium to check.
If you see **Link repo** instead, enter the repository that publishes the extension.

**Adding a new extension?** For example, to follow uBlock Origin on GitHub:

1. On **Extensions**, enter `gorhill/uBlock` and select **Add**.
2. In the preview, choose the `.crx` file. It keeps the author's extension ID;
   a `.zip` gets a new one.
3. Select **Add to Extainium**. Extainium remembers which file to look for in future releases.
4. Select **Install** on the card and confirm in your browser.

You can also open the Extainium toolbar menu on a supported page instead
of copying the link. The preview contacts the source but doesn't start tracking.

To show an **Add to Extainium** button on supported pages, turn on
**Files & settings > Page button**. With **Use Add to Chrome** also on, the
Chrome Web Store's own button opens Extainium's preview when Extainium
recognizes it. Both are off by default, and some browsers block them on the store.

| Source | What to enter |
| --- | --- |
| GitHub | `owner/repo` or a repository link |
| GitLab.com or Codeberg | A project link |
| Self-hosted GitLab | `gitlab:https://git.example.org/group/project` |
| Self-hosted Forgejo or Gitea | `forgejo:https://git.example.org/owner/repo` |
| Chrome Web Store | A listing link or the 32-letter extension ID |
| Microsoft Edge Add-ons | A listing link |
| Direct download or JSON release feed | `custom:https://example.org/extension.crx` or `custom:https://example.org/latest.json` |

For a local `.crx` or `.zip`, open **Files & settings > Install from file**.

## Review updates

Extainium checks every six hours by default. Select **Check all** to check
now. To change the schedule or switch to manual checks, open
**Files & settings > Updates**.

The toolbar badge counts available updates. Select **Update** for one
extension. To update several, select **Update all** in the toolbar menu.
Confirm each install in the browser.

- **New permissions:** Review the list on the card. Choose **Not now** to
  decide later or **Install anyway** to continue.
- **Different extension ID:** The browser treats the new build as a separate
  extension. Your existing data won't carry over.
- **Not applied yet:** If you accepted the update, restart the browser.
  If you cancelled, select **Install again**.

To skip updates for one extension, open **More > Pause updates** on its card.
Extainium still checks for updates but leaves them out of **Update all**.

## Manage your extensions

- **Switch between work and personal setups.** Under **Installed > Extension profiles**,
  name the current set of enabled extensions and select **Save current**.
  Select a saved profile and choose **Apply** to switch back.
- **Follow a test build.** Open **More** on a repository card to include
  pre-releases or install a specific release. If the author replaces files
  under the same release tag, enable **Track rolling tags**.
- **Investigate a problem after an update.** Check **Files & settings > Update & permission history**.
  Look under **More** for cached builds. The browser won't install an older
  version over a newer one.

## Back up or share your list

Under **Files & settings**, choose the export that fits your goal:

- **Backup > Export** saves your list and private signing keys. Keep the file
  private. You need the same key to reinstall a ZIP extension with the same ID.
- **Encrypted cross-device sync** lets you save an encrypted backup or sync
  it through a GitHub Gist or an HTTPS WebDAV server.
- **Share list > Export list** leaves out keys, tokens, and install status.
  Review the source links before you share the file.

## Privacy

Extainium contacts extension sources for previews, checks, and downloads.
It asks for access to sites it doesn't already have permission to use.
Optional GitLab, Forgejo, and Gitea tokens go only to the server you specify.
The GitHub token goes only to `api.github.com`.

To show the **+** or **✓** toolbar badge, Extainium reads the addresses of
open tabs on GitHub. It does the same on the extension stores, GitLab.com, and
Codeberg once it has access to them. Opening the toolbar menu also lets it read
the current tab's address. Extainium doesn't tell the site whether you track or
have installed its extension.

Extainium scans packages locally before installation. VirusTotal is optional.
Selecting **Check VirusTotal** sends a fingerprint of the installed package,
not the file. Saving an API key alone doesn't start a lookup.

## More

- [Build Extainium or publish a release](docs/build.md)
- [Connect a local AI assistant with MCP](docs/mcp.md)
- [Read the UI design notes](DESIGN.md)

## Credits and license

Extainium is a fork of the
[Titanium extension](https://github.com/jqssun/android-titanium-extension) by
jqssun, whose CRX3 packer and zip handling it builds on. GPL-2.0, see
[LICENSE](LICENSE).
