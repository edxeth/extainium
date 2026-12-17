// Isolated content script. The stores and GitHub use client-side navigation,
// so re-check the URL when its DOM changes rather than attaching to a layout.
(() => {
  const GITHUB_RESERVED = new Set([
    "about", "account", "apps", "blog", "codespaces", "collections", "contact", "customer-stories",
    "dashboard", "discussions", "enterprise", "events", "explore", "features", "gist", "gists",
    "issues", "join", "login", "logout", "marketplace", "new", "notifications", "orgs", "organizations",
    "packages", "pricing", "projects", "pulls", "readme", "search", "security", "sessions", "settings",
    "signup", "site", "sponsors", "stars", "topics", "trending", "users", "watching",
  ]);
  const supported = (url) => {
    const edge = url.origin === "https://microsoftedge.microsoft.com"
      && /^\/addons\/detail\/(?:[^/]+\/)?[a-p]{32}\/?$/i.test(url.pathname);
    const cws = url.origin === "https://chromewebstore.google.com"
      && /^\/detail\/(?:[^/]+\/)?[a-p]{32}(?:\/.*)?$/i.test(url.pathname);
    if (edge || cws) return true;
    if (url.origin !== "https://github.com") return false;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return false;
    const [owner, rawRepo, section] = parts;
    const repo = rawRepo.replace(/\.git$/i, "");
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return false;
    if (GITHUB_RESERVED.has(owner.toLowerCase())) return false;
    return parts.length === 2 || section === "releases";
  };
  const button = document.createElement("button");
  button.textContent = "Add to Extainium";
  button.type = "button";
  button.style.cssText = "position:fixed;bottom:24px;right:24px;z-index:2147483647;padding:12px 20px;border-radius:24px;cursor:pointer;font:600 14px system-ui;color:ButtonText;background:ButtonFace;border:1px solid ButtonText";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: "open-store-listing" });
      if (result?.error) throw new Error(result.error);
      button.textContent = "Opened in Extainium";
    } catch (e) {
      button.textContent = "Try again in Extainium";
      button.title = e.message;
    } finally { button.disabled = false; }
  });
  let previous;
  const refresh = () => {
    const url = new URL(location.href);
    const listing = supported(url);
    if (previous !== url.href) button.textContent = "Add to Extainium";
    previous = url.href;
    if (listing && !button.isConnected) document.body.append(button);
    else if (!listing && button.isConnected) button.remove();
  };
  new MutationObserver(refresh).observe(document.body, { childList: true, subtree: true });
  window.addEventListener("popstate", refresh);
  refresh();
})();
