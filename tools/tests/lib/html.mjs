// Dependency-free HTML *tokeniser* (not a parser): enough structure to check the
// DOM contract of the shipped pages (ids, parent/child, attributes) without
// pulling a parser into the harness.
//
// The important property is that it is quote-aware: a ">" inside an attribute
// value ("a > b") or an "onclick=" inside a comment never creates a false
// boundary. Every index stays in the original text, so callers can report
// file:line with `lineAt` on the source they passed in.

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

// Elements whose content is text: a "<" inside them is not markup.
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);

const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

const START_TAG = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/;

// Parse the attributes of one tag starting at `from` (just after the name) until
// the closing ">". Returns { attributes, end, selfClosing, closed, problems }.
function scanAttributes(source, from) {
  const attributes = [];
  const problems = [];
  let i = from;
  let selfClosing = false;

  while (i < source.length) {
    const c = source[i];
    if (isSpace(c)) { i++; continue; }
    if (c === "/") {
      // Only a "/" directly before ">" means self-closing; elsewhere it is junk.
      let k = i + 1;
      while (k < source.length && isSpace(source[k])) k++;
      if (source[k] === ">") selfClosing = true;
      i++;
      continue;
    }
    if (c === ">") return { attributes, end: i + 1, selfClosing, closed: true, problems };
    if (c === "<") {
      problems.push({ index: i, message: "unterminated tag: \"<\" before \">\"" });
      return { attributes, end: i, selfClosing, closed: false, problems };
    }
    if (c === '"' || c === "'") {
      problems.push({ index: i, message: `stray ${c} inside a start tag` });
      i++;
      continue;
    }

    const nameMatch = /^[^\s"'>/=]+/.exec(source.slice(i));
    if (!nameMatch) { i++; continue; }
    const name = nameMatch[0];
    const nameIndex = i;
    i += name.length;

    let k = i;
    while (k < source.length && isSpace(source[k])) k++;
    if (source[k] !== "=") {
      attributes.push({ name, value: null, nameIndex, valueIndex: null });
      i = k;
      continue;
    }
    k++;
    while (k < source.length && isSpace(source[k])) k++;
    if (k >= source.length) {
      problems.push({ index: nameIndex, message: `attribute "${name}" has no value` });
      return { attributes, end: k, selfClosing, closed: false, problems };
    }

    const quote = source[k];
    if (quote === '"' || quote === "'") {
      const end = source.indexOf(quote, k + 1);
      if (end === -1) {
        problems.push({ index: k, message: `attribute "${name}" has an unterminated value` });
        return { attributes, end: source.length, selfClosing, closed: false, problems };
      }
      attributes.push({ name, value: source.slice(k + 1, end), nameIndex, valueIndex: k + 1 });
      i = end + 1;
      continue;
    }
    const bare = /^[^\s>]*/.exec(source.slice(k))[0];
    attributes.push({ name, value: bare, nameIndex, valueIndex: k });
    i = k + bare.length;
  }
  return { attributes, end: source.length, selfClosing, closed: false, problems };
}

// -> { tags: [{name, closing, attributes, start, end, selfClosing}], problems }
export function tokenizeHtml(source) {
  const tags = [];
  const problems = [];
  let i = 0;

  while (i < source.length) {
    const start = source.indexOf("<", i);
    if (start === -1) break;

    if (source.startsWith("<!--", start)) {
      const end = source.indexOf("-->", start + 4);
      if (end === -1) { problems.push({ index: start, message: "unterminated HTML comment" }); break; }
      i = end + 3;
      continue;
    }
    if (source.startsWith("<!", start) || source.startsWith("<?", start)) {
      const end = source.indexOf(">", start + 2);
      if (end === -1) { problems.push({ index: start, message: "unterminated doctype/processing instruction" }); break; }
      i = end + 1;
      continue;
    }

    const head = START_TAG.exec(source.slice(start, start + 256));
    if (!head) { i = start + 1; continue; }

    const name = head[2].toLowerCase();
    const closing = head[1] === "/";
    const scan = scanAttributes(source, start + head[0].length);
    for (const problem of scan.problems) problems.push({ ...problem, index: start + problem.index });

    if (!closing) {
      tags.push({
        name,
        closing: false,
        attributes: scan.attributes,
        start,
        end: scan.end,
        selfClosing: scan.selfClosing,
      });
    } else {
      // Attributes on a closing tag are nonsense, but keep the tag so the tree
      // can pop and report it.
      tags.push({ name, closing: true, attributes: [], start, end: scan.end, selfClosing: false });
    }
    i = scan.end;

    if (!closing && RAW_TEXT_ELEMENTS.has(name) && !scan.selfClosing) {
      const close = source.toLowerCase().indexOf(`</${name}`, i);
      if (close === -1) { problems.push({ index: start, message: `<${name}> is never closed` }); break; }
      i = close;
    }
  }

  return { tags, problems };
}

export function attribute(node, name) {
  const wanted = name.toLowerCase();
  return node.attributes.find((entry) => entry.name.toLowerCase() === wanted) || null;
}

export function attributeValue(node, name) {
  const found = attribute(node, name);
  return found ? found.value : null;
}

export function hasAttribute(node, name) {
  return attribute(node, name) !== null;
}

// Build a light tree: every node knows its parent and its children. Malformed
// nesting is tolerated (closing tags pop to the nearest matching ancestor) and
// reported in `problems` so a check can surface it.
export function buildTree(tags) {
  const root = { name: "#document", attributes: [], children: [], parent: null, start: 0, end: 0 };
  const problems = [];
  let current = root;

  for (const tag of tags) {
    if (tag.closing) {
      let probe = current;
      while (probe !== root && probe.name !== tag.name) probe = probe.parent;
      if (probe === root) {
        problems.push({ index: tag.start, message: `unexpected closing tag </${tag.name}>` });
        continue;
      }
      current = probe.parent;
      continue;
    }

    const node = { ...tag, children: [], parent: current };
    current.children.push(node);
    if (!tag.selfClosing && !VOID_ELEMENTS.has(tag.name)) current = node;
  }

  if (current !== root) {
    problems.push({ index: current.start, message: `<${current.name}> is never closed` });
  }
  return { root, problems };
}

export function walk(node, visit) {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

export function findById(root, id) {
  const found = [];
  walk(root, (node) => {
    if (node === root) return;
    if (attributeValue(node, "id") === id) found.push(node);
  });
  return found;
}

export function descendants(node) {
  const out = [];
  walk(node, (child) => { if (child !== node) out.push(child); });
  return out;
}

// Raw attribute scan: every `name="value"` in a start tag, quote-aware because the
// tokeniser already handled the quoting for us.
export function tagsWithAttribute(tree, name) {
  const out = [];
  walk(tree.root, (node) => {
    if (node === tree.root) return;
    if (hasAttribute(node, name)) out.push(node);
  });
  return out;
}
