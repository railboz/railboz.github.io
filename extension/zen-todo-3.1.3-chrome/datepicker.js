// Sélecteur de date intégré (le calendrier natif de Firefox s'ouvre derrière le popup).
const DP_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
const pad2 = (n) => String(n).padStart(2, "0");
// Création d'élément sans balisage HTML injecté : le texte passe par textContent, les icônes SVG (constantes du code) sont analysées puis clonées.
/* ---------- icônes SVG : markup explicite, jamais deviné depuis une chaîne (SEC-08) ----------
   Une icône de confiance se crée avec svgAsset() ; mk(tag, cls, task.text) n'affiche donc plus jamais
   du texte utilisateur comme du SVG. Les chaînes d'icônes encore passées par popup.js (constantes SVG.*)
   restent acceptées pour ne rien changer à l'affichage, mais uniquement après validation stricte :
   balises et attributs en liste blanche, donc aucun gestionnaire on*, <script>, <foreignObject> ni
   référence externe. Tout le reste retombe sur textContent. */
const SVG_NS = "http://www.w3.org/2000/svg";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const SVG_MARK = Symbol("zt-svg-asset");
const SVG_TAGS = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
const SVG_ATTRS = new Set([
  "viewBox", "width", "height", "x", "y", "rx", "ry", "cx", "cy", "r", "d", "points",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
  "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "stroke-opacity",
  "opacity", "transform", "clip-rule"
]);
const svgAssets = new WeakMap();   // asset -> modèle analysé (clés faibles : croissance impossible)
const svgCache = new Map();        // anciennes chaînes validées, bornées par SVG_CACHE_MAX
const SVG_CACHE_MAX = 32;

function svgAsset(markup) { return Object.freeze({ [SVG_MARK]: true, markup: String(markup) }); }
const DP_ICON_SVG = svgAsset(DP_ICON);

function svgAllowed(root) {
  for (const el of [root, ...root.querySelectorAll("*")]) {
    if (el.namespaceURI !== SVG_NS || !SVG_TAGS.has(el.localName)) return false;
    for (const at of Array.from(el.attributes)) {
      if (at.namespaceURI === XMLNS_NS) continue;   // déclaration de namespace, inoffensive
      if (!SVG_ATTRS.has(at.name)) return false;
    }
  }
  return true;
}
function svgParse(markup) {
  const src = markup.includes("xmlns=") ? markup : markup.replace("<svg", '<svg xmlns="' + SVG_NS + '"');
  const doc = new DOMParser().parseFromString(src, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.localName !== "svg" || root.namespaceURI !== SVG_NS || !svgAllowed(root)) return null;
  return document.importNode(root, true);
}
function svgNode(markup) {
  let tpl = svgAssets.get(markup);
  if (tpl === undefined) { tpl = svgParse(markup.markup); svgAssets.set(markup, tpl); }
  return tpl ? tpl.cloneNode(true) : null;
}
function svgLegacyNode(markup) {
  let tpl = svgCache.get(markup);
  if (tpl === undefined) {
    tpl = svgParse(markup);
    if (svgCache.size >= SVG_CACHE_MAX) svgCache.clear();   // aucune croissance non bornée
    svgCache.set(markup, tpl);
  }
  return tpl ? tpl.cloneNode(true) : null;
}
function mk(tag, cls, content) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (content != null && content !== "") {
    if (typeof content === "object" && content[SVG_MARK] === true) {
      // Icône de confiance refusée par la liste blanche : on n'affiche rien. Recopier le balisage
      // dans le texte afficherait « <svg …> » en clair au milieu de l'interface.
      const n = svgNode(content);
      if (n) e.appendChild(n);
    } else if (typeof content === "string" && content.startsWith("<svg")) {
      const n = svgLegacyNode(content);
      if (n) e.appendChild(n); else e.textContent = content;   // markup non conforme : jamais interprété
    } else e.textContent = content;
  }
  return e;
}
// L'année est complétée : sans le padStart, 999 produisait « 999-12-31 », refusé par ISO_DATE_RE
// et la date choisie disparaissait silencieusement à l'enregistrement.
function toIso(y, m, d) { return `${String(y).padStart(4, "0")}-${pad2(m + 1)}-${pad2(d)}`; }

/* ---------- registre partagé des pickers ---------- */
// Avant : chaque picker ajoutait 2 écouteurs à `document` (6 au total), retirés seulement si un
// événement ultérieur constatait que son nœud avait quitté le DOM. Désormais un seul jeu
// d'écouteurs pour tous les pickers ; les entrées déconnectées sont balayées à chaque événement.
const DP_PICKERS = new Set();
let dpBound = false;
let dpObserver = null;

