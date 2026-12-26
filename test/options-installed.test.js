// The options page's Installed tab (src/options.js): quick toggles, pins, profiles and
// changes made elsewhere, driven by clicks on the page built from src/options.html.
// The lib is the real one; only the browser (chrome.*, the DOM) is faked.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeChrome } from "./helpers/fake-chrome.js";

// ---- the parts of the DOM that options.js uses ----

const VOID = new Set(["meta", "link", "input", "br"]);

// Compound selectors (tag, #id, .class, [attr], [attr=value]), descendants and lists.
function matchesCompound(el, compound) {
  const tag = compound.match(/^[a-z][\w-]*/i);
  if (tag && el.tag !== tag[0]) return false;
  for (const [, kind, name, , value] of compound.matchAll(/([#.[])([\w-]+)(=["']?([^"'\]]*)["']?)?/g)) {
    if (kind === "#" && el.id !== name) return false;
    if (kind === "." && !el.classList.contains(name)) return false;
    if (kind === "[") {
      const has = name === "type" ? el.type : el.getAttribute(name);
      if (has === null || (value !== undefined && has !== value)) return false;
    }
  }
  return true;
}
function matches(el, selector) {
  return selector.split(",").some((one) => {
    const parts = one.trim().split(/\s+/);
    if (!matchesCompound(el, parts.pop())) return false;
    for (let up = el.parent; parts.length && up instanceof El; up = up.parent) if (matchesCompound(up, parts.at(-1))) parts.pop();
    return !parts.length;
  });
}

class Target {
  listeners = [];
  addEventListener(type, listener, capture = false) { this.listeners.push({ type, listener, capture }); }
}

class El extends Target {
  constructor(tag, page) {
    super();
    Object.assign(this, {
      tag, page, parent: null, childNodes: [], attributes: new Map(), id: "", className: "", type: "", hidden: false, checked: false,
      isDisabled: false, chosen: "", open: false, tabIndex: 0, title: "", src: "", alt: "", href: "", htmlFor: "", placeholder: "", required: false,
      style: { setProperty() {} },
    });
    const el = this;
    this.dataset = new Proxy({}, {
      get: (_, k) => el.getAttribute("data-" + k) ?? undefined,
      set: (_, k, v) => (el.setAttribute("data-" + k, v), true),
      deleteProperty: (_, k) => (el.removeAttribute("data-" + k), true),
    });
    const names = () => el.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (c) => names().includes(c),
      add: (c) => { el.className = [...new Set([...names(), c])].join(" "); },
      remove: (c) => { el.className = names().filter((n) => n !== c).join(" "); },
      toggle: (c, on) => (on ? el.classList.add(c) : el.classList.remove(c)),
    };
  }
  get children() { return this.childNodes.filter((c) => c instanceof El); }
  get options() { return this.all().filter((c) => c.tag === "option"); }
  get parentElement() { return this.parent instanceof El ? this.parent : null; }
  get textContent() { return this.childNodes.map((c) => (c instanceof El ? c.textContent : c)).join(""); }
  set textContent(text) { this.replaceChildren(...(text === "" ? [] : [text])); }
  get isConnected() { return this.parent === this.page.document || !!this.parent?.isConnected; }
  // Chromium moves focus off a control that becomes disabled.
  get disabled() { return this.isDisabled; }
  set disabled(on) {
    this.isDisabled = on;
    if (on && this.page.focused === this) this.page.focused = null;
  }
  // A select's value is that of an option it holds; a new list selects its first option.
  get value() {
    if (this.tag !== "select") return this.chosen;
    return this.options.some((o) => o.value === this.chosen) ? this.chosen : "";
  }
  set value(v) { this.chosen = String(v); }
  append(...nodes) {
    for (const n of nodes) {
      if (n instanceof El) n.parent = this;
      this.childNodes.push(n instanceof El ? n : String(n));
    }
  }
  prepend(node) { node.parent = this; this.childNodes.unshift(node); }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parent = null;
    this.childNodes = [];
    if (this.tag === "select") this.chosen = "";
    this.append(...nodes);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  matches(selector) { return matches(this, selector); }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector) { return this.all().filter((e) => e.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  getBoundingClientRect() { return { height: 0 }; }
  focus() {
    if (this.disabled || !this.isConnected) return;
    this.page.focused = this;
    this.dispatch("focusin");
  }
  // Capture then bubble; as in the browser, currentTarget is null once dispatch is over.
  dispatch(type) {
    const path = [];
    for (let t = this; t; t = t.parent) path.push(t);
    let stopped = false;
    const e = { type, target: this, currentTarget: null, defaultPrevented: false, preventDefault() { e.defaultPrevented = true; }, stopImmediatePropagation() { stopped = true; } };
    for (const [targets, capture] of [[[...path].reverse(), true], [path, false]]) {
      for (const t of targets) {
        for (const l of t.listeners.filter((x) => x.type === type && x.capture === capture)) {
          if (stopped) break;
          e.currentTarget = t;
          l.listener(e);
        }
      }
    }
    e.currentTarget = null;
    return !e.defaultPrevented;
  }
  // A user's click: nothing on a disabled control; a checkbox flips, and flips back when prevented.
  click() {
    if (this.disabled) return;
    this.focus();
    const box = this.type === "checkbox";
    if (box) this.checked = !this.checked;
    if (!this.dispatch("click")) {
      if (box) this.checked = !this.checked;
    } else if (box) this.dispatch("change");
  }
}

function buildPage() {
  const page = { focused: null };
  const document = page.document = new Target();
  const root = new El("html", page);
  root.parent = document;
  let at = root;
  const html = readFileSync(new URL("../src/options.html", import.meta.url), "utf8").replace(/<!--[^]*?-->|<!DOCTYPE[^>]*>|<html[^>]*>|<\/html>/g, "");
  for (const [, close, tag, attrs, self, text] of html.matchAll(/<(\/?)([a-zA-Z][\w]*)([^>]*?)(\/?)>|([^<]+)/g)) {
    if (text !== undefined) { if (text.trim()) at.append(text.trim()); continue; }
    if (close) { at = at.parent; continue; }
    const el = new El(tag, page);
    for (const [, name, , value = ""] of attrs.matchAll(/([\w-]+)(="([^"]*)")?/g)) {
      if (name === "class") el.className = value;
      else if (["hidden", "disabled", "required"].includes(name)) el[name] = true;
      else if (["id", "type", "value"].includes(name)) el[name] = value;
      else el.setAttribute(name, value);
    }
    at.append(el);
    if (!self && !VOID.has(tag)) at = el;
  }
  assert.equal(at, root, "options.html is parsed whole");
  const body = root.querySelector("body");
  Object.defineProperty(document, "activeElement", { get: () => (page.focused?.isConnected ? page.focused : body) });
  return Object.assign(document, {
    documentElement: root, body,
    createElement: (tag) => new El(tag, page),
    createElementNS: (_, tag) => new El(tag, page),
    getElementById: (id) => root.all().find((e) => e.id === id) ?? null,
    querySelector: (s) => root.querySelector(s),
  });
}

// ---- opening the page ----

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const ext = (id, name, enabled = true) => ({ id, name, version: "1.0", enabled, installType: "normal" });
const profile = (name, enabledIds = []) => ({ name, enabledIds, updatedAt: 1 });
const $ = (id) => document.getElementById(id);
const row = (id) => $("installedList").querySelector(`[data-id="${id}"]`);
const toggle = (id) => row(id).querySelector('[data-ctl="toggle-enabled"]');
const pin = (id) => row(id).querySelector('[data-ctl="pin"]');
const idle = (el) => el.getAttribute("aria-disabled") !== "true";
const choices = () => $("profileSelect").options.map((o) => o.value).filter(Boolean);

async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`did not happen: ${what}`);
}
const settle = () => new Promise((r) => setTimeout(r, 40));

let opened = 0;
async function openOptions({ profiles } = {}) {
  const env = fakeChrome({ extensions: [ext(A, "Alpha"), ext(B, "Beta"), ext(C, "Gamma", false)] });
  env.store.schema = 2;
  if (profiles) env.store.extensionProfiles = profiles;
  const events = new Map();
  const event = (name) => ({ addListener: (l) => events.set(name, [...(events.get(name) || []), l]) });
  env.emit = (name, ...args) => { for (const l of events.get(name) || []) l(...args); };
  chrome.runtime.onMessage = event("runtime.onMessage");
  chrome.storage.onChanged = event("storage");
  for (const name of ["onInstalled", "onUninstalled", "onEnabled", "onDisabled"]) chrome.management[name] = event(name);
  for (const name of ["onAdded", "onRemoved"]) chrome.permissions[name] = event(`permissions.${name}`);
  chrome.management.setEnabled = async (id, enabled) => {
    env.extensions.find((e) => e.id === id).enabled = enabled;
    env.emit(enabled ? "onEnabled" : "onDisabled", { id });
  };
  const set = chrome.storage.local.set;
  chrome.storage.local.set = async (obj) => {
    await set(obj);
    env.emit("storage", Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), "local");
  };
  globalThis.document = buildPage();
  globalThis.location = { search: "", hash: "", pathname: "/options.html" };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.localStorage = { setItem() {} };
  globalThis.ResizeObserver = class { observe() {} };
  globalThis.CSS = { escape: (s) => s };
  await import(`../src/options.js?options=${++opened}`);
  await until(() => $("installedList").children.length, "the installed rows");
  await settle();
  return env;
}

