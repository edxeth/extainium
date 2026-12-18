// Use Add to Chrome (#46): src/page-button-content.js takes a trusted plain click on the Chrome Web
// Store's own enabled Add button, and only that, and opens Extainium's Add (page-button-open) instead.
// The pages below copy the structure, labels and states observed on the live store (live-control
// evidence, 2026-12-18: disabled in Chromium 158 for Dark Reader en/de/ja and uBlock Origin Lite en;
// enabled in Chrome for Testing 153 for Dark Reader en/de, live-enabled.md): the Add <button> (no
// aria-label, label in a span) sits four levels below the block that holds the listing's <h1>, with
// the ratings-info button and Share; a banner above the h1 keeps an enabled "Install Chrome" in both
// states; tabs and carousel buttons are elsewhere. Class names are the generated ones.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fakeChrome } from "./helpers/fake-chrome.js";
import { CWS_STORE_ORIGIN, PAGE_STORE_ORIGINS } from "../src/lib/pages.js";
import { getPageButtonNative, handlePageMessage, syncPageButton } from "../src/page-button.js";

const SCRIPT = readFileSync(new URL("../src/page-button-content.js", import.meta.url), "utf8");
const ID = "eimadpbcbfnmbkopoojfekhnkhdbieeh";
const LISTING = "https://chromewebstore.google.com/detail/dark-reader/" + ID;
const OTHER = "https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh";
// The labels observed live, per <html lang>.
const LABELS = { en: "Add to Chrome", de: "Hinzufügen", ja: "Chrome に追加" };
const BANNER = { en: "Install Chrome", de: "Chrome installieren", ja: "Chrome をインストール" };

