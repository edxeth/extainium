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
//
// Use Add to Chrome (opt-in; the worker answers nativeAction: true only then
// and only on a Chrome Web Store listing): while the store shows its own
// enabled Add to Chrome, a trusted plain click on it opens Extainium's Add
// (page-button-native-open, which the worker checks against the setting again)
// instead, and the floating button stays hidden. The
// store's button is not changed; nothing installs. Recognized only as
// observed on the live store (2026-12-18): exactly one visible, enabled
// <button> whose whole text is the observed label for the page's language,
// four levels below the block that holds the page's single <h1>, outside tab
// lists and carousels. Anything else (disabled, Remove, Manage, other labels
// or languages, two candidates) keeps its own click and the floating button
// shows. The check runs again at click time, on the DOM as it is then, and
// only while the page is still at the URL the worker approved. Each question
// to the worker (a navigation, the worker's refresh) withdraws that approval
// first and shows the floating button for a supported page until the answer.
// A same-document navigation is seen at once through the Navigation API's
// currententrychange (pushState without a DOM change or popstate), where the
// browser has it. An open in flight belongs to its navigation (URL and visit):
// a refresh of the same visit keeps it (no second open), a failure arriving
// after the page moved on is dropped. The end of a CSS transition or animation
// looks at the Add again (a fade changes visibility without a DOM mutation).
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

  // The store's Add label per <html lang>, exactly as observed (no "Chrome" in de).
  const ADD_LABELS = { en: "Add to Chrome", de: "Hinzufügen", ja: "Chrome に追加" };
  const HEADING_HOPS = 4; // button → … → the block with the <h1>, as observed
  const words = (s) => (s || "").replace(/\s+/g, " ").trim();
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return false;
    const css = getComputedStyle(el);
    if (css.display === "none" || css.visibility !== "visible" || css.pointerEvents === "none") return false;
    // opacity is not inherited: a transparent ancestor hides the element without changing its own value
    for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).opacity === "0") return false;
    return true;
  };
  // An ancestor that hides the button, disables it, or makes it part of something else.
  const offLimits = (el) => {
    for (let n = el; n; n = n.parentElement) {
      if (n.hasAttribute("hidden") || n.hasAttribute("inert") || n.getAttribute("aria-hidden") === "true") return true;
      if (n.getAttribute("aria-disabled") === "true") return true;
      if (n.tagName === "FIELDSET" && n.hasAttribute("disabled")) return true;
      if (n !== el && /^(tablist|tab|menu|menubar|listbox|dialog|alertdialog)$/.test(n.getAttribute("role") || "")) return true;
      if (/carousel/i.test(n.getAttribute("aria-roledescription") || "")) return true;
    }
    return false;
  };
  // The store's enabled Add to Chrome, or null when there is none or more than one.
  const storeAdd = () => {
    const label = ADD_LABELS[(document.documentElement.getAttribute("lang") || "").toLowerCase().split("-")[0]];
    if (!label) return null;
    const headings = [...document.querySelectorAll("h1")].filter(shown);
    if (headings.length !== 1) return null;
    const found = [...document.querySelectorAll("button")].filter((b) => words(b.textContent) === label && shown(b));
    if (found.length !== 1) return null;
    const add = found[0];
    if (add.disabled || offLimits(add)) return null;
    if (add.hasAttribute("aria-label") && words(add.getAttribute("aria-label")) !== label) return null;
    let block = add;
    for (let i = 0; i < HEADING_HOPS; i++) block = block && block.parentElement;
    if (!block || block === document.body || block === document.documentElement || !block.contains(headings[0])) return null;
    for (let n = add.parentElement; n !== block; n = n.parentElement) if (n.contains(headings[0])) return null;
    return add;
  };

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
  let supported = false; // the worker's last answer for this page
  let visit = 0; // counts URL changes: a navigation away and back is a new visit
  // The worker's approval for Use Add to Chrome: { url }, a new one per answer, else null.
  let approval = null;
  // The open in flight, { url, visit }, else null: it belongs to that navigation, not to an approval.
  let opening = null;
  let observer = null;
  let pause = null;
  const show = (on) => {
    if (on && !host.isConnected) document.documentElement.append(host);
    else if (!on && host.isConnected) host.remove();
  };
  // The floating button shows unless the store's own Add is taken over.
  const update = () => show(supported && !(approval && approval.url === location.href && storeAdd()));
  const ask = (msg) => {
    try {
      return chrome.runtime.sendMessage(msg);
    } catch (err) { // Extension context invalidated: Extainium was updated or removed
      return Promise.reject(err);
    }
  };
  // The user's own plain click on the store's Add, at the URL the worker approved.
  const onClick = (e) => {
    const mine = approval;
    if (!mine || !e.isTrusted || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (location.href !== mine.url) return; // navigated: wait for the worker's answer about the new page
    const add = storeAdd();
    if (!add || !add.contains(e.target)) return;
    if (!chrome.runtime || !chrome.runtime.id) return stop(); // orphaned: the store's button works as before
    e.preventDefault();
    e.stopImmediatePropagation();
    if (opening && opening.visit === visit && opening.url === location.href) return; // this visit's open is on its way
    const pending = opening = { url: location.href, visit };
    ask({ type: "page-button-native-open" }).then((result) => {
      if (result && result.error) throw new Error(result.error);
    }).catch((err) => {
      if (!chrome.runtime || !chrome.runtime.id) return stop();
      if (pending.visit !== visit || pending.url !== location.href) return; // about a page that is gone
      // Give the store's button back and show the floating one with the reason.
      disarm();
      button.textContent = "Could not open Extainium";
      button.title = err.message;
      update();
    }).finally(() => { if (opening === pending) opening = null; });
  };
  const onMutation = () => {
    if (pause === null) pause = setTimeout(() => { pause = null; if (!stopped) update(); }, 100);
  };
  const arm = (url) => {
    disarm();
    approval = { url };
    window.addEventListener("click", onClick, true);
    // a fade or animation ends without a DOM mutation; both events bubble to window
    window.addEventListener("transitionend", onMutation, true);
    window.addEventListener("animationend", onMutation, true);
    if (typeof MutationObserver === "function") {
      observer = new MutationObserver(onMutation);
      // every attribute storeAdd, shown and offLimits read
      observer.observe(document.documentElement, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ["disabled", "aria-disabled", "aria-hidden", "aria-label", "aria-roledescription", "hidden", "inert",
          "style", "class", "lang", "role"],
      });
    }
  };
  function disarm() {
    if (!approval) return;
    approval = null;
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("transitionend", onMutation, true);
    window.removeEventListener("animationend", onMutation, true);
    if (observer) observer.disconnect();
    observer = null;
    clearTimeout(pause);
    pause = null;
  }
  // The answer names the URL the browser reported; right after a history change
  // it can still be the previous one, so ask again a few times.
  // force: ask even when the URL is the one asked about (the worker's refresh).
  const refresh = (retries = 5, force = false) => {
    if (stopped || (location.href === seen && retries === 5 && !force)) return;
    if (location.href !== seen) visit++;
    seen = location.href;
    button.textContent = LABEL;
    button.removeAttribute("title");
    // The old approval ends now, not when the answer comes (which may never come).
    disarm();
    update();
    const question = ++asked;
    ask({ type: "page-button-supported" }).then(
      (answer) => {
        if (question !== asked || stopped) return;
        if (answer && answer.off) return stop();
        if (answer && answer.url !== location.href && retries > 0) return setTimeout(() => refresh(retries - 1), 200);
        supported = !!(answer && answer.supported);
        if (supported && answer.nativeAction === true && answer.url === location.href) arm(answer.url);
        else disarm();
        update();
      },
      () => { // Extainium was updated or removed: this script is orphaned
        if (question !== asked) return;
        supported = false;
        disarm();
        show(false);
      });
  };
  const onPopstate = () => refresh();
  const navigation = window.navigation; // absent before Chromium 102: popstate and the worker's refresh remain
  // Only Extainium's worker can send this (tabs.sendMessage); the page cannot.
  const onMessage = (msg, sender) => {
    if (sender.id === chrome.runtime.id && msg && msg.type === "page-button-refresh") refresh(5, true);
  };
  function stop() {
    stopped = true;
    disarm();
    show(false);
    window.removeEventListener("popstate", onPopstate);
    if (navigation) navigation.removeEventListener("currententrychange", onPopstate);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {} // an orphaned script's runtime may refuse; nothing is left to undo
  }
  window.addEventListener("popstate", onPopstate);
  if (navigation) navigation.addEventListener("currententrychange", onPopstate);
  chrome.runtime.onMessage.addListener(onMessage);
  refresh();
})();
