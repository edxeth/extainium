# AGENTS.md

Extainium is a Manifest V3 extension manager for Titanium on Android and ungoogled-chromium on desktop. It tracks GitHub and other forge releases, Chrome Web Store items and self-hosted extensions. Plain JavaScript, no framework or bundler.

- `src/lib/` is ES modules shared by the extension and the node tests; UI files (`src/options.js`, `src/popup.js`, `src/friendly.js`, `src/ui-logic.js`, `src/theme*.js`) import from it, never the other way round. UI decisions that need no DOM (permissions to request, card ids, install offer, list sections, popup summary, error count) live in `src/ui-logic.js` with node tests (`test/ui-logic.test.js`); `test/friendly.test.js` covers friendly()'s texts for the source errors.
- Wrap state-changing operations in `src/lib/manager.js` with `operation()` (also used by `originOperation`). Inside an operation call internal `…Now` functions, never another exported operation: the lock is not re-entrant. Event handlers take only `withStateLock` (see `test/oplock.test.js`).
- Which pages count for the page handoff (popup Add this page, per-tab "+" badge, page button) is decided only in `src/lib/pages.js`; the injected `src/page-button-content.js` asks the worker, which judges the browser-reported tab URL, never a URL in a message.
- Read-modify-write of `chrome.storage.local` goes through `withStateLock` / `updateRepo` in `src/lib/store.js`.
- Keep one copy of each signing key. Use `key:<repo key>` for GitHub and forge records and `filekey:<extension id>` for file keys (see `src/lib/store.js`). Never print or log key material; backups contain keys.
- `src/friendly.js` maps lib error messages to UI text by matching their wording. Changing an error message in `src/lib/` requires updating the matching rule there.
- New hosts go in `optional_host_permissions` only (a new required host disables the extension on update until re-approved); the UI requests a record's `needsOrigins` in the click handler. Update-server, forge, GitHub (API, feed, release files) and CRX fetches go through `fetchFrom` in `src/lib/net.js`: a redirect to a host without a permission fails naming that origin (read from `webRequest.onBeforeRedirect`), and the record keeps the last fetch's origins in `redirectOrigins` (replaced on every fetch result), so `needsOrigins` lists them. A URL or redirect hop is requested only when it is https and its host approved; a redirect whose destination the browser does not report is not followed; an Authorization or PRIVATE-TOKEN header stays on the first URL's origin, and a forge token is sent only to its instance's exact origin.
- Keep one record per extension ID, including during identity changes and backup import (see `test/store-claims.test.js` and `test/sources.test.js`).
- `src/manifest.json` `version` is the only version. Bump it for every build installed on a device: Chromium updates in place only to a higher version.
- `DESIGN.md` holds the UI decisions; style with the tokens in `src/style.css`, no new colours.
- `dist/` and the signing key are build outputs; never commit them.

## Commands

| Command | What it does |
| --- | --- |
| `npm test` | Run before handoff. XML property tests in `test/sources-parse.test.js` and `test/release-files.test.js` need `python3`. |
| `./build.sh` | Writes `dist/extainium.crx` signed with `$EXTAINIUM_PEM` (default `~/.config/extainium/extainium.pem`, created if missing). Needs `zip`. |
| `scripts/release.sh` | Publishes a GitHub release for the manifest version with `update_url` set. Public and irreversible: run only when the user asks for a release. |
| `python3 test/fixtures/make-zip-fixtures.py` | Regenerates the zip fixtures; `node test/fixtures/make-crx-fixtures.js` the CRX fixtures. |

## Tests in test/

- `src/lib/manager.js` caches a successful migration until the module reloads: a test that needs a fresh migration goes in its own test file.
- Update servers: `test/helpers/fake-update.js` serves the real saved answers listed in `test/fixtures/SOURCES.md`, and redirects as Chromium handles them for an extension (`redirects` option); `fakeChrome`'s `env.setPlatform("desktop")`, `env.granted` (host permissions) and `env.runtimeId` cover the desktop and permission paths.
- Use the fakes in `test/helpers/fake-chrome.js` and `test/helpers/fake-locks.js`; expected results come from specs or independent references (node:crypto, Python's zipfile and XML parser), not from Extainium's own encoders.

## Testing on a device

- Titanium installs a CRX only from a download started by an extension page and served as `application/x-chrome-extension`. To sideload a build: serve `dist/extainium.crx` with that Content-Type, `adb reverse` the port, and open `chrome-extension://jlbggdgofbcndkkdimpeccablefilpkm/install.html#<url-encoded crx URL>` (Titanium's bundled helper) in a normal tab, not a Custom Tab. Close open Extainium tabs first, or the update waits.
- DevTools: `adb forward tcp:<port> localabstract:chrome_devtools_remote`; with several adb devices set `ANDROID_SERIAL`.