// ---- a small DOM: elements with attributes, children, text, a box and a computed style ----
class El {
  constructor(tag, attrs = {}, kids = []) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.kids = [];
    this.parentElement = null;
    this.ownText = "";
    this.rect = { width: 120, height: 40 };
    this.css = { display: "block", visibility: "visible", pointerEvents: "auto", opacity: "1" };
    for (const k of kids) this.append(k);
  }
  append(k) {
    if (typeof k === "string") this.ownText += k;
    else { k.parentElement = this; this.kids.push(k); }
    return this;
  }
  remove() {
    if (this.parentElement) this.parentElement.kids.splice(this.parentElement.kids.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceWith(other) {
    const p = this.parentElement;
    p.kids[p.kids.indexOf(this)] = other;
    other.parentElement = p;
    this.parentElement = null;
  }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  get disabled() { return this.tagName === "BUTTON" && this.hasAttribute("disabled"); }
  get textContent() { return this.ownText + this.kids.map((k) => k.textContent).join(""); }
  get isConnected() { let n = this; while (n.parentElement) n = n.parentElement; return n.tagName === "HTML"; }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  querySelectorAll(sel) {
    const tag = sel.toUpperCase();
    assert.match(sel, /^[a-z0-9]+$/, "the fake DOM knows only tag selectors");
    const out = [];
    const walk = (e) => { for (const k of e.kids) { if (k.tagName === tag) out.push(k); walk(k); } };
    walk(this);
    return out;
  }
  getBoundingClientRect() { return this.isConnected ? { ...this.rect } : { width: 0, height: 0 }; }
}
const el = (tag, attrs, ...kids) => new El(tag, attrs, kids);
// The store's buttons: label in a span among empty spans, as served.
const storeButton = (label, attrs = {}) => el("button", { class: "UywwFc-LgbsSe", jscontroller: "O626Fe", ...attrs },
  el("span", { class: "XjoK4b" }), el("span", { class: "UywwFc-vQzf8d" }, label), el("span", {}));
const disable = (b) => { b.setAttribute("disabled", ""); b.css.pointerEvents = "none"; return b; };

// A listing page as observed: banner, header block (h1 + Add), Share, tabs, carousel.
function listingPage({ lang = "en", add = LABELS[lang], enabled = true, title = "Dark Reader" } = {}) {
  // enabled: no aria-describedby (live-enabled C4); disabled: disabled + aria-describedby + pointer-events none
  const addButton = add === null ? null : storeButton(add, enabled ? { jsname: "wQO0od" } : { "aria-describedby": "i2" });
  if (addButton && !enabled) disable(addButton);
  const share = el("button", { class: "mUIrbf-LgbsSe" }, lang === "de" ? "Teilen" : "Share");
  const header = el("div", { class: "dSsD7e" },
    el("div", { class: "title" }, el("a", {}, el("h1", {}, title))),
    el("div", { class: "ratings" }, el("button", { "aria-label": "Ratings are updated daily and may not reflect the most recent reviews." })),
    el("div", { class: "kgmDH" }, el("div", { class: "OdjmDb" }, el("div", {}, ...(addButton ? [addButton] : [])))),
    el("div", { class: "share" }, share));
  const tabs = el("div", { role: "tablist" }, el("button", { role: "tab" }, "Discover"), el("button", { role: "tab" }, "Extensions"));
  const banner = el("div", { class: "banner" }, el("span", {}, "Switch to Chrome to install extensions and themes"),
    el("button", { class: "mUIrbf-LgbsSe", "aria-label": "Switch to Chrome to install extensions and themes " + BANNER[lang] }, BANNER[lang]));
  const carousel = el("div", { "aria-roledescription": "carousel" }, el("button", { "aria-label": "Previous slide" }), el("button", { "aria-label": "Next slide" }));
  const body = el("body", {}, tabs, el("main", {}, banner, el("section", { class: "lwrbTd" }, header), carousel));
  const html = el("html", { lang }, body);
  return { html, body, header, addButton, banner: banner.kids[1], share, ratings: header.kids[1].kids[0], tabs, carousel };
}

// Loads the real content script into the page. answer(msg, href) plays the worker.
function load(page, href, answer, { runtimeId = "ext", navigationApi = true } = {}) {
  const sent = [];
  const navigationListeners = [];
  const messageListeners = [];
  const windowListeners = [];
  const observers = [];
  const floating = { attrs: {}, textContent: "", style: {}, listeners: {},
    addEventListener(t, fn) { this.listeners[t] = fn; }, removeAttribute(k) { delete this.attrs[k]; }, set title(v) { this.attrs.title = v; } };
  const host = { isConnected: false, attachShadow: () => ({ append: () => {} }), remove() { this.isConnected = false; } };
  const location = { href };
  const runtime = {
    id: runtimeId,
    sendMessage: (msg) => { sent.push(msg); return Promise.resolve().then(() => answer(msg, location.href)); },
    onMessage: {
      addListener: (fn) => messageListeners.push(fn),
      removeListener: (fn) => { const i = messageListeners.indexOf(fn); if (i >= 0) messageListeners.splice(i, 1); },
    },
  };
  const document = {
    documentElement: Object.assign(page.html, { append: (n) => { if (n === host) host.isConnected = true; else El.prototype.append.call(page.html, n); } }),
    body: page.body,
    createElement: (tag) => (tag === "button" ? floating : host),
    querySelectorAll: (sel) => page.html.querySelectorAll(sel),
  };
  class MutationObserver {
    constructor(fn) { this.fn = fn; this.on = false; observers.push(this); }
    observe(target, options) { assert.equal(target, page.html); this.options = options; this.on = true; }
    disconnect() { this.on = false; }
  }
  const window = {
    addEventListener: (type, fn, capture) => windowListeners.push({ type, fn, capture: capture === true || capture?.capture === true }),
    removeEventListener: (type, fn, capture) => {
      const c = capture === true || capture?.capture === true;
      const i = windowListeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === c);
      if (i >= 0) windowListeners.splice(i, 1);
    },
  };
  // The Navigation API (Chromium 102+): currententrychange fires synchronously on pushState / replaceState.
  if (navigationApi) {
    window.navigation = {
      addEventListener: (type, fn) => navigationListeners.push({ type, fn }),
      removeEventListener: (type, fn) => {
        const i = navigationListeners.findIndex((l) => l.type === type && l.fn === fn);
        if (i >= 0) navigationListeners.splice(i, 1);
      },
    };
  }
  runInNewContext(SCRIPT, {
    location, setTimeout, clearTimeout, document, window, MutationObserver,
    getComputedStyle: (e) => ({ ...e.css }),
    chrome: { runtime },
  });
  // A click as the browser dispatches it on window first (capture), then the page's own handlers
  // unless propagation was stopped. Returns what happened to it.
  const click = (target, init = {}) => {
    const ev = { type: "click", isTrusted: true, button: 0, detail: 1, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
      target, defaultPrevented: false, stopped: false, ...init,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; } };
    for (const l of windowListeners.filter((x) => x.type === "click")) l.fn(ev);
    return { prevented: ev.defaultPrevented, stopped: ev.stopped, pageSawIt: !ev.stopped };
  };
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  return {
    sent, host, floating, location, runtime, settle, click, windowListeners, observers,
    opens: () => sent.filter((m) => m.type === "page-button-open" || m.type === "page-button-native-open").length,
    notify: () => { for (const l of [...messageListeners]) l({ type: "page-button-refresh" }, { id: runtimeId }); },
    popstate: () => { for (const l of windowListeners.filter((x) => x.type === "popstate")) l.fn(); },
    // the page changed its DOM: the observer fires, the script looks again after its short pause
    mutate: async () => { for (const o of observers) if (o.on) o.fn([]); await settle(150); },
    // an attribute change, delivered as MutationObserver does: only to observers whose attributeFilter names it
    attribute: async (e, name, value) => {
      e.setAttribute(name, value);
      for (const o of observers) if (o.on && o.options.attributes && (!o.options.attributeFilter || o.options.attributeFilter.includes(name))) o.fn([]);
      await settle(150);
    },
    clickListeners: () => windowListeners.filter((x) => x.type === "click").length,
    navigationListeners,
    // a same-document navigation (pushState) with no DOM change and no popstate
    navigate: (url) => {
      location.href = url;
      for (const l of navigationListeners.filter((x) => x.type === "currententrychange")) l.fn({ navigationType: "push" });
    },
    // a CSS transition or animation ended on target; the event bubbles to window
    styleEnd: async (target, type = "transitionend") => {
      for (const l of windowListeners.filter((x) => x.type === type)) l.fn({ type, target });
      await settle(150);
    },
  };
}

