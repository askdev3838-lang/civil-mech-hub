/* global supabase, marked, DOMPurify */
"use strict";

const CONFIG = window.CONFIG;
const app = document.getElementById("app");
const MAX_FILE_MB = 10;       // keep in step with supabase/003_storage_limits.sql
const IMAGE_MAX_SIDE = 2000;  // photos are resized to at most this many pixels wide/high before upload
const PAGE_SIZE = 12;
const STREAMS = ["Civil Engineering", "Mechanical Engineering"];
const SPECIALIZATIONS = {
  civil: [
    "Structural Engineering", "Geotechnical Engineering", "Transportation Engineering", "Environmental Engineering",
    "Water Resources Engineering", "Construction Management", "Surveying & Geomatics", "Concrete & Building Materials",
    "Earthquake Engineering", "Coastal & Ocean Engineering", "Urban Planning & Infrastructure",
  ],
  mechanical: [
    "Thermal Engineering", "Design Engineering", "Manufacturing & Production", "Automobile Engineering",
    "Mechatronics & Robotics", "Fluid Mechanics & Hydraulics", "HVAC & Refrigeration", "Industrial Engineering",
    "Energy & Power Plants", "CAD / CAM / CAE", "Materials & Metallurgy",
  ],
};
const streamCat = (s) => (s === "Mechanical Engineering" ? "mechanical" : "civil");
const specOptions = (cat, selected) =>
  `<option value="">General / not specific</option>` +
  SPECIALIZATIONS[cat].map((s) => `<option ${s === selected ? "selected" : ""}>${esc(s)}</option>`).join("");

if (!CONFIG || CONFIG.SUPABASE_URL.includes("YOUR-")) {
  app.innerHTML = `<div class="empty"><h2>Setup needed</h2>
    <p>Open <code>config.js</code> and add your Supabase URL and publishable key (see README.md).</p></div>`;
  throw new Error("config.js not filled in");
}

const sb = supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
const state = { session: null, me: null };

const DEFAULT_TITLE = document.title; // set in index.html, written for search engines
document.getElementById("site-name").textContent = CONFIG.SITE_NAME;

// ------------------------------------------------------------------ helpers
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");
const catLabel = (c) => (c === "civil" ? "Civil" : "Mechanical");
const md = (text) => DOMPurify.sanitize(marked.parse(text || ""));
const qs = () => new URLSearchParams(location.hash.split("?")[1] || "");
const isAdmin = () => state.me?.role === "admin";

function safeUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === "http:" || x.protocol === "https:" ? x.href : null;
  } catch {
    return null;
  }
}

function view(html) {
  app.innerHTML = html;
  // Soft fade-in on every page change (skipped for people who prefer reduced motion, see styles.css)
  app.classList.remove("fade-in");
  void app.offsetWidth;
  app.classList.add("fade-in");
  window.scrollTo(0, 0);
}

let netDown = false; // the browser says it's online, but nothing answers (see checkNet)
const online = () => navigator.onLine && !netDown;
let savedReady = Promise.resolve(); // resolves when the saved list is loaded
let toastTimer;
function toast(msg, kind = "") {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), 4000);
}

// Shrink large photos before upload: saves storage, bandwidth and page load time.
// Keeps the original when it can't be shrunk (GIF animations, SVG drawings, or already small files).
async function shrinkImage(file) {
  if (!/^image\/(jpeg|png|webp|bmp)$/.test(file.type) || file.size < 300 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (file.type !== "image/png") { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h); } // JPEG has no transparency
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    // PNGs (often diagrams with transparency) stay PNG unless WebP is much smaller; photos become WebP
    const blob = await new Promise((res) => canvas.toBlob(res, "image/webp", 0.85));
    if (!blob || blob.type !== "image/webp" || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".webp", { type: "image/webp" });
  } catch {
    return file;
  }
}

// Bot check on sign-in, sign-up and password reset (Cloudflare Turnstile, free).
// Off until CONFIG.TURNSTILE_SITE_KEY is set. Supabase checks the token on its side once CAPTCHA is turned on there.
const CAPTCHA_ON = !!CONFIG.TURNSTILE_SITE_KEY;
let turnstileLoading = null;
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  return (turnstileLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = resolve;
    s.onerror = () => { turnstileLoading = null; reject(new Error("Couldn't load the security check. Please check your connection and reload.")); };
    document.head.appendChild(s);
  }));
}
// Adds the check above the form's submit button. Use: const c = captcha(form); … captchaToken: await c.token()
function captcha(form) {
  if (!CAPTCHA_ON) return { token: async () => undefined, reset() {} };
  const box = document.createElement("div");
  box.className = "captcha";
  form.querySelector("button[type=submit]").before(box);
  let tok = null, id = null;
  const ready = loadTurnstile().then(() => {
    if (!box.isConnected) return;
    id = window.turnstile.render(box, {
      sitekey: CONFIG.TURNSTILE_SITE_KEY,
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      callback: (t) => (tok = t),
      "expired-callback": () => (tok = null),
      "error-callback": () => { tok = null; },
    });
  }).catch((e) => { box.textContent = e.message; box.classList.add("danger-text"); });
  return {
    async token() {
      await ready;
      if (!tok) throw new Error("Please wait for the security check above the button to finish, then try again.");
      return tok;
    },
    reset() { tok = null; if (id !== null) window.turnstile.reset(id); }, // each token works only once
  };
}

// Wire a form: collects fields, disables the button while busy, shows errors as toasts.
function onSubmit(form, fn) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector("button[type=submit]");
    if (btn) btn.disabled = true;
    try {
      await fn(Object.fromEntries(new FormData(form)), form);
    } catch (err) {
      toast(err.message || String(err), "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

const needLogin = () => view(`<div class="empty"><p>Please <a href="#/login">sign in</a> first.</p></div>`);
const notAllowed = () => view(`<div class="empty"><p>You don't have access to this page.</p></div>`);

// ------------------------------------------------------------------ session
async function refreshMe() {
  const { data } = await sb.auth.getSession();
  state.session = data.session;
  state.me = null;
  if (state.session) {
    const { data: p } = await sb.from("profiles").select("*").eq("id", state.session.user.id).maybeSingle();
    state.me = p;
  }
  renderNav();
  savedReady = loadSaved().catch(() => {});
}

// Admin pages get their own header and navigation; everyone else sees the reader site.
const inAdminArea = () => location.hash.replace(/^#/, "").startsWith("/admin");

function renderNav() {
  const nav = document.getElementById("nav-links");
  const adminArea = isAdmin() && inAdminArea();
  document.body.classList.toggle("admin-mode", adminArea);
  document.getElementById("site-name").textContent = adminArea ? `${CONFIG.SITE_NAME} · Admin` : CONFIG.SITE_NAME;
  document.querySelector(".brand").setAttribute("href", adminArea ? "#/admin" : "#/");
  const gs = document.querySelector("#global-search input");
  gs.placeholder = adminArea ? "Search all articles (admin)" : "Search";

  const pen = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path fill="currentColor" d="M14 4a.5.5 0 0 0 0-1zm7 6a.5.5 0 0 0-1 0zm-7-7H4v1h10zM3 4v16h1V4zm1 17h16v-1H4zm17-1V10h-1v10zm-1 1a1 1 0 0 0 1-1h-1zM3 20a1 1 0 0 0 1 1v-1zM4 3a1 1 0 0 0-1 1h1z"/><path stroke="currentColor" d="m17.5 4.5-8.458 8.458a.25.25 0 0 0-.06.098l-.824 2.47a.25.25 0 0 0 .316.316l2.47-.823a.25.25 0 0 0 .098-.06L19.5 6.5m-2-2 2.323-2.323a.25.25 0 0 1 .354 0l1.646 1.646a.25.25 0 0 1 0 .354L19.5 6.5m-2-2 2 2"/></svg>`;
  const savedLink = `<a href="#/saved" class="nav-saved" title="Saved articles" aria-label="Saved articles"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 3.5h12v17l-6-4.5-6 4.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg><span class="hide-sm">Saved</span></a>`;
  const themeBtn = `<button type="button" class="theme-btn hide-sm" data-theme-toggle title="Light or dark mode" aria-label="Switch between light and dark mode"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg></button>`;
  if (!state.session) {
    loadNotes(); // signed out: clears the previous member's list
    nav.innerHTML = `${themeBtn}${savedLink}<a href="#/register" class="write hide-sm">${pen} Write</a><a href="#/login">Sign in</a><a class="btn small" href="#/register">Get started</a>`;
    return;
  }
  const here = location.hash.replace(/^#/, "").split("?")[0] || "/";
  const a = (href, label, cls = "") => `<a href="#${href}" class="${cls} ${here === href ? "current" : ""}">${label}</a>`;
  nav.innerHTML = adminArea
    ? `${a("/admin", "Dashboard")}${a("/admin/review", "Review")}${a("/admin/articles", "Articles")}
       ${a("/admin/comments", "Comments")}${a("/admin/users", "Users")}
       <a href="#/" class="btn small ghost">View site</a>
       <button class="linkish" id="logout" type="button">Sign out</button>`
    : `${a("/write", `${pen} Write`, "write")}${a("/mine", "My articles", "hide-sm")}${savedLink}
       ${isAdmin() ? `<a href="#/admin" class="btn small brand">Admin panel</a>` : ""}
       <button class="linkish hide-sm" id="logout" type="button">Sign out</button>
       ${themeBtn}
       <button type="button" class="bell" id="bell" aria-haspopup="true" aria-expanded="false" title="Notifications" hidden><svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 21h4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="bell-n" hidden></span></button>
       <a href="#/u/${state.me?.id || ""}" class="nav-avatar" title="Your profile: ${esc(state.me?.full_name || "")}">${avatarHtml(state.me, state.me?.full_name)}</a>`;
  loadNotes();
  document.getElementById("logout").onclick = async () => {
    await sb.auth.signOut();
    await clearOffline();
    localStorage.removeItem("ce_read"); // reading history is private: don't leave it on a shared computer
    await refreshMe();
    location.hash = "#/";
  };
}

// One search box in the header for everyone: readers search the site, the admin searches all articles.
// While typing it suggests topics and matching articles; empty, it shows recent searches and popular topics.
const RECENT_KEY = "ce_recent_searches";
const recentSearches = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]").slice(0, 6); } catch { return []; } };
function rememberSearch(q) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([q, ...recentSearches().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 6))); } catch { /* private mode */ }
}
const searchWords = (q) => cleanQ(q || "").split(/\s+/).filter((w) => w.length >= 2 && !/^(amp|lt|gt|quot)$/i.test(w)).slice(0, 5);
// Wrap the searched words in <mark> inside already-escaped text
const markWords = (html, words) => words.length
  ? html.replace(new RegExp(`(${words.map((w) => esc(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi"), "<mark>$1</mark>")
  : html;
const POPULAR_TOPICS = [
  ["Structural", "civil", "Structural Engineering"], ["Concrete", "civil", "Concrete & Building Materials"],
  ["Geotechnical", "civil", "Geotechnical Engineering"], ["Thermal", "mechanical", "Thermal Engineering"],
  ["Manufacturing", "mechanical", "Manufacturing & Production"], ["Robotics", "mechanical", "Mechatronics & Robotics"],
];
const topicHref = (cat, spec) => `#/?cat=${cat}&spec=${encodeURIComponent(spec)}`;

(function setupSearch() {
  const form = document.getElementById("global-search");
  const input = form.querySelector("input");
  const pop = document.createElement("div");
  pop.className = "gs-pop";
  pop.id = "gs-pop";
  pop.setAttribute("role", "listbox");
  pop.hidden = true;
  form.appendChild(pop);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-controls", "gs-pop");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  let timer = null, seq = 0, active = -1;
  const options = () => [...pop.querySelectorAll("a[href]")];
  const show = (html) => {
    pop.innerHTML = html;
    pop.hidden = !html;
    active = -1;
    input.setAttribute("aria-expanded", String(!!html));
  };
  const close = () => { clearTimeout(timer); seq++; show(""); };
  const adminSearch = () => isAdmin() && inAdminArea();

  const showStart = () => {
    if (adminSearch()) return close();
    const rec = recentSearches();
    show(`${rec.length ? `<div class="gs-sec"><div class="gs-h">Recent searches <button type="button" class="linkish" data-clear>Clear</button></div>
        ${rec.map((r) => `<a class="gs-item" role="option" href="#/?q=${encodeURIComponent(r)}"><span class="gs-ic" aria-hidden="true">↺</span><span class="gs-t">${esc(r)}</span></a>`).join("")}</div>` : ""}
      <div class="gs-sec"><div class="gs-h">Popular topics</div>
        <div class="gs-chips">${POPULAR_TOPICS.map(([l, c, s]) => `<a class="spec" role="option" href="${topicHref(c, s)}">${esc(l)}</a>`).join("")}</div></div>
      <div class="gs-foot muted">Tip: press <kbd>/</kbd> anywhere to search</div>`);
  };

  const suggest = () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) return showStart();
    if (adminSearch()) return close();
    const words = searchWords(q);
    const my = ++seq;
    timer = setTimeout(async () => {
      const lower = q.toLowerCase();
      const topics = Object.entries(SPECIALIZATIONS)
        .flatMap(([c, list]) => list.map((s) => [c, s]))
        .filter(([, s]) => s.toLowerCase().includes(lower) || words.some((w) => s.toLowerCase().startsWith(w.toLowerCase())))
        .slice(0, 3);
      let arts = [];
      if (words.length) {
        let qy = sb.from("articles").select("id,title,category,specialization,is_bot,source_url").eq("status", "approved");
        for (const w of words) qy = qy.ilike("title", `%${w}%`);
        const { data } = await qy.order("published_at", { ascending: false }).limit(6);
        arts = data || [];
      }
      if (my !== seq || document.activeElement !== input) return; // a newer keystroke won
      const href = `#/?q=${encodeURIComponent(q)}`;
      show(`${topics.length ? `<div class="gs-sec"><div class="gs-h">Topics</div>
          ${topics.map(([c, s]) => `<a class="gs-item" role="option" href="${topicHref(c, s)}"><span class="gs-ic" aria-hidden="true">#</span><span class="gs-t">${markWords(esc(s), words)}</span><span class="tag ${c}">${catLabel(c)}</span></a>`).join("")}</div>` : ""}
        ${arts.length ? `<div class="gs-sec"><div class="gs-h">Articles</div>
          ${arts.map((a) => { const s = sourceInfo(a); return `<a class="gs-item" role="option" href="#/article/${a.id}"><span class="kindtag ${s.kind}">${s.label}</span><span class="gs-t">${markWords(esc(a.title), words)}</span></a>`; }).join("")}</div>`
          : `<div class="gs-empty muted small">No titles match yet. Search the full text instead:</div>`}
        <a class="gs-all" role="option" href="${href}">Search all articles for “${esc(q)}” <span aria-hidden="true">→</span></a>`);
    }, 220);
  };

  input.addEventListener("focus", suggest);
  input.addEventListener("input", suggest);
  input.addEventListener("keydown", (e) => {
    const opts = options();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!opts.length) return;
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length;
      opts.forEach((o, i) => o.classList.toggle("active", i === active));
      opts[active].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && active >= 0 && opts[active]) {
      e.preventDefault();
      const h = opts[active].getAttribute("href");
      close(); input.blur();
      location.hash = h;
    } else if (e.key === "Escape") {
      close(); input.blur();
    }
  });
  pop.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus so the click lands
  pop.addEventListener("click", (e) => {
    if (e.target.closest("[data-clear]")) { localStorage.removeItem(RECENT_KEY); showStart(); return; }
    const a = e.target.closest("a[href]");
    if (a) { const q = new URLSearchParams(a.getAttribute("href").split("?")[1] || "").get("q"); if (q) rememberSearch(q); close(); input.blur(); }
  });
  input.addEventListener("blur", () => setTimeout(close, 120));
  window.addEventListener("hashchange", close);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName)) return;
    e.preventDefault();
    input.focus();
    input.select();
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = new FormData(form).get("q").trim();
    const params = new URLSearchParams(q ? { q } : {});
    if (q && !adminSearch()) rememberSearch(q);
    close(); input.blur();
    location.hash = adminSearch() ? `#/admin/articles?${params}` : `#/${q ? "?" + params : ""}`;
  });
})();

// ------------------------------------------------------------------ universities (for registration)
let uniCache = null;
async function loadUniversities() {
  if (uniCache) return uniCache;
  const r = await fetch(CONFIG.UNIVERSITY_LIST_URL);
  if (!r.ok) throw new Error("Could not load university list");
  const byCountry = {};
  for (const u of await r.json()) {
    (byCountry[u.country] ||= []).push({ name: u.name.trim(), domains: u.domains || [] });
  }
  for (const c in byCountry) byCountry[c].sort((a, b) => a.name.localeCompare(b.name));
  uniCache = byCountry;
  return uniCache;
}

function findUni(unis, country, college) {
  const name = (college || "").trim().toLowerCase();
  return (unis?.[country] || []).find((u) => u.name.toLowerCase() === name) || null;
}

function emailMatchesUni(email, uni) {
  const d = (email || "").split("@")[1]?.toLowerCase();
  return !!(d && uni && uni.domains.some((x) => d === x || d.endsWith("." + x)));
}

// ------------------------------------------------------------------ media rendering
function youtubeId(u) {
  const m = u.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{11})/);
  return m && m[1];
}

function renderMedia(list) {
  if (!list?.length) return "";
  const items = list
    .map((m) => {
      const url = safeUrl(m.url);
      if (!url) return "";
      const name = esc(m.name || url);
      const u = esc(url);
      const yt = youtubeId(url);
      if (yt)
        return `<div class="embed"><iframe src="https://www.youtube-nocookie.com/embed/${yt}" title="${name}" loading="lazy" allowfullscreen></iframe></div>`;
      switch (m.type) {
        case "image": return `<figure><a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="${name}" loading="lazy" referrerpolicy="no-referrer"></a><figcaption>${name}</figcaption></figure>`;
        case "video": return `<figure><video src="${u}" controls preload="metadata"></video><figcaption>${name}</figcaption></figure>`;
        case "audio": return `<figure><audio src="${u}" controls preload="metadata"></audio><figcaption>${name}</figcaption></figure>`;
        case "file":  return `<a class="attach" href="${u}" target="_blank" rel="noopener"><span class="kind">File</span>${name}</a>`;
        default:      return `<a class="attach" href="${u}" target="_blank" rel="noopener"><span class="kind">Link</span>${name}</a>`;
      }
    })
    .join("");
  const photosOnly = list.every((m) => m.type === "image" && !youtubeId(m.url || ""));
  return `<section class="media"><h3>${photosOnly ? "Photos &amp; figures" : "Media &amp; attachments"}</h3>${items}</section>`;
}

// ------------------------------------------------------------------ article components
// Stored as plain Markdown, so older articles, search and the static pages keep working:
//   > [!KEY] + quoted lines  → coloured box        ```formula … ```  → equation with its symbols explained
//   a photo on its own line  → numbered figure     a YouTube link on its own line → video player
// bot/build_pages.mjs draws the same boxes and formulas: keep the two in step.
const CALLOUTS = {
  KEY: ["Key takeaways", "The 2 to 4 points readers should remember"],
  NOTE: ["Note", "Extra background or a definition"],
  TIP: ["Tip", "Practical advice from experience"],
  WARNING: ["Warning", "Safety, limits or common mistakes"],
  EXAMPLE: ["Worked example", "A calculation or case, step by step"],
};
const CALLOUT_RE = /^\s*\[!(KEY|NOTE|TIP|WARNING|EXAMPLE)\]\s*/;

// x^2, σ_y, M_{max}, {a}/{b}, sqrt(x) → superscripts, subscripts, fractions and symbols
function formulaLine(s) {
  return esc(s)
    .replace(/&lt;=/g, "≤").replace(/&gt;=/g, "≥").replace(/\+\/-/g, "±").replace(/\s*\*\s*/g, " × ").replace(/\bsqrt\b/g, "√")
    .replace(/\^\{([^{}]+)\}/g, "<sup>$1</sup>").replace(/_\{([^{}]+)\}/g, "<sub>$1</sub>")
    .replace(/\^([-−]?\d+|\p{L})/gu, "<sup>$1</sup>").replace(/_([\p{L}\p{N}]+)/gu, "<sub>$1</sub>")
    .replace(/\{([^{}]+)\}\s*\/\s*\{([^{}]+)\}/g, `<span class="frac"><span>$1</span><span>$2</span></span>`);
}
function formulaHtml(raw) {
  const eq = [], where = [];
  for (const l of String(raw || "").split("\n").map((x) => x.trim()).filter(Boolean)) {
    const m = l.match(/^([^\s:=]{1,16})\s*:\s+(.+)$/);
    if (m) where.push(`<dt>${formulaLine(m[1])}</dt><dd>${esc(m[2])}</dd>`);
    else if (!/^where:?$/i.test(l)) eq.push(`<div class="fx-eq">${formulaLine(l)}</div>`);
  }
  return eq.join("") + (where.length ? `<dl class="fx-where">${where.join("")}</dl>` : "");
}

// Turns the Markdown conventions above into components. `edit` = inside the editor, where formulas and
// videos are single blocks that open a small form when clicked.
function dressArticle(root, edit = false) {
  for (const q of root.querySelectorAll("blockquote")) {
    const first = document.createTreeWalker(q, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.nodeValue.trim() ? 1 : 2) }).nextNode();
    const m = first?.nodeValue.match(CALLOUT_RE);
    if (!m) continue;
    first.nodeValue = first.nodeValue.replace(CALLOUT_RE, "");
    if (first.nextSibling?.nodeName === "BR" && !first.nodeValue) first.nextSibling.remove();
    const p = first.parentNode;
    if (p !== q && !p.textContent.trim() && !p.querySelector("img")) p.remove();
    setCallout(q, m[1]);
  }
  for (const c of root.querySelectorAll("pre > code.language-formula")) {
    const raw = c.textContent.trim();
    const box = document.createElement("div");
    box.className = "fx";
    box.dir = "ltr";
    box.innerHTML = formulaHtml(raw);
    if (edit) { box.dataset.fx = raw; box.contentEditable = "false"; }
    c.parentNode.replaceWith(box);
  }
  for (const p of root.querySelectorAll("p")) {
    const only = p.children.length === 1 && [...p.childNodes].every((n) => n === p.children[0] || !n.nodeValue?.trim()) ? p.children[0] : null;
    if (!only) continue;
    const yt = only.tagName === "A" && youtubeId(only.href);
    if (yt) p.replaceWith(videoBlock(yt, only.textContent, edit));
    else if (only.tagName === "IMG" && edit) p.replaceWith(photoBlock(only.getAttribute("src"), only.alt, only.title));
    else if (only.tagName === "IMG") {
      const f = document.createElement("figure");
      if (/^(small|medium)$/.test(only.title)) f.className = `fig-${only.title}`;
      only.removeAttribute("title");
      only.loading = "lazy";
      f.append(only);
      if (only.alt) f.append(Object.assign(document.createElement("figcaption"), { textContent: only.alt }));
      p.replaceWith(f);
    }
  }
  if (!edit) for (const tb of root.querySelectorAll("table")) { // wide tables scroll on their own
    const w = document.createElement("div");
    w.className = "table-wrap";
    tb.replaceWith(w);
    w.append(tb);
  }
  if (!edit) for (const [i, c] of [...root.querySelectorAll("figure > figcaption")].entries())
    c.prepend(Object.assign(document.createElement("b"), { textContent: `Figure ${i + 1}. ` }));
}
// A photo in the editor: same look as on the page, with the caption typed right under it.
// Saved as ![caption](address "small"), the size only when it isn't full width.
function photoBlock(src, caption, size) {
  const f = document.createElement("figure");
  f.className = "ph";
  f.contentEditable = "false";
  f.draggable = true;
  const img = document.createElement("img");
  img.src = src;
  img.alt = "";
  const cap = document.createElement("figcaption");
  cap.setAttribute("contenteditable", "true");
  cap.dataset.placeholder = "Write a caption (optional)";
  cap.textContent = caption || "";
  f.append(img, cap);
  setPhotoSize(f, size);
  return f;
}
function setPhotoSize(f, size) {
  f.classList.remove("fig-small", "fig-medium");
  delete f.dataset.size;
  if (/^(small|medium)$/.test(size || "")) { f.dataset.size = size; f.classList.add(`fig-${size}`); }
}
function setCallout(q, type) {
  q.className = `cb cb-${type.toLowerCase()}`;
  q.dataset.cb = type;
  q.dataset.label = CALLOUTS[type][0]; // drawn by styles.css
}
function videoBlock(yt, title, edit) {
  const box = document.createElement("div");
  const name = /^https?:/.test(title || "") ? "" : title || "";
  if (edit) {
    box.className = "yt-ph";
    box.dataset.yt = `https://www.youtube.com/watch?v=${yt}`;
    box.dataset.title = name;
    box.contentEditable = "false";
    box.innerHTML = `<img src="https://i.ytimg.com/vi/${yt}/hqdefault.jpg" alt=""><span>▶ ${esc(name || "YouTube video")}</span>`;
  } else {
    box.className = "embed";
    box.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${yt}" title="${esc(name || "Video")}" loading="lazy" allowfullscreen></iframe>`;
  }
  return box;
}
function mdArticle(text, edit = false) {
  const box = document.createElement("div");
  box.innerHTML = md(text);
  dressArticle(box, edit);
  return box.innerHTML;
}

// ------------------------------------------------------------------ reading: contents, progress, text size, photo zoom
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};
const TEXT_SIZES = [0.9, 1, 1.12, 1.25];

// Contents list from the article's headings; redrawn after translating
function drawToc() {
  const body = document.getElementById("t-body");
  const heads = body ? [...body.querySelectorAll("h1,h2,h3")].filter((h) => h.textContent.trim() && !h.closest("blockquote")) : [];
  const html = heads.length < 3 ? "" : `<ol class="toc">${heads.map((h, i) =>
    `<li class="${h.tagName === "H3" ? "sub" : ""}"><button type="button" data-toc="${i}">${esc(h.textContent)}</button></li>`).join("")}</ol>`;
  for (const id of ["toc-side", "toc-top"]) {
    const box = document.getElementById(id);
    if (box) { box.hidden = !html; box.querySelector(".toc-in").innerHTML = html; }
  }
  return heads;
}

function setupReading(a, { cut }) {
  const root = app.querySelector("article.read"), body = document.getElementById("t-body");
  const bar = document.getElementById("read-bar");
  let heads = drawToc();
  const goTo = (el) => window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - 90, behavior: "smooth" });

  root.addEventListener("click", (e) => {
    const t = e.target.closest("[data-toc]");
    if (t) { const h = heads[+t.dataset.toc]; if (h) goTo(h); document.getElementById("toc-top").open = false; return; }
    const img = e.target.closest(".prose img, .cover img, .media img");
    if (img) { e.preventDefault(); zoomPhoto(img); }
  });
  new MutationObserver(() => { heads = drawToc(); }).observe(body, { childList: true }); // translated / original text

  // Text size, remembered on this device
  let size = TEXT_SIZES.indexOf(store.get("ce_text", 1));
  if (size < 0) size = 1;
  const applySize = () => {
    body.style.setProperty("--ts", TEXT_SIZES[size]);
    document.getElementById("ts-down").disabled = size === 0;
    document.getElementById("ts-up").disabled = size === TEXT_SIZES.length - 1;
  };
  const resize = (by) => { size = Math.max(0, Math.min(TEXT_SIZES.length - 1, size + by)); store.set("ce_text", TEXT_SIZES[size]); applySize(); };
  document.getElementById("ts-down").onclick = () => resize(-1);
  document.getElementById("ts-up").onclick = () => resize(1);
  applySize();

  // Continue where the reader stopped. The place is kept as a paragraph number, so late-loading photos don't shift it.
  const track = a.status === "approved" && !cut;
  const old = track ? store.get("ce_read", {})[a.id] : null;
  if (old?.at_block > 0 && body.children[old.at_block]) {
    const target = () => body.children[old.at_block];
    if (qs().get("resume")) setTimeout(() => body.isConnected && goTo(target()), 500);
    else {
      const chip = document.getElementById("resume");
      chip.textContent = `Continue where you stopped (${old.pct}%) ↓`;
      chip.hidden = false;
      chip.onclick = () => { goTo(target()); chip.hidden = true; };
    }
  }

  let timer;
  const onScroll = () => {
    if (!body.isConnected) return window.removeEventListener("scroll", onScroll);
    const r = body.getBoundingClientRect();
    const pct = Math.max(0, Math.min(100, Math.round(((innerHeight - r.top) / Math.max(1, r.height)) * 100)));
    bar.style.transform = `scaleX(${scrollY < 40 ? 0 : pct / 100})`;
    let now = -1;
    heads.forEach((h, i) => { if (h.getBoundingClientRect().top < 140) now = i; });
    root.querySelectorAll("[data-toc]").forEach((b) => b.classList.toggle("on", +b.dataset.toc === now));
    if (!track) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!body.isConnected || r.top > 0) return; // hasn't started the text yet
      const all = store.get("ce_read", {});
      if (pct >= 97) delete all[a.id];
      else {
        const at = [...body.children].findIndex((c) => c.getBoundingClientRect().bottom > 90);
        all[a.id] = { title: a.title, topic: a.specialization || `${catLabel(a.category)} engineering`, pct, at_block: Math.max(0, at), at: Date.now() };
      }
      const newest = Object.entries(all).sort((x, y) => y[1].at - x[1].at).slice(0, 20);
      store.set("ce_read", Object.fromEntries(newest));
    }, 400);
  };
  window.addEventListener("scroll", onScroll, { passive: true });
}

function zoomPhoto(img) {
  const d = document.createElement("dialog");
  d.className = "zoom";
  d.innerHTML = `<button type="button" class="zoom-x" aria-label="Close">✕</button><img src="${esc(img.currentSrc || img.src)}" alt="${esc(img.alt)}" referrerpolicy="no-referrer">
    ${img.alt ? `<p>${esc(img.alt)}</p>` : ""}`;
  document.body.append(d);
  d.addEventListener("click", () => d.close());
  d.addEventListener("close", () => d.remove());
  d.showModal();
}

// ------------------------------------------------------------------ save for later (supabase/009_saved_articles.sql)
// Signed-in members: kept in their account. Visitors, or before 009 is run: kept in this browser.
let mySaved = new Map(); // article id → time saved
let savedInAccount = false;
const localSaved = () => new Map(store.get("ce_saved", []).map(([id, at]) => [Number(id), at]));
async function loadSaved() {
  const uid = state.session?.user?.id;
  const local = localSaved();
  savedInAccount = false;
  if (!online()) { // what's on this device
    mySaved = new Map([...Object.entries(offlineIndex()).map(([id, r]) => [Number(id), r.at]), ...local]);
    return paintSaved();
  }
  mySaved = local;
  if (uid) {
    const { data, error } = await sb.from("saved_articles").select("article_id,created_at").eq("user_id", uid)
      .order("created_at", { ascending: false }).limit(1000);
    if (state.session?.user?.id !== uid) return;
    if (!error) {
      savedInAccount = true;
      mySaved = new Map(data.map((r) => [r.article_id, r.created_at]));
      const add = [...local.keys()].filter((id) => !mySaved.has(id));
      if (add.length) { // saved before signing in: move to the account (skipping articles deleted since)
        const { data: live, error: e1 } = await sb.from("articles").select("id").in("id", add);
        const rows = (live || []).map((r) => ({ user_id: uid, article_id: r.id, created_at: local.get(r.id) }));
        const { error: e2 } = rows.length ? await sb.from("saved_articles").insert(rows) : { error: e1 };
        if (!e2) localStorage.removeItem("ce_saved");
        rows.forEach((r) => mySaved.set(r.article_id, r.created_at));
      } else localStorage.removeItem("ce_saved");
    } else if (error.code !== "PGRST205") return paintSaved(); // no answer: keep the offline copies as they are
  }
  paintSaved();
  syncOffline();
}
const saveButton = (id, cls = "") => {
  const on = mySaved.has(Number(id));
  return `<button type="button" class="save-btn ${cls} ${on ? "on" : ""}" data-save="${id}" aria-label="Save for later" aria-pressed="${on}"><svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h12v17l-6-4.5-6 4.5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg><span>${on ? "Saved" : "Save"}</span></button>`;
};
function paintSaved() {
  document.querySelectorAll("[data-save]").forEach((b) => {
    const on = mySaved.has(Number(b.dataset.save));
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on);
    b.querySelector("span").textContent = on ? "Saved" : "Save";
  });
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-save]");
  if (!b || b.disabled) return;
  if (!online()) return toast("You're offline. Save or remove articles when you're connected again.");
  const id = Number(b.dataset.save), was = mySaved.get(id), on = !mySaved.has(id);
  if (on) mySaved.set(id, new Date().toISOString()); else mySaved.delete(id);
  paintSaved();
  if (savedInAccount) {
    b.disabled = true;
    const uid = state.session.user.id;
    const { error } = on
      ? await sb.from("saved_articles").insert({ user_id: uid, article_id: id })
      : await sb.from("saved_articles").delete().eq("user_id", uid).eq("article_id", id);
    b.disabled = false;
    if (error && error.code !== "23505") { // 23505: already saved on another device
      if (on) mySaved.delete(id); else mySaved.set(id, was);
      paintSaved();
      return toast(error.message, "error");
    }
  } else store.set("ce_saved", [...mySaved]);
  syncOffline();
  toast(on ? (state.session ? "Saved. Find it under Saved in the menu." : "Saved in this browser. Sign in to keep it on all your devices.") : "Removed from Saved");
});

