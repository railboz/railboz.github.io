// Boot contract: a project being expanded is a session-only view state.
//
// popup.js persists `open` like the rest of the project (persistProjects/flip), so without an
// explicit reset at startup a relaunch would restore whatever was left open. v3.1.13 forces
// every project closed right after the startup storage read, before the first render, without
// touching updatedAt (which would make the collapse win a sync merge) and without writing back.
import { VARIANTS } from "../lib/paths.mjs";
import { lineAt, readText } from "../lib/source.mjs";

const LOAD = "projects = normProjects(s.projects);";
const FORCE = "for (const p of projects) p.open = false;";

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
  }
}
