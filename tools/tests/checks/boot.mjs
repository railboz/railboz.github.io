// Boot + session-only open state contract.
//
// A project being expanded is a SESSION view state, never data (v3.1.15): every write goes
// through projectData() (no `open` key reaches storage.local.set), sameProjects() ignores it,
// external lists are adopted by project id (adoptProjects, never normProjects on an onChanged
// payload), and new projects / task→project conversions start collapsed. Without the startup
// reset a relaunch would still restore whatever was left open, so v3.1.13's forced collapse
// right after the storage read is kept and pinned below.
//
// The popup has no DOM in this harness; the functions under test are extracted from the shipped
// popup.js by brace matching (comments stripped, offsets preserved) and executed in a vm, so the
// behaviour is the real code's, not a paraphrase.
import vm from "node:vm";
import assert from "node:assert/strict";
import { VARIANTS } from "../lib/paths.mjs";
import { lineAt, readText, stripJsComments } from "../lib/source.mjs";

const LOAD = "projects = normProjects(s.projects);";
const FORCE = "for (const p of projects) p.open = false;";

// End offset of the block whose opening brace is at `open`, in a comment-stripped
// source. String literals are skipped so a `{` inside a message cannot break the count.
// Returns -1 when unbalanced: callers fail loudly instead of slicing the wrong code.
function blockEnd(cleaned, open) {
  let depth = 0;
  for (let i = open; i < cleaned.length; i++) {
    const c = cleaned[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      for (i++; i < cleaned.length; i++) {
        if (cleaned[i] === "\\") { i++; continue; }
        if (cleaned[i] === quote) break;
      }
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function functionSource(js, name, rel) {
  const cleaned = stripJsComments(js);
  const start = cleaned.indexOf(`function ${name}(`);
  if (start < 0) {
    throw new Error(`${rel}: cannot find function ${name}(); an open-state check would no longer test the shipped code`);
  }
  const open = cleaned.indexOf("{", start);
  const end = open < 0 ? -1 : blockEnd(cleaned, open);
  if (end < 0) throw new Error(`${rel}:${lineAt(js, start)}: cannot match the braces of ${name}()`);
  return { code: js.slice(start, end), line: lineAt(js, start) };
}

// Evaluate the real popup.js helpers (plus util.js when they need parseList/sanitizeProject)
// and return the context. Results must be JSON round-tripped: vm objects come from another realm.
function evalPopupHelpers(js, rel, names, util) {
  const ctx = vm.createContext({ Date, navigator: { language: "fr" } });
  if (util) vm.runInContext(util.code, ctx, { filename: util.label });
  for (const name of names) {
    const fn = functionSource(js, name, rel);
    try {
      vm.runInContext(fn.code, ctx, { filename: `${rel}:${fn.line}` });
    } catch (err) {
      throw new Error(`${rel}:${fn.line}: cannot evaluate the real ${name}(): ${err.message}`);
    }
  }
  return ctx;
}
const inVmJson = (ctx, expr) => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx));

export function register(suite) {
  for (const variant of VARIANTS) {
    suite.test(`boot[${variant.id}]: every launch starts with all projects collapsed`, () => {
      const rel = `${variant.dir}/popup.js`;
      const js = readText(rel);
      const load = js.indexOf(LOAD);
      if (load < 0) {
        throw new Error(`${rel}: cannot find "${LOAD}" in the startup storage read; revisit this check before moving the boot code`);
      }
      const force = js.indexOf(FORCE, load);
      if (force < 0) {
        throw new Error(`${rel}: the startup read must force every project closed ("${FORCE}") right after loading it`);
      }

      // The reset has to run before the first view change (applyView) and before applyLang,
      // which is what triggers the first render() -> renderProjects() during boot.
      const view = js.indexOf("applyView();", load);
      if (view < 0 || force > view) {
        throw new Error(`${rel}:${lineAt(js, force)}: projects must be collapsed before the boot applyView(), found it after`);
      }
      const lang = js.indexOf("applyLang(", load);
      if (lang < 0 || force > lang) {
        throw new Error(`${rel}:${lineAt(js, force)}: projects must be collapsed before the boot applyLang() (first render), found it after`);
      }

      // Collapsing is purely visual: no updatedAt (sync merge), no write to storage.
      const loopEnd = js.indexOf(";", force) + 1;
      const loop = js.slice(force, loopEnd);
      if (/updatedAt|persistProjects|storage/.test(loop)) {
        throw new Error(`${rel}:${lineAt(js, force)}: the boot collapse must not touch the data (updatedAt/persist/storage)`);
      }
      const boot = js.slice(load, view);
      if (/persistProjects\s*\(\s*\)/.test(boot)) {
        throw new Error(`${rel}: the boot path must not call persistProjects() after forcing projects closed`);
      }

      // sanitizeProject still preserves `open`: the reset belongs to the UI, not the data shape.
      const util = readText(`${variant.dir}/util.js`);
      if (!/const open = p\.open === true;/.test(util)) {
        throw new Error(`${variant.dir}/util.js: sanitizeProject must keep ` + "`open`" + ` in the data shape (the collapse is done by popup.js at boot)`);
      }
    });

    suite.test(`open[${variant.id}]: every project write values projectData (no open flag reaches storage)`, () => {
      const rel = `${variant.dir}/popup.js`;
      const js = readText(rel);
      const ctx = evalPopupHelpers(js, rel, ["projectData"]);
      const sample = [{ id: "p1", name: "Projet", open: true, updatedAt: 1, subs: [{ id: "s1", text: "a", done: false }] }];
      const out = inVmJson(ctx, `projectData(${JSON.stringify(sample)})`);
      assert.deepEqual(out.map((p) => p.id), ["p1"], "projects are kept");
      assert.ok(out.every((p) => !Object.hasOwn(p, "open")), `${rel}: projectData must drop open from the written copies`);
      assert.equal(sample[0].open, true, "the in-memory project keeps its open flag (copies, no mutation)");
      assert.notEqual(out[0], sample[0], "projectData must copy the project object, not reuse it");

      const persist = functionSource(js, "persistProjects", rel);
      const persistCode = stripJsComments(persist.code);
      assert.match(persistCode, /withRev\(\{\s*projects:\s*projectData\(projects\)\s*\}\)/,
        `${rel}:${persist.line}: persistProjects must write projectData(projects)`);
      assert.ok(!/withRev\(\{\s*projects\s*\}\)/.test(stripJsComments(js)),
        `${rel}:${persist.line}: no raw projects list may reach withRev (open would leak into storage)`);
      // The wipe backup is a real storage.local write too: a persisted `open` would come back
      // on restore and contradict the session-only contract.
      assert.match(stripJsComments(js), /backup:\s*\{\s*time:\s*Date\.now\(\),\s*tasks,\s*projects:\s*projectData\(projects\)\s*\}/,
        `${rel}: the wipe backup must store projectData(projects) (open never reaches storage.local)`);

      // flip is display-only: v3.1.15 removed the persistProjects() call from it.
      const cleaned = stripJsComments(js);
      const flipStart = cleaned.indexOf("const flip = () =>");
      if (flipStart < 0) throw new Error(`${rel}: cannot find the project toggle handler (flip); revisit this check before moving it`);
      const flipEnd = blockEnd(cleaned, cleaned.indexOf("{", flipStart));
      if (flipEnd < 0) throw new Error(`${rel}:${lineAt(js, flipStart)}: cannot match the braces of flip()`);
      const flip = js.slice(flipStart, flipEnd);
      assert.match(flip, /p\.open = !p\.open/, `${rel}:${lineAt(js, flipStart)}: flip must still toggle the view state`);
      assert.ok(!/persistProjects/.test(stripJsComments(flip)),
        `${rel}:${lineAt(js, flipStart)}: flipping a project is session-only and must not persist`);
    });

    suite.test(`open[${variant.id}]: sameProjects ignores the session-only open flag`, () => {
      const rel = `${variant.dir}/popup.js`;
      const js = readText(rel);
      const fn = functionSource(js, "sameProjects", rel);
      assert.ok(!/\bopen\b/.test(stripJsComments(fn.code)),
        `${rel}:${fn.line}: sameProjects must not compare open (a display-only difference would re-render on every sync)`);
      const ctx = evalPopupHelpers(js, rel, ["sameProjects"]);
      const same = (a, b) => vm.runInContext(`sameProjects(${JSON.stringify(a)}, ${JSON.stringify(b)})`, ctx);
      const p = { id: "p1", name: "Projet", color: "#7c5cff", due: null, time: "09:00", remind: "none", updatedAt: 1, subs: [{ id: "s1", text: "a", done: false }] };
      assert.equal(same([{ ...p, open: true }], [{ ...p, open: false }]), true, "an open-only difference must compare equal");
      assert.equal(same([{ ...p, open: true }], [{ ...p, open: true, name: "Autre" }]), false, "a real project change must still be detected");
      assert.equal(same([{ ...p, open: true }], [{ ...p, open: true, subs: [{ id: "s1", text: "a", done: true }] }]), false, "a sub change must still be detected");
    });

    suite.test(`open[${variant.id}]: external project lists keep the session open state by id`, () => {
      const rel = `${variant.dir}/popup.js`;
      const js = readText(rel);
      const ctx = evalPopupHelpers(js, rel, ["normProjects", "adoptProjects"], {
        code: readText(`${variant.dir}/util.js`),
        label: `${variant.dir}/util.js`,
      });
      const incoming = [
        { id: "p1", name: "Un", open: false, updatedAt: 1, subs: [] },
        { id: "p2", name: "Deux", open: true, updatedAt: 2, subs: [] },
        { id: "p3", name: "Trois", open: true, updatedAt: 3, subs: [] },
      ];
      const prev = [{ id: "p1", open: true }, { id: "p2", open: false }];
      const kept = inVmJson(ctx, `adoptProjects(${JSON.stringify(incoming)}, ${JSON.stringify(prev)})`);
      assert.deepEqual(kept.map((p) => [p.id, p.open]), [["p1", true], ["p2", false], ["p3", false]],
        "an external write may not open or close a project; unknown projects start collapsed");

      const cleaned = stripJsComments(js);
      assert.match(cleaned, /projects = adoptProjects\(ch\.projects\.newValue, projects\)/,
        `${rel}: the storage onChanged listener must adopt the projects payload instead of replacing the list`);
      assert.ok(!/normProjects\(ch\.projects/.test(cleaned),
        `${rel}: an external projects payload must never replace the runtime open flags through normProjects`);
      const render = functionSource(js, "renderProjects", rel);
      assert.match(stripJsComments(render.code), /adoptProjects\(pendingProjects, projects\)/,
        `${rel}:${render.line}: a pending external write must be adopted, not normProjects'd`);
      const pending = functionSource(js, "adoptPendingProjects", rel);
      assert.match(stripJsComments(pending.code), /adoptProjects\(pendingProjects, projects\)/,
        `${rel}:${pending.line}: adoptPendingProjects must adopt the pending list by id`);
    });

    suite.test(`open[${variant.id}]: new projects and task→project conversions start collapsed`, () => {
      const rel = `${variant.dir}/popup.js`;
      const js = readText(rel);
      const cleaned = stripJsComments(js);
      const convert = functionSource(js, "taskToProject", rel);
      assert.match(stripJsComments(convert.code), /open:\s*false/,
        `${rel}:${convert.line}: a project converted from a task must start collapsed`);
      // The sub-task input does not exist on a collapsed project: the keyboard focus must go to
      // the new project's toggle instead (and the dead sub-input target must be gone).
      const convertCode = stripJsComments(convert.code);
      assert.ok(!/focusSubFor/.test(convertCode),
        `${rel}:${convert.line}: a conversion must not target the sub-task input (absent when collapsed)`);
      const focusAt = convertCode.indexOf("focusProjectToggle(p.id)");
      const renderAt = convertCode.indexOf("render();");
      if (focusAt < 0 || renderAt < 0 || focusAt < renderAt) {
        throw new Error(`${rel}:${convert.line}: the conversion must call focusProjectToggle(p.id) after render() so the toggle exists`);
      }
      const submitStart = cleaned.indexOf('$("project-form").addEventListener("submit"');
      if (submitStart < 0) throw new Error(`${rel}: cannot find the project creation form handler`);
      const submitEnd = blockEnd(cleaned, cleaned.indexOf("{", submitStart));
      if (submitEnd < 0) throw new Error(`${rel}:${lineAt(js, submitStart)}: cannot match the braces of the project form handler`);
      const submit = js.slice(submitStart, submitEnd);
      assert.match(submit, /open:\s*false/,
        `${rel}:${lineAt(js, submitStart)}: a newly created project must start collapsed`);
      assert.ok(!/focusSubFor/.test(stripJsComments(submit)),
        `${rel}:${lineAt(js, submitStart)}: the creation path must not target the absent sub-task input`);
      // deleteSub keeps the valid focusSubFor use (its input is rendered).
      const del = functionSource(js, "deleteSub", rel);
      assert.match(stripJsComments(del.code), /focusSubFor = cur\.id/,
        `${rel}:${del.line}: deleteSub must keep returning focus to the rendered sub-task input`);
      assert.ok(!/\bopen:\s*true\b/.test(cleaned),
        `${rel}: no project constructor may start expanded (open is a session flag, never a default)`);
    });
  }
}
