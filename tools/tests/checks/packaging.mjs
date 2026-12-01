// Packaging contract: what extension/make-zips.ps1 puts in each submission zip.
//
// Nothing used to check packaging, so a zip could be built from the wrong folder,
// from the wrong version, or with a development file (sync-code.ps1, SYNC.md,
// the internal *.md notes) shipped to the stores, and the suite stayed green.
//
// No zip is built here (that would need a zip dependency): the declared rules in
// make-zips.ps1 are read and applied to the folder contents, which is exactly the
// list the script would write.
import { VARIANTS } from "../lib/paths.mjs";
import { listFiles, readText } from "../lib/source.mjs";

const SCRIPT = "extension/make-zips.ps1";

// The 15 entries each zip has always carried, by variant. Kept next to the rules
// so that a file added to (or removed from) a package is a visible diff here.
const HARNESS_BASELINE = {
  chrome: new Set([
    "background.js", "datepicker.js", "i18n.js", "icons/icon-48.png", "icons/icon-96.png",
    "manifest.json", "popup.css", "popup.html", "popup.js", "sidepanel.html", "sync.js",
    "theme.css", "theme-init.js", "theme-modern.css", "util.js",
  ]),
  firefox: new Set([
    "SECURITY.md", "background.js", "datepicker.js", "i18n.js", "icons/icon-48.png",
    "icons/icon-96.png", "manifest.json", "popup.css", "popup.html", "popup.js", "sync.js",
    "theme.css", "theme-init.js", "theme-modern.css", "util.js",
  ]),
};

