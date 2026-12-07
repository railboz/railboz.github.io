# Extension test harness (static + unit)

Independent acceptance gate for the Zen Todo security/performance rework.
No browser, no network, no npm dependencies, Node 20+ only.

```sh
node tools/tests/run.mjs
```

Output is one line per check (`✔` / `✘`), failure details below the check with
`file:line` evidence, and a final `PASS n / FAIL m`. Exit code is 1 when any
check fails, 0 otherwise. Output is deterministic (sorted files, no timings, no
absolute paths).

## What is checked

- `checks/syntax.mjs` - every `.js` file in both variants parses (`vm.Script`).
  The classic scripts of one scope (`popup.html` in load order, manifest
  `background.scripts` in order) are concatenated with `\n;\n` and parsed as one
  source by V8, so the engine's real rule decides collisions: `const`/`let`/
  `class` clashes and duplicate inclusion fail, duplicate `function`/`var` pass,
  strings/comments/regex/destructuring/multiple declarators are handled by the
  parser, and a failure maps the concatenated line back to `file:line`. Module
  scripts are separate scopes and are skipped. Self-tests (a)-(j) pin these
  cases, including duplicate inclusion and the raw-message fallback.
- `checks/security.mjs` - no `innerHTML =` / `outerHTML =` / `innerHTML +=` /
  `outerHTML +=` / `insertAdjacentHTML(` / `document.write(` / `eval(` /
  `new Function(`, no inline `on*=` handlers or `javascript:` URLs in HTML, no
  remote script/stylesheet/CSS asset, no secret-looking literals (API key,
  `client_secret`, private key block, long base64 token). HTML is scanned through
  the quote-aware tokeniser in `lib/html.mjs`, so a `>` inside an attribute value
  cannot hide a handler; unscannable markup is reported instead of skipped. The
  secret allow-list is matched against the **matched token** (and a self-test
  proves one allowed public client ID cannot launder a secret on the same line).
- `checks/manifest.mjs` - explicit CSP without `unsafe-eval`/`unsafe-inline`
  and `script-src 'self'`; the CSP compared **directive by directive** against
  the constant `EXPECTED_CSP` (`lib/manifest-rules.mjs`: `default-src`,
  `script-src`, `style-src`, `img-src`, `connect-src`, `object-src`, `frame-src`,
  `form-action`, `base-uri`) and required to be the identical string in both
  variants; API permission **names** allow-listed one by one (`API_PERMISSIONS`
  is a `name -> free-text note` map: the note documents the justifying call site
  but is **not** enforced, only the names are), any `optional_*` key refused;
  `host_permissions` equal to the exact constant set per variant
  (`EXPECTED_HOST_PERMISSIONS`: Chrome `https://www.googleapis.com/*` +
  `https://oauth2.googleapis.com/*`, Firefox the OAuth-return wildcard
  `https://*.extensions.allizom.org/*` only) with **both** directions checked, so
  an empty or partial list fails as loudly as a broad one, and the host matcher is
  self-tested against near-miss hosts so the exception stays fail-closed; valid
  semver, identical in both variants; no `update_url`; every referenced file
  exists; no duplicate reference that is not justified per `<path> <label>` pair.
  Failure messages locate a JSON key with `keyLine()`, so the reported line is the
  key's own line (a self-test asserts it), not line 1.
- `checks/manifest-contract.mjs` - CSP/host_permissions vs. what the JS really
  does. Extracts every absolute `https://` origin from the packaged JS (literals
  and `const NAME = "https://..."` bindings) at `fetch()` / `XMLHttpRequest` /
  `identity.launchWebAuthFlow()` call sites, then asserts: `connect-src` covers
  every origin the code connects to **and lists nothing the code never uses**;
  `launchWebAuthFlow()` only opens the OAuth authorize host
  (`accounts.google.com`); every other origin in the JS is one of those two
  groups or the OAuth redirect base; and Firefox `host_permissions` cover the
  `identity.getRedirectURL()` fallback base found in `sync.js`. The `url:` of a
  `launchWebAuthFlow()` call is read with a depth/quote-aware scan and a same-file
  function's returned literal is followed (`url: authUrl(...)`); a call site — or
  a whole variant — that resolves no navigation **fails closed** instead of
  passing with zero assertions. Static regex analysis, no browser, no network.
- `checks/drift.mjs` - the 11 shared JS/HTML/CSS files exist in both variants
  and are byte-identical, with the first differing hunk on failure. A new
  shared file must be added to `SHARED_FILES` in `lib/paths.mjs`.
