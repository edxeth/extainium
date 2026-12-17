// Isolated content script. The store uses client-side navigation, so re-check
// the URL when its DOM changes rather than attaching to a particular layout.
(() => {
  const button = document.createElement("button");
  button.textContent = "Add to Extainium";
  button.type = "button";
  button.style.cssText = "position:fixed;bottom:24px;right:24px;z-index:2147483647;padding:12px 20px;border-radius:24px;cursor:pointer;font:600 14px system-ui;color:ButtonText;background:ButtonFace;border:1px solid ButtonText";
  button.addEventListener("click", async () => {
    const clickedUrl = location.href;
    button.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: "open-store-listing" });
      if (result?.error) throw new Error(result.error);
      if (location.href === clickedUrl) button.textContent = "Opened in Extainium";
    } catch (e) {
      if (location.href === clickedUrl) {
        button.textContent = "Try again in Extainium";
        button.title = e.message;
      }
    } finally { button.disabled = false; }
  });
  let previous;
  let generation = 0;
  const refresh = (force = false) => {
    const url = new URL(location.href);
    const edge = url.origin === "https://microsoftedge.microsoft.com"
      && /^\/addons\/detail\/(?:[^/]+\/)?[a-p]{32}\/?$/.test(url.pathname);
    const listing = edge || url.origin === "https://chromewebstore.google.com"
      && /^\/detail\/(?:[^/]+\/)?[a-p]{32}\/?$/.test(url.pathname);
    if (previous !== url.href || force) {
      const current = url.href;
      const request = ++generation;
      previous = current;
      button.textContent = "Add to Extainium";
      button.disabled = false;
      button.title = "";
      if (listing) Promise.resolve().then(() => chrome.runtime.sendMessage({ type: "store-listing-info" })).then((reply) => {
        if (request === generation && previous === current && reply?.label) button.textContent = reply.label;
      }).catch(() => {});
    }
    if (listing && !button.isConnected) document.body.append(button);
    else if (!listing && button.isConnected) button.remove();
  };
  new MutationObserver(() => refresh()).observe(document.body, { childList: true, subtree: true });
  window.addEventListener("popstate", () => refresh());
  window.addEventListener("focus", () => refresh(true));
  refresh();
})();
