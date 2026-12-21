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
      theme: "light",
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
  if (!state.session) {
    nav.innerHTML = `<a href="#/register" class="write hide-sm">${pen} Write</a><a href="#/login">Sign in</a><a class="btn small" href="#/register">Get started</a>`;
    return;
  }
  const here = location.hash.replace(/^#/, "").split("?")[0] || "/";
  const a = (href, label, cls = "") => `<a href="#${href}" class="${cls} ${here === href ? "current" : ""}">${label}</a>`;
  nav.innerHTML = adminArea
    ? `${a("/admin", "Dashboard")}${a("/admin/review", "Review")}${a("/admin/articles", "Articles")}
       ${a("/admin/comments", "Comments")}${a("/admin/users", "Users")}
       <a href="#/" class="btn small ghost">View site</a>
       <button class="linkish" id="logout" type="button">Sign out</button>`
    : `${a("/write", `${pen} Write`, "write")}${a("/mine", "My articles", "hide-sm")}
       ${isAdmin() ? `<a href="#/admin" class="btn small brand">Admin panel</a>` : ""}
       <button class="linkish hide-sm" id="logout" type="button">Sign out</button>
       <a href="#/mine" class="avatar" title="${esc(state.me?.full_name || "")}">${esc(initials(state.me?.full_name))}</a>`;
  document.getElementById("logout").onclick = async () => {
    await sb.auth.signOut();
    await refreshMe();
    location.hash = "#/";
  };
}

// One search box in the header for everyone: readers search the site, the admin searches all articles.
document.getElementById("global-search").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = new FormData(e.target).get("q").trim();
  const params = new URLSearchParams(q ? { q } : {});
  location.hash = isAdmin() && inAdminArea() ? `#/admin/articles?${params}` : `#/${q ? "?" + params : ""}`;
});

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
  const { data: a } = await sb.from("articles").select("media").eq("id", id).maybeSingle();
  const { error } = await sb.from("articles").delete().eq("id", id);
  if (error) { toast(error.message, "error"); return false; }
  const paths = (a?.media || []).map((m) => m.path).filter(Boolean);
  if (paths.length) await sb.storage.from("media").remove(paths);
  toast("Deleted");
  return true;
}