// Articles started but not finished on this device
function continueHtml(max) {
  const items = Object.entries(store.get("ce_read", {})).filter(([, r]) => r.pct >= 5).sort((x, y) => y[1].at - x[1].at).slice(0, max);
  return items.length ? `<h3 class="feat-h">Continue reading</h3><div class="cont-row">${items.map(([id, r]) => `<div class="cont">
      <a href="#/article/${Number(id)}?resume=1"><small>${esc(r.topic)}</small><b dir="auto">${esc(r.title)}</b>
        <span class="cont-bar"><i style="width:${Number(r.pct) || 0}%"></i></span><small>${Number(r.pct) || 0}% read</small></a>
      <button type="button" data-cont-x="${Number(id)}" aria-label="Remove from Continue reading" title="Remove">✕</button></div>`).join("")}</div>` : "";
}
function drawContinue(max = 3) {
  const box = document.getElementById("continue");
  if (!box) return;
  box.innerHTML = continueHtml(max);
  box.hidden = !box.innerHTML;
  box.onclick = (e) => {
    const x = e.target.closest("[data-cont-x]");
    if (!x) return;
    const all = store.get("ce_read", {});
    delete all[x.dataset.contX];
    store.set("ce_read", all);
    drawContinue(max);
  };
}

async function pageSaved() {
  view(`<div class="saved-page">
    <h1>Saved</h1>
    <p class="muted">${state.session ? "Articles you saved for later." : `Articles saved in this browser. <a href="#/login">Sign in</a> to keep them on all your devices.`}</p>
    <p class="small ok" id="offline-note">${offlineNote()}</p>
    ${isApp() ? "" : `<p class="small"><button type="button" class="btn small ghost" data-install ${installPrompt ? "" : "hidden"}>Install the app</button>${isIphone ? "To install on iPhone or iPad: tap Share, then <b>Add to Home Screen</b>." : ""}</p>`}
    <section id="continue" class="continue" hidden></section>
    <div class="saved-tools"><input type="search" id="sv-q" placeholder="Search saved articles" aria-label="Search saved articles">
      <select id="sv-cat" aria-label="Field"><option value="">All fields</option><option value="civil">Civil</option><option value="mechanical">Mechanical</option></select></div>
    <div id="list" class="list"><p class="muted">Loading…</p></div></div>`);
  drawContinue(6);
  await savedReady;
  const ids = [...mySaved.keys()];
  const copies = async () => (await Promise.all(Object.keys(offlineIndex()).map(offlineArticle))).filter(Boolean);
  let { data, error } = !online() ? { data: await copies() } : ids.length
    ? await sb.from("articles")
      .select("id,title,summary,body,category,specialization,is_bot,source_url,media,published_at,author_id,author:profiles!articles_author_id_fkey(full_name,college,avatar_url)")
      .eq("status", "approved").in("id", ids.slice(0, 300))
    : { data: [] };
  if (error) { data = await copies(); if (!data.length) throw error; }
  data.sort((x, y) => new Date(mySaved.get(y.id)) - new Date(mySaved.get(x.id)));
  const list = document.getElementById("list"), q = document.getElementById("sv-q"), cat = document.getElementById("sv-cat");
  if (!q) return; // left the page while loading
  const draw = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = data.filter((a) => (!cat.value || a.category === cat.value)
      && words.every((w) => `${a.title} ${a.summary || ""} ${a.specialization || ""} ${a.author?.full_name || ""}`.toLowerCase().includes(w)));
    list.innerHTML = hits.length ? hits.map((a) => articleCard(a)).join("")
      : data.length ? `<div class="empty"><p>No saved article matches.</p></div>`
        : `<div class="empty"><p>Nothing saved yet.</p><p class="small">Click <b>Save</b> on any article to keep it here.</p><a class="btn" href="#/">Browse articles</a></div>`;
  };
  document.querySelector(".saved-tools").hidden = !data.length;
  q.addEventListener("input", draw);
  cat.addEventListener("change", draw);
  draw();
}

// ------------------------------------------------------------------ offline reading and installing the app (sw.js)
// The newest saved articles are copied to this device, with photos uploaded to our own storage.
// Database answers aren't cached anywhere else. Copies are removed on sign-out.
const OFFLINE_MAX = 50;
const offlineIndex = () => store.get("ce_offline", {}); // id → { u: updated_at, full, at: saved time, img: [urls] }
const offlineUrl = (id) => `${location.origin}/_offline/article/${id}`;
const ARTICLE_COLS = "*, author:profiles!articles_author_id_fkey(full_name,college,stream,specialization,year_of_passing,college_verified,avatar_url,headline)";
async function offlineArticle(id) {
  if (!("caches" in window) || !offlineIndex()[id]) return null;
  try { return await (await (await caches.open("ce-articles")).match(offlineUrl(id)))?.json() || null; } catch { return null; }
}
let syncing = Promise.resolve();
const syncOffline = () => (syncing = syncing.then(syncOfflineNow).catch(() => {}));
async function syncOfflineNow() {
  if (!("caches" in window) || !online()) return;
  const uid = state.session?.user?.id, want = [...mySaved].sort((x, y) => new Date(y[1]) - new Date(x[1])).slice(0, OFFLINE_MAX);
  const idx = offlineIndex(), ids = want.map(([id]) => id);
  if (!ids.length && !Object.keys(idx).length) return;
  const { data: now, error } = ids.length ? await sb.from("articles").select("id,updated_at").eq("status", "approved").in("id", ids) : { data: [] };
  if (error) return;
  if (!uid && Object.values(idx).some((r) => r.full)) return; // a member's sign-in couldn't be renewed just now: keep their copies
  const fresh = new Map(now.map((r) => [r.id, r.updated_at]));
  const arts = await caches.open("ce-articles"), imgs = await caches.open("ce-img");
  for (const id of Object.keys(idx)) if (!fresh.has(Number(id))) {
    await arts.delete(offlineUrl(id));
    for (const u of idx[id].img || []) await imgs.delete(u);
    delete idx[id];
  }
  const get = ids.filter((id) => fresh.has(id) && (!idx[id] || idx[id].u !== fresh.get(id) || (uid && !idx[id].full)));
  const { data } = get.length ? await sb.from("articles").select(ARTICLE_COLS).in("id", get) : { data: [] };
  if (state.session?.user?.id !== uid) return; // signed out meanwhile
  for (const a of data || []) {
    await arts.put(offlineUrl(a.id), new Response(JSON.stringify(a), { headers: { "content-type": "application/json" } }));
    const own = `${CONFIG.SUPABASE_URL}/storage/`; // other sites don't allow copying their photos
    const img = [...new Set([...(a.media || []).filter(isImage).map((m) => m.url),
      ...[...String(a.body || "").matchAll(/!\[[^\]]*\]\((https?:[^)\s]+)[^)]*\)/g)].map((m) => m[1])])].filter((u) => u.startsWith(own)).slice(0, 12);
    await Promise.all(img.map(async (u) => {
      try { if (!(await imgs.match(u))) { const r = await fetch(u); if (r.ok) await imgs.put(u, r); } } catch { /* photo missing offline, text still there */ }
    }));
    idx[a.id] = { u: a.updated_at, full: !!uid, img };
  }
  for (const [id, at] of want) if (idx[id]) idx[id].at = at;
  store.set("ce_offline", idx);
  const note = document.getElementById("offline-note");
  if (note) note.textContent = offlineNote();
}
const offlineNote = () => {
  const n = Object.keys(offlineIndex()).length;
  return n && "serviceWorker" in navigator ? `${n} article${n === 1 ? " is" : "s are"} ready to read offline on this device.` : "";
};
async function clearOffline() {
  await syncing; // so a copy being made right now is removed too
  localStorage.removeItem("ce_offline");
  if ("caches" in window) await Promise.all([caches.delete("ce-articles"), caches.delete("ce-img")]).catch(() => {});
}

const drawOnline = () => { document.getElementById("offline-bar").hidden = online(); };
// Really connected? The browser also says "online" on a dead Wi-Fi, so ask our own server (sw.js never answers this one)
async function checkNet() {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 4000);
  try { await fetch("robots.txt?ping", { method: "HEAD", cache: "no-store", signal: stop.signal }); netDown = false; } catch { netDown = true; }
  clearTimeout(t);
  drawOnline();
  if (netDown) { clearTimeout(netTimer); netTimer = setTimeout(backOnline, 15000); }
  return online();
}
let netTimer;
async function backOnline() {
  if (!(await checkNet())) return;
  await refreshMe();
  if (!app.querySelector(".wz, article.read")) router(); // don't disturb someone who is writing or reading
}
window.addEventListener("offline", drawOnline);
window.addEventListener("online", backOnline);

// Installing: Chrome, Edge and Android offer it through this event; iPhones only through the Share menu
let installPrompt = null;
const isApp = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIphone = /iPhone|iPad|iPod/.test(navigator.userAgent);
function drawInstall() { document.querySelectorAll("[data-install]").forEach((b) => (b.hidden = !installPrompt)); }
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; drawInstall(); });
window.addEventListener("appinstalled", () => { installPrompt = null; drawInstall(); toast("Installed. Open CoreEngineers from your home screen or apps."); });
document.addEventListener("click", async (e) => {
  if (!e.target.closest("[data-install]") || !installPrompt) return;
  const p = installPrompt;
  installPrompt = null; // each prompt works only once
  drawInstall();
  p.prompt();
});
if ("serviceWorker" in navigator) window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));

// ------------------------------------------------------------------ notifications (supabase/010_notifications.sql)
let notes = null; // newest notifications of the signed-in member; null = signed out, or 010 isn't there
let notesAt = 0;
const NOTE_TEXT = {
  approved: (n) => `Your article <b>${n.title}</b> is published`,
  rejected: (n) => `Your article <b>${n.title}</b> was not published. See the reason and edit it`,
  comment: (n) => `<b>${n.who}</b> commented on your article <b>${n.title}</b>`,
  thread: (n) => `<b>${n.who}</b> also commented on <b>${n.title}</b>`,
  follower: (n) => `<b>${n.who}</b> started following you`,
  new_article: (n) => `<b>${n.who}</b> published <b>${n.title}</b>`,
};
async function loadNotes(force = false) {
  const uid = state.session?.user?.id;
  if (!online()) return paintBell();
  if (!uid) { notes = null; notesAt = 0; return paintBell(); }
  if (!force && Date.now() - notesAt < 60000) return paintBell();
  notesAt = Date.now();
  const { data, error } = await sb.from("notifications").select("id,kind,actor_id,article_id,created_at,read_at")
    .eq("user_id", uid).order("created_at", { ascending: false }).limit(30);
  if (state.session?.user?.id !== uid) return;
  if (!error) notes = data;
  paintBell();
}
function paintBell() {
  const b = document.getElementById("bell");
  if (!b) return;
  b.hidden = !notes;
  const n = (notes || []).filter((x) => !x.read_at).length;
  const dot = b.querySelector(".bell-n");
  dot.hidden = !n;
  dot.textContent = n > 9 ? "9+" : n;
  b.setAttribute("aria-label", n ? `Notifications, ${n} new` : "Notifications");
}
const closeBell = () => { document.getElementById("bell-pop")?.remove(); document.getElementById("bell")?.setAttribute("aria-expanded", "false"); };
async function openBell() {
  const pop = document.createElement("div");
  pop.id = "bell-pop";
  pop.className = "bell-pop";
  pop.innerHTML = `<h3>Notifications</h3><p class="muted small bell-empty">Loading…</p>`;
  document.getElementById("bell").after(pop);
  document.getElementById("bell").setAttribute("aria-expanded", "true");
  await loadNotes(true);
  const list = notes || [];
  const ids = (k) => [...new Set(list.map((n) => n[k]).filter(Boolean))];
  const [people, arts] = await Promise.all([
    ids("actor_id").length ? sb.from("profiles").select("id,full_name,avatar_url").in("id", ids("actor_id")) : { data: [] },
    ids("article_id").length ? sb.from("articles").select("id,title").in("id", ids("article_id")) : { data: [] },
  ]);
  if (!pop.isConnected) return;
  const person = new Map((people.data || []).map((p) => [p.id, p])), title = new Map((arts.data || []).map((a) => [a.id, a.title]));
  // Articles unpublished since then can't be opened, so leave those out
  const shown = list.filter((n) => NOTE_TEXT[n.kind] && (!n.article_id || title.has(n.article_id)));
  pop.innerHTML = `<h3>Notifications</h3>${shown.length ? `<ul>${shown.map((n) => {
    const p = person.get(n.actor_id);
    const href = n.kind === "follower" ? `#/u/${n.actor_id}` : `#/article/${n.article_id}${/comment|thread/.test(n.kind) ? "?c=1" : ""}`;
    return `<li class="${n.read_at ? "" : "new"}"><a href="${href}">${n.actor_id ? avatarHtml(p, p?.full_name || "Member", "sm") : `<span class="avatar sm">${n.kind === "approved" ? "✓" : "!"}</span>`}
      <span dir="auto">${NOTE_TEXT[n.kind]({ who: esc(p?.full_name || "A member"), title: esc(title.get(n.article_id)) })}<small>${timeAgo(n.created_at)}</small></span></a></li>`;
  }).join("")}</ul>` : `<p class="muted small bell-empty">Nothing yet. You'll hear here when an article is reviewed, someone comments or follows you, or an author you follow publishes.</p>`}<a class="bell-foot small" href="#/profile?s=account">E-mail settings</a>`;
  const unread = list.filter((n) => !n.read_at).map((n) => n.id);
  if (unread.length) {
    const now = new Date().toISOString();
    const { error } = await sb.from("notifications").update({ read_at: now }).in("id", unread);
    if (!error) { list.forEach((n) => (n.read_at ||= now)); paintBell(); }
  }
}
document.addEventListener("click", (e) => {
  if (e.target.closest("#bell")) return document.getElementById("bell-pop") ? closeBell() : openBell();
  if (!e.target.closest("#bell-pop") || e.target.closest("#bell-pop a")) closeBell();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.getElementById("bell-pop")) { closeBell(); document.getElementById("bell")?.focus(); } });
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadNotes(); });

// ------------------------------------------------------------------ admin actions (shared)
async function setStatus(id, status) {
  let note = null;
  if (status === "rejected") {
    note = prompt("Reason for rejection (the author will see this):", "Not related to civil or mechanical engineering");
    if (note === null) return false;
  }
  const { error } = await sb.from("articles").update({ status, review_note: note }).eq("id", id);
  if (error) { toast(error.message, "error"); return false; }
  toast(status === "approved" ? "Published" : status === "rejected" ? "Rejected" : "Updated");
  return true;
}

async function deleteArticle(id) {
  if (!confirm("Delete this article permanently?")) return false;
  const { data: a } = await sb.from("articles").select("media,body,is_bot").eq("id", id).maybeSingle();
  const { error } = await sb.from("articles").delete().eq("id", id);
  if (error) { toast(error.message, "error"); return false; }
  const paths = a && !a.is_bot ? articleFilePaths(a) : (a?.media || []).map((m) => m.path).filter(Boolean);
  if (paths.length) await sb.storage.from("media").remove(paths);
  toast("Deleted");
  return true;
}

// ------------------------------------------------------------------ article helpers
// Where an item comes from, worked out from its link (collected items) or its author (member articles).
const SOURCE_NAMES = [
  [/mdpi\.com/, "MDPI open-access journals", "research"],
  [/nature\.com/, "Nature journals", "research"],
  [/sciencedaily\.com/, "ScienceDaily", "rnd"],
  [/techxplore\.com/, "Tech Xplore", "rnd"],
  [/news\.mit\.edu/, "MIT News", "rnd"],
  [/ethz\.ch/, "ETH Zürich", "rnd"],
  [/nist\.gov/, "NIST", "rnd"],
  [/ipwatchdog\.com/, "IPWatchdog", "patent"],
];
function sourceInfo(a) {
  if (!a.is_bot) return { name: a.author?.full_name || "Member", kind: "member", label: "Article" };
  const url = a.source_url || "";
  for (const [re, name, kind] of SOURCE_NAMES) if (re.test(url)) return { name, kind, label: kindLabel(kind) };
  const patent = /patent/i.test(a.title || "");
  // Body of other collected items ends with "*Source: Name. …*"
  const m = (a.body || "").match(/\*Source: ([^.*]+)\./) || (a.body || "").match(/\*\*Source:\*\* ([^\n]+)/);
  return { name: m ? m[1] : "Engineering press", kind: patent ? "patent" : "rnd", label: kindLabel(patent ? "patent" : "rnd") };
}
const kindLabel = (k) => ({ research: "Research paper", rnd: "R&D news", patent: "Patent & invention", member: "Article" })[k];
const initials = (name) => (name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
const readMins = (a) => a.mins || Math.max(1, Math.round(((a.body || "") + " " + (a.summary || "")).split(/\s+/).length / 230));
// Research papers from the bot start with "**Authors:** A, B, C et al." — shown in the byline instead
function splitAuthors(body) {
  const m = String(body || "").match(/^\*\*Authors:\*\*\s*(.+)\n+/);
  // "**Abstract**" becomes a small heading, so the drop cap falls on the first real sentence
  const rest = (m ? body.slice(m[0].length) : String(body || "")).replace(/^\*\*Abstract\*\*\s*\n/, "### Abstract\n");
  return { authors: m ? m[1].trim() : "", body: rest };
}
// Key highlights: the sentences that carry results, numbers and findings (kept in step with bot/build_pages.mjs)
const HL_WORDS = /\b(result|show|found|find|reveal|demonstrat|develop|propos|novel|new|improv|increas|reduc|decreas|enhanc|achiev|outperform|significant|efficien|first|enabl|conclu|lower|higher|faster|cheaper|stronger)\w*/gi;
function highlightsOf(body) {
  if (/^> \[!KEY\]/m.test(body || "")) return []; // the author wrote their own key takeaways
  const text = String(body || "")
    .replace(/^```[\s\S]*?^```[ \t]*$/gm, "").replace(/^> \[!\w+\]/gm, "")
    .replace(/^\*\*Authors:\*\*.*$/m, "").replace(/\*\*Abstract\*\*/g, "")
    .replace(/^\*(Published in|Source:)[\s\S]*?\*\s*$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`|]+/g, " ").replace(/\s+/g, " ").trim();
  const sents = (text.match(/[^.!?]+(?:[.!?](?![\s"”’)]|$)[^.!?]*)*[.!?]+["”’)]?(?=\s|$)/g) || [])
    .map((x) => x.trim()).filter((x) => x.length >= 50 && x.length <= 320);
  if (sents.length < 4) return [];
  const n = Math.min(4, Math.ceil(sents.length / 2));
  return sents
    .map((x, i) => ({ x, i, score: (/\d/.test(x) ? 2 : 0) + (/%|percent|times|fold/i.test(x) ? 1 : 0) + Math.min(3, (x.match(HL_WORDS) || []).length) + (i === 0 ? 1.5 : 0) }))
    .sort((p, q) => q.score - p.score).slice(0, n).sort((p, q) => p.i - q.i).map((p) => p.x);
}
const isImage = (m) => m && m.type === "image" && safeUrl(m.url);

// Safe text for a PostgREST or() filter
const cleanQ = (q) => q.replace(/[%_,()*\\"]/g, " ").trim();

// Articles shown in part to visitors who aren't signed in (like Medium)
const PREVIEW_SHARE = 0.4;
function previewOf(body) {
  body = body || "";
  if (body.length < 700) return { text: body, cut: false };
  const target = body.length * PREVIEW_SHARE;
  const out = [];
  let len = 0;
  for (const b of body.split(/\n{2,}/)) {
    if (len + b.length <= target) { out.push(b); len += b.length; continue; }
    // Take whole sentences of this paragraph until the preview is long enough
    let part = "";
    for (const s of b.match(/[^.!?।。]+[.!?।。]+["”’)]?\s*|.+$/g) || [b]) {
      if (len + part.length >= target && part) break;
      part += s;
    }
    if (part.trim() && part.length < b.length) out.push(part.trim() + " …");
    else if (part.trim()) out.push(part);
    break;
  }
  const text = out.join("\n\n");
  return text.length < body.length - 20 ? { text, cut: true } : { text: body, cut: false };
}

// What each home tab means (shown as a tooltip and under the tabs when active)
const CAT_INFO = {
  civil: "Civil engineering: structures, geotechnics, transport, water, environment, construction and building materials.",
  mechanical: "Mechanical engineering: thermal, design, manufacturing, vehicles, robotics, fluids, HVAC, energy and materials.",
};
const KIND_INFO = {
  research: "Research papers: peer-reviewed, open-access papers from MDPI journals, with the abstract, figures and usually the full text.",
  rnd: "R&D news: new discoveries and technology from university and government labs (MIT, ETH Zürich, NIST, ScienceDaily, Tech Xplore), summarised with a link to the full story.",
  patent: "Patents: newly granted patents and inventions in civil and mechanical engineering from around the world.",
  member: "Member articles: written by CoreEngineers members (students and engineers) and checked by our editors before publishing.",
  foryou: "For you: your specialization, the topics you have been reading and the authors you follow.",
  following: "Following: new articles from the authors you follow. Follow someone from their profile or the end of their article.",
};

// Profile photo, or initials when there is none
function avatarHtml(p, name, cls = "") {
  const url = p?.avatar_url && safeUrl(p.avatar_url);
  return url
    ? `<img class="avatar ${cls}" src="${esc(url)}" alt="" loading="lazy">`
    : `<span class="avatar ${cls}">${esc(initials(name || p?.full_name))}</span>`;
}

// ------------------------------------------------------------------ pages
function articleCard(a, words = []) {
  const s = sourceInfo(a);
  const img = (a.media || []).find(isImage) || (a.is_bot ? null : bodyImage(a.body));
  const authorHref = !a.is_bot && a.author_id ? `#/u/${a.author_id}` : "";
  return `<article class="card ${img ? "has-thumb" : ""}">
    ${img ? `<a class="thumb" href="#/article/${a.id}" tabindex="-1" aria-hidden="true"><img src="${esc(safeUrl(img.url))}" alt="" loading="lazy" referrerpolicy="no-referrer"></a>` : ""}
    <div class="who">
      ${avatarHtml(a.is_bot ? null : a.author, s.name, `sm ${a.is_bot ? "src" : ""}`)}
      ${authorHref ? `<a class="who-name" href="${authorHref}">${esc(s.name)}</a>` : `<span>${esc(s.name)}</span>`}
      ${!a.is_bot && a.author?.college ? `<span class="muted">· ${esc(a.author.college)}</span>` : ""}
    </div>
    <h2 dir="auto"><a href="#/article/${a.id}">${markWords(esc(a.title), words)}</a></h2>
    ${a.summary ? `<p dir="auto">${markWords(esc(a.summary), words)}</p>` : ""}
    <div class="foot">
      <span class="kindtag ${s.kind}">${s.label}</span>
      <span class="tag ${a.category}">${catLabel(a.category)}</span>
      ${a.specialization ? `<a class="spec" href="#/?cat=${a.category}&spec=${encodeURIComponent(a.specialization)}">${esc(a.specialization)}</a>` : ""}
      <span>${fmtDate(a.published_at)}</span>
      <span>${readMins(a)} min read</span>
      ${saveButton(a.id)}
      ${isAdmin() ? `<button class="linkish admin-del" data-del-card="${a.id}" title="Admin: delete this article">Delete</button>` : ""}
    </div>
  </article>`;
}

// Static home feed written by bot/build_pages.mjs (refreshed every 6 hours and after each bot run).
// Used for the unfiltered home list so most visits don't touch the database; stale or missing → live query.
const FEED_MAX_AGE = 12 * 3600 * 1000;
let feedPromise = null;
function loadFeed() {
  feedPromise ||= fetch("feed.json", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .then((f) => (f && Array.isArray(f.items) && Date.now() - new Date(f.generated_at) < FEED_MAX_AGE ? f : null))
    .catch(() => null);
  return feedPromise;
}

async function pageHome() {
  const p = qs();
  const f = { cat: p.get("cat") || "", spec: p.get("spec") || "", kind: p.get("kind") || "", q: p.get("q") || "" };
  if (!SPECIALIZATIONS[f.cat]) { f.cat = ""; f.spec = ""; }
  if (!["research", "rnd", "patent", "member", "following", "foryou"].includes(f.kind) || (f.kind === "following" && !state.session) || (f.kind === "foryou" && !state.me)) f.kind = "";
  const page = Math.max(0, parseInt(p.get("page") || "0", 10) || 0);
  const link = (o) => {
    const n = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...f, ...o })) if (v) n.set(k, v);
    const s = n.toString();
    return "#/" + (s ? "?" + s : "");
  };
  const tab = (label, o, active, tip = "") =>
    `<a class="tab ${active ? "active" : ""}" href="${link({ ...o, page: "" })}"${tip ? ` title="${esc(tip)}"` : ""}>${label}</a>`;
  const note = [f.cat && CAT_INFO[f.cat], f.kind && KIND_INFO[f.kind]].filter(Boolean);
  const gsInput = document.querySelector("#global-search input");
  if (gsInput) gsInput.value = f.q;

  const hero = state.session || f.q || f.cat || f.kind || page ? "" : `
    <section class="hero"><div class="hero-in">
      <p class="eyebrow">Est. 2026 · Civil &amp; Mechanical · Reviewed by editors</p>
      <h1>Engineering<br>research &amp; ideas</h1>
      <p>A place to read, write and discuss civil and mechanical engineering, from new research to hands-on know-how.</p>
      <a class="btn big" href="#/register">Start reading free</a>
      <ol class="steps">
        <li>Read research, R&amp;D news and member articles</li>
        <li>Join free and write in any language</li>
        <li>Editors review member articles before they go live</li>
        <li>Comment and ask questions</li>
      </ol>
    </div></section>`;

  const chips = (cat) => SPECIALIZATIONS[cat]
    .map((s) => `<a class="spec" href="#/?cat=${cat}&spec=${encodeURIComponent(s)}">${esc(s.replace(" Engineering", ""))}</a>`).join("");

  view(`${hero}
    <div class="home">
      <div class="feed">
        <div class="tabs">
          ${tab("All", { cat: "", spec: "", ...(f.kind === "foryou" ? { kind: "" } : {}) }, !f.cat && f.kind !== "foryou", "Civil and mechanical together")}
          ${state.me ? tab("For you", { cat: "", spec: "", kind: f.kind === "foryou" ? "" : "foryou" }, f.kind === "foryou", KIND_INFO.foryou) : ""}
          ${tab("Civil", { cat: "civil", spec: "" }, f.cat === "civil", CAT_INFO.civil)}
          ${tab("Mechanical", { cat: "mechanical", spec: "" }, f.cat === "mechanical", CAT_INFO.mechanical)}
          <span class="sep"></span>
          ${tab("Research papers", { kind: f.kind === "research" ? "" : "research" }, f.kind === "research", KIND_INFO.research)}
          ${tab("R&amp;D news", { kind: f.kind === "rnd" ? "" : "rnd" }, f.kind === "rnd", KIND_INFO.rnd)}
          ${tab("Patents", { kind: f.kind === "patent" ? "" : "patent" }, f.kind === "patent", KIND_INFO.patent)}
          ${tab("Member articles", { kind: f.kind === "member" ? "" : "member" }, f.kind === "member", KIND_INFO.member)}
          ${state.session ? tab("★ Following", { kind: f.kind === "following" ? "" : "following" }, f.kind === "following", KIND_INFO.following) : ""}
        </div>
        ${note.length ? `<p class="tab-note">${note.map(esc).join(" ")}</p>` : ""}
        ${f.cat ? `<div class="filters"><select id="spec" aria-label="Specialization">
            <option value="">All ${catLabel(f.cat).toLowerCase()} specializations</option>
            ${SPECIALIZATIONS[f.cat].map((s) => `<option ${s === f.spec ? "selected" : ""}>${esc(s)}</option>`).join("")}
          </select></div>` : ""}
        ${f.q ? `<p class="searching" id="searching">Searching for <b>${esc(f.q)}</b>… · <a href="${link({ q: "", page: "" })}">clear search</a></p>` : ""}
        <section id="continue" class="continue" hidden></section>
        <section id="featured" class="featured" hidden></section>
        <div id="list" class="list"><p class="muted">Loading…</p></div>
        <div id="pager" class="pager"></div>
      </div>
      <aside class="side">
        <section>
          <h4>Civil specializations</h4>
          <div class="chips">${chips("civil")}</div>
        </section>
        <section>
          <h4>Mechanical specializations</h4>
          <div class="chips">${chips("mechanical")}</div>
        </section>
        <section class="sources-sec">
          <h4>Research sources we follow</h4>
          <ul class="sources">
            <li><span class="avatar sm src">MD</span><a href="https://www.mdpi.com/about/openaccess" target="_blank" rel="noopener">MDPI open-access journals</a></li>
            <li><span class="avatar sm src">MI</span><a href="https://news.mit.edu/" target="_blank" rel="noopener">MIT News</a></li>
            <li><span class="avatar sm src">ET</span><a href="https://ethz.ch/en/news-and-events/eth-news.html" target="_blank" rel="noopener">ETH Zürich</a></li>
            <li><span class="avatar sm src">SD</span><a href="https://www.sciencedaily.com/news/matter_energy/engineering/" target="_blank" rel="noopener">ScienceDaily</a></li>
            <li><span class="avatar sm src">TX</span><a href="https://techxplore.com/" target="_blank" rel="noopener">Tech Xplore</a></li>
            <li><span class="avatar sm src">NA</span><a href="https://www.nature.com/subjects/civil-engineering" target="_blank" rel="noopener">Nature journals</a></li>
            <li><span class="avatar sm src">UN</span><a href="https://www.cam.ac.uk/research/news" target="_blank" rel="noopener">University labs: Cambridge, Caltech, Purdue, Toronto, Illinois, NC State</a></li>
            <li><span class="avatar sm src">NI</span><a href="https://www.nist.gov/news-events/news" target="_blank" rel="noopener">NIST</a></li>
            <li><span class="avatar sm src">IP</span><a href="https://ipwatchdog.com/" target="_blank" rel="noopener">IPWatchdog (patents)</a></li>
          </ul>
        </section>
        <p class="fine">Research abstracts are republished under their open licences. News items link to the original story.</p>
      </aside>
    </div>`);

  document.getElementById("spec")?.addEventListener("change", (e) => {
    location.hash = link({ spec: e.target.value, page: "" });
  });

  if (!page && !f.cat && !f.kind && !f.q) drawContinue();

  // Admins always see live data (so deletes and approvals show at once)
  const feed = !f.cat && !f.kind && !f.q && !isAdmin() ? await loadFeed() : null;
  const fromFeed = feed && ((page + 1) * PAGE_SIZE <= feed.items.length || feed.items.length === feed.total);
  const q = cleanQ(f.q);
  const followIds = /^(following|foryou)$/.test(f.kind) ? [...(await loadMyFollows())] : [];
  // Topics for "For you": the member's specialization, then what they opened lately on this device
  const topics = [...new Set([state.me?.specialization, ...Object.values(store.get("ce_read", {})).sort((x, y) => y.at - x.at).map((r) => r.topic)])]
    .filter((s) => Object.values(SPECIALIZATIONS).flat().includes(s)).slice(0, 4);
  // mode "fts": full-text search (finds word forms in the whole text); "like": plain matching, also for parts of words
  const build = (mode) => {
    let query = sb
      .from("articles")
      .select("id,title,summary,body,category,specialization,is_bot,source_url,media,published_at,author_id,author:profiles!articles_author_id_fkey(full_name,college,avatar_url)", { count: "exact" })
      .eq("status", "approved")
      .order("published_at", { ascending: false })
      .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
    if (f.cat) query = query.eq("category", f.cat);
    if (f.spec) query = query.eq("specialization", f.spec);
    if (f.kind === "member") query = query.eq("is_bot", false);
    if (f.kind === "following") query = query.in("author_id", followIds.length ? followIds : ["00000000-0000-0000-0000-000000000000"]);
    if (f.kind === "foryou") {
      const any = [topics.length && `specialization.in.(${topics.map((s) => `"${s}"`).join(",")})`, followIds.length && `author_id.in.(${followIds.slice(0, 200).join(",")})`].filter(Boolean);
      query = any.length ? query.or(any.join(",")) : query.eq("category", streamCat(state.me.stream));
      query = query.or(`author_id.is.null,author_id.neq.${state.me.id}`); // not your own
    }
    if (f.kind === "research") query = query.eq("is_bot", true).or("source_url.ilike.%mdpi.com%,source_url.ilike.%nature.com%");
    if (f.kind === "patent") query = query.eq("is_bot", true).or("title.ilike.%patent%,source_url.ilike.%ipwatchdog%");
    if (f.kind === "rnd") query = query.eq("is_bot", true).not("source_url", "ilike", "%mdpi.com%").not("source_url", "ilike", "%nature.com%").not("title", "ilike", "%patent%");
    if (q && mode === "fts") query = query.textSearch("fts", q, { type: "websearch", config: "english" });
    if (q && mode === "like") for (const w of searchWords(q).length ? searchWords(q) : [q])
      query = query.or(`title.ilike.%${w}%,summary.ilike.%${w}%,specialization.ilike.%${w}%`);
    return query;
  };

  let res = fromFeed
    ? { data: feed.items.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE), count: feed.total }
    : await build(q ? "fts" : "");
  // feed.json is rebuilt every few hours: add anything published since then to the top of page 1
  if (fromFeed && page === 0 && feed.generated_at) {
    const { data: fresh } = await build("").gt("published_at", feed.generated_at);
    const known = new Set(res.data.map((x) => x.id));
    const add = (fresh || []).filter((x) => !known.has(x.id));
    if (add.length) res = { data: [...add, ...res.data], count: res.count + add.length };
  }
  // No full-text index yet (004 not run) or nothing found as whole words: try plain matching
  if (q && !fromFeed && (res.error || !res.data?.length)) res = await build("like");
  const { data, count, error } = res;
  if (error) throw error;
  const list = document.getElementById("list");
  const words = searchWords(f.q);
  if (f.q) document.getElementById("searching").innerHTML =
    `<b>${count || 0}</b> result${count === 1 ? "" : "s"} for <b>${esc(f.q)}</b> · <a href="${link({ q: "", page: "" })}">clear search</a>`;
  list.innerHTML = data.length
    ? data.map((a) => articleCard(a, words)).join("")
    : f.kind === "following" && !followIds.length
      ? `<div class="empty"><p>You're not following anyone yet.</p><p class="small">Open a member's profile, or scroll to the end of an article you liked, and click <b>+ Follow</b>. Their new articles will show up here.</p><a class="btn" href="${link({ kind: "member", page: "" })}">Browse member articles</a></div>`
      : f.kind === "foryou"
        ? `<div class="empty"><p>No articles in your topics yet.</p><p class="small">Set your specialization on your profile, or follow authors you like.</p><a class="btn" href="#/profile">Edit profile</a> <a class="btn ghost" href="#/">All articles</a></div>`
      : `<div class="empty"><p>Nothing found.</p><p class="small">Try another specialization or tab${f.q ? ", or a different search" : ""}.</p></div>`;
  if (!page && !f.cat && !f.kind && !f.q) loadFeatured(list);
  list.addEventListener("click", async (e) => {
    const id = e.target.dataset.delCard;
    if (id && (await deleteArticle(id))) pageHome();
  });

  const pages = Math.ceil((count || 0) / PAGE_SIZE);
  if (pages > 1) {
    document.getElementById("pager").innerHTML = `
      ${page > 0 ? `<a class="btn ghost" href="${link({ page: String(page - 1) })}">← Newer</a>` : "<span></span>"}
      <span class="muted small">Page ${page + 1} of ${pages}</span>
      ${page < pages - 1 ? `<a class="btn ghost" href="${link({ page: String(page + 1) })}">Older →</a>` : "<span></span>"}`;
  }
}

