// Requirement 1: every JavaScript file shipped by both variants must parse.
//
// A second, page-level rule is checked here because per-file parsing cannot see it:
// popup.html loads several *classic* scripts (no type="module"), and classic scripts
// share ONE global lexical environment. A top-level `const`/`let`/`class` in one file
// and a top-level `const`/`let`/`class`/`function`/`var` of the same name in another
// file is a SyntaxError at page load ("Identifier 'x' has already been declared"), and
// the later script never runs at all. That is exactly how v3.1.15 shipped a dead
// popup: sync.js `const projectData` vs popup.js `function projectData`.
//
// Rather than re-implementing JavaScript's declaration rules, the scripts of one
// scope are concatenated in load order and handed to V8: the engine rejects exactly
// what the browser rejects (const/let/class clashes, duplicate function accepted,
// var accepted, destructuring, multiple declarators, comments, strings and regex
// literals handled for free). `\n;\n` terminates the last statement of each file so
// two files can never be glued into one token. V8 reports a line in the concatenated
// string; an offset table maps it back to the real file:line.
import vm from "node:vm";
import { VARIANTS } from "../lib/paths.mjs";
import { isFile, listFiles, readText } from "../lib/source.mjs";
import { attributeValue, tokenizeHtml } from "../lib/html.mjs";

function syntaxError(rel, err) {
  const stack = String((err && err.stack) || "");
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = stack.match(new RegExp(`${escaped}:(\\d+)`));
  return match ? `${rel}:${match[1]}: ${err.message}` : `${rel}: ${err.message}`;
}

/* ---------- one classic-script scope, parsed by the engine ---------- */
const JOIN = "\n;\n";
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/g;
const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/g;
// A declaration keyword already read on the line, before the identifier: enough to
// point a collision report at the right line for `var`, `function`, destructuring
// (`const { a }`) and multiple declarators (`const x = 1, a = 2`).
const DECLARATION_BEFORE = /(?:^|[^\w$])(?:async\s+function|function|const|let|var|class)(?![$\w])/;

function countLines(src) {
  return (src.match(LINE_BREAK) || []).length + 1;
}
function splitLines(src) {
  return src.split(/\r\n|[\r\n\u2028\u2029]/);
}

// -> { code, starts: [{ rel, file, start, lines }] } in load order
function joinedScope(scripts) {
  const starts = [];
  let line = 1;
  for (let i = 0; i < scripts.length; i++) {
    if (i > 0) line += 2; // JOIN contains two newlines
    const lines = countLines(scripts[i].src);
    starts.push({
      rel: scripts[i].rel,
      file: scripts[i].file,
      start: line,
      lines,
    });
    line += lines - 1;
  }
  return { code: scripts.map((script) => script.src).join(JOIN), starts };
}

// V8 puts "filename:line" as the first line of a compile-error stack.
function reportedLine(err) {
  const head = String((err && err.stack) || "").split("\n")[0];
  const match = /:(\d+)\s*$/.exec(head);
  return match ? Number(match[1]) : 1;
}

function locate(starts, line) {
  let found = starts[0];
  for (const start of starts) if (start.start <= line) found = start;
  const local = Math.min(Math.max(line - found.start + 1, 1), found.lines);
  return { rel: found.rel, file: found.file, line: local };
}

// Best-effort line of the top-level declaration of `name` in each file, used only to
// make the report actionable. Whether the scope is legal was decided by V8 above.
function declaresName(line, name) {
  IDENTIFIER.lastIndex = 0;
  let match;
  while ((match = IDENTIFIER.exec(line))) {
    if (match[0] !== name) continue;
    if (DECLARATION_BEFORE.test(line.slice(0, match.index))) return true;
  }
  return false;
}
function declarationSites(scripts, name) {
  const sites = [];
  for (const script of scripts) {
    const index = splitLines(script.src).findIndex((line) => declaresName(line, name));
    if (index !== -1) sites.push(`${script.file}:${index + 1}`);
  }
  return sites;
}

// Parse the whole scope the way the browser does. -> null, or a failure record:
// { message, name, at: {rel,file,line}, detail }
function scopeFailure(scripts, filename) {
  if (scripts.length === 0) return null;
  const { code, starts } = joinedScope(scripts);
  try {
    new vm.Script(code, { filename });
    return null;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    const at = locate(starts, reportedLine(err));
    const named = /Identifier '([^']+)' has already been declared/.exec(err.message);
    const name = named ? named[1] : null;
    const sites = name ? declarationSites(scripts, name) : [];
    return {
      message: err.message,
      name,
      at,
      detail: sites.length >= 2
        ? `${name}: ${sites.join(" vs ")}`
        : `${err.message} (${at.rel}:${at.line})`,
    };
  }
}