- `checks/markup.mjs` - the DOM contract between the shipped JS and the shipped
  HTML, read **as text** with the zero-dependency, quote-aware tokeniser in
  `lib/html.mjs` (comments skipped, `>` inside a quoted attribute handled, raw-text
  elements skipped; no full parser). Per variant: every `$("<id>")` in `popup.js`
  (guarded to still be `document.getElementById`) exists **exactly once** in
  `popup.html`; no duplicate `id`; every `aria-controls`/`aria-labelledby`/
  `aria-describedby`/`aria-owns` target exists; `#add-panel` starts `hidden`;
  `#new-priority` is a **direct child** of `#add-row` (a wrapper breaks
  `$("new-priority").after(...)`); the `#add-form` subtree has exactly the 8
  expected ids; the three panel toggles keep `aria-expanded="false"` +
  `aria-controls`. Chrome must ship `popup.html` + `sidepanel.html`, Firefox
  `popup.html` only.
- `checks/i18n.mjs` - the real `STRINGS` object is evaluated in the `vm` sandbox
  and required to have the **same key set** in `fr`, `en`, `es` and `de`; every
  static `data-i18n*` key in the HTML (the attribute names are read from
  `i18n.js`'s own selectors) and every static `t("…")` key in the packaged JS
  exists in all four languages; and every key carries the **same `{placeholders}`**
  in all four.
- `checks/packaging.mjs` - reads the declared targets, exclusions and default
  `-Version` from `extension/make-zips.ps1` and applies them to the folder contents
  (no zip is built, no zip dependency): exactly **15 entries** per variant,
  `manifest.json` at the root of the zip, `sync-code.ps1`/`SYNC.md` excluded (and
  `*.md` for Chrome only), the runtime files present, the exclusion rules actually
  matching something, and the declared zip version equal to both packaged
  manifests. The 15-entry baseline is a constant, so a file added to a package is
  a visible diff.
- `unit/*.test.mjs` - real `util.js`, `i18n.js`, `datepicker.js`, `sync.js`
  and `background.js` are loaded in a `vm` sandbox with `fake-chrome.mjs`
  (in-memory `storage.local/sync/session`, no-op runtime messaging, a
  `navigator.locks` stub) and a fixed `Date`. Covers validation/sanitisation,
  reminder time, stable ids, i18n interpolation + English fallback +
  `textContent`-only rendering, date/time parsing per locale, and the whole
  sync cycle (`unit/sync.test.mjs`, both variants): merge/tombstones,
  split-brain repair on a corrupt Drive document, token refusal (401 purges
  `gToken`, 403 `insufficientPermissions` → hard reauth), bounded fetch and
  lock (hung socket, held lock), no merge truncation beyond the ingestion cap,
  popup-edit-during-write, escalation to `reauth` only on a verified 401/403
  (never on status 0/5xx/offline), honest sign-out, anti-duplicate cycles,
  `parseList` cap semantics and a `background.js` boot smoke test - all
  against an in-memory fake Drive/Google (no network, no real timers beyond
  the accelerated `AbortSignal.timeout`). `ZEN_SYNC_OVERRIDE=<dir>` swaps
  `sync.js` for a negative control against an older revision.
- `unit/fake-chrome.test.mjs` - self-tests of the test double (storage,
  messaging, locks).

The extension files are never modified by this harness: checks only read them.

## Allow-lists

- `allow-sinks.txt`, `allow-secrets.txt`, `allow-dup-refs.txt`.
- Format: `<regex> | <justification>`. Lines starting with `#` are comments. An
  entry without a justification aborts the run, so exceptions are always
  documented and reviewable.
- What the regex is matched against matters as much as the regex:
  - `allow-sinks.txt`: the candidate string `<file>:<line>: <source line>`.
  - `allow-secrets.txt`: the **matched token** only. Never the source line: one
    allowed public client ID would launder any other secret on that line. A
    self-test in `security.mjs` enforces this.
  - `allow-dup-refs.txt`: the **pair** `<path relative to the variant> <label>`,
    never the path alone, so a new duplicate reference to an already justified
    file still fails.
- The CSP, the permission names and the host patterns are **not** allow-list
  files: they are constants in `lib/manifest-rules.mjs`, so relaxing one is a
  code diff with a justification comment, reviewed like any other change.

## Not covered (by design, no browser)

- DOM rendering paths (`createDatePicker`, `createTimePicker`, popup rendering):
  they need a real DOM. What is pinned is the *static contract* (ids, ARIA wiring,
  parent/child, the add-form id set) in `markup.mjs`, not what the code renders;
  only the pure parse/format helpers are executed.
- The real Google OAuth round-trip (consent screen, redirect URL handling in an
  actual browser) and `runtime.onMessage` dispatch: the in-memory sync tests
  cover the token lifecycle and the escalation logic against a fake Google,
  but the actual browser flow needs integration tests with a browser.
- Performance budgets: no timing assertions here (flaky by nature); this
  harness only guards correctness/security invariants.
- `vm` comment stripping does not tokenise regex literals; a regex containing
  `//` or a quote could confuse the sink scan (use the allow-list if that day
  ever comes).
- The manifest contract resolves literal URLs and `const NAME = "https://..."`
  bindings only. A URL assembled at runtime (a function parameter such as
  `gfetch(url)`, a decoded string, a template built from two variables) is not
  resolved; `lib/manifest-rules.mjs` stays the backstop for those.
