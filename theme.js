// Dark mode. Loaded in <head> before the page is drawn, so a dark page never flashes light first.
// Used by the site (index.html) and the static pages (bot/build_pages.mjs). Light unless the reader picks dark.
(function () {
  "use strict";
  var root = document.documentElement, KEY = "ce_theme";
  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function apply(theme) {
    var dark = theme === "dark";
    if (dark) root.setAttribute("data-theme", "dark"); else root.removeAttribute("data-theme");
    var meta = document.querySelector("meta[name=theme-color]");
    if (meta) meta.content = dark ? "#1b1612" : "#f3ecdc";
  }
  apply(saved());
  document.addEventListener("click", function (e) {
    if (!e.target.closest || !e.target.closest("[data-theme-toggle]")) return;
    var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try { localStorage.setItem(KEY, next); } catch (err) { /* storage blocked: applies to this page only */ }
    apply(next);
  });
  // Changed in another tab
  window.addEventListener("storage", function (e) { if (e.key === KEY) apply(e.newValue); });
})();