// Editor's picks (supabase/008_featured.sql) above the newest articles on the first home page
async function loadFeatured(list) {
  const box = document.getElementById("featured");
  if (!box) return;
  const { data, error } = await sb
    .from("articles")
    .select("id,title,summary,body,category,specialization,is_bot,source_url,media,published_at,author_id,author:profiles!articles_author_id_fkey(full_name,college,avatar_url)")
    .eq("status", "approved").eq("featured", true)
    .order("published_at", { ascending: false }).limit(3);
  if (error || !data?.length) return; // column not there yet, or nothing featured
  box.innerHTML = `<h3 class="feat-h">★ Editor's picks</h3>${data.map((a) => articleCard(a)).join("")}`;
  box.hidden = false;
  // don't show the same article twice
  for (const a of data) list.querySelector(`.card a[href="#/article/${a.id}"]`)?.closest(".card")?.remove();
}

async function pageArticle(id) {
  view(`<p class="muted">Loading…</p>`);
  let { data: a, error } = online() ? await sb.from("articles").select(ARTICLE_COLS).eq("id", id).maybeSingle() : { error: new Error("offline") };
  let copy = false; // reading the copy on this device
  if (error) {
    a = await offlineArticle(id);
    copy = !!a;
    if (!a && !online()) return view(`<div class="empty"><p>You're offline, and this article isn't saved on this device.</p><a class="btn" href="#/saved">Saved articles</a></div>`);
    if (!a) throw error;
  }
  if (!a) return view(`<div class="empty"><p>This article doesn't exist or hasn't been published yet.</p></div>`);

  document.title = `${a.title} | ${CONFIG.SITE_NAME}`;
  const mine = state.me && a.author_id === state.me.id;
  const s = sourceInfo(a);
  const sub = a.is_bot
    ? `${s.label}${a.specialization ? ` · ${esc(a.specialization)}` : ""}`
    : a.author
      ? `${esc(a.author.specialization || a.author.stream)} · ${esc(a.author.college)} (${a.author.year_of_passing})`
      : "Former member";
  const src = a.source_url && safeUrl(a.source_url);

  const { authors, body: text } = splitAuthors(a.body);
  const images = (a.media || []).filter(isImage);
  const cover = images[0];
  const rest = (a.media || []).filter((m) => m !== cover);
  const highlights = highlightsOf(text);
  const when = fmtDate(a.published_at || a.created_at);

  // Visitors who aren't signed in see the first part of longer articles
  const gated = !state.session && !(copy && offlineIndex()[id]?.full) && a.status === "approved";
  const pv = gated ? previewOf(text) : { text, cut: false };
  a._shown = pv.text;

  const info = [
    ["Type", s.label],
    ["Field", `${catLabel(a.category)} engineering`],
    a.specialization && ["Topic", `<a href="#/?cat=${a.category}&spec=${encodeURIComponent(a.specialization)}">${esc(a.specialization)}</a>`],
    ["Published", when],
    ["Reading time", `${readMins(a)} min`],
    a.is_bot && ["Source", esc(s.name)],
    a.is_bot && (a.body || "").match(/\*Published in (.+?) \(MDPI\)/) && ["Journal", esc(a.body.match(/\*Published in (.+?) \(MDPI\)/)[1])],
    a.is_bot && s.kind === "research" && ["Licence", `<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>`],
  ].filter(Boolean);
  const aboutAuthor = a.is_bot
    ? (authors
      ? `<p><b>Authors</b><br>${esc(authors)}</p><p class="muted small">Summary of an open-access paper, shared with credit to its authors.</p>`
      : `<p class="muted small">Summary of a story from <b>${esc(s.name)}</b>. The full story is on their site.</p>`)
    : a.author
      ? `<div class="about-author">${avatarHtml(a.author, a.author.full_name, "lg")}<div>
           <p><a href="#/u/${a.author_id}"><b>${esc(a.author.full_name)}</b></a>${a.author.college_verified ? ` <span class="badge">✓ verified</span>` : ""}</p>
           ${a.author.headline ? `<p class="small">${esc(a.author.headline)}</p>` : ""}</div></div>
         <p class="small">${esc(a.author.specialization || a.author.stream)}<br>${esc(a.author.college)}<br>Class of ${esc(a.author.year_of_passing)}</p>
         <p class="small"><a href="#/u/${a.author_id}">View profile and all articles →</a></p>
         <p>${followButton(a.author_id)}</p>`
      : `<p class="muted small">This member has left ${esc(CONFIG.SITE_NAME)}.</p>`;
  const shareUrl = encodeURIComponent(location.href), shareText = encodeURIComponent(a.title);

  view(`<article class="read wide">
    <div class="read-bar" id="read-bar" aria-hidden="true"></div>
    ${isAdmin() && !copy ? adminBarHtml(a) : ""}
    ${a.status === "pending" && !isAdmin() ? `<div class="notice">⏳ <b>Waiting for review.</b> Only you and the editors can see this page until it's approved.</div>` : ""}
    ${a.status === "rejected" && !isAdmin() ? `<div class="notice rejected"><b>Not published.</b>${a.review_note ? ` Reason: ${esc(a.review_note)}.` : ""} Edit the article and submit it again.</div>` : ""}
    <header class="read-head">
      <div class="meta">
        <span class="kindtag ${s.kind}">${s.label}</span>
        <span class="tag ${a.category}">${catLabel(a.category)}</span>
        ${a.specialization ? `<a class="spec" href="#/?cat=${a.category}&spec=${encodeURIComponent(a.specialization)}">${esc(a.specialization)}</a>` : ""}
      </div>
      <h1 id="t-title" dir="auto">${esc(a.title)}</h1>
      ${a.summary && !text.includes(a.summary.replace(/…$/, "")) ? `<p class="lead" id="t-summary" dir="auto">${esc(a.summary)}</p>` : ""}
      <div class="byline">
        ${avatarHtml(a.is_bot ? null : a.author, s.name, a.is_bot ? "src" : "")}
        <div>
          <div class="name">${!a.is_bot && a.author ? `<a href="#/u/${a.author_id}">${esc(s.name)}</a>` : esc(s.name)}${!a.is_bot && a.author?.college_verified ? ` <span class="badge" title="College verified by the editors">✓ verified</span>` : ""}</div>
          <div class="sub">${authors ? `By ${esc(authors)}<br>` : ""}${sub} · ${readMins(a)} min read · ${when}</div>
        </div>
        ${a.status === "approved" ? saveButton(a.id, "big") : ""}
      </div>
    </header>
    ${cover ? `<figure class="cover"><img src="${esc(safeUrl(cover.url))}" alt="${esc(cover.name || a.title)}" referrerpolicy="no-referrer"><figcaption>${esc(cover.name || "")}</figcaption></figure>` : ""}
    <div class="read-grid">
      <div class="read-main">
        ${highlights.length ? `<section class="highlights"><h3>Key highlights</h3><ul>${highlights.map((h) => `<li dir="auto">${esc(h)}</li>`).join("")}</ul></section>` : ""}
        <div class="translate-bar">
          <span>🌐 Read in</span>
          <select id="t-lang" aria-label="Language to read in">${LANGUAGES.map(([c, n]) => `<option value="${c}" ${c === preferredLang() ? "selected" : ""}>${n}</option>`).join("")}</select>
          <button class="btn small ghost" id="t-go" type="button">Translate</button>
          <button class="btn small ghost" id="t-orig" type="button" hidden>Show original</button>
          <span id="t-status" class="small"></span>
          <span class="grow"></span>
          <span class="ts" role="group" aria-label="Text size"><button type="button" id="ts-down" aria-label="Smaller text" title="Smaller text">A−</button><button type="button" id="ts-up" aria-label="Larger text" title="Larger text">A+</button><button type="button" data-theme-toggle title="Light or dark mode" aria-label="Switch between light and dark mode"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg></button></span>
        </div>
        <button type="button" class="resume" id="resume" hidden></button>
        <details class="toc-top" id="toc-top" hidden><summary>In this article</summary><div class="toc-in"></div></details>
        <div class="prose ${a.is_bot ? "dropcap" : ""}" id="t-body" dir="auto">${mdArticle(pv.text)}</div>
        ${pv.cut ? `<div class="gate-fade"></div>
          <div class="gate-box">
            <h3>Keep reading for free</h3>
            <p>Join CoreEngineers to read the full article, see all photos, comment and translate it into your language.</p>
            <a class="btn big" href="#/register">Join free</a> <a class="btn big ghost" href="#/login">Sign in</a>
          </div>` : renderMedia(rest)}
        ${src && !pv.cut ? `<div class="source-box"><span>${a.is_bot ? `From <b>${esc(s.name)}</b>` : "Reference"}</span>
          <a class="btn small" href="${esc(src)}" target="_blank" rel="noopener">${s.kind === "research" ? "Read the full paper" : "Read the full story"} ↗</a></div>` : ""}
        ${a.status === "approved" && !pv.cut ? `<div class="react" id="react" hidden></div>` : ""}
        <div class="actions">
          ${mine && !a.is_bot ? `<a class="btn ghost" href="#/edit/${a.id}">Edit</a>` : ""}
          ${mine && !isAdmin() ? `<button class="btn danger" data-act="delete">Delete</button>` : ""}
        </div>
        ${a.status === "approved" ? `<section class="comments" id="comments"><h3>Comments</h3><div id="comment-list"><p class="muted">Loading…</p></div></section>` : ""}
      </div>
      <aside class="read-side">
        <section class="side-box toc-side" id="toc-side" hidden><h4>In this article</h4><div class="toc-in"></div></section>
        <section class="side-box"><h4>${a.is_bot ? "About this paper" : "About the author"}</h4>${aboutAuthor}</section>
        <section class="side-box"><h4>Article info</h4><dl class="facts">${info.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl></section>
        <section class="side-box"><h4>Share</h4><div class="share">
          <a class="btn small ghost" href="https://wa.me/?text=${shareText}%20${shareUrl}" target="_blank" rel="noopener">WhatsApp</a>
          <a class="btn small ghost" href="https://www.linkedin.com/sharing/share-offsite/?url=${shareUrl}" target="_blank" rel="noopener">LinkedIn</a>
          <a class="btn small ghost" href="https://twitter.com/intent/tweet?url=${shareUrl}&text=${shareText}" target="_blank" rel="noopener">X</a>
          <button class="btn small ghost" type="button" id="copy-link">Copy link</button>
        </div></section>
      </aside>
    </div>
    ${a.status === "approved" ? `<section class="related" id="related"></section>` : ""}
  </article>`);
  document.getElementById("copy-link").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(location.href); toast("Link copied"); } catch { toast("Couldn't copy, please copy the address bar", "error"); }
  });
  if (copy) document.getElementById("comment-list").innerHTML = `<p class="muted">Comments need an internet connection.</p>`;
  if (a.status === "approved" && !copy) loadRelated(a);
  if (a.status === "approved" && !copy) loadComments(a.id).then(() => { // from a notification: go to the discussion
    if (qs().get("c")) setTimeout(() => document.getElementById("comments")?.scrollIntoView(), 500);
  });
  if (a.status === "approved" && !copy) loadReactions(a);
  if (!copy) wireFollow(app);
  setupTranslate(a);
  setupReading(a, pv);
  if (isAdmin() && !copy) wireAdminBar(a);

  app.querySelectorAll("[data-act]").forEach((b) =>
    b.addEventListener("click", async () => {
      const act = b.dataset.act;
      if (act === "delete") { if (await deleteArticle(a.id)) location.hash = isAdmin() ? "#/admin/articles" : "#/mine"; }
      else if (await setStatus(a.id, act)) pageArticle(a.id);
    })
  );
}

// ------------------------------------------------------------------ admin toolbar on the article page
// Review mode (#/article/<id>?review=1) walks through the review queue with ← → and "Approve & next".
function adminBarHtml(a) {
  const review = qs().get("review") === "1";
  const st = { approved: "Published", pending: "Waiting for review", rejected: "Rejected / unpublished" }[a.status];
  const imgs = (a.media || []).filter(isImage);
  return `<div class="adminbar" id="adminbar">
    <div class="ab-row">
      <span class="ab-status st-${a.status}">${st}</span>
      ${a.featured ? `<span class="ab-feat">★ Featured</span>` : ""}
      <span class="small muted" id="ab-stats"></span>
      <span class="ab-sp"></span>
      ${review ? `<span class="ab-nav"><button class="btn ghost small" data-ab="prev" title="Previous (←)" aria-label="Previous">←</button><span class="small" id="ab-pos">…</span><button class="btn ghost small" data-ab="next" title="Next (→)" aria-label="Next">→</button></span>` : ""}
      ${a.status !== "approved" ? `<button class="btn small" data-ab="approve">${review ? "Approve &amp; next" : "Publish"}</button>` : ""}
      ${a.status === "pending" ? `<button class="btn ghost small" data-ab="reject">${review ? "Reject &amp; next…" : "Reject…"}</button>` : ""}
      ${a.status === "approved" ? `<button class="btn ghost small" data-ab="unpublish">Unpublish</button>` : ""}
      ${"featured" in a && a.status === "approved" ? `<button class="btn ghost small" data-ab="feature" title="Show it at the top of the home page">${a.featured ? "★ Unfeature" : "☆ Feature"}</button>` : ""}
      <button class="btn ghost small" data-ab="edit">✎ Quick edit</button>
      ${!a.is_bot ? `<a class="btn ghost small" href="#/edit/${a.id}">Full editor</a>` : ""}
      <button class="btn danger small" data-ab="delete">Delete</button>
    </div>
    ${a.status === "rejected" && a.review_note ? `<p class="small ab-note">Reason given: ${esc(a.review_note)}</p>` : ""}
    <form class="ab-panel" id="ab-reject" hidden>
      <p><b>Why is it rejected?</b> <span class="small muted">The author will see this.</span></p>
      <div class="ab-chips">${REJECT_REASONS.map((r) => `<button type="button" class="ab-chip" data-reason="${esc(r)}">${esc(r)}</button>`).join("")}</div>
      <textarea name="note" rows="2" maxlength="300" required placeholder="Pick a reason above or write your own"></textarea>
      <div class="ab-btns"><button class="btn danger small">Reject${review ? " &amp; next" : ""}</button><button type="button" class="btn ghost small" data-ab="close">Cancel</button></div>
    </form>
    <form class="ab-panel" id="ab-edit" hidden>
      <label>Title<input name="title" required minlength="5" maxlength="200" value="${esc(a.title)}"></label>
      <label>Summary <span class="small muted">shown on cards and in Google</span><textarea name="summary" rows="3" maxlength="500">${esc(a.summary || "")}</textarea></label>
      <div class="ab-2">
        <label>Field<select name="category">${["civil", "mechanical"].map((c) => `<option value="${c}" ${c === a.category ? "selected" : ""}>${catLabel(c)}</option>`).join("")}</select></label>
        <label>Specialization<select name="specialization"></select></label>
      </div>
      ${imgs.length > 1 ? `<fieldset class="ab-covers"><legend>Cover photo</legend>${imgs.map((m, i) => `<label class="ab-cover"><input type="radio" name="cover" value="${i}" ${i === 0 ? "checked" : ""}><img src="${esc(safeUrl(m.url))}" alt="" loading="lazy" referrerpolicy="no-referrer"></label>`).join("")}</fieldset>` : ""}
      <div class="ab-btns"><button class="btn small">Save changes</button><button type="button" class="btn ghost small" data-ab="close">Cancel</button>${!a.is_bot ? `<a class="small" href="#/edit/${a.id}">Edit the text in the full editor →</a>` : ""}</div>
    </form>
  </div>`;
}

async function wireAdminBar(a) {
  const bar = document.getElementById("adminbar");
  if (!bar) return;
  const review = qs().get("review") === "1";
  const panels = { reject: bar.querySelector("#ab-reject"), edit: bar.querySelector("#ab-edit") };
  const open = (k) => {
    for (const [n, p] of Object.entries(panels)) p.hidden = n !== k || !p.hidden;
    if (k && !panels[k].hidden) panels[k].querySelector("textarea, input")?.focus();
  };

  // Field → specialization list
  const ef = panels.edit;
  const fillSpec = () => {
    const c = ef.category.value;
    ef.specialization.innerHTML = `<option value="">General ${catLabel(c).toLowerCase()}</option>` +
      SPECIALIZATIONS[c].map((s) => `<option ${s === a.specialization ? "selected" : ""}>${esc(s)}</option>`).join("");
  };
  fillSpec();
  ef.category.addEventListener("change", fillSpec);

  // Review queue: position, previous / next
  let ids = [];
  if (review) {
    const { data } = await sb.from("articles").select("id").eq("status", "pending").order("created_at", { ascending: true }).limit(500);
    ids = (data || []).map((r) => r.id);
    const i = ids.indexOf(a.id);
    const pos = bar.querySelector("#ab-pos");
    if (pos) pos.textContent = i < 0 ? `${ids.length} waiting` : `${i + 1} of ${ids.length}`;
  }
  const go = (id) => { location.hash = id ? `#/article/${id}?review=1` : "#/admin/review"; };
  const step = (dir) => {
    const i = ids.indexOf(a.id);
    const id = i < 0 ? ids[0] : ids[i + dir];
    if (id) go(id); else toast(dir > 0 ? "That was the last one in the queue" : "This is the first one in the queue");
  };
  // After approving / rejecting / deleting: next article in the queue, or reload this page
  const done = (msg) => {
    toast(msg);
    if (!review) return pageArticle(a.id);
    const i = ids.indexOf(a.id), rest = ids.filter((x) => x !== a.id);
    const next = i >= 0 ? rest[i] ?? rest[i - 1] : rest[0];
    if (!next) toast("Review queue is empty 🎉");
    go(next);
  };
  const update = async (change) => {
    const { error } = await sb.from("articles").update(change).eq("id", a.id);
    if (error) { toast(error.message, "error"); return false; }
    return true;
  };

  bar.addEventListener("click", async (e) => {
    const chip = e.target.closest("[data-reason]");
    if (chip) { panels.reject.note.value = chip.dataset.reason; panels.reject.note.focus(); return; }
    const b = e.target.closest("[data-ab]");
    if (!b) return;
    const act = b.dataset.ab;
    if (act === "prev" || act === "next") return step(act === "next" ? 1 : -1);
    if (act === "close") return open(null);
    if (act === "reject" || act === "edit") return open(act);
    b.disabled = true;
    if (act === "approve" && (await update({ status: "approved", review_note: null }))) return done("Published");
    if (act === "unpublish" && confirm("Unpublish this article? It moves to \"Rejected / unpublished\" and can be published again later.")
      && (await update({ status: "rejected", review_note: "Unpublished by the editors" }))) return done("Unpublished");
    if (act === "feature" && (await update({ featured: !a.featured }))) { toast(a.featured ? "Removed from featured" : "Featured on the home page"); return pageArticle(a.id); }
    if (act === "delete" && (await deleteArticle(a.id))) {
      if (review) { const rest = ids.filter((x) => x !== a.id), i = ids.indexOf(a.id); return go(i >= 0 ? rest[i] ?? rest[i - 1] : rest[0]); }
      location.hash = "#/admin/articles";
      return;
    }
    b.disabled = false;
  });

  panels.reject.addEventListener("submit", async (e) => {
    e.preventDefault();
    const note = panels.reject.note.value.trim();
    if (note && (await update({ status: "rejected", review_note: note }))) done("Rejected");
  });

  ef.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(ef);
    const change = {
      title: f.get("title").trim(),
      summary: f.get("summary").trim() || null,
      category: f.get("category"),
      specialization: f.get("specialization") || null,
    };
    const imgs = (a.media || []).filter(isImage), pick = imgs[Number(f.get("cover") || 0)];
    if (pick && pick !== imgs[0]) change.media = [pick, ...(a.media || []).filter((m) => m !== pick)];
    if (await update(change)) { toast("Saved"); pageArticle(a.id); }
  });

  if (review) pageKeys = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    if (e.key === "ArrowRight") step(1);
    if (e.key === "ArrowLeft") step(-1);
  };

  // Likes, dislikes and comments
  const [st, cm] = await Promise.all([
    sb.from("article_stats").select("likes,dislikes").eq("article_id", a.id).maybeSingle(),
    sb.from("comments").select("id", { count: "exact", head: true }).eq("article_id", a.id),
  ]);
  const stats = document.getElementById("ab-stats");
  if (stats) stats.textContent = [
    !st.error && `👍 ${st.data?.likes || 0}  👎 ${st.data?.dislikes || 0}`,
    cm.count != null && `💬 ${cm.count}`,
    a.updated_at && `edited ${fmtDate(a.updated_at)}`,
  ].filter(Boolean).join("  ·  ");
}

async function loadRelated(a) {
  const box = document.getElementById("related");
  const cols = "id,title,summary,body,category,specialization,published_at,is_bot,source_url,media,author:profiles!articles_author_id_fkey(full_name,college)";
  let q = sb.from("articles").select(cols).eq("status", "approved").eq("category", a.category).neq("id", a.id)
    .order("published_at", { ascending: false }).limit(4);
  if (a.specialization) q = q.eq("specialization", a.specialization);
  let { data } = await q;
  if ((data || []).length < 2 && a.specialization) // few in this topic: fill from the whole field
    ({ data } = await sb.from("articles").select(cols).eq("status", "approved").eq("category", a.category).neq("id", a.id)
      .order("published_at", { ascending: false }).limit(4));
  if (!box || !data?.length) return;
  box.innerHTML = `<h3 class="ornament">More in ${esc(a.specialization || catLabel(a.category) + " engineering")}</h3>
    <div class="related-grid">${data.map(articleCard).join("")}</div>`;
}

// ------------------------------------------------------------------ translation (read in any language)
// 1) Chrome/Edge built-in on-device Translator API when available (free, private, no limits)
// 2) otherwise the free MyMemory API (https://mymemory.translated.net), which auto-detects the source language
const LANGUAGES = [
  ["en", "English"], ["hi", "हिन्दी Hindi"], ["ta", "தமிழ் Tamil"], ["te", "తెలుగు Telugu"], ["kn", "ಕನ್ನಡ Kannada"],
  ["ml", "മലയാളം Malayalam"], ["mr", "मराठी Marathi"], ["bn", "বাংলা Bengali"], ["gu", "ગુજરાતી Gujarati"],
  ["pa", "ਪੰਜਾਬੀ Punjabi"], ["or", "ଓଡ଼ିଆ Odia"], ["ur", "اردو Urdu"], ["ar", "العربية Arabic"], ["fr", "Français"],
  ["de", "Deutsch"], ["es", "Español"], ["pt", "Português"], ["ru", "Русский"], ["zh", "中文 Chinese"],
  ["ja", "日本語 Japanese"], ["ko", "한국어 Korean"], ["id", "Bahasa Indonesia"], ["tr", "Türkçe"], ["it", "Italiano"],
];
const preferredLang = () => {
  const saved = localStorage.getItem("readLang");
  const nav = (navigator.language || "en").slice(0, 2);
  return saved || (LANGUAGES.some(([c]) => c === nav) ? nav : "en");
};

async function detectLang(text) {
  try {
    if ("LanguageDetector" in self) {
      const d = await self.LanguageDetector.create();
      return (await d.detect(text))[0]?.detectedLanguage || null;
    }
  } catch { /* fall through */ }
  return null;
}

// Split text into pieces of at most `max` characters, on paragraph / sentence boundaries.
function chunkText(text, max = 450) {
  const out = [];
  for (const para of text.split(/(\n+)/)) {
    if (/^\n+$/.test(para) || para.length <= max) { out.push(para); continue; }
    let cur = "";
    for (const s of para.match(/[^.!?।。]+[.!?।。]*\s*/g) || [para]) {
      if ((cur + s).length > max && cur) { out.push(cur); cur = ""; }
      if (s.length > max) { for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max)); }
      else cur += s;
    }
    if (cur) out.push(cur);
  }
  return out;
}