// The worker's answers for an opted-in user on a store listing.
const optedIn = (msg, href) => (msg.type === "page-button-supported"
  ? { supported: true, off: false, url: href, ...(href.startsWith("https://chromewebstore.google.com/detail/") ? { nativeAction: true } : {}) }
  : { ok: true });
const notOptedIn = (msg, href) => (msg.type === "page-button-supported" ? { supported: true, off: false, url: href } : { ok: true });
const snapshot = (b) => JSON.stringify({ attrs: b.attrs, text: b.textContent, css: b.css });

// Requirement: with the opt-in, a trusted plain click on the observed enabled Add (en/de/ja) is suppressed,
// opens Add in Extainium once, and the store's button looks as before; the floating button is not shown.
for (const lang of ["en", "de", "ja"]) {
  test("Use Add to Chrome (" + lang + "): a trusted plain click on the enabled Add opens Extainium once instead", async () => {
    const page = listingPage({ lang });
    const s = load(page, LISTING + "?hl=" + lang, optedIn);
    await s.settle();
    assert.equal(s.host.isConnected, false, "no floating button while the store's Add is taken");
    const before = snapshot(page.addButton);
    const r = s.click(page.addButton.kids[1]); // the label span inside the button
    assert.deepEqual(r, { prevented: true, stopped: true, pageSawIt: false });
    assert.equal(s.opens(), 1);
    assert.deepEqual(s.click(page.addButton), { prevented: true, stopped: true, pageSawIt: false }, "a second click while opening is still taken");
    await s.settle();
    assert.equal(s.opens(), 1, "opened once");
    assert.equal(snapshot(page.addButton), before, "the store's button is not changed");
    for (const m of s.sent) assert.deepEqual(Object.keys(m), ["type"], "nothing but the type is sent");
    s.click(page.addButton);
    await s.settle();
    assert.equal(s.opens(), 2, "a later click opens again");
  });
}

// Requirement: without the opt-in nothing changes: the page keeps its button, the floating button is shown.
test("without nativeAction the store's Add click is left alone and the floating button is shown", async () => {
  const page = listingPage();
  const s = load(page, LISTING, notOptedIn);
  await s.settle();
  assert.equal(s.host.isConnected, true);
  assert.deepEqual(s.click(page.addButton), { prevented: false, stopped: false, pageSawIt: true });
  assert.equal(s.opens(), 0);
  assert.equal(s.clickListeners(), 0, "no click listener at all");
  assert.equal(s.observers.filter((o) => o.on).length, 0, "no observer");
});

