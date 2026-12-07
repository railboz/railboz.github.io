// Requirement 3: unit tests of the REAL sync.js in a vm sandbox with a fake
// WebExtension API (fake-chrome.mjs), a fake Drive/Google backend in memory and
// a fake navigator.locks. No browser, no network, no npm dependency.
//
// Each case carries the regression it pins (S1…S9, "core" = non-regression):
//   S1 split-brain on a corrupt Drive document
//   S2 token refused (401 purge, 403 insufficientPermissions)
//   S3 bounded fetch/lock (hung socket, held lock)
//   S4 no truncation when a merge exceeds the ingestion cap
//   S5 popup edit during the write survives (write-only-changed-keys)
//   S6 escalation to hard "reauth" only on a VERIFIED 401/403 (never on
//      network failures: status 0, 5xx, offline)
//   S7 signout-partial when the remote revocation fails
//   S8 anti-duplicate cycle
//   S9 background.js writes "notified" only when the pass succeeded (static)
//   open session-only project view state: buildLocal/mergeDocs strip it, writePlan ignores it
//   cap parseList cap semantics (0 / null / absent / negative, after validation)
//   boot background.js loads cleanly against the fake API
//
// Determinism: Date is pinned to a fixed instant (makeFakeDate), navigator
// language is fixed, and no assertion depends on the local timezone. Real
// timers are limited to the accelerated AbortSignal.timeout (≤5 ms, the real
// 30 s / 45 s bounds would make the suite endless) and the per-case watchdog.
//
// Negative control: ZEN_SYNC_OVERRIDE=<dir> loads sync.js from that directory
// (e.g. `git show 9429c77:extension/zen-todo-3.1.4-firefox/sync.js` written to
// a scratch dir) instead of the variant file; everything else stays current.
// Against the pre-fix sync.js the sync cases must fail loudly.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { VARIANTS, abs } from "../lib/paths.mjs";
import { createFakeChrome, createFakeLocks, makeFakeDate } from "../fake-chrome.mjs";

const FIXED_NOW = new Date(2026, 2, 10, 12, 0, 0).getTime();
const REDIRECT = "https://test.extensions.allizom.org/";
const CASE_TIMEOUT_MS = Number(process.env.ZEN_CASE_TIMEOUT_MS || 4000);
const SYNC_OVERRIDE = process.env.ZEN_SYNC_OVERRIDE;

/* ---------------- small utilities ---------------- */
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const abortError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "AbortError" });
const silentConsole = () => ({ log() {}, debug() {}, info() {}, warn() {}, error() {} });

// Accelerated AbortSignal.timeout: same semantics (a signal that aborts and
// notifies "abort" listeners) with the real code, only the delay is capped.
function makeAbortSignal(ms) {
  const listeners = new Set();
  const sig = {
    aborted: false,
    reason: undefined,
    addEventListener(type, fn) { if (type === "abort") listeners.add(fn); },
    removeEventListener(type, fn) { if (type === "abort") listeners.delete(fn); },
    throwIfAborted() { if (sig.aborted) throw sig.reason; },
  };
  const delay = Math.min(Number(ms) || 0, 5);
  setTimeout(() => {
    if (sig.aborted) return;
    sig.aborted = true;
    sig.reason = abortError();
    for (const fn of [...listeners]) fn({ type: "abort" });
    listeners.clear();
  }, delay);
  return sig;
}
const AbortSignalFake = { timeout: (ms) => makeAbortSignal(ms) };

/* ---------------- fake Drive / Google ---------------- */
function makeDrive() {
  return {
    files: new Map(),      // id -> { content: string, modifiedTime: number }
    nextId: 1,
    seq: 0,
    requests: [],
    barrier: null,
    knobs: {
      corruptIds: new Set(),
      readStatus: 0,
      anyStatus: 0,        // status forced on every non-special route
      anyBody: null,       // body for anyStatus (default: a generic server error)
      uploadStatus: 0,
      userinfoStatus: 0,
      deadTokens: new Set(),
      revokeStatus: 200,
      email: "me@example.com",
      hang: false,         // every Drive request hangs (dead socket)
      hangUserinfo: false,
      renewOk: true,       // silent renegotiation possible
      token: "T1",         // token issued by the renegotiation
    },
  };
}
function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() { return typeof body === "string" ? body : JSON.stringify(body == null ? "" : body); },
    async json() { return typeof body === "string" ? JSON.parse(body) : body; },
  };
}
// A hung socket: settles only when the caller's signal aborts. Without a
// signal it never settles (the pre-fix behaviour the tests pin against).
function hangPromise(init) {
  return new Promise((_, reject) => {
    const s = init.signal;
    if (!s) return;
    if (s.aborted) return reject(s.reason || abortError());
    s.addEventListener("abort", () => reject(s.reason || abortError()));
  });
}

