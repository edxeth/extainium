# Build Extainium

Install Node.js 22 or later, `zip`, and `python3` for the XML tests.
Run these commands from the repository root:

```sh
npm install
npm test
./build.sh
```

The build writes `dist/extainium.zip` and `dist/extainium.crx`.
`build.sh` uses the signing key at `$EXTAINIUM_PEM`, which defaults to
`~/.config/extainium/extainium.pem`. If the file is missing, the script
creates a key with file permissions `600`.

Keep the key private and reuse it for updates. A different key gives the
extension a different ID. Your own build won't replace the published one.

## Host updates yourself

Set these variables before you run `./build.sh`:

- Set `EXTAINIUM_UPDATE_URL` to the URL where you plan to serve `updates.xml`.
  The build sets `update_url` in the packaged manifest without changing `src/manifest.json`.
- Set `EXTAINIUM_CODEBASE` to the download URL for `extainium.crx`.
  The build writes that URL to `dist/updates.xml`.

Publish both files at the URLs you chose. Titanium checks the update URL
itself. On ungoogled-chromium, Extainium tracks its own updates.

## Publish a GitHub release

The release script uses the GitHub repository at `origin` for the release
and both update URLs. To publish elsewhere, set `EXTAINIUM_REPO` to `owner/repo`.

1. Sign in with `gh auth login` using an account with push access.
2. Increase `version` in `src/manifest.json`.
3. Add one `## [<version>]` section with release notes to `CHANGELOG.md`.
4. Commit and push your changes. Check that `git status` shows a clean working tree.
5. Verify the destination and signing key before you publish.
6. Run `scripts/release.sh`.

The script builds and publishes `extainium.crx`, `extainium.zip`, and
`updates.xml` in the GitHub release for `v<version>`.