async function makeTranslator(sample, target) {
  if ("Translator" in self) {
    try {
      const source = await detectLang(sample);
      if (source === target) return (t) => t;
      if (source && (await self.Translator.availability({ sourceLanguage: source, targetLanguage: target })) !== "unavailable") {
        const tr = await self.Translator.create({ sourceLanguage: source, targetLanguage: target });
        return (t) => tr.translate(t);
      }
    } catch { /* fall back to MyMemory */ }
  }
  return async (t) => {
    const r = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(t)}&langpair=Autodetect|${target}`);
    const j = await r.json();
    if (j.quotaFinished) throw new Error("Today's free translation limit is used up. Please try again tomorrow.");
    const out = j.responseData?.translatedText;
    // Same source and target language, or an error message: keep the original text
    return j.responseStatus === 200 && out && !/^(PLEASE SELECT|INVALID|MYMEMORY WARNING)/i.test(out) ? out : t;
  };
}

async function translateText(text, target, translate) {
  if (!text || !text.trim()) return text;
  const parts = chunkText(text);
  const done = [];
  for (const p of parts) done.push(p.trim() ? await translate(p) : p); // one at a time: kind to the free service
  return done.join("");
}

// Article text: formulas, code, photo links and box markers are kept as they are
async function translateMd(text, target, translate) {
  const parts = String(text || "").split(/(^```[\s\S]*?^```[ \t]*$|^> \[!\w+\][ \t]*$|^!\[[^\]]*\]\([^)]*\)[ \t]*$)/m);
  for (let i = 0; i < parts.length; i += 2) parts[i] = await translateText(parts[i], target, translate);
  return parts.join("");
}

function setupTranslate(a) {
  const go = document.getElementById("t-go"), orig = document.getElementById("t-orig");
  const status = document.getElementById("t-status"), sel = document.getElementById("t-lang");
  const title = document.getElementById("t-title"), summary = document.getElementById("t-summary"), body = document.getElementById("t-body");
  go.addEventListener("click", async () => {
    const target = sel.value;
    localStorage.setItem("readLang", target);
    go.disabled = true;
    status.textContent = "Translating…";
    try {
      const tr = await makeTranslator(`${a.title}. ${a.summary || ""} ${(a.body || "").slice(0, 300)}`, target);
      title.textContent = await translateText(a.title, target, tr);
      if (summary) summary.textContent = await translateText(a.summary, target, tr);
      body.innerHTML = mdArticle(await translateMd(a._shown, target, tr));
      status.textContent = "Machine translation — may not be exact.";
      orig.hidden = false;
    } catch (e) {
      status.textContent = "";
      toast(e.message || "Translation failed", "error");
    } finally {
      go.disabled = false;
    }
  });
  orig.addEventListener("click", () => {
    title.textContent = a.title;
    if (summary) summary.textContent = a.summary;
    body.innerHTML = mdArticle(a._shown);
    status.textContent = "";
    orig.hidden = true;
  });
}

// ------------------------------------------------------------------ comments
async function loadComments(articleId) {
  const box = document.getElementById("comment-list");
  if (!box) return;
  const { data, error } = await sb
    .from("comments")
    .select("id,body,created_at,author_id,author:profiles(full_name,college_verified)")
    .eq("article_id", articleId)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) { box.innerHTML = `<p class="muted">Comments could not be loaded.</p>`; return; }

  const list = data.length
    ? data.map((c) => `<div class="comment">
        <div class="comment-head">${c.author ? `<a href="#/u/${c.author_id}"><b>${esc(c.author.full_name)}</b></a>` : "<b>Former member</b>"}
          ${c.author?.college_verified ? `<span class="badge">✓ verified</span>` : ""}
          <span class="muted small">${fmtDate(c.created_at)}</span>
          ${isAdmin() || c.author_id === state.me?.id ? `<button class="linkish small danger-text" data-del-comment="${c.id}">Delete</button>` : ""}</div>
        <div class="comment-body" dir="auto">${esc(c.body)}</div>
      </div>`).join("")
    : `<p class="muted">No comments yet.</p>`;

  const form = state.session
    ? `<form id="comment-form" class="form comment-form">
        <textarea name="body" rows="3" maxlength="2000" required dir="auto" placeholder="Add a comment or question — any language is fine…"></textarea>
        <div><button class="btn small" type="submit">Post comment</button></div>
      </form>`
    : `<p class="muted"><a href="#/login">Sign in</a> or <a href="#/register">join</a> to comment.</p>`;

  box.innerHTML = list + form;

  box.querySelectorAll("[data-del-comment]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Delete this comment?")) return;
      const { error: err } = await sb.from("comments").delete().eq("id", b.dataset.delComment);
      if (err) return toast(err.message, "error");
      loadComments(articleId);
    })
  );
  const f = document.getElementById("comment-form");
  if (f)
    onSubmit(f, async (d) => {
      const body = d.body.trim();
      if (body.length < 2) throw new Error("Comment is too short.");
      const { error: err } = await sb.from("comments").insert({ article_id: articleId, author_id: state.me.id, body });
      if (err) throw err;
      toast("Comment posted");
      loadComments(articleId);
    });
}

function authCard(title, sub, form, foot = "") {
  return `<div class="auth-wrap"><div class="auth-card">
    <div class="auth-logo"><img class="logo" src="favicon.svg" alt="" width="48" height="48"></div>
    <h1>${title}</h1>
    ${sub ? `<p class="auth-sub">${sub}</p>` : ""}
    ${form}
    ${foot ? `<div class="auth-foot">${foot}</div>` : ""}
  </div></div>`;
}
const pwField = (name, label, ac, extra = "") => `<label><span class="lbl-row"><span>${label}</span>${extra}</span>
  <span class="pw"><input name="${name}" type="password" minlength="${ac === "new-password" ? 8 : 1}" required autocomplete="${ac}">
  <button type="button" class="linkish pw-toggle" data-pw>Show</button></span></label>`;
function wirePwToggles(root = app) {
  root.querySelectorAll("[data-pw]").forEach((b) => b.addEventListener("click", () => {
    const i = b.previousElementSibling; const show = i.type === "password";
    i.type = show ? "text" : "password"; b.textContent = show ? "Hide" : "Show";
  }));
}

function pageLogin() {
  if (state.session) { location.hash = "#/"; return; }
  view(authCard("Welcome back", "Sign in to read full articles, write and join the discussion.",
    `<form id="f" class="form">
      <label>Email<input name="email" type="email" required autocomplete="email" placeholder="you@example.com"></label>
      ${pwField("password", "Password", "current-password", `<a class="small" href="#/forgot">Forgot password?</a>`)}
      <button class="btn big block" type="submit">Sign in</button>
    </form>`,
    `New to ${esc(CONFIG.SITE_NAME)}? <a href="#/register">Create a free account</a>`));
  wirePwToggles();
  const loginForm = document.getElementById("f");
  const cap = captcha(loginForm);
  onSubmit(loginForm, async (d) => {
    const captchaToken = await cap.token();
    const { error } = await sb.auth.signInWithPassword({ email: d.email.trim(), password: d.password, options: { captchaToken } });
    cap.reset();
    if (error) throw error;
    await refreshMe();
    location.hash = isAdmin() ? "#/admin" : "#/";
  });
}

function pageForgot() {
  view(authCard("Reset your password", "Enter your account e-mail and we'll send you a link to choose a new password.",
    `<form id="f" class="form">
      <label>Email<input name="email" type="email" required autocomplete="email" placeholder="you@example.com"></label>
      <button class="btn big block" type="submit">Send reset link</button>
    </form>`,
    `Remembered it? <a href="#/login">Back to sign in</a>`));
  const forgotForm = document.getElementById("f");
  const cap = captcha(forgotForm);
  onSubmit(forgotForm, async (d) => {
    const captchaToken = await cap.token();
    const { error } = await sb.auth.resetPasswordForEmail(d.email.trim(), { redirectTo: location.origin + location.pathname, captchaToken });
    cap.reset();
    if (error) throw error;
    view(`<div class="empty"><p>If that e-mail is registered, a reset link is on its way. Check your inbox.</p></div>`);
  });
}

function pageReset() {
  if (!state.session) return needLogin();
  view(authCard("Choose a new password", "Use 8 or more characters with a mix of letters, numbers and symbols.",
    `<form id="f" class="form">
      ${pwField("password", "New password", "new-password")}
      <button class="btn big block" type="submit">Save password</button>
    </form>`));
  wirePwToggles();
  onSubmit(document.getElementById("f"), async (d) => {
    const { error } = await sb.auth.updateUser({ password: d.password });
    if (error) throw error;
    toast("Password updated");
    location.hash = "#/";
  });
}

async function pageRegister() {
  if (state.session) { location.hash = "#/"; return; }
  const thisYear = new Date().getFullYear();
  const years = [];
  for (let y = thisYear + 6; y >= thisYear - 50; y--) years.push(y);

  view(`<div class="signup">
    <aside class="signup-side">
      <div class="signup-brand"><img class="logo" src="favicon.svg" alt="" width="40" height="40"> ${esc(CONFIG.SITE_NAME)}</div>
      <h1>Join the engineering community</h1>
      <p class="lede">Free for civil and mechanical engineering students, graduates and professionals.</p>
      <ul class="perks">
        <li><b>Read everything</b><span>Full research papers, R&amp;D news and member articles</span></li>
        <li><b>Write and publish</b><span>Share your work in any language. Editors review it before it goes live</span></li>
        <li><b>Discuss</b><span>Comment and ask questions under any article</span></li>
        <li><b>Get verified</b><span>Earn a ✓ badge once the editors confirm your college</span></li>
      </ul>
      <div class="why">
        <h3>Why we ask for these details</h3>
        <dl>
          <dt>Name</dt><dd>Shown on your articles and comments, so readers know who wrote them.</dd>
          <dt>College &amp; country</dt><dd>Lets the editors confirm you are a real student or engineer. A college e-mail speeds this up.</dd>
          <dt>Stream &amp; specialization</dt><dd>Puts your articles in the right section and helps us show you relevant research.</dd>
          <dt>Year of passing</dt><dd>Tells readers whether you are a student or a working engineer.</dd>
        </dl>
        <p class="privacy">🔒 Your e-mail address and password are never shown to anyone. We don't sell your data.
          <a href="#/terms?s=privacy" target="_blank" rel="noopener">Privacy Policy</a></p>
      </div>
    </aside>

    <div class="signup-main">
      <h2>Create your account</h2>
      <p class="muted">Takes about a minute. Fields marked <span class="req">*</span> are required.</p>
      <form id="f" class="form signup-form" novalidate>
        <fieldset class="step">
          <legend><span class="num">1</span> Your account</legend>
          <label><span>Full name <span class="req">*</span></span><input name="full_name" required maxlength="80" autocomplete="name" placeholder="e.g. Priya Raman">
            <small class="muted">Use your real name. It appears on everything you publish.</small></label>
          <label><span>E-mail <span class="req">*</span></span><input name="email" type="email" required autocomplete="email" placeholder="you@college.edu">
            <small class="muted">We send a confirmation link here. A college e-mail gets you verified faster.</small></label>
          <label><span>Password <span class="req">*</span></span>
            <span class="pw"><input name="password" id="pw" type="password" minlength="8" required autocomplete="new-password" placeholder="At least 8 characters">
              <button type="button" class="linkish pw-toggle" id="pw-toggle">Show</button></span>
            <span class="meter" aria-hidden="true"><span id="pw-bar"></span></span>
            <small class="muted" id="pw-hint">Use 8 or more characters with a mix of letters, numbers and symbols.</small></label>
        </fieldset>

        <fieldset class="step">
          <legend><span class="num">2</span> Your education</legend>
          <label><span>Country <span class="req">*</span></span>
            <select name="country" id="country" required><option value="">Loading countries…</option></select></label>
          <label><span>College / University <span class="req">*</span></span>
            <input name="college" id="college" list="colleges" required maxlength="200" placeholder="Start typing to search ~10,000 universities" autocomplete="off">
            <datalist id="colleges"></datalist>
            <small id="college-hint" class="muted">Not in the list? Type the full name. The editors will check it.</small></label>
          <label><span>Year of passing <span class="req">*</span></span>
            <select name="year_of_passing" required>
              <option value="">Select year…</option>
              ${years.map((y) => `<option>${y}</option>`).join("")}
            </select>
            <small class="muted">Your graduation year, past or expected.</small></label>
        </fieldset>

        <fieldset class="step">
          <legend><span class="num">3</span> Your field</legend>
          <div class="stream-cards" role="radiogroup" aria-label="Stream">
            <label class="stream-card"><input type="radio" name="stream" value="Civil Engineering" required>
              <span class="sc-body"><b>Civil Engineering</b><small>Structures, geotechnics, transport, water, construction…</small></span></label>
            <label class="stream-card"><input type="radio" name="stream" value="Mechanical Engineering">
              <span class="sc-body"><b>Mechanical Engineering</b><small>Thermal, design, manufacturing, automobile, robotics…</small></span></label>
          </div>
          <label><span>Specialization <span class="muted small">(optional)</span></span>
            <select name="specialization" id="specialization" disabled><option value="">Choose your stream first</option></select></label>
        </fieldset>

        <div class="agree">
          <label class="check"><input type="checkbox" name="agree_terms">
            <span>I have read and agree to the <a href="#/terms" target="_blank" rel="noopener">Terms of Use</a> and
            <a href="#/terms?s=privacy" target="_blank" rel="noopener">Privacy Policy</a>. <span class="req">*</span></span></label>
          <label class="check"><input type="checkbox" name="agree_rules">
            <span>I will follow the <a href="#/terms?s=guidelines" target="_blank" rel="noopener">Community Guidelines</a>: only original civil or
            mechanical engineering content, sources credited, no plagiarism, spam or abuse. <span class="req">*</span></span></label>
          <label class="check"><input type="checkbox" name="agree_age">
            <span>I am at least 16 years old. <span class="req">*</span></span></label>
        </div>

        <button class="btn big block" type="submit">Create account</button>
        <p class="muted small center">Already a member? <a href="#/login">Sign in</a></p>
      </form>
    </div>
  </div>`);

  const form = document.getElementById("f");
  const countrySel = document.getElementById("country");
  const collegeIn = document.getElementById("college");
  const hint = document.getElementById("college-hint");
  let unis = null;

  try {
    unis = await loadUniversities();
    const countries = Object.keys(unis).sort();
    countrySel.innerHTML =
      `<option value="">Select…</option>` + countries.map((c) => `<option ${c === "India" ? "selected" : ""}>${esc(c)}</option>`).join("");
  } catch {
    // List unavailable: fall back to free-text inputs; admin verifies manually.
    countrySel.outerHTML = `<input name="country" id="country" required maxlength="80" placeholder="Your country">`;
  }

  const fillColleges = () => {
    const c = document.getElementById("country").value;
    document.getElementById("colleges").innerHTML = (unis?.[c] || []).map((u) => `<option value="${esc(u.name)}">`).join("");
    updateHint();
  };
  const updateHint = () => {
    if (!unis || !collegeIn.value.trim()) { hint.textContent = ""; hint.className = "muted"; return; }
    const uni = findUni(unis, document.getElementById("country").value, collegeIn.value);
    const email = form.email.value;
    if (uni && emailMatchesUni(email, uni)) { hint.textContent = "✓ Your e-mail matches this college."; hint.className = "ok"; }
    else if (uni) { hint.textContent = "✓ College found in our list."; hint.className = "ok"; }
    else { hint.textContent = "Not in our list. That's fine: the editors will check it."; hint.className = "muted"; }
  };
  form.querySelectorAll("input[name=stream]").forEach((r) =>
    r.addEventListener("change", () => {
      const sel = document.getElementById("specialization");
      sel.disabled = false;
      sel.innerHTML = specOptions(streamCat(r.value), "");
    })
  );
  // Password: show/hide and a simple strength meter
  const pw = document.getElementById("pw");
  document.getElementById("pw-toggle").addEventListener("click", (e) => {
    pw.type = pw.type === "password" ? "text" : "password";
    e.target.textContent = pw.type === "password" ? "Show" : "Hide";
  });
  pw.addEventListener("input", () => {
    const v = pw.value;
    const score = (v.length >= 8) + (v.length >= 12) + /[a-z]/.test(v) * /[A-Z]/.test(v) + /\d/.test(v) + /[^\w\s]/.test(v);
    const lvl = !v ? 0 : v.length < 8 ? 1 : score <= 2 ? 2 : score <= 3 ? 3 : 4;
    const bar = document.getElementById("pw-bar");
    bar.style.width = [0, 25, 50, 75, 100][lvl] + "%";
    bar.className = ["", "weak", "fair", "good", "strong"][lvl];
    document.getElementById("pw-hint").textContent = ["Use 8 or more characters with a mix of letters, numbers and symbols.",
      "Too short: use at least 8 characters.", "Fair: add numbers, symbols or capital letters.", "Good password.", "Strong password."][lvl];
  });
  document.getElementById("country").addEventListener("change", fillColleges);
  collegeIn.addEventListener("input", updateHint);
  form.email.addEventListener("input", updateHint);
  fillColleges();

  const cap = captcha(form);
  onSubmit(form, async (d) => {
    const full_name = d.full_name.trim().replace(/\s+/g, " ");
    const year = parseInt(d.year_of_passing, 10);
    if (!/^[\p{L}][\p{L} .'-]{1,79}$/u.test(full_name)) throw new Error("Please enter your real name (letters only).");
    if (!/^\S+@\S+\.\S+$/.test(d.email.trim())) throw new Error("Please enter a valid e-mail address.");
    if ((d.password || "").length < 8) throw new Error("Password must be at least 8 characters.");
    if (!d.country?.trim()) throw new Error("Please select your country.");
    if ((d.college || "").trim().length < 3) throw new Error("Please enter your college.");
    if (!STREAMS.includes(d.stream)) throw new Error("Please choose Civil or Mechanical Engineering.");
    if (!(year >= thisYear - 50 && year <= thisYear + 6)) throw new Error("Please select your year of passing.");
    if (!d.agree_terms) throw new Error("Please agree to the Terms of Use and Privacy Policy.");
    if (!d.agree_rules) throw new Error("Please agree to follow the Community Guidelines.");
    if (!d.agree_age) throw new Error("You must be at least 16 years old to join.");

    const captchaToken = await cap.token();
    const { data, error } = await sb.auth.signUp({
      email: d.email.trim(),
      password: d.password,
      options: {
        captchaToken,
        emailRedirectTo: location.origin + location.pathname,
        data: {
          full_name, country: d.country.trim(), college: d.college.trim(), stream: d.stream,
          specialization: SPECIALIZATIONS[streamCat(d.stream)].includes(d.specialization) ? d.specialization : "",
          year_of_passing: String(year),
          terms_version: TERMS_VERSION,
          terms_accepted_at: new Date().toISOString(),
        },
      },
    });
    cap.reset();
    if (error) throw error;
    if (data.session) {
      await refreshMe();
      toast("Welcome!");
      location.hash = "#/";
    } else {
      view(`<div class="done-box"><div class="done-icon">✉️</div><h2>Check your e-mail</h2>
        <p>We sent a confirmation link to <b>${esc(d.email)}</b>.<br>Click it to activate your account, then sign in.</p>
        <p class="muted small">Nothing after a few minutes? Check your spam folder.</p></div>`);
    }
  });
}

// ------------------------------------------------------------------ follows & reactions (supabase/007_follows_reactions.sql)
// Every part hides itself when the database update hasn't been run yet.
let myFollows = null; // Set of member ids the signed-in member follows; .ready = false when 007 isn't there
async function loadMyFollows(force = false) {
  const uid = state.session?.user?.id;
  if (!uid) return Object.assign(new Set(), { ready: false });
  if (myFollows && myFollows.uid === uid && !force) return myFollows;
  const { data, error } = await sb.from("follows").select("followee_id").eq("follower_id", uid).limit(2000);
  myFollows = Object.assign(new Set(error ? [] : data.map((r) => r.followee_id)), { uid, ready: !error });
  return myFollows;
}

// A Follow button for member `uid`; call wireFollow(root) after the HTML is on the page
const followButton = (uid, cls = "small") => uid ? `<button type="button" class="btn ${cls} follow-btn" data-follow="${esc(uid)}" hidden>Follow</button>` : "";
async function wireFollow(root) {
  const btns = [...root.querySelectorAll("[data-follow]")];
  if (!btns.length) return;
  const signedIn = !!state.session;
  const set = signedIn ? await loadMyFollows() : null;
  if (signedIn && !set.ready) return; // 007 not run yet: keep hidden
  if (!signedIn) { // show the button anyway; clicking asks to sign in (only if follows exist in the database)
    const { error, count } = await sb.from("follows").select("follower_id", { head: true, count: "exact" }).limit(1);
    if (error || count == null) return;
  }
  const paint = (b) => {
    const on = !!set?.has(b.dataset.follow);
    b.textContent = on ? "✓ Following" : "+ Follow";
    b.classList.toggle("ghost", on);
    b.classList.toggle("following", on);
    b.title = on ? "Click to unfollow" : "Get this author's new articles in your Following tab";
  };
  for (const b of btns) {
    if (b.dataset.follow === state.session?.user?.id) { b.remove(); continue; }
    b.hidden = false;
    paint(b);
    b.addEventListener("click", async () => {
      if (!state.session) { toast("Sign in to follow authors."); location.hash = "#/login"; return; }
      const uid = b.dataset.follow, me = state.session.user.id, on = set.has(uid);
      b.disabled = true;
      const { error } = on
        ? await sb.from("follows").delete().eq("follower_id", me).eq("followee_id", uid)
        : await sb.from("follows").insert({ follower_id: me, followee_id: uid });
      b.disabled = false;
      if (error && !/duplicate/i.test(error.message)) return toast(error.message, "error");
      if (on) set.delete(uid); else set.add(uid);
      document.querySelectorAll(`[data-follow="${CSS.escape(uid)}"]`).forEach(paint);
      document.dispatchEvent(new CustomEvent("follow-change", { detail: { uid, on: !on } }));
      toast(on ? "Unfollowed" : "Following. Their new articles appear in your Following tab on the home page.");
    });
  }
}

// Followers / following list in a pop-up
async function showPeople(uid, which) {
  const followers = which === "followers";
  const rel = followers ? "p:profiles!follows_follower_id_fkey" : "p:profiles!follows_followee_id_fkey";
  const { data, error } = await sb.from("follows").select(`created_at, ${rel}(id,full_name,avatar_url,headline,specialization,stream,college_verified)`)
    .eq(followers ? "followee_id" : "follower_id", uid).order("created_at", { ascending: false }).limit(300);
  if (error) return toast(error.message, "error");
  const people = (data || []).map((r) => r.p).filter(Boolean);
  const dlg = document.createElement("dialog");
  dlg.className = "people";
  dlg.innerHTML = `<div class="people-head"><h3>${followers ? "Followers" : "Following"} · ${people.length}</h3>
      <button type="button" class="row-x" data-close aria-label="Close">✕</button></div>
    ${people.length ? `<ul>${people.map((p) => `<li>${avatarHtml(p, p.full_name)}
        <div class="pp"><a href="#/u/${p.id}"><b>${esc(p.full_name)}</b></a>${p.college_verified ? ` <span class="badge">✓</span>` : ""}
          <div class="muted small">${esc(p.headline || p.specialization || p.stream || "")}</div></div>
        ${followButton(p.id)}</li>`).join("")}</ul>`
      : `<p class="muted people-empty">${followers ? "No followers yet." : "Not following anyone yet."}</p>`}`;
  document.body.appendChild(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-close]") || e.target.closest("a[href^='#/u/']")) dlg.close();
  });
  dlg.showModal();
  wireFollow(dlg);
}

// Profile: follower / following counts, likes received and the Follow button
async function loadProfileSocial(p, list) {
  const slot = document.getElementById("profile-social");
  if (!slot) return;
  const head = (q) => q.select("follower_id", { count: "exact", head: true });
  const [fr, fg, st] = await Promise.all([
    head(sb.from("follows")).eq("followee_id", p.id),
    head(sb.from("follows")).eq("follower_id", p.id),
    list.length ? sb.from("article_stats").select("likes").in("article_id", list.map((a) => a.id)) : Promise.resolve({ data: [] }),
  ]);
  if (fr.error || fg.error || fr.count == null || fg.count == null) return; // 007 not run yet
  let followers = fr.count || 0;
  const likes = (st.data || []).reduce((n, r) => n + (r.likes || 0), 0);
  const draw = () => {
    slot.innerHTML = `<div class="pf-stat in"><dt>Followers</dt><dd><button type="button" class="stat-link" data-people="followers">${followers}</button></dd></div>
      <div class="pf-stat in"><dt>Following</dt><dd><button type="button" class="stat-link" data-people="following">${fg.count || 0}</button></dd></div>
      ${list.length ? `<div class="pf-stat in"><dt>Likes received</dt><dd>${likes}</dd></div>` : ""}`;
  };
  draw();
  slot.hidden = false;
  slot.addEventListener("click", (e) => { const b = e.target.closest("[data-people]"); if (b) showPeople(p.id, b.dataset.people); });
  document.addEventListener("follow-change", function onChange(e) {
    if (!slot.isConnected) return document.removeEventListener("follow-change", onChange);
    if (e.detail.uid === p.id) { followers += e.detail.on ? 1 : -1; draw(); }
  });
}

// Article: 👍 / 👎 (dislike numbers only for the author and editors)
async function loadReactions(a) {
  const box = document.getElementById("react");
  if (!box) return;
  const uid = state.session?.user?.id;
  const [st, mine] = await Promise.all([
    sb.from("article_stats").select("likes,dislikes").eq("article_id", a.id).maybeSingle(),
    uid ? sb.from("article_reactions").select("value").eq("article_id", a.id).eq("user_id", uid).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (st.error) return box.remove(); // 007 not run yet
  let likes = st.data?.likes || 0, dislikes = st.data?.dislikes || 0, my = mine.data?.value || 0;
  const own = !!uid && uid === a.author_id;
  const seeDislikes = own || isAdmin();
  const draw = () => {
    box.innerHTML = `<span class="react-q">${own ? "Readers' reactions" : "Was this article useful?"}</span>
      <button type="button" class="react-b ${my === 1 ? "on" : ""}" data-v="1" aria-pressed="${my === 1}" title="${own ? "Likes" : "Like"}" ${own ? "disabled" : ""}>👍 <span>${likes}</span></button>
      <button type="button" class="react-b ${my === -1 ? "on down" : ""}" data-v="-1" aria-pressed="${my === -1}" title="${own ? "Dislikes" : "Dislike"}" ${own ? "disabled" : ""}>👎${seeDislikes ? ` <span>${dislikes}</span>` : ""}</button>
      ${seeDislikes ? `<span class="muted small react-note">Dislike numbers are shown only to the author and editors.</span>` : ""}`;
  };
  draw();
  box.hidden = false;
  let busy = false;
  box.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-v]");
    if (!b || b.disabled || busy) return;
    if (!uid) { toast("Sign in to like or dislike articles."); location.hash = "#/login"; return; }
    const v = +b.dataset.v, before = { likes, dislikes, my };
    const next = my === v ? 0 : v; // clicking again takes it back
    likes += (next === 1) - (my === 1);
    dislikes += (next === -1) - (my === -1);
    my = next;
    draw();
    busy = true;
    const { error } = next === 0
      ? await sb.from("article_reactions").delete().eq("article_id", a.id).eq("user_id", uid)
      : await sb.from("article_reactions").upsert({ article_id: a.id, user_id: uid, value: next });
    busy = false;
    if (error) { ({ likes, dislikes, my } = before); draw(); toast(error.message, "error"); }
  });
}

// ------------------------------------------------------------------ writing (Medium-style editor)
// What you see is what you get, but articles are still saved as Markdown, so the article page,
// the static pages (bot/build_pages.mjs), search and translation keep working unchanged.

// Storage files used by an article: attachments plus photos placed inside the text
function articleFilePaths(a) {
  const paths = (a?.media || []).map((m) => m.path).filter(Boolean);
  const re = /\/storage\/v1\/object\/public\/media\/([^)\s"'<>]+)/g;
  for (const m of String(a?.body || "").matchAll(re)) paths.push(decodeURIComponent(m[1]));
  return [...new Set(paths)];
}
// First photo inside the text, used as the card picture when there are no attachments
function bodyImage(body) {
  const m = String(body || "").match(/!\[([^\]]*)\]\((https:[^)\s]+)[^)]*\)/);
  return m && safeUrl(m[2]) ? { type: "image", url: m[2], name: m[1] } : null;
}

// Editor HTML → Markdown. Keeps only what the site can show: headings, bold, italic, strike,
// code, links, lists, quotes, code blocks, dividers, photos and tables.
// Text of an element with <br> line breaks kept as new lines (used for code blocks)
function brText(el) {
  const c = el.cloneNode ? el.cloneNode(true) : el;
  c.querySelectorAll?.("br").forEach((b) => b.replaceWith("\n"));
  c.querySelectorAll?.("div,p").forEach((d) => d.prepend("\n"));
  return c.textContent.replace(/^\n/, "");
}
function htmlToMd(root) {
  const BLOCK = /^(P|DIV|H[1-6]|UL|OL|BLOCKQUOTE|PRE|HR|TABLE|FIGURE|FIGCAPTION|SECTION|ARTICLE|HEADER|FOOTER|MAIN|ASIDE)$/;
  const out = [];
  const lines = (s) => s.split("  \n").map((x) => x.trim()).filter(Boolean).join("  \n");
  const inl = (node) => {
    let s = "";
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { s += n.nodeValue.replace(/\u00a0/g, " ").replace(/\s+/g, " "); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName;
      if (tag === "BR") { s += "  \n"; continue; }
      if (tag === "IMG") {
        const u = safeUrl(n.getAttribute("src") || "");
        if (u) s += `![${(n.getAttribute("alt") || "").replace(/[[\]\n]/g, " ").trim()}](${u})`;
        continue;
      }
      if (/^(UL|OL|TABLE|PRE|HR|SCRIPT|STYLE)$/.test(tag)) continue;
      if (/^(P|DIV|LI|H[1-6]|FIGCAPTION)$/.test(tag) && s.trim()) s += "  \n";
      const inner = inl(n);
      const wrap = (m) => {
        const t = inner.trim();
        if (!t || t.includes("  \n")) return inner;
        return `${inner.match(/^\s*/)[0]}${m}${t}${m}${inner.match(/\s*$/)[0]}`;
      };
      if (tag === "B" || tag === "STRONG") s += wrap("**");
      else if (tag === "I" || tag === "EM") s += wrap("*");
      else if (tag === "S" || tag === "DEL" || tag === "STRIKE") s += wrap("~~");
      else if (tag === "CODE") { const t = n.textContent.replace(/`/g, "'").replace(/\s+/g, " "); s += t.trim() ? "`" + t + "`" : t; }
      else if (tag === "A") {
        const u = safeUrl(n.getAttribute("href") || "");
        const t = inner.trim().replace(/[[\]]/g, "");
        s += u && t && !t.includes("  \n") ? `${inner.match(/^\s*/)[0]}[${t}](${u})${inner.match(/\s*$/)[0]}` : inner;
      } else s += inner;
    }
    return s;
  };
  const para = (n) => { const t = lines(inl(n)); if (t) out.push(t); };
  const one = (n) => lines(inl(n)).replace(/\s*\n\s*/g, " ").trim();
  const block = (n) => {
    const tag = n.tagName;
    if (tag === "FIGURE" && n.querySelector("img")) {
      const img = n.querySelector("img"), u = safeUrl(img.getAttribute("src") || ""); // still uploading: not saved yet
      const cap = (n.querySelector("figcaption")?.textContent || img.alt || "").replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
      if (u) out.push(`![${cap}](${u}${n.dataset.size ? ` "${n.dataset.size}"` : ""})`);
    } else if (n.dataset.fx) out.push("```formula\n" + n.dataset.fx.replace(/`{3,}/g, "") + "\n```");
    else if (n.dataset.yt) out.push(safeUrl(n.dataset.yt) ? `[${(n.dataset.title || "Video").replace(/[[\]]/g, "")}](${safeUrl(n.dataset.yt)})` : "");
    else if (tag === "BLOCKQUOTE" && CALLOUTS[n.dataset.cb]) {
      const t = htmlToMd(n);
      if (t) out.push(`> [!${n.dataset.cb}]\n` + t.split("\n").map((l) => (l ? "> " + l : ">")).join("\n"));
    } else if (/^H[1-6]$/.test(tag)) { const t = one(n).replace(/^\*\*(.*)\*\*$/, "$1"); if (t) out.push(`${tag === "H1" || tag === "H2" ? "##" : "###"} ${t}`); }
    else if (tag === "UL" || tag === "OL") {
      const items = [];
      for (const li of n.querySelectorAll("li")) {
        const c = li.cloneNode(true);
        c.querySelectorAll("ul,ol").forEach((x) => x.remove());
        const t = one(c);
        if (t) items.push(t);
      }
      if (items.length) out.push(items.map((t, i) => (tag === "OL" ? `${i + 1}. ` : "- ") + t).join("\n"));
    } else if (tag === "BLOCKQUOTE") { const t = lines(inl(n)); if (t) out.push(t.split("  \n").map((l) => "> " + l).join("\n")); }
    else if (tag === "PRE") { const t = brText(n).replace(/\u00a0/g, " ").replace(/\n+$/, ""); if (t.trim()) out.push("```\n" + t.replace(/^```/gm, "'''") + "\n```"); }
    else if (tag === "HR") out.push("---");
    else if (tag === "TABLE") {
      const rows = [...n.rows].map((r) => [...r.cells].map((c) => one(c).replace(/\|/g, "/") || " "));
      const w = Math.max(0, ...rows.map((r) => r.length));
      if (w && rows.some((r) => r.some((c) => c.trim()))) {
        const fill = (r) => `| ${[...r, ...Array(w - r.length).fill(" ")].join(" | ")} |`;
        out.push([fill(rows[0]), `| ${Array(w).fill("---").join(" | ")} |`, ...rows.slice(1).map(fill)].join("\n"));
      }
    } else if ([...n.children].some((c) => BLOCK.test(c.tagName))) walk(n);
    else para(n);
  };
  const walk = (parent) => {
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      const p = document.createElement("p");
      buf.forEach((x) => p.appendChild(x.cloneNode(true)));
      para(p);
      buf = [];
    };
    for (const n of parent.childNodes) {
      if (n.nodeType === 1 && BLOCK.test(n.tagName)) { flush(); block(n); } else buf.push(n);
    }
    flush();
  };
  walk(root);
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

const PASTE_TAGS = ["p", "br", "b", "strong", "i", "em", "s", "del", "strike", "a", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "pre", "code", "hr", "img", "table", "thead", "tbody", "tr", "th", "td", "div", "span", "figure", "figcaption"];

async function pageWrite(id) {
  if (!state.session) return needLogin();
  if (!state.me) return view(`<div class="empty"><p>Your profile could not be loaded. Please contact the admin.</p></div>`);

  let a = { title: "", category: streamCat(state.me.stream), specialization: state.me.specialization || "", summary: "", body: "", media: [] };
  if (id) {
    const { data, error } = await sb.from("articles").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!data || (data.author_id !== state.me.id && !isAdmin())) return notAllowed();
    a = data;
  }
  const admin = isAdmin();
  const media = [...(a.media || [])];
  const draftKey = `ce_draft_${state.me.id}_${id || "new"}`;
  let mode = "visual"; // or "md"

  view(`<div class="wz">
    <div class="wz-top">
      <span class="wz-state" id="wz-state">${id ? (a.status === "approved" ? "Published" : a.status === "rejected" ? "Not published" : "Waiting for review") : "Draft"}</span>
      <span class="wz-saved muted small" id="wz-saved"></span>
      <span class="grow"></span>
      <div class="wz-mode" role="tablist" aria-label="Editor mode">
        <button type="button" data-mode="visual" class="on" title="Write with formatting shown">Visual</button>
        <button type="button" data-mode="md" title="Edit the Markdown source">Markdown</button>
      </div>
      <a class="btn ghost small" href="${id ? `#/article/${id}` : "#/mine"}">Cancel</a>
      <button class="btn small" id="wz-preview" type="button">Preview${admin ? " &amp; publish" : " &amp; submit"} →</button>
    </div>
    <div id="wz-restore"></div>

    <div id="wz-write" class="wz-grid"><div class="wz-main">
      <div class="wz-tools" id="wz-tools" role="toolbar" aria-label="Formatting">
        <div class="wz-group" data-vis><button type="button" id="wz-insert" class="wz-ins" aria-haspopup="menu" title="Add a box, formula, video… (type / on an empty line)">+ Insert</button><button type="button" data-cmd="image" class="wz-photo" title="Add photos at the cursor">Photo</button></div>
        <div class="wz-group" data-vis>
          <button type="button" data-cmd="h2" title="Heading (type ## and a space)">Heading</button>
          <button type="button" data-cmd="h3" title="Subheading (type ### and a space)">Subheading</button>
          <button type="button" data-cmd="p" title="Normal text">Text</button>
        </div>
        <div class="wz-group" data-vis>
          <button type="button" data-cmd="bold" title="Bold (Ctrl+B)"><b>B</b></button>
          <button type="button" data-cmd="italic" title="Italic (Ctrl+I)"><i>I</i></button>
          <button type="button" data-cmd="strikeThrough" title="Strikethrough"><s>S</s></button>
          <button type="button" data-cmd="code" title="Inline code"><code>&lt;/&gt;</code></button>
          <button type="button" data-cmd="link" title="Link (Ctrl+K)">🔗</button>
        </div>
        <div class="wz-group" data-vis>
          <button type="button" data-cmd="ul" title="Bulleted list (type - and a space)">• ≡</button>
          <button type="button" data-cmd="ol" title="Numbered list (type 1. and a space)">1. ≡</button>
          <button type="button" data-cmd="quote" title="Quote (type > and a space)">❝</button>
          <button type="button" data-cmd="pre" title="Code block, e.g. calculations (type \`\`\` and a space)">{ }</button>
        </div>
        <div class="wz-group" data-vis>
          <button type="button" data-cmd="table" title="Insert a table (Tab moves to the next cell and adds rows)">▦</button>
          <button type="button" data-cmd="hr" title="Divider (type --- and press Enter)">―</button>
        </div>
        <div class="wz-group" data-vis>
          <button type="button" data-cmd="undo" title="Undo (Ctrl+Z)">↶</button>
          <button type="button" data-cmd="redo" title="Redo (Ctrl+Y)">↷</button>
        </div>
      </div>
      <textarea id="wz-title" class="wz-title" rows="1" maxlength="200" dir="auto" placeholder="Title">${esc(a.title)}</textarea>
      <textarea id="wz-sub" class="wz-sub" rows="1" maxlength="500" dir="auto" placeholder="Subtitle: one or two sentences shown on the home page (optional)">${esc(a.summary || "")}</textarea>
      <div id="wz-cover"></div>
      <input type="file" id="wz-cover-in" accept="image/*" hidden>

      <input type="file" id="wz-img" accept="image/*" multiple hidden>

      <div class="wz-layouts" id="wz-layouts"></div>
      <div class="wz-menu" id="wz-menu" role="menu" hidden></div>
      <div class="wz-canvas" id="wz-canvas">
      <div id="wz-body" class="prose wz-body" contenteditable="true" dir="auto" spellcheck="true"
        role="textbox" aria-multiline="true" aria-label="Article text" data-placeholder="Start writing… Use + Insert, or type / on an empty line, to add photos, boxes and formulas."></div>
      <button type="button" class="wz-plus" id="wz-plus" aria-label="Add something here" title="Add a photo, box, formula… here" hidden>+</button>
      <div class="wz-line" id="wz-line" hidden></div>
      </div>
      <textarea id="wz-md" class="wz-md" dir="auto" hidden spellcheck="true"
        placeholder="Markdown: ## Heading, **bold**, *italic*, - list, > quote, [link](https://…), ![photo](https://…)"></textarea>

      <div class="wz-bubble" id="wz-bubble" hidden>
        <button type="button" data-cmd="bold" title="Bold"><b>B</b></button>
        <button type="button" data-cmd="italic" title="Italic"><i>I</i></button>
        <button type="button" data-cmd="link" title="Link">🔗</button>
        <span class="bsep"></span>
        <button type="button" data-cmd="h2" title="Heading">H2</button>
        <button type="button" data-cmd="h3" title="Subheading">H3</button>
        <button type="button" data-cmd="quote" title="Quote">❝</button>
      </div>
      <div class="wz-linkbox" id="wz-linkbox" hidden>
        <input type="url" id="wz-link-url" placeholder="Paste or type a link and press Enter">
        <button type="button" class="btn small" id="wz-link-ok">Apply</button>
        <button type="button" class="btn small ghost" id="wz-link-rm">Remove</button>
      </div>

      <p class="wz-count muted small" id="wz-count"></p>

      </div>
      <aside class="wz-side" aria-label="Story settings">
        <section class="wz-card">
          <h4>Field <span class="req">*</span></h4>
          <div class="wz-seg" role="radiogroup" aria-label="Field">
            <label><input type="radio" name="wz-cat" value="civil" ${a.category === "civil" ? "checked" : ""}><span>Civil</span></label>
            <label><input type="radio" name="wz-cat" value="mechanical" ${a.category === "mechanical" ? "checked" : ""}><span>Mechanical</span></label>
          </div>
          <label class="wz-lbl">Specialization
            <select id="specialization">${specOptions(a.category === "mechanical" ? "mechanical" : "civil", a.specialization)}</select></label>
          <p class="muted small wz-hint">Helps readers find your article under the right topic.</p>
        </section>
        <section class="wz-card">
          <h4>Attachments</h4>
          <p class="muted small wz-hint">Files and links listed at the end of the article. Photos go into the text, where your cursor is.</p>
          <div id="media-list"></div>
          <label class="wz-drop">⬆ Upload files
            <small>PDFs, drawings, spreadsheets, audio, up to ${MAX_FILE_MB} MB each</small>
            <input type="file" id="file" multiple hidden
              accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.dwg,.dxf,.step,.stp,.zip,.txt,.csv"></label>
          <span id="upload-status" class="muted small"></span>
          <div class="wz-linkadd">
            <input id="link-url" type="url" placeholder="Add a link: YouTube, reference, dataset">
            <input id="link-name" placeholder="Label (optional)">
            <button type="button" class="btn ghost small" id="add-link">Add</button>
          </div>
        </section>
        <section class="wz-card">
          <h4>Before you publish</h4>
          <ul class="wz-check" id="wz-check"></ul>
          <p class="muted small wz-how">${admin
            ? "You're an editor: your article goes live as soon as you click Publish now on the preview."
            : `After you submit, an editor reviews it, usually within a day. Follow it on <a href="#/mine">My articles</a>. Only civil or mechanical engineering topics are accepted.${id && a.status === "approved" ? " <b>Editing a published article sends it back for review.</b>" : ""}`}</p>
          <button class="btn wz-side-go" type="button" id="wz-preview2">Preview ${admin ? "&amp; publish" : "&amp; submit"} →</button>
        </section>
      </aside>
    </div>

    <div id="wz-preview-pane" hidden></div>
  </div>`);

  const $ = (s) => document.getElementById(s);
  const ed = $("wz-body"), mdBox = $("wz-md"), titleEl = $("wz-title"), subEl = $("wz-sub");
  const bubble = $("wz-bubble"), linkBox = $("wz-linkbox");
  document.execCommand("defaultParagraphSeparator", false, "p");

  const setBody = (text) => { ed.innerHTML = mdArticle(text, true) || "<p><br></p>"; if (ed.lastElementChild && !/^(P|H\d)$/.test(ed.lastElementChild.tagName)) ed.insertAdjacentHTML("beforeend", "<p><br></p>"); };
  const bodyText = () => (mode === "md" ? mdBox.value.trim() : htmlToMd(ed));
  setBody(a.body);

  // Grow the title and subtitle boxes with their text
  const grow = (t) => { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; };
  for (const t of [titleEl, subEl]) {
    grow(t);
    t.addEventListener("input", () => { grow(t); changed(); });
    t.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); (t === titleEl ? subEl : ed).focus(); } });
  }

  // ---- word count + autosave (kept in this browser until the article is submitted)
  let saveTimer;
  const count = () => {
    const words = (titleEl.value + " " + subEl.value + " " + (mode === "md" ? mdBox.value : ed.innerText)).split(/\s+/).filter(Boolean).length;
    $("wz-count").textContent = `${words} word${words === 1 ? "" : "s"} · about ${Math.max(1, Math.round(words / 230))} min read`;
    const textLen = (mode === "md" ? mdBox.value : ed.innerText).trim().length;
    const items = [
      [titleEl.value.trim().length >= 5, "Title"],
      [!!document.querySelector("input[name=wz-cat]:checked"), "Field: civil or mechanical"],
      [textLen >= 50 || media.length > 0, "A few sentences of text"],
      [!!subEl.value.trim(), "Subtitle", true],
      [media.some(isImage) || !!ed.querySelector("img"), "A photo", true],
    ];
    $("wz-layouts").hidden = mode === "md" || textLen > 0 || !!ed.querySelector("img,table,[data-fx],[data-yt]");
    $("wz-check").innerHTML = items.map(([ok, label, opt]) => `<li class="${ok ? "ok" : ""} ${opt && !ok ? "opt" : ""}">${label}${opt ? " <small>(optional)</small>" : ""}</li>`).join("");
  };
  const snapshot = () => ({
    title: titleEl.value, summary: subEl.value, body: bodyText(),
    category: document.querySelector("input[name=wz-cat]:checked")?.value || "",
    specialization: $("specialization").value, media, at: Date.now(),
  });
  function changed(remember = true) {
    count();
    if (remember) recordSoon();
    plusOnEmptyLine();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { localStorage.setItem(draftKey, JSON.stringify(snapshot())); $("wz-saved").textContent = "Draft saved in this browser"; } catch { /* storage full or blocked */ }
    }, 800);
  }
  count();
  try {
    const d = JSON.parse(localStorage.getItem(draftKey) || "null");
    const differs = d && (d.title !== a.title || d.body !== (a.body || "").trim() || d.summary !== (a.summary || ""));
    if (differs && (d.title || d.body)) {
      $("wz-restore").innerHTML = `<div class="notice wz-restore">You have unsaved changes from ${timeAgo(d.at)}.
        <button class="btn small" type="button" id="wz-r-yes">Restore them</button>
        <button class="btn small ghost" type="button" id="wz-r-no">Discard</button></div>`;
      $("wz-r-yes").onclick = () => {
        titleEl.value = d.title || ""; subEl.value = d.summary || ""; setBody(d.body || "");
        if (d.category) { const r = document.querySelector(`input[name=wz-cat][value=${d.category}]`); if (r) { r.checked = true; $("specialization").innerHTML = specOptions(d.category, d.specialization); } }
        if (Array.isArray(d.media)) { media.splice(0, media.length, ...d.media); drawMedia(); }
        grow(titleEl); grow(subEl); count(); $("wz-restore").innerHTML = "";
      };
      $("wz-r-no").onclick = () => { localStorage.removeItem(draftKey); $("wz-restore").innerHTML = ""; };
    }
  } catch { /* ignore a broken draft */ }

  // ---- selection helpers
  let saved = null;
  const sel = () => window.getSelection();
  const inEditor = (n) => n && (n === ed || ed.contains(n));
  const keep = () => { const s = sel(); if (s.rangeCount && inEditor(s.anchorNode)) saved = s.getRangeAt(0).cloneRange(); };
  const restore = () => {
    ed.focus();
    if (saved) { const s = sel(); s.removeAllRanges(); s.addRange(saved); }
  };
  const closest = (tags) => {
    let n = sel().anchorNode;
    while (n && n !== ed) { if (n.nodeType === 1 && tags.test(n.tagName)) return n; n = n.parentNode; }
    return null;
  };
  const exec = (c, v = null) => document.execCommand(c, false, v);
  const caretInto = (el) => { const r = document.createRange(); r.selectNodeContents(el); r.collapse(true); const s = sel(); s.removeAllRanges(); s.addRange(r); };
  // Chrome sometimes leaves a list, quote or heading inside a <p>; lift it out, keeping the cursor where it was
  const tidy = (depth = 0) => {
    const bad = ed.querySelectorAll("p > ul, p > ol, p > blockquote, p > h2, p > h3, p > h4, p > pre, p > table, p > hr, p > p, p > div");
    if (!bad.length) return;
    const s = sel();
    const at = s.rangeCount ? [s.anchorNode, s.anchorOffset] : null;
    for (const x of bad) {
      const p = x.parentNode;
      if (!p || p.tagName !== "P") continue;
      const after = document.createElement("p");
      while (x.nextSibling) after.appendChild(x.nextSibling);
      p.after(x);
      if (after.textContent.trim() || after.querySelector("img,ul,ol,blockquote,h2,h3,h4,pre,table,hr,p")) x.after(after);
      if (!p.textContent.trim() && !p.querySelector("img")) p.remove();
    }
    if (at && at[0]?.isConnected) { try { s.collapse(at[0], Math.min(at[1], at[0].length ?? at[0].childNodes.length)); } catch { /* keep browser's caret */ } }
    if (depth < 5) tidy(depth + 1);
  };

  // ---- formatting commands
  const run = (cmd) => {
    if (cmd === "undo") return undo();
    if (cmd === "redo") return redo();
    if (cmd === "image") { keep(); return $("wz-img").click(); }
    if (cmd === "link") return openLink();
    if (cmd === "formula") { restore(); keep(); return editFormula(); }
    if (cmd === "video") { restore(); keep(); return editVideo(); }
    restore();
    if (closest(/^FIGCAPTION$/)) return toast("Captions are plain text. Click in the article text first.");
    record();
    const block = closest(/^(P|H[1-6]|PRE|LI|DIV)$/);
    const tag = block?.tagName;
    if (cmd.startsWith("cb:")) callout(cmd.slice(3));
    else switch (cmd) {
      case "h2": case "h3": case "p": case "pre": {
        const want = cmd.toUpperCase();
        if (closest(/^(UL|OL)$/)) exec(closest(/^OL$/) ? "insertOrderedList" : "insertUnorderedList");
        exec("formatBlock", `<${tag === want && cmd !== "p" ? "p" : cmd}>`);
        break;
      }
      case "quote": {
        const q = closest(/^BLOCKQUOTE$/);
        if (q) { // unwrap: the quote's lines become normal paragraphs again
          const frag = document.createDocumentFragment();
          const kids = [...q.childNodes];
          if (kids.some((k) => k.nodeType === 1 && /^(P|DIV|H\d)$/.test(k.tagName))) kids.forEach((k) => frag.appendChild(k));
          else { const p = document.createElement("p"); kids.forEach((k) => p.appendChild(k)); frag.appendChild(p); }
          const first = frag.firstChild;
          q.replaceWith(frag);
          if (first) caretInto(first);
        } else exec("formatBlock", "<blockquote>");
        break;
      }
      case "ul": exec("insertUnorderedList"); break;
      case "ol": exec("insertOrderedList"); break;
      case "bold": case "italic": case "strikeThrough": exec(cmd); break;
      case "code": {
        const c = closest(/^CODE$/);
        if (c && !closest(/^PRE$/)) { c.replaceWith(document.createTextNode(c.textContent)); break; }
        const t = sel().toString();
        if (t) exec("insertHTML", `<code>${esc(t)}</code>&#8203;`);
        else toast("Select some text first, then click </> to mark it as code.");
        break;
      }
      case "hr": exec("insertHTML", "<hr><p><br></p>"); break;
      case "table": {
        const cell = (t, x) => `<${t}>${x || "<br>"}</${t}>`;
        exec("insertHTML", `<table><thead><tr>${cell("th", "Item")}${cell("th", "Value")}${cell("th", "Unit")}</tr></thead>
          <tbody><tr>${cell("td")}${cell("td")}${cell("td")}</tr><tr>${cell("td")}${cell("td")}${cell("td")}</tr></tbody></table><p><br></p>`);
        break;
      }
    }
    tidy(); keep(); tools(); changed();
  };

  // Keep the editor's selection when clicking buttons
  for (const box of [$("wz-tools"), bubble]) {
    box.addEventListener("mousedown", (e) => { if (e.target.closest("button[data-cmd]")) e.preventDefault(); });
    box.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-cmd]");
      if (b && !b.disabled) run(b.dataset.cmd);
    });
  }

  // Light up the buttons for the formatting under the cursor; show the bubble over selected text
  function tools() {
    if (mode !== "visual") return;
    const s = sel();
    const inside = s.rangeCount && inEditor(s.anchorNode);
    const block = inside ? closest(/^(P|H[1-6]|PRE)$/)?.tagName : null;
    const on = {
      bold: inside && document.queryCommandState("bold"), italic: inside && document.queryCommandState("italic"),
      strikeThrough: inside && document.queryCommandState("strikeThrough"),
      h2: block === "H2", h3: block === "H3", pre: block === "PRE", quote: inside && !!closest(/^BLOCKQUOTE$/),
      ul: inside && !!closest(/^UL$/), ol: inside && !!closest(/^OL$/), code: inside && !!closest(/^CODE$/), link: inside && !!closest(/^A$/),
    };
    document.querySelectorAll("#wz-tools [data-cmd], #wz-bubble [data-cmd]").forEach((b) => b.classList.toggle("on", !!on[b.dataset.cmd]));
    if (inside && !s.isCollapsed && linkBox.hidden) {
      const r = s.getRangeAt(0).getBoundingClientRect();
      if (r.width) {
        bubble.hidden = false;
        const w = bubble.offsetWidth;
        bubble.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
        bubble.style.top = Math.max(8, r.top - bubble.offsetHeight - 10) + "px";
        return;
      }
    }
    bubble.hidden = true;
  }
  const onSel = () => { if (!ed.isConnected) return document.removeEventListener("selectionchange", onSel); keep(); tools(); plusOnEmptyLine(); };
  document.addEventListener("selectionchange", onSel);
  window.addEventListener("scroll", () => { if (!bubble.hidden) tools(); }, { passive: true });

  // ---- components: "+ Insert" menu, also opened by typing "/" on an empty line
  const INSERTS = [
    ["image", "Photo", "One or more, with captions", "🖼"],
    ...Object.entries(CALLOUTS).map(([k, [name, hint]]) => ["cb:" + k, name, hint, { KEY: "★", NOTE: "ℹ", TIP: "💡", WARNING: "⚠", EXAMPLE: "✎" }[k]]),
    ["formula", "Formula", "An equation with its symbols explained", "ƒ"],
    ["video", "YouTube video", "Plays inside the article", "▶"],
    ["table", "Table", "Results, properties, comparisons", "▦"],
    ["hr", "Divider", "A break between sections", "―"],
  ];
  const menu = $("wz-menu");
  menu.innerHTML = INSERTS.map(([cmd, name, hint, ic]) =>
    `<button type="button" role="menuitem" data-ins="${cmd}"><i aria-hidden="true">${ic}</i><span><b>${name}</b><small>${hint}</small></span></button>`).join("");
  let slash = null; // the paragraph holding the "/" that opened the menu
  function openMenu(rect, fromSlash = null) {
    slash = fromSlash;
    menu.hidden = false; bubble.hidden = true;
    menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, rect.left)) + "px";
    const below = rect.bottom + 6;
    menu.style.top = Math.max(8, Math.min(below, innerHeight - menu.offsetHeight - 8)) + "px";
    menu.querySelector("button").focus({ preventScroll: true });
  }
  const closeMenu = () => {
    menu.hidden = true; slash = null;
    ed.querySelectorAll("p[data-temp]").forEach((p) => { if (p.textContent.trim()) delete p.dataset.temp; else p.remove(); }); // opened with "+" but nothing chosen
  };
  $("wz-insert").addEventListener("mousedown", (e) => e.preventDefault());
  $("wz-insert").addEventListener("click", (e) => { if (menu.hidden) openMenu(e.currentTarget.getBoundingClientRect()); else closeMenu(); });
  menu.addEventListener("mousedown", (e) => e.preventDefault());
  menu.addEventListener("click", (e) => {
    const b = e.target.closest("[data-ins]");
    if (!b) return;
    if (slash?.isConnected) { delete slash.dataset.temp; slash.innerHTML = "<br>"; caretInto(slash); saved = sel().getRangeAt(0).cloneRange(); }
    closeMenu();
    run(b.dataset.ins);
  });
  menu.addEventListener("keydown", (e) => {
    const all = [...menu.children], i = all.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length].focus(); }
    else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeMenu(); restore(); }
    else if (e.key === "Backspace") { e.preventDefault(); closeMenu(); restore(); exec("delete"); }
    else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey) { e.preventDefault(); closeMenu(); restore(); exec("insertText", e.key); } // just typing
  });
  const offMenu = (e) => {
    if (!menu.isConnected) return document.removeEventListener("mousedown", offMenu);
    if (!menu.hidden && !menu.contains(e.target) && !e.target.closest("#wz-insert")) closeMenu();
  };
  document.addEventListener("mousedown", offMenu);

  function callout(type) {
    let q = closest(/^BLOCKQUOTE$/);
    if (q?.dataset.cb === type) return run("quote"); // same box again: back to normal text
    if (!q) {
      if (closest(/^(UL|OL)$/)) exec(closest(/^OL$/) ? "insertOrderedList" : "insertUnorderedList");
      exec("formatBlock", "<blockquote>");
      q = closest(/^BLOCKQUOTE$/);
    }
    if (q) {
      setCallout(q, type);
      if (type === "KEY" && !q.textContent.trim()) { q.innerHTML = "<ul><li><br></li></ul>"; caretInto(q.querySelector("li")); }
      if (!q.nextElementSibling) q.insertAdjacentHTML("afterend", "<p><br></p>"); // somewhere to click below the box
    }
  }

  // Small form used for formulas, videos and photo captions. Resolves to the values, "remove" or null (cancelled).
  function ask(title, fields, { removable = false, ok = "Insert", onOpen } = {}) {
    return new Promise((resolve) => {
      const d = document.createElement("dialog");
      d.className = "ask";
      d.innerHTML = `<form method="dialog"><h3>${title}</h3>${fields}
        <div class="ask-btns">${removable ? `<button type="button" class="btn small danger" data-rm-block>Remove</button>` : ""}<span class="grow"></span>
        <button type="button" class="btn small ghost" data-x>Cancel</button><button type="submit" class="btn small">${ok}</button></div></form>`;
      document.body.append(d);
      let out = null;
      const form = d.querySelector("form");
      form.addEventListener("submit", () => { out = Object.fromEntries(new FormData(form)); });
      d.addEventListener("click", (e) => {
        if (e.target.closest("[data-rm-block]")) { out = "remove"; d.close(); }
        if (e.target.closest("[data-x]")) d.close();
      });
      d.addEventListener("close", () => { d.remove(); resolve(out); });
      onOpen?.(d);
      d.showModal();
    });
  }
  async function editFormula(block) {
    const symbols = ["σ", "τ", "ε", "δ", "Δ", "θ", "λ", "μ", "ν", "ρ", "η", "π", "ω", "φ", "α", "β", "γ", "Σ", "∫", "√", "≤", "≥", "≈", "·", "×", "°"];
    const v = await ask("Formula", `
      <div class="fx fx-live" id="fx-live" dir="ltr"></div>
      <div class="fx-keys">${symbols.map((s) => `<button type="button" data-sym="${s}">${s}</button>`).join("")}</div>
      <textarea name="raw" rows="5" autofocus spellcheck="false" aria-label="Formula">${esc(block?.dataset.fx || "σ_{max} = {M y}/{I}\nM: bending moment (N·mm)\ny: distance from the neutral axis (mm)\nI: second moment of area (mm⁴)")}</textarea>
      <p class="muted small"><code>x^2</code> superscript · <code>σ_{max}</code> subscript · <code>{a}/{b}</code> fraction · explain symbols on their own lines: <code>M: bending moment</code></p>`,
    { removable: !!block, ok: block ? "Save" : "Insert", onOpen(d) {
      const t = d.querySelector("textarea"), draw = () => { d.querySelector("#fx-live").innerHTML = formulaHtml(t.value); };
      t.addEventListener("input", draw);
      d.querySelector(".fx-keys").addEventListener("click", (e) => {
        if (!e.target.dataset.sym) return;
        t.setRangeText(e.target.dataset.sym, t.selectionStart, t.selectionEnd, "end"); t.focus(); draw();
      });
      draw();
    } });
    if (!v) return;
    const raw = v === "remove" ? "" : v.raw.replace(/\r/g, "").replace(/`{3,}/g, "").split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
    if (!raw) block?.remove();
    else {
      const box = document.createElement("div");
      box.innerHTML = `<pre><code class="language-formula">${esc(raw)}</code></pre>`;
      dressArticle(box, true);
      if (block) block.replaceWith(box.firstChild); else placeBlock(box.firstChild);
    }
    changed();
  }
  async function editVideo(block) {
    const v = await ask("YouTube video", `
      <label>Video link <input name="url" type="url" required placeholder="https://www.youtube.com/watch?v=…" value="${esc(block?.dataset.yt || "")}"></label>
      <label>Title (optional) <input name="title" maxlength="120" value="${esc(block?.dataset.title || "")}"></label>`, { removable: !!block, ok: block ? "Save" : "Insert" });
    if (!v) return;
    if (v === "remove") { block.remove(); return changed(); }
    const yt = youtubeId(v.url);
    if (!yt) return toast("That isn't a YouTube video link. Add other links under Cover & attachments.", "error");
    const el = videoBlock(yt, v.title.replace(/[[\]]/g, "").trim(), true);
    if (block) block.replaceWith(el); else placeBlock(el);
    changed();
  }
  ed.addEventListener("click", (e) => {
    const f = e.target.closest("[data-fx]"), y = e.target.closest("[data-yt]");
    if (f) editFormula(f); else if (y) editVideo(y);
  });

  // ---- layouts for an empty article. ‹…› marks what the writer still has to fill in (checked before publishing).
  const LAYOUTS = {
    "Case study": "> [!KEY]\n> - ‹Main result, with a number›\n> - ‹What made it work›\n> - ‹What you would do differently›\n\n## The problem\n\n‹What was needed, where, and the constraints›\n\n## Approach\n\n‹The options you compared and why you chose this one›\n\n## Results\n\n| Measure | Before | After |\n| --- | --- | --- |\n| ‹Measure› |   |   |\n\n## Lessons learned\n\n‹Advice for someone doing this next›",
    "Explainer": "> [!KEY]\n> - ‹The idea in one sentence›\n> - ‹Where it is used›\n\n## What it is\n\n‹Plain-language definition›\n\n## How it works\n\n‹The mechanism, step by step. Add a figure with + Insert›\n\n## Where it is used\n\n‹Two or three real applications›\n\n> [!WARNING]\n> ‹A limit or common misunderstanding›\n\n## References\n\n1. ‹Book, standard or paper›",
    "Design calculation": "## What we are calculating\n\n‹The component, the loads and the standard used›\n\n## Given data\n\n| Quantity | Value | Unit |\n| --- | --- | --- |\n| ‹Quantity› |   |   |\n\n## Method\n\n‹Which equation applies and why. Add it with + Insert, Formula›\n\n> [!EXAMPLE]\n> ‹Step 1: put the values in›\n>\n> ‹Step 2: result with units, compared with the limit›\n\n## Check and conclusion\n\n‹Is it safe? What governs the design?›",
    "Lab or test report": "## Aim\n\n‹What you wanted to find out›\n\n## Setup and materials\n\n‹Specimens, equipment and standard. Add a photo with + Insert›\n\n## Procedure\n\n1. ‹First step›\n2. ‹Second step›\n\n## Results\n\n| Specimen | Reading | Unit |\n| --- | --- | --- |\n| ‹A1› |   |   |\n\n## Discussion\n\n‹What the numbers mean and sources of error›\n\n> [!KEY]\n> - ‹Conclusion›",
  };
  $("wz-layouts").innerHTML = `<span>Start with a layout:</span>${Object.keys(LAYOUTS).map((k) => `<button type="button" class="btn small ghost" data-layout="${k}">${k}</button>`).join("")}`;
  $("wz-layouts").addEventListener("click", (e) => {
    const k = e.target.dataset.layout;
    if (!k) return;
    setBody(LAYOUTS[k]);
    ed.classList.remove("is-empty");
    changed();
    ed.focus();
  });

  // ---- links
  function openLink() {
    keep();
    if (!saved || !inEditor(saved.startContainer)) { ed.focus(); return toast("Click inside the article text first."); }
    const a0 = closest(/^A$/);
    if (saved.collapsed && !a0) return toast("Select the words you want to turn into a link first.");
    const r = saved.getBoundingClientRect();
    linkBox.hidden = false; bubble.hidden = true;
    linkBox.style.left = Math.max(8, Math.min(window.innerWidth - linkBox.offsetWidth - 8, r.left)) + "px";
    linkBox.style.top = (r.bottom + 8) + "px";
    $("wz-link-url").value = a0 ? a0.getAttribute("href") : "";
    $("wz-link-rm").hidden = !a0;
    $("wz-link-url").focus();
  }
  const closeLink = () => { linkBox.hidden = true; };
  const applyLink = () => {
    let u = $("wz-link-url").value.trim();
    if (u && !/^https?:\/\//i.test(u)) u = "https://" + u;
    if (u && !safeUrl(u)) return toast("That doesn't look like a web link.", "error");
    closeLink(); restore();
    const a0 = closest(/^A$/);
    if (a0 && saved?.collapsed) { if (u) a0.setAttribute("href", u); else a0.replaceWith(...a0.childNodes); }
    else if (u) exec("createLink", u);
    else exec("unlink");
    changed();
  };
  $("wz-link-ok").onclick = applyLink;
  $("wz-link-rm").onclick = () => { $("wz-link-url").value = ""; applyLink(); };
  $("wz-link-url").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); applyLink(); }
    if (e.key === "Escape") { closeLink(); restore(); }
  });
  document.addEventListener("mousedown", function off(e) {
    if (!linkBox.isConnected) return document.removeEventListener("mousedown", off);
    if (!linkBox.hidden && !linkBox.contains(e.target)) closeLink();
  });

  // ---- where a block goes: at the cursor, splitting the paragraph if the cursor is in the middle of it
  const cleanHtml = () => {
    const c = ed.cloneNode(true);
    c.querySelectorAll(".phbar").forEach((x) => x.remove());
    c.querySelectorAll(".picked,.cur-empty").forEach((x) => x.classList.remove("picked", "cur-empty"));
    return c.innerHTML;
  };
  const emptyP = () => { const p = document.createElement("p"); p.innerHTML = "<br>"; return p; };
  const isBlankP = (n) => n?.nodeType === 1 && n.tagName === "P" && !n.textContent.trim() && !n.querySelector("img");
  function placeBlock(el) {
    let at = saved && inEditor(saved.startContainer) ? saved.startContainer : null;
    while (at && at !== ed && at.parentNode !== ed) at = at.parentNode;
    if (at === ed) at = ed.childNodes[saved.startOffset] || ed.lastChild;
    at ||= ed.lastChild;
    if (!at) ed.append(el);
    else if (isBlankP(at)) at.replaceWith(el);
    else if (at.nodeType === 1 && at.tagName === "P" && saved && at.contains(saved.startContainer)) {
      const tail = document.createRange();
      tail.selectNodeContents(at);
      tail.setStart(saved.startContainer, saved.startOffset);
      const rest = document.createElement("p");
      rest.append(tail.extractContents());
      at.after(el);
      if (rest.textContent.trim() || rest.querySelector("img")) el.after(rest);
      if (isBlankP(at)) at.remove();
    } else at.after(el);
    afterPlace(el);
  }
  function afterPlace(el) {
    if (!el.nextElementSibling) el.after(emptyP()); // always a line to go on writing
    ed.classList.remove("is-empty");
    ed.focus({ preventScroll: true });
    caretInto(el.nextElementSibling.isContentEditable ? el.nextElementSibling : el);
    keep();
  }

  // ---- undo / redo for the whole text, so photos, boxes and formulas are covered too
  let past = [], ahead = [], current = null, histTimer;
  const record = () => {
    clearTimeout(histTimer);
    const now = cleanHtml();
    if (now === current) return;
    if (current !== null) { past.push(current); if (past.length > 100) past.shift(); }
    current = now; ahead = [];
  };
  const recordSoon = () => { clearTimeout(histTimer); histTimer = setTimeout(record, 350); };
  function travel(back) {
    record();
    const from = back ? past : ahead, to = back ? ahead : past;
    if (!from.length) return;
    pick(null);
    to.push(current);
    const before = [...ed.children].map((c) => c.outerHTML);
    current = from.pop();
    ed.innerHTML = current;
    ed.querySelectorAll("[data-up]").forEach((f) => finishUpload(f, uploaded.get(f.dataset.up)));
    const i = [...ed.children].findIndex((c, n) => c.outerHTML !== before[n]);
    const spot = ed.children[i < 0 ? ed.children.length - 1 : i];
    ed.focus({ preventScroll: true });
    if (spot?.isContentEditable) { const r = document.createRange(); r.selectNodeContents(spot); r.collapse(false); const s = sel(); s.removeAllRanges(); s.addRange(r); }
    spot?.scrollIntoView({ block: "nearest" });
    ed.classList.toggle("is-empty", !ed.textContent.trim() && !ed.querySelector("img,hr,table,blockquote"));
  }
  const undo = () => { travel(true); changed(false); };
  const redo = () => { travel(false); changed(false); };

  // ---- photos: shown at once where they were added, uploaded in the background
  async function uploadFile(original) {
    const file = await shrinkImage(original);
    if (file.size > MAX_FILE_MB * 1024 * 1024) throw new Error(`${original.name} is bigger than ${MAX_FILE_MB} MB.`);
    const path = `${state.me.id}/${Date.now()}-${file.name.replace(/[^\w.-]+/g, "_").slice(-80)}`;
    const { error } = await sb.storage.from("media").upload(path, file, { contentType: file.type || undefined });
    if (error) throw new Error(`${file.name}: ${error.message}`);
    return { file, path, url: sb.storage.from("media").getPublicUrl(path).data.publicUrl };
  }
  let uploads = 0, upId = 0;
  const uploaded = new Map(); // upload id → address, for undo steps taken while a photo was uploading
  function finishUpload(fig, url) {
    if (!fig || !url) return;
    fig.querySelector("img").src = url;
    delete fig.dataset.up;
  }
  async function addPhotos(files, place) {
    const list = [...files].filter((f) => f.type.startsWith("image/"));
    if (list.length < files.length) toast("Only photos can go in the text. Add other files under Attachments.", "error");
    if (!list.length) return;
    record();
    const jobs = [];
    let last = null;
    for (const f of list) {
      const id = `${Date.now()}-${++upId}`, blob = URL.createObjectURL(f);
      const fig = photoBlock(blob, "", "");
      fig.dataset.up = id;
      if (last) last.after(fig); else place(fig);
      last = fig;
      jobs.push({ f, id, blob });
    }
    if (last.nextElementSibling === null) last.after(emptyP());
    pick(ed.querySelector(`[data-up="${jobs[0].id}"]`));
    uploads += jobs.length;
    changed();
    for (const j of jobs) {
      const here = () => ed.querySelector(`[data-up="${j.id}"]`);
      try {
        const up = await uploadFile(j.f);
        uploaded.set(j.id, up.url);
        finishUpload(here(), up.url);
      } catch (err) { here()?.remove(); toast(err.message, "error"); }
      URL.revokeObjectURL(j.blob);
      uploads--;
      if (!ed.isConnected) return;
      changed();
    }
  }

  // Selected photo: its small toolbar (size, move, cover, remove)
  let picked = null, armed = false; // armed: chosen by the writer, so Delete removes it (not one that was just added)
  function pick(fig, byWriter = false) {
    armed = byWriter && !!fig;
    if (picked === fig) return;
    if (picked) { picked.classList.remove("picked"); picked.querySelector(".phbar")?.remove(); }
    picked = fig;
    if (!fig) return;
    fig.classList.add("picked");
    const size = fig.dataset.size || "";
    fig.insertAdjacentHTML("afterbegin", `<div class="phbar" contenteditable="false" role="toolbar" aria-label="Photo">
      ${[["small", "Small"], ["medium", "Medium"], ["", "Full width"]].map(([v, l]) => `<button type="button" data-ph-size="${v}" class="${v === size ? "on" : ""}">${l}</button>`).join("")}
      <span class="bsep"></span><button type="button" data-ph="up" title="Move up" aria-label="Move up">↑</button><button type="button" data-ph="down" title="Move down" aria-label="Move down">↓</button>
      <span class="bsep"></span><button type="button" data-ph="cover" title="Show it at the top of the article instead">Make cover</button><button type="button" data-ph="remove">Remove</button></div>`);
  }
  ed.addEventListener("mousedown", (e) => { if (e.target.closest(".phbar")) e.preventDefault(); });
  ed.addEventListener("click", (e) => {
    const fig = e.target.closest("figure.ph"), b = e.target.closest(".phbar button");
    if (!b) return pick(fig, true);
    if (b.dataset.phSize !== undefined) {
      setPhotoSize(fig, b.dataset.phSize);
      fig.querySelectorAll("[data-ph-size]").forEach((x) => x.classList.toggle("on", x === b));
    } else if (b.dataset.ph === "up" || b.dataset.ph === "down") {
      const up = b.dataset.ph === "up";
      let to = up ? fig.previousElementSibling : fig.nextElementSibling;
      while (isBlankP(to)) to = up ? to.previousElementSibling : to.nextElementSibling;
      if (!to) return;
      if (up) to.before(fig); else to.after(fig);
      if (!fig.nextElementSibling) fig.after(emptyP());
      fig.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } else if (b.dataset.ph === "remove") removePhoto(fig);
    else if (b.dataset.ph === "cover") {
      if (fig.dataset.up) return toast("Wait for the upload to finish first.");
      setCover(fig.querySelector("img").src, fig.querySelector("figcaption").textContent.trim());
      removePhoto(fig, true);
    }
    changed();
  });
  function removePhoto(fig, quiet = false) {
    record();
    pick(null);
    const next = fig.nextElementSibling;
    fig.remove();
    if (!ed.children.length) ed.append(emptyP());
    if (next?.isContentEditable) caretInto(next);
    if (!quiet) toast("Photo removed. Press Ctrl+Z to bring it back.");
    changed();
  }
  document.addEventListener("mousedown", function off(e) {
    if (!ed.isConnected) return document.removeEventListener("mousedown", off);
    if (picked && !picked.contains(e.target)) pick(null);
  });
  // Runs before the other key handling: captions, and Backspace next to a photo
  ed.addEventListener("keydown", (e) => {
    const cap = closest(/^FIGCAPTION$/);
    if (cap) {
      if (e.key === "Enter") {
        e.preventDefault(); e.stopImmediatePropagation();
        const fig = cap.parentNode;
        if (!fig.nextElementSibling?.isContentEditable) fig.after(emptyP());
        pick(null); ed.focus({ preventScroll: true }); caretInto(fig.nextElementSibling); changed();
      }
      return;
    }
    if (picked && armed && (e.key === "Backspace" || e.key === "Delete")) { e.preventDefault(); e.stopImmediatePropagation(); return removePhoto(picked); }
    if (e.key === "Backspace" && sel().isCollapsed) {
      const p = closest(/^P$/), prev = p?.parentNode === ed ? p.previousElementSibling : null;
      if (!prev || prev.isContentEditable) return;
      const r = document.createRange(); r.selectNodeContents(p); r.setEnd(sel().anchorNode, sel().anchorOffset);
      if (r.toString()) return;
      e.preventDefault(); e.stopImmediatePropagation(); // first press selects the photo, the next one removes it
      if (prev.matches("figure.ph")) pick(prev, true);
      else { record(); prev.remove(); changed(); }
    } else if (picked && (e.key.length === 1 || /^(Arrow|Enter|Home|End)/.test(e.key))) pick(null);
  });

  $("wz-img").addEventListener("change", (e) => { const files = [...e.target.files]; e.target.value = ""; addPhotos(files, placeBlock); });

  // ---- "+" between any two blocks, and drag & drop with a line showing where the photo will land
  const canvas = $("wz-canvas"), plus = $("wz-plus"), line = $("wz-line");
  const gapY = (before) => { // middle of the space above `before` (null = the end)
    const box = canvas.getBoundingClientRect(), prev = before ? before.previousElementSibling : ed.lastElementChild;
    const top = prev ? prev.getBoundingClientRect().bottom : ed.getBoundingClientRect().top;
    const bottom = before ? before.getBoundingClientRect().top : top + 16;
    return (top + bottom) / 2 - box.top;
  };
  const insertAt = (el, before) => { if (before) before.before(el); else ed.append(el); };
  const blockAt = (y) => [...ed.children].find((c) => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; }) || null;
  let plusBefore; // undefined = hidden
  function showPlus(before, y, atLine = false) {
    plusBefore = before;
    plus.hidden = false;
    plus.classList.toggle("at-line", atLine);
    plus.style.top = y + "px";
  }
  const hidePlus = () => { plus.hidden = true; plusBefore = undefined; };
  function plusOnEmptyLine() { // also what phones use, where there is no mouse to hover
    ed.querySelectorAll(".cur-empty").forEach((x) => x.classList.remove("cur-empty"));
    const p = mode === "visual" && sel().isCollapsed ? closest(/^P$/) : null;
    if (p?.parentNode !== ed || !isBlankP(p) || ed.classList.contains("is-empty")) { if (plus.classList.contains("at-line")) hidePlus(); return; }
    p.classList.add("cur-empty");
    const r = p.getBoundingClientRect();
    showPlus(p, r.top + r.height / 2 - canvas.getBoundingClientRect().top, true);
  }
  canvas.addEventListener("mousemove", (e) => {
    if (mode !== "visual" || !menu.hidden || e.buttons || plus.contains(e.target)) return;
    const y = e.clientY, top = canvas.getBoundingClientRect().top;
    for (const c of ed.children) {
      if (c === ed.firstElementChild && isBlankP(c)) continue;
      const g = gapY(c);
      if (Math.abs(y - top - g) < 11) return showPlus(c, g);
    }
    if (!plus.classList.contains("at-line")) hidePlus();
    plusOnEmptyLine();
  });
  canvas.addEventListener("mouseleave", () => { if (menu.hidden && !plus.classList.contains("at-line")) hidePlus(); });
  plus.addEventListener("mousedown", (e) => e.preventDefault());
  plus.addEventListener("click", () => {
    let p = plusBefore;
    if (!plus.classList.contains("at-line")) { p = emptyP(); p.dataset.temp = "1"; insertAt(p, plusBefore); }
    ed.focus({ preventScroll: true });
    caretInto(p); keep();
    const r = plus.getBoundingClientRect();
    hidePlus();
    openMenu(r, p);
  });

  let dragFig = null;
  ed.addEventListener("dragstart", (e) => {
    dragFig = e.target.closest?.("figure.ph") || null;
    if (dragFig) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", ""); }
  });
  ed.addEventListener("dragend", () => { dragFig = null; line.hidden = true; });
  canvas.addEventListener("dragover", (e) => {
    if (mode !== "visual" || (!dragFig && ![...e.dataTransfer.types].includes("Files"))) return;
    e.preventDefault();
    line.hidden = false;
    line.style.top = gapY(blockAt(e.clientY)) + "px";
  });
  canvas.addEventListener("dragleave", (e) => { if (!canvas.contains(e.relatedTarget)) line.hidden = true; });
  canvas.addEventListener("drop", (e) => {
    line.hidden = true;
    const files = [...(e.dataTransfer?.files || [])];
    if (mode !== "visual" || (!dragFig && !files.length)) return;
    e.preventDefault();
    let before = blockAt(e.clientY);
    if (dragFig) {
      if (before !== dragFig) { record(); insertAt(dragFig, before); }
      if (!ed.lastElementChild.isContentEditable) ed.append(emptyP());
      dragFig = null;
      return changed();
    }
    addPhotos(files, (fig) => { if (isBlankP(before)) before.replaceWith(fig); else insertAt(fig, before); afterPlace(fig); });
  });

  // ---- cover photo: shown at the top, where readers will see it (the first photo in `media`)
  const coverOf = () => media.find(isImage);
  function setCover(url, name = "", path) {
    const m = String(url).match(/\/storage\/v1\/object\/public\/media\/([^?#]+)/);
    const old = coverOf();
    if (old) media.splice(media.indexOf(old), 1);
    media.unshift({ type: "image", url, name, path: path || (m && decodeURIComponent(m[1])) || undefined });
    drawMedia(); changed();
  }
  function drawCover() {
    const c = coverOf();
    $("wz-cover").innerHTML = c
      ? `<figure class="cover"><img src="${esc(safeUrl(c.url))}" alt=""><div class="cover-btns"><button type="button" class="btn small ghost" data-cover="change">Change</button><button type="button" class="btn small ghost" data-cover="remove">Remove</button></div>
          <input class="cover-cap" maxlength="250" aria-label="Cover caption" placeholder="Write a caption (optional)" value="${esc(c.name || "")}"></figure>`
      : `<button type="button" class="wz-addcover" data-cover="change"><b>Add a cover photo</b><small>Shown at the top of your article and on the home page. Without one, the first photo in your text is used on the home page.</small></button>`;
  }
  $("wz-cover").addEventListener("click", (e) => {
    const b = e.target.closest("[data-cover]");
    if (b?.dataset.cover === "change") $("wz-cover-in").click();
    if (b?.dataset.cover === "remove") { media.splice(media.indexOf(coverOf()), 1); drawMedia(); changed(); }
  });
  $("wz-cover").addEventListener("input", (e) => { const c = coverOf(); if (c) { c.name = e.target.value.trim(); changed(); } });
  $("wz-cover-in").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    if (!f.type.startsWith("image/")) return toast("Please choose a photo.", "error");
    $("wz-cover").innerHTML = `<div class="wz-addcover">Uploading ${esc(f.name)}…</div>`;
    uploads++;
    try { const up = await uploadFile(f); setCover(up.url, "", up.path); } catch (err) { toast(err.message, "error"); }
    uploads--;
    drawCover();
  });

  // ---- paste: keep headings, lists, bold, links… from Word or web pages, drop everything else
  ed.addEventListener("paste", async (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const imgs = [...cd.files].filter((f) => f.type.startsWith("image/"));
    e.preventDefault();
    if (closest(/^FIGCAPTION$/)) return exec("insertText", cd.getData("text/plain").replace(/\s+/g, " "));
    if (imgs.length) { keep(); return addPhotos(imgs, placeBlock); }
    record();
    const html = cd.getData("text/html"), text = cd.getData("text/plain");
    if (closest(/^PRE$/)) return exec("insertText", text);
    let mdText = text;
    if (html) {
      const box = document.createElement("div");
      box.innerHTML = DOMPurify.sanitize(html, { ALLOWED_TAGS: PASTE_TAGS, ALLOWED_ATTR: ["href", "src", "alt"] });
      mdText = htmlToMd(box);
    }
    if (!mdText.trim()) return;
    if (!mdText.includes("\n") && !/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|\|)/.test(mdText)) {
      exec("insertHTML", DOMPurify.sanitize(marked.parseInline(mdText)) || esc(mdText));
    } else exec("insertHTML", mdArticle(mdText, true));
    changed();
  });

  // ---- typing shortcuts: "## " heading, "- " list, "> " quote, "--- Enter" divider; Tab in tables
  ed.addEventListener("input", (e) => {
    if (e.inputType === "insertText" && e.data === " ") {
      const b = closest(/^(P|DIV)$/) || closest(/^BLOCKQUOTE$/);
      const t = b?.textContent.replace(/\u00a0/g, " ");
      const map = { "# ": "h2", "## ": "h2", "### ": "h3", "> ": "quote", "- ": "ul", "* ": "ul", "1. ": "ol", "``` ": "pre" };
      if (b && map[t] && !b.querySelector("img") && (b.tagName !== "BLOCKQUOTE" || /^[uo]l$/.test(map[t]))) {
        b.innerHTML = "<br>";
        caretInto(b);
        keep();
        const cmd = map[t];
        setTimeout(() => run(cmd)); // after this edit event finishes, or the browser ignores it
        return;
      }
    }
    if (e.inputType === "insertText" && e.data === "/") {
      const b = closest(/^(P|DIV)$/);
      if (b && b !== ed && b.textContent.trim() === "/" && !b.querySelector("img")) {
        keep();
        const r = sel().getRangeAt(0).getBoundingClientRect();
        setTimeout(() => openMenu(r.width || r.height ? r : b.getBoundingClientRect(), b));
      }
    }
    tidy();
    if (!ed.textContent.trim() && !ed.querySelector("img,hr,table,blockquote")) ed.classList.add("is-empty"); else ed.classList.remove("is-empty");
    changed();
  });
  ed.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === "z" || k === "y")) { e.preventDefault(); return k === "y" || e.shiftKey ? redo() : undo(); }
    if ((e.ctrlKey || e.metaKey) && k === "k") { e.preventDefault(); return openLink(); }
    if (e.key === "Enter" && !e.shiftKey) {
      const b = closest(/^(P|DIV)$/);
      if (b && /^(-{3,}|\*{3,}|_{3,})$/.test(b.textContent.trim())) {
        e.preventDefault();
        const hr = document.createElement("hr"), np = document.createElement("p");
        np.innerHTML = "<br>";
        b.replaceWith(hr, np);
        caretInto(np);
        changed();
        return;
      }
      // Quotes and code blocks: Enter at the very end leaves them (quote: once; code: on an empty last line)
      const box = closest(/^(BLOCKQUOTE|PRE)$/);
      if (box && !closest(/^LI$/)) {
        e.preventDefault();
        const r = sel().getRangeAt(0);
        const after = document.createRange(); after.selectNodeContents(box); after.setStart(r.endContainer, r.endOffset);
        const before = document.createRange(); before.selectNodeContents(box); before.setEnd(r.startContainer, r.startOffset);
        const atEnd = !after.toString().trim() && !after.cloneContents().querySelector?.("img");
        const prev = brText(before.cloneContents());
        if (atEnd && (box.tagName === "BLOCKQUOTE" || /\n$/.test(prev) || !prev.trim())) {
          while (box.lastChild && (box.lastChild.nodeName === "BR" || (box.lastChild.nodeType === 3 && !box.lastChild.nodeValue.trim()))) box.lastChild.remove();
          const np = document.createElement("p"); np.innerHTML = "<br>";
          if (box.textContent.trim()) box.after(np); else box.replaceWith(np);
          caretInto(np);
        } else exec("insertLineBreak");
        changed();
        return;
      }
      // Enter on an empty heading goes back to normal text
      const h = closest(/^H[1-6]$/);
      if (h && !h.textContent.trim()) { e.preventDefault(); run("p"); }
    }
    if (e.key === "Tab") {
      const cell = closest(/^(TD|TH)$/);
      if (cell) {
        e.preventDefault();
        const cells = [...cell.closest("table").querySelectorAll("th,td")];
        let i = cells.indexOf(cell) + (e.shiftKey ? -1 : 1);
        if (i >= cells.length) {
          const row = cell.closest("tr");
          const nr = document.createElement("tr");
          nr.innerHTML = [...row.cells].map(() => "<td><br></td>").join("");
          (cell.closest("tbody") || cell.closest("table")).appendChild(nr);
          cells.push(...nr.cells);
        }
        if (i >= 0) caretInto(cells[i]);
        changed();
      }
    }
  });
  ed.addEventListener("click", (e) => { // Ctrl/Cmd+click opens a link
    const link = e.target.closest("a");
    if (link && (e.ctrlKey || e.metaKey)) window.open(link.href, "_blank", "noopener");
  });

  // ---- Visual ⇄ Markdown
  document.querySelector(".wz-mode").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-mode]");
    if (!b || b.dataset.mode === mode) return;
    if (b.dataset.mode === "md") { mdBox.value = htmlToMd(ed); ed.hidden = true; mdBox.hidden = false; grow(mdBox); mdBox.focus(); }
    else { setBody(mdBox.value); mdBox.hidden = true; ed.hidden = false; ed.focus(); }
    mode = b.dataset.mode;
    ed.classList.toggle("is-empty", !ed.textContent.trim() && !ed.querySelector("img,hr,table"));
    changed();
    document.querySelectorAll(".wz-mode button").forEach((x) => x.classList.toggle("on", x === b));
    document.querySelectorAll("#wz-tools [data-vis] button").forEach((x) => (x.disabled = mode === "md"));
    bubble.hidden = true;
  });
  mdBox.addEventListener("input", () => { grow(mdBox); changed(); });

  // ---- attachments
  const drawMedia = () => {
    drawCover();
    const cover = coverOf();
    $("media-list").innerHTML = media.some((m) => m !== cover)
      ? media.map((m, i) => m === cover ? "" : `<div class="media-item"><span class="kind">${esc(m.type)}</span>
          <a href="${esc(safeUrl(m.url) || "#")}" target="_blank" rel="noopener">${esc(m.name || m.url)}</a>
          ${isImage(m) ? `<button type="button" class="linkish" data-totext="${i}">Put in text</button>` : ""}
          <button type="button" class="linkish" data-rm="${i}">Remove</button></div>`).join("")
      : `<p class="muted">Nothing attached yet.</p>`;
  };
  drawMedia();
  $("media-list").addEventListener("click", (e) => {
    const n = e.target.dataset.totext;
    if (n !== undefined) { // older articles kept extra photos at the end
      const [m] = media.splice(+n, 1);
      record();
      placeBlock(photoBlock(m.url, m.name || "", ""));
      drawMedia(); changed();
      return toast("Photo placed in the text. Use ↑ ↓ or drag it to move it.");
    }
    const i = e.target.dataset.rm;
    if (i !== undefined) { media.splice(+i, 1); drawMedia(); changed(); }
  });
  $("file").addEventListener("change", async (e) => {
    const statusEl = $("upload-status");
    const photos = [...e.target.files].filter((f) => f.type.startsWith("image/")), others = [...e.target.files].filter((f) => !photos.includes(f));
    if (photos.length && mode === "visual") addPhotos(photos, placeBlock);
    for (const original of mode === "visual" ? others : [...e.target.files]) {
      statusEl.textContent = `Uploading ${original.name}…`;
      try {
        const up = await uploadFile(original);
        const t = up.file.type || "";
        const type = t.startsWith("image/") ? "image" : t.startsWith("video/") ? "video" : t.startsWith("audio/") ? "audio" : "file";
        media.push({ type, url: up.url, name: up.file.name, path: up.path });
        drawMedia(); changed();
      } catch (err) { toast(err.message, "error"); }
    }
    statusEl.textContent = "";
    e.target.value = "";
  });
  $("add-link").addEventListener("click", () => {
    const url = safeUrl($("link-url").value.trim());
    if (!url) return toast("Please enter a valid http(s) link", "error");
    media.push({ type: "link", url, name: $("link-name").value.trim() || url });
    $("link-url").value = ""; $("link-name").value = "";
    drawMedia(); changed();
  });
  document.querySelectorAll("input[name=wz-cat]").forEach((r) =>
    r.addEventListener("change", () => { $("specialization").innerHTML = specOptions(r.value, ""); changed(); }));
  $("specialization").addEventListener("change", changed);

  // ---- preview, then submit / publish
  const collect = () => {
    if (uploads) throw new Error("A photo is still uploading. Please wait a moment.");
    const category = document.querySelector("input[name=wz-cat]:checked")?.value;
    const spec = $("specialization").value;
    const payload = {
      title: titleEl.value.replace(/\s+/g, " ").trim(),
      category,
      specialization: SPECIALIZATIONS[category]?.includes(spec) ? spec : null,
      summary: subEl.value.replace(/\s+/g, " ").trim() || null,
      body: bodyText(),
      media,
    };
    if (payload.title.length < 5) { titleEl.focus(); throw new Error("Please give your article a title (at least 5 characters)."); }
    if (!["civil", "mechanical"].includes(category)) { document.querySelector(".wz-side").scrollIntoView({ behavior: "smooth" }); throw new Error("Please choose the field (civil or mechanical) under Story settings."); }
    const todo = payload.body.match(/‹[^›]*›/);
    if (todo) throw new Error(`Still to fill in or delete: ${todo[0]}`);
    if (payload.body.length < 50 && !media.length) throw new Error("Please write at least a few sentences (50+ characters) or attach media.");
    return payload;
  };

  const showPreview = () => {
    let p;
    try { p = collect(); } catch (err) { return toast(err.message, "error"); }
    const pa = { ...p, id, is_bot: false, author: state.me, author_id: state.me.id };
    const images = p.media.filter(isImage);
    const cover = images[0];
    const rest = p.media.filter((m) => m !== cover);
    const hl = highlightsOf(p.body);
    const updating = id && a.status === "approved";
    const primary = admin
      ? `<button class="btn" type="button" data-go="approved">${updating ? "Update published article" : "Publish now"}</button>
         ${updating ? "" : `<button class="btn ghost" type="button" data-go="pending" title="Keep it in the review queue without publishing">Save, don&#39;t publish</button>`}`
      : `<button class="btn" type="button" data-go="pending">${id ? "Resubmit for review" : "Submit for review"}</button>`;
    const bar = (where) => `<div class="wz-pbar ${where}">
        <span class="wz-plabel"><b>Preview</b><small>How readers will see it</small></span><span class="grow"></span>
        <button class="btn ghost" type="button" data-go="edit">← Keep editing</button>${primary}</div>`;
    $("wz-preview-pane").innerHTML = `${bar("top")}
      <article class="read wide">
        <header class="read-head">
          <div class="meta">
            <span class="kindtag member">Article</span>
            <span class="tag ${p.category}">${catLabel(p.category)}</span>
            ${p.specialization ? `<span class="spec">${esc(p.specialization)}</span>` : ""}
          </div>
          <h1 dir="auto">${esc(p.title)}</h1>
          ${p.summary ? `<p class="lead" dir="auto">${esc(p.summary)}</p>` : ""}
          <div class="byline">
            ${avatarHtml(state.me, state.me.full_name)}
            <div><div class="name">${esc(state.me.full_name)}${state.me.college_verified ? ` <span class="badge">✓ verified</span>` : ""}</div>
            <div class="sub">${esc(state.me.specialization || state.me.stream || "")}${state.me.college ? ` · ${esc(state.me.college)}` : ""} · ${readMins(pa)} min read · ${fmtDate(new Date())}</div></div>
          </div>
        </header>
        ${cover ? `<figure class="cover"><img src="${esc(safeUrl(cover.url))}" alt="${esc(cover.name || p.title)}"><figcaption>${esc(cover.name || "")}</figcaption></figure>` : ""}
        <div class="read-grid"><div class="read-main">
          ${hl.length ? `<section class="highlights"><h3>Key highlights</h3><ul>${hl.map((h) => `<li dir="auto">${esc(h)}</li>`).join("")}</ul></section>` : ""}
          <div class="prose" id="t-body" dir="auto">${mdArticle(p.body)}</div>
          ${renderMedia(rest)}</div>
          <aside class="read-side"><section class="side-box toc-side" id="toc-side" hidden><h4>In this article</h4><div class="toc-in"></div></section>
            <section class="side-box"><h4>About the author</h4><div class="about-author">${avatarHtml(state.me, state.me.full_name, "lg")}<div><p><b>${esc(state.me.full_name)}</b></p>${state.me.headline ? `<p class="small">${esc(state.me.headline)}</p>` : ""}</div></div></section></aside></div>
      </article>
      ${bar("bottom")}`;
    drawToc();
    pick(null);
    $("wz-write").hidden = true;
    $("wz-preview-pane").hidden = false;
    $("wz-preview").hidden = true;
    document.querySelector(".wz-mode").hidden = true;
    bubble.hidden = true;
    window.scrollTo(0, 0);
  };
  $("wz-preview").addEventListener("click", showPreview);
  $("wz-preview2").addEventListener("click", showPreview);

  let busy = false;
  $("wz-preview-pane").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-go]");
    if (!b || busy) return;
    if (b.dataset.go === "edit") {
      $("wz-preview-pane").hidden = true; $("wz-write").hidden = false; $("wz-preview").hidden = false;
      document.querySelector(".wz-mode").hidden = false;
      window.scrollTo(0, 0);
      return;
    }
    let payload;
    try { payload = collect(); } catch (err) { return toast(err.message, "error"); }
    if (admin) payload.status = b.dataset.go; // editors publish directly (the database allows this only for admins)
    busy = true;
    document.querySelectorAll("#wz-preview-pane button").forEach((x) => (x.disabled = true));
    try {
      const res = id
        ? await sb.from("articles").update(payload).eq("id", id).select("id,status").single()
        : await sb.from("articles").insert({ ...payload, author_id: state.me.id }).select("id,status").single();
      if (res.error) throw res.error;
      localStorage.removeItem(draftKey);
      if (res.data.status === "approved") {
        toast("Published. It's live now; the home page list and Google pages refresh within a few hours.");
        location.hash = `#/article/${res.data.id}`;
      } else {
        toast(admin ? "Saved in the review queue (not published)." : "Submitted for review. You'll see it published once an editor approves it.");
        location.hash = admin ? `#/article/${res.data.id}` : "#/mine";
      }
    } catch (err) {
      toast(err.message || String(err), "error");
      document.querySelectorAll("#wz-preview-pane button").forEach((x) => (x.disabled = false));
    } finally { busy = false; }
  });

  record();
  if (!a.title) titleEl.focus();
  if (!ed.textContent.trim() && !ed.querySelector("img")) ed.classList.add("is-empty");
}