function makeFetch(drive) {
  return async function fetchImpl(url, init = {}) {
    const u = new URL(String(url));
    const method = (init.method || "GET").toUpperCase();
    const token = String((init.headers && init.headers.Authorization) || "").replace(/^Bearer /, "");
    drive.requests.push({ url: String(url), path: u.pathname, method, token, signal: !!init.signal, body: init.body });

    if (drive.knobs.hang) return hangPromise(init);
    if (drive.knobs.hangUserinfo && u.pathname === "/oauth2/v3/userinfo") return hangPromise(init);

    if (u.pathname === "/oauth2/v3/userinfo") {
      if (drive.knobs.userinfoStatus) return response(drive.knobs.userinfoStatus, { error: "boom" });
      if (drive.knobs.deadTokens.has(token)) return response(401, { error: "invalid_token" });
      return response(200, { email: drive.knobs.email });
    }
    if (u.pathname === "/revoke") return response(drive.knobs.revokeStatus, "");

    if (token && drive.knobs.deadTokens.has(token)) return response(401, { error: { message: "Invalid Credentials", errors: [{ reason: "authError" }] } });
    if (drive.knobs.anyStatus) return response(drive.knobs.anyStatus, drive.knobs.anyBody || { error: { message: "server error" } });

    // findFile
    if (u.pathname === "/drive/v3/files") {
      const files = [...drive.files.entries()]
        .sort((a, b) => b[1].modifiedTime - a[1].modifiedTime)
        .map(([id, f]) => ({ id, modifiedTime: String(f.modifiedTime) }));
      return response(200, { files });
    }
    // readFile
    if (u.pathname.startsWith("/drive/v3/files/")) {
      const id = decodeURIComponent(u.pathname.slice("/drive/v3/files/".length));
      if (drive.knobs.readStatus) return response(drive.knobs.readStatus, { error: { message: "read fail" } });
      if (!drive.files.has(id)) return response(404, { error: { message: "File not found" } });
      if (drive.barrier && drive.knobs.corruptIds.has(id)) {
        const gate = drive.barrier;
        gate.seen += 1;
        if (gate.seen < gate.n) await new Promise((r) => gate.waiters.push(r));
        else { drive.barrier = null; gate.waiters.forEach((r) => r()); }
      }
      return response(200, drive.files.get(id).content);
    }
    // uploadFile (multipart creation)
    if (u.pathname === "/upload/drive/v3/files" && method === "POST") {
      if (drive.knobs.uploadStatus) return response(drive.knobs.uploadStatus, { error: { message: "upload fail" } });
      const ct = String((init.headers && init.headers["Content-Type"]) || "");
      const boundary = ct.split("boundary=")[1] || "zt";
      const parts = String(init.body || "").split("--" + boundary);
      let content = "";
      for (const part of parts) {
        const i = part.indexOf("\r\n\r\n");
        if (i < 0) continue;
        const payload = part.slice(i + 4).replace(/\r\n$/, "");
        if (payload.trim().startsWith("{")) content = payload;
      }
      const id = "f" + drive.nextId++;
      drive.files.set(id, { content, modifiedTime: ++drive.seq });
      return response(200, { id });
    }
    // uploadFile (media update)
    if (u.pathname.startsWith("/upload/drive/v3/files/") && method === "PATCH") {
      if (drive.knobs.uploadStatus) return response(drive.knobs.uploadStatus, { error: { message: "upload fail" } });
      const id = decodeURIComponent(u.pathname.slice("/upload/drive/v3/files/".length));
      if (!drive.files.has(id)) return response(404, { error: { message: "File not found" } });
      drive.files.set(id, { content: String(init.body == null ? "" : init.body), modifiedTime: ++drive.seq });
      return response(200, { id });
    }
    return response(404, { error: { message: "no route " + u.pathname } });
  };
}

/* ---------------- source files ---------------- */
function syncSource(variant) {
  if (SYNC_OVERRIDE) {
    const file = path.join(SYNC_OVERRIDE, "sync.js");
    return { code: fs.readFileSync(file, "utf8"), filename: file };
  }
  const rel = `${variant.dir}/sync.js`;
  return { code: fs.readFileSync(abs(rel), "utf8"), filename: rel };
}