// The page's announcements clear themselves after 10 s: no reason to keep the test process.
const nativeTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = nativeTimeout(fn, ms, ...args);
  return ms >= 1000 ? t.unref() : t;
};

// ---- tests ----

test("Pin and the enable checkbox do their action, show its result and keep the focus", async () => {
  const env = await openOptions();
  pin(A).click();
  await until(() => row(A).textContent.includes("Pinned Alpha to popup."), "the pin's result");
  assert.deepEqual(env.store.pinnedExtensions, [A]);
  await until(() => pin(A).getAttribute("aria-pressed") === "true" && idle(pin(A)), "the pressed button");
  assert.equal(document.activeElement, pin(A));

  toggle(A).click();
  await until(() => row(A).textContent.includes("Alpha disabled."), "the toggle's result");
  assert.equal(env.extensions.find((e) => e.id === A).enabled, false);
  await until(() => !toggle(A).checked && idle(toggle(A)), "the cleared checkbox");
  assert.equal(document.activeElement, toggle(A));
});

test("a checkbox takes no second click while the browser decides; a refusal restores it and says why on its row", async () => {
  await openOptions();
  const answer = Promise.withResolvers();
  let asked = 0;
  chrome.management.setEnabled = () => { asked++; return answer.promise; };
  toggle(A).click();
  await until(() => asked, "the browser is asked");
  toggle(A).click();
  await settle();
  assert.equal(asked, 1);
  answer.reject(new Error("User cancelled"));
  await until(() => row(A).querySelector(".error")?.textContent.includes("User cancelled"), "the row's error");
  assert.doesNotMatch(row(A).textContent, /uninstall/i);
  await until(() => idle(toggle(A)), "the checkbox is offered again");
  assert.equal(toggle(A).checked, true);
});

