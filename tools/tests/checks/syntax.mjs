// Requirement 1: every JavaScript file shipped by both variants must parse.
//
// A second, page-level rule is checked here because per-file parsing cannot see it:
// popup.html loads several *classic* scripts (no type="module"), and classic scripts
// share ONE global lexical environment. A top-level `const`/`let`/`class` in one file
// and a top-level `const`/`let`/`class`/`function`/`var` of the same name in another
// file is a SyntaxError at page load ("Identifier 'x' has already been declared"), and
// the later script never runs at all. That is exactly how v3.1.15 shipped a dead
// popup: sync.js `const projectData` vs popup.js `function projectData`. The check
// below reproduces the browser's rule on the real files, in the real load order.
import vm from "node:vm";
import { VARIANTS } from "../lib/paths.mjs";
import { isFile, lineAt, listFiles, readText } from "../lib/source.mjs";
import { attributeValue, tokenizeHtml } from "../lib/html.mjs";

function syntaxError(rel, err) {
  const stack = String((err && err.stack) || "");
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = stack.match(new RegExp(`${escaped}:(\\d+)`));
  return match ? `${rel}:${match[1]}: ${err.message}` : `${rel}: ${err.message}`;
}

/* ---------- top-level declarations of a classic script ---------- */
// The shipped files put every top-level declaration on its own line at column 0, so a
// declaration is recognised at brace depth 0 with its keyword starting the line. A
// real tokenizer is not needed for that rule, but strings, template literals (with
// nested `${}` expressions), comments and regex literals MUST be skipped or a keyword
// inside them would be read as code. `async function` is handled because popup.js
// uses it at top level.
const DECL_KEYWORDS = new Set(["function", "const", "let", "class", "var"]);
const REGEX_AFTER_PUNCT = new Set([..."(=,:;[!&|?{};+-*%^~<>"]);
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "case", "in", "of", "delete", "void", "new", "do", "else", "yield", "await", "instanceof",
]);
const WS = new Set([" ", "\t", "\n", "\r", "\f", "\v", "\u00a0", "\ufeff"]);
const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/y;

function readIdent(js, i) {
  IDENT_RE.lastIndex = i;
  const match = IDENT_RE.exec(js);
  return match ? match[0] : null;
}
function skipWs(js, i) {
  while (i < js.length && WS.has(js[i])) i++;
  return i;
}
function skipLineComment(js, i) {
  const end = js.indexOf("\n", i);
  return end === -1 ? js.length : end;
}
function skipBlockComment(js, i) {
  const end = js.indexOf("*/", i + 2);
  return end === -1 ? js.length : end + 2;
}
function skipQuoted(js, i) {
  const quote = js[i];
  for (let j = i + 1; j < js.length; j++) {
    if (js[j] === "\\") { j++; continue; }
    if (js[j] === quote) return j + 1;
    if (js[j] === "\n") return j; // unterminated: the per-file parse check reports it
  }
  return js.length;
}
function skipTemplateExpr(js, i) {
  let depth = 1;
  let j = i;
  while (j < js.length) {
    const c = js[j];
    if (c === "/" && js[j + 1] === "/") { j = skipLineComment(js, j); continue; }
    if (c === "/" && js[j + 1] === "*") { j = skipBlockComment(js, j); continue; }
    if (c === '"' || c === "'") { j = skipQuoted(js, j); continue; }
    if (c === "`") { j = skipTemplate(js, j); continue; }
    if (c === "{") { depth++; j++; continue; }
    if (c === "}") { depth--; j++; if (depth === 0) return j; continue; }
    j++;
  }
  return js.length;
}
function skipTemplate(js, i) {
  let j = i + 1;
  while (j < js.length) {
    const c = js[j];
    if (c === "\\") { j += 2; continue; }
    if (c === "`") return j + 1;
    if (c === "$" && js[j + 1] === "{") { j = skipTemplateExpr(js, j + 2); continue; }
    j++;
  }
  return js.length;
}
function skipRegex(js, i) {
  let inClass = false;
  for (let j = i + 1; j < js.length; j++) {
    const c = js[j];
    if (c === "\\") { j++; continue; }
    if (c === "\n") return j; // not a regex after all: leave the line to the scanner
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      j++;
      while (j < js.length && /[a-z]/i.test(js[j])) j++;
      return j;
    }
  }
  return js.length;
}
function declarationAt(js, keyword, afterKeyword) {
  let j = skipWs(js, afterKeyword);
  if (keyword === "function") {
    if (js[j] === "*") j = skipWs(js, j + 1);
  } else if (keyword === "const" || keyword === "let" || keyword === "var") {
    if (js[j] === "{" || js[j] === "[") return null; // destructuring: no single name to compare
  }
  const name = readIdent(js, j);
  return name ? { name, kind: keyword } : null;
}
// -> [{ name, kind, line }]
function topLevelDeclarations(js) {
  const out = [];
  let i = 0;
  let depth = 0;
  let prev = ""; // last significant token, used to tell a regex literal from a division
  while (i < js.length) {
    const c = js[i];
    if (WS.has(c)) { i++; continue; }
    if (c === "/" && js[i + 1] === "/") { i = skipLineComment(js, i); continue; }
    if (c === "/" && js[i + 1] === "*") { i = skipBlockComment(js, i); continue; }
    if (c === '"' || c === "'") { i = skipQuoted(js, i); prev = "literal"; continue; }
    if (c === "`") { i = skipTemplate(js, i); prev = "literal"; continue; }
    if (c === "/") {
      if (prev === "" || REGEX_AFTER_PUNCT.has(prev) || REGEX_AFTER_WORD.has(prev)) {
        i = skipRegex(js, i);
        prev = "literal";
        continue;
      }
      prev = "/";
      i++;
      continue;
    }
    if (c === "{") { depth++; prev = "{"; i++; continue; }
    if (c === "}") { depth = Math.max(0, depth - 1); prev = "}"; i++; continue; }

    const word = readIdent(js, i);
    if (word) {
      const atLineStart = i === 0 || js[i - 1] === "\n" || js[i - 1] === "\r";
      if (depth === 0 && atLineStart) {
        if (word === "async") {
          const fn = skipWs(js, i + word.length);
          if (js.startsWith("function", fn)) {
            const decl = declarationAt(js, "function", fn + "function".length);
            if (decl) out.push({ ...decl, line: lineAt(js, i) });
          }
        } else if (DECL_KEYWORDS.has(word)) {
          const decl = declarationAt(js, word, i + word.length);
          if (decl) out.push({ ...decl, line: lineAt(js, i) });
        }
      }
      prev = word;
      i += word.length;
      continue;
    }
    if (c >= "0" && c <= "9") {
      let j = i + 1;
      while (j < js.length && /[0-9A-Za-z_.]/.test(js[j])) j++;
      prev = "literal";
      i = j;
      continue;
    }
    prev = c;
    i++;
  }
  return out;
}

