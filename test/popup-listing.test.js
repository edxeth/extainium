// The popup's page action (ui-logic popupPageOffer): the label of the active
// tab's listing from listingAction (src/store-listing-state.js, injected here),
// stale lookups ignored, and the click rechecking the current page.

import { test } from "node:test";
import assert from "node:assert/strict";
import { popupPageOffer } from "../src/ui-logic.js";

const ID = "a".repeat(32);
const CWS = `https://chromewebstore.google.com/detail/name/${ID}`;
const REPO = "https://github.com/gorhill/uBlock";
const OTHER = "https://example.org/";

// A deferred promise, so a test decides the order lookups finish in.
function later() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// tab: the active tab activeTab() answers now; lookups: listingAction's calls, answered by the test.
function fake() {
  const env = { tab: null, lookups: [], shown: [], opened: [] };
  env.offer = popupPageOffer({
    activeTab: async () => env.tab,
    listingAction: (url) => {
      const d = later();
      env.lookups.push({ url, ...d });
      return d.promise;
    },
    show: (s) => env.shown.push(s && { url: s.url, label: s.action.label }),
    openTab: async (url) => { env.opened.push(url); },
  });
  return env;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const OPEN = { label: "Open in Extainium", badge: "✓" };
const TRACK = { label: "Track this extension", badge: "+" };
const ADD_REPO = { label: "Add this repository to Extainium", badge: "+" };

test("the popup shows the active tab's listing action and nothing for a page listingAction does not support", async () => {
  const env = fake();
  env.tab = { id: 1, url: CWS };
  const r = env.offer.refresh();
  await tick();
  env.lookups[0].resolve(OPEN);
  await r;
  assert.deepEqual(env.shown.at(-1), { url: CWS, label: OPEN.label });
  env.tab = { id: 1, url: OTHER };
  const r2 = env.offer.refresh();
  await tick();
  env.lookups[1].resolve(null);
  await r2;
  assert.equal(env.shown.at(-1), null);
  assert.equal(env.offer.current(), null);
});

test("a lookup that finishes after a newer one (navigation, focus or status change) is ignored", async () => {
  const env = fake();
  env.tab = { id: 1, url: CWS };
  const first = env.offer.refresh();
  await tick();
  env.tab = { id: 2, url: REPO };
  const second = env.offer.refresh();
  await tick();
  env.lookups[1].resolve(ADD_REPO);
  await second;
  env.lookups[0].resolve(TRACK);
  await first;
  assert.deepEqual(env.shown, [{ url: REPO, label: ADD_REPO.label }]);
  assert.equal(env.offer.current().url, REPO);
});

test("a failed lookup hides the action and rejects; a stale failure changes nothing", async () => {
  const env = fake();
  env.tab = { id: 1, url: CWS };
  const stale = env.offer.refresh();
  await tick();
  const fresh = env.offer.refresh();
  await tick();
  env.lookups[1].resolve(TRACK);
  await fresh;
  env.lookups[0].reject(new Error("storage gone"));
  await stale;
  assert.deepEqual(env.shown, [{ url: CWS, label: TRACK.label }]);
  const failing = env.offer.refresh();
  await tick();
  env.lookups[2].reject(new Error("storage gone"));
  await assert.rejects(failing, /storage gone/);
  assert.equal(env.shown.at(-1), null);
});

async function shownOn(env, tab, action) {
  env.tab = tab;
  const r = env.offer.refresh();
  await tick();
  env.lookups.at(-1).resolve(action);
  await r;
}

test("the click opens Extainium for the page the active tab shows now, once", async () => {
  const env = fake();
  await shownOn(env, { id: 1, url: CWS }, TRACK);
  const a = env.offer.click();
  const b = env.offer.click();
  assert.equal(await a, true);
  assert.equal(await b, false, "a second click while the tab opens does nothing");
  assert.deepEqual(env.opened, [CWS]);
});

test("the click on a label of a page the tab left (navigation or another tab) opens nothing and shows the current page", async () => {
  const env = fake();
  await shownOn(env, { id: 1, url: CWS }, TRACK);
  env.tab = { id: 1, url: REPO };
  const c = env.offer.click();
  await tick();
  env.lookups.at(-1).resolve(ADD_REPO);
  assert.equal(await c, false);
  assert.deepEqual(env.opened, []);
  assert.deepEqual(env.shown.at(-1), { url: REPO, label: ADD_REPO.label });

  env.tab = { id: 2, url: REPO };
  const d = env.offer.click();
  await tick();
  env.lookups.at(-1).resolve(ADD_REPO);
  assert.equal(await d, false, "same page in another tab: the label is looked up again first");
  assert.deepEqual(env.opened, []);

  env.tab = null;
  const e = env.offer.click();
  assert.equal(await e, false);
  assert.equal(env.offer.current(), null);
  assert.deepEqual(env.opened, []);
});

test("a click with nothing shown opens nothing", async () => {
  const env = fake();
  env.tab = { id: 1, url: CWS };
  assert.equal(await env.offer.click(), false);
  assert.deepEqual(env.opened, []);
});

test("a click whose tab failed to open can be repeated", async () => {
  const env = fake();
  let fail = true;
  const offer = popupPageOffer({
    activeTab: async () => ({ id: 1, url: CWS }),
    listingAction: async () => TRACK,
    show: () => {},
    openTab: async () => { if (fail) throw new Error("no tab"); env.opened.push(1); },
  });
  await offer.refresh();
  await assert.rejects(offer.click(), /no tab/);
  fail = false;
  assert.equal(await offer.click(), true);
});

// Review F5: a click while a status refresh runs acts on the refreshed status, not the old label.
test("a click during a status refresh that changes the label opens nothing and leaves the new label shown", { timeout: 2000 }, async () => {
  const env = fake();
  await shownOn(env, { id: 1, url: CWS }, TRACK);
  const refreshing = env.offer.refresh(); // tracked elsewhere: a new lookup is in flight
  await tick();
  const c = env.offer.click();
  await tick();
  assert.deepEqual(env.opened, [], "nothing opens before the refreshed status is known");
  env.lookups.at(-1).resolve(OPEN);
  await refreshing;
  assert.equal(await c, false);
  assert.deepEqual(env.opened, []);
  assert.deepEqual(env.shown.at(-1), { url: CWS, label: OPEN.label });
});

test("a click during a status refresh that keeps the label and page opens once after it settles", { timeout: 2000 }, async () => {
  const env = fake();
  await shownOn(env, { id: 1, url: CWS }, TRACK);
  const first = env.offer.refresh();
  await tick();
  const c = env.offer.click();
  const again = env.offer.click();
  await tick();
  const second = env.offer.refresh(); // a newer lookup supersedes the first
  await tick();
  assert.deepEqual(env.opened, []);
  env.lookups.at(-1).resolve(TRACK);
  await second;
  env.lookups.at(-2).resolve(OPEN); // the stale lookup finishes last and must not count
  await first;
  assert.equal(await c, true);
  assert.equal(await again, false, "a second click while the first waits does nothing");
  assert.deepEqual(env.opened, [CWS]);
  assert.deepEqual(env.shown.at(-1), { url: CWS, label: TRACK.label });
});


test("a click that waited for a status refresh rechecks the active tab before opening", { timeout: 2000 }, async () => {
  const env = fake();
  await shownOn(env, { id: 1, url: CWS }, TRACK);
  const refreshing = env.offer.refresh();
  await tick();
  const c = env.offer.click();
  await tick();
  env.lookups.at(-1).resolve(TRACK); // same label for the page looked up
  env.tab = { id: 1, url: REPO }; // the tab navigated before the click rechecks it
  await refreshing;
  await tick();
  env.lookups.at(-1).resolve(ADD_REPO);
  assert.equal(await c, false);
  assert.deepEqual(env.opened, []);
  assert.deepEqual(env.shown.at(-1), { url: REPO, label: ADD_REPO.label });
});