async function pageMine() {
  if (!state.session) return needLogin();
  view(`<div class="admin-head"><h1>My articles</h1><a class="btn small" href="#/write">Write new</a></div>
    <div class="legend">
      <span><span class="status pending">pending</span> waiting for an editor to review</span>
      <span><span class="status approved">published</span> live on the site</span>
      <span><span class="status rejected">rejected</span> see the reason, then edit and resubmit</span>
    </div>
    <div id="rows"><p class="muted">Loading…</p></div>`);
  const { data, error } = await sb
    .from("articles")
    .select("id,title,category,status,review_note,created_at")
    .eq("author_id", state.session.user.id)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const rows = document.getElementById("rows");
  if (!data.length) {
    rows.innerHTML = `<div class="empty"><p>You haven't written anything yet.</p><a class="btn" href="#/write">Write your first article</a></div>`;
    return;
  }
  rows.innerHTML = `<div class="table">${data
    .map((a) => `<div class="tr">
      <div class="grow"><a href="#/article/${a.id}"><b>${esc(a.title)}</b></a>
        <div class="muted small">${catLabel(a.category)} · ${fmtDate(a.created_at)}
        ${a.status === "rejected" && a.review_note ? ` · <span class="danger-text">Reason: ${esc(a.review_note)}</span>` : ""}</div></div>
      <span class="status ${a.status}">${a.status === "approved" ? "published" : a.status}</span>
      <a class="btn ghost small" href="#/edit/${a.id}">Edit</a>
      <button class="btn danger small" data-del="${a.id}">Delete</button>
    </div>`)
    .join("")}</div>`;
  rows.addEventListener("click", async (e) => {
    if (e.target.dataset.del && (await deleteArticle(e.target.dataset.del))) pageMine();
  });
}