// Names declared at top level by at least two *different* files of `scripts`
// ([{ rel, file }], in load order). One file declaring a name twice is a plain
// per-file parse error and is already caught above; the cross-file case is the
// one only the browser sees at load time.
function crossFileClashes(scripts) {
  const byName = new Map();
  for (const script of scripts) {
    for (const decl of topLevelDeclarations(readText(script.rel))) {
      if (!byName.has(decl.name)) byName.set(decl.name, []);
      byName.get(decl.name).push({ ...decl, file: script.file });
    }
  }
  return [...byName.entries()].filter(([, list]) => new Set(list.map((d) => d.file)).size > 1);
}
function clashLines(clashes) {
  return clashes.map(([name, list]) =>
    `${name}: ${list.map((d) => `${d.file}:${d.line} (${d.kind})`).join(" vs ")}`);
}

/* The background scripts, in load order, derived from the manifest itself.
   Firefox loads `background.scripts` as *classic* scripts, so they share ONE global
   lexical environment exactly like popup.html's scripts: a duplicate top-level name
   is a SyntaxError when the background starts, and then sync, reminders and context
   menus simply never run. Chrome's `background.service_worker` is a single file, but
   it is derived the same way so a second entry cannot be added unnoticed. A worker
   declared `"type": "module"` has one scope per file and cannot clash. */
function manifestBackgroundScripts(dir) {
  const manifestRel = `${dir}/manifest.json`;
  let manifest;
  try {
    manifest = JSON.parse(readText(manifestRel));
  } catch (err) {
    throw new Error(`${manifestRel}: ${err.message}`);
  }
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
    const file = entry.trim();
    const rel = `${dir}/${file.replace(/^\.\//, "")}`;
    if (!isFile(rel)) {
      throw new Error(`${manifestRel}: background script "${file}" points at a missing file (${rel})`);
    }
    return { rel, file };
  });
}

/* The classic scripts a page loads, in load order, derived from its own <script src>
   tags. Inline scripts and type="module" scripts have a different scope (module) or
   none are shipped; remote URLs are not part of the extension and are ignored. */
function classicScriptsOf(htmlRel) {
  const html = readText(htmlRel);
  const dir = htmlRel.slice(0, htmlRel.lastIndexOf("/"));
  const scripts = [];
  for (const tag of tokenizeHtml(html).tags) {
    if (tag.closing || tag.name !== "script") continue;
    const src = attributeValue(tag, "src");
    if (!src) continue;
    const type = attributeValue(tag, "type");
    if (type && type.trim().toLowerCase() === "module") continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) continue;
    const file = src.replace(/^\.\//, "");
    const rel = `${dir}/${file}`;
    if (!isFile(rel)) throw new Error(`${htmlRel}: <script src="${src}"> points at a missing file (${rel})`);
    scripts.push({ rel, file });
  }
  if (scripts.length === 0) throw new Error(`${htmlRel}: no classic <script src> found`);
  return scripts;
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
      const clashes = crossFileClashes(classicScriptsOf(`${variant.dir}/popup.html`));
      if (clashes.length) {
        throw new Error(
          `${clashes.length} top-level name(s) declared by two classic scripts of popup.html: `
          + `fatal SyntaxError at load, the later script never runs\n${clashLines(clashes).join("\n")}`
        );
      }
    });

    suite.test(`syntax[${variant.id}]: no top-level name declared by two background scripts`, () => {
      const clashes = crossFileClashes(manifestBackgroundScripts(variant.dir));
      if (clashes.length) {
        throw new Error(
          `${clashes.length} top-level name(s) declared by two background scripts: `
          + `fatal SyntaxError when the background starts, sync/reminders/context menus never run\n`
          + clashLines(clashes).join("\n")
        );
      }
    });
  }
}