function dpSweep() {
  for (const p of DP_PICKERS) if (!p.root.isConnected) DP_PICKERS.delete(p);
  if (DP_PICKERS.size === 0 && dpObserver) { dpObserver.disconnect(); dpObserver = null; }
}
// Un picker abandonné ne doit pas rester dans le registre (il retient tout le sous-arbre du
// formulaire d'édition). Les seuls événements `mousedown`/`dp-open` ne suffisent pas : la fermeture
// au clavier (Échap) puis le rendu qui remplace la ligne n'en déclenchent aucun. Un unique
// MutationObserver sur les insertions/retraits de nœuds couvre ce cas sans travail par image :
// son rappel se contente de vérifier `isConnected` sur les pickers vivants, et il est débranché
// dès que le registre est vide.
function dpObserve() {
  if (dpObserver || typeof MutationObserver !== "function" || !document.documentElement) return;
  dpObserver = new MutationObserver(() => dpSweep());
  dpObserver.observe(document.documentElement, { childList: true, subtree: true });
}
function trackPicker(root, isOpen, close) {
  const entry = { root, isOpen, close };
  DP_PICKERS.add(entry);
  dpObserve();
  if (!dpBound) {
    dpBound = true;
    document.addEventListener("mousedown", (e) => {
      dpSweep();
      for (const p of DP_PICKERS) if (p.isOpen() && !p.root.contains(e.target)) p.close();   // fermer au clic ailleurs
    });
    document.addEventListener("dp-open", (e) => {
      dpSweep();
      for (const p of DP_PICKERS) if (p.isOpen() && e.detail !== p.root) p.close();   // un seul picker ouvert
    });
  }
  return () => DP_PICKERS.delete(entry);   // retrait explicite possible
}

function formatDateField(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  const sp = dateSep();
  return dateOrder() === "dmy" ? `${d}${sp}${m}${sp}${y}` : `${m}${sp}${d}${sp}${y}`;
}
function parseDateField(str) {
  const g = str.replace(/\D/g, "");
  if (g.length !== 8) return null;
  const a = +g.slice(0, 2), b = +g.slice(2, 4), y = +g.slice(4, 8);
  const d = dateOrder() === "dmy" ? a : b, m = dateOrder() === "dmy" ? b : a;
  const dt = new Date(y, m - 1, d);
  if (y < 1900 || dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return toIso(y, m - 1, d);
}

// Masque de saisie de la date : mêmes champs 2/2/4 et même séparateur qu'avant, avec deux
// corrections. (1) La position du curseur est conservée : l'ancien code réécrivait input.value,
// ce qui renvoyait le curseur à la fin et empêchait de corriger un champ du milieu. (2) Un champ
// quitté par un séparateur est complété d'un zéro : « 1/2/2026 » donne « 01/02/2026 » au lieu de
// « 12/20/26 », refusé ensuite sans explication.
function maskDateValue(raw, previous, sp) {
  const W = [2, 2, 4];
  const text = String(raw == null ? "" : raw);
  const seps = (s) => (String(s == null ? "" : s).match(/[^0-9]+/g) || []).length;
  const typedSep = seps(text) > seps(previous);   // un séparateur vient d'être saisi
  const fields = [[], [], []];
  const boundary = [0, 0, 0];   // position brute où l'on passe au champ suivant
  let field = 0, reached = 0, digits = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch >= "0" && ch <= "9") {
      if (digits === 8) break;
      digits++;
      if (fields[field].length < W[field]) fields[field].push({ ch, at: i });
      else if (field < 2) { field++; boundary[field] = i; fields[field].push({ ch, at: i }); reached = field; }
    } else if (field < 2) {
      if (typedSep && fields[field].length === 1) fields[field].unshift({ ch: "0", at: fields[field][0].at });
      field++; boundary[field] = i; reached = field;
    }
  }
  let start = 0;   // séparateur saisi avant tout chiffre : le champ vide de tête est ignoré
  while (start < reached && fields[start].length === 0) start++;
  const chars = [];
  for (let f = start; f <= reached; f++) {
    if (f > start) chars.push({ ch: sp, at: boundary[f] });
    for (const c of fields[f]) chars.push(c);
  }
  return {
    value: chars.map((c) => c.ch).join(""),
    // Index de sortie correspondant à l'index brut `index` : on s'arrête avant le premier
    // caractère produit après cette position. Le zéro ajouté et le séparateur sont ancrés à la
    // position qui les a fait apparaître, donc le curseur ne saute pas.
    at(index) {
      let i = 0;
      while (i < chars.length && chars[i].at < index) i++;
      return i;
    }
  };
}