// ------------------------------------------------------------------ article helpers
// Where an item comes from, worked out from its link (collected items) or its author (member articles).
const SOURCE_NAMES = [
  [/mdpi\.com/, "MDPI open-access journals", "research"],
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
  const text = String(body || "")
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

// ------------------------------------------------------------------ pages
function articleCard(a) {
  const s = sourceInfo(a);
  const img = (a.media || []).find(isImage);
  return `<article class="card ${img ? "has-thumb" : ""}">
    ${img ? `<a class="thumb" href="#/article/${a.id}" tabindex="-1" aria-hidden="true"><img src="${esc(safeUrl(img.url))}" alt="" loading="lazy" referrerpolicy="no-referrer"></a>` : ""}
    <div class="who">
      <span class="avatar sm ${a.is_bot ? "src" : ""}">${esc(initials(s.name))}</span>
      <span>${esc(s.name)}</span>
      ${!a.is_bot && a.author?.college ? `<span class="muted">· ${esc(a.author.college)}</span>` : ""}
    </div>
    <h2 dir="auto"><a href="#/article/${a.id}">${esc(a.title)}</a></h2>
    ${a.summary ? `<p dir="auto">${esc(a.summary)}</p>` : ""}
    <div class="foot">
      <span class="kindtag ${s.kind}">${s.label}</span>
      <span class="tag ${a.category}">${catLabel(a.category)}</span>
      ${a.specialization ? `<a class="spec" href="#/?cat=${a.category}&spec=${encodeURIComponent(a.specialization)}">${esc(a.specialization)}</a>` : ""}
      <span>${fmtDate(a.published_at)}</span>
      <span>${readMins(a)} min read</span>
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
  if (!["research", "rnd", "patent", "member"].includes(f.kind)) f.kind = "";
  const page = Math.max(0, parseInt(p.get("page") || "0", 10) || 0);
  const link = (o) => {
    const n = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...f, ...o })) if (v) n.set(k, v);
    const s = n.toString();
    return "#/" + (s ? "?" + s : "");
  };
  const tab = (label, o, active) => `<a class="tab ${active ? "active" : ""}" href="${link({ ...o, page: "" })}">${label}</a>`;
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
          ${tab("All", { cat: "", spec: "" }, !f.cat)}
          ${tab("Civil", { cat: "civil", spec: "" }, f.cat === "civil")}
          ${tab("Mechanical", { cat: "mechanical", spec: "" }, f.cat === "mechanical")}
          <span class="sep"></span>
          ${tab("Research papers", { kind: f.kind === "research" ? "" : "research" }, f.kind === "research")}
          ${tab("R&amp;D news", { kind: f.kind === "rnd" ? "" : "rnd" }, f.kind === "rnd")}
          ${tab("Patents", { kind: f.kind === "patent" ? "" : "patent" }, f.kind === "patent")}
          ${tab("Member articles", { kind: f.kind === "member" ? "" : "member" }, f.kind === "member")}
        </div>
        ${f.cat ? `<div class="filters"><select id="spec" aria-label="Specialization">
            <option value="">All ${catLabel(f.cat).toLowerCase()} specializations</option>
            ${SPECIALIZATIONS[f.cat].map((s) => `<option ${s === f.spec ? "selected" : ""}>${esc(s)}</option>`).join("")}
          </select></div>` : ""}
        ${f.q ? `<p class="searching">Results for <b>${esc(f.q)}</b> · <a href="${link({ q: "", page: "" })}">clear search</a></p>` : ""}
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

  // Admins always see live data (so deletes and approvals show at once)
  const feed = !f.cat && !f.kind && !f.q && !isAdmin() ? await loadFeed() : null;
  const fromFeed = feed && ((page + 1) * PAGE_SIZE <= feed.items.length || feed.items.length === feed.total);
  let query = sb
    .from("articles")
    .select("id,title,summary,body,category,specialization,is_bot,source_url,media,published_at,author:profiles(full_name,college)", { count: "exact" })
    .eq("status", "approved")
    .order("published_at", { ascending: false })
    .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
  if (f.cat) query = query.eq("category", f.cat);
  if (f.spec) query = query.eq("specialization", f.spec);
  if (f.kind === "member") query = query.eq("is_bot", false);
  if (f.kind === "research") query = query.eq("is_bot", true).ilike("source_url", "%mdpi.com%");
  if (f.kind === "patent") query = query.eq("is_bot", true).or("title.ilike.%patent%,source_url.ilike.%ipwatchdog%");
  if (f.kind === "rnd") query = query.eq("is_bot", true).not("source_url", "ilike", "%mdpi.com%").not("title", "ilike", "%patent%");
  const q = cleanQ(f.q);
  if (q) query = query.or(`title.ilike.%${q}%,summary.ilike.%${q}%,specialization.ilike.%${q}%`);

  const { data, count, error } = fromFeed
    ? { data: feed.items.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE), count: feed.total }
    : await query;
  if (error) throw error;
  const list = document.getElementById("list");
  list.innerHTML = data.length
    ? data.map(articleCard).join("")
    : `<div class="empty"><p>Nothing found.</p><p class="small">Try another specialization or tab${f.q ? ", or a different search" : ""}.</p></div>`;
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

async function pageArticle(id) {
  view(`<p class="muted">Loading…</p>`);
  const { data: a, error } = await sb
    .from("articles")
    .select("*, author:profiles(full_name,college,stream,specialization,year_of_passing,college_verified)")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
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
  const gated = !state.session && a.status === "approved";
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
      ? `<p><b>${esc(a.author.full_name)}</b>${a.author.college_verified ? ` <span class="badge">✓ verified</span>` : ""}</p>
         <p class="small">${esc(a.author.specialization || a.author.stream)}<br>${esc(a.author.college)}<br>Class of ${esc(a.author.year_of_passing)}</p>`
      : `<p class="muted small">This member has left ${esc(CONFIG.SITE_NAME)}.</p>`;
  const shareUrl = encodeURIComponent(location.href), shareText = encodeURIComponent(a.title);

  view(`<article class="read wide">
    ${a.status === "pending" ? `<div class="notice">⏳ <b>Waiting for review.</b> Only you and the editors can see this page until it's approved.</div>` : ""}
    ${a.status === "rejected" ? `<div class="notice rejected"><b>Not published.</b>${a.review_note ? ` Reason: ${esc(a.review_note)}.` : ""} Edit the article and submit it again.</div>` : ""}
    <header class="read-head">
      <div class="meta">
        <span class="kindtag ${s.kind}">${s.label}</span>
        <span class="tag ${a.category}">${catLabel(a.category)}</span>
        ${a.specialization ? `<a class="spec" href="#/?cat=${a.category}&spec=${encodeURIComponent(a.specialization)}">${esc(a.specialization)}</a>` : ""}
      </div>
      <h1 id="t-title" dir="auto">${esc(a.title)}</h1>
      ${a.summary && !text.includes(a.summary.replace(/…$/, "")) ? `<p class="lead" id="t-summary" dir="auto">${esc(a.summary)}</p>` : ""}
      <div class="byline">
        <span class="avatar ${a.is_bot ? "src" : ""}">${esc(initials(s.name))}</span>
        <div>
          <div class="name">${esc(s.name)}${!a.is_bot && a.author?.college_verified ? ` <span class="badge" title="College verified by the editors">✓ verified</span>` : ""}</div>
          <div class="sub">${authors ? `By ${esc(authors)}<br>` : ""}${sub} · ${readMins(a)} min read · ${when}</div>
        </div>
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
        </div>
        <div class="prose" id="t-body" dir="auto">${md(pv.text)}</div>
        ${pv.cut ? `<div class="gate-fade"></div>
          <div class="gate-box">
            <h3>Keep reading for free</h3>
            <p>Join CoreEngineers to read the full article, see all photos, comment and translate it into your language.</p>
            <a class="btn big" href="#/register">Join free</a> <a class="btn big ghost" href="#/login">Sign in</a>
          </div>` : renderMedia(rest)}
        ${src && !pv.cut ? `<div class="source-box"><span>${a.is_bot ? `From <b>${esc(s.name)}</b>` : "Reference"}</span>
          <a class="btn small" href="${esc(src)}" target="_blank" rel="noopener">${s.kind === "research" ? "Read the full paper" : "Read the full story"} ↗</a></div>` : ""}
        <div class="actions">
          ${mine && !a.is_bot ? `<a class="btn ghost" href="#/edit/${a.id}">Edit</a>` : ""}
          ${isAdmin() && a.status !== "approved" ? `<button class="btn" data-act="approved">Approve &amp; publish</button>` : ""}
          ${isAdmin() && a.status !== "rejected" ? `<button class="btn ghost" data-act="rejected">${a.status === "approved" ? "Unpublish" : "Reject"}</button>` : ""}
          ${isAdmin() || mine ? `<button class="btn danger" data-act="delete">Delete</button>` : ""}
        </div>
        ${a.status === "approved" ? `<section class="comments" id="comments"><h3>Comments</h3><div id="comment-list"><p class="muted">Loading…</p></div></section>` : ""}
      </div>
      <aside class="read-side">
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
  if (a.status === "approved") loadRelated(a);
  if (a.status === "approved") loadComments(a.id);
  setupTranslate(a);

  app.querySelectorAll("[data-act]").forEach((b) =>
    b.addEventListener("click", async () => {
      const act = b.dataset.act;
      if (act === "delete") { if (await deleteArticle(a.id)) location.hash = isAdmin() ? "#/admin/articles" : "#/mine"; }
      else if (await setStatus(a.id, act)) pageArticle(a.id);
    })
  );
}

async function loadRelated(a) {
  const box = document.getElementById("related");
  const cols = "id,title,summary,body,category,specialization,published_at,is_bot,source_url,media,author:profiles(full_name,college)";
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
      body.innerHTML = md(await translateText(a._shown, target, tr));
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
    body.innerHTML = md(a._shown);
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
        <div class="comment-head"><b>${esc(c.author?.full_name || "Former member")}</b>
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

async function pageWrite(id) {
  if (!state.session) return needLogin();
  if (!state.me) return view(`<div class="empty"><p>Your profile could not be loaded. Please contact the admin.</p></div>`);

  let a = { title: "", category: streamCat(state.me.stream), specialization: state.me.specialization || "", summary: "", body: "", media: [] };
  if (id) {
    const { data, error } = await sb.from("articles").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!data || data.author_id !== state.me.id) return notAllowed();
    a = data;
  }
  const media = [...(a.media || [])];

  view(`<div class="editor">
    <h1>${id ? "Edit article" : "Write an article"}</h1>
    <div class="notice">
      <b>How publishing works:</b> fill in the form, then click <b>Submit for review</b>. An editor checks it
      (usually within a day), and you can follow its status on <a href="#/mine">My articles</a>.
      You can write in <b>any language</b>; readers can translate it with one click.
      Only civil or mechanical engineering topics are accepted.${id && a.status === "approved" ? " <br><b>Note:</b> editing a published article sends it back for review." : ""}
    </div>
    <form id="f" class="form">
      <label><span><span class="num">1</span> Title</span><input name="title" required minlength="5" maxlength="200" dir="auto" value="${esc(a.title)}" placeholder="e.g. Designing a two-way slab: a worked example"></label>
      <fieldset class="radios"><legend><span class="num">2</span> Field</legend>
        <label><input type="radio" name="category" value="civil" ${a.category === "civil" ? "checked" : ""}> Civil engineering</label>
        <label><input type="radio" name="category" value="mechanical" ${a.category === "mechanical" ? "checked" : ""}> Mechanical engineering</label>
      </fieldset>
      <label><span><span class="num">3</span> Specialization <small class="muted">(helps readers find your article)</small></span>
        <select name="specialization" id="specialization">${specOptions(a.category === "mechanical" ? "mechanical" : "civil", a.specialization)}</select></label>
      <label><span><span class="num">4</span> Short summary <small class="muted">(optional, 1–2 sentences shown on the home page)</small></span>
        <textarea name="summary" rows="2" maxlength="500" dir="auto">${esc(a.summary || "")}</textarea></label>
      <div class="body-head">
        <span><span class="num">5</span> Article</span>
        <button type="button" class="linkish" id="toggle-preview">Preview</button>
      </div>
      <textarea name="body" id="body" rows="16" dir="auto" placeholder="Write here. Formatting: # Heading, **bold**, *italic*, - list item, [link text](https://…)">${esc(a.body)}</textarea>
      <div id="preview" class="prose preview" hidden></div>

      <fieldset class="media-edit"><legend><span class="num">6</span> Pictures, files &amp; links <span class="muted">(optional)</span></legend>
        <div id="media-list"></div>
        <div class="row">
          <label class="btn ghost">Upload files
            <input type="file" id="file" multiple hidden
              accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.dwg,.dxf,.step,.stp,.zip,.txt,.csv"></label>
          <span id="upload-status" class="muted">Images, PDFs, drawings, audio, short clips — up to ${MAX_FILE_MB} MB each (large photos are resized for you). For videos, upload to YouTube and add the link below.</span>
        </div>
        <div class="row">
          <input id="link-url" type="url" placeholder="https://… (YouTube video, reference, dataset)">
          <input id="link-name" placeholder="Label (optional)">
          <button type="button" class="btn ghost" id="add-link">Add link</button>
        </div>
      </fieldset>

      <div class="actions">
        <button class="btn" type="submit">${id ? "Save & resubmit for review" : "Submit for review"}</button>
        <a class="btn ghost" href="#/mine">Cancel</a>
      </div>
    </form>
  </div>`);

  const drawMedia = () => {
    document.getElementById("media-list").innerHTML = media.length
      ? media.map((m, i) => `<div class="media-item"><span class="kind">${esc(m.type)}</span>
          <a href="${esc(safeUrl(m.url) || "#")}" target="_blank" rel="noopener">${esc(m.name || m.url)}</a>
          <button type="button" class="linkish" data-rm="${i}">Remove</button></div>`).join("")
      : `<p class="muted">Nothing attached yet.</p>`;
  };
  drawMedia();
  document.getElementById("media-list").addEventListener("click", (e) => {
    const i = e.target.dataset.rm;
    if (i !== undefined) { media.splice(+i, 1); drawMedia(); }
  });

  document.getElementById("file").addEventListener("change", async (e) => {
    const statusEl = document.getElementById("upload-status");
    for (const original of e.target.files) {
      statusEl.textContent = `Preparing ${original.name}…`;
      const file = await shrinkImage(original);
      if (file.size > MAX_FILE_MB * 1024 * 1024) {
        toast(`${original.name} is bigger than ${MAX_FILE_MB} MB. For videos, upload to YouTube and add the link below.`, "error");
        continue;
      }
      statusEl.textContent = `Uploading ${file.name}…`;
      const path = `${state.me.id}/${Date.now()}-${file.name.replace(/[^\w.-]+/g, "_").slice(-80)}`;
      const { error } = await sb.storage.from("media").upload(path, file, { contentType: file.type || undefined });
      if (error) { toast(`${file.name}: ${error.message}`, "error"); continue; }
      const { data } = sb.storage.from("media").getPublicUrl(path);
      const t = file.type || "";
      const type = t.startsWith("image/") ? "image" : t.startsWith("video/") ? "video" : t.startsWith("audio/") ? "audio" : "file";
      media.push({ type, url: data.publicUrl, name: file.name, path });
      drawMedia();
    }
    statusEl.textContent = "Upload finished.";
    e.target.value = "";
  });

  document.getElementById("add-link").addEventListener("click", () => {
    const url = safeUrl(document.getElementById("link-url").value.trim());
    if (!url) return toast("Please enter a valid http(s) link", "error");
    media.push({ type: "link", url, name: document.getElementById("link-name").value.trim() || url });
    document.getElementById("link-url").value = "";
    document.getElementById("link-name").value = "";
    drawMedia();
  });

  document.querySelectorAll("input[name=category]").forEach((r) =>
    r.addEventListener("change", () => {
      document.getElementById("specialization").innerHTML = specOptions(r.value, "");
    })
  );

  document.getElementById("toggle-preview").addEventListener("click", (e) => {
    const body = document.getElementById("body");
    const prev = document.getElementById("preview");
    const showing = !prev.hidden;
    if (!showing) prev.innerHTML = md(body.value) || `<p class="muted">Nothing to preview.</p>`;
    prev.hidden = showing;
    body.hidden = !showing;
    e.target.textContent = showing ? "Preview" : "Back to editing";
  });

  onSubmit(document.getElementById("f"), async (d) => {
    const payload = {
      title: d.title.trim(),
      category: d.category,
      specialization: SPECIALIZATIONS[d.category]?.includes(d.specialization) ? d.specialization : null,
      summary: d.summary.trim() || null,
      body: d.body.trim(),
      media,
    };
    if (payload.title.length < 5) throw new Error("Title must be at least 5 characters.");
    if (!["civil", "mechanical"].includes(payload.category)) throw new Error("Please choose a category.");
    if (payload.body.length < 50 && !media.length) throw new Error("Please write at least a few sentences (50+ characters) or attach media.");

    const res = id
      ? await sb.from("articles").update(payload).eq("id", id).select("id").single()
      : await sb.from("articles").insert({ ...payload, author_id: state.me.id }).select("id").single();
    if (res.error) throw res.error;
    toast("Submitted for review — you'll see it published once approved.");
    location.hash = "#/mine";
  });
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
    <p class="muted">New and edited articles wait here. Approve to publish, or reject with a reason the author will see.</p>
    <div id="admin-body"><p class="muted">Loading…</p></div>`);
  await adminArticleList(document.getElementById("admin-body"), { status: "pending", limit: 200 }, pageAdminReview);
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

async function adminArticleList(box, { status, src = "", q = "", limit, bulk = false }, reload) {
  let query = sb
    .from("articles")
    .select("id,title,category,specialization,status,is_bot,source_url,created_at,author:profiles(full_name,college,college_verified)", { count: "exact" })
    .eq("status", status)
    .order("created_at", { ascending: status === "pending" })
    .limit(limit);
  if (src === "members") query = query.eq("is_bot", false);
  if (src === "collected") query = query.eq("is_bot", true);
  const cq = cleanQ(q);
  if (cq) query = query.or(`title.ilike.%${cq}%,summary.ilike.%${cq}%,specialization.ilike.%${cq}%`);
  const { data, count, error } = await query;
  if (error) throw error;

  const bar = bulk ? `<div class="bulkbar">
      <form class="search-inline" id="admin-search"><input name="q" type="search" value="${esc(q)}" placeholder="Search title, summary or specialization…"></form>
      <label class="small"><input type="checkbox" id="sel-all"> Select all</label>
      <button class="btn danger small" id="del-selected" disabled>Delete selected</button>
      <span class="muted small">${count ?? data.length} article${count === 1 ? "" : "s"}${count > data.length ? ` (showing ${data.length})` : ""}</span>
    </div>` : "";
  if (!data.length) {
    box.innerHTML = bar + `<div class="empty small"><p>Nothing here${q ? " for this search" : ""}.</p></div>`;
  } else {
    box.innerHTML = bar + `<div class="table">${data
      .map((a) => {
        const s = sourceInfo(a);
        return `<div class="tr">
        ${bulk ? `<input type="checkbox" class="sel" value="${a.id}" aria-label="Select">` : ""}
        <div class="grow">
          <a href="#/article/${a.id}"><b>${esc(a.title)}</b></a>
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
  document.getElementById("admin-search").addEventListener("submit", (e) => {
    e.preventDefault();
    const nq = new FormData(e.target).get("q").trim();
    location.hash = "#/admin/articles?" + new URLSearchParams(Object.entries({ status, src, q: nq }).filter(([, v]) => v));
  });
  const delBtn = document.getElementById("del-selected");
  const sels = () => [...box.querySelectorAll(".sel:checked")].map((c) => c.value);
  const refresh = () => { const n = sels().length; delBtn.disabled = !n; delBtn.textContent = n ? `Delete selected (${n})` : "Delete selected"; };
  box.addEventListener("change", (e) => {
    if (e.target.id === "sel-all") box.querySelectorAll(".sel").forEach((c) => (c.checked = e.target.checked));
    refresh();
  });
  delBtn.addEventListener("click", async () => {
    const ids = sels();
    if (!ids.length || !confirm(`Delete ${ids.length} article${ids.length > 1 ? "s" : ""} permanently?`)) return;
    delBtn.disabled = true;
    const { data: rows } = await sb.from("articles").select("media").in("id", ids);
    const { error: err } = await sb.from("articles").delete().in("id", ids);
    if (err) { toast(err.message, "error"); delBtn.disabled = false; return; }
    const paths = (rows || []).flatMap((r) => (r.media || []).map((m) => m.path)).filter(Boolean);
    if (paths.length) await sb.storage.from("media").remove(paths);
    toast(`Deleted ${ids.length} article${ids.length > 1 ? "s" : ""}`);
    reload();
  });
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

async function pageAdminUsers() {
  if (!adminGate()) return;
  view(`<div class="admin-head"><h1>Users</h1></div><div id="admin-body"><p class="muted">Loading…</p></div>`);
  const [{ data, error }, unis] = await Promise.all([sb.rpc("admin_list_users"), loadUniversities().catch(() => null)]);
  if (error) throw error;
  const box = document.getElementById("admin-body");
  box.innerHTML = `<p class="muted">${data.length} registered users. "Email matches college" means the user's e-mail domain belongs to the college they chose — a strong sign they are genuine.</p>
  <div class="table">${data
    .map((u) => {
      const uni = findUni(unis, u.country, u.college);
      const checks = [
        u.email_confirmed ? `<span class="ok">email confirmed</span>` : `<span class="muted">email not confirmed</span>`,
        uni ? `<span class="ok">college in list</span>` : `<span class="muted">college not in list</span>`,
        emailMatchesUni(u.email, uni) ? `<span class="ok">email matches college</span>` : "",
      ].filter(Boolean).join(" · ");
      return `<div class="tr">
        <div class="grow"><b>${esc(u.full_name)}</b>${u.role === "admin" ? ` <span class="badge">admin</span>` : ""}
          <div class="small">${esc(u.email)} · ${esc(u.stream)} · ${u.year_of_passing}</div>
          <div class="small">${esc(u.college)}, ${esc(u.country)}</div>
          <div class="small">${checks}</div></div>
        <button class="btn ${u.college_verified ? "ghost" : ""} small" data-verify="${u.id}" data-v="${u.college_verified}">
          ${u.college_verified ? "Remove ✓ verified" : "Mark verified"}</button>
      </div>`;
    })
    .join("")}</div>`;
  box.addEventListener("click", async (e) => {
    const id = e.target.dataset.verify;
    if (!id) return;
    const { error: err } = await sb.from("profiles").update({ college_verified: e.target.dataset.v !== "true" }).eq("id", id);
    if (err) return toast(err.message, "error");
    toast("Updated");
    pageAdminUsers();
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
        <tr><td>Password</td><td>To protect your account. It is stored encrypted; nobody, including the editors, can read it</td><td>Nobody</td></tr>
        <tr><td>Articles, comments and uploaded files</td><td>To publish them</td><td>Everyone once published; only you and the editors before that</td></tr>
        <tr><td>Date you accepted these terms</td><td>To keep a record of your agreement</td><td>Only the editors</td></tr>
      </table>
      <h3>What we don't do</h3>
      <p>We don't sell or rent your data, show ads, or use tracking or advertising cookies. Your browser stores a sign-in token and your preferred
        reading language so you stay signed in.</p>
      <h3>Services we use</h3>
      <ul>
        <li><b>Supabase</b> stores accounts, articles and files.</li>
        <li><b>GitHub Pages</b> hosts the website.</li>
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
  [/^\/admin$/, pageAdminDashboard],
  [/^\/admin\/review$/, pageAdminReview],
  [/^\/admin\/articles$/, pageAdminArticles],
  [/^\/admin\/comments$/, pageAdminComments],
  [/^\/admin\/users$/, pageAdminUsers],
];

async function router() {
  const path = location.hash.replace(/^#/, "").split("?")[0];
  document.title = DEFAULT_TITLE;
  renderNav();
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) {
      try { await fn(...m.slice(1)); }
      catch (e) { console.error(e); view(`<div class="empty"><p>Something went wrong: ${esc(e.message)}</p></div>`); }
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

  await refreshMe();
  if (authHash) {
    history.replaceState(null, "", location.pathname + (isRecovery ? "#/reset" : "#/"));
    if (authError) toast(authError, "error");
    else if (!isRecovery && state.session) toast("E-mail confirmed — welcome!");
  }
  window.addEventListener("hashchange", router);
  router();
})();