/* The background scripts, in load order, derived from the manifest itself.
   Firefox loads `background.scripts` as *classic* scripts, so they share ONE global
   lexical environment exactly like popup.html's scripts: a duplicate top-level name
   is a SyntaxError when the background starts, and then sync, reminders and context
   menus simply never run. Chrome's `background.service_worker` is a single file, but
   it is derived the same way so a second entry cannot be added unnoticed. A worker
   declared `"type": "module"` has one scope per file and cannot clash. */
function backgroundEntries(manifestRel, manifest) {
  const background = (manifest && manifest.background) || {};
  if (String(background.type || "").trim().toLowerCase() === "module") return [];
  const listed = Array.isArray(background.scripts) ? background.scripts : null;
  const entries = listed && listed.length
    ? listed
    : (typeof background.service_worker === "string" ? [background.service_worker] : []);
  if (entries.length === 0) {
    throw new Error(`${manifestRel}: no background.scripts list and no background.service_worker`);
  }
  return entries.map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`${manifestRel}: background script #${index + 1} is not a non-empty path`);
    }
    return entry.trim();
  });
}

function manifestBackgroundScripts(dir) {
  const manifestRel = `${dir}/manifest.json`;
  let manifest;
  try {
    manifest = JSON.parse(readText(manifestRel));
  } catch (err) {
    throw new Error(`${manifestRel}: ${err.message}`);
  }
  return backgroundEntries(manifestRel, manifest).map((file) => {
    const rel = `${dir}/${file.replace(/^\.\//, "")}`;
    if (!isFile(rel)) {
      throw new Error(`${manifestRel}: background script "${file}" points at a missing file (${rel})`);
    }
    return { rel, file, src: readText(rel) };
  });
}

/* The classic scripts a page loads, in load order, derived from its own <script src>
   tags. Inline scripts and type="module" scripts have a different scope (module) or
   none are shipped; remote URLs are not part of the extension and are ignored. */
function scriptTagsOf(html, htmlRel) {
  const slash = htmlRel.lastIndexOf("/");
  const dir = slash === -1 ? "" : htmlRel.slice(0, slash);
  const scripts = [];
  for (const tag of tokenizeHtml(html).tags) {
    if (tag.closing || tag.name !== "script") continue;
    const src = attributeValue(tag, "src");
    if (!src) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) continue;
    const type = attributeValue(tag, "type");
    const file = src.replace(/^\.\//, "");
    scripts.push({
      file,
      rel: dir ? `${dir}/${file}` : file,
      module: Boolean(type && type.trim().toLowerCase() === "module"),
    });
  }
  return scripts;
}

function classicScriptsOf(htmlRel) {
  const html = readText(htmlRel);
  const all = scriptTagsOf(html, htmlRel);
  const classic = all.filter((script) => !script.module);
  if (all.length === 0) throw new Error(`${htmlRel}: no <script src> found`);
  if (classic.length === 0) return []; // nothing shares a classic scope
  return classic.map(({ rel, file }) => {
    if (!isFile(rel)) throw new Error(`${htmlRel}: <script src="${file}"> points at a missing file (${rel})`);
    return { rel, file, src: readText(rel) };
  });
}

/* ---------- self-tests of the collision engine ---------- */
const FIXTURE_FILES = ["fixture-a.js", "fixture-b.js"];

function fixtureScripts(sources) {
  return sources.map((src, index) => ({
    file: FIXTURE_FILES[index],
    rel: `fixtures/${FIXTURE_FILES[index]}`,
    src,
  }));
}

function expectScope(label, sources, expectedDetail) {
  const failure = scopeFailure(fixtureScripts(sources), "fixture.html");
  if (expectedDetail) {
    if (!failure) throw new Error(`${label}: expected a SyntaxError, the engine accepted the scope`);
    if (!failure.detail.includes(expectedDetail)) {
      throw new Error(`${label}: wrong collision report\n  got:  ${failure.detail}\n  want: ${expectedDetail}`);
    }
    return;
  }
  if (failure) {
    throw new Error(
      `${label}: expected the engine to accept the scope, got "${failure.message}" at ${failure.at.rel}:${failure.at.line}`,
    );
  }
}