// Requirement: only the enabled, visible, unique Add in the heading area counts; other states and
// controls keep their own behaviour and the floating button is the fallback.
const NOT_A_TARGET = {
  "disabled Add (as observed in Chromium)": (p) => disable(p.addButton),
  "disabled attribute alone": (p) => p.addButton.setAttribute("disabled", ""),
  "h1 nearer to Add than the heading block": (p) => { const h = p.header.querySelectorAll("h1")[0]; h.remove(); p.addButton.parentElement.parentElement.append(h); },
  "aria-disabled Add": (p) => p.addButton.setAttribute("aria-disabled", "true"),
  "pointer-events none": (p) => { p.addButton.css.pointerEvents = "none"; },
  "zero-size Add": (p) => { p.addButton.rect = { width: 0, height: 0 }; },
  "visibility hidden": (p) => { p.addButton.css.visibility = "hidden"; },
  "display none": (p) => { p.addButton.css.display = "none"; },
  "inside a hidden ancestor": (p) => p.addButton.parentElement.setAttribute("hidden", ""),
  // review 47 F5: opacity is not inherited in computed style; the ancestor's makes the Add invisible
  "inside a transparent ancestor": (p) => { p.addButton.parentElement.parentElement.css.opacity = "0"; },
  "inside aria-hidden": (p) => p.addButton.parentElement.setAttribute("aria-hidden", "true"),
  "inside a disabled fieldset": (p) => { const f = el("fieldset", { disabled: "" }); p.addButton.replaceWith(f); f.append(p.addButton); },
  "Remove from Chrome": (p) => p.addButton.replaceWith(storeButton("Remove from Chrome")),
  "Manage label": (p) => p.addButton.replaceWith(storeButton("Manage")),
  "label with extra words": (p) => p.addButton.replaceWith(storeButton("Add to Chrome (beta)")),
  "same class names, other text": (p) => p.addButton.replaceWith(storeButton("Share")),
  "label of another locale (de on an en page)": (p) => p.addButton.replaceWith(storeButton("Hinzufügen")),
  "aria-label naming something else": (p) => p.addButton.setAttribute("aria-label", "Remove from Chrome"),
  "two Add buttons": (p) => p.addButton.parentElement.append(storeButton("Add to Chrome")),
  "a second visible Add elsewhere": (p) => p.body.append(storeButton("Add to Chrome")),
  "no Add": (p) => p.addButton.remove(),
  "no h1": (p) => p.header.querySelectorAll("h1")[0].remove(),
  "two h1": (p) => p.body.append(el("h1", {}, "Other")),
  "Add outside the heading area": (p) => { p.addButton.remove(); p.body.append(el("div", {}, el("div", {}, p.addButton))); },
  "Add five levels below the heading block": (p) => { const d = el("div"); p.addButton.replaceWith(d); d.append(p.addButton); },
  "Add in a tablist": (p) => { p.addButton.remove(); p.header.append(el("div", { role: "tablist" }, p.addButton)); },
  "Add in a carousel": (p) => { p.addButton.remove(); p.header.append(el("div", { "aria-roledescription": "carousel" }, p.addButton)); },
  "a language without an observed label": (p) => p.html.setAttribute("lang", "fr"),
  "Add as a link, not a button": (p) => p.addButton.replaceWith(el("a", { role: "button" }, "Add to Chrome")),
};
for (const [name, change] of Object.entries(NOT_A_TARGET)) {
  test("not the enabled Add (" + name + "): the click is the page's and the floating button is shown", async () => {
    const page = listingPage();
    change(page);
    const s = load(page, LISTING, optedIn);
    await s.settle();
    assert.equal(s.host.isConnected, true, "floating fallback");
    const clicked = page.html.querySelectorAll("button").filter((b) => /Add to Chrome|Remove|Manage|Share|Hinzuf/.test(b.textContent));
    for (const b of [...clicked, page.banner, page.share]) {
      assert.deepEqual(s.click(b), { prevented: false, stopped: false, pageSawIt: true }, b.textContent);
    }
    assert.equal(s.opens(), 0);
  });
}

// Requirement: unrelated controls next to a recognized Add keep their own clicks.
test("with Add recognized, Install Chrome, Share, tabs, carousel and the h1 keep their clicks", async () => {
  const page = listingPage();
  const s = load(page, LISTING, optedIn);
  await s.settle();
  const h1 = page.header.querySelectorAll("h1")[0];
  for (const t of [page.banner, page.share, page.ratings, page.tabs.kids[0], page.carousel.kids[1], h1, page.header, page.body]) {
    assert.deepEqual(s.click(t), { prevented: false, stopped: false, pageSawIt: true }, t.textContent || t.tagName);
  }
  assert.equal(s.opens(), 0);
});