// ------------------------------------------------------------------ admin area (separate screens)
function adminGate() {
  if (!state.session) { needLogin(); return false; }
  if (!isAdmin()) { notAllowed(); return false; }
  return true;
}

const countOf = async (q) => (await q).count || 0;

async function pageAdminDashboard() {
  if (!adminGate()) return;
  view(`<div class="admin-head"><h1>Dashboard</h1><a class="btn small" href="#/write">New article</a></div>
    <div id="stats" class="stats"><p class="muted">Loading…</p></div>
    <div class="admin-grid">
      <section class="panel"><div class="panel-head"><h3>Waiting for review</h3><a href="#/admin/review">See all →</a></div><div id="dash-pending"></div></section>
      <section class="panel"><div class="panel-head"><h3>Latest comments</h3><a href="#/admin/comments">See all →</a></div><div id="dash-comments"></div></section>
    </div>`);

  const art = () => sb.from("articles").select("id", { count: "exact", head: true });
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  const [pending, members, news, rejected, users, comments] = await Promise.all([
    countOf(art().eq("status", "pending")),
    countOf(art().eq("status", "approved").eq("is_bot", false)),
    countOf(art().eq("status", "approved").eq("is_bot", true)),
    countOf(art().eq("status", "rejected")),
    countOf(sb.from("profiles").select("id", { count: "exact", head: true })),
    countOf(sb.from("comments").select("id", { count: "exact", head: true }).gte("created_at", weekAgo)),
  ]);
  const stat = (n, label, href, hot) => `<a class="stat ${hot && n ? "hot" : ""}" href="${href}"><b>${n}</b><span>${label}</span></a>`;
  document.getElementById("stats").innerHTML =
    stat(pending, "Pending review", "#/admin/review", true) +
    stat(members, "Member articles", "#/admin/articles?status=approved&src=members") +
    stat(news, "Collected items", "#/admin/articles?status=approved&src=collected") +
    stat(rejected, "Rejected", "#/admin/articles?status=rejected") +
    stat(users, "Registered users", "#/admin/users") +
    stat(comments, "Comments this week", "#/admin/comments");

  await adminArticleList(document.getElementById("dash-pending"), { status: "pending", limit: 5 }, pageAdminDashboard);
  await adminCommentList(document.getElementById("dash-comments"), 5, pageAdminDashboard);
}

async function pageAdminReview() {
  if (!adminGate()) return;
  view(`<div class="admin-head"><h1>Review queue</h1></div>
    <p class="muted">New and edited articles wait here. Approve to publish, or reject with a reason the author will see.
      Tip: <b>Review one by one</b> opens each article with <kbd>←</kbd> <kbd>→</kbd> keys and "Approve &amp; next".</p>
    <div id="admin-body"><p class="muted">Loading…</p></div>`);
  await adminArticleList(document.getElementById("admin-body"), { status: "pending", limit: 300, bulk: true, search: false, queue: true }, pageAdminReview);
}

async function pageAdminArticles() {
  if (!adminGate()) return;
  const p = qs();
  const status = ["approved", "rejected", "pending"].includes(p.get("status")) ? p.get("status") : "approved";
  const src = ["members", "collected"].includes(p.get("src")) ? p.get("src") : "";
  const q = p.get("q") || "";
  const link = (o) => "#/admin/articles?" + new URLSearchParams(Object.entries({ status, src, q, ...o }).filter(([, v]) => v));
  const t = (label, o, on) => `<a class="tab ${on ? "active" : ""}" href="${link(o)}">${label}</a>`;
  const gs = document.querySelector("#global-search input");
  if (gs) gs.value = q;
  view(`<div class="admin-head"><h1>Articles</h1></div>
    <div class="tabs">
      ${t("Published", { status: "approved" }, status === "approved")}${t("Pending", { status: "pending" }, status === "pending")}${t("Rejected / unpublished", { status: "rejected" }, status === "rejected")}
      <span class="sep"></span>
      ${t("All sources", { src: "" }, !src)}${t("Member articles", { src: "members" }, src === "members")}${t("Collected (research, R&amp;D, patents)", { src: "collected" }, src === "collected")}
    </div>
    <div id="admin-body"><p class="muted">Loading…</p></div>`);
  await adminArticleList(document.getElementById("admin-body"), { status, src, q, limit: 300, bulk: true }, pageAdminArticles);
}

