/**
 * CoreEngineers research & news bot.
 *
 * Collects worldwide R&D, research papers, inventions and patent news for civil and
 * mechanical engineering, sorts each item into a specialization, and posts it to the site.
 *
 *  - Research papers: MDPI open-access journals (CC BY 4.0), so the full abstract is shown, with credit.
 *  - R&D news: ScienceDaily, Tech Xplore, MIT News, ETH Zurich, NIST (summary paragraph + link).
 *  - Patents & inventions: IPWatchdog and worldwide Google News searches (headline + link).
 * Full text is copied only where the licence allows it (see bot/fulltext.mjs): MDPI papers (CC BY 4.0)
 * and NIST news (U.S. government work, public domain). Everything else stays a summary with a link.
 *
 * Quality check: keyword rules pick candidates, then a free AI model (GitHub Models, bot/ai_check.mjs)
 * rejects anything that isn't really civil or mechanical engineering and fixes the specialization.
 * If the AI check is unavailable, items go to the review queue instead of going live.
 *
 * Runs daily on GitHub Actions (.github/workflows/daily-news.yml). Node 20+, no packages needed.
 *
 * Environment:
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY   (GitHub Secrets)
 *   CF_ACCOUNT_ID, CF_AI_TOKEN  free AI check via Cloudflare Workers AI (see ai_check.mjs; AI_CHECK=off to skip)
 *   BOT_AUTO_PUBLISH   "true" (default) or "false" to send items to the review queue
 *   BOT_MAX_AGE_DAYS   how far back to look (default 3)
 *   BOT_TOP            publish the best N items per run (default 10), BOT_MIN_SCORE (default 6)
 *   BOT_MAX_PER_TOPIC  at most N items per specialization per run (default 2)
 *   DRY_RUN=1          print what would be posted or changed, change nothing
 *   BOT_TASK           collect (default) | backfill_images | backfill_fulltext | recheck
 *                        backfill_images:   add photos to published collected items that have none
 *                        backfill_fulltext: add the full text to published MDPI and NIST items
 *                        recheck:           run the AI check over published collected items and
 *                                           unpublish the off-topic ones (they stay in Admin → Articles → Rejected)
 *
 * Photos: research papers get up to 3 figures from the paper itself (MDPI, CC BY 4.0, credited);
 * news items get the cover photo the source publishes for link previews (credited to the source).
 * Images are linked from the source, not copied.
 */

import { mdpiFullText, nistFullText } from "./fulltext.mjs";
import { aiReview, aiConfigured } from "./ai_check.mjs";

const TASK = process.env.BOT_TASK || (process.env.BACKFILL ? "backfill_images" : "collect");

const MAX_AGE_DAYS = Number(process.env.BOT_MAX_AGE_DAYS || 4);
const MAX_PER_SPEC = Number(process.env.BOT_MAX_PER_TOPIC || 2);
const MAX_GENERAL = MAX_PER_SPEC * 2; // items that fit a field but no single specialization
const TOP = Number(process.env.BOT_TOP || 10);          // publish only the best N items per run
const MIN_SCORE = Number(process.env.BOT_MIN_SCORE || 6); // AI knowledge score (1-10) an item needs
const PUBLISH = (process.env.BOT_AUTO_PUBLISH || "true").toLowerCase() !== "false";
const DRY_RUN = !!process.env.DRY_RUN;

