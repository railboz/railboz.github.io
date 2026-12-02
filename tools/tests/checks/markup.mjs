// DOM contract between the shipped JS and the shipped HTML.
//
// The extension has no build step and no bundler: popup.js grabs its nodes with
// `$("<id>")` (a `document.getElementById` alias) and immediately calls
// `.addEventListener` on them. A typo, a removed element or a wrapper added
// around a node is therefore a dead popup at runtime, invisible to the syntax
// and security checks. These checks read the two HTML pages **as text** with the
// quote-aware tokeniser in lib/html.mjs (no browser, no DOM, no parser
// dependency) and pin the contract.
import { VARIANTS } from "../lib/paths.mjs";
import { isFile, lineAt, readText } from "../lib/source.mjs";
import {
  attributeValue,
  buildTree,
  descendants,
  findById,
  hasAttribute,
  tokenizeHtml,
  walk,
} from "../lib/html.mjs";

// Chrome ships popup.html + sidepanel.html (the side panel is a redirect page);
// Firefox reuses popup.html for both the popup and the sidebar, so it has no
// sidepanel.html by design (see VARIANT_ONLY_FILES in lib/paths.mjs). popup.js is
// the script that owns `$()`.
const REQUIRED_PAGES = {
  chrome: ["popup.html", "sidepanel.html"],
  firefox: ["popup.html"],
};
const SCRIPT = "popup.js";

// The ids the "new task" form is built from. popup.js moves #new-priority
// (#new-priority).after(datepicker root), reads the 7 fields on submit and the
// toggles flip classes on #add-form, so all of them must be inside the form.
// #add-form is listed with them: the set is exact, so a new id in the markup
// forces a deliberate update here instead of sliding in unreviewed.
const ADD_FORM_IDS = [
  "add-form",
  "new-text",
  "details-toggle",
  "note-toggle",
  "new-note",
  "add-row",
  "new-priority",
  "add-btn",
];

// Toggle buttons: popup.js calls setAttribute("aria-expanded", ...) on each and
// points aria-controls at the panel it expands.
const TOGGLES = [
  ["new-task-toggle", "add-panel"],
  ["details-toggle", "add-row"],
  ["note-toggle", "new-note"],
];

function loadPage(rel) {
  const text = readText(rel);
  const tokenized = tokenizeHtml(text);
  const tree = buildTree(tokenized.tags);
  return { rel, text, tree, problems: [...tokenized.problems, ...tree.problems] };
}

// id -> [{ node, line }], in document order.
function indexIds(page) {
  const ids = new Map();
  walk(page.tree.root, (node) => {
    if (node === page.tree.root) return;
    const id = attributeValue(node, "id");
    if (id === null) return;
    if (!ids.has(id)) ids.set(id, []);
    ids.get(id).push({ node, line: lineAt(page.text, node.start) });
  });
  return ids;
}

function describe(node, page) {
  return `${page.rel}:${lineAt(page.text, node.start)}: <${node.name}>`;
}

function structureProblems(pages) {
  const problems = [];
  for (const page of pages) {
    for (const problem of page.problems) {
      problems.push(`${page.rel}:${lineAt(page.text, problem.index)}: ${problem.message}`);
    }
  }
  return problems;
}