// Ask for a rejection reason (bulk actions). null = cancelled.
const REJECT_REASONS = [
  "Not related to civil or mechanical engineering",
  "Too short or not enough engineering detail",
  "Duplicate of an article already on the site",
  "Promotional / advertising content",
  "Copied from another source without permission",
];
function askReason(n) {
  return prompt(`Reason for rejecting ${n} article${n > 1 ? "s" : ""} (authors will see it):`, REJECT_REASONS[0]);
}

// Remove articles and their uploaded files. rows: [{media, body, is_bot}]
async function removeArticleFiles(rows) {
  const paths = (rows || []).flatMap((r) => (r.is_bot ? (r.media || []).map((m) => m.path).filter(Boolean) : articleFilePaths(r)));
  for (let i = 0; i < paths.length; i += 100) await sb.storage.from("media").remove(paths.slice(i, i + 100));
}

async function adminArticleList(box, { status, src = "", q = "", limit, bulk = false, search = true, queue = false }, reload) {
  const cq = cleanQ(q);
  // The same filters for the list and for the "… all" buttons
  const scope = (query) => {
    query = query.eq("status", status);
    if (src === "members") query = query.eq("is_bot", false);
    if (src === "collected") query = query.eq("is_bot", true);
    if (cq) query = query.or(`title.ilike.%${cq}%,summary.ilike.%${cq}%,specialization.ilike.%${cq}%`);
    return query;
  };
  const { data, count, error } = await scope(sb
    .from("articles")
    .select("id,title,category,specialization,status,is_bot,source_url,created_at,author:profiles!articles_author_id_fkey(full_name,college,college_verified)", { count: "exact" }))
    .order("created_at", { ascending: status === "pending" })
    .limit(limit);
  if (error) throw error;
  const total = count ?? data.length;
  const plural = (n) => `${n} article${n === 1 ? "" : "s"}`;
  const offWord = status === "approved" ? "Unpublish" : "Reject";

  const bar = bulk ? `<div class="bulkbar">
      ${search ? `<form class="search-inline" id="admin-search"><input name="q" type="search" value="${esc(q)}" placeholder="Search title, summary or specialization…"></form>` : ""}
      ${queue && data.length ? `<a class="btn small" href="#/article/${data[0].id}?review=1">Review one by one →</a>` : ""}
      <label class="small"><input type="checkbox" id="sel-all"> Select all</label>
      <span class="bulk-sel">
        ${status !== "approved" ? `<button class="btn small" data-bulk="approve" disabled>Approve</button>` : ""}
        ${status !== "rejected" ? `<button class="btn ghost small" data-bulk="reject" disabled>${offWord}</button>` : ""}
        <button class="btn danger small" data-bulk="delete" disabled>Delete</button>
      </span>
      <span class="muted small">${plural(total)}${total > data.length ? ` (showing ${data.length})` : ""}</span>
      ${total ? `<span class="bulk-all">
        ${status === "pending" ? `<button class="btn ghost small" data-all="approve">Approve all</button>` : ""}
        ${status !== "rejected" ? `<button class="btn ghost small" data-all="reject">${offWord} all</button>` : ""}
        <button class="btn danger small" data-all="delete">Delete all ${total}</button>
      </span>` : ""}
    </div>` : "";
  if (!data.length) {
    box.innerHTML = bar + `<div class="empty small"><p>${queue ? "🎉 Nothing waiting for review." : `Nothing here${q ? " for this search" : ""}.`}</p></div>`;
  } else {
    box.innerHTML = bar + `<div class="table">${data
      .map((a) => {
        const s = sourceInfo(a);
        return `<div class="tr">
        ${bulk ? `<input type="checkbox" class="sel" value="${a.id}" aria-label="Select">` : ""}
        <div class="grow">
          <a href="#/article/${a.id}${queue ? "?review=1" : ""}"><b>${esc(a.title)}</b></a>
          <div class="muted small"><span class="kindtag ${s.kind}">${s.label}</span> ${catLabel(a.category)}${a.specialization ? ` · ${esc(a.specialization)}` : ""}
            · ${esc(s.name)}${a.author?.college_verified ? " ✓" : ""} · ${fmtDate(a.created_at)}</div>
        </div>
        ${a.status !== "approved" ? `<button class="btn small" data-act="approved" data-id="${a.id}">Approve</button>` : ""}
        ${a.status !== "rejected" ? `<button class="btn ghost small" data-act="rejected" data-id="${a.id}">${a.status === "approved" ? "Unpublish" : "Reject"}</button>` : ""}
        <button class="btn danger small" data-act="delete" data-id="${a.id}">Delete</button>
      </div>`;
      })
      .join("")}</div>`;
  }

  box.addEventListener("click", async (e) => {
    const { act, id } = e.target.dataset;
    if (!act) return;
    const ok = act === "delete" ? await deleteArticle(id) : await setStatus(id, act);
    if (ok) reload();
  });
  if (!bulk) return;
  document.getElementById("admin-search")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const nq = new FormData(e.target).get("q").trim();
    location.hash = "#/admin/articles?" + new URLSearchParams(Object.entries({ status, src, q: nq }).filter(([, v]) => v));
  });
  const sels = () => [...box.querySelectorAll(".sel:checked")].map((c) => c.value);
  const selBtns = [...box.querySelectorAll("[data-bulk]")];
  const refresh = () => {
    const n = sels().length;
    for (const b of selBtns) {
      b.disabled = !n;
      b.textContent = `${{ approve: "Approve", reject: offWord, delete: "Delete" }[b.dataset.bulk]}${n ? ` selected (${n})` : " selected"}`;
    }
  };
  refresh();
  box.addEventListener("change", (e) => {
    if (e.target.id === "sel-all") box.querySelectorAll(".sel").forEach((c) => (c.checked = e.target.checked));
    refresh();
  });

  // act on a list of ids, or on everything matching the current filters (ids = null)
  const run = async (what, ids, btn) => {
    const n = ids ? ids.length : total;
    if (!n) return;
    let note = null;
    if (what === "approve" && !confirm(`Publish ${plural(n)}?`)) return;
    if (what === "reject" && (note = status === "approved" ? (confirm(`Unpublish ${plural(n)}? They move to "Rejected / unpublished".`) ? "Unpublished by the editors" : null) : askReason(n)) === null) return;
    if (what === "delete") {
      if (ids && !confirm(`Delete ${plural(n)} permanently? This can't be undone.`)) return;
      if (!ids && (prompt(`Delete ALL ${plural(n)} in this list permanently? This can't be undone.\n\nType DELETE to confirm:`) || "").trim().toUpperCase() !== "DELETE") return;
    }
    btn.disabled = true;
    const target = (query) => (ids ? query.in("id", ids) : scope(query));
    let err;
    if (what === "delete") {
      const { data: rows } = await target(sb.from("articles").select("media,body,is_bot")).limit(5000);
      ({ error: err } = await target(sb.from("articles").delete()));
      if (!err) await removeArticleFiles(rows);
    } else {
      const change = what === "approve" ? { status: "approved", review_note: null } : { status: "rejected", review_note: note };
      ({ error: err } = await target(sb.from("articles").update(change)));
    }
    if (err) { toast(err.message, "error"); btn.disabled = false; return; }
    toast(`${{ approve: "Published", reject: status === "approved" ? "Unpublished" : "Rejected", delete: "Deleted" }[what]} ${plural(n)}`);
    reload();
  };
  for (const b of selBtns) b.addEventListener("click", () => run(b.dataset.bulk, sels(), b));
  box.querySelectorAll("[data-all]").forEach((b) => b.addEventListener("click", () => run(b.dataset.all, null, b)));
}

async function pageAdminComments() {
  if (!adminGate()) return;
  view(`<div class="admin-head"><h1>Comments</h1></div>
    <p class="muted">Comments appear immediately on published articles. Delete anything off-topic or abusive.</p>
    <div id="admin-body"><p class="muted">Loading…</p></div>`);
  await adminCommentList(document.getElementById("admin-body"), 200, pageAdminComments);
}

async function adminCommentList(box, limit, reload) {
  const { data, error } = await sb
    .from("comments")
    .select("id,body,created_at,article_id,article:articles(title),author:profiles(full_name)")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  if (!data.length) { box.innerHTML = `<div class="empty small"><p>No comments yet.</p></div>`; return; }
  box.innerHTML = `<div class="table">${data
    .map((c) => `<div class="tr">
      <div class="grow">
        <div class="small"><b>${esc(c.author?.full_name || "Former member")}</b> on
          <a href="#/article/${c.article_id}">${esc(c.article?.title || "article")}</a> · <span class="muted">${fmtDate(c.created_at)}</span></div>
        <div class="comment-body">${esc(c.body)}</div>
      </div>
      <button class="btn danger small" data-del="${c.id}">Delete</button>
    </div>`)
    .join("")}</div>`;
  box.addEventListener("click", async (e) => {
    const id = e.target.dataset.del;
    if (!id || !confirm("Delete this comment?")) return;
    const { error: err } = await sb.from("comments").delete().eq("id", id);
    if (err) return toast(err.message, "error");
    toast("Comment deleted");
    reload();
  });
}

// ------------------------------------------------------------------ member profiles
const timeAgo = (d) => {
  const sec = (Date.now() - new Date(d)) / 1000;
  if (sec < 3600) return "within the last hour";
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
  if (sec < 30 * 86400) return `${Math.floor(sec / 86400)} day${sec < 2 * 86400 ? "" : "s"} ago`;
  return `on ${fmtDate(d)}`;
};
const storagePath = (url) => { const m = String(url || "").split("/storage/v1/object/public/media/")[1]; return m ? decodeURIComponent(m.split("?")[0]) : null; };
const parseSkills = (v) => [...new Set(String(v || "").split(",").map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean))]
  .slice(0, 15).map((x) => x.slice(0, 40));

// Achievements and extra links on profiles (supabase/006_profile_achievements.sql)
const ACH_KINDS = {
  award: ["🏆", "Award"], certification: ["📜", "Certification"], publication: ["📄", "Publication"],
  project: ["🏗", "Project"], patent: ["💡", "Patent"], other: ["⭐", "Achievement"],
};
const LINK_KINDS = {
  github: ["GitHub", /(^|\.)github\.com$/], scholar: ["Google Scholar", /^scholar\.google\./],
  researchgate: ["ResearchGate", /(^|\.)researchgate\.net$/], orcid: ["ORCID", /(^|\.)orcid\.org$/],
  x: ["X / Twitter", /(^|\.)(x|twitter)\.com$/], youtube: ["YouTube", /(^|\.)(youtube\.com|youtu\.be)$/],
  instagram: ["Instagram", /(^|\.)instagram\.com$/], portfolio: ["Portfolio", null], other: ["Link", null],
};
function linkKindOf(u) {
  try {
    const h = new URL(u).hostname.replace(/^www\./, "");
    for (const [k, [, re]] of Object.entries(LINK_KINDS)) if (re && re.test(h)) return k;
  } catch { /* not a link yet */ }
  return null;
}
const withHttps = (u) => (u && !/^[a-z]+:\/\//i.test(u) ? "https://" + u : u);

function profileCompleteness(p) {
  const checks = [["a photo", p.avatar_url], ["a headline", p.headline], ["an About section", p.bio], ["your specialization", p.specialization],
    ["your workplace", p.organization], ["your city", p.city], ["skills", (p.skills || []).length], ["your LinkedIn", p.linkedin_url],
    ...("achievements" in p ? [["an achievement", (p.achievements || []).length]] : [])];
  const missing = checks.filter(([, v]) => !v).map(([k]) => k);
  return { pct: Math.round((100 * (checks.length - missing.length)) / checks.length), missing };
}

// Square profile photo, 400 × 400, centre-cropped
async function squarePhoto(file, size = 400) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error("Please choose a JPG, PNG or WebP photo.");
  if (file.size > 15 * 1024 * 1024) throw new Error("This photo is too large (over 15 MB).");
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  bmp.close?.();
  const blob = await new Promise((res) => canvas.toBlob(res, "image/webp", 0.85));
  if (!blob) throw new Error("Couldn't read this photo. Try another JPG or PNG.");
  return blob; // Safari may give PNG instead of WebP; the upload uses blob.type
}

// Small article tile for profile pages
function profileTile(a) {
  const s = sourceInfo(a);
  const img = (a.media || []).find(isImage) || (a.is_bot ? null : bodyImage(a.body));
  return `<article class="pf-tile reveal">
    <a class="pf-tile-img${img ? "" : " none"}" href="#/article/${a.id}" tabindex="-1" aria-hidden="true">${img
      ? `<img src="${esc(safeUrl(img.url))}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : `<span>${esc(catLabel(a.category))}</span>`}</a>
    <div class="pf-tile-body">
      <div class="pf-tile-meta"><span class="kindtag ${s.kind}">${s.label}</span>${a.specialization ? `<span>${esc(a.specialization)}</span>` : ""}</div>
      <h3 dir="auto"><a href="#/article/${a.id}">${esc(a.title)}</a></h3>
      ${a.summary ? `<p dir="auto">${esc(a.summary)}</p>` : ""}
      <div class="pf-tile-foot">${fmtDate(a.published_at)} · ${readMins(a)} min read</div>
    </div>
  </article>`;
}

// Share a page: native share sheet on phones, otherwise a small menu
function shareMenuHtml(label = "Share") {
  return `<div class="share-menu"><button type="button" class="btn small ghost" data-share-toggle aria-expanded="false">↗ ${label}</button>
    <div class="share-pop" hidden>
      <button type="button" data-share="copy">🔗 Copy link</button>
      <button type="button" data-share="linkedin">in&nbsp; LinkedIn</button>
      <button type="button" data-share="whatsapp">💬 WhatsApp</button>
      <button type="button" data-share="x">𝕏&nbsp; X (Twitter)</button>
    </div></div>`;
}
function wireShare(root, url, text) {
  const box = root.querySelector(".share-menu");
  if (!box) return;
  const pop = box.querySelector(".share-pop"), tog = box.querySelector("[data-share-toggle]");
  const close = () => { pop.hidden = true; tog.setAttribute("aria-expanded", "false"); };
  tog.addEventListener("click", async () => {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) { try { await navigator.share({ title: text, url }); } catch { /* cancelled */ } return; }
    pop.hidden = !pop.hidden; tog.setAttribute("aria-expanded", String(!pop.hidden));
  });
  document.addEventListener("click", function off(e) { if (!box.isConnected) return document.removeEventListener("click", off); if (!box.contains(e.target)) close(); });
  const u = encodeURIComponent(url), t = encodeURIComponent(text);
  pop.addEventListener("click", async (e) => {
    const k = e.target.closest("[data-share]")?.dataset.share;
    if (!k) return;
    close();
    if (k === "copy") { try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch { prompt("Copy this link:", url); } return; }
    const href = { linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${u}`, whatsapp: `https://wa.me/?text=${t}%20${u}`, x: `https://twitter.com/intent/tweet?url=${u}&text=${t}` }[k];
    window.open(href, "_blank", "noopener");
  });
}

// Fade sections in as they scroll into view, and count numbers up
function animateIn(root) {
  const els = [...root.querySelectorAll(".reveal")];
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !("IntersectionObserver" in window)) { els.forEach((el) => el.classList.add("in")); return; }
  const io = new IntersectionObserver((list) => list.forEach((en) => {
    if (!en.isIntersecting) return;
    io.unobserve(en.target);
    const sib = [...en.target.parentElement.children].filter((x) => x.classList.contains("reveal"));
    en.target.style.transitionDelay = `${Math.min(sib.indexOf(en.target), 8) * 60}ms`;
    en.target.classList.add("in");
  }), { rootMargin: "0px 0px -40px 0px" });
  els.forEach((el) => io.observe(el));
}
function countUp(el) {
  const end = parseInt(el.textContent, 10);
  if (!(end > 1) || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const t0 = performance.now(), dur = Math.min(1200, 400 + end * 20);
  const tick = (t) => { const k = Math.min(1, (t - t0) / dur); el.textContent = Math.round(end * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(tick); };
  el.textContent = "0"; requestAnimationFrame(tick);
}

async function pageProfile(id) {
  view(`<p class="muted">Loading…</p>`);
  const [{ data: p, error }, { data: arts }] = await Promise.all([
    sb.from("profiles").select("*").eq("id", id).maybeSingle(),
    sb.from("articles")
      .select("id,title,summary,body,category,specialization,is_bot,source_url,media,published_at,author_id,author:profiles!articles_author_id_fkey(full_name,college,avatar_url)")
      .eq("author_id", id).eq("status", "approved").order("published_at", { ascending: false }).limit(60),
  ]);
  if (error) throw error;
  if (!p) return view(`<div class="empty"><p>This member doesn't exist or has left ${esc(CONFIG.SITE_NAME)}.</p></div>`);
  const own = state.me?.id === p.id;
  document.title = `${p.full_name} | ${CONFIG.SITE_NAME}`;
  const list = arts || [];
  const mins = list.reduce((n, a) => n + readMins(a), 0);
  const stage = p.year_of_passing > new Date().getFullYear() ? `Student, graduating in ${p.year_of_passing}` : `Graduated in ${p.year_of_passing}`;
  const li = p.linkedin_url && safeUrl(p.linkedin_url), web = p.website_url && safeUrl(p.website_url);
  const comp = own ? profileCompleteness(p) : null;
  const showNudge = own && comp.pct < 100 && localStorage.getItem(`ce_nudge_off_${p.id}`) !== String(comp.pct);
  const first = esc(p.full_name.split(" ")[0]);
  const extraLinks = (Array.isArray(p.links) ? p.links : []).filter((l) => l && safeUrl(l.url));
  const achs = (Array.isArray(p.achievements) ? p.achievements : []).filter((x) => x && x.title)
    .sort((x, y) => (+y.year || 0) - (+x.year || 0));
  const linkBtn = (href, label) => `<a class="pf-link" href="${esc(href)}" target="_blank" rel="noopener nofollow">${esc(label)} <span aria-hidden="true">↗</span></a>`;
  const stat = (n, label) => `<div class="pf-stat reveal"><dt>${label}</dt><dd data-count>${n}</dd></div>`;
  // where each missing item is edited
  const fixLink = { "a photo": "photo", "a headline": "about", "an About section": "about", "your workplace": "about", "your city": "about", skills: "about",
    "your LinkedIn": "links", "an achievement": "ach", "your specialization": "edu" };

  view(`<div class="pf">
    <section class="pf-hero">
      <div class="pf-cover" aria-hidden="true"><span>${esc(catLabel(streamCat(p.stream)))} engineering</span></div>
      <div class="pf-head">
        <div class="pf-avatar">${avatarHtml(p, p.full_name, "xl")}</div>
        <div class="pf-id">
          <h1>${esc(p.full_name)}${p.college_verified ? ` <span class="badge" title="College confirmed by the editors">✓ verified</span>` : ""}${p.role === "admin" ? ` <span class="badge editor">editor</span>` : ""}</h1>
          <p class="pf-headline">${esc(p.headline || p.specialization || p.stream)}</p>
          <ul class="pf-meta">
            <li><span aria-hidden="true">🎓</span> ${esc(p.college)}, ${esc(p.country)}</li>
            ${p.organization ? `<li><span aria-hidden="true">🏢</span> ${esc(p.organization)}</li>` : ""}
            ${p.city ? `<li><span aria-hidden="true">📍</span> ${esc(p.city)}</li>` : ""}
            <li><span aria-hidden="true">🗓</span> Member since ${fmtDate(p.created_at)}</li>
          </ul>
          ${li || web || extraLinks.length ? `<div class="pf-links">
            ${li ? linkBtn(li, "LinkedIn") : ""}${web ? linkBtn(web, "Website") : ""}
            ${extraLinks.map((l) => linkBtn(safeUrl(l.url), l.label || (LINK_KINDS[l.kind] || LINK_KINDS.other)[0])).join("")}
          </div>` : ""}
        </div>
        <div class="pf-actions">
          ${own ? `<a class="btn small" href="#/profile">✎ Edit profile</a><a class="btn small ghost" href="#/mine">My articles &amp; drafts</a>` : followButton(p.id)}
          ${shareMenuHtml(own ? "Share my profile" : "Share profile")}
        </div>
      </div>
      <dl class="pf-stats">
        ${stat(list.length, "Articles")}
        ${stat(mins, "Minutes of reading")}
        ${p.experience_years != null ? stat(p.experience_years, "Years of experience") : ""}
        ${achs.length ? stat(achs.length, "Achievements") : ""}
        <div id="profile-social" class="ps-social" hidden></div>
      </dl>
    </section>

    <div class="pf-grid">
      <aside class="pf-side">
        ${showNudge ? `<section class="side-box pf-nudge reveal">
          <div class="pf-ring" style="--p:${comp.pct}"><span>${comp.pct}%</span></div>
          <div><h4>Complete your profile</h4>
            <ul>${comp.missing.slice(0, 4).map((m) => `<li><a href="#/profile?s=${fixLink[m] || "about"}">Add ${esc(m)}</a></li>`).join("")}</ul>
            <button type="button" class="linkish small" id="nudge-off">Hide for now</button></div>
        </section>` : ""}
        <section class="side-box reveal"><h4>About</h4>${p.bio
          ? `<div class="bio" dir="auto">${esc(p.bio).replace(/\n/g, "<br>")}</div>`
          : `<p class="muted small">${own ? "Tell readers about yourself: what you work on, what you're learning and what you like to write about." : "No bio yet."}</p>`}</section>
        <section class="side-box reveal"><h4>Field &amp; education</h4><dl class="facts">
          <dt>Stream</dt><dd>${esc(p.stream)}</dd>
          ${p.specialization ? `<dt>Specialization</dt><dd><a href="${topicHref(streamCat(p.stream), p.specialization)}">${esc(p.specialization)}</a></dd>` : ""}
          <dt>College</dt><dd>${esc(p.college)}</dd>
          <dt>Status</dt><dd>${esc(stage)}</dd>
        </dl></section>
        ${(p.skills || []).length ? `<section class="side-box reveal"><h4>Skills</h4><div class="skill-chips">${p.skills.map((k) => `<span class="skill">${esc(k)}</span>`).join("")}</div></section>` : ""}
      </aside>
      <div class="pf-main">
        ${achs.length ? `<section class="pf-sec"><h2 class="pf-h">Achievements &amp; certifications <span>${achs.length}</span></h2>
          <ul class="ach-list">${achs.map((x) => {
            const [icon, label] = ACH_KINDS[x.kind] || ACH_KINDS.other;
            const u = x.url && safeUrl(x.url);
            return `<li class="ach reveal" data-kind="${esc(x.kind || "other")}"><span class="ach-ic" aria-hidden="true">${icon}</span><div>
              <div class="ach-t" dir="auto">${u ? `<a href="${esc(u)}" target="_blank" rel="noopener nofollow">${esc(x.title)} ↗</a>` : esc(x.title)}</div>
              <div class="ach-m">${label}${x.org ? ` · ${esc(x.org)}` : ""}${x.year ? ` · ${esc(x.year)}` : ""}</div></div></li>`;
          }).join("")}</ul></section>`
          : own && "achievements" in p ? `<a class="pf-empty-ach reveal" href="#/profile?s=ach">🏆 <span><b>Add your achievements</b><br><span class="muted small">Awards, certifications, publications, projects or patents</span></span><span aria-hidden="true">→</span></a>` : ""}
        <section class="pf-sec"><h2 class="pf-h">${own ? "Your published articles" : `Articles by ${first}`} <span>${list.length}</span></h2>
          ${list.length ? `<div class="pf-tiles">${list.map(profileTile).join("")}</div>`
            : `<div class="empty small reveal"><p>No published articles yet.</p>${own ? `<a class="btn" href="#/write">Write your first article</a>` : ""}</div>`}
        </section>
      </div>
    </div>
  </div>`);
  document.getElementById("nudge-off")?.addEventListener("click", (e) => {
    localStorage.setItem(`ce_nudge_off_${p.id}`, String(comp.pct));
    e.target.closest(".pf-nudge").remove();
  });
  wireShare(app, `${location.origin}${location.pathname}#/u/${p.id}`, `${p.full_name} on ${CONFIG.SITE_NAME}`);
  app.querySelectorAll(".pf-stats [data-count]").forEach(countUp);
  animateIn(app);
  loadProfileSocial(p, list);
  wireFollow(app);
}

// Weekly e-mail switch: off unless the member turns it on. Hidden until database update 011 is run.
async function wireWeekly() {
  const { data, error } = await sb.from("email_prefs").select("weekly").maybeSingle();
  const box = document.getElementById("weekly");
  if (error || !box) return;
  box.checked = !!data?.weekly;
  document.getElementById("weekly-opt").hidden = false;
  for (const ev of ["input", "change"]) box.closest("label").addEventListener(ev, (e) => e.stopPropagation()); // not part of "Save profile"
  box.addEventListener("change", async () => {
    const on = box.checked;
    box.disabled = true;
    const { error: err } = await sb.rpc("set_weekly_email", { turn_on: on });
    box.disabled = false;
    if (err) { box.checked = !on; return toast(err.message, "error"); }
    toast(on ? "Weekly e-mail is on. The next one comes on Monday." : "Weekly e-mail is off.");
  });
}

// From the link in the weekly e-mail; works without signing in. Needs a click, because
// some mail programs open every link by themselves to check it.
function pageUnsubscribe() {
  const token = qs().get("t") || "";
  const card = (title, text, btn = "") => view(`<div class="done-box"><h2>${title}</h2><p>${text}</p>${btn}<p class="small"><a href="#/">Go to the home page</a></p></div>`);
  if (!/^[0-9a-f-]{36}$/i.test(token)) return card("This link is incomplete", `Please use the link from the e-mail again, or switch the e-mail off in <a href="#/profile?s=account">your profile</a>.`);
  card("Stop the weekly e-mail?", "You won't get the top 5 articles any more. Your account stays as it is.", `<p><button type="button" class="btn" id="unsub">Unsubscribe</button></p>`);
  document.getElementById("unsub").addEventListener("click", async (e) => {
    e.target.disabled = true;
    const { data, error } = await sb.rpc("unsubscribe_weekly", { link_token: token });
    if (error) { e.target.disabled = false; return toast(error.message, "error"); }
    if (!data) return card("We don't know this link", `You can switch the e-mail off in <a href="#/profile?s=account">your profile</a>.`);
    card("You're unsubscribed", `You won't get the weekly e-mail any more. Changed your mind? Switch it on again in <a href="#/profile?s=account">your profile</a>.`);
  });
}

async function pageProfileEdit() {
  if (!state.session) return needLogin();
  await refreshMe();
  const p = state.me;
  if (!p) return view(`<div class="empty"><p>We couldn't load your profile. Please sign out and sign in again.</p></div>`);
  const thisYear = new Date().getFullYear();
  const years = [];
  for (let y = thisYear + 6; y >= thisYear - 50; y--) years.push(y);
  if (!years.includes(p.year_of_passing)) years.push(p.year_of_passing);
  const hasExtra = "achievements" in p && "links" in p; // false until update 006 is run
  const achRow = (x = {}) => `<div class="ach-row">
      <select data-f="kind" aria-label="Type">${Object.entries(ACH_KINDS).map(([k, [i, l]]) => `<option value="${k}" ${x.kind === k ? "selected" : ""}>${i} ${k === "other" ? "Other" : l}</option>`).join("")}</select>
      <input data-f="title" maxlength="150" aria-label="Title" placeholder="Title, e.g. Best paper award at NCRACE" value="${esc(x.title || "")}">
      <input data-f="org" maxlength="120" aria-label="Given by" placeholder="Given by / issuer / journal" value="${esc(x.org || "")}">
      <input data-f="year" inputmode="numeric" maxlength="4" aria-label="Year" placeholder="Year" value="${esc(x.year || "")}">
      <input data-f="url" type="url" maxlength="300" aria-label="Link" placeholder="Link to certificate or paper (optional)" value="${esc(x.url || "")}">
      <button type="button" class="row-x" data-rm-row title="Remove" aria-label="Remove">✕</button></div>`;
  const linkRow = (x = {}) => `<div class="link-row">
      <select data-f="kind" aria-label="Link type">${Object.entries(LINK_KINDS).map(([k, [l]]) => `<option value="${k}" ${x.kind === k ? "selected" : ""}>${k === "other" ? "Other" : l}</option>`).join("")}</select>
      <input data-f="url" type="url" maxlength="300" aria-label="Link" placeholder="https://…" value="${esc(x.url || "")}">
      <input data-f="label" maxlength="40" aria-label="Label" placeholder="Label (optional)" value="${esc(x.label || "")}">
      <button type="button" class="row-x" data-rm-row title="Remove" aria-label="Remove">✕</button></div>`;

  const secs = [["photo", "Photo"], ["about", "About you"], ["ach", "Achievements"], ["links", "Links"], ["edu", "Education & field"], ["account", "Account"]];
  view(`<div class="pe">
    <header class="pe-top">
      <div><h1>Edit your profile</h1>
        <p class="muted">Everything here except your e-mail is public: it appears on your profile page and next to your articles.</p></div>
      <a class="btn small ghost" href="#/u/${p.id}">View public profile ↗</a>
    </header>
    <div class="pe-grid">
      <aside class="pe-side">
        <div class="pe-preview" aria-label="Preview of your profile card">
          <div class="pe-pv-cover"></div>
          <span id="pv-avatar">${avatarHtml(p, p.full_name, "lg")}</span>
          <b id="pv-name">${esc(p.full_name)}</b>
          <span id="pv-head" class="small">${esc(p.headline || p.stream)}</span>
          <span id="pv-meta" class="small muted"></span>
          <div class="pe-ring-row"><div class="pf-ring sm" id="pe-ring" style="--p:0"><span>0%</span></div><span class="small muted" id="pe-ring-t">complete</span></div>
        </div>
        <nav class="pe-nav" aria-label="Profile sections">${secs.map(([id, t], i) => `<a href="#" data-sec="${id}"><span class="num">${i + 1}</span>${t}</a>`).join("")}</nav>
      </aside>
      <form id="f" class="form pe-form" novalidate>
      <fieldset class="step pe-sec" id="photo">
        <legend><span class="num">1</span> Photo</legend>
        <div class="pe-photo">
          <span id="pe-avatar">${avatarHtml(p, p.full_name, "xl")}</span>
          <div class="pe-photo-actions">
            <label class="btn small ghost file-btn">Upload a photo<input type="file" id="photo-in" accept="image/jpeg,image/png,image/webp"></label>
            <button type="button" class="linkish" id="photo-remove" ${p.avatar_url ? "" : "hidden"}>Remove photo</button>
            <small class="muted">A clear photo of your face works best. JPG, PNG or WebP; we crop it to a square.</small>
          </div>
        </div>
      </fieldset>
      <fieldset class="step pe-sec" id="about">
        <legend><span class="num">2</span> About you</legend>
        <div class="two">
          <label><span>Full name <span class="req">*</span></span><input name="full_name" required maxlength="80" autocomplete="name" value="${esc(p.full_name)}"></label>
          <label><span>Headline</span><input name="headline" maxlength="120" value="${esc(p.headline || "")}" placeholder="e.g. Site engineer at L&amp;T · M.Tech Structural, NIT Trichy">
            <small class="muted">One line that sums up what you do. Shown under your name.</small></label>
        </div>
        <label><span>About <span class="muted small" id="bio-count"></span></span>
          <textarea name="bio" id="bio" rows="5" maxlength="1500" placeholder="What you work on, your interests, projects you're proud of, what you like to write about…">${esc(p.bio || "")}</textarea></label>
        <div class="three">
          <label><span>Company or organisation</span><input name="organization" maxlength="120" value="${esc(p.organization || "")}" placeholder="Where you work or study now"></label>
          <label><span>City</span><input name="city" maxlength="80" autocomplete="address-level2" value="${esc(p.city || "")}" placeholder="e.g. Chennai"></label>
          <label><span>Years of experience</span><input name="experience_years" type="number" inputmode="numeric" min="0" max="60" value="${p.experience_years ?? ""}" placeholder="0 if you're a student"></label>
        </div>
        <label><span>Skills</span><input name="skills" id="skills" maxlength="700" value="${esc((p.skills || []).join(", "))}" placeholder="e.g. ETABS, AutoCAD, RCC design">
          <small class="muted">Separate with commas, up to 15.</small></label>
        <div class="skill-chips" id="skill-preview"></div>
      </fieldset>
      <fieldset class="step pe-sec" id="ach">
        <legend><span class="num">3</span> Achievements</legend>
        <p class="muted small pe-hint">Awards, certifications (e.g. AutoCAD, PMP, GATE score), papers you published, projects you worked on, patents. Newest first on your profile.</p>
        ${hasExtra ? `<div id="ach-rows">${(p.achievements || []).map(achRow).join("")}</div>
        <button type="button" class="btn small ghost" id="ach-add">+ Add an achievement</button>`
          : `<p class="notice small">Achievements can be added once the admin runs the site's database update 006.</p>`}
      </fieldset>
      <fieldset class="step pe-sec" id="links">
        <legend><span class="num">4</span> Links</legend>
        <div class="two">
          <label><span>LinkedIn profile</span><input name="linkedin_url" type="url" maxlength="220" value="${esc(p.linkedin_url || "")}" placeholder="https://www.linkedin.com/in/your-name"></label>
          <label><span>Website or portfolio</span><input name="website_url" type="url" maxlength="300" value="${esc(p.website_url || "")}" placeholder="https://…"></label>
        </div>
        ${hasExtra ? `<p class="muted small pe-hint">More links: GitHub, Google Scholar, ResearchGate, ORCID, YouTube… Paste a link and its type is picked for you.</p>
        <div id="link-rows">${(p.links || []).map(linkRow).join("")}</div>
        <button type="button" class="btn small ghost" id="link-add">+ Add a link</button>` : ""}
      </fieldset>
      <fieldset class="step pe-sec" id="edu">
        <legend><span class="num">5</span> Education &amp; field</legend>
        ${p.college_verified ? `<p class="notice small">✓ Your college is verified. If you change your college or country, the ✓ badge is removed until the editors check it again.</p>` : ""}
        <div class="three">
          <label><span>Country <span class="req">*</span></span><select name="country" id="country" required><option>${esc(p.country)}</option></select></label>
          <label class="span2"><span>College / University <span class="req">*</span></span>
            <input name="college" id="college" list="colleges" required maxlength="200" autocomplete="off" value="${esc(p.college)}"><datalist id="colleges"></datalist></label>
        </div>
        <div class="three">
          <label><span>Stream <span class="req">*</span></span><select name="stream" id="stream">${STREAMS.map((x) => `<option ${x === p.stream ? "selected" : ""}>${x}</option>`).join("")}</select></label>
          <label><span>Specialization</span><select name="specialization" id="specialization">${specOptions(streamCat(p.stream), p.specialization)}</select></label>
          <label><span>Year of passing <span class="req">*</span></span><select name="year_of_passing" required>${years.map((y) => `<option ${y === p.year_of_passing ? "selected" : ""}>${y}</option>`).join("")}</select></label>
        </div>
      </fieldset>
      <fieldset class="step pe-sec" id="account">
        <legend><span class="num">6</span> Account</legend>
        <p class="small">E-mail: <b>${esc(state.session.user.email)}</b> <span class="muted">(private, never shown on the site)</span></p>
        <p class="small"><a href="#/reset">Change your password</a></p>
        <label class="weekly-opt" id="weekly-opt" hidden><input type="checkbox" id="weekly">
          <span><b>Weekly e-mail</b><small class="muted">The top 5 articles of the week, on Monday mornings. Saved as soon as you tick it; unsubscribe any time.</small></span></label>
      </fieldset>
      <div class="pe-savebar"><span class="small muted" id="pe-dirty">No changes yet</span>
        <a class="btn ghost" href="#/u/${p.id}">Cancel</a><button class="btn" type="submit">Save profile</button></div>
      </form>
    </div>
  </div>`);

  const form = document.getElementById("f");
  wireWeekly();
  // Country and college lists (same source as sign-up)
  loadUniversities().then((unis) => {
    const sel = document.getElementById("country");
    if (!sel) return;
    sel.innerHTML = Object.keys(unis).sort().map((c) => `<option ${c === p.country ? "selected" : ""}>${esc(c)}</option>`).join("")
      + (unis[p.country] ? "" : `<option selected>${esc(p.country)}</option>`);
    const fill = () => { document.getElementById("colleges").innerHTML = (unis[sel.value] || []).map((u) => `<option value="${esc(u.name)}">`).join(""); };
    sel.addEventListener("change", fill);
    fill();
  }).catch(() => { /* keep the current country as the only option */ });
  document.getElementById("stream").addEventListener("change", (e) => {
    document.getElementById("specialization").innerHTML = specOptions(streamCat(e.target.value), "");
  });
  const bio = document.getElementById("bio");
  const bioCount = () => (document.getElementById("bio-count").textContent = `${bio.value.length} / 1500`);
  bio.addEventListener("input", bioCount);
  bioCount();
  const skills = document.getElementById("skills");
  const skillPreview = () => (document.getElementById("skill-preview").innerHTML = parseSkills(skills.value).map((k) => `<span class="skill">${esc(k)}</span>`).join(""));
  skills.addEventListener("input", skillPreview);
  skillPreview();

  if (hasExtra) {
    const addRow = (boxId, html, max, what) => {
      const box = document.getElementById(boxId);
      if (box.children.length >= max) return toast(`You can add up to ${max} ${what}.`, "error");
      box.insertAdjacentHTML("beforeend", html);
      box.lastElementChild.querySelector("input")?.focus();
    };
    document.getElementById("ach-add").addEventListener("click", () => addRow("ach-rows", achRow(), 20, "achievements"));
    document.getElementById("link-add").addEventListener("click", () => addRow("link-rows", linkRow(), 8, "links"));
    form.addEventListener("click", (e) => { if (e.target.closest("[data-rm-row]")) e.target.closest(".ach-row,.link-row").remove(); });
    form.addEventListener("input", (e) => { // pick the link type from the address
      if (e.target.dataset.f !== "url" || !e.target.closest(".link-row")) return;
      const k = linkKindOf(withHttps(e.target.value.trim()));
      if (k) e.target.closest(".link-row").querySelector("[data-f=kind]").value = k;
    });
    if (!(p.achievements || []).length) document.getElementById("ach-add").click();
  }

  // Photo: cropped in the browser, uploaded only when the form is saved
  let newPhoto = null, removePhoto = false;
  const photoIn = document.getElementById("photo-in"), removeBtn = document.getElementById("photo-remove"), slot = document.getElementById("pe-avatar");
  photoIn.addEventListener("change", async () => {
    const file = photoIn.files[0];
    if (!file) return;
    try {
      newPhoto = await squarePhoto(file);
      removePhoto = false;
      const src = URL.createObjectURL(newPhoto);
      slot.innerHTML = `<img class="avatar xl" src="${src}" alt="">`;
      document.getElementById("pv-avatar").innerHTML = `<img class="avatar lg" src="${src}" alt="">`;
      removeBtn.hidden = false;
      ring();
    } catch (e) { toast(e.message, "error"); }
    photoIn.value = "";
  });
  removeBtn.addEventListener("click", () => {
    newPhoto = null; removePhoto = true; removeBtn.hidden = true;
    slot.innerHTML = avatarHtml(null, p.full_name, "xl");
    document.getElementById("pv-avatar").innerHTML = avatarHtml(null, p.full_name, "lg");
    ring();
  });

  // Live preview, completeness ring, section menu and "unsaved changes"
  const pvMeta = () => (document.getElementById("pv-meta").textContent = [form.organization.value.trim(), form.city.value.trim()].filter(Boolean).join(" · "));
  const ring = () => {
    const achN = [...form.querySelectorAll('.ach-row [data-f="title"]')].filter((x) => x.value.trim()).length;
    const c = profileCompleteness({
      avatar_url: newPhoto || (!removePhoto && p.avatar_url), headline: form.headline.value.trim(), bio: form.bio.value.trim(),
      specialization: form.specialization.value, organization: form.organization.value.trim(), city: form.city.value.trim(),
      skills: parseSkills(form.skills.value), linkedin_url: form.linkedin_url.value.trim(), ...(hasExtra ? { achievements: Array(achN) } : {}) });
    const el = document.getElementById("pe-ring");
    el.style.setProperty("--p", c.pct);
    el.querySelector("span").textContent = c.pct + "%";
    document.getElementById("pe-ring-t").textContent = c.pct === 100 ? "complete, great!" : `complete · add ${c.missing[0]}`;
  };
  let dirty = false;
  form.addEventListener("input", (e) => {
    if (e.target.name === "full_name") document.getElementById("pv-name").textContent = e.target.value.trim() || p.full_name;
    if (e.target.name === "headline") document.getElementById("pv-head").textContent = e.target.value.trim() || p.stream;
    if (["organization", "city"].includes(e.target.name)) pvMeta();
    if (!dirty) { dirty = true; document.getElementById("pe-dirty").textContent = "● Unsaved changes"; form.querySelector(".pe-savebar").classList.add("dirty"); }
    ring();
  });
  form.addEventListener("change", ring);
  form.addEventListener("click", (e) => { if (e.target.closest("[data-rm-row], #ach-add")) setTimeout(ring, 0); });
  pvMeta(); ring();

  const nav = document.querySelector(".pe-nav");
  nav.addEventListener("click", (e) => {
    const a = e.target.closest("[data-sec]");
    if (!a) return;
    e.preventDefault();
    document.getElementById(a.dataset.sec).scrollIntoView({ behavior: "smooth", block: "start" });
  });
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((ents) => ents.forEach((en) => {
      if (en.isIntersecting) nav.querySelectorAll("a").forEach((a) => a.classList.toggle("on", a.dataset.sec === en.target.id));
    }), { rootMargin: "-30% 0px -60% 0px" });
    form.querySelectorAll(".pe-sec").forEach((s) => io.observe(s));
  }
  const goTo = qs().get("s");
  if (goTo && document.getElementById(goTo)) setTimeout(() => document.getElementById(goTo).scrollIntoView({ behavior: "smooth", block: "start" }), 150);


  onSubmit(form, async (d) => {
    const full_name = d.full_name.trim().replace(/\s+/g, " ");
    if (!/^[\p{L}][\p{L} .'-]{1,79}$/u.test(full_name)) throw new Error("Please enter your real name (letters only).");
    const li = d.linkedin_url.trim(), web = d.website_url.trim();
    if (li && !/^https:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/[^\s<>"]{1,200}$/i.test(li)) throw new Error("The LinkedIn link should look like https://www.linkedin.com/in/your-name");
    if (web && !/^https:\/\/[^\s<>"]{3,300}$/i.test(web)) throw new Error("The website link must start with https://");
    const exp = d.experience_years === "" ? null : parseInt(d.experience_years, 10);
    if (exp !== null && !(exp >= 0 && exp <= 60)) throw new Error("Years of experience must be between 0 and 60.");
    if ((d.college || "").trim().length < 3) throw new Error("Please enter your college.");
    if (!STREAMS.includes(d.stream)) throw new Error("Please choose your stream.");

    const rows = (sel, fields) => [...form.querySelectorAll(sel)].map((r) =>
      Object.fromEntries(fields.map((f) => [f, r.querySelector(`[data-f=${f}]`).value.trim()])));
    const okUrl = (u) => /^https:\/\/[^\s<>"]{3,300}$/i.test(u);
    const extra = {};
    if (hasExtra) {
      extra.achievements = rows(".ach-row", ["kind", "title", "org", "year", "url"])
        .filter((x) => x.title || x.org || x.url || x.year)
        .map((x, i) => {
          const n = `Achievement ${i + 1}`;
          if (x.title.length < 2) throw new Error(`${n}: please add a title.`);
          if (x.year && !(/^\d{4}$/.test(x.year) && +x.year >= 1950 && +x.year <= thisYear + 1)) throw new Error(`${n}: the year should look like 2024.`);
          const url = withHttps(x.url);
          if (url && !okUrl(url)) throw new Error(`${n}: the link must start with https://`);
          return Object.assign({ kind: ACH_KINDS[x.kind] ? x.kind : "other", title: x.title }, x.org && { org: x.org }, x.year && { year: x.year }, url && { url });
        });
      extra.links = rows(".link-row", ["kind", "url", "label"])
        .filter((x) => x.url || x.label)
        .map((x, i) => {
          const url = withHttps(x.url);
          if (!url || !okUrl(url)) throw new Error(`Link ${i + 1}: please enter a full link starting with https://`);
          return Object.assign({ kind: LINK_KINDS[x.kind] ? x.kind : "other", url }, x.label && { label: x.label });
        });
    }

    let avatar_url = removePhoto ? null : p.avatar_url || null;
    if (newPhoto) {
      const ext = newPhoto.type === "image/png" ? "png" : "webp";
      const path = `${p.id}/avatar-${Date.now()}.${ext}`;
      const { error: upErr } = await sb.storage.from("media").upload(path, newPhoto, { contentType: newPhoto.type, upsert: false });
      if (upErr) throw upErr;
      avatar_url = sb.storage.from("media").getPublicUrl(path).data.publicUrl;
    }
    const row = {
      full_name,
      headline: d.headline.trim() || null,
      bio: d.bio.trim() || null,
      organization: d.organization.trim() || null,
      city: d.city.trim() || null,
      experience_years: exp,
      skills: parseSkills(d.skills),
      linkedin_url: li || null,
      website_url: web || null,
      avatar_url,
      country: d.country.trim(),
      college: d.college.trim(),
      year_of_passing: parseInt(d.year_of_passing, 10),
      stream: d.stream,
      specialization: SPECIALIZATIONS[streamCat(d.stream)].includes(d.specialization) ? d.specialization : null,
      ...extra,
    };
    const { error } = await sb.from("profiles").update(row).eq("id", p.id);
    if (error) {
      if (/column|schema cache/i.test(error.message)) throw new Error("Profiles can't be saved yet: the site's database update (004) hasn't been run. Please tell the admin.");
      if (/check constraint/i.test(error.message)) throw new Error("Some details weren't accepted. Please check the links and the length of each field.");
      throw error;
    }
    // Tidy up the old photo file once the new one is saved
    const old = p.avatar_url !== avatar_url && storagePath(p.avatar_url);
    if (old && old.startsWith(p.id + "/")) sb.storage.from("media").remove([old]);
    const lostBadge = p.college_verified && (row.college !== p.college || row.country !== p.country);
    await refreshMe();
    toast(lostBadge ? "Profile saved. Your ✓ badge comes back once the editors check your new college." : "Profile saved");
    location.hash = `#/u/${p.id}`;
  });
}

