# Extainium MCP Server

Extainium includes an optional, opt-in **Model Context Protocol (MCP)** bridge so external AI agents (Claude Code, Codex, Cursor, etc.) can inspect and manage tracked extensions.

## Architecture

- **Extension-first, zero new required permissions:** No new required permissions are added to `src/manifest.json` (auto-updates keep working).
- **No long-running daemon:** Your MCP client spawns `mcp/server.js` on demand over stdio and it exits cleanly when stdin closes.
- **Loopback WebSocket bridge:** While enabled in Extainium Options, the MV3 service worker connects outbound to `ws://127.0.0.1:<port>` (default `18473`) and authenticates with a 256-bit random bearer token (`crypto.timingSafeEqual` on the adapter).
- **Disabled by default & read-only by default:** Nothing listens or connects until you enable **MCP server** in Extainium Options. Mutating tools stay disabled unless you also check **Allow mutating tools**.

## Setup (Desktop Chromium / ungoogled-Chromium)

1. Open Extainium **Options → Settings → MCP server**.
2. Enable **Enable local MCP bridge**.
3. Optionally enable **Allow mutating tools** if you want agents to check updates, add/remove tracked extensions, or trigger install/update hand-offs.
4. Click **Copy MCP config** and paste it into your MCP client configuration, replacing `/path/to/extainium` with your local checkout path:

```json
{
  "mcpServers": {
    "extainium": {
      "command": "node",
      "args": ["/path/to/extainium/mcp/server.js"],
      "env": {
        "EXTAINIUM_MCP_PORT": "18473",
        "EXTAINIUM_MCP_TOKEN": "<your-token-from-extainium-options>"
      }
    }
  }
}
```

5. When your MCP client starts a session, it spawns `mcp/server.js`. Extainium automatically reconnects (or click **Reconnect** in Options for immediate connection).

## Setup (Android Titanium)

Because Extainium connects outbound to `127.0.0.1:<port>`, Android Titanium works with the exact same adapter over USB/wireless ADB port reversal:

1. Enable **Enable local MCP bridge** in Extainium Options on Titanium.
2. Forward the device's loopback port to your host machine:

```sh
adb reverse tcp:18473 tcp:18473
```

3. Use the same MCP client config on your host machine with the token from Titanium's Extainium Options.

## Resources and updates

Use `resources/list` and `resources/read` for JSON snapshots of
`extainium://tracked`, `extainium://installed`, `extainium://environment`
and `extainium://share-list`. The adapter advertises `resources.subscribe`.
Send `resources/subscribe` with `{"uri":"extainium://tracked"}`, for example,
then read the snapshot. A `notifications/resources/updated` message means
that snapshot may have changed. Read it again for the latest values.
Use `resources/unsubscribe` with the same URI to stop updates. Subscriptions
last for the stdio session. Changes while disconnected are not replayed.

## Available Tools

### Read-only tools (enabled when MCP bridge is on)

| Tool | Description |
| --- | --- |
| `list_tracked` | List tracked extensions with update state, installed version, latest release, and errors |
| `list_installed` | List extensions currently installed in the browser and whether Extainium tracks them |
| `get_extension` | Get detailed status, notes, and recent releases for a tracked extension by `key` |
| `preview_add` | Preview adding a repo, store URL/ID, or update XML URL without modifying state |
| `get_environment` | Get browser platform, version, install-blocked flag, and non-sensitive Extainium settings |
| `get_pending_reviews` | List pending permission, package security and identity reviews |
| `export_share_list` | Export the shareable extension list JSON (no signing keys or GitHub token) |

### Mutating tools (require **Allow mutating tools**)

| Tool | Description |
| --- | --- |
| `import_share_list` | Add eligible entries, skipping those that need host permissions |
| `check_updates` | Check for updates for one tracked extension (`key`) or all tracked extensions |
| `add_extension` | Start tracking by repo, store URL/ID, or update XML URL. To select a release file, provide both `assetName` and `tag`. Returns the record `key`. |
| `install_update` | Hand off the latest available update for a tracked extension to the browser |
| `install_release` | Hand off a specific release tag (or latest build for non-release sources) |
| `track_installed` | Track by browser `extensionId`. Check `tracked` and `key`: a record can be saved while it awaits host permission. |
| `remove_extension` | Stop tracking, or pass `uninstall: true` to open the existing uninstall controls in Options |
| `set_paused` | Pause or resume update checks for a tracked extension |
| `set_prereleases` | Include or exclude pre-releases for a tracked release-based extension |
| `set_template` | Set the release asset filename template |
| `set_min_release_age` | Set minimum release age in days (`0`–`365`) |
| `dismiss_access_review` | Dismiss a pending permission access review notice |

### Uninstall confirmation

With `uninstall: true`, `remove_extension` returns `needsConfirmation: true`,
`removed: false` and `uninstalled: false`. Nothing changes until you select
**Also uninstall the extension** on the highlighted card and tap **Remove
and uninstall**. Review any signing-key warning and confirm in the browser.
Closing the tab leaves tracking intact. Check `list_tracked` for the outcome.

## Installation results

`install_update` and `install_release` open an Extainium tab for the download.
Keep it open while the handoff runs. Reloading it does not repeat the request.
The tab stays open to show the outcome.

- `handedOff: true` means the file reached the browser. Check `handOffState`:
  `confirmed` means the browser reported the version, `pending` means it has
  not, `no-prompt` means no prompt was detected, and `ended` means Extainium
  no longer has a handoff to check.
- With `handedOff: false`, check `reason`. Only `current` means already up to
  date. An update can instead be paused, waiting for its minimum age, unavailable,
  or awaiting permission or review.
- `needsSecurityReview: true` means the package scanner stopped the handoff.
  Review the findings in Extainium. MCP cannot accept them for you.
- After 20 seconds a request still running in its tab returns `in-progress`.
  Check the tab and `list_tracked` before retrying. Do not start another
  release install while the browser is waiting for confirmation.

## Security & Human-in-the-Loop Guarantees

- **Secrets never leave the browser:** Signing keys (`key:*`, `fileKey:*`), GitHub personal access tokens, and encrypted/raw backups are never exposed over MCP.
- **Browser prompts stay human-in-the-loop:**
  - Host permission requests (`chrome.permissions.request`) require a user gesture in Extainium Options; tools return `needsPermission: true` with the needed origins instead of failing silently.
  - Access-review warnings (`needsAccessReview: true`) are never bypassed from MCP; confirm them in Extainium's UI.
  - The browser controls whether to offer an **Add extension** prompt. MCP cannot accept it.
