// Self-tests for the test double: if the fake extension API lies, the unit
// tests above it are worthless.
import assert from "node:assert/strict";
import { createFakeChrome, createFakeLocks } from "../fake-chrome.mjs";

export function register(suite) {
  suite.test("fake-chrome: storage.local is in-memory with get defaults", async () => {
    const chrome = createFakeChrome();
    await chrome.storage.local.set({ a: 1, b: "x" });
    assert.deepEqual(await chrome.storage.local.get(null), { a: 1, b: "x" });
    assert.deepEqual(await chrome.storage.local.get({ a: 0, c: 9 }), { a: 1, c: 9 });
    assert.deepEqual(await chrome.storage.local.get(["a", "missing"]), { a: 1 });
    await chrome.storage.local.remove("a");
    assert.deepEqual(await chrome.storage.local.get(null), { b: "x" });
    await chrome.storage.local.clear();
    assert.deepEqual(await chrome.storage.local.get(null), {});

    await chrome.storage.sync.set({ y: 2 });
    assert.deepEqual(await chrome.storage.local.get(null), {});
    assert.deepEqual(await chrome.storage.sync.get("y"), { y: 2 });
  });

  suite.test("fake-chrome: runtime messaging is a no-op promise", async () => {
    const chrome = createFakeChrome();
    assert.equal(await chrome.runtime.sendMessage({ type: "zt:dirty" }), undefined);
    const listener = () => {};
    chrome.runtime.onMessage.addListener(listener);
    assert.equal(chrome.runtime.onMessage.hasListener(listener), true);
    chrome.runtime.onMessage.removeListener(listener);
    assert.equal(chrome.runtime.onMessage.hasListener(listener), false);
  });

  suite.test("fake-locks: a free lock is granted, the callback runs, the lock is released", async () => {
    const locks = createFakeLocks();
    let ran = false;
    const out = await locks.request("zen-todo-sync", async () => { ran = true; return "ok"; });
    assert.equal(ran, true);
    assert.equal(out, "ok");
    assert.equal(locks.held.has("zen-todo-sync"), false);
  });

  suite.test("fake-locks: a held lock blocks the queue; an abort rejects the waiter", async () => {
    const locks = createFakeLocks();
    locks.hold("zen-todo-sync");
    const signal = { aborted: false, listeners: new Set(), addEventListener(t, fn) { if (t === "abort") this.listeners.add(fn); } };
    let settled = false;
    const pending = locks.request("zen-todo-sync", { signal }, async () => { settled = true; }).then(
      () => "resolved",
      (e) => "rejected:" + e.name,
    );
    await Promise.resolve();   // the waiter must still be queued
    assert.equal(settled, false);
    signal.aborted = true;
    for (const fn of [...signal.listeners]) fn();
    assert.equal(await pending, "rejected:AbortError");
    assert.equal(locks.held.has("zen-todo-sync"), true);   // the held lock is untouched
  });
}
