# Fixtures of the CWS and update-URL sources

Fetched with curl on 2026-11-24 (anonymous, no cookies), saved unchanged:

- `cws-updatecheck-3ids.xml`: `GET https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3&prodversion=158.0.8127.100&x=id%3D<id>%26v%3D0.0.0.0%26uc` for Just Black (aghfnjkcakhmadgdomlmlhhaocbkloab), Dark Reader (eimadpbcbfnmbkopoojfekhnkhdbieeh) and uBlock Origin Lite (ddkjiahejlhfcafbddmgiahcphecmpfh).
- `cws-noupdate-malware-unknown.xml`: the same request for uBlock Origin MV2 (cjpalhdlnbpafiamejdnhcphjbkeiagm, noupdate), The Great Suspender (klbibkeccnjlkjkiokjodocebajanakg, noupdate with _malware="true") and aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (error-unknownApplication).
- `cws-just-black-3.crx`: the codebase of Just Black in the first answer (6593 bytes, sha256 97146df4dd16804575c8599cea9e7f49412f4e369f64c631e38c09bf111c7bb3, both as the answer announces). Carries Google's publisher proof.
- `ublock-jsdelivr-update.xml`: `GET https://cdn.jsdelivr.net/gh/gorhill/uBlock@master/dist/chromium/update.xml`, the update_url of uBlock Origin's self-hosted CRX.

Fetched by the hongkongkiwi-browser/extainium fork, saved unchanged:

- `edge-update.xml`: Microsoft Edge Add-ons' answer for uBlock Origin (odfafepnkmbhccpbejgmiehpchacaeak), fetched 2026-12-16 from `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=updatecheck&prod=edgecrx&acceptformat=crx3&prodversion=158.0.0.0` with the ID and version in `x`. Its http codebase on `msedgeextensions.f.tlu.dl.delivery.mp.microsoft.com` is signed and expires; the same request without prodversion (2026-12-17) answers in the same form, and the codebase's path and query at `https://msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com` serve the CRX (200, `application/x-chrome-extension`).
- `kill-referrer-update.xml`: the Chrome Web Store's answer for Kill the Referrer (bbanejjnomfdapclboglpaldknagccia), fetched 2026-12-16 from `https://clients2.google.com/service/update2/crx` with response=updatecheck, acceptformat=crx3, prodversion=158.0.0.0 and x=id/v/uc. Both the answer and the signed CRX's manifest spell the version `1.03`.

# Fixtures of the GitLab and Forgejo sources

Fetched with curl on 2026-12-17 (anonymous, no cookies, no token), saved unchanged; `*.headers` hold the status line and headers (`curl -D`):

- `codeberg-libredirect-releases.json` / `.headers`: `GET https://codeberg.org/api/v1/repos/LibRedirect/browser_extension/releases?limit=3` (Codeberg runs Forgejo): LibRedirect v3.5.1, v3.5.0 and v3.4.0, each with a `.crx` and a `.zip` attachment, and a `Link` header with rel="next". The answer allows any origin (`access-control-allow-origin: *`); the attachment downloads (`/releases/download/<tag>/<file>`, 200 without a redirect, Range answered 206) send no such header, so an extension needs the host permission for `https://codeberg.org/*` to read them. An unknown repo answers 404 with `{"message":"The target couldn't be found."}`.
- `gitlab-gnome-simple-pleasures-releases.json` / `.headers`: `GET https://gitlab.gnome.org/api/v4/projects/somepaulo%2Fsimple-pleasures/releases?per_page=2` (a self-hosted GitLab; gitlab.com rate-limited this address while the fixtures were made): two releases whose one asset link is named "Installable extension archive" and points to a `…/-/raw/main/<file>.zip?ref_type=heads&inline=false` URL.
- `gitlab-429.txt` / `.headers`: gitlab.com's answer to `GET https://gitlab.com/api/v4/projects/histre%2Fbrowser-extension/releases?per_page=2` after about 60 anonymous API requests in a minute from one address: HTTP 429, `text/plain` "Rate limit exceeded; …", `retry-after: 2188` and `ratelimit-reset` (epoch seconds). Codeberg answered a rate-limited search the same way (HTTP 429, plain text).

# GitHub release downloads

Fetched with curl on 2026-12-17 (anonymous, no cookies, no token), saved unchanged:

- `github-ublock-asset-redirect.headers`: `curl -sS -L -D <file> -H 'Range: bytes=0-65535'` of `https://github.com/gorhill/uBlock/releases/download/1.77.4/uBlock0_1.77.4.chromium.crx` (the first 64 KiB, as a CRX's ID is read): github.com answers 302 to a signed, expiring `https://release-assets.githubusercontent.com/github-production-release-asset/…` URL, which answers 206 (`content-range: bytes 0-65535/6133658`). Neither hop sends CORS headers, so the extension reads them through its required host permissions. The same day, `curl -sI -L` of this file without Range and of the 1.40.0 and 1.20.0 chromium.zip assets showed the same single 302 to release-assets.githubusercontent.com, then 200.