/* ---------------- test world ---------------- */
function makeWorld(variant, { drive = makeDrive(), seed = {}, locks = createFakeLocks(), onLine = true } = {}) {
  const chrome = createFakeChrome();
  // Identity flow driven by the Drive knobs: silent renew fails when renewOk
  // is off; the returned URL echoes the anti-CSRF state with the issued token.
  chrome.identity.getRedirectURL = () => REDIRECT;
  chrome.identity.launchWebAuthFlow = async ({ url }) => {
    if (!drive.knobs.renewOk) throw new Error("interaction required");
    const state = new URL(url).searchParams.get("state");
    const hash = new URLSearchParams({ access_token: drive.knobs.token, state, expires_in: "3600" }).toString();
    return REDIRECT + "#" + hash;
  };
  // Test hook: intercept every storage.local.set (S5 injects a popup edit).
  const local = chrome.storage.local;
  const origSet = local.set.bind(local);
  local.set = (items) => {
    if (local._onSet) local._onSet(items, local._data);
    return origSet(items);
  };
  const ctx = vm.createContext({
    chrome,
    browser: chrome,
    fetch: makeFetch(drive),
    AbortSignal: AbortSignalFake,
    navigator: { language: "fr", onLine, locks },
    crypto,
    URL,
    URLSearchParams,
    console: silentConsole(),
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date: makeFakeDate(FIXED_NOW),
  });
  const run = (code, filename) => vm.runInContext(code, ctx, { filename });
  for (const file of ["i18n.js", "util.js"]) {
    const rel = `${variant.dir}/${file}`;
    run(fs.readFileSync(abs(rel), "utf8"), rel);
  }
  const { code: syncCode, filename: syncFile } = syncSource(variant);
  run(syncCode, syncFile);
  const Sync = vm.runInContext("Sync", ctx);
  return {
    drive, chrome, local, locks, ctx,
    run: (code) => vm.runInContext(code, ctx),
    runJson: (expr) => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    get: (k) => clone(local._data.get(k)),
    set: (k, v) => local.set({ [k]: v }),
    seed: (items) => local.set(items),
    onSet: (fn) => { local._onSet = fn; },
    syncNow: () => Sync.syncNow(),
    syncAuto: () => Sync.auto(),
    doSync: (force) => vm.runInContext(`doSync(${force ? "true" : "false"})`, ctx),
    signOut: () => Sync.signOut(),
    tasks: () => clone(local._data.get("tasks") || []),
    state: () => clone(local._data.get("syncState") || null),
    doc: (id) => JSON.parse(drive.files.get(id).content),
    ids: () => [...drive.files.keys()],
    resetRequests: () => { drive.requests.length = 0; },
  };
}

const task = (id, over = {}) => ({
  id, text: "Tâche " + id, priority: "medium", repeat: "none", due: null,
  time: "09:00", remind: "none", done: false, updatedAt: 1000, ...over,
});
const setBlock = (ts = 1000) => ({ lang: "fr", badge: true, sound: true, sortBy: "manual", defaultPriority: "medium", filter: "all", theme: "dark", ts });
const docOf = (tasks = [], over = {}) => ({ v: 1, time: 1, tasks, projects: [], del: { t: {}, p: {} }, set: setBlock(), ...over });

async function signedIn(w, { email = "me@example.com", token = "T0", expiresAt = FIXED_NOW + 3600e3, fileId = null, extra = {} } = {}) {
  const seed = { gAccount: { email, ts: 1 }, gToken: { token, expiresAt }, ...extra };
  if (fileId) seed.gFileId = { id: fileId, email };
  await w.seed(seed);
}
function addFile(drive, id, content, modifiedTime) {
  drive.files.set(id, { content, modifiedTime: modifiedTime == null ? ++drive.seq : modifiedTime });
  // ids minted by the fake Drive must never reuse a pre-existing id (a
  // "second file" would silently overwrite the first and mask a regression).
  const m = /^f(\d+)$/.exec(id);
  if (m) drive.nextId = Math.max(drive.nextId, Number(m[1]) + 1);
}

// Per-case watchdog: a regression that hangs a cycle must fail the test
// instead of freezing the suite.
async function runCase(fn, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`TIMEOUT ${CASE_TIMEOUT_MS}ms — ${label} never settled`)), CASE_TIMEOUT_MS);
  });
  try { await Promise.race([Promise.resolve().then(fn), timeout]); }
  finally { clearTimeout(timer); }
}

