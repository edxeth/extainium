// The optional page button, injected (isolated world, top frame) into Edge
// Add-ons, github.com, gitlab.com and codeberg.org pages (lib/pages.js
// PAGE_SCRIPT_MATCHES; the last two only while Extainium holds their host),
// and into Chrome Web Store pages where the browser allows it
// (PAGE_CWS_SCRIPT_MATCHES). It adds its own floating button and leaves the
// page's own install button alone. Which pages count is decided
// in one place, lib/pages.js: this script asks the service worker, which
// judges the URL the browser reports for this frame, never one from here.
// The stores and GitHub navigate without reloading: the worker sees the tab's
// URL change (tabs.onUpdated, also for pushState / replaceState) and sends
// page-button-refresh, as it does when the button is turned off; popstate is
// caught here too. Answered "off", the button goes away and the script stops.
(() => {
  const host = document.createElement("div");
  // A closed shadow root: the page's styles and scripts do not reach the button.
  const root = host.attachShadow({ mode: "closed" });
  const button = document.createElement("button");
  button.type = "button";
  // System colours: this is the page's surface, not Extainium's.
  button.style.cssText = "position:fixed;inset-block-end:24px;inset-inline-end:24px;z-index:2147483647;"
    + "min-block-size:44px;padding:10px 20px;border-radius:22px;cursor:pointer;font:600 14px system-ui,sans-serif;"
    + "color:ButtonText;background:ButtonFace;border:1px solid ButtonText;box-shadow:0 2px 8px rgb(0 0 0 / 0.25)";
  const LABEL = "Add to Extainium";
  button.textContent = LABEL;
  root.append(button);

  let busy = false;
  button.addEventListener("click", async (e) => {
    // Only the user's own click: a click the page dispatches (button.click()) is not trusted.
    if (!e.isTrusted || busy) return;
    busy = true;
    button.removeAttribute("title");
    try {
      const result = await chrome.runtime.sendMessage({ type: "page-button-open" });
      if (result && result.error) throw new Error(result.error);
      button.textContent = "Opened in Extainium";
    } catch (err) {
      button.textContent = "Could not open Extainium";
      button.title = err.message;
    } finally {
      busy = false;
    }
  });

  let seen = null; // the URL last asked about
  let asked = 0; // the latest question; an older answer is dropped
  let stopped = false;
  const show = (on) => {
    if (on && !host.isConnected) document.documentElement.append(host);
    else if (!on && host.isConnected) host.remove();
  };
  // The answer names the URL the browser reported; right after a history change
  // it can still be the previous one, so ask again a few times.
  // force: ask even when the URL is the one asked about (the worker's refresh).
  const refresh = (retries = 5, force = false) => {
    if (stopped || (location.href === seen && retries === 5 && !force)) return;
    seen = location.href;
    button.textContent = LABEL;
    button.removeAttribute("title");
    const question = ++asked;
    chrome.runtime.sendMessage({ type: "page-button-supported" }).then(
      (answer) => {
        if (question !== asked || stopped) return;
        if (answer && answer.off) return stop();
        if (answer && answer.url !== location.href && retries > 0) setTimeout(() => refresh(retries - 1), 200);
        else show(!!(answer && answer.supported));
      },
      () => { if (question === asked) show(false); }); // Extainium was updated or removed: this script is orphaned
  };
  const onPopstate = () => refresh();
  // Only Extainium's worker can send this (tabs.sendMessage); the page cannot.
  const onMessage = (msg, sender) => {
    if (sender.id === chrome.runtime.id && msg && msg.type === "page-button-refresh") refresh(5, true);
  };
  function stop() {
    stopped = true;
    show(false);
    window.removeEventListener("popstate", onPopstate);
    chrome.runtime.onMessage.removeListener(onMessage);
  }
  window.addEventListener("popstate", onPopstate);
  chrome.runtime.onMessage.addListener(onMessage);
  refresh();
})();
