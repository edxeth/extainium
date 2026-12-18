// Hands a CRX to the browser installer. Titanium allows off-store CRX installs
// when the download's initiator is a chrome-extension:// page, so this must run
// in an extension page (blob URLs do not exist in the service worker).

import { CRX_MIME } from "./crx.js";

// Unique per install so the browser never asks "Download file again?".
// No "." at all, so the file has no extension: Chromium's file type policy
// rates ".crx" ALLOW_ON_USER_GESTURE (download_file_types.asciipb), and a
// chrome.downloads download has no gesture, so a ".crx" name made it
// DANGEROUS_FILE and acceptDanger showed the "Confirm download"/Keep dialog.
// An extension-less name keeps no extension (DownloadTargetDeterminer's
// GenerateSafeFileName adds none) and gets the default, not-dangerous type;
// the browser still installs it, as it recognises a CRX by the Blob's MIME type
// (extensions::IsExtensionDownload). Chromium 158 sources; see README.
function crxFilename(base) {
  const cleaned = String(base)
    .replace(/\.(crx|zip)$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return `${cleaned || "extension"}-${Date.now()}`;
}

// Resolves with the download id once the CRX is downloaded; the browser then
// shows its "Add extension?" prompt. onTarget(seenAt) is awaited before that
// with the time (Date.now()) this page first saw the download's file named:
// the browser reports filename "" while it waits for a Save dialog, and the
// path once the target is set (seen on ungoogled-chromium 158). Not called
// when the download had completed before this page first saw it named.
// onUrl(url) is awaited before the download starts with the blob URL it
// starts from (unique per call), so the caller can find the download by it
// (downloads.search { url }) should this page go away before it learns the
// id. onStarted(id) is awaited as soon as the download id is known, so the
// caller can track the file before it completes. A failed
// download rejects; deleting what it left is the caller's job.
export async function installCrx(crxBytes, name, { onUrl = async () => {}, onStarted = async () => {}, onTarget = async () => {} } = {}) {
  const url = URL.createObjectURL(new Blob([crxBytes], { type: CRX_MIME }));
  const filename = crxFilename(name);
  try {
    await onUrl(url);
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  let id;
  try {
    id = await chrome.downloads.download({ url, filename });
  } catch (e) {
    URL.revokeObjectURL(url);
    throw new Error(`download ${filename}: ${e.message}`);
  }
  await onStarted(id);
  return new Promise((resolve, reject) => {
    let settled = false;
    let targetSeen = null; // onTarget's promise, once called
    const target = (filename) => {
      if (filename && !targetSeen) targetSeen = onTarget(Date.now());
    };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      URL.revokeObjectURL(url);
      if (err) {
        if (targetSeen) targetSeen.catch(() => {}); // the download's error is the one reported
        reject(err);
      } else Promise.resolve(targetSeen).then(() => resolve(id), reject);
    };
    const accept = (danger) => {
      if (danger && danger !== "safe" && danger !== "accepted") {
        chrome.downloads.acceptDanger(id).catch((e) => finish(new Error(`accept download of ${filename}: ${e.message}`)));
      }
    };
    const onState = (state, error) => {
      if (state === "complete") finish();
      else if (state === "interrupted") {
        finish(Object.assign(new Error(`download of ${filename} interrupted: ${error || "unknown reason"}`), { code: "DOWNLOAD_INTERRUPTED" }));
      }
    };
    const onChanged = (delta) => {
      if (delta.id !== id) return;
      accept(delta.danger && delta.danger.current);
      target(delta.filename && delta.filename.current);
      onState(delta.state && delta.state.current, delta.error && delta.error.current);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id }).then(([item]) => {
      if (!item) return finish(new Error(`download #${id} of ${filename} vanished`));
      accept(item.danger);
      // A file named before this page listened is timed only while the
      // download still runs; seen complete, when it was named is not known
      // here (the service worker notes it, noteDownloadChanged).
      if (item.state === "in_progress") target(item.filename);
      onState(item.state, item.error);
    });
  });
}
