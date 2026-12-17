/* global supabase, marked, DOMPurify */
"use strict";

const CONFIG = window.CONFIG;
const app = document.getElementById("app");
const MAX_FILE_MB = 50;
const PAGE_SIZE = 12;
const STREAMS = ["Civil Engineering", "Mechanical Engineering", "Other Engineering"];

if (!CONFIG || CONFIG.SUPABASE_URL.includes("YOUR-")) {
  app.innerHTML = `<div class="empty"><h2>Setup needed</h2>
    <p>Open <code>config.js</code> and add your Supabase URL and publishable key (see README.md).</p></div>`;
  throw new Error("config.js not filled in");
}

const sb = supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
const state = { session: null, me: null };

document.title = CONFIG.SITE_NAME;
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

function renderNav() {
  const nav = document.getElementById("nav-links");
  if (!state.session) {
    nav.innerHTML = `<a href="#/login">Sign in</a><a class="btn small" href="#/register">Join</a>`;
    return;
  }
  nav.innerHTML = `
    <a href="#/write">Write</a>
    <a href="#/mine">My articles</a>
    ${isAdmin() ? `<a href="#/admin">Admin</a>` : ""}
    <button class="linkish" id="logout" type="button">Sign out</button>`;
  document.getElementById("logout").onclick = async () => {
    await sb.auth.signOut();
    await refreshMe();
    location.hash = "#/";
  };
}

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
        case "image": return `<figure><img src="${u}" alt="${name}" loading="lazy"><figcaption>${name}</figcaption></figure>`;
        case "video": return `<figure><video src="${u}" controls preload="metadata"></video><figcaption>${name}</figcaption></figure>`;
        case "audio": return `<figure><audio src="${u}" controls preload="metadata"></audio><figcaption>${name}</figcaption></figure>`;
        case "file":  return `<a class="attach" href="${u}" target="_blank" rel="noopener"><span class="kind">File</span>${name}</a>`;
        default:      return `<a class="attach" href="${u}" target="_blank" rel="noopener"><span class="kind">Link</span>${name}</a>`;
      }
    })
    .join("");
  return `<section class="media"><h3>Media &amp; attachments</h3>${items}</section>`;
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

// ------------------------------------------------------------------ pages
function articleCard(a) {
  const by = a.is_bot ? "News bot" : a.author?.full_name || "Member";
  return `<article class="card">
    <div class="meta">
      <span class="tag ${a.category}">${catLabel(a.category)}</span>
      ${a.is_bot ? `<span class="tag news">News</span>` : ""}
      <span>${fmtDate(a.published_at)}</span>
    </div>
    <h2><a href="#/article/${a.id}">${esc(a.title)}</a></h2>
    ${a.summary ? `<p>${esc(a.summary)}</p>` : ""}
    <div class="by">${esc(by)}${!a.is_bot && a.author?.college ? ` · ${esc(a.author.college)}` : ""}</div>
  </article>`;
}

