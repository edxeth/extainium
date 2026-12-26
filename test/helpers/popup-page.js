// The popup's page for node tests: the parts of the DOM and of the chrome events
// that src/popup.js uses, on top of fakeChrome.

import { fakeChrome } from "./fake-chrome.js";

class FakeElement {
  constructor(tag, page) {
    Object.assign(this, {
      tag, page, id: "", className: "", type: "", hidden: false, checked: false, src: "", alt: "",
      dataset: {}, attributes: new Map(), childNodes: [], parent: null, listeners: new Map(), isDisabled: false, chosen: "",
    });
  }
  get children() { return this.childNodes.filter((c) => c instanceof FakeElement); }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get textContent() { return this.childNodes.map((c) => (c instanceof FakeElement ? c.textContent : c)).join(""); }
  set textContent(text) { this.replaceChildren(...(text === "" ? [] : [text])); }
  get isConnected() { return this === this.page.body || !!this.parent?.isConnected; }
  // Chromium moves focus off a control that becomes disabled.
  get disabled() { return this.isDisabled; }
  set disabled(on) {
    this.isDisabled = on;
    if (on && this.page.focused === this) this.page.focused = null;
  }
  // A select's value is that of an option it holds, else empty.
  get value() { return this.tag !== "select" || this.children.some((o) => o.value === this.chosen) ? this.chosen : ""; }
  set value(v) { this.chosen = String(v); }
  append(...nodes) {
    for (const n of nodes) {
      if (n instanceof FakeElement) n.parent = this;
      this.childNodes.push(n instanceof FakeElement ? n : String(n));
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parent = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith("data-")) this.dataset[name.slice(5)] = String(value);
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), listener]); }
  // What a user's input does: nothing on a disabled control.
  fire(type) {
    if (this.disabled) return;
    for (const l of this.listeners.get(type) || []) l({ target: this, currentTarget: this });
  }
  focus() { if (!this.disabled && this.isConnected) this.page.focused = this; }
  contains(el) { return el === this || this.children.some((c) => c.contains(el)); }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
}

const IDS = ["summary", "held", "lastCheck", "addPage", "emptyHint", "updates", "quickFilter", "quickProfile", "quickList", "error", "updateAll", "check", "open"];

let opened = 0;

// Opens a new popup. seed(env) runs before its script; env is fakeChrome's.
// The chrome events are dispatched by env.emit(name, ...args) with the names in
// EVENTS; a write to chrome.storage.local dispatches storage.onChanged itself.
export async function openPopup({ extensions = [], seed = () => {} } = {}) {
  const env = fakeChrome({ extensions });
  env.store.schema = 2;
  const events = new Map();
  const event = (name) => ({ addListener: (l) => events.set(name, [...(events.get(name) || []), l]) });
  env.emit = (name, ...args) => { for (const l of events.get(name) || []) l(...args); };
  chrome.storage.onChanged = event("storage");
  chrome.tabs.onActivated = event("activated");
  chrome.tabs.onUpdated = event("updated");
  chrome.windows = { onFocusChanged: event("focus") };
  for (const name of ["onInstalled", "onUninstalled", "onEnabled", "onDisabled"]) chrome.management[name] = event(name);
  chrome.management.setEnabled = async (id, enabled) => {
    env.extensions.find((e) => e.id === id).enabled = enabled;
    env.emit(enabled ? "onEnabled" : "onDisabled", { id });
  };
  const set = chrome.storage.local.set;
  chrome.storage.local.set = async (obj) => {
    await set(obj);
    env.emit("storage", Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), "local");
  };
  await seed(env);

  const page = { focused: null };
  page.body = new FakeElement("body", page);
  const byId = new Map(IDS.map((id) => {
    const el = new FakeElement(id === "quickProfile" ? "select" : id === "quickFilter" ? "input" : "div", page);
    el.id = id;
    page.body.append(el);
    return [id, el];
  }));
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.localStorage = { setItem() {} };
  globalThis.document = {
    body: page.body, documentElement: new FakeElement("html", page),
    createElement: (tag) => new FakeElement(tag, page),
    getElementById: (id) => byId.get(id) ?? null,
    get activeElement() { return page.focused?.isConnected ? page.focused : page.body; },
  };
  await import(`../../src/popup.js?popup=${++opened}`);
  return { env, $: (id) => byId.get(id) };
}

// Waits until check() is true; fails naming what did not happen.
export async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`did not happen: ${what}`);
}

// Lets work already started finish.
export const settle = () => new Promise((r) => setTimeout(r, 40));