// Requirement: only the user's own plain click: page-dispatched clicks, modified clicks and other buttons pass.
test("untrusted, modified and non-primary clicks on Add are not taken", async () => {
  const page = listingPage();
  const s = load(page, LISTING, optedIn);
  await s.settle();
  for (const init of [{ isTrusted: false }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    assert.deepEqual(s.click(page.addButton, init), { prevented: false, stopped: false, pageSawIt: true }, JSON.stringify(init));
  }
  assert.equal(s.opens(), 0);
  assert.equal(s.click(page.addButton, { detail: 0 }).prevented, true, "a keyboard activation is a plain click");
});

// Requirement (SPA): the click is taken only while the URL is the one the worker approved; after a
// same-document navigation it waits for the worker's new answer.
test("after a same-document navigation the click is the page's until the worker approves the new URL", async () => {
  const page = listingPage();
  let hold = null;
  const s = load(page, LISTING, (msg, href) => (hold && msg.type === "page-button-supported" ? hold.then(() => optedIn(msg, href)) : optedIn(msg, href)));
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  let release;
  hold = new Promise((r) => { release = r; });
  s.location.href = OTHER; // pushState to another listing; the page re-renders the same header
  assert.equal(s.click(page.addButton).prevented, false, "not approved for this URL yet");
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false, "the answer is still on its way");
  release();
  hold = null;
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true, "approved for the new listing");
  s.location.href = "https://chromewebstore.google.com/category/extensions";
  s.popstate();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
  assert.equal(s.clickListeners(), 0, "off the listing the script stops watching clicks");
  assert.equal(s.observers.filter((o) => o.on).length, 0);
});

// Requirement: an answer about the URL before a history change does not arm the click.
test("an answer naming the previous URL does not take the click", async () => {
  const page = listingPage();
  let first = true;
  const s = load(page, OTHER, (msg, href) => {
    if (msg.type === "page-button-supported" && first) { first = false; return { supported: true, off: false, url: LISTING, nativeAction: true }; }
    return notOptedIn(msg, href);
  });
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
  await s.settle(300);
  assert.equal(s.click(page.addButton).prevented, false);
  assert.equal(s.host.isConnected, true);
});

// Requirement: a setting turned off or revoked (the worker's refresh, answered without nativeAction or "off")
// gives the click back to the page.
test("a stale or revoked setting gives the click back: without nativeAction the floating button returns, off stops", async () => {
  const page = listingPage();
  let mode = "native";
  const s = load(page, LISTING, (msg, href) => (mode === "native" ? optedIn(msg, href) : mode === "plain" ? notOptedIn(msg, href)
    : { supported: false, off: true, url: href }));
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  mode = "plain";
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
  assert.equal(s.host.isConnected, true);
  mode = "native";
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  assert.equal(s.host.isConnected, false);
  mode = "off";
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
  assert.equal(s.host.isConnected, false);
  assert.equal(s.windowListeners.length, 0, "stopped");
});

// Requirement: when opening fails, the user sees the floating button with the reason and the store's
// button works natively again.
test("a failed open shows the floating button with the reason and leaves the next click to the page", async () => {
  for (const fail of [() => ({ error: "The page button is turned off in Extainium." }), () => { throw new Error("worker gone"); }]) {
    const page = listingPage();
    const s = load(page, LISTING, (msg, href) => (msg.type === "page-button-native-open" ? fail() : optedIn(msg, href)));
    await s.settle();
    assert.equal(s.click(page.addButton).prevented, true);
    await s.settle();
    assert.equal(s.host.isConnected, true);
    assert.equal(s.floating.textContent, "Could not open Extainium");
    assert.match(s.floating.attrs.title, /turned off|worker gone/);
    assert.equal(s.click(page.addButton).prevented, false);
    assert.equal(s.opens(), 1);
  }
});

// Requirement: when Extainium was updated or removed (invalidated context), the store's button works natively.
test("an invalidated extension context leaves the click to the page and stops", async () => {
  const page = listingPage();
  const s = load(page, LISTING, optedIn);
  await s.settle();
  s.runtime.id = undefined;
  s.runtime.sendMessage = () => { throw new Error("Extension context invalidated."); };
  assert.deepEqual(s.click(page.addButton), { prevented: false, stopped: false, pageSawIt: true });
  assert.equal(s.clickListeners(), 0);
  assert.equal(s.host.isConnected, false);
});