async function pageHome() {
  const p = qs();
  const f = { cat: p.get("cat") || "", src: p.get("src") || "", q: p.get("q") || "" };
  const page = Math.max(0, parseInt(p.get("page") || "0", 10) || 0);
  const link = (o) => {
    const n = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...f, ...o })) if (v) n.set(k, v);
    const s = n.toString();
    return "#/" + (s ? "?" + s : "");
  };
  const tab = (label, o, active) => `<a class="tab ${active ? "active" : ""}" href="${link({ ...o, page: "" })}">${label}</a>`;

  view(`
    <section class="hero">
      <h1>${esc(CONFIG.SITE_NAME)}</h1>
      <p>${esc(CONFIG.TAGLINE)}</p>
      ${state.session ? `<a class="btn" href="#/write">Write an article</a>` : `<a class="btn" href="#/register">Join and write</a>`}
    </section>
    <div class="toolbar">
      <div class="tabs">
        ${tab("All", { cat: "" }, !f.cat)}
        ${tab("Civil", { cat: "civil" }, f.cat === "civil")}
        ${tab("Mechanical", { cat: "mechanical" }, f.cat === "mechanical")}
        <span class="sep"></span>
        ${tab("Everything", { src: "" }, !f.src)}
        ${tab("Community", { src: "community" }, f.src === "community")}
        ${tab("News", { src: "news" }, f.src === "news")}
      </div>
      <form id="search" class="search"><input name="q" value="${esc(f.q)}" placeholder="Search titles…" aria-label="Search titles"></form>
    </div>
    <div id="list" class="list"><p class="muted">Loading…</p></div>
    <div id="pager" class="pager"></div>`);

  document.getElementById("search").addEventListener("submit", (e) => {
    e.preventDefault();
    location.hash = link({ q: new FormData(e.target).get("q").trim(), page: "" });
  });

  let query = sb
    .from("articles")
    .select("id,title,summary,category,is_bot,published_at,author:profiles(full_name,college)", { count: "exact" })
    .eq("status", "approved")
    .order("published_at", { ascending: false })
    .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
  if (f.cat) query = query.eq("category", f.cat);
  if (f.src === "community") query = query.eq("is_bot", false);
  if (f.src === "news") query = query.eq("is_bot", true);
  if (f.q) query = query.ilike("title", `%${f.q.replace(/[%_,()]/g, " ")}%`);

  const { data, count, error } = await query;
  if (error) throw error;
  document.getElementById("list").innerHTML = data.length
    ? data.map(articleCard).join("")
    : `<div class="empty"><p>No articles here yet.</p></div>`;

  const pages = Math.ceil((count || 0) / PAGE_SIZE);
  if (pages > 1) {
    document.getElementById("pager").innerHTML = `
      ${page > 0 ? `<a class="btn ghost" href="${link({ page: String(page - 1) })}">← Newer</a>` : "<span></span>"}
      <span class="muted">Page ${page + 1} of ${pages}</span>
      ${page < pages - 1 ? `<a class="btn ghost" href="${link({ page: String(page + 1) })}">Older →</a>` : "<span></span>"}`;
  }
}

async function pageArticle(id) {
  view(`<p class="muted">Loading…</p>`);
  const { data: a, error } = await sb
    .from("articles")
    .select("*, author:profiles(full_name,college,stream,year_of_passing,college_verified)")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!a) return view(`<div class="empty"><p>This article doesn't exist or hasn't been published yet.</p></div>`);

  const mine = state.me && a.author_id === state.me.id;
  const author = a.is_bot
    ? "News bot · automatically collected"
    : a.author
      ? `${esc(a.author.full_name)}${a.author.college_verified ? ` <span class="badge" title="College verified by admin">✓ verified</span>` : ""}
         · ${esc(a.author.stream)}, ${esc(a.author.college)} (${a.author.year_of_passing})`
      : "Former member";
  const src = a.source_url && safeUrl(a.source_url);

  view(`<article class="read">
    ${a.status !== "approved" ? `<div class="notice ${a.status}">Status: <b>${a.status}</b>${a.review_note ? ` — ${esc(a.review_note)}` : ""}</div>` : ""}
    <div class="meta">
      <span class="tag ${a.category}">${catLabel(a.category)}</span>
      ${a.is_bot ? `<span class="tag news">News</span>` : ""}
      <span>${fmtDate(a.published_at || a.created_at)}</span>
    </div>
    <h1>${esc(a.title)}</h1>
    <div class="by">${author}</div>
    ${a.summary ? `<p class="lead">${esc(a.summary)}</p>` : ""}
    <div class="prose">${md(a.body)}</div>
    ${renderMedia(a.media)}
    ${src ? `<p><a class="btn" href="${esc(src)}" target="_blank" rel="noopener">Read the full story at the source ↗</a></p>` : ""}
    <div class="actions">
      ${mine && !a.is_bot ? `<a class="btn ghost" href="#/edit/${a.id}">Edit</a>` : ""}
      ${isAdmin() && a.status !== "approved" ? `<button class="btn" data-act="approved">Approve &amp; publish</button>` : ""}
      ${isAdmin() && a.status !== "rejected" ? `<button class="btn ghost" data-act="rejected">${a.status === "approved" ? "Unpublish" : "Reject"}</button>` : ""}
      ${isAdmin() || mine ? `<button class="btn danger" data-act="delete">Delete</button>` : ""}
    </div>
  </article>`);

  app.querySelectorAll("[data-act]").forEach((b) =>
    b.addEventListener("click", async () => {
      const act = b.dataset.act;
      if (act === "delete") { if (await deleteArticle(a.id)) location.hash = isAdmin() ? "#/admin" : "#/mine"; }
      else if (await setStatus(a.id, act)) pageArticle(a.id);
    })
  );
}