// ---------------------------------------------------------------- sources
// cat: field the source belongs to (null = decide from the text). strict: item must match a specialization.
const mdpi = (j, name, cat) => ({ url: `https://www.mdpi.com/rss/journal/${j}`, name: `MDPI ${name}`, kind: "research", cat, strict: !cat });
const gnews = (q) => `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:${Math.max(1, MAX_AGE_DAYS)}d`)}&hl=en-US&gl=US&ceid=US:en`;

const SOURCES = [
  // Research papers (open access, CC BY 4.0)
  mdpi("buildings", "Buildings", "civil"),
  mdpi("infrastructures", "Infrastructures", "civil"),
  mdpi("geotechnics", "Geotechnics", "civil"),
  mdpi("constrmater", "Construction Materials", "civil"),
  mdpi("water", "Water", null),
  mdpi("machines", "Machines", "mechanical"),
  mdpi("jmmp", "Manufacturing and Materials Processing", "mechanical"),
  mdpi("vehicles", "Vehicles", "mechanical"),
  mdpi("robotics", "Robotics", "mechanical"),
  mdpi("fluids", "Fluids", "mechanical"),
  mdpi("lubricants", "Lubricants", "mechanical"),
  mdpi("applmech", "Applied Mechanics", "mechanical"),
  mdpi("materials", "Materials", null),
  mdpi("energies", "Energies", null),
  // University & lab R&D news (summary + link)
  { url: "https://www.sciencedaily.com/rss/matter_energy/civil_engineering.xml", name: "ScienceDaily", kind: "rnd", cat: null, strict: true },
  { url: "https://www.sciencedaily.com/rss/matter_energy/engineering.xml", name: "ScienceDaily", kind: "rnd", cat: null, strict: true },
  { url: "https://www.sciencedaily.com/rss/matter_energy/materials_science.xml", name: "ScienceDaily", kind: "rnd", cat: null, strict: true },
  { url: "https://www.sciencedaily.com/rss/matter_energy/automotive_and_transportation.xml", name: "ScienceDaily", kind: "rnd", cat: null, strict: true },
  { url: "https://www.sciencedaily.com/rss/matter_energy/energy_technology.xml", name: "ScienceDaily", kind: "rnd", cat: null, strict: true },
  { url: "https://techxplore.com/rss-feed/", name: "Tech Xplore", kind: "rnd", cat: null, strict: true },
  { url: "https://techxplore.com/rss-feed/robotics-news/", name: "Tech Xplore", kind: "rnd", cat: "mechanical", strict: true },
  { url: "https://techxplore.com/rss-feed/energy-green-tech-news/", name: "Tech Xplore", kind: "rnd", cat: null, strict: true },
  { url: "https://news.mit.edu/rss/topic/civil-engineering", name: "MIT News", kind: "rnd", cat: "civil", strict: true },
  { url: "https://news.mit.edu/rss/topic/mechanical-engineering", name: "MIT News", kind: "rnd", cat: "mechanical", strict: true },
  { url: "https://news.mit.edu/rss/topic/materials-science-and-engineering", name: "MIT News", kind: "rnd", cat: null, strict: true },
  { url: "https://ethz.ch/en/news-and-events/eth-news/news/_jcr_content.feed", name: "ETH Zurich", kind: "rnd", cat: null, strict: true },
  { url: "https://www.nist.gov/news-events/news/rss.xml", name: "NIST", kind: "rnd", cat: null, strict: true },
  { url: "https://news.mit.edu/rss/topic/engineering", name: "MIT News", kind: "rnd", cat: null, strict: true },
  { url: "https://www.caltech.edu/about/news/rss", name: "Caltech", kind: "rnd", cat: null, strict: true },
  { url: "https://www.cam.ac.uk/news/feed", name: "University of Cambridge", kind: "rnd", cat: null, strict: true },
  { url: "https://news.illinois.edu/rss/", name: "University of Illinois", kind: "rnd", cat: null, strict: true },
  { url: "https://news.ncsu.edu/feed/", name: "NC State University", kind: "rnd", cat: null, strict: true },
  { url: "https://news.engineering.utoronto.ca/feed/", name: "University of Toronto Engineering", kind: "rnd", cat: null, strict: true },
  { url: "https://engineering.purdue.edu/ME/News/rss", name: "Purdue Mechanical Engineering", kind: "rnd", cat: "mechanical", strict: true },
  // Peer-reviewed journals (Nature portfolio): title + teaser, link to the paper
  { url: "https://www.nature.com/subjects/civil-engineering.rss", name: "Nature", kind: "rnd", cat: "civil", strict: false },
  { url: "https://www.nature.com/subjects/mechanical-engineering.rss", name: "Nature", kind: "rnd", cat: "mechanical", strict: false },
  // Patents & inventions (worldwide)
  { url: "https://www.ipwatchdog.com/feed/", name: "IPWatchdog", kind: "patent", cat: null, strict: true },
  { url: gnews('patent (concrete OR bridge OR construction OR "building material" OR tunnel OR geotechnical)'), name: null, kind: "patent", cat: "civil", strict: true },
  { url: gnews('patent (engine OR turbine OR gearbox OR HVAC OR robot OR "additive manufacturing" OR bearing OR compressor)'), name: null, kind: "patent", cat: "mechanical", strict: true },
  { url: gnews('(researchers OR scientists) (invent OR invention OR breakthrough) (concrete OR bridge OR earthquake OR "civil engineering")'), name: null, kind: "rnd", cat: "civil", strict: true },
  { url: gnews('(researchers OR scientists) (invent OR invention OR breakthrough) (engine OR turbine OR "mechanical engineering" OR robot OR "heat transfer")'), name: null, kind: "rnd", cat: "mechanical", strict: true },
];

// ---------------------------------------------------------------- specializations (must match app.js)
const SPECS = {
  civil: {
    "Structural Engineering": /\bstructural\b|\bbeams?\b|\bcolumns?\b|\btruss|\bslabs?\b|steel (frame|structure)|load[- ]bearing|\bbuckling|\bfrp\b|retrofit|\bbridges?\b/,
    "Geotechnical Engineering": /geotechn|\bsoils?\b|foundation|\bpiles?\b|slope stability|landslide|\bclay\b|\bsand\b|tunnel|excavation|rock mechanics|liquefaction/,
    "Transportation Engineering": /\btraffic\b|highway|pavement|asphalt|railway|\brail\b|metro|transit|\broads?\b|intersection|transportation/,
    "Environmental Engineering": /wastewater|sewage|pollut|\bwaste\b|landfill|air quality|contamina|remediation|environmental engineering|treatment plant/,
    "Water Resources Engineering": /hydrolog|hydraulic structure|\bdams?\b|reservoir|flood|irrigation|groundwater|\briver\b|watershed|drainage|stormwater|rainfall/,
    "Construction Management": /construction (project|management|site|industry|cost|safety|schedul)|\bbim\b|building information model|contractor|project delivery|lean construction/,
    "Surveying & Geomatics": /survey(ing)?\b|geomatic|\bgis\b|lidar|photogrammetr|remote sensing|\bgnss\b|point cloud/,
    "Concrete & Building Materials": /concrete|cement|mortar|aggregate|geopolymer|\bbricks?\b|masonry|timber|building material|construction material|asphalt binder/,
    "Earthquake Engineering": /earthquake|seismic|base isolation|shake table/,
    "Coastal & Ocean Engineering": /coastal|offshore|\bwaves?\b|\bports?\b|harbou?r|seawall|breakwater|\bmarine structure|shoreline/,
    "Urban Planning & Infrastructure": /urban|smart cit|infrastructure resilience|city planning|built environment|\bhousing\b/,
  },
  mechanical: {
    "Thermal Engineering": /thermal|heat transfer|heat exchanger|combustion|thermodynamic|boiler|\bsteam\b|heat sink|phase change/,
    "Design Engineering": /machine design|mechanical design|design optimi[sz]ation|topology optimi[sz]ation|\bfatigue\b|\bfinite element\b|\bfea\b|tolerance/,
    "Manufacturing & Production": /manufactur|machining|\bcnc\b|additive|3d[- ]print|welding|casting|forging|\bmilling\b|\bturning\b|production line|incremental forming/,
    "Automobile Engineering": /vehicle|automotive|\bcars?\b|\bev\b|electric vehicle|powertrain|\bbrak|suspension|tyre|tire|autonomous driving|engine/,
    "Mechatronics & Robotics": /robot|mechatron|actuator|exoskeleton|manipulator|\bgripper|drone|\bcontrol system/,
    "Fluid Mechanics & Hydraulics": /fluid|\bflow\b|turbulen|aerodynamic|\bcfd\b|hydraulic|\bpumps?\b|viscous|lubricat|tribolog/,
    "HVAC & Refrigeration": /\bhvac\b|refrigerat|air[- ]condition|heat pump|ventilation|chiller|\bcooling\b/,
    "Industrial Engineering": /industrial engineering|supply chain|lean manufactur|ergonom|maintenance planning|predictive maintenance|reliability/,
    "Energy & Power Plants": /turbine|power plant|wind (power|energy|farm)|hydropower|nuclear (reactor|power|fuel)|\bsolar\b|energy storage|battery|hydrogen|\bfuel cell/,
    "CAD / CAM / CAE": /\bcad\b|\bcam\b|\bcae\b|digital twin|simulation software|generative design/,
    "Materials & Metallurgy": /metallurg|\balloys?\b|\bsteel\b|titanium|aluminium|aluminum|composite|\bmetals?\b|corrosion|microstructure|ceramic|polymer/,
  },
};
// Something clearly engineering, used for items that fit a field but no single specialization
const ENGINEERING = /engineer|construct|infrastructure|structur|mechanic|machin|manufactur|material/;
// Not wanted even if a keyword matches
const BLOCK = /\b(stock|shares|market size|market analysis|forecast to 20\d\d|cagr|obituary|appoints|celebrity|election|ptab|ipr|copyright|trademark|federal circuit|supreme court|itc|lawsuit|settlement|litigation|galaxy|iphone|smartphone|chatgpt|openai|quantum|semiconductors?|transistors?|integrated circuits?|microgrids?|power electronics|[56]g network|photonic\w*|microchips?|chipmakers?|electrical engineering|electronic engineering|pharma\w*|drugs?|biotech\w*|genes?|genetic|genome|crispr|cas9|cancer|vaccines?|tumou?rs?|dna|rna)\b/i;
// Clear-cut cases only: borderline items (sensors, hospital ventilation, AI in construction) are left to the AI check

function classify(title, text, defaultCat) {
  const t = `${title} ${text}`.toLowerCase(), tt = title.toLowerCase();
  let best = null;
  for (const [cat, specs] of Object.entries(SPECS)) {
    for (const [spec, re] of Object.entries(specs)) {
      const g = new RegExp(re.source, "g");
      const n = (t.match(g) || []).length + 2 * (tt.match(g) || []).length; // headline words count triple
      const score = n + (cat === defaultCat ? 2 : 0);
      if (n && (!best || score > best.score)) best = { cat, spec, score };
    }
  }
  if (best) return best;
  if (defaultCat && ENGINEERING.test(t)) return { cat: defaultCat, spec: null, score: 0 };
  return null;
}

// ---------------------------------------------------------------- feed parsing (RSS 2.0, RSS 1.0/RDF, Atom)
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", deg: "°", ndash: "–", mdash: "—", rsquo: "’",
  lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", times: "×", plusmn: "±", micro: "µ", minus: "−", le: "≤", ge: "≥",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", mu: "μ", sigma: "σ", lambda: "λ", theta: "θ", phi: "φ", omega: "ω", Delta: "Δ",
  sup2: "²", sup3: "³", aacute: "á", eacute2: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", ccedil: "ç",
  agrave: "à", egrave: "è", ograve: "ò", acirc: "â", ecirc: "ê", ocirc: "ô", atilde: "ã", otilde: "õ", oslash: "ø", aring: "å", szlig: "ß",
  Aacute: "Á", Eacute: "É", Oacute: "Ó", Uuml: "Ü", Ouml: "Ö", Auml: "Ä", trade: "™", reg: "®", copy: "©", euro: "€", pound: "£", middot: "·", prime: "′", Prime: "″", asymp: "≈", infin: "∞", eacute: "é", uuml: "ü", ouml: "ö", auml: "ä" };
function decode(s) {
  for (let i = 0; i < 3; i++) // feeds often double- or triple-escape (&amp;amp;deg;)
    s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d?);/gi, (m, e) =>
      e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : NAMED[e] ?? m);
  return s;
}
const strip = (s) => decode((s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : "";
};

function parseFeed(xml) {
  const out = [];
  for (const m of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)) {
    const it = m[0];
    const link = strip(tag(it, "link")) || (it.match(/<link[^>]*href="([^"]+)"/) || [])[1] || "";
    const date = tag(it, "pubDate") || tag(it, "dc:date") || tag(it, "updated") || tag(it, "published");
    out.push({
      title: strip(tag(it, "dc:title") || tag(it, "title")),
      link: decode(link.trim()),
      summary: strip(tag(it, "description") || tag(it, "summary") || tag(it, "content")),
      date: date ? new Date(strip(date)) : null,
      source: strip(tag(it, "source")),
      journal: strip(tag(it, "dc:source")),
      authors: [...it.matchAll(/<dc:creator>([\s\S]*?)<\/dc:creator>/g)].map((x) => strip(x[1])),
      image: decode((it.match(/<media:(?:content|thumbnail)[^>]*url="([^"]+)"/) || it.match(/<enclosure[^>]*url="([^"]+\.(?:jpe?g|png|webp)[^"]*)"/i) || [])[1] || ""),
    });
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = { "User-Agent": "Mozilla/5.0 (compatible; CoreEngineersBot/2.0)" };
async function get(url) {
  if (url.includes("news.google.com")) await sleep(3000);
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

// ---------------------------------------------------------------- source pages: photos and full text
const httpsUrl = (u) => { try { const x = new URL(u); return x.protocol === "https:" ? x.href : null; } catch { return null; } };
const attr = (s) => decode(s || "").replace(/\s+/g, " ").trim();
const isMdpi = (link) => /mdpi\.com/.test(link);
const isNist = (link) => /nist\.gov\/news-events/.test(link);

/** The source page's HTML, or null (Google News and IPWatchdog block bots, so they are skipped). */
async function fetchPage(link) {
  if (/news\.google\.com|ipwatchdog\.com/.test(link)) return null;
  try {
    const r = await fetch(link, { headers: UA, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    return (await r.text()).slice(0, 3_000_000);
  } catch { return null; }
}

/** Up to 3 photos for an item: [{type:"image", url, name}], name is the caption with credit. */
function findImages(html, link, { kind, sourceName, journal, feedImage }) {
  const out = [];
  const add = (url, name) => { url = httpsUrl(url); if (url && !out.some((m) => m.url === url)) out.push({ type: "image", url, name: name.slice(0, 300) }); };
  if (feedImage) add(feedImage, `Image: ${sourceName}`);
  if (out.length || !html) return out;

  if (kind === "research" && isMdpi(link)) {
    // Figures of open-access papers (CC BY 4.0): <img data-large="…-g001.png" … alt="caption">
    for (const m of html.matchAll(/<img[^>]*?data-large="(https:\/\/mdpi-res\.com\/[^"]+?-g\d{3}\.(?:png|jpe?g))"[^>]*?alt="([^"]*)"/gi)) {
      if (out.length >= 3) break;
      const n = (m[1].match(/-g0*(\d+)\./) || [])[1];
      const cap = attr(m[2]);
      add(m[1], `Figure ${n}${cap ? `. ${cap.length > 220 ? cap.slice(0, 217).replace(/\s+\S*$/, "") + "…" : cap}` : ""} (from the paper in ${journal || "MDPI"}, CC BY 4.0)`);
    }
    return out;
  }
  const og = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*>/i);
  const url = og && (og[0].match(/content=["']([^"']+)["']/i) || [])[1];
  if (url && !/logo|favicon|default|placeholder/i.test(url)) add(attr(url), `Image: ${sourceName}`);
  return out;
}

/** Full text where the licence allows it: { markdown, words, partial } or null. */
function fullTextOf(html, link) {
  if (!html) return null;
  try {
    if (isMdpi(link)) return mdpiFullText(html);
    if (isNist(link)) return nistFullText(html);
  } catch (e) { console.log(`  ! full text failed for ${link}: ${e.message}`); }
  return null;
}

const mdpiNote = (journal, ft) =>
  `*Published in ${journal || "an MDPI journal"} (MDPI), open access under the [CC BY 4.0 licence](https://creativecommons.org/licenses/by/4.0/). ` +
  (ft ? `Text adapted for this site: equations, tables and in-text figures are left out${ft.partial ? ", and this page shows the Introduction and Conclusions only" : ""}. ` : "") +
  `Read the full paper at the link below.*`;
const nistNote = "*Source: NIST. This story is a U.S. government work (public domain in the United States). Read the original at the link below.*";

// ---------------------------------------------------------------- build rows
function toRow(src, it, cls) {
  let title = it.title;
  if (it.source && title.endsWith(` - ${it.source}`)) title = title.slice(0, -(it.source.length + 3)).trim();
  if (title.length < 5 || !/^https?:/.test(it.link)) return null;
  let text = it.summary;
  if (text.startsWith(title) || text.length < 40) text = "";
  const sourceName = src.name || it.source || "News";
  const summary = text ? (text.length > 280 ? text.slice(0, 277).replace(/\s+\S*$/, "") + "…" : text) : null;
  const journal = it.journal || (src.name || "").replace(/^MDPI /, "");

  let body;
  if (src.kind === "research") {
    const authors = it.authors.length ? `**Authors:** ${it.authors.slice(0, 8).join(", ")}${it.authors.length > 8 ? " et al." : ""}\n\n` : "";
    body = `${authors}**Abstract**\n\n${text}\n\n${mdpiNote(journal, null)}`;
  } else {
    body = `${text}\n\n*Source: ${sourceName}. Read the full story at the link below.*`;
  }
  return {
    title: title.slice(0, 200),
    category: cls.cat,
    specialization: cls.spec,
    summary,
    body: body.trim(),
    media: [],
    _meta: { kind: src.kind, sourceName, journal, feedImage: it.image, text },
    source_url: it.link,
    is_bot: true,
    author_id: null,
    status: PUBLISH ? "approved" : "pending",
  };
}

/** Body with the full text added (research: after the abstract; NIST: replaces the summary). */
function withFullText(body, link, ft, journal) {
  if (!ft) return body;
  if (isMdpi(link)) {
    const head = body.replace(/\n*\*Published in [\s\S]*$/, "").trim();
    return `${head}\n\n## ${ft.partial ? "From the paper" : "Full text"}\n\n${ft.markdown}\n\n${mdpiNote(journal, ft)}`;
  }
  if (isNist(link)) return `${ft.markdown}\n\n${nistNote}`;
  return body;
}

// ---------------------------------------------------------------- Supabase REST
function db() {
  const base = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_KEY || "";
  if (!base || !key) { console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY"); process.exit(1); }
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  return {
    async get(query) {
      const r = await fetch(`${base}/rest/v1/articles?${query}`, { headers });
      if (!r.ok) throw new Error(`Supabase error ${r.status}: ${await r.text()}`);
      return r.json();
    },
    async patch(id, data) {
      const r = await fetch(`${base}/rest/v1/articles?id=eq.${id}`, { method: "PATCH", headers, body: JSON.stringify(data) });
      return r.ok ? null : `${r.status} ${await r.text()}`;
    },
    async insert(rows) {
      const r = await fetch(`${base}/rest/v1/articles?on_conflict=source_url`, {
        method: "POST", headers: { ...headers, Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify(rows),
      });
      const t = await r.text();
      if (!r.ok) throw new Error(`Supabase error ${r.status}: ${t}`);
      return JSON.parse(t || "[]").length;
    },
  };
}

const SPEC_NAMES = { civil: Object.keys(SPECS.civil), mechanical: Object.keys(SPECS.mechanical) };
const sourceNameOf = (link, body) => {
  const k = (link.match(/sciencedaily|techxplore|news\.mit|ethz|nist/) || [])[0];
  return (k && { sciencedaily: "ScienceDaily", techxplore: "Tech Xplore", "news.mit": "MIT News", ethz: "ETH Zürich", nist: "NIST" }[k])
    || ((body || "").match(/\*Source: ([^.*]+)\./) || [])[1] || "the source";
};
const journalOf = (body) => ((body || "").match(/\*Published in (.+?) \(MDPI\)/) || [])[1];
const textOf = (a) => [a.summary, (a.body || "").replace(/\*\*Authors:\*\*.*\n/, "").replace(/\*\*Abstract\*\*/, "")].filter(Boolean).join(" ").slice(0, 600);

// ---------------------------------------------------------------- task: photos for items already on the site
if (TASK === "backfill_images") {
  const api = db();
  const list = await api.get("select=id,title,body,source_url&is_bot=eq.true&media=eq.%5B%5D&order=id.desc&limit=500");
  console.log(`${list.length} collected items without photos`);
  let done = 0;
  for (const a of list) {
    const link = a.source_url || "";
    const html = await fetchPage(link);
    const media = findImages(html, link, { kind: isMdpi(link) ? "research" : "rnd", sourceName: sourceNameOf(link, a.body), journal: journalOf(a.body) });
    if (!media.length) { console.log(`  -  #${a.id} no photo  ${a.title.slice(0, 70)}`); continue; }
    const err = DRY_RUN ? null : await api.patch(a.id, { media });
    console.log(err ? `  !  #${a.id} ${err}` : `  +  #${a.id} ${media.length} photo(s)  ${a.title.slice(0, 70)}`);
    if (!err) done++;
    await sleep(500);
  }
  console.log(`\nDone: photos added to ${done} items${DRY_RUN ? " (DRY_RUN, nothing saved)" : ""}.`);
  process.exit(0);
}

// ---------------------------------------------------------------- task: full text for MDPI and NIST items already on the site
if (TASK === "backfill_fulltext") {
  const api = db();
  const list = await api.get("select=id,title,body,source_url&is_bot=eq.true&status=eq.approved" +
    "&or=(source_url.ilike.*mdpi.com*,source_url.ilike.*nist.gov/news-events*)&order=id.desc&limit=500");
  const todo = list.filter((a) => !/\n## (Full text|From the paper)\n/.test(a.body || "") && !/public domain in the United States/.test(a.body || ""));
  console.log(`${todo.length} of ${list.length} MDPI/NIST items need the full text`);
  let done = 0;
  for (const a of todo) {
    const ft = fullTextOf(await fetchPage(a.source_url), a.source_url);
    if (!ft) { console.log(`  -  #${a.id} no text found  ${a.title.slice(0, 70)}`); continue; }
    const body = withFullText(a.body, a.source_url, ft, journalOf(a.body));
    const err = DRY_RUN ? null : await api.patch(a.id, { body });
    console.log(err ? `  !  #${a.id} ${err}` : `  +  #${a.id} ${ft.words} words${ft.partial ? " (intro + conclusions)" : ""}  ${a.title.slice(0, 60)}`);
    if (!err) done++;
    await sleep(800);
  }
  console.log(`\nDone: full text added to ${done} items${DRY_RUN ? " (DRY_RUN, nothing saved)" : ""}.`);
  process.exit(0);
}

// ---------------------------------------------------------------- task: AI re-check of items already on the site
if (TASK === "recheck") {
  if (!aiConfigured()) {
    // Not an error in the bot: the AI just isn't set up yet. Show a warning, not a failed run.
    console.log("::warning title=AI check not set up::Add the CF_ACCOUNT_ID and CF_AI_TOKEN secrets (Settings → Secrets and variables → Actions), then run recheck again. Nothing was changed.");
    process.exit(0);
  }
  const api = db();
  const list = await api.get("select=id,title,summary,body,category,specialization&is_bot=eq.true&status=eq.approved&order=id.desc&limit=600");
  console.log(`Checking ${list.length} published collected items…`);
  const verdicts = await aiReview(list.map((a) => ({ title: a.title, text: textOf(a), category: a.category, specialization: a.specialization })), SPEC_NAMES);
  if (!verdicts) { console.error("The AI check is unavailable, nothing changed. See the lines above: a 401/403 means the CF_AI_TOKEN or CF_ACCOUNT_ID secret is wrong."); process.exit(1); }
  let off = 0, moved = 0;
  for (const [i, a] of list.entries()) {
    const v = verdicts.get(i);
    if (!v) continue;
    let change = null;
    if (!v.keep) { change = { status: "rejected", review_note: `AI check: ${v.reason || "not civil or mechanical engineering"}`.slice(0, 300) }; off++; }
    else if (v.category !== a.category || (v.specialization && v.specialization !== a.specialization)) {
      change = { category: v.category, specialization: v.specialization || a.specialization };
      if (change.specialization && !SPEC_NAMES[change.category].includes(change.specialization)) change.specialization = null;
      moved++;
    }
    if (!change) continue;
    const err = DRY_RUN ? null : await api.patch(a.id, change);
    console.log(err ? `  !  #${a.id} ${err}` : `  ${v.keep ? "~" : "x"}  #${a.id} ${v.keep ? `→ ${change.category}/${change.specialization || "general"}` : `off-topic: ${v.reason}`}  ${a.title.slice(0, 70)}`);
  }
  console.log(`\nDone: ${off} unpublished as off-topic, ${moved} moved to a better topic, ${verdicts.size} checked${DRY_RUN ? " (DRY_RUN, nothing saved)" : ""}.`);
  process.exit(0);
}

// ---------------------------------------------------------------- task: collect (main)
const now = Date.now();
const maxAgeMs = MAX_AGE_DAYS * 864e5;
const seenLinks = new Set(), seenTitles = new Set();
const candidates = []; // {kind, date, row}

for (const src of SOURCES) {
  let items;
  try {
    items = parseFeed(await get(src.url));
  } catch (e) {
    console.log(`! skipped ${src.name || "Google News"} (${e.message}) ${src.url.slice(0, 90)}`);
    continue;
  }
  let kept = 0;
  for (const it of items) {
    if (it.date && !isNaN(it.date) && now - it.date.getTime() > maxAgeMs) continue;
    const text = `${it.title} ${it.summary}`;
    if (BLOCK.test(text)) continue;
    // Research papers: judge by title + abstract. News/patents: the headline itself must be about engineering.
    const cls = src.kind === "research" ? classify(it.title, it.summary, src.cat) : classify(it.title, "", src.cat);
    if (!cls || (src.strict && !cls.spec && (!src.cat || src.kind !== "research"))) continue;
    const row = toRow(src, it, cls);
    if (!row) continue;
    const norm = row.title.toLowerCase().replace(/\W+/g, " ").trim();
    if (seenLinks.has(row.source_url) || seenTitles.has(norm)) continue;
    seenLinks.add(row.source_url);
    seenTitles.add(norm);
    candidates.push({ kind: src.kind, date: it.date || new Date(), row });
    kept++;
  }
  console.log(`  ${String(items.length).padStart(3)} items, ${String(kept).padStart(3)} relevant  ${src.name || "Google News"}  ${src.url.slice(0, 70)}`);
}

// AI check: drop what isn't civil/mechanical engineering, correct the field and specialization
console.log(`\nAI check of ${candidates.length} candidates…`);
const verdicts = candidates.length
  ? await aiReview(candidates.map((c) => ({ title: c.row.title, text: c.row._meta.text, category: c.row.category, specialization: c.row.specialization })), SPEC_NAMES)
  : new Map();
const checked = [];
for (const [i, c] of candidates.entries()) {
  const v = verdicts?.get(i);
  if (v && !v.keep) { console.log(`  x  ${c.row.title.slice(0, 80)}  (${v.reason})`); continue; }
  c.score = v?.score || 0;
  if (v) { c.row.category = v.category; c.row.specialization = v.specialization; }
  else c.row.status = "pending"; // no AI verdict: an editor decides (Admin → Review, "Approve selected")
  checked.push(c);
}
if (!verdicts) console.log("  AI check unavailable: keyword rules only, everything goes to the review queue.");

// Pick the best TOP items: highest AI knowledge score first, at most 2 per specialization
// (4 per field for items without one), and at least 3 from each field when good ones exist.
const specKey = (c) => `${c.row.category}|${c.row.specialization || ""}`;
const specCap = (key) => (key.endsWith("|") ? MAX_GENERAL : MAX_PER_SPEC);
const ranked = checked
  .filter((c) => !verdicts || c.score >= MIN_SCORE)
  .sort((x, y) => y.score - x.score || ({ research: 0, rnd: 1, patent: 2 }[x.kind] - { research: 0, rnd: 1, patent: 2 }[y.kind]) || y.date - x.date);
const picked = [], perSpec = new Map();
const take = (c) => { picked.push(c); perSpec.set(specKey(c), (perSpec.get(specKey(c)) || 0) + 1); };
const fits = (c) => !picked.includes(c) && (perSpec.get(specKey(c)) || 0) < specCap(specKey(c));
for (const cat of ["civil", "mechanical"])
  for (const c of ranked) {
    if (picked.filter((p) => p.row.category === cat).length >= Math.min(3, Math.floor(TOP / 2))) break;
    if (c.row.category === cat && fits(c)) take(c);
  }
for (const c of ranked) { if (picked.length >= TOP) break; if (fits(c)) take(c); }
picked.sort((x, y) => y.score - x.score);
const rows = picked.map((c) => c.row);
console.log(verdicts ? `\nRanked ${ranked.length} good items (AI score ≥ ${MIN_SCORE}), picked the best ${rows.length}.` : `\nNo AI scores: picked the newest ${rows.length} for an editor to review.`);
for (const c of picked) console.log(`  ${String(c.score).padStart(2)}/10  ${c.row.title.slice(0, 90)}`);

// Source pages, a few at a time: photos, and the full text where the licence allows it
for (let i = 0; i < rows.length; i += 4)
  await Promise.all(rows.slice(i, i + 4).map(async (r) => {
    const html = await fetchPage(r.source_url);
    r.media = findImages(html, r.source_url, r._meta);
    r.body = withFullText(r.body, r.source_url, fullTextOf(html, r.source_url), r._meta.journal);
  }));
for (const r of rows) delete r._meta;

console.log(`\nSelected ${rows.length} items:`);
for (const r of rows) console.log(`  [${r.category}/${r.specialization || "general"}]${r.status === "pending" ? " (review)" : ""} ${r.media.length ? `(${r.media.length} photo) ` : ""}${/\n## (Full text|From the paper)\n|public domain in the United States/.test(r.body) ? "(full text) " : ""}${r.title.slice(0, 90)}`);

if (!rows.length) { console.log("Nothing new."); process.exit(0); }
if (DRY_RUN) { console.log("\nDRY_RUN: nothing posted."); process.exit(0); }
try {
  const added = await db().insert(rows);
  console.log(`\nDone: ${added} new items posted (${rows.length - added} were already on the site).`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