// ------------------------------------------------------------------ admin: users
async function pageAdminUsers() {
  if (!adminGate()) return;
  view(`<div class="admin-head"><h1>Users</h1></div>
    <details class="explain">
      <summary>What do <b>Mark verified</b> and <b>Remove ✓ verified</b> do?</summary>
      <p><b>Mark verified</b> gives the member a green <span class="badge">✓ verified</span> badge next to their name on their articles, comments and profile.
        It tells readers that you, the editor, have confirmed the person really studies or studied at the college they listed.
        It does <b>not</b> give them extra rights: their articles still wait for your approval.</p>
      <p><b>Remove ✓ verified</b> takes the badge away. The badge is also removed automatically when a member changes their college or country,
        so a badge can't be carried to a different college.</p>
      <p>Good signs before you verify someone: <span class="chk ok">✓ E-mail confirmed</span> <span class="chk ok">✓ College in list</span> and, strongest of all,
        <span class="chk ok">✓ E-mail matches college</span> (they signed up with their college e-mail). Without those, you can ask for proof such as a student ID or a LinkedIn profile.</p>
    </details>
    <div id="stats" class="stats"><p class="muted">Loading…</p></div>
    <div class="bulkbar user-tools">
      <form class="search-inline" id="u-search" role="search"><input name="q" type="search" placeholder="Search name, e-mail, college, city…" aria-label="Search users"></form>
      <select id="u-filter" aria-label="Show">
        <option value="">All users</option>
        <option value="ready">Ready to verify</option>
        <option value="verified">Verified</option>
        <option value="unverified">Not verified</option>
        <option value="unconfirmed">E-mail not confirmed</option>
        <option value="writers">Have published articles</option>
        <option value="waiting">Have articles waiting</option>
        <option value="admins">Editors</option>
      </select>
      <select id="u-sort" aria-label="Sort">
        <option value="new">Newest first</option><option value="old">Oldest first</option><option value="name">Name A–Z</option>
        <option value="articles">Most articles</option><option value="active">Recently active</option>
      </select>
      <span class="muted small" id="u-count"></span>
    </div>
    <div id="admin-body" class="user-list"><p class="muted">Loading…</p></div>`);

  const [{ data, error }, unis] = await Promise.all([sb.rpc("admin_list_users"), loadUniversities().catch(() => null)]);
  if (error) throw error;
  const users = data.map((u) => {
    const uni = findUni(unis, u.country, u.college);
    return { ...u, inList: !!uni, emailMatch: emailMatchesUni(u.email, uni),
      published: Number(u.published || 0), pending: Number(u.pending || 0), rejected: Number(u.rejected || 0), comments: Number(u.comments || 0) };
  });
  const isReady = (u) => u.email_confirmed && !u.college_verified && (u.inList || u.emailMatch);
  const FILTERS = {
    ready: isReady, verified: (u) => u.college_verified, unverified: (u) => !u.college_verified, unconfirmed: (u) => !u.email_confirmed,
    writers: (u) => u.published > 0, waiting: (u) => u.pending > 0, admins: (u) => u.role === "admin",
    week: (u) => new Date(u.created_at) > Date.now() - 7 * 864e5,
  };
  const SORTS = {
    new: (a, b) => new Date(b.created_at) - new Date(a.created_at),
    old: (a, b) => new Date(a.created_at) - new Date(b.created_at),
    name: (a, b) => a.full_name.localeCompare(b.full_name),
    articles: (a, b) => b.published + b.pending - (a.published + a.pending),
    active: (a, b) => new Date(b.last_sign_in_at || 0) - new Date(a.last_sign_in_at || 0),
  };
  const ui = { q: "", filter: "", sort: "new" };

  const statsBox = document.getElementById("stats");
  const renderStats = () => {
    const tile = (filter, label, hot) => {
      const n = filter ? users.filter(FILTERS[filter]).length : users.length;
      return `<button type="button" class="stat ${hot && n ? "hot" : ""} ${ui.filter === filter ? "on" : ""}" data-filter="${filter}"><b>${n}</b><span>${label}</span></button>`;
    };
    statsBox.innerHTML = tile("", "All users") + tile("ready", "Ready to verify", true) + tile("verified", "Verified") +
      tile("unconfirmed", "E-mail not confirmed") + tile("writers", "Have published") + tile("week", "Joined this week");
  };

  const chk = (ok, yes, no) => `<span class="chk ${ok ? "ok" : ""}">${ok ? "✓" : "–"} ${ok ? yes : no}</span>`;
  const card = (u) => `<article class="ucard ${u.college_verified ? "is-verified" : ""}">
      <div class="ucard-top">
        ${avatarHtml(u, u.full_name, "lg")}
        <div class="ucard-id">
          <div><a class="ucard-name" href="#/u/${u.id}">${esc(u.full_name)}</a>
            ${u.role === "admin" ? `<span class="badge editor">editor</span>` : ""}
            ${u.college_verified ? `<span class="badge">✓ verified</span>` : ""}</div>
          <div class="muted small">${esc(u.headline || u.specialization || u.stream)}${u.organization ? ` · ${esc(u.organization)}` : ""}${u.city ? ` · ${esc(u.city)}` : ""}</div>
          <div class="small"><a href="mailto:${esc(u.email)}">${esc(u.email)}</a></div>
        </div>
        <div class="ucard-actions">
          <button class="btn small ${u.college_verified ? "ghost" : ""}" data-verify="${u.id}"
            title="${u.college_verified ? "Take the ✓ verified badge away" : "Give this member the ✓ verified badge"}">${u.college_verified ? "Remove ✓ verified" : "Mark verified"}</button>
          <a class="btn small ghost" href="#/u/${u.id}">View profile</a>
        </div>
      </div>
      <dl class="ucard-facts">
        <div><dt>College</dt><dd>${esc(u.college)}<span class="muted">${esc(u.country)}</span></dd></div>
        <div><dt>Field</dt><dd>${esc(u.stream.replace(" Engineering", ""))}${u.specialization ? ` · ${esc(u.specialization)}` : ""}<span class="muted">Class of ${u.year_of_passing}</span></dd></div>
        <div><dt>Activity</dt><dd>${u.published} published${u.pending ? ` · <a href="#/admin/review">${u.pending} waiting</a>` : ""}${u.rejected ? ` · ${u.rejected} rejected` : ""}
          <span class="muted">${u.comments} comment${u.comments === 1 ? "" : "s"}</span></dd></div>
        <div><dt>Joined</dt><dd>${fmtDate(u.created_at)}<span class="muted">${u.last_sign_in_at ? `Last signed in ${timeAgo(u.last_sign_in_at)}` : "Never signed in"}</span></dd></div>
      </dl>
      <div class="ucard-checks">
        ${chk(u.email_confirmed, "E-mail confirmed", "E-mail not confirmed")}
        ${chk(u.inList, "College in list", "College not in list")}
        ${chk(u.emailMatch, "E-mail matches college", "Personal e-mail")}
        ${u.linkedin_url && safeUrl(u.linkedin_url) ? `<a class="chk ok" href="${esc(safeUrl(u.linkedin_url))}" target="_blank" rel="noopener">LinkedIn ↗</a>` : ""}
      </div>
    </article>`;

  const box = document.getElementById("admin-body");
  const render = () => {
    const q = ui.q.toLowerCase();
    const shown = users
      .filter((u) => !ui.filter || FILTERS[ui.filter](u))
      .filter((u) => !q || [u.full_name, u.email, u.college, u.country, u.city, u.organization, u.specialization].some((x) => (x || "").toLowerCase().includes(q)))
      .sort(SORTS[ui.sort]);
    document.getElementById("u-count").textContent = `${shown.length} of ${users.length} user${users.length === 1 ? "" : "s"}`;
    box.innerHTML = shown.length ? shown.map(card).join("") : `<div class="empty small"><p>No users match.</p></div>`;
    renderStats();
  };
  render();

  const filterSel = document.getElementById("u-filter");
  filterSel.addEventListener("change", () => { ui.filter = filterSel.value; render(); });
  document.getElementById("u-sort").addEventListener("change", (e) => { ui.sort = e.target.value; render(); });
  const searchIn = document.querySelector("#u-search input");
  searchIn.addEventListener("input", () => { ui.q = searchIn.value.trim(); render(); });
  document.getElementById("u-search").addEventListener("submit", (e) => e.preventDefault());
  statsBox.addEventListener("click", (e) => {
    const t = e.target.closest("[data-filter]");
    if (!t) return;
    ui.filter = t.dataset.filter;
    filterSel.value = FILTERS[ui.filter] && ui.filter !== "week" ? ui.filter : "";
    render();
  });
  box.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-verify]");
    if (!btn) return;
    const u = users.find((x) => x.id === btn.dataset.verify);
    const next = !u.college_verified;
    if (!confirm(next
      ? `Give ${u.full_name} the ✓ verified badge?\n\nReaders will see that the editors confirmed they study or studied at ${u.college}.`
      : `Remove the ✓ verified badge from ${u.full_name}?`)) return;
    btn.disabled = true;
    const { error: err } = await sb.from("profiles").update({ college_verified: next }).eq("id", u.id);
    if (err) { btn.disabled = false; return toast(err.message, "error"); }
    u.college_verified = next;
    toast(next ? `${u.full_name} is now verified` : `Badge removed from ${u.full_name}`);
    render();
  });
}

// ------------------------------------------------------------------ terms, privacy, guidelines
const TERMS_VERSION = "2026-12-17";

function pageTerms() {
  const sec = qs().get("s") || "terms";
  const site = esc(CONFIG.SITE_NAME);
  const contact = CONFIG.CONTACT_EMAIL
    ? `e-mail <a href="mailto:${esc(CONFIG.CONTACT_EMAIL)}">${esc(CONFIG.CONTACT_EMAIL)}</a>`
    : "contact the editors through your account";
  const t = (k, label) => `<a class="tab ${sec === k ? "active" : ""}" href="#/terms?s=${k}">${label}</a>`;
  const pages = {
    terms: `
      <h2>Terms of Use</h2>
      <p>These terms apply when you use ${site}. By creating an account you agree to them.</p>
      <h3>1. Who can join</h3>
      <p>${site} is for students, graduates and professionals in civil and mechanical engineering. You must be at least 16 years old.
        You must give true information about yourself when you register, and keep your password private.
        You are responsible for everything posted from your account.</p>
      <h3>2. What you can post</h3>
      <p>Articles, comments and files must be about civil or mechanical engineering or their specializations, and must follow the
        <a href="#/terms?s=guidelines">Community Guidelines</a>. Every article is reviewed by the editors before it is published.
        The editors may reject, unpublish, edit for formatting or remove any content, and may suspend accounts that break these terms.</p>
      <h3>3. Your content stays yours</h3>
      <p>You keep the copyright in what you write. By posting it, you allow ${site} to display, store, translate automatically and share it
        on this website, without payment. You can delete your articles and comments at any time.
        You confirm that you have the right to post everything you upload, including images, drawings, data and files.</p>
      <h3>4. Content from other sources</h3>
      <p>${site} also shows research abstracts and news summaries collected from public sources. Research abstracts are republished under
        their open licences (such as CC BY 4.0), with credit and a link to the original. News and patent items show a short summary and link to the
        original story. These remain the property of their owners.</p>
      <h3>5. Engineering information is not professional advice</h3>
      <p>Articles are written by members for learning and discussion. They are not checked as professional engineering advice.
        Always follow the applicable codes and standards, and have designs, calculations and site decisions checked by a qualified engineer.</p>
      <h3>6. Translations</h3>
      <p>The translate button uses automatic machine translation, which may not be exact. The original language version is the one that counts.</p>
      <h3>7. Service and changes</h3>
      <p>${site} is provided free and "as is". We may change, pause or stop parts of the service, and may update these terms.
        If we make important changes, we will tell members on the site. Continuing to use ${site} means you accept the updated terms.</p>
      <h3>8. Contact</h3>
      <p>For questions, takedown requests or to report content, ${contact}.</p>`,
    privacy: `
      <h2>Privacy Policy</h2>
      <p>This explains what ${site} collects, why, and what you can do about it.</p>
      <h3>What we collect and why</h3>
      <table class="ptable">
        <tr><th>Information</th><th>Why</th><th>Who can see it</th></tr>
        <tr><td>Full name</td><td>Shown on your articles and comments</td><td>Everyone</td></tr>
        <tr><td>College, country, stream, specialization, year of passing</td><td>To verify you are a genuine student or engineer, place your articles in the right section and show readers your background</td><td>Everyone (shown with your articles)</td></tr>
        <tr><td>E-mail address</td><td>To sign you in, confirm your account and reset your password. The editors also use it to check that it matches your college</td><td>Only you and the editors</td></tr>
        <tr><td>Weekly e-mail setting</td><td>To send you the top articles of the week, only if you switch it on. Every e-mail has an unsubscribe link</td><td>Only you and the editors</td></tr>
        <tr><td>Password</td><td>To protect your account. It is stored encrypted; nobody, including the editors, can read it</td><td>Nobody</td></tr>
        <tr><td>Articles, comments and uploaded files</td><td>To publish them</td><td>Everyone once published; only you and the editors before that</td></tr>
        <tr><td>Date you accepted these terms</td><td>To keep a record of your agreement</td><td>Only the editors</td></tr>
      </table>
      <h3>What we don't do</h3>
      <p>We don't sell or rent your data, show ads, or use tracking or advertising cookies. Your browser also keeps your draft, copies of saved articles for offline reading and where you stopped reading; these stay on your device. Your browser stores a sign-in token and your preferred
        reading language so you stay signed in.</p>
      <h3>Services we use</h3>
      <ul>
        <li><b>Supabase</b> stores accounts, articles and files.</li>
        <li><b>Cloudflare</b> hosts the website.</li>
        <li><b>Resend</b> delivers our e-mails, so it receives your e-mail address and the text of the e-mail.</li>
        <li><b>Translation:</b> when you click Translate, the article text is translated by your browser or, if your browser can't, sent to the MyMemory
          translation service. Your personal details are not sent.</li>
        <li>The list of universities comes from the open Hipo university-domains list.</li>
      </ul>
      <h3>Your choices</h3>
      <ul>
        <li>You can edit or delete your articles and comments at any time.</li>
        <li>To correct your details or delete your account and personal data, ${contact}. We will do it within 30 days.</li>
        <li>When we delete your account, your comments are deleted with it, and the editors also delete your articles unless you ask us to keep them.</li>
      </ul>`,
    guidelines: `
      <h2>Community Guidelines</h2>
      <p>${site} works because members share useful, honest engineering knowledge. Please:</p>
      <h3>Do</h3>
      <ul>
        <li>Write about civil or mechanical engineering and their specializations: design, analysis, materials, construction, manufacturing,
          site experience, research, case studies and careers in these fields.</li>
        <li>Post your own work, in any language. Explain your assumptions, show units and cite codes and standards where you use them.</li>
        <li>Credit every source: link to papers, standards, books and websites you used, and name the owner of any image that isn't yours.</li>
        <li>Be respectful in comments. Disagree with ideas, not people.</li>
      </ul>
      <h3>Don't</h3>
      <ul>
        <li>Copy other people's articles, papers, notes or answers (plagiarism), or upload books, paid standards or software you don't have rights to share.</li>
        <li>Post exam papers or answers from ongoing exams, or anything confidential from your employer or clients.</li>
        <li>Post advertising, spam, referral links, or off-topic content.</li>
        <li>Harass, insult or threaten anyone, or post hateful, violent, sexual or illegal content.</li>
        <li>Share other people's personal information.</li>
        <li>Present unsafe practices as advice without clear warnings.</li>
      </ul>
      <h3>What happens if the guidelines are broken</h3>
      <p>The editors may reject or remove the content. Repeated or serious problems can lead to the account being suspended.
        To report something, ${contact}.</p>`,
  };
  view(`<div class="legal">
    <h1>Terms &amp; policies</h1>
    <p class="muted small">Last updated ${fmtDate(TERMS_VERSION)}</p>
    <div class="tabs">${t("terms", "Terms of Use")}${t("privacy", "Privacy Policy")}${t("guidelines", "Community Guidelines")}</div>
    <div class="legal-body">${pages[sec] || pages.terms}</div>
  </div>`);
}

// ------------------------------------------------------------------ router
const routes = [
  [/^\/?$/, pageHome],
  [/^\/article\/(\d+)$/, pageArticle],
  [/^\/login$/, pageLogin],
  [/^\/register$/, pageRegister],
  [/^\/terms$/, pageTerms],
  [/^\/forgot$/, pageForgot],
  [/^\/reset$/, pageReset],
  [/^\/write$/, () => pageWrite()],
  [/^\/edit\/(\d+)$/, (id) => pageWrite(id)],
  [/^\/mine$/, pageMine],
  [/^\/saved$/, pageSaved],
  [/^\/profile$/, pageProfileEdit],
  [/^\/unsubscribe$/, pageUnsubscribe],
  [/^\/u\/([0-9a-f-]{36})$/, pageProfile],
  [/^\/admin$/, pageAdminDashboard],
  [/^\/admin\/review$/, pageAdminReview],
  [/^\/admin\/articles$/, pageAdminArticles],
  [/^\/admin\/comments$/, pageAdminComments],
  [/^\/admin\/users$/, pageAdminUsers],
];

let pageKeys = null; // keyboard shortcuts of the current page (review mode)
document.addEventListener("keydown", (e) => pageKeys?.(e));

let routeRun = 0;
async function router() {
  const run = ++routeRun;
  pageKeys = null;
  const path = location.hash.replace(/^#/, "").split("?")[0];
  document.title = DEFAULT_TITLE;
  renderNav();
  if (!online() && !/^\/(article\/|saved|terms)/.test(path) && !(path === "/write" && state.me)) return pageSaved();
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) {
      try { await fn(...m.slice(1)); }
      catch (e) {
        if (run !== routeRun) return; // the reader already moved on to another page
        if (online() && /fetch|network|load failed/i.test(e.message) && !(await checkNet())) return router(); // now shows what is saved on this device
        console.error(e);
        view(`<div class="empty"><p>Something went wrong: ${esc(e.message)}</p></div>`);
      }
      return;
    }
  }
  view(`<div class="empty"><p>Page not found. <a href="#/">Go home</a></p></div>`);
}

(async function init() {
  // Links from confirmation / password-reset e-mails arrive as #access_token=…
  const authHash = /access_token=|error_description=/.test(location.hash);
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const isRecovery = hashParams.get("type") === "recovery";
  const authError = hashParams.get("error_description");

  sb.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT" || event === "USER_UPDATED") setTimeout(refreshMe, 0);
  });

  // Offline, renewing an expired sign-in would keep retrying for half a minute: don't wait for it
  drawOnline();
  let started = false;
  if (online()) {
    const me = refreshMe();
    started = await Promise.race([me.then(() => true), new Promise((r) => setTimeout(r, 2500, false))]);
    if (started ? state.session && !state.me : await checkNet()) { if (started) await checkNet(); else { await me; started = true; } }
  } else refreshMe().catch(() => {});
  if (!started) { renderNav(); savedReady = loadSaved(); }
  if (authHash) {
    history.replaceState(null, "", location.pathname + (isRecovery ? "#/reset" : "#/"));
    if (authError) toast(authError, "error");
    else if (!isRecovery && state.session) toast("E-mail confirmed — welcome!");
  }
  window.addEventListener("hashchange", router);
  router();
})();