function pageLogin() {
  if (state.session) { location.hash = "#/"; return; }
  view(`<div class="auth">
    <h1>Sign in</h1>
    <form id="f" class="form">
      <label>Email<input name="email" type="email" required autocomplete="email"></label>
      <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
      <button class="btn" type="submit">Sign in</button>
    </form>
    <p class="muted"><a href="#/forgot">Forgot password?</a> · New here? <a href="#/register">Create an account</a></p>
  </div>`);
  onSubmit(document.getElementById("f"), async (d) => {
    const { error } = await sb.auth.signInWithPassword({ email: d.email.trim(), password: d.password });
    if (error) throw error;
    await refreshMe();
    location.hash = "#/";
  });
}

function pageForgot() {
  view(`<div class="auth">
    <h1>Reset password</h1>
    <form id="f" class="form">
      <label>Email<input name="email" type="email" required autocomplete="email"></label>
      <button class="btn" type="submit">Send reset link</button>
    </form>
  </div>`);
  onSubmit(document.getElementById("f"), async (d) => {
    const { error } = await sb.auth.resetPasswordForEmail(d.email.trim(), { redirectTo: location.origin + location.pathname });
    if (error) throw error;
    view(`<div class="empty"><p>If that e-mail is registered, a reset link is on its way. Check your inbox.</p></div>`);
  });
}