// Requirement: a send that throws at once (context invalidated between the checks) does not leave the click eaten silently.
test("a send that throws during the click shows the fallback and gives later clicks back", async () => {
  const page = listingPage();
  const s = load(page, LISTING, optedIn);
  await s.settle();
  s.runtime.sendMessage = () => { throw new Error("Extension context invalidated."); };
  s.click(page.addButton);
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
});

// Requirement (rerender): the store enables Add after its own script runs and may replace the element;
// the script follows the DOM, and the click check at click time is what counts.
test("the script follows the store's re-renders: enabled later, replaced, removed", async () => {
  const page = listingPage({ enabled: false });
  const s = load(page, LISTING, optedIn);
  await s.settle();
  assert.equal(s.host.isConnected, true, "disabled at first: floating");
  assert.equal(s.click(page.addButton).prevented, false);
  const [observer] = s.observers.filter((o) => o.on);
  assert.ok(observer.options.subtree && observer.options.childList && observer.options.attributes);
  page.addButton.removeAttribute("disabled");
  page.addButton.css.pointerEvents = "auto";
  await s.mutate();
  assert.equal(s.host.isConnected, false, "enabled: the store's button is used");
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  const fresh = storeButton("Add to Chrome");
  page.addButton.replaceWith(fresh);
  // even before the observer's pause ends, the click is judged on the DOM as it is
  assert.equal(s.click(page.addButton).prevented, false, "the detached old button");
  assert.equal(s.click(fresh).prevented, true, "the new button");
  await s.mutate();
  await s.settle();
  fresh.remove();
  await s.mutate();
  assert.equal(s.host.isConnected, true, "gone: floating");
  page.header.kids[1].append(disable(storeButton("Add to Chrome")));
  await s.mutate();
  assert.equal(s.host.isConnected, true);
});

// Requirement: end to end with the real worker: only after the opt-in does the click open Add with the
// listing's canonical link, in one new tab; revoking the access gives the click back after the worker's refresh.
test("with the real worker: opt-in takes the click and opens Add once; revocation gives it back", async () => {
  const env = fakeChrome();
  env.store.schema = 2;
  env.grantedApis.add("scripting");
  for (const o of PAGE_STORE_ORIGINS) env.granted.add(o);
  await syncPageButton();
  const own = { id: env.runtimeId, url: "chrome-extension://" + env.runtimeId + "/options.html" };
  const page = listingPage();
  const href = LISTING + "?hl=en";
  const s = load(page, href, (msg, now) => handlePageMessage(msg, { id: env.runtimeId, url: href, frameId: 0, tab: { id: 5, index: 2, url: now } }),
    { runtimeId: env.runtimeId });
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false, "not opted in");
  assert.equal(s.host.isConnected, true);
  assert.deepEqual(await handlePageMessage({ type: "page-button-native-set", on: true }, own), { native: true });
  s.notify(); // the worker's page-button-refresh
  await s.settle();
  assert.equal(s.host.isConnected, false);
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  assert.equal(env.createdTabs.length, 1);
  assert.equal(new URL(env.createdTabs[0].url).searchParams.get("add"), LISTING);
  env.granted.delete(CWS_STORE_ORIGIN); // revoked in the browser's settings
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
  assert.equal(env.createdTabs.length, 1, "nothing more opened");
});

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const optedInProfile = async () => {
  const env = fakeChrome();
  env.store.schema = 2;
  env.grantedApis.add("scripting");
  for (const o of PAGE_STORE_ORIGINS) env.granted.add(o);
  const own = { id: env.runtimeId, url: "chrome-extension://" + env.runtimeId + "/options.html" };
  assert.deepEqual(await handlePageMessage({ type: "page-button-native-set", on: true }, own), { native: true });
  return { env, own, sender: (now) => ({ id: env.runtimeId, url: LISTING, frameId: 0, tab: { id: 5, index: 2, url: now } }) };
};