function createDatePicker(initialIso) {
  let value = initialIso || null;
  let vy, vm, open = false;
  let masked = "";   // dernière valeur écrite par le masque (détecte un séparateur saisi)

  const root = mk("div", "dp");
  const field = mk("div", "dp-field");
  const input = mk("input"); input.type = "text"; input.inputMode = "numeric"; input.maxLength = 10; input.autocomplete = "off";
  const btn = mk("button", "dp-btn", DP_ICON_SVG); btn.type = "button";
  const err = mk("span", "dp-err"); err.hidden = true; err.setAttribute("role", "alert");
  field.append(input, btn, err);
  const clearErr = () => { err.hidden = true; };
  const setErr = (msg) => { err.textContent = msg; err.hidden = false; };
  const pop = mk("div", "dp-pop"); pop.hidden = true;
  root.append(field, pop);

  // Squelette construit une seule fois : changer de mois ne remplace que le titre et la grille,
  // donc le bouton ‹ / › qui a le focus reste dans le document.
  const head = mk("div", "dp-head");
  const prev = mk("button", "dp-nav", "‹"); prev.type = "button";
  const next = mk("button", "dp-nav", "›"); next.type = "button";
  const title = mk("span", "dp-title");
  const grid = mk("div", "dp-grid");
  const foot = mk("div", "dp-foot");
  const bt = mk("button", "dp-link"); bt.type = "button";
  const bc = mk("button", "dp-link"); bc.type = "button";
  head.append(prev, title, next);
  foot.append(bc, bt);
  pop.append(head, grid, foot);

  const todayIso = () => { const n = new Date(); return toIso(n.getFullYear(), n.getMonth(), n.getDate()); };

  function refresh() {
    input.value = formatDateField(value);
    masked = input.value;
    input.placeholder = t("datePlaceholder");
    input.setAttribute("aria-label", t("datePlaceholder"));
    btn.title = t("openCalendar"); btn.setAttribute("aria-label", btn.title);
    field.classList.remove("invalid");
    input.removeAttribute("aria-invalid");
    clearErr();
    if (open) draw();
  }
  function setOpen(v) {
    open = v; pop.hidden = !v;
    if (v) { document.dispatchEvent(new CustomEvent("dp-open", { detail: root })); const b = value ? value.split("-") : null; const n = new Date();
      vy = b ? +b[0] : n.getFullYear(); vm = b ? +b[1] - 1 : n.getMonth(); draw(); }
    else focusOpener();   // fermeture : le focus ne doit pas rester sur un bouton masqué
  }
  function pick(iso) { value = iso; input.value = formatDateField(iso); masked = input.value; field.classList.remove("invalid"); input.removeAttribute("aria-invalid"); clearErr(); setOpen(false); }
  // Panneau fermé, un focus laissé à l'intérieur (choix au clavier, Échap) retomberait sur le
  // document : on le rend au bouton d'ouverture, qui reste visible.
  function focusOpener() {
    const a = document.activeElement;
    if (a && pop.contains(a)) btn.focus();
  }

  function shiftMonth(delta) {
    vm += delta;
    if (vm < 0) { vm = 11; vy--; }
    if (vm > 11) { vm = 0; vy++; }
    if (vy < 1900) { vy = 1900; vm = 0; }   // même borne que la saisie : aucune année < 1900 sélectionnable
    draw();
  }
  prev.onclick = () => shiftMonth(-1);
  next.onclick = () => shiftMonth(1);

  function draw() {
    prev.title = t("prevMonth"); next.title = t("nextMonth");
    bt.textContent = t("today"); bc.textContent = t("clearDate");
    title.textContent = new Date(vy, vm, 1).toLocaleDateString(locale(), { month: "long", year: "numeric" });
    grid.replaceChildren();
    const ws = LANG === "en" ? 0 : 1;
    for (let i = 0; i < 7; i++) {
      const w = mk("span", "dp-wd");
      w.textContent = new Date(2024, 0, 7 + ((ws + i) % 7)).toLocaleDateString(locale(), { weekday: "narrow" });
      grid.appendChild(w);
    }
    const offset = (new Date(vy, vm, 1).getDay() - ws + 7) % 7;
    for (let i = 0; i < offset; i++) grid.appendChild(mk("span"));
    const today = todayIso();
    for (let d = 1; d <= new Date(vy, vm + 1, 0).getDate(); d++) {
      const iso = toIso(vy, vm, d);
      const b = mk("button", "dp-day" + (iso === value ? " sel" : "") + (iso === today ? " today" : ""));
      b.type = "button"; b.textContent = d; b.onclick = () => pick(iso);
      grid.appendChild(b);
    }
  }
  bt.onclick = () => pick(todayIso());
  bc.onclick = () => pick(null);

  input.addEventListener("input", () => {
    const raw = input.value;
    const caret = typeof input.selectionStart === "number" ? input.selectionStart : raw.length;
    const caretEnd = typeof input.selectionEnd === "number" ? input.selectionEnd : caret;
    const out = maskDateValue(raw, masked, dateSep());
    if (out.value !== raw) input.value = out.value;
    masked = out.value;
    if (typeof input.setSelectionRange === "function") input.setSelectionRange(out.at(caret), out.at(caretEnd));
    value = parseDateField(out.value);
    field.classList.remove("invalid");
    input.removeAttribute("aria-invalid");
    clearErr();
    if (open && value) { const p = value.split("-"); vy = +p[0]; vm = +p[1] - 1; draw(); }
  });
  input.addEventListener("blur", () => { if (input.value && value === null) { field.classList.add("invalid"); input.setAttribute("aria-invalid", "true"); setErr(t("invalidDate")); } });
  btn.addEventListener("click", () => setOpen(!open));
  root.addEventListener("keydown", (e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } });
  trackPicker(root, () => open, () => setOpen(false));

  refresh();
  return {
    root, refresh,
    get: () => value,
    invalid: () => input.value.trim() !== "" && value === null,
    markInvalid: () => { field.classList.add("invalid"); input.setAttribute("aria-invalid", "true"); setErr(t("invalidDate")); input.focus(); },
    set: (iso) => { value = iso || null; refresh(); }
  };
}