/* ======================= CASES ======================= */
export function register(suite) {
  for (const variant of VARIANTS) {
    const tag = `[${variant.id}]`;
    const W = (opts) => makeWorld(variant, opts);
    const check = (fix, name, fn) => {
      suite.test(`sync${tag}: ${fix}: ${name}`, () => runCase(fn, `${fix}: ${name}`));
    };

    /* ---- core : non-regression ---- */
    check("core", "first cycle creates the Drive file and pushes local tasks", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      const r = await w.syncNow();
      assert.equal(r, "ok", "result");
      assert.equal(w.drive.files.size, 1, "file count");
      const id = w.ids()[0];
      assert.deepEqual(w.doc(id).tasks.map((t) => t.id), ["a"], "pushed tasks");
      assert.equal(w.get("gFileId").id, id, "file id memoised");
      assert.equal(w.state().code, "ok", "state");
    });

    check("core", "two devices converge on one shared file with merged content (no corruption)", async () => {
      const drive = makeDrive();
      const a = W({ drive }), b = W({ drive });
      await signedIn(a); await signedIn(b);
      await a.set("tasks", [task("a")]);
      await b.set("tasks", [task("b")]);
      assert.equal(await a.syncNow(), "ok", "a");
      assert.equal(await b.syncNow(), "ok", "b");
      assert.equal(await a.syncNow(), "ok", "a2");
      const id = a.ids()[0];
      assert.deepEqual(b.ids(), [id], "same file");
      assert.deepEqual(a.doc(id).tasks.map((t) => t.id).sort(), ["a", "b"], "merged content");
    });

    check("core", "no account: noauth, zero network calls", async () => {
      const w = W();
      assert.equal(await w.syncNow(), "noauth", "result");
      assert.equal(w.drive.requests.length, 0, "requests");
    });

    check("core", "account without an email is repaired via userinfo before any Drive call", async () => {
      const w = W();
      await signedIn(w, { email: "" });
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.get("gAccount").email, "me@example.com", "email repaired");
    });

    check("core", "stale cached file id (404): fresh search then creation", async () => {
      const w = W();
      await signedIn(w, { fileId: "f404" });
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.drive.files.size, 1, "single file");
      assert.ok(w.get("gFileId").id !== "f404", "cache replaced");
    });

    check("core", "a newer tombstone removes the item", async () => {
      const w = W();
      await signedIn(w);
      const tomb = FIXED_NOW - 1000;
      addFile(w.drive, "f1", JSON.stringify(docOf([task("a", { updatedAt: tomb - 1000 })])));
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, del: { t: { a: tomb }, p: {} } });
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.doc("f1").tasks.length, 0, "task deleted");
    });

    check("core", "the most recent updatedAt wins (remote over local)", async () => {
      const w = W();
      await signedIn(w);
      addFile(w.drive, "f1", JSON.stringify(docOf([task("a", { text: "distant", updatedAt: 9000 })])));
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, tasks: [task("a", { text: "local", updatedAt: 2000 })] });
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.tasks()[0].text, "distant", "remote version kept");
    });

    check("core", "settings: the most recent block wins", async () => {
      const w = W();
      await signedIn(w);
      addFile(w.drive, "f1", JSON.stringify(docOf([], { set: setBlock(9000) })));
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, setTs: 1000, theme: "dark" });
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.get("theme"), "dark", "theme unchanged (same value)");
      assert.equal(w.get("setTs"), 9000, "remote setTs kept");
    });

    check("S1", "invalid remote document (array) is repaired in place, never overwritten without a merge", async () => {
      const w = W();
      await signedIn(w);
      addFile(w.drive, "f1", "[]");
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, tasks: [task("a")] });
      const r = await w.syncNow();
      assert.equal(r, "ok", "result");
      assert.deepEqual(w.doc("f1").tasks.map((t) => t.id), ["a"], "content repaired with local data");
    });

    check("core", "upload failure leaves an error state and does not advance lastSync", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      w.drive.knobs.uploadStatus = 500;
      assert.equal(await w.syncNow(), "err", "result");
      assert.equal(w.get("lastSync") || 0, 0, "lastSync");
    });

    /* ---- S1 : split-brain on an unreadable document ---- */
    check("S1", "split-brain: corrupt document, two devices: one shared file, merged content", async () => {
      const drive = makeDrive();
      addFile(drive, "f1", "{{{ pas du json");
      drive.knobs.corruptIds.add("f1");
      const a = W({ drive }), b = W({ drive });
      await signedIn(a, { fileId: "f1" });
      await signedIn(b, { fileId: "f1" });
      await a.set("tasks", [task("a")]);
      await b.set("tasks", [task("b")]);
      // both read the corrupt file BEFORE either writes (simultaneous cycles)
      drive.barrier = { n: 2, seen: 0, waiters: [] };
      const rs = await Promise.all([a.syncNow(), b.syncNow()]);
      assert.deepEqual(rs, ["ok", "ok"], "results");
      // one more cycle on each device is enough to converge
      assert.equal(await a.syncNow(), "ok", "a2");
      assert.equal(await b.syncNow(), "ok", "b2");
      assert.equal(drive.files.size, 1, "a single zen-todo.json");
      assert.equal(a.get("gFileId").id, b.get("gFileId").id, "same memoised id");
      assert.deepEqual(a.doc("f1").tasks.map((t) => t.id).sort(), ["a", "b"], "merged content");
    });

    check("S1", "corrupt document (cached id): PATCHes the same file and restores the cache", async () => {
      const w = W();
      addFile(w.drive, "f1", "pas du json");
      await signedIn(w, { fileId: "f1" });
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.drive.files.size, 1, "no file created");
      assert.deepEqual(w.ids(), ["f1"], "same file");
      assert.deepEqual(w.doc("f1").tasks.map((t) => t.id), ["a"], "content repaired");
      assert.equal(w.get("gFileId").id, "f1", "cache restored after success");
    });

    check("S1", "corrupt document + impossible upload: cache cleared for a fresh resolution", async () => {
      const w = W();
      addFile(w.drive, "f1", "pas du json");
      await signedIn(w, { fileId: "f1" });
      await w.set("tasks", [task("a")]);
      w.drive.knobs.uploadStatus = 500;
      assert.equal(await w.syncNow(), "err", "result");
      assert.equal(w.get("gFileId"), undefined, "cache cleared");
    });

    /* ---- S3 : bounded fetch and bounded lock ---- */
    check("S3", "hung network: network state, the cycle returns within the bound (no freeze)", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      w.drive.knobs.hang = true;
      assert.equal(await w.syncNow(), "network", "result");
      assert.equal(w.state().code, "network", "state");
      assert.equal(w.locks.held.size, 0, "lock released");
    });

    check("S3", "every background request carries an abort signal", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(await w.signOut(), "ok", "sign-out");
      assert.ok(w.drive.requests.length >= 3, "requests recorded");
      const without = w.drive.requests.filter((r) => !r.signal).map((r) => r.path);
      assert.deepEqual(without, [], "requests without a signal");
    });

    check("S3", "held lock: syncNow reports busy (lock-acquisition abort), not a network failure", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      w.locks.hold("zen-todo-sync");
      // F7 : l'abandon de l'ATTENTE du verrou est « busy » (un autre cycle tourne encore),
      // jamais « network » — hors ligne n'a rien à voir avec un verrou occupé.
      assert.equal(await w.syncNow(), "busy", "result");
      assert.equal(w.state().code, "busy", "state");
      assert.equal(w.drive.requests.length, 0, "no network call while waiting");
    });

    check("S3", "after a normal cycle the lock is released", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.locks.held.size, 0, "lock released");
    });

    /* ---- S2 : refused token ---- */
    check("core", "401: silent renew then resume, the dead token is used exactly once", async () => {
      const w = W();
      await signedIn(w, { token: "T0" });
      await w.set("tasks", [task("a")]);
      w.drive.knobs.deadTokens.add("T0");
      assert.equal(await w.syncNow(), "ok", "result");
      assert.equal(w.get("gToken").token, "T1", "token renewed");
      assert.equal(w.drive.requests.filter((q) => q.token === "T0").length, 1, "one attempt with the dead token");
      w.resetRequests();
      assert.equal(await w.syncNow(), "ok", "second cycle");
      assert.equal(w.drive.requests.filter((q) => q.token === "T0").length, 0, "dead token never reused");
    });

    check("S2", "401 + renew impossible: dead token purged from storage, no fake session-expired", async () => {
      const w = W();
      await signedIn(w, { token: "T0" });
      await w.set("tasks", [task("a")]);
      w.drive.knobs.deadTokens.add("T0");
      w.drive.knobs.renewOk = false;
      const r = await w.syncNow();
      assert.equal(r, "network", "result");
      assert.equal(w.state().code, "network", "network state");
      assert.equal(w.get("gToken"), undefined, "refused token purged");
      w.resetRequests();
      await w.syncNow();
      assert.ok(!w.drive.requests.some((q) => q.token === "T0"), "dead token never replayed");
    });

    check("S2", "403 insufficientPermissions: hard reauth, token forgotten", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      w.drive.knobs.anyStatus = 403;
      // the reason is only readable in the JSON body, not in error.message
      w.drive.knobs.anyBody = { error: { code: 403, message: "Request had insufficient authentication scopes.", errors: [{ reason: "insufficientPermissions" }] } };
      const r = await w.syncNow();
      assert.equal(r, "reauth", "result");
      assert.equal(w.state().code, "reauth", "hard state");
      assert.equal(w.get("gToken"), undefined, "token forgotten");
    });

    check("S2", "plain 403 (quota): err, token kept, no reauth", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      w.drive.knobs.anyStatus = 403;
      const r = await w.syncNow();
      assert.equal(r, "err", "result");
      assert.ok(!!w.get("gToken"), "token kept");
    });

    /* ---- S6 : escalation only on a VERIFIED refusal ---- */
    check("S6", "three VERIFIED refusals (userinfo 401): escalation to reauth", async () => {
      const w = W();
      await signedIn(w, { token: "T0", expiresAt: 1 });   // expired token: silent renew first
      w.drive.knobs.renewOk = false;
      w.drive.knobs.deadTokens.add("T0");
      const seen = [];
      for (let i = 0; i < 3; i++) seen.push(await w.syncNow());
      assert.deepEqual(seen, ["reauth-transient", "reauth-transient", "reauth"], "escalation");
      assert.equal(w.state().code, "reauth", "final state");
      assert.equal(w.get("syncTransientFails"), 3, "counter");
    });

    check("S6", "three network outages (status 0): never reauth, never counted", async () => {
      const w = W();
      await signedIn(w, { token: "T0", expiresAt: 1 });
      w.drive.knobs.renewOk = false;
      w.drive.knobs.hangUserinfo = true;   // userinfo never answers → status 0
      const seen = [];
      for (let i = 0; i < 3; i++) seen.push(await w.syncNow());
      assert.deepEqual(seen, ["network", "network", "network"], "states");
      assert.equal(w.state().code, "network", "final state");
      assert.equal(w.get("syncTransientFails") || 0, 0, "counter");
    });

    check("S6", "userinfo 500: network, no reauth", async () => {
      const w = W();
      await signedIn(w, { token: "T0", expiresAt: 1 });
      w.drive.knobs.renewOk = false;
      w.drive.knobs.userinfoStatus = 500;
      for (let i = 0; i < 3; i++) assert.equal(await w.syncNow(), "network", "cycle " + i);
      assert.equal(w.state().code, "network", "state");
      assert.equal(w.get("syncTransientFails") || 0, 0, "counter");
    });

    check("S6", "offline: network, counter untouched", async () => {
      const w = W({ onLine: false });
      await signedIn(w, { token: "T0", expiresAt: 1 });
      w.drive.knobs.renewOk = false;
      assert.equal(await w.syncNow(), "network", "result");
      assert.equal(w.get("syncTransientFails") || 0, 0, "counter");
    });

    /* ---- S4 : no truncation of the merge ---- */
    check("S4", "cap+50: the merge drops nothing", async () => {
      const w = W();
      await signedIn(w);
      const local = [];
      for (let i = 0; i < 5000; i++) local.push(task("t" + i));
      const remote = [];
      for (let i = 0; i < 50; i++) remote.push(task("r" + i));
      addFile(w.drive, "f1", JSON.stringify(docOf(remote)));
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, tasks: local });
      assert.equal(await w.syncNow(), "ok", "result");
      const stored = w.tasks();
      assert.equal(stored.length, 5050, "tasks kept locally");
      assert.equal(w.doc("f1").tasks.length, 5050, "tasks pushed");
      const ids = new Set(stored.map((t) => t.id));
      assert.ok(ids.has("t0") && ids.has("t4999") && ids.has("r49"), "nothing lost");
    });

    /* ---- S5 : concurrent popup edit must survive the write ---- */
    check("S5", "popup edit during the write survives (write-only-changed-keys)", async () => {
      const w = W();
      await signedIn(w);
      addFile(w.drive, "f1", JSON.stringify(docOf([task("a")], { set: setBlock(9000) })));
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, tasks: [task("a")], setTs: 1000, theme: "dark" });
      let injected = false;
      w.onSet((items, data) => {
        // popup edit just before the cycle write (only on a setting/tombstone
        // write: the task data does not change in this merge)
        if (injected || !items || (items.theme === undefined && items.setTs === undefined)) return;
        injected = true;
        data.set("tasks", [...data.get("tasks"), task("edit")]);
      });
      assert.equal(await w.syncNow(), "ok", "result");
      assert.ok(injected, "edit injected");
      assert.deepEqual(w.tasks().map((t) => t.id).sort(), ["a", "edit"], "edit kept");
      assert.equal(w.get("setTs"), 9000, "remote setting applied");
    });

    check("S5", "data merge: tasks are written back and backed up", async () => {
      const w = W();
      await signedIn(w);
      addFile(w.drive, "f1", JSON.stringify(docOf([task("r1")])));
      await w.seed({ gFileId: { id: "f1", email: "me@example.com" }, tasks: [task("a")] });
      assert.equal(await w.syncNow(), "ok", "result");
      assert.deepEqual(w.tasks().map((t) => t.id).sort(), ["a", "r1"], "merge written");
      const backup = w.get("backup");
      assert.ok(backup && Array.isArray(backup.tasks) && backup.tasks.length === 1, "local state backed up before the merge");
    });

    /* ---- S7 : partial sign-out ---- */
    check("S7", "failed remote revocation: signout-partial, local cleanup is complete", async () => {
      const w = W();
      await signedIn(w, { fileId: "f1" });
      w.drive.knobs.revokeStatus = 500;
      assert.equal(await w.signOut(), "signout-partial", "result");
      for (const k of ["gToken", "gAccount", "lastSync", "lastSyncSig", "gFileId", "syncState"]) assert.equal(w.get(k), undefined, k + " cleared");
    });

    check("S7", "successful remote revocation: ok", async () => {
      const w = W();
      await signedIn(w);
      assert.equal(await w.signOut(), "ok", "result");
      assert.equal(w.get("gToken"), undefined, "token cleared");
    });

    check("S7", "sign-out without a token: ok, no request", async () => {
      const w = W();
      await w.set("tasks", [task("a")]);
      assert.equal(await w.signOut(), "ok", "result");
      assert.equal(w.drive.requests.length, 0, "requests");
    });

    /* ---- S8 : anti-duplicate cycle ---- */
    check("S8", "duplicate cycle skipped: ok state and counter reset", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "first cycle");
      // error state + counter inherited from a previous failed cycle
      await w.seed({ syncState: { code: "err", time: 1 }, syncTransientFails: 2 });
      w.resetRequests();
      assert.equal(await w.doSync(false), "ok", "duplicate cycle");
      assert.equal(w.drive.requests.length, 0, "no network call");
      assert.equal(w.state().code, "ok", "displayed state");
      assert.equal(w.get("syncTransientFails"), 0, "counter reset");
    });

    check("S8", "dedup is inert when the local state changed", async () => {
      const w = W();
      await signedIn(w);
      await w.set("tasks", [task("a")]);
      assert.equal(await w.syncNow(), "ok", "first cycle");
      await w.set("tasks", [task("a"), task("b")]);
      w.resetRequests();
      assert.equal(await w.doSync(false), "ok", "second cycle");
      assert.ok(w.drive.requests.length > 0, "network used");
      assert.equal(w.doc(w.ids()[0]).tasks.length, 2, "new task pushed");
    });

    /* ---- S9 : background.js, static ---- */
    check("S9", "background.js writes notified only when the pass succeeded", () => {
      const src = fs.readFileSync(abs(`${variant.dir}/background.js`), "utf8");
      assert.ok(!/if \(JSON\.stringify\(keep\) !== JSON\.stringify\(s\.notified\)\)\s*writes\.notified = keep;/.test(src),
        "unconditional notified write still present");
      assert.ok(/if \(ok\) \{[\s\S]{0,400}?writes\.notified = notified;/.test(src),
        "notified must be guarded by ok and re-read before the write");
    });

    /* ---- cap : parseList ingestion bounds (util.js, loaded with sync) ---- */
    check("cap", "parseList cap 0 keeps nothing", () => {
      const s = W();
      const three = [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }];
      assert.equal(s.runJson(`parseList(${JSON.stringify(three)}, sanitizeTask, "x", 0)`).length, 0);
    });

    check("cap", "parseList with a null cap keeps everything", () => {
      const s = W();
      const three = [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }];
      assert.equal(s.runJson(`parseList(${JSON.stringify(three)}, sanitizeTask, "x", null)`).length, 3);
    });

    check("cap", "parseList with no cap argument keeps everything", () => {
      const s = W();
      const three = [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }];
      assert.equal(s.runJson(`parseList(${JSON.stringify(three)}, sanitizeTask, "x")`).length, 3);
    });

    check("cap", "parseList with a negative cap keeps nothing", () => {
      const s = W();
      const three = [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }];
      assert.equal(s.runJson(`parseList(${JSON.stringify(three)}, sanitizeTask, "x", -3)`).length, 0);
    });

    check("cap", "parseList applies the cap after validation: a corrupt head does not consume the quota", () => {
      const s = W();
      const list = [{}, { id: "a", text: "A" }, { id: "b", text: "B" }];
      const out = s.runJson(`parseList(${JSON.stringify(list)}, sanitizeTask, "x", 1)`);
      assert.equal(out.length, 1);
      assert.equal(out[0].id, "a");
    });

    /* ---- open : session-only project view state (v3.1.15) ---- */
    check("open", "canonicalDoc ignores the session-only open flag and still detects real changes", () => {
      const w = W();
      const project = { id: "p1", name: "Projet", color: "#7c5cff", due: null, time: "09:00", remind: "none", updatedAt: 1000, subs: [] };
      const doc = (projects) => ({ v: 1, tasks: [], projects, del: { t: {}, p: {} }, set: setBlock(0) });
      const canonOf = (d) => w.run(`canonicalDoc(${JSON.stringify(d)})`);
      assert.equal(canonOf(doc([{ ...project, open: true }])), canonOf(doc([{ ...project, open: false }])),
        "a mixed fleet must compare equal whether or not `open` is persisted");
      assert.notEqual(canonOf(doc([{ ...project, name: "Autre" }])), canonOf(doc([{ ...project }])),
        "a real project change must still be detected");
      const strip = w.runJson('stripProjectOpen([null, "x", 3, {id:"p", name:"n", open:true}])');
      assert.deepEqual(strip, [{ id: "p", name: "n" }], "non-object entries are skipped, not destructured");
    });

    check("open", "a remote open flag from 3.1.14 does not re-upload the document every cycle", async () => {
      const w = W();
      await signedIn(w, { fileId: "f1" });
      const project = { id: "p1", name: "Projet", color: "#7c5cff", due: null, time: "09:00", remind: "none", updatedAt: 1000, subs: [] };
      // The other device still persists `open`; everything else matches the local state.
      const remote = { v: 1, time: 1, tasks: [], projects: [{ ...project, open: true }], del: { t: {}, p: {} }, set: { ...setBlock(0), lang: null } };
      addFile(w.drive, "f1", JSON.stringify(remote));
      await w.seed({ projects: [project] });
      w.resetRequests();
      assert.equal(await w.syncNow(), "ok", "result");
      const uploads = w.drive.requests.filter((q) => q.path.startsWith("/upload/"));
      assert.deepEqual(uploads.map((q) => q.method), [], "an open-only remote difference must not trigger an upload");
      assert.deepEqual(w.get("projects"), [project], "no open key is written back locally");
    });

    check("open", "buildLocal/mergeDocs strip the session-only open flag; a sub change still merges", async () => {
      const w = W();
      await signedIn(w);
      const localProject = { id: "p1", name: "Projet", color: "#7c5cff", open: true, due: null, time: "09:00", remind: "none", updatedAt: 1000, subs: [{ id: "s1", text: "a", done: false }] };
      const remoteProject = { ...localProject, open: true, updatedAt: 2000, subs: [{ id: "s1", text: "a", done: true }] };
      const remote = docOf([], { projects: [remoteProject], set: setBlock(0) });
      await w.seed({ projects: [localProject] });

      const local = JSON.parse(await w.run("buildLocal().then((d) => JSON.stringify(d))"));
      assert.ok(!Object.hasOwn(local.projects[0], "open"), "buildLocal must strip open from the local projects");
      const merged = JSON.parse(w.run(`JSON.stringify(mergeDocs(${JSON.stringify(local)}, ${JSON.stringify(remote)}))`));
      assert.equal(merged.projects.length, 1, "project count");
      assert.ok(merged.projects.every((p) => !Object.hasOwn(p, "open")), "mergeDocs must leave no open key on the merged projects");
      assert.equal(merged.projects[0].subs[0].done, true, "the remote sub change is still merged");
      const plan = JSON.parse(w.run(`JSON.stringify(writePlan(${JSON.stringify(local)}, ${JSON.stringify(merged)}))`));
      assert.ok(Object.hasOwn(plan, "projects"), "a real project change is still written");
      assert.ok(plan.projects.every((p) => !Object.hasOwn(p, "open")), "the written projects carry no open key");
    });

    check("open", "only the open flag differs: mergeDocs converges and writePlan writes no projects", async () => {
      const w = W();
      await signedIn(w);
      // local closed, remote open, same updatedAt: before the fix the tie-break picked the
      // remote object, so the merged list differed only by `open` and was written back.
      const localProject = { id: "p1", name: "Projet", color: "#7c5cff", open: false, due: null, time: "09:00", remind: "none", updatedAt: 1000, subs: [] };
      const remoteProject = { ...localProject, open: true };
      // settings identical to the local defaults (lang null) so no unrelated key enters the plan
      const remote = docOf([], { projects: [remoteProject], set: { ...setBlock(0), lang: null } });
      await w.seed({ projects: [localProject] });

      const local = JSON.parse(await w.run("buildLocal().then((d) => JSON.stringify(d))"));
      const merged = JSON.parse(w.run(`JSON.stringify(mergeDocs(${JSON.stringify(local)}, ${JSON.stringify(remote)}))`));
      assert.deepEqual(merged.projects, local.projects, "a display-only difference must not become a data difference");
      const plan = JSON.parse(w.run(`JSON.stringify(writePlan(${JSON.stringify(local)}, ${JSON.stringify(merged)}))`));
      assert.deepEqual(Object.keys(plan), [], "no storage write at all when only the session open flag differs");
    });

    /* ---- boot : background.js in the same sandbox ---- */
    check("boot", "background.js loads cleanly against the fake API and applies its first pass", async () => {
      const chrome = createFakeChrome();
      const ctx = vm.createContext({
        chrome,
        browser: chrome,
        navigator: { language: "fr", onLine: true, locks: createFakeLocks() },
        crypto, URL, URLSearchParams, console: silentConsole(),
        setTimeout, clearTimeout, setInterval, clearInterval,
        Date: makeFakeDate(FIXED_NOW),
      });
      const run = (code, filename) => vm.runInContext(code, ctx, { filename });
      for (const file of ["i18n.js", "util.js"]) {
        const rel = `${variant.dir}/${file}`;
        run(fs.readFileSync(abs(rel), "utf8"), rel);
      }
      const { code: syncCode, filename: syncFile } = syncSource(variant);
      run(syncCode, syncFile);
      run(fs.readFileSync(abs(`${variant.dir}/background.js`), "utf8"), `${variant.dir}/background.js`);
      await new Promise((resolve) => setTimeout(resolve, 30));   // let the initial run(sync) settle
      assert.ok(chrome.storage.local._data.has("bgSig"), "background.js did not apply its first pass (bgSig missing)");
    });
  }
}