function registerSelfTests(suite) {
  suite.test('syntax self-test (a): "const a" + "function a" fails in one classic scope', () => {
    expectScope("(a)", ["const a = 1;", "function a() {}"], "a: fixture-a.js:1 vs fixture-b.js:1");
  });

  suite.test('syntax self-test (b): "var a" + "const a" fails in one classic scope', () => {
    expectScope("(b)", ["var a;", "const a = 1;"], "a: fixture-a.js:1 vs fixture-b.js:1");
  });

  suite.test('syntax self-test (c): "function a" twice is accepted in one classic scope', () => {
    expectScope("(c)", ["function a() {}", "function a() {}"], null);
  });

  suite.test('syntax self-test (d): "var a" twice is accepted in one classic scope', () => {
    expectScope("(d)", ["var a;", "var a;"], null);
  });

  suite.test('syntax self-test (e): a second declarator collides ("const x = 1, a = 2" + "let a")', () => {
    expectScope("(e)", ["const x = 1, a = 2;", "let a;"], "a: fixture-a.js:1 vs fixture-b.js:1");
  });

  suite.test('syntax self-test (f): destructuring collides ("const { a } = o" + "const a")', () => {
    expectScope("(f)", ["const { a } = o;", "const a = 1;"], "a: fixture-a.js:1 vs fixture-b.js:1");
  });

  suite.test("syntax self-test (g): indented top-level declarations are seen (let a twice)", () => {
    expectScope("(g)", ["  let a = 1;", "  let a = 2;"], "a: fixture-a.js:1 vs fixture-b.js:1");
  });

  suite.test("syntax self-test (h): module-typed scripts keep separate scopes (same name passes)", () => {
    const html = [
      '<script type="module" src="./fixture-a.js"></script>',
      '<script type="module" src="./fixture-b.js"></script>',
    ].join("\n");
    const tags = scriptTagsOf(html, "fixture/popup.html");
    if (tags.length !== 2 || tags.some((tag) => !tag.module)) {
      throw new Error(`(h): module scripts were not both recognised as modules: ${JSON.stringify(tags)}`);
    }
    const classic = tags
      .filter((tag) => !tag.module)
      .map((tag) => ({ file: tag.file, rel: tag.rel, src: "const a = 1;" }));
    expectScope("(h) popup", classic.map((script) => script.src), null);

    const entries = backgroundEntries("fixture/manifest.json", {
      background: { type: "module", scripts: ["fixture-a.js", "fixture-b.js"] },
    });
    if (entries.length !== 0) {
      throw new Error(`(h): a module background must not be concatenated, got ${entries.join(", ")}`);
    }
    const background = entries.map((file) => ({ file, rel: file, src: "const a = 1;" }));
    if (scopeFailure(background, "fixture/manifest.json") !== null) {
      throw new Error("(h): module background scripts were parsed as one classic scope");
    }
  });

  suite.test("syntax self-test (i): the same classic file included twice is parsed twice", () => {
    const script = { file: "fixture-a.js", rel: "fixtures/fixture-a.js", src: "const a = 1;" };
    const failure = scopeFailure([script, { ...script }], "fixture.html");
    if (!failure) throw new Error("(i): duplicate inclusion of a const declaration was accepted");
    const expected = "a: fixture-a.js:1 vs fixture-a.js:1";
    if (!failure.detail.includes(expected)) {
      throw new Error(`(i): wrong collision report\n  got:  ${failure.detail}\n  want: ${expected}`);
    }
  });

  suite.test("syntax self-test (j): a plain syntax error falls back to the raw message + mapped file:line", () => {
    const failure = scopeFailure(fixtureScripts(["const = 1;", "var a;"]), "fixture.html");
    if (!failure) throw new Error("(j): expected a SyntaxError");
    if (!failure.detail.includes(failure.message)) {
      throw new Error(`(j): raw message missing from the report\n  got:  ${failure.detail}\n  want: ${failure.message}`);
    }
    if (!failure.detail.includes("(fixtures/fixture-a.js:1)")) {
      throw new Error(`(j): wrong mapped location\n  got: ${failure.detail}\n  want: fixtures/fixture-a.js:1`);
    }
  });
}

export function register(suite) {
  for (const variant of VARIANTS) {
    suite.test(`syntax[${variant.id}]: every JS file parses`, () => {
      const files = listFiles(variant.dir).filter((rel) => rel.endsWith(".js"));
      if (files.length === 0) throw new Error(`${variant.dir}: no JS files found`);

      const failures = [];
      for (const rel of files) {
        try {
          new vm.Script(readText(rel), { filename: rel });
        } catch (err) {
          failures.push(syntaxError(rel, err));
        }
      }
      if (failures.length) {
        throw new Error(`${failures.length}/${files.length} file(s) failed to parse\n${failures.join("\n")}`);
      }
    });

    suite.test(`syntax[${variant.id}]: no top-level name declared by two classic scripts of popup.html`, () => {
      const htmlRel = `${variant.dir}/popup.html`;
      const failure = scopeFailure(classicScriptsOf(htmlRel), htmlRel);
      if (failure) {
        throw new Error(
          `${htmlRel}: classic scripts do not share a valid global scope; `
          + `fatal SyntaxError at load, the later script never runs\n${failure.detail}`,
        );
      }
    });

    suite.test(`syntax[${variant.id}]: no top-level name declared by two background scripts`, () => {
      const failure = scopeFailure(manifestBackgroundScripts(variant.dir), `${variant.dir}/manifest.json`);
      if (failure) {
        throw new Error(
          `${variant.dir}/manifest.json: background scripts do not share a valid global scope; `
          + `fatal SyntaxError when the background starts, sync/reminders/context menus never run\n`
          + failure.detail,
        );
      }
    });
  }

  registerSelfTests(suite);
}