// Sélecteur d'heure intégré (24 h) : le sélecteur natif s'ouvrirait sous le popup.
const TP_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const TP_ICON_SVG = svgAsset(TP_ICON);

function parseTimeField(str) {
  const g = str.replace(/\D/g, "");
  if (g.length !== 4) return null;
  const h = +g.slice(0, 2), m = +g.slice(2, 4);
  return h < 24 && m < 60 ? `${pad2(h)}:${pad2(m)}` : null;
}

function createTimePicker(initial) {
  let value = initial || "09:00";
  let open = false;
  const root = mk("div", "dp");
  const field = mk("div", "dp-field tp");
  const input = mk("input"); input.type = "text"; input.inputMode = "numeric"; input.maxLength = 5; input.autocomplete = "off";
  const btn = mk("button", "dp-btn", TP_ICON_SVG); btn.type = "button";
  const err = mk("span", "dp-err"); err.hidden = true; err.setAttribute("role", "alert");
  field.append(input, btn, err);
  const clearErr = () => { err.hidden = true; };
  const setErr = (msg) => { err.textContent = msg; err.hidden = false; };
  const pop = mk("div", "dp-pop"); pop.hidden = true;
  root.append(field, pop);

  function refresh() {
    input.value = value || "";
    input.placeholder = "hh:mm";
    input.setAttribute("aria-label", t("timeLabel"));
    btn.title = t("timeLabel"); btn.setAttribute("aria-label", btn.title);
    field.classList.remove("invalid");
    input.removeAttribute("aria-invalid");
    clearErr();
    if (open) draw();
  }
  function setOpen(v) {
    open = v; pop.hidden = !v;
    if (v) { document.dispatchEvent(new CustomEvent("dp-open", { detail: root })); draw(); }
    else focusOpener();   // fermeture : le focus ne doit pas rester sur un bouton masqué
  }
  function setValue(h, m) { value = `${pad2(h)}:${pad2(m)}`; input.value = value; field.classList.remove("invalid"); input.removeAttribute("aria-invalid"); clearErr(); }
  // Même règle que le calendrier : le choix des minutes ferme le panneau, le focus revient à l'ouvreur.
  function focusOpener() {
    const a = document.activeElement;
    if (a && pop.contains(a)) btn.focus();
  }

  function draw() {
    pop.replaceChildren();
    const [ch, cm] = (value || "09:00").split(":").map(Number);
    const hl = mk("div", "tp-title"); hl.textContent = t("hourLabel");
    const hg = mk("div", "tp-grid");
    for (let h = 0; h < 24; h++) {
      const b = mk("button", "dp-day" + (value && h === ch ? " sel" : "")); b.type = "button"; b.textContent = pad2(h);
      b.onclick = () => {
        setValue(h, value ? cm : 0); draw();
        // draw() a reconstruit la grille : le bouton activé est détaché, on rend le focus à l'heure choisie.
        const selBtn = pop.querySelector(".tp-grid .dp-day.sel");
        if (selBtn) { try { selBtn.focus(); } catch (err) {} }
      };
      hg.appendChild(b);
    }
    const ml = mk("div", "tp-title"); ml.textContent = t("minuteLabel");
    const mg = mk("div", "tp-grid");
    for (let m = 0; m < 60; m += 5) {
      const b = mk("button", "dp-day" + (value && m === cm ? " sel" : "")); b.type = "button"; b.textContent = pad2(m);
      b.onclick = () => { setValue(value ? ch : 9, m); setOpen(false); };
      mg.appendChild(b);
    }
    pop.append(hl, hg, ml, mg);
  }

  input.addEventListener("input", () => {
    const g = input.value.replace(/\D/g, "").slice(0, 4);
    input.value = g.slice(0, 2) + (g.length > 2 ? ":" + g.slice(2) : "");
    value = parseTimeField(input.value);
    field.classList.remove("invalid");
    input.removeAttribute("aria-invalid");
    clearErr();
    if (open) draw();
  });
  input.addEventListener("blur", () => { if (!input.value.trim() || value === null) { field.classList.add("invalid"); input.setAttribute("aria-invalid", "true"); setErr(t("invalidTime")); } });
  btn.addEventListener("click", () => setOpen(!open));
  root.addEventListener("keydown", (e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } });
  trackPicker(root, () => open, () => setOpen(false));

  refresh();
  return {
    root, refresh,
    get: () => value || "09:00",
    invalid: () => input.value.trim() === "" || value === null,   // champ vide = invalide (plus de 09:00 silencieux)
    markInvalid: () => { field.classList.add("invalid"); input.setAttribute("aria-invalid", "true"); setErr(t("invalidTime")); input.focus(); }
  };
}


