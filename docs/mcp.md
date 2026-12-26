# Extainium MCP Server

Extainium includes an optional, opt-in **Model Context Protocol (MCP)** bridge so external AI agents (Claude Code, Codex, Cursor, etc.) can inspect and manage tracked extensions.

## Architecture

- **Extension-first, zero new required permissions:** No new required permissions are added to `src/manifest.json` (auto-updates keep working).
- **No long-running daemon:** Your MCP client spawns `mcp/server.js` on demand over stdio and it exits cleanly when stdin closes.
- **Loopback WebSocket bridge:** While enabled in Extainium Options, the MV3 service worker connects outbound to `ws://127.0.0.1:<port>` (default `18473`) and authenticates with a 256-bit random bearer token (`crypto.timingSafeEqual` on the adapter).
- **Disabled by default & read-only by default:** The adapter listens on loopback when the client launches it. Extainium connects only when enabled in Options. Mutating tools stay disabled unless you also check **Allow mutating tools**.

## Compatibility and timeouts

Update the extension and `mcp/server.js` together. Bridge protocol 2 requires request deadlines. Keep the computer and phone clocks synchronized. The adapter waits up to 25 seconds to connect, then allows 30 seconds per request by default.

A mutation still queued at expiry will not start. Operations already running may finish. A timed-out or disconnected tool call with `outcome: "unknown"` may already have changed state. Check before retrying, especially after a partial list import. `"not_started"` means the request was not sent.

## Setup (Desktop Chromium / ungoogled-Chromium)

1. Open Extainium **Options → Files & settings → MCP server**.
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

3. Use the desktop configuration format on your computer, but copy the token and port from Titanium. Restore the port reversal if ADB disconnects. If several devices are connected, select the phone with `adb -s <serial> reverse tcp:18473 tcp:18473`.

## Using Pi coding agent

Merge the copied entry into `mcpServers` in `~/.pi/agent/mcp.json`. Use an absolute adapter path. Keep the token out of source control. For two browsers use two entries, e.g. `extainium_desktop` and `extainium_mobile`, each with its own token and port. Set the mobile port in Options and in its entry to 18474, then reverse `tcp:18474 tcp:18474` instead. Only one adapter can listen on each port at a time.

Run `/reload` in Pi after editing the config. Use `/mcp` to check the connection and reconnect after changing the mutation setting. Expect seven read-only tools or 19 with mutations enabled. Consider adding a short `description` to each server entry identifying its browser.

Keep Pi's default codemode exposure. Ask for cached status first. One `list_tracked` call includes installed versions, latest tags or versions, holds, errors and check times. Use `get_extension` only for individual notes and release history. To refresh, use `check_updates` instead of fetching the list again.

For example, with the default server name `extainium`, a codemode script can return only offered and held updates. This filters what reaches the model, not what the browser sends:

```js
const result = await tools.mcp__extainium__list_tracked({});
if (result.isError) return result.content;
return result.structuredContent.extensions
  .filter(e => ["update", "paused", "waiting"].includes(e.state))
  .map(e => [e.key, e.installed?.version, e.latest?.tag ?? e.latest?.version, e.state, e.error]);
```

Check errors and `checkedAt` before treating cached results as current. Release tags are not necessarily browser version numbers. To diagnose missing items, also inspect other states and `needsOrigins`.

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
| `preview_add` | Preview a repository, store listing or custom package/feed without tracking it. Raw update XML URLs are not accepted |
| `get_environment` | Get browser platform, version, install-blocked flag, and non-sensitive Extainium settings |
| `get_pending_reviews` | List pending permission, package security and identity reviews |
| `export_share_list` | Export the shareable extension list JSON (no signing keys or GitHub token) |

### Mutating tools (require **Allow mutating tools**)

| Tool | Description |
| --- | --- |
| `import_share_list` | Add eligible entries, skipping those that need host permissions |
| `check_updates` | Check for updates for one tracked extension (`key`) or all tracked extensions |
| `add_extension` | Track a repo, store listing or `custom:https://` package/feed. To select a release file, provide both `assetName` and `tag`. Returns the record `key`. |
| `install_update` | Hand off the latest available update for a tracked extension to the browser |
| `install_release` | Hand off a specific release tag (or latest build for non-release sources) |
| `track_installed` | Track by browser `extensionId`, including an installed extension with its own HTTPS update URL. Check `tracked` and `key`: a record can be saved while it awaits host permission. |
| `remove_extension` | Stop tracking, or pass `uninstall: true` to open the existing uninstall controls in Options |
| `set_paused` | Pause or resume update offers. Checks continue |
| `set_prereleases` | Include or exclude pre-releases for a tracked release-based extension |
| `set_template` | Set the release asset filename template, e.g. `ext-{version}.zip` |
| `set_min_release_age` | Set minimum release age in days (`0`–`365`) |
| `dismiss_access_review` | Dismiss a pending permission access review notice |

### Uninstall confirmation

With `uninstall: true`, `remove_extension` returns `needsConfirmation: true`,
`removed: false` and `uninstalled: false`. Nothing changes until you select
**Also uninstall the extension** on the highlighted card and tap **Remove
and uninstall**. Review any signing-key warning and confirm in the browser.
Closing the tab without confirming leaves tracking intact. Deleting a signing key can change the extension ID on reinstall. Check `list_tracked` for the outcome.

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

- **Private data:** The tools do not export signing keys, stored GitHub tokens or backups. Treat extension lists, source URLs and release notes as private. Share the MCP bearer token only with trusted clients.
- **Browser prompts stay human-in-the-loop:**
  - Host permission requests (`chrome.permissions.request`) require a user gesture in Extainium Options; tools return `needsPermission: true` with the needed origins instead of failing silently.
  - Access-review warnings (`needsAccessReview: true`) are never bypassed from MCP; confirm them in Extainium's UI.
  - The browser controls whether to offer an **Add extension** prompt. MCP cannot accept it.