// Requirement (review 47 F1): once turning Use Add to Chrome off has returned, a click on the store's Add is
// the page's, even while the page's new answer is still on its way, and the worker refuses a native handoff
// from a page that still thinks it is on (its refresh was lost).
test("with the real worker: after Use Add to Chrome is turned off, no click is taken and no handoff completes", async () => {
  const { env, own, sender } = await optedInProfile();
  const page = listingPage();
  let hold = null;
  const s = load(page, LISTING, (msg, now) => (hold && msg.type === "page-button-supported"
    ? hold.promise.then(() => handlePageMessage(msg, sender(now))) : handlePageMessage(msg, sender(now))), { runtimeId: env.runtimeId });
  await s.settle();
  assert.equal(s.host.isConnected, false, "armed");
  hold = deferred();
  env.tabs.set(5, { id: 5, url: LISTING, contentScript: true });
  chrome.tabs.sendMessage = async () => { s.notify(); }; // delivered to this page's listener
  assert.deepEqual(await handlePageMessage({ type: "page-button-native-set", on: false }, own), { native: false });
  assert.equal(s.click(page.addButton).prevented, false, "the store's click once Off is reported");
  assert.equal(s.host.isConnected, true, "the floating button meanwhile");
  hold.resolve();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, false);
  assert.equal(env.createdTabs.length, 0);
  // a page that missed the refresh: the worker checks the setting again
  assert.deepEqual(await handlePageMessage({ type: "page-button-native-open" }, sender(LISTING)), { error: "Use Add to Chrome is turned off in Extainium." });
  assert.equal(env.createdTabs.length, 0);
  // and only on a Chrome Web Store listing, while the floating button's own open works on any supported page
  await handlePageMessage({ type: "page-button-native-set", on: true }, own);
  const edge = "https://microsoftedge.microsoft.com/addons/detail/ublock-origin/" + ID;
  assert.ok((await handlePageMessage({ type: "page-button-native-open" }, { ...sender(edge), url: edge })).error);
  assert.deepEqual(await handlePageMessage({ type: "page-button-open" }, { ...sender(edge), url: edge }), { ok: true });
  assert.deepEqual(await handlePageMessage({ type: "page-button-native-open" }, sender(LISTING)), { ok: true });
  assert.equal(env.createdTabs.length, 2);
  assert.equal(await getPageButtonNative(), true);
});

// Requirement (review 47 F2): an open still on its way for one listing neither swallows the click on the
// next approved listing nor, failing later, takes that listing's approval or shows its error there.
test("an open in flight belongs to its listing: the next listing's click opens, the old failure does not touch it", async () => {
  const page = listingPage();
  const gate = deferred();
  let first = true;
  const s = load(page, LISTING, (msg, href) => {
    if (msg.type !== "page-button-supported" && first) { first = false; return gate.promise; }
    return optedIn(msg, href);
  });
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  s.location.href = OTHER;
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  assert.equal(s.opens(), 2, "the second listing's click is handed off");
  gate.resolve({ error: "old listing failed" });
  await s.settle();
  assert.equal(s.host.isConnected, false, "still taken on the second listing");
  assert.equal(s.floating.attrs.title, undefined);
  assert.equal(s.click(page.addButton).prevented, true);
});

// Requirement (review 47 F3): after a same-document navigation the floating button is the fallback while the
// new URL is unanswered (the old approval ends at once), and the store's click stays the page's.
test("after a navigation, the floating button shows until the worker approves the new listing", async () => {
  const page = listingPage();
  let hold = null;
  const s = load(page, LISTING, (msg, href) => (hold && msg.type === "page-button-supported" ? hold.promise.then(() => optedIn(msg, href)) : optedIn(msg, href)));
  await s.settle();
  assert.equal(s.host.isConnected, false);
  hold = deferred();
  s.location.href = OTHER; // pushState; the store re-renders before the worker's refresh arrives
  await s.mutate();
  assert.equal(s.host.isConnected, true, "fallback before the refresh");
  s.notify();
  await s.settle(150);
  assert.equal(s.host.isConnected, true, "fallback while the answer is on its way");
  assert.equal(s.click(page.addButton).prevented, false);
  hold.resolve();
  await s.settle();
  assert.equal(s.host.isConnected, false, "approved for the new listing");
  assert.equal(s.click(page.addButton).prevented, true);
});

// Requirement (review 47 F6): a change of any attribute the recognition reads re-evaluates the fallback,
// here the store marking the Add's area as a carousel.
test("an attribute that makes the Add no target brings the floating button back", async () => {
  const page = listingPage();
  const s = load(page, LISTING, optedIn);
  await s.settle();
  assert.equal(s.host.isConnected, false);
  await s.attribute(page.addButton.parentElement, "aria-roledescription", "carousel");
  assert.equal(s.host.isConnected, true);
  assert.equal(s.click(page.addButton).prevented, false);
});

