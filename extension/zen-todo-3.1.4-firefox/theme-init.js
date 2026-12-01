// Applique le thème mémorisé avant le premier affichage (évite le clignotement).
(function () {
  const root = document.documentElement;
  // Si localStorage est inaccessible (navigation privée), l'attribut n'est pas posé : le défaut CSS s'applique, comme avant.
  try {
    const th = localStorage.getItem("zt-theme") === "light" ? "light" : "dark";
    if (root.getAttribute("data-theme") !== th) root.setAttribute("data-theme", th);
  } catch (e) {}
  // Taille du texte : appliquée avant le premier rendu pour éviter un saut de mise en page.
  try {
    const ts = localStorage.getItem("zt-textsize");
    const size = (ts === "small" || ts === "large") ? ts : "normal";
    if (root.getAttribute("data-textsize") !== size) root.setAttribute("data-textsize", size);
  } catch (e) {}
  // Android : le popup s'ouvre en superposition plein écran (Firefox Android n'a ni sidebar ni raccourcis clavier).
  try { if (/Android/i.test(navigator.userAgent) && !root.classList.contains("android")) root.classList.add("android"); } catch (e) {}
  try {
    // Panneau latéral Chrome/Opera : paramètre `view=sidebar` exactement. L'ancien
    // `location.search.indexOf("view=sidebar")` acceptait aussi `?xview=sidebar`,
    // `?view=sidebarX` et `?ref=view%3Dsidebar`, et posait la mise en page pleine hauteur
    // dans une simple popup de barre d'outils.
    if (new URLSearchParams(location.search).get("view") === "sidebar") {
      if (!root.classList.contains("is-sidebar")) root.classList.add("is-sidebar");
    } else if (typeof browser !== "undefined") {
      // Firefox : le panneau latéral charge popup.html sans paramètre, et `getViews({type:"sidebar"})`
      // n'existe que dans ce navigateur. Ailleurs (Chrome/Opera) le filtre `sidebar` est inconnu et
      // l'appel levait à chaque ouverture : on ne le tente plus.
      const ext = browser && browser.extension;
      if (ext && typeof ext.getViews === "function" && ext.getViews({ type: "sidebar" }).includes(window)) {
        if (!root.classList.contains("is-sidebar")) root.classList.add("is-sidebar");
      }
    }
  } catch (e) {}
})();