function pageReset() {
  if (!state.session) return needLogin();
  view(`<div class="auth">
    <h1>Choose a new password</h1>
    <form id="f" class="form">
      <label>New password<input name="password" type="password" minlength="8" required autocomplete="new-password"></label>
      <button class="btn" type="submit">Save password</button>
    </form>
  </div>`);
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

  view(`<div class="auth wide">
    <h1>Create your account</h1>
    <p class="muted">For civil and mechanical engineering students, graduates and professionals.</p>
    <form id="f" class="form" novalidate>
      <label>Full name<input name="full_name" required maxlength="80" autocomplete="name"></label>
      <label>Email<input name="email" type="email" required autocomplete="email">
        <small class="muted">Using your college e-mail helps the admin verify you faster.</small></label>
      <label>Password<input name="password" type="password" minlength="8" required autocomplete="new-password">
        <small class="muted">At least 8 characters.</small></label>
      <label>Country
        <select name="country" id="country" required><option value="">Loading countries…</option></select></label>
      <label>College / University
        <input name="college" id="college" list="colleges" required maxlength="200" placeholder="Start typing to search" autocomplete="off">
        <datalist id="colleges"></datalist>
        <small id="college-hint" class="muted"></small></label>
      <div class="two">
        <label>Stream
          <select name="stream" required>
            <option value="">Select…</option>
            ${STREAMS.map((s) => `<option>${s}</option>`).join("")}
          </select></label>
        <label>Year of passing
          <select name="year_of_passing" required>
            <option value="">Select…</option>
            ${years.map((y) => `<option>${y}</option>`).join("")}
          </select></label>
      </div>
      <label class="check"><input type="checkbox" name="agree" required>
        I will only post content related to civil or mechanical engineering, and I understand every article is reviewed before publishing.</label>
      <button class="btn" type="submit">Create account</button>
    </form>
    <p class="muted">Already have an account? <a href="#/login">Sign in</a></p>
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
    else { hint.textContent = "Not in our list — that's fine, the admin will verify it manually."; hint.className = "muted"; }
  };
  document.getElementById("country").addEventListener("change", fillColleges);
  collegeIn.addEventListener("input", updateHint);
  form.email.addEventListener("input", updateHint);
  fillColleges();

  onSubmit(form, async (d) => {
    const full_name = d.full_name.trim().replace(/\s+/g, " ");
    const year = parseInt(d.year_of_passing, 10);
    if (!/^[\p{L}][\p{L} .'-]{1,79}$/u.test(full_name)) throw new Error("Please enter your real name (letters only).");
    if (!/^\S+@\S+\.\S+$/.test(d.email.trim())) throw new Error("Please enter a valid e-mail address.");
    if ((d.password || "").length < 8) throw new Error("Password must be at least 8 characters.");
    if (!d.country?.trim()) throw new Error("Please select your country.");
    if ((d.college || "").trim().length < 3) throw new Error("Please enter your college.");
    if (!STREAMS.includes(d.stream)) throw new Error("Please select your stream.");
    if (!(year >= thisYear - 50 && year <= thisYear + 6)) throw new Error("Please select your year of passing.");
    if (!d.agree) throw new Error("Please accept the posting rules.");

    const { data, error } = await sb.auth.signUp({
      email: d.email.trim(),
      password: d.password,
      options: {
        emailRedirectTo: location.origin + location.pathname,
        data: { full_name, country: d.country.trim(), college: d.college.trim(), stream: d.stream, year_of_passing: String(year) },
      },
    });
    if (error) throw error;
    if (data.session) {
      await refreshMe();
      toast("Welcome!");
      location.hash = "#/";
    } else {
      view(`<div class="empty"><h2>Check your e-mail</h2>
        <p>We sent a confirmation link to <b>${esc(d.email)}</b>. Click it to activate your account.</p></div>`);
    }
  });
}

async function pageWrite(id) {
  if (!state.session) return needLogin();
  if (!state.me) return view(`<div class="empty"><p>Your profile could not be loaded. Please contact the admin.</p></div>`);

  let a = { title: "", category: state.me.stream === "Mechanical Engineering" ? "mechanical" : "civil", summary: "", body: "", media: [] };
  if (id) {
    const { data, error } = await sb.from("articles").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!data || data.author_id !== state.me.id) return notAllowed();
    a = data;
  }
  const media = [...(a.media || [])];

  view(`<div class="editor">
    <h1>${id ? "Edit article" : "Write an article"}</h1>
    <p class="muted">Only civil or mechanical engineering topics. Your article will be published after the admin approves it${id && a.status === "approved" ? " — editing a published article sends it back for review" : ""}.</p>
    <form id="f" class="form">
      <label>Title<input name="title" required minlength="5" maxlength="200" value="${esc(a.title)}"></label>
      <fieldset class="radios"><legend>Category</legend>
        <label><input type="radio" name="category" value="civil" ${a.category === "civil" ? "checked" : ""}> Civil engineering</label>
        <label><input type="radio" name="category" value="mechanical" ${a.category === "mechanical" ? "checked" : ""}> Mechanical engineering</label>
      </fieldset>
      <label>Short summary <small class="muted">(optional, shown on the home page)</small>
        <textarea name="summary" rows="2" maxlength="500">${esc(a.summary || "")}</textarea></label>
      <div class="body-head">
        <span>Article</span>
        <button type="button" class="linkish" id="toggle-preview">Preview</button>
      </div>
      <textarea name="body" id="body" rows="16" placeholder="Write here. Formatting: # Heading, **bold**, *italic*, - list item, [link text](https://…)">${esc(a.body)}</textarea>
      <div id="preview" class="prose preview" hidden></div>

      <fieldset class="media-edit"><legend>Media &amp; attachments</legend>
        <div id="media-list"></div>
        <div class="row">
          <label class="btn ghost">Upload files
            <input type="file" id="file" multiple hidden
              accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.dwg,.dxf,.step,.stp,.zip,.txt,.csv"></label>
          <span id="upload-status" class="muted">Images, PDFs, drawings, audio, short videos — up to ${MAX_FILE_MB} MB each. For long videos, upload to YouTube and add the link below.</span>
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
    for (const file of e.target.files) {
      if (file.size > MAX_FILE_MB * 1024 * 1024) { toast(`${file.name} is bigger than ${MAX_FILE_MB} MB`, "error"); continue; }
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
  view(`<h1>My articles</h1><div id="rows"><p class="muted">Loading…</p></div>`);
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
        ${a.status === "rejected" && a.review_note ? ` · <span class="danger-text">${esc(a.review_note)}</span>` : ""}</div></div>
      <span class="status ${a.status}">${a.status}</span>
      <a class="btn ghost small" href="#/edit/${a.id}">Edit</a>
      <button class="btn danger small" data-del="${a.id}">Delete</button>
    </div>`)
    .join("")}</div>`;
  rows.addEventListener("click", async (e) => {
    if (e.target.dataset.del && (await deleteArticle(e.target.dataset.del))) pageMine();
  });
}

async function pageAdmin() {
  if (!state.session) return needLogin();
  if (!isAdmin()) return notAllowed();
  const tab = qs().get("tab") || "pending";
  const { count } = await sb.from("articles").select("id", { count: "exact", head: true }).eq("status", "pending");
  const t = (k, label) => `<a class="tab ${tab === k ? "active" : ""}" href="#/admin?tab=${k}">${label}</a>`;
  view(`<h1>Admin</h1>
    <div class="tabs">${t("pending", `Pending review${count ? ` <span class="count">${count}</span>` : ""}`)}${t("approved", "Published")}${t("rejected", "Rejected")}${t("users", "Users")}</div>
    <div id="admin-body"><p class="muted">Loading…</p></div>`);
  return tab === "users" ? adminUsers() : adminArticles(tab);
}

async function adminArticles(tab) {
  const { data, error } = await sb
    .from("articles")
    .select("id,title,summary,category,status,is_bot,created_at,author:profiles(full_name,college,college_verified)")
    .eq("status", tab)
    .order("created_at", { ascending: tab === "pending" })
    .limit(100);
  if (error) throw error;
  const box = document.getElementById("admin-body");
  if (!data.length) { box.innerHTML = `<div class="empty"><p>Nothing here.</p></div>`; return; }
  box.innerHTML = `<div class="table">${data
    .map((a) => `<div class="tr">
      <div class="grow">
        <a href="#/article/${a.id}"><b>${esc(a.title)}</b></a>
        <div class="muted small">${catLabel(a.category)} · ${a.is_bot ? "News bot" : esc(a.author?.full_name || "—")}
          ${a.author?.college ? ` · ${esc(a.author.college)}` : ""}${a.author?.college_verified ? " ✓" : ""} · ${fmtDate(a.created_at)}</div>
        ${a.summary ? `<div class="small">${esc(a.summary)}</div>` : ""}
      </div>
      ${tab !== "approved" ? `<button class="btn small" data-act="approved" data-id="${a.id}">Approve</button>` : ""}
      ${tab !== "rejected" ? `<button class="btn ghost small" data-act="rejected" data-id="${a.id}">${tab === "approved" ? "Unpublish" : "Reject"}</button>` : ""}
      <button class="btn danger small" data-act="delete" data-id="${a.id}">Delete</button>
    </div>`)
    .join("")}</div>`;
  box.addEventListener("click", async (e) => {
    const { act, id } = e.target.dataset;
    if (!act) return;
    const ok = act === "delete" ? await deleteArticle(id) : await setStatus(id, act);
    if (ok) pageAdmin();
  });
}

async function adminUsers() {
  const [{ data, error }, unis] = await Promise.all([sb.rpc("admin_list_users"), loadUniversities().catch(() => null)]);
  if (error) throw error;
  const box = document.getElementById("admin-body");
  box.innerHTML = `<p class="muted">${data.length} registered users. "Email matches" means the user's e-mail domain belongs to the college they chose — a strong sign they are genuine.</p>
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
    pageAdmin();
  });
}

// ------------------------------------------------------------------ router
const routes = [
  [/^\/?$/, pageHome],
  [/^\/article\/(\d+)$/, pageArticle],
  [/^\/login$/, pageLogin],
  [/^\/register$/, pageRegister],
  [/^\/forgot$/, pageForgot],
  [/^\/reset$/, pageReset],
  [/^\/write$/, () => pageWrite()],
  [/^\/edit\/(\d+)$/, (id) => pageWrite(id)],
  [/^\/mine$/, pageMine],
  [/^\/admin$/, pageAdmin],
];

async function router() {
  const path = location.hash.replace(/^#/, "").split("?")[0];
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
