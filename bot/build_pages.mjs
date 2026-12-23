/**
 * CoreEngineers: static pages for search engines.
 *
 * The site itself is a single page that loads articles with JavaScript and uses "#/" links.
 * Google treats everything after "#" as the same page, so it can't index individual articles.
 * This script writes one plain HTML page per published article, topic pages per specialization,
 * an archive, sitemap.xml and robots.txt. Readers who land on them continue into the full site.
 *
 * Runs on GitHub Actions (.github/workflows/build-pages.yml). Node 20+, no packages needed.
 * Reads with the public (anon) key, so it can only ever see approved articles.
 *
 *   node bot/build_pages.mjs            write the pages
 *   SITE_URL=https://example.com/ node bot/build_pages.mjs
 *   FIXTURE=articles.json OUT_DIR=/some/tmp node bot/build_pages.mjs    test without the database
 */
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.OUT_DIR ? path.resolve(process.env.OUT_DIR) : SRC;
const SITE = (process.env.SITE_URL || "https://coreengineerslab.com/").replace(/\/?$/, "/");

// Read the public URL and key from config.js so there is only one place to change them.
const configText = await readFile(path.join(SRC, "config.js"), "utf8");
const cfg = (k) => (configText.match(new RegExp(`${k}:\\s*"([^"]*)"`)) || [])[1] || "";
const SUPABASE_URL = process.env.SUPABASE_URL || cfg("SUPABASE_URL");
const ANON_KEY = cfg("SUPABASE_ANON_KEY");
const SITE_NAME = cfg("SITE_NAME") || "CoreEngineers";
const TAGLINE = cfg("TAGLINE");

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
const CAT_NAME = { civil: "Civil Engineering", mechanical: "Mechanical Engineering" };

// ---------------------------------------------------------------- helpers (kept in step with app.js)
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const slug = (s) =>
  String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .replace(/^(.{1,70})(?:-.*)?$/, "$1") // at most 70 characters, cut at a whole word
    .replace(/-+$/, "") || "article";
const fmtDate = (d) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "long", day: "numeric" });
const safeUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
const plain = (mdText) => String(mdText || "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/[#>*_`~|-]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…");
const readMins = (a) => Math.max(1, Math.round(((a.body || "") + " " + (a.summary || "")).split(/\s+/).length / 230));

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
const kindLabel = (k) => ({ research: "Research paper", rnd: "R&D news", patent: "Patent & invention", member: "Article" })[k];
function sourceInfo(a) {
  if (!a.is_bot) return { name: a.author?.full_name || "Member", kind: "member", label: "Article" };
  const url = a.source_url || "";
  for (const [re, name, kind] of SOURCE_NAMES) if (re.test(url)) return { name, kind, label: kindLabel(kind) };
  const patent = /patent/i.test(a.title || "");
  const m = (a.body || "").match(/\*Source: ([^.*]+)\./) || (a.body || "").match(/\*\*Source:\*\* ([^\n]+)/);
  return { name: m ? m[1] : "Engineering press", kind: patent ? "patent" : "rnd", label: kindLabel(patent ? "patent" : "rnd") };
}

function splitAuthors(body) {
  const m = String(body || "").match(/^\*\*Authors:\*\*\s*(.+)\n+/);
  // "**Abstract**" becomes a small heading, so the drop cap falls on the first real sentence
  const rest = (m ? body.slice(m[0].length) : String(body || "")).replace(/^\*\*Abstract\*\*\s*\n/, "### Abstract\n");
  return { authors: m ? m[1].trim() : "", body: rest };
}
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
const imagesOf = (a) => (a.media || []).filter((m) => m && m.type === "image" && safeUrl(m.url));
// Card picture: first attached photo, or for member articles the first photo inside the text
const cardImages = (a) => {
  const m = imagesOf(a);
  if (m.length || a.is_bot) return m.slice(0, 1);
  const b = String(a.body || "").match(/!\[([^\]]*)\]\((https:[^)\s]+)[^)]*\)/);
  return b && safeUrl(b[2]) ? [{ type: "image", url: b[2], name: b[1] }] : [];
};

