// The Share list import's page logic (ui-logic.js listImportSession): review
// round 1 of the share list, F5 (a stale check replaced a newer import and
// stopped its queue) and F6 (retries ran together and Close did not stop
// queued ones). The add is a controllable fake of addListEntry through
// whenQueued: it resolves when the test says so.

import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { listImportSession } from "../src/ui-logic.js";

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const item = (n) => ({ n, status: "add", entry: { source: "cws", id: String(n) }, needsOrigins: [] });

// A fake add: each call waits for its own release; records calls and how many ran at once.
function fakeAdd() {
  const calls = [];
  let running = 0;
  let most = 0;
  const add = (entry, wanted) => {
    const d = deferred();
    running++;
    most = Math.max(most, running);
    calls.push({ entry, wanted, ...d });
    return d.promise.finally(() => { running--; });
  };
  return { add, calls, most: () => most };
}

// F5: an older check that finishes later never replaces the newer list or stops its queue.
test("a check that finishes after a newer one is dropped, and the newer run keeps adding", { timeout: 20000 }, async () => {
  const session = listImportSession();
  const old = deferred();
  const first = session.check(() => old.promise);
  const second = await session.check(async () => [item(1), item(2)]);
  const fake = fakeAdd();
  const job = second.enqueue([0, 1], fake.add);
  await tick();
  old.resolve([item(9)]);
  assert.equal(await first, null);
  assert.equal(session.run, second);
  fake.calls[0].resolve("cws:1");
  await tick();
  fake.calls[1].resolve("cws:2");
  assert.deepEqual(await job, { added: 2, of: 2, closed: false });
  assert.deepEqual(second.state.map((s) => s.status), ["added", "added"]);
  // A stale check's failure is dropped as well.
  const failing = deferred();
  const stale = session.check(() => failing.promise);
  await session.check(async () => [item(3)]);
  failing.reject(new Error("import list: not JSON"));
  assert.equal(await stale, null);
});

// F6: retries wait for the batch and for each other; Close stops what has not started.
test("retries run one at a time after the batch, and Close starts no further add", { timeout: 20000 }, async () => {
  const session = listImportSession();
  const run = await session.check(async () => [item(1), item(2), item(3)]);
  const fake = fakeAdd();
  const batch = run.enqueue([0, 1, 2], fake.add);
  await tick();
  const denied = Object.assign(new Error("check url:x: no host permission for https://h/*"), { neededOrigins: ["https://h/*"] });
  fake.calls[0].reject(denied);
  await tick();
  fake.calls[1].reject(denied);
  await tick();
  fake.calls[2].resolve("k3");
  await batch;
  assert.deepEqual(run.state.map((s) => s.status), ["failed", "failed", "added"]);
  assert.deepEqual(run.state[0].needs, ["https://h/*"]);
  const retry0 = run.enqueue([0], fake.add);
  const retry1 = run.enqueue([1], fake.add);
  assert.deepEqual(await run.enqueue([1], fake.add), { added: 0, of: 0, closed: false }, "a queued entry is not queued twice");
  await tick();
  assert.equal(fake.calls.length, 4, "the second retry waits for the first");
  assert.equal(run.busy(), true);
  session.close();
  assert.equal(fake.calls[3].wanted(), false, "the running add learns that it is no longer wanted");
  fake.calls[3].resolve(null); // the operation saw wanted() false and added nothing
  assert.deepEqual(await retry0, { added: 0, of: 1, closed: true });
  assert.deepEqual(await retry1, { added: 0, of: 1, closed: true });
  assert.equal(fake.calls.length, 4, "the queued retry never started");
  assert.equal(fake.most(), 1);
  assert.equal(run.busy(), false);
  assert.equal(session.run, null);
});

// An entry tracked since the check is skipped, not failed; the ready promise (permission prompt) comes first.
test("an add refused as already tracked is skipped, and adds wait for the permission answer", { timeout: 20000 }, async () => {
  const session = listImportSession();
  const run = await session.check(async () => [item(1)]);
  const fake = fakeAdd();
  const prompt = deferred();
  const job = run.enqueue([0], fake.add, prompt.promise);
  await tick();
  assert.equal(fake.calls.length, 0);
  assert.equal(run.state[0].status, "queued");
  prompt.resolve(false);
  await tick();
  fake.calls[0].reject(new Error("add repo: cws:1 is already tracked"));
  await job;
  assert.equal(run.state[0].status, "skipped");
  assert.deepEqual(run.state[0].needs, []);
});

// Invariant: whatever the order of enqueues, closes and outcomes, at most one add runs at a
// time, and no add starts after close.
test("random enqueue and close sequences: one add at a time, none after close", { timeout: 20000 }, async () => {
  const step = fc.oneof(
    fc.record({ kind: fc.constant("enqueue"), idx: fc.uniqueArray(fc.nat(3), { minLength: 1, maxLength: 4 }) }),
    fc.record({ kind: fc.constant("settle"), ok: fc.boolean() }),
    fc.record({ kind: fc.constant("close") }),
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
    const session = listImportSession();
    const run = await session.check(async () => [item(0), item(1), item(2), item(3)]);
    const fake = fakeAdd();
    let closedAt = null;
    const jobs = [];
    let settled = 0;
    for (const s of steps) {
      if (s.kind === "enqueue") jobs.push(run.enqueue(s.idx, fake.add));
      else if (s.kind === "close") {
        session.close();
        closedAt ??= fake.calls.length;
      } else if (fake.calls[settled]) {
        const c = fake.calls[settled++];
        if (s.ok) c.resolve(c.wanted() ? "k" : null);
        else c.reject(new Error("check: failed"));
      }
      await tick();
    }
    session.close();
    closedAt ??= fake.calls.length;
    while (fake.calls[settled]) {
      fake.calls[settled++].resolve(null);
      await tick();
    }
    await Promise.all(jobs);
    assert.ok(fake.most() <= 1);
    assert.ok(fake.calls.length <= closedAt, "no add started after close");
    const added = run.state.filter((x) => x && x.status === "added").length;
    assert.ok(added <= 4);
  }));
});
