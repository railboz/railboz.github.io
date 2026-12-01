// i18n completeness: a key that exists in one language only, or a placeholder
// ({n}, {d}, {t}) that differs between languages, is a silent UI regression the
// unit tests cannot see (they only exercise French and the English fallback).
//
// The four dictionaries live in i18n.js as a plain object literal. Rather than
// parsing JS with regexes, the real file is evaluated in the same dependency-free
// `vm` sandbox the unit tests use, then the four key sets are compared.
import { VARIANTS } from "../lib/paths.mjs";
import { isFile, lineAt, listFiles, readText, stripJsComments } from "../lib/source.mjs";
import { createSandbox, loadScripts } from "../fake-chrome.mjs";

const LANGS = ["fr", "en", "es", "de"];
const REFERENCE = "fr";

// "tasksCount": "{n} tâche(s) · {d} terminée(s)" -> ["d", "n"]
function placeholders(value) {
  return [...new Set([...String(value).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]))].sort();
}

function loadDictionaries(variant) {
  const rel = `${variant.dir}/i18n.js`;
  const sandbox = createSandbox();
  loadScripts(sandbox, [rel]);
  let strings;
  try {
    strings = sandbox.runJson("STRINGS");
  } catch (error) {
    throw new Error(`${rel}: could not read the STRINGS object literal: ${error.message}`);
  }
  for (const lang of LANGS) {
    if (!strings[lang] || typeof strings[lang] !== "object") {
      throw new Error(`${rel}: STRINGS.${lang} is missing`);
    }
  }
  return { rel, strings };
}

function htmlFiles(variant) {
  return [`${variant.dir}/popup.html`, `${variant.dir}/sidepanel.html`].filter(isFile);
}

// The attribute names come from i18n.js itself (applyStaticI18n's selectors), so
// adding a new data-i18n-* attribute there automatically widens this check.
function staticAttributes(i18nSource, rel) {
  const names = new Set();
  const re = /querySelectorAll\(\s*["']\[(data-[a-z0-9-]+)\]["']\s*\)/g;
  let match;
  while ((match = re.exec(i18nSource))) names.add(match[1]);
  if (!names.size) {
    throw new Error(`${rel}: no querySelectorAll("[data-...]") selector found; i18n.js was refactored and this check needs revisiting`);
  }
  return [...names].sort();
}

export function register(suite) {
  for (const variant of VARIANTS) {
    const { rel, strings } = loadDictionaries(variant);
    const referenceKeys = Object.keys(strings[REFERENCE]).sort();

    suite.test(`i18n[${variant.id}]: fr/en/es/de define exactly the same key set`, () => {
      const problems = [];
      if (!referenceKeys.length) problems.push(`${rel}: STRINGS.${REFERENCE} is empty`);
      for (const lang of LANGS) {
        if (lang === REFERENCE) continue;
        const keys = Object.keys(strings[lang]);
        const missing = referenceKeys.filter((key) => !Object.prototype.hasOwnProperty.call(strings[lang], key));
        const extra = keys.filter((key) => !Object.prototype.hasOwnProperty.call(strings[REFERENCE], key)).sort();
        for (const key of missing) problems.push(`${rel}: key "${key}" exists in ${REFERENCE} but not in ${lang}`);
        for (const key of extra) problems.push(`${rel}: key "${key}" exists in ${lang} but not in ${REFERENCE}`);
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`i18n[${variant.id}]: every static data-i18n* key in the HTML exists in all four languages`, () => {
      const i18nRel = `${variant.dir}/i18n.js`;
      const attributes = staticAttributes(readText(i18nRel), i18nRel);
      const files = htmlFiles(variant);
      if (!files.length) throw new Error(`${variant.dir}: no HTML page found`);
      const problems = [];
      let seen = 0;
      for (const file of files) {
        const text = readText(file);
        for (const attribute of attributes) {
          const re = new RegExp(`\\b${attribute}\\s*=\\s*"([^"]*)"`, "g");
          let match;
          while ((match = re.exec(text))) {
            seen++;
            const key = match[1];
            for (const lang of LANGS) {
              if (typeof strings[lang][key] !== "string") {
                problems.push(`${file}:${lineAt(text, match.index)}: ${attribute}="${key}" is missing from STRINGS.${lang}`);
              }
            }
          }
        }
      }
      if (!seen) throw new Error(`${variant.dir}: no ${attributes.join("/")} attribute found in the HTML; the extraction pattern is stale`);
      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`i18n[${variant.id}]: every t("…") key used in the JS exists in all four languages`, () => {
      const problems = [];
      const files = listFiles(variant.dir).filter((file) => file.endsWith(".js"));
      let seen = 0;
      for (const file of files) {
        const source = readText(file);
        const code = stripJsComments(source);
        const re = /\bt\s*\(\s*(["'])([^"'`\\]+)\1\s*\)/g;
        let match;
        while ((match = re.exec(code))) {
          seen++;
          const key = match[2];
          for (const lang of LANGS) {
            if (typeof strings[lang][key] !== "string") {
              problems.push(`${file}:${lineAt(code, match.index)}: t("${key}") is missing from STRINGS.${lang}`);
            }
          }
        }
      }
      if (!seen) throw new Error(`${variant.dir}: no t("…") literal found in the JS; the extraction pattern is stale`);
      if (problems.length) throw new Error(problems.join("\n"));
    });

    suite.test(`i18n[${variant.id}]: every key carries the same {placeholders} in all four languages`, () => {
      const problems = [];
      for (const key of referenceKeys) {
        const sets = LANGS.map((lang) => ({ lang, tokens: placeholders(strings[lang][key]) }));
        const expected = sets[0].tokens.join(",");
        for (const { lang, tokens } of sets.slice(1)) {
          if (tokens.join(",") !== expected) {
            problems.push(`${rel}: key "${key}" uses {${expected || "none"}} in ${LANGS[0]} but {${tokens.join(",") || "none"}} in ${lang}`);
          }
        }
        // An unused or unknown placeholder in the reference language is a typo.
        const declared = new Set(expected.split(",").filter(Boolean));
        for (const token of declared) {
          if (!/^[a-z][a-z0-9]*$/i.test(token)) problems.push(`${rel}: key "${key}" has a malformed placeholder {${token}}`);
        }
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });
  }
}