// Bouton de répétition (icône infini) + petit menu intégré.
const RP_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16c5 0 7-8 12-8a4 4 0 0 1 0 8c-5 0-7-8-12-8a4 4 0 1 0 0 8"/></svg>';
const RP_ICON_SVG = svgAsset(RP_ICON);
const RP_VALUES = ["none", "daily", "weekly", "monthly"];

function createRepeatPicker(initial) {
  let value = RP_VALUES.includes(initial) ? initial : "none";
  let open = false;
  const root = mk("div", "dp");
  const btn = mk("button", "rp-btn", RP_ICON_SVG); btn.type = "button";
  const pop = mk("div", "dp-pop rp-pop"); pop.hidden = true;
  root.append(btn, pop);

  function refresh() {
    const on = value !== "none";
    const label = t("repeatLabel") + (on ? " : " + t("repeat_" + value) : "");
    btn.dataset.tip = label; btn.setAttribute("aria-label", label);
    btn.classList.toggle("on", on);
    if (open) draw();
  }
  function setOpen(v) {
    open = v; pop.hidden = !v;
    if (v) { document.dispatchEvent(new CustomEvent("dp-open", { detail: root })); draw(); }
    else focusOpener();   // fermeture : le focus ne doit pas rester sur un bouton masqué
  }
  // Même règle : après un choix (clavier ou Échap), le focus revient au bouton d'ouverture.
  function focusOpener() {
    const a = document.activeElement;
    if (a && pop.contains(a)) btn.focus();
  }
  function draw() {
    pop.replaceChildren();
    RP_VALUES.forEach(v => {
      const b = mk("button", "rp-opt" + (v === value ? " sel" : "")); b.type = "button";
      const l = mk("span"); l.textContent = t("repeat_" + v);
      b.appendChild(l);
      if (v === value) b.appendChild(mk("span", "", "✓"));
      b.onclick = () => { value = v; setOpen(false); refresh(); };
      pop.appendChild(b);
    });
  }
  btn.addEventListener("click", () => setOpen(!open));
  root.addEventListener("keydown", (e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } });
  trackPicker(root, () => open, () => setOpen(false));

  refresh();
  return { root, refresh, get: () => value, set: (v) => { value = RP_VALUES.includes(v) ? v : "none"; refresh(); } };
}