// Requirement (review 59 F2): an open's failure that arrives after a same-document navigation, before any
// worker answer, is about a page that is gone: it is not shown on the new page.
test("an old failure arriving after a URL-only navigation is not shown on the new page", async () => {
  for (const navigationApi of [true, false]) {
    const page = listingPage();
    const gate = deferred();
    let hold = null;
    const s = load(page, LISTING, (msg, href) => (msg.type === "page-button-native-open" ? gate.promise
      : hold ? hold.promise.then(() => optedIn(msg, href)) : optedIn(msg, href)), { navigationApi });
    await s.settle();
    assert.equal(s.click(page.addButton).prevented, true);
    await s.settle();
    hold = deferred(); // the worker's answer about the new page is still on its way
    if (navigationApi) s.navigate(OTHER); else s.location.href = OTHER;
    gate.resolve({ error: "old listing failed" });
    await s.settle();
    assert.notEqual(s.floating.textContent, "Could not open Extainium", "navigationApi " + navigationApi);
    assert.equal(s.floating.attrs.title, undefined);
  }
});

// Requirement (review 59 F2): leaving a listing and coming back is a new navigation; the earlier visit's
// failure does not take back the click approved for the new visit.
test("an old failure after leaving and returning to the listing does not disarm the new visit", async () => {
  const page = listingPage();
  const gate = deferred();
  let first = true;
  const s = load(page, LISTING, (msg, href) => {
    if (msg.type === "page-button-native-open" && first) { first = false; return gate.promise; }
    return optedIn(msg, href);
  });
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  s.navigate(OTHER);
  await s.settle();
  s.navigate(LISTING);
  await s.settle();
  gate.resolve({ error: "earlier visit failed" });
  await s.settle();
  assert.equal(s.floating.attrs.title, undefined);
  assert.equal(s.host.isConnected, false, "still taken on this visit");
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  assert.equal(s.opens(), 2, "this visit's click is handed off");
});

// Requirement (review 59 F3): a URL-only navigation (pushState, no DOM change, no popstate) shows the floating
// fallback at once, without waiting for the worker's refresh or a mutation; stop() removes the listener.
test("a URL-only navigation shows the floating button before any answer or refresh", async () => {
  const page = listingPage();
  let hold = null;
  const s = load(page, LISTING, (msg, href) => (href.includes("/category/") ? { supported: false, off: true, url: href }
    : hold && msg.type === "page-button-supported" ? hold.promise.then(() => optedIn(msg, href)) : optedIn(msg, href)));
  await s.settle();
  assert.equal(s.host.isConnected, false);
  hold = deferred();
  s.navigate(OTHER);
  assert.equal(s.host.isConnected, true, "fallback right after the navigation");
  assert.equal(s.click(page.addButton).prevented, false);
  hold.resolve();
  await s.settle();
  assert.equal(s.host.isConnected, false, "approved for the new listing");
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  hold = null;
  s.navigate("https://chromewebstore.google.com/category/extensions");
  await s.settle();
  assert.equal(s.navigationListeners.length, 0, "a stopped script leaves no navigation listener");
});

// Requirement (review 59 F8): a refresh for the same navigation (e.g. an unrelated permission change) keeps an
// open in flight: a second click is taken but opens nothing more.
test("a same-page refresh while an open is in flight does not open a second time", async () => {
  const page = listingPage();
  const gate = deferred();
  let first = true;
  const s = load(page, LISTING, (msg, href) => {
    if (msg.type === "page-button-native-open" && first) { first = false; return gate.promise; }
    return optedIn(msg, href);
  });
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  s.notify();
  await s.settle();
  assert.equal(s.click(page.addButton).prevented, true);
  await s.settle();
  assert.equal(s.opens(), 1, "one open for the pending handoff");
  gate.resolve({ ok: true });
  await s.settle();
  s.click(page.addButton);
  await s.settle();
  assert.equal(s.opens(), 2, "a later click opens again");
});

// Requirement (review 59 F9): a CSS fade that ends without another DOM mutation re-evaluates the fallback:
// the now-invisible Add is no target, so the floating button shows.
test("a transition or animation that hides the Add brings the floating button back", async () => {
  for (const type of ["transitionend", "animationend"]) {
    const page = listingPage();
    const s = load(page, LISTING, optedIn);
    await s.settle();
    const area = page.addButton.parentElement;
    await s.attribute(area, "class", "fade-out"); // the observer looks while the fade runs
    assert.equal(s.host.isConnected, false);
    area.css.opacity = "0"; // the fade ends: computed style changed, no mutation
    await s.styleEnd(area, type);
    assert.equal(s.host.isConnected, true, type);
    assert.equal(s.click(page.addButton).prevented, false);
  }
});