// Same preview rule as the site: visitors who aren't signed in see the first ~40% of longer articles.
// The static page shows exactly what a visitor sees, so search engines and readers get the same thing.
function previewOf(body) {
  body = body || "";
  if (body.length < 700) return { text: body, cut: false };
  const target = body.length * 0.4;
  const out = [];
  let len = 0;
  for (const b of body.split(/\n{2,}/)) {
    if (len + b.length <= target) { out.push(b); len += b.length; continue; }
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

// Small Markdown renderer. Everything is HTML-escaped first, so no raw HTML from an article can get through.
function inline(s) {
  const codes = [];
  s = esc(s).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, alt, u) => {
    const url = safeUrl(u.replace(/&amp;/g, "&"));
    return url ? `<img src="${esc(url)}" alt="${alt}" loading="lazy">` : alt;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (m, t, u) => {
    const url = safeUrl(u.replace(/&amp;/g, "&"));
    return url ? `<a href="${esc(url)}" rel="nofollow noopener" target="_blank">${t}</a>` : t;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>").replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}
// Article components, kept in step with app.js: "> [!KEY]" boxes and ```formula blocks
const CALLOUTS = { KEY: "Key takeaways", NOTE: "Note", TIP: "Tip", WARNING: "Warning", EXAMPLE: "Worked example" };
const formulaLine = (s) => esc(s)
  .replace(/&lt;=/g, "≤").replace(/&gt;=/g, "≥").replace(/\+\/-/g, "±").replace(/\s*\*\s*/g, " × ").replace(/\bsqrt\b/g, "√")
  .replace(/\^\{([^{}]+)\}/g, "<sup>$1</sup>").replace(/_\{([^{}]+)\}/g, "<sub>$1</sub>")
  .replace(/\^([-−]?\d+|\p{L})/gu, "<sup>$1</sup>").replace(/_([\p{L}\p{N}]+)/gu, "<sub>$1</sub>")
  .replace(/\{([^{}]+)\}\s*\/\s*\{([^{}]+)\}/g, `<span class="frac"><span>$1</span><span>$2</span></span>`);
function formulaHtml(raw) {
  const eq = [], where = [];
  for (const l of String(raw || "").split("\n").map((x) => x.trim()).filter(Boolean)) {
    const m = l.match(/^([^\s:=]{1,16})\s*:\s+(.+)$/);
    if (m) where.push(`<dt>${formulaLine(m[1])}</dt><dd>${esc(m[2])}</dd>`);
    else if (!/^where:?$/i.test(l)) eq.push(`<div class="fx-eq">${formulaLine(l)}</div>`);
  }
  return eq.join("") + (where.length ? `<dl class="fx-where">${where.join("")}</dl>` : "");
}
// A photo on its own line: figure with its caption and size, as in app.js
const numberFigures = (html) => { let n = 0; return html.replace(/<figcaption>/g, () => `<figcaption><b>Figure ${++n}.</b> `); };
function markdown(text) {
  const html = [];
  // Odd pieces are the insides of ``` code fences
  const pieces = String(text || "").replace(/\r/g, "").split(/^```([^\n]*\n[\s\S]*?)^```[ \t]*$/m);
  for (const [i, chunk] of pieces.entries()) {
    if (i % 2) {
      const nl = chunk.indexOf("\n"), code = chunk.slice(nl + 1).replace(/\n$/, "");
      html.push(chunk.slice(0, nl).trim() === "formula" ? `<div class="fx" dir="ltr">${formulaHtml(code)}</div>` : `<pre><code>${esc(code)}</code></pre>`);
      continue;
    }
    for (const b of chunk.split(/\n{2,}/)) {
      const t = b.trim();
      if (!t) continue;
      const h = t.match(/^(#{1,6})\s+(.*)$/);
      if (h && !t.includes("\n")) { const n = Math.min(4, Math.max(2, h[1].length + 1)); html.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
      const ph = t.match(/^!\[([^\]]*)\]\((https?:[^)\s]+)(?:\s+"(small|medium)")?[^)]*\)$/);
      if (ph && safeUrl(ph[2])) {
        html.push(`<figure${ph[3] ? ` class="fig-${ph[3]}"` : ""}><img src="${esc(safeUrl(ph[2]))}" alt="${esc(ph[1])}" loading="lazy">${ph[1] ? `<figcaption>${esc(ph[1])}</figcaption>` : ""}</figure>`);
        continue;
      }
      const lines = t.split("\n");
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { html.push("<hr>"); continue; }
      if (lines.length >= 2 && lines.every((l) => /^\s*\|.*\|\s*$/.test(l)) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[1])) {
        const cells = (l) => l.trim().slice(1, -1).split("|").map((c) => inline(c.trim()));
        const body = lines.slice(2).map((l) => `<tr>${cells(l).map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
        html.push(`<div class="table-wrap"><table><thead><tr>${cells(lines[0]).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`);
        continue;
      }
      if (lines.every((l) => /^\s*[-*+]\s+/.test(l))) { html.push(`<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*[-*+]\s+/, ""))}</li>`).join("")}</ul>`); continue; }
      if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) { html.push(`<ol>${lines.map((l) => `<li>${inline(l.replace(/^\s*\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`); continue; }
      const cb = lines[0].match(/^>\s*\[!(KEY|NOTE|TIP|WARNING|EXAMPLE)\]\s*(.*)$/);
      if (cb && lines.every((l) => /^>/.test(l))) {
        const inside = [cb[2], ...lines.slice(1).map((l) => l.replace(/^>\s?/, ""))].join("\n").trim();
        html.push(`<blockquote class="cb cb-${cb[1].toLowerCase()}" data-label="${CALLOUTS[cb[1]]}">${markdown(inside)}</blockquote>`);
        continue;
      }
      if (lines.every((l) => /^>/.test(l))) { html.push(`<blockquote><p>${inline(lines.map((l) => l.replace(/^>\s?/, "")).join(" "))}</p></blockquote>`); continue; }
      html.push(`<p>${lines.map(inline).join("<br>")}</p>`);
    }
  }
  return html.join("\n");
}

// ---------------------------------------------------------------- data
async function fetchArticles() {
  const all = [];
  const select = "id,title,category,specialization,summary,body,media,source_url,is_bot,published_at,updated_at,author_id," +
    "author:profiles!articles_author_id_fkey(full_name,college,stream,specialization,avatar_url)";
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/articles?select=${encodeURIComponent(select)}&status=eq.approved&order=published_at.desc`, {
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, Range: `${from}-${from + 999}` },
    });
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
    const rows = await res.json();
    all.push(...rows);
    if (rows.length < 1000) return all;
  }
}

// ---------------------------------------------------------------- templates
const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400;0,500;0,600;0,700;1,400&family=Poppins:wght@500;600;700;800&display=swap">`;

function shell({ title, description, canonical, body, jsonld, ogType = "website", prefix = "../", image }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="${esc(canonical)}">
  <meta property="og:site_name" content="${esc(SITE_NAME)}">
  <meta property="og:type" content="${ogType}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${esc(canonical)}">
  ${image ? `<meta property="og:image" content="${esc(image)}">\n  <meta name="twitter:card" content="summary_large_image">` : `<meta name="twitter:card" content="summary">`}
  <meta name="referrer" content="strict-origin-when-cross-origin">
  ${FONTS}
  <link rel="icon" href="${prefix}favicon.svg" type="image/svg+xml">
  <script src="${prefix}theme.js"></script>
  <link rel="stylesheet" href="${prefix}styles.css">
  ${jsonld ? `<script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, "\\u003c")}</script>` : ""}
</head>
<body class="static">
  <header class="site-header">
    <div class="header-row">
      <a href="${prefix}" class="brand"><img class="logo" src="${prefix}favicon.svg" alt="" width="34" height="34"><span id="site-name">${esc(SITE_NAME)}</span></a>
      <nav class="nav">
        <a href="${prefix}a/">All articles</a>
        <a href="${prefix}#/login">Sign in</a>
        <a class="btn small" href="${prefix}#/register">Join free</a>
      </nav>
    </div>
  </header>
  <main class="wrap">
${body}
  </main>
  <footer class="site-footer">
    <div class="wrap">${esc(SITE_NAME)} · Civil &amp; mechanical engineering research, R&amp;D and ideas ·
      <a href="${prefix}a/">All articles</a> · <a href="${prefix}#/terms">Terms</a> · <a href="${prefix}#/terms?s=privacy">Privacy</a> · <button type="button" class="theme-link" data-theme-toggle><span class="when-light">Dark mode</span><span class="when-dark">Light mode</span></button></div>
  </footer>
</body>
</html>
`;
}

const articlePath = (a) => `a/${a.id}-${slug(a.title)}`;  // served without .html (Cloudflare Pages); file on disk adds it
const topicPath = (cat, spec) => `topics/${spec ? slug(spec) : slug(CAT_NAME[cat])}`;

function listItem(a, prefix = "../") {
  const s = sourceInfo(a);
  const img = imagesOf(a)[0];
  return `<article class="card${img ? " has-thumb" : ""}">
      ${img ? `<a class="thumb" href="${prefix}${articlePath(a)}" tabindex="-1" aria-hidden="true"><img src="${esc(safeUrl(img.url))}" alt="" loading="lazy" referrerpolicy="no-referrer"></a>` : ""}
      <div class="who"><span>${esc(s.name)}</span>${!a.is_bot && a.author?.college ? `<span class="muted">· ${esc(a.author.college)}</span>` : ""}</div>
      <h2 dir="auto"><a href="${prefix}${articlePath(a)}">${esc(a.title)}</a></h2>
      ${a.summary ? `<p dir="auto">${esc(a.summary)}</p>` : ""}
      <div class="foot"><span class="kindtag ${s.kind}">${s.label}</span><span class="tag ${a.category}">${esc(CAT_NAME[a.category])}</span>
        ${a.specialization ? `<span>${esc(a.specialization)}</span>` : ""}<time datetime="${a.published_at}">${fmtDate(a.published_at)}</time></div>
    </article>`;
}

function articlePage(a, related) {
  const s = sourceInfo(a);
  const { authors, body: text } = splitAuthors(a.body);
  const pv = previewOf(text);
  const images = imagesOf(a);
  const cover = images[0];
  const highlights = highlightsOf(text);
  const journal = ((a.body || "").match(/\*Published in (.+?) \(MDPI\)/) || [])[1];
  const url = SITE + articlePath(a);
  const description = clip(plain(a.summary || a.body) || a.title, 158);
  const src = a.source_url && safeUrl(a.source_url);
  const appLink = `../#/article/${a.id}`;
  const crumbs = [[SITE_NAME, SITE], [CAT_NAME[a.category], SITE + topicPath(a.category)]];
  if (a.specialization && SPECIALIZATIONS[a.category]?.includes(a.specialization)) crumbs.push([a.specialization, SITE + topicPath(a.category, a.specialization)]);

  const jsonld = [{
    "@context": "https://schema.org",
    "@type": s.kind === "research" ? "ScholarlyArticle" : a.is_bot ? "NewsArticle" : "Article",
    headline: clip(a.title, 110),
    description,
    datePublished: a.published_at,
    dateModified: a.updated_at || a.published_at,
    mainEntityOfPage: url,
    articleSection: a.specialization || CAT_NAME[a.category],
    author: a.is_bot
      ? (authors ? authors.replace(/ et al\.$/, "").split(/,\s*/).map((name) => ({ "@type": "Person", name })) : { "@type": "Organization", name: s.name })
      : { "@type": "Person", name: s.name },
    ...(cover ? { image: [safeUrl(cover.url)] } : {}),
    publisher: { "@type": "Organization", name: SITE_NAME, url: SITE },
    ...(src && a.is_bot ? { isBasedOn: src } : {}),
    ...(pv.cut ? { isAccessibleForFree: false, hasPart: { "@type": "WebPageElement", isAccessibleForFree: false, cssSelector: ".members-only" } } : {}),
  }, {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })),
  }];

  const sub = a.is_bot
    ? `${s.label}${a.specialization ? ` · ${esc(a.specialization)}` : ""}`
    : a.author ? `${esc(a.author.specialization || a.author.stream || "")}${a.author.college ? ` · ${esc(a.author.college)}` : ""}` : "Former member";

  const info = [
    ["Type", s.label],
    ["Field", esc(CAT_NAME[a.category])],
    a.specialization && ["Topic", esc(a.specialization)],
    ["Published", `<time datetime="${a.published_at}">${fmtDate(a.published_at)}</time>`],
    ["Reading time", `${readMins(a)} min`],
    a.is_bot && ["Source", esc(s.name)],
    journal && ["Journal", esc(journal)],
    a.is_bot && s.kind === "research" && ["Licence", `<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>`],
  ].filter(Boolean);
  const about = a.is_bot
    ? (authors ? `<p><b>Authors</b><br>${esc(authors)}</p><p class="muted small">Summary of an open-access paper, shared with credit to its authors.</p>`
      : `<p class="muted small">Summary of a story from <b>${esc(s.name)}</b>. The full story is on their site.</p>`)
    : a.author ? `<p><a href="../#/u/${a.author_id}"><b>${esc(a.author.full_name)}</b></a></p><p class="small">${esc(a.author.specialization || a.author.stream || "")}${a.author.college ? `<br>${esc(a.author.college)}` : ""}</p>`
      : `<p class="muted small">Former member</p>`;
  const figures = pv.cut ? [] : images.slice(1);

  const body = `<nav class="crumbs" aria-label="Breadcrumb">${crumbs.map(([n, u], i) => i === 0 ? `<a href="../">${esc(n)}</a>` : `<a href="../${u.slice(SITE.length)}">${esc(n)}</a>`).join(" › ")}</nav>
    <article class="read wide">
      <header class="read-head">
        <div class="meta"><span class="kindtag ${s.kind}">${s.label}</span><span class="tag ${a.category}">${esc(CAT_NAME[a.category])}</span>
          ${a.specialization ? `<span class="spec">${esc(a.specialization)}</span>` : ""}</div>
        <h1 dir="auto">${esc(a.title)}</h1>
        ${a.summary && !text.includes(a.summary.replace(/…$/, "")) ? `<p class="lead" dir="auto">${esc(a.summary)}</p>` : ""}
        <div class="byline"><div>
          <div class="name">${esc(s.name)}</div>
          <div class="sub">${authors ? `By ${esc(authors)}<br>` : ""}${sub} · ${readMins(a)} min read · <time datetime="${a.published_at}">${fmtDate(a.published_at)}</time></div>
        </div></div>
      </header>
      ${cover ? `<figure class="cover"><img src="${esc(safeUrl(cover.url))}" alt="${esc(cover.name || a.title)}" referrerpolicy="no-referrer"><figcaption>${esc(cover.name || "")}</figcaption></figure>` : ""}
      <div class="read-grid">
        <div class="read-main">
          ${highlights.length ? `<section class="highlights"><h3>Key highlights</h3><ul>${highlights.map((h) => `<li dir="auto">${esc(h)}</li>`).join("")}</ul></section>` : ""}
          <div class="prose${a.is_bot ? " dropcap" : ""}" dir="auto">${numberFigures(markdown(pv.text))}</div>
          ${pv.cut ? `<div class="gate-fade"></div>
          <div class="gate-box members-only">
            <h3>Keep reading for free</h3>
            <p>Join ${esc(SITE_NAME)} to read the full article, see all photos, comment and translate it into your language.</p>
            <a class="btn big" href="../#/register">Join free</a> <a class="btn big ghost" href="${appLink}">Sign in &amp; read</a>
          </div>` : `<div class="actions"><a class="btn ghost" href="${appLink}">Comment or translate on ${esc(SITE_NAME)} →</a></div>`}
          ${figures.length ? `<section class="media"><h3>Photos &amp; figures</h3>${figures.map((m) => `<figure><img src="${esc(safeUrl(m.url))}" alt="${esc(m.name || "")}" loading="lazy" referrerpolicy="no-referrer"><figcaption>${esc(m.name || "")}</figcaption></figure>`).join("")}</section>` : ""}
          ${src && !pv.cut ? `<div class="source-box"><span>${a.is_bot ? `From <b>${esc(s.name)}</b>` : "Reference"}</span>
            <a class="btn small" href="${esc(src)}" target="_blank" rel="noopener nofollow">${s.kind === "research" ? "Read the full paper" : "Read the full story"} ↗</a></div>` : ""}
        </div>
        <aside class="read-side">
          <section class="side-box"><h4>${a.is_bot ? "About this paper" : "About the author"}</h4>${about}</section>
          <section class="side-box"><h4>Article info</h4><dl class="facts">${info.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl></section>
        </aside>
      </div>
    </article>
    ${related.length ? `<section class="related"><h3 class="ornament">Related reading</h3>
      <div class="related-grid">${related.map((r) => listItem(r)).join("")}</div></section>` : ""}`;

  return shell({ title: `${a.title} | ${SITE_NAME}`, description, canonical: url, body, jsonld, ogType: "article", image: cover && safeUrl(cover.url) });
}

function listPage({ title, heading, intro, canonical, items, extra = "" }) {
  const body = `<section class="topic-head"><h1>${esc(heading)}</h1>${intro ? `<p class="lead">${esc(intro)}</p>` : ""}</section>
    ${extra}
    <div class="list">${items.length ? items.map((a) => listItem(a)).join("") : `<p class="muted">No articles here yet. <a href="../#/register">Be the first to write one.</a></p>`}</div>`;
  return shell({
    title, description: clip(intro || heading, 158), canonical, body,
    jsonld: { "@context": "https://schema.org", "@type": "CollectionPage", name: heading, url: canonical },
  });
}

// ---------------------------------------------------------------- build
const articles = process.env.FIXTURE ? JSON.parse(await readFile(process.env.FIXTURE, "utf8")) : await fetchArticles();
console.log(`${articles.length} published articles`);

await rm(path.join(ROOT, "a"), { recursive: true, force: true });
await rm(path.join(ROOT, "topics"), { recursive: true, force: true });
await mkdir(path.join(ROOT, "a"), { recursive: true });
await mkdir(path.join(ROOT, "topics"), { recursive: true });

const urls = [{ loc: SITE, lastmod: articles[0]?.published_at }, { loc: SITE + "a/", lastmod: articles[0]?.published_at }];

for (const a of articles) {
  const sameSpec = articles.filter((r) => r.id !== a.id && r.category === a.category && a.specialization && r.specialization === a.specialization);
  const sameCat = articles.filter((r) => r.id !== a.id && r.category === a.category && !sameSpec.includes(r));
  await writeFile(path.join(ROOT, articlePath(a) + ".html"), articlePage(a, [...sameSpec, ...sameCat].slice(0, 5)));
  urls.push({ loc: SITE + articlePath(a), lastmod: a.updated_at || a.published_at });
}

const topicLinks = (cat) => `<div class="chips">${SPECIALIZATIONS[cat].map((s) => `<a class="spec" href="../${topicPath(cat, s)}">${esc(s)}</a>`).join("")}</div>`;
for (const cat of Object.keys(SPECIALIZATIONS)) {
  const inCat = articles.filter((a) => a.category === cat);
  const name = CAT_NAME[cat];
  await writeFile(path.join(ROOT, topicPath(cat) + ".html"), listPage({
    title: `${name} articles, research and news | ${SITE_NAME}`,
    heading: `${name}`,
    intro: `Articles, research summaries and R&D news in ${name.toLowerCase()}, written by students and engineers and reviewed before publishing.`,
    canonical: SITE + topicPath(cat), items: inCat, extra: topicLinks(cat),
  }));
  urls.push({ loc: SITE + topicPath(cat), lastmod: inCat[0]?.published_at });
  for (const spec of SPECIALIZATIONS[cat]) {
    const items = inCat.filter((a) => a.specialization === spec);
    await writeFile(path.join(ROOT, topicPath(cat, spec) + ".html"), listPage({
      title: `${spec} articles and research | ${SITE_NAME}`,
      heading: spec,
      intro: `${spec} (${name.toLowerCase()}): member articles, open-access research summaries and the latest R&D news.`,
      canonical: SITE + topicPath(cat, spec), items,
      extra: `<p class="small"><a href="../${topicPath(cat)}">← All ${esc(name)}</a></p>`,
    }));
    if (items.length) urls.push({ loc: SITE + topicPath(cat, spec), lastmod: items[0].published_at });
  }
}

await writeFile(path.join(ROOT, "a/index.html"), listPage({
  title: `All articles | ${SITE_NAME}`,
  heading: "All articles",
  intro: TAGLINE || `Every article published on ${SITE_NAME}.`,
  canonical: SITE + "a/", items: articles,
  extra: `<h3>Civil engineering</h3>${topicLinks("civil")}<h3>Mechanical engineering</h3>${topicLinks("mechanical")}`,
}));

// Home feed as a static file: the first pages of the home list, so most visits never query the database.
// app.js reads it when there is no filter or search, and falls back to Supabase if it is missing or stale.
const FEED_SIZE = 60; // 5 pages of 12
const sourceLine = (body) => ((body || "").match(/\*Source: [^*]*\*|\*\*Source:\*\* [^\n]+/) || [""])[0];
await writeFile(path.join(ROOT, "feed.json"), JSON.stringify({
  generated_at: new Date().toISOString(),
  total: articles.length,
  items: articles.slice(0, FEED_SIZE).map((a) => ({
    id: a.id, title: a.title, summary: a.summary, category: a.category, specialization: a.specialization, author_id: a.author_id,
    is_bot: a.is_bot, source_url: a.source_url, published_at: a.published_at,
    media: cardImages(a), mins: readMins(a), body: sourceLine(a.body),
    author: a.author ? { full_name: a.author.full_name, college: a.author.college, avatar_url: a.author.avatar_url || null } : null,
  })),
}));

const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
await writeFile(path.join(ROOT, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${esc(u.loc)}</loc>${u.lastmod ? `<lastmod>${iso(u.lastmod)}</lastmod>` : ""}</url>`).join("\n")}
</urlset>
`);
// Only takes effect when the site is served from the root of a domain (custom domain or <user>.github.io).
await writeFile(path.join(ROOT, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}sitemap.xml\n`);

console.log(`Wrote ${articles.length} article pages, topic pages, a/index.html, feed.json, sitemap.xml (${urls.length} URLs), robots.txt`);