// PowerShell -like wildcards: "*" matches any sequence (path separators included,
// exactly like the script's `$rel -like $ex`), "?" one character.
function likeToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, "[\\s\\S]*").replace(/\?/g, ".")}$`);
}

// $root is $PSScriptRoot, i.e. the directory holding make-zips.ps1.
function parseTargets(text, scriptDir) {
  const targets = [];
  const block = /dir\s*=\s*Join-Path\s+\$root\s+"([^"]+)"[\s\S]*?zip\s*=\s*Join-Path\s+\$root\s+"([^"]+)"[\s\S]*?exclude\s*=\s*@\(([^)]*)\)/g;
  let match;
  while ((match = block.exec(text))) {
    const excludes = [...match[3].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
    targets.push({ dir: `${scriptDir}/${match[1]}`, zip: `${scriptDir}/${match[2]}`, excludes });
  }
  return targets;
}

// Zip version: either pinned literally in `param([string]$Version = "x.y.z")`, or
// single-sourced from the Firefox manifest when the default is empty (the script then
// reads it at run time). Both forms are accepted; an empty default only passes when the
// script really resolves the version from the manifest it packages.
function parseDefaultVersion(text, rel) {
  const match = /param\s*\(\s*\[string\]\s*\$Version\s*=\s*"([^"]*)"\s*\)/.exec(text);
  if (!match) throw new Error(`${rel}: cannot find "param([string]$Version = \"...\")"; the check needs the declared zip version`);
  const declared = match[1];
  const sourceManifest = VARIANTS.find((variant) => variant.id === "firefox").dir.split("/").pop() + "/manifest.json";
  if (!declared) {
    if (!text.includes(sourceManifest)) {
      throw new Error(`${rel}: param($Version = "") but the script never reads ${sourceManifest}; the zip version would be undefined`);
    }
    return { version: JSON.parse(readText(`${VARIANTS.find((variant) => variant.id === "firefox").dir}/manifest.json`)).version, declared: false, source: sourceManifest };
  }
  return { version: declared, declared: true, source: `param($Version = "${declared}")` };
}

// Files of `target.dir` that the script would write, relative to that folder.
function expectedEntries(target) {
  const prefix = `${target.dir}/`;
  const rules = target.excludes.map(likeToRegExp);
  const all = listFiles(target.dir).map((rel) => rel.startsWith(prefix) ? rel.slice(prefix.length) : rel);
  return {
    all,
    kept: all.filter((rel) => !rules.some((rule) => rule.test(rel))),
    dropped: all.filter((rel) => rules.some((rule) => rule.test(rel))),
  };
}

export function register(suite) {
  const rel = SCRIPT;
  let text;
  try {
    text = readText(rel);
  } catch {
    throw new Error(`${rel}: missing; packaging rules cannot be verified`);
  }
  const scriptDir = rel.split("/").slice(0, -1).join("/");
  const targets = parseTargets(text, scriptDir);
  const { version, declared, source } = parseDefaultVersion(text, rel);

  suite.test("packaging: make-zips.ps1 builds exactly the two packaged variants", () => {
    const problems = [];
    if (targets.length !== VARIANTS.length) {
      problems.push(`${rel}: ${targets.length} build target(s) declared, expected ${VARIANTS.length} (${VARIANTS.map((v) => v.id).join(", ")})`);
    }
    const declared = new Set(targets.map((target) => target.dir));
    for (const variant of VARIANTS) {
      if (!declared.has(variant.dir)) {
        problems.push(`${rel}: no build target for ${variant.dir} (a zip would be built from the wrong folder)`);
        continue;
      }
      const target = targets.find((entry) => entry.dir === variant.dir);
      // The zip is written next to the script ($root), named from the variant id.
      const expectedZip = `${scriptDir}/zen-todo-${version}-${variant.id}.zip`;
      // The script interpolates "$Version": resolve it before comparing.
      const declaredZip = target.zip.replace("$Version", version);
      if (declaredZip !== expectedZip) {
        problems.push(`${rel}: zip for ${variant.id} must be "${expectedZip}" (found "${declaredZip}")`);
      }
      if (!target.excludes.length) {
        problems.push(`${rel}: the ${variant.id} target declares no exclusion; development files would ship`);
      }
    }
    for (const target of targets) {
      if (!VARIANTS.some((variant) => variant.dir === target.dir)) {
        problems.push(`${rel}: unexpected build target "${target.dir}"`);
      }
    }
    if (problems.length) throw new Error(problems.join("\n"));
  });

  suite.test(`packaging: the declared zip version "${version}" is the packaged manifest version`, () => {
    const problems = [];
    const versions = VARIANTS.map((variant) => {
      const manifestRel = `${variant.dir}/manifest.json`;
      const json = JSON.parse(readText(manifestRel));
      return { variant, manifestRel, version: json.version };
    });
    for (const entry of versions) {
      if (entry.version !== version) {
        problems.push(`${rel}: ${source} but ${entry.manifestRel} ships version "${entry.version}"; the zip name and its manifest would disagree`);
      }
    }
    if (new Set(versions.map((entry) => entry.version)).size > 1) {
      problems.push(`${rel}: the two variants declare different manifest versions (${versions.map((entry) => `${entry.variant.id}=${entry.version}`).join(", ")})`);
    }
    if (problems.length) throw new Error(problems.join("\n"));
  });

  for (const variant of VARIANTS) {
    const target = targets.find((entry) => entry.dir === variant.dir);
    if (!target) continue;

    suite.test(`packaging[${variant.id}]: the zip holds exactly 15 files, manifest.json at the root`, () => {
      const { kept, dropped } = expectedEntries(target);
      const problems = [];
      const baseline = HARNESS_BASELINE[variant.id];
      if (kept.length !== 15) {
        const added = kept.filter((rel) => !baseline.has(rel));
        const removed = [...baseline].filter((rel) => !kept.includes(rel));
        problems.push(`${target.dir}: the package would contain ${kept.length} files, expected 15 (declared rules: exclude ${target.excludes.map((ex) => `"${ex}"`).join(", ")})`
          + (added.length ? `; added: ${added.join(", ")}` : "")
          + (removed.length ? `; removed: ${removed.join(", ")}` : ""));
      }
      if (!kept.includes("manifest.json")) {
        problems.push(`${target.dir}: manifest.json must be at the root of the zip`);
      }
      // Store submissions must not carry development-only files.
      if (variant.id === "chrome" && kept.some((rel) => rel.endsWith(".md"))) {
        problems.push(`${target.dir}: the chrome package must not contain any .md file (found ${kept.filter((rel) => rel.endsWith(".md")).join(", ")})`);
      }
      for (const devFile of ["sync-code.ps1", "SYNC.md"]) {
        if (kept.includes(devFile)) {
          problems.push(`${target.dir}: development file "${devFile}" would be packaged`);
        }
      }
      // Positive control: the exclusion is selective, not "everything is dropped".
      for (const required of ["popup.html", "popup.js", "i18n.js", "background.js"]) {
        if (!kept.includes(required)) problems.push(`${target.dir}: runtime file "${required}" would be missing from the package`);
      }
      // The rules must actually be doing something, otherwise the assertions above
      // are satisfied by an empty (or absurd) exclusion list.
      if (!dropped.length) {
        problems.push(`${target.dir}: no file matches the declared exclusions (${target.excludes.join(", ")}); the rules are stale`);
      }
      if (problems.length) throw new Error(problems.join("\n"));
    });
  }
}