export function register(suite) {
  // Self-test: the tokeniser is the only reason the checks above are trustworthy.
  suite.test("markup: tokeniser is quote-aware and ignores commented-out markup", () => {
    const source = [
      '<div id="a" title="x > y">',
      "<!-- <button id=\"ghost\" onclick=\"evil()\"> -->",
      '<input id="b" value="unquoted>">',
      "</div>",
    ].join("\n");
    const { tags, problems } = tokenizeHtml(source);
    const tree = buildTree(tags);
    const found = new Map(["a", "b", "ghost"].map((id) => [id, findById(tree.root, id).length]));
    const problemsFound = [...problems, ...tree.problems];
    if (problemsFound.length) throw new Error(`unexpected tokeniser problems: ${JSON.stringify(problemsFound)}`);
    if (found.get("a") !== 1) throw new Error(`id "a" must be found once, found ${found.get("a")} (the ">" in title="x > y" broke the tag)`);
    if (found.get("b") !== 1) throw new Error(`id "b" must be found once, found ${found.get("b")}`);
    if (found.get("ghost") !== 0) throw new Error("commented-out markup must not be tokenised (found id \"ghost\")");
    const a = findById(tree.root, "a")[0];
    if (attributeValue(a, "title") !== "x > y") throw new Error(`title attribute was truncated: ${JSON.stringify(attributeValue(a, "title"))}`);
  });

  for (const variant of VARIANTS) {
    const expectedPages = REQUIRED_PAGES[variant.id];
    const pages = expectedPages
      .map((name) => `${variant.dir}/${name}`)
      .filter(isFile)
      .map(loadPage);
    const script = `${variant.dir}/${SCRIPT}`;

    suite.test(`markup[${variant.id}]: the packaged pages tokenise cleanly`, () => {
      if (pages.length !== expectedPages.length) {
        const found = pages.map((page) => page.rel.split("/").pop()).join(", ") || "none";
        throw new Error(`expected ${expectedPages.length} page(s) in ${variant.dir} (${expectedPages.join(", ")}), found ${pages.length} (${found})`);
      }
      const problems = structureProblems(pages);
      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`markup[${variant.id}]: every $("#id") in popup.js exists exactly once in popup.html`, () => {
      const js = readText(script);
      // The check below is only meaningful if `$` really is getElementById.
      if (!/\bconst\s+\$\s*=\s*\(\s*\w+\s*\)\s*=>\s*document\s*\.\s*getElementById\s*\(/.test(js)) {
        throw new Error(`${script}: cannot find "const $ = (...) => document.getElementById(...)"; revisit this check before changing the helper`);
      }
      const popup = pages.find((page) => page.rel.endsWith("/popup.html"));
      if (!popup) throw new Error(`popup.html is missing from ${variant.dir}`);
      const ids = indexIds(popup);
      const refs = new Map();
      const re = /\$\s*\(\s*(["'])([^"'`]+)\1\s*\)/g;
      let match;
      while ((match = re.exec(js))) {
        if (!refs.has(match[2])) refs.set(match[2], lineAt(js, match.index));
      }
      if (!refs.size) throw new Error(`${script}: no $("<id>") reference found; the extraction pattern is stale`);
      const problems = [];
      for (const [id, line] of refs) {
        const hits = ids.get(id) || [];
        if (hits.length === 0) {
          problems.push(`${script}:${line}: $("${id}") has no matching id in ${popup.rel} (null element, dead handler)`);
        } else if (hits.length > 1) {
          problems.push(`${popup.rel}:${hits.map((hit) => hit.line).join(", ")}: id "${id}" is defined ${hits.length} times, so $("${id}") only sees the first one`);
        }
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`markup[${variant.id}]: no duplicate id and every aria-* reference resolves`, () => {
      const problems = [];
      for (const page of pages) {
        const ids = indexIds(page);
        for (const [id, hits] of ids) {
          if (hits.length > 1) {
            problems.push(`${page.rel}:${hits.map((hit) => hit.line).join(", ")}: id "${id}" is defined ${hits.length} times`);
          }
        }
        const refs = [];
        walk(page.tree.root, (node) => {
          if (node === page.tree.root) return;
          for (const name of ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns"]) {
            const value = attributeValue(node, name);
            if (value === null) continue;
            for (const target of value.split(/\s+/).filter(Boolean)) refs.push({ node, name, target });
          }
        });
        for (const ref of refs) {
          if (!ids.has(ref.target)) {
            problems.push(`${page.rel}:${lineAt(page.text, ref.node.start)}: ${ref.name}="${ref.target}" points at an id that does not exist`);
          }
        }
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`markup[${variant.id}]: the add form starts collapsed and keeps its required structure`, () => {
      const popup = pages.find((page) => page.rel.endsWith("/popup.html"));
      if (!popup) throw new Error(`popup.html is missing from ${variant.dir}`);
      const problems = [];

      const panel = findById(popup.tree.root, "add-panel")[0];
      if (!panel) {
        problems.push(`${popup.rel}: #add-panel is missing, so $("add-panel") is null and the popup dies on load`);
      } else {
        if (!hasAttribute(panel, "hidden")) {
          problems.push(`${describe(panel, popup)}: #add-panel must start hidden (popup.js opens it on the + and would otherwise show it open)`);
        }
      }

      const row = findById(popup.tree.root, "add-row")[0];
      const priority = findById(popup.tree.root, "new-priority")[0];
      if (!row) {
        problems.push(`${popup.rel}: #add-row is missing`);
      }
      if (!priority) {
        problems.push(`${popup.rel}: #new-priority is missing, so $("new-priority").after(...) throws`);
      } else if (row && priority.parent !== row) {
        // A wrapper would keep `$("new-priority")` alive but break the layout
        // contract: popup.js inserts the datepicker right after the <select>.
        problems.push(`${describe(priority, popup)}: #new-priority must be a direct child of #add-row (parent is <${priority.parent ? priority.parent.name : "none"}>)`);
      }

      const form = findById(popup.tree.root, "add-form")[0];
      if (!form) {
        problems.push(`${popup.rel}: #add-form is missing`);
      } else {
        const present = new Set([attributeValue(form, "id")]);
        for (const node of descendants(form)) {
          const id = attributeValue(node, "id");
          if (id !== null) present.add(id);
        }
        for (const id of ADD_FORM_IDS) {
          if (!present.has(id)) problems.push(`${describe(form, popup)}: #add-form subtree is missing #${id}`);
        }
        for (const id of present) {
          if (!ADD_FORM_IDS.includes(id)) {
            problems.push(`${describe(form, popup)}: #add-form subtree contains an unexpected id "#${id}" (update ADD_FORM_IDS in checks/markup.mjs if intended)`);
          }
        }
      }

      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`markup[${variant.id}]: the panel toggles keep their aria-expanded/aria-controls contract`, () => {
      const popup = pages.find((page) => page.rel.endsWith("/popup.html"));
      if (!popup) throw new Error(`popup.html is missing from ${variant.dir}`);
      const problems = [];
      for (const [toggleId, panelId] of TOGGLES) {
        const toggle = findById(popup.tree.root, toggleId)[0];
        if (!toggle) { problems.push(`${popup.rel}: #${toggleId} is missing`); continue; }
        const expanded = attributeValue(toggle, "aria-expanded");
        const controls = attributeValue(toggle, "aria-controls");
        if (expanded === null) problems.push(`${describe(toggle, popup)}: #${toggleId} has no aria-expanded (popup.js updates it on every toggle)`);
        else if (expanded !== "false") problems.push(`${describe(toggle, popup)}: #${toggleId} must start with aria-expanded="false" (found "${expanded}")`);
        if (controls !== panelId) problems.push(`${describe(toggle, popup)}: #${toggleId} must have aria-controls="${panelId}" (found ${controls === null ? "none" : `"${controls}"`})`);
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });

    // v3.1.13: the "+" used to sit in <header>; it now lives in .add-bar, directly under the
    // sort dropdown, so #add-panel (the next sibling) opens right below the button.
    suite.test(`markup[${variant.id}]: the new-task + sits in .add-bar between .toolbar and #add-panel`, () => {
      const popup = pages.find((page) => page.rel.endsWith("/popup.html"));
      if (!popup) throw new Error(`popup.html is missing from ${variant.dir}`);
      const problems = [];
      const classes = (node) => (attributeValue(node, "class") || "").split(/\s+/).filter(Boolean);
      const hasClass = (node, name) => classes(node).includes(name);
      const ancestorWithClass = (node, name) => {
        for (let parent = node.parent; parent; parent = parent.parent) if (hasClass(parent, name)) return parent;
        return null;
      };
      const byClass = (name) => {
        const found = [];
        walk(popup.tree.root, (node) => { if (node !== popup.tree.root && hasClass(node, name)) found.push(node); });
        return found;
      };

      const toggle = findById(popup.tree.root, "new-task-toggle")[0];
      const toolbar = byClass("toolbar");
      const panel = findById(popup.tree.root, "add-panel")[0];
      const bar = byClass("add-bar");
      const sort = findById(popup.tree.root, "sort-select")[0];

      if (!toggle) {
        problems.push(`${popup.rel}: #new-task-toggle is missing (popup.js binds it to open #add-panel)`);
      } else {
        if (ancestorWithClass(toggle, "header")) {
          problems.push(`${describe(toggle, popup)}: #new-task-toggle must not be inside <header> any more (moved under the sort dropdown in v3.1.13)`);
        }
        if (!toggle.parent || !hasClass(toggle.parent, "add-bar")) {
          problems.push(`${describe(toggle, popup)}: #new-task-toggle must be a direct child of .add-bar (parent is <${toggle.parent ? toggle.parent.name : "none"}>)`);
        }
      }
      if (bar.length !== 1) problems.push(`${popup.rel}: expected exactly one .add-bar, found ${bar.length}`);
      if (toolbar.length !== 1) problems.push(`${popup.rel}: expected exactly one .toolbar, found ${toolbar.length}`);
      if (!panel) problems.push(`${popup.rel}: #add-panel is missing`);
      if (!sort) {
        problems.push(`${popup.rel}: #sort-select is missing`);
      } else if (!ancestorWithClass(sort, "toolbar")) {
        problems.push(`${describe(sort, popup)}: #sort-select must stay inside .toolbar`);
      }
      if (bar.length === 1 && toolbar.length === 1 && panel) {
        if (bar[0].start < toolbar[0].start) {
          problems.push(`${popup.rel}: .add-bar must come after .toolbar (so the + sits under the sort dropdown)`);
        }
        if (bar[0].start > panel.start) {
          problems.push(`${popup.rel}: .add-bar must come before #add-panel (the panel opens directly under the +)`);
        }
      }
      if (toggle && sort && sort.start > toggle.start) {
        problems.push(`${popup.rel}: #new-task-toggle must be after #sort-select in the document`);
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });

    // The purple tint is a design requirement, not a taste: pin it at the source so a later
    // theme change cannot silently bring back the old dark --surface-2 pill.
    suite.test(`markup[${variant.id}]: the new-task + is tinted with the accent variable`, () => {
      const css = ["popup.css", "theme-modern.css"].map((name) => readText(`${variant.dir}/${name}`)).join("\n");
      const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
        selector: match[1].replace(/\/\*[\s\S]*?\*\//g, "").trim(),
        body: match[2],
      }));
      const selectorHits = (name) => blocks.filter((block) => new RegExp(`\\.${name}\\b`).test(block.selector));
      const problems = [];

      const accent = selectorHits("new-btn").filter((block) => /background\s*:\s*var\(--accent-fill\)/.test(block.body));
      if (!accent.length) {
        problems.push(`${variant.dir}: no .new-btn rule sets "background: var(--accent-fill)" (the + must stay purple)`);
      }
      const dark = selectorHits("new-btn").filter((block) => /background\s*:\s*var\(--(?:surface-2|panel)\)/.test(block.body));
      if (dark.length) {
        problems.push(`${variant.dir}: .new-btn must not fall back on a dark surface (${dark.map((b) => b.selector).join(", ")})`);
      }
      if (!selectorHits("add-bar").some((block) => /display\s*:\s*flex/.test(block.body) && /justify-content\s*:\s*flex-end/.test(block.body))) {
        problems.push(`${variant.dir}: .add-bar must be a right-aligned flex row (display:flex; justify-content:flex-end)`);
      }
      if (/html\.android\s+\.add-bar\s*\{[^}]*display\s*:\s*none/.test(css) === false) {
        problems.push(`${variant.dir}: .add-bar must stay hidden on Android (html.android .add-bar { display: none })`);
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });
  }
}