test("a pin that cannot be stored says why on its row and can be tried again", async () => {
  await openOptions();
  const set = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  pin(A).click();
  await until(() => row(A).querySelector(".error")?.textContent.includes("QUOTA_BYTES quota exceeded"), "the row's error");
  await until(() => idle(pin(A)), "the button is offered again");
  chrome.storage.local.set = set;
  pin(A).click();
  await until(() => pin(A).getAttribute("aria-pressed") === "true", "the pin");
});

test("a profile that fails partway names the extension and the cause, and the rows show what it changed", async () => {
  const env = await openOptions({ profiles: [profile("Focus")] });
  chrome.management.setEnabled = async (id, enabled) => {
    if (id === B) throw new Error("blocked by policy");
    // No management event: the refresh must not depend on one.
    env.extensions.find((e) => e.id === id).enabled = enabled;
  };
  $("profileSelect").value = "Focus";
  $("profileSelect").dispatch("change");
  $("profileApply").click();
  await until(() => $("profileStatus").classList.contains("error"), "the profile's error");
  assert.match($("profileStatus").textContent, /blocked by policy/);
  assert.ok($("profileStatus").textContent.includes(B));
  assert.match($("announceAlert").textContent, /blocked by policy/, "a screen reader hears the cause as well");
  await until(() => !toggle(A).checked && idle($("profileApply")), "Alpha shows as disabled");
  assert.equal(toggle(B).checked, true);
  assert.match($("profileStatus").textContent, /blocked by policy/, "the refresh keeps the error");
});

test("extensions switched elsewhere show, and a burst of switches shares its renders", async () => {
  const env = await openOptions();
  let loads = 0;
  const getAll = chrome.management.getAll;
  chrome.management.getAll = () => { loads++; return getAll(); };
  env.extensions.find((e) => e.id === C).enabled = true;
  env.emit("onEnabled", { id: C });
  await until(() => toggle(C).checked, "Gamma shows as enabled");
  await settle();
  const perRender = loads;
  loads = 0;
  for (let i = 0; i < 20; i++) {
    const enabled = i % 2 === 1;
    env.extensions.find((e) => e.id === C).enabled = enabled;
    env.emit(enabled ? "onEnabled" : "onDisabled", { id: C });
  }
  env.extensions.find((e) => e.id === A).enabled = false;
  env.emit("onDisabled", { id: A });
  await until(() => !toggle(A).checked, "the last state");
  await settle();
  assert.equal(toggle(C).checked, true);
  assert.ok(loads <= 2 * perRender, `21 events caused ${loads} loads, one render needs ${perRender}`);
});

test("profiles that cannot be read show an error and no old choices, the rows still work, and a repair clears it", async () => {
  const env = await openOptions({ profiles: [profile("Focus", [A])] });
  $("profileSelect").value = "Focus";
  $("profileSelect").dispatch("change");
  assert.equal($("profileApply").disabled, false);
  await chrome.storage.local.set({ extensionProfiles: "damaged" });
  await until(() => $("profileStatus").classList.contains("error"), "the error");
  await until(() => !choices().length, "no old choices");
  assert.equal($("profileApply").disabled, true);
  assert.equal($("profileDelete").disabled, true);
  toggle(C).click();
  await until(() => env.extensions.find((e) => e.id === C).enabled && toggle(C).checked && idle(toggle(C)), "Gamma is enabled");
  await chrome.storage.local.set({ extensionProfiles: [profile("Work")] });
  await until(() => choices().join() === "Work", "the repaired profiles");
  assert.equal($("profileStatus").textContent, "");
});
