# Fixtures of the CWS and update-URL sources

Fetched with curl on 2026-11-24 (anonymous, no cookies), saved unchanged:

- `cws-updatecheck-3ids.xml`: `GET https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3&prodversion=158.0.8127.100&x=id%3D<id>%26v%3D0.0.0.0%26uc` for Just Black (aghfnjkcakhmadgdomlmlhhaocbkloab), Dark Reader (eimadpbcbfnmbkopoojfekhnkhdbieeh) and uBlock Origin Lite (ddkjiahejlhfcafbddmgiahcphecmpfh).
- `cws-noupdate-malware-unknown.xml`: the same request for uBlock Origin MV2 (cjpalhdlnbpafiamejdnhcphjbkeiagm, noupdate), The Great Suspender (klbibkeccnjlkjkiokjodocebajanakg, noupdate with _malware="true") and aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (error-unknownApplication).
- `cws-just-black-3.crx`: the codebase of Just Black in the first answer (6593 bytes, sha256 97146df4dd16804575c8599cea9e7f49412f4e369f64c631e38c09bf111c7bb3, both as the answer announces). Carries Google's publisher proof.
- `ublock-jsdelivr-update.xml`: `GET https://cdn.jsdelivr.net/gh/gorhill/uBlock@master/dist/chromium/update.xml`, the update_url of uBlock Origin's self-hosted CRX.

Fetched by the hongkongkiwi-browser/extainium fork, saved unchanged:

- `edge-update.xml`: Microsoft Edge Add-ons' answer for uBlock Origin (odfafepnkmbhccpbejgmiehpchacaeak), fetched 2026-12-16 from `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=updatecheck&prod=edgecrx&acceptformat=crx3&prodversion=158.0.0.0` with the ID and version in `x`. Its http codebase on `msedgeextensions.f.tlu.dl.delivery.mp.microsoft.com` is signed and expires; the same request without prodversion (2026-12-17) answers in the same form, and the codebase's path and query at `https://msedgeextensions.sf.tlu.dl.delivery.mp.microsoft.com` serve the CRX (200, `application/x-chrome-extension`).
- `kill-referrer-update.xml`: the Chrome Web Store's answer for Kill the Referrer (bbanejjnomfdapclboglpaldknagccia), fetched 2026-12-16 from `https://clients2.google.com/service/update2/crx` with response=updatecheck, acceptformat=crx3, prodversion=158.0.0.0 and x=id/v/uc. Both the answer and the signed CRX's manifest spell the version `1.03`.
