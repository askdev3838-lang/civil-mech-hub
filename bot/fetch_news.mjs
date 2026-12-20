/**
 * CoreEngineers research & news bot.
 *
 * Collects worldwide R&D, research papers, inventions and patent news for civil and
 * mechanical engineering, sorts each item into a specialization, and posts it to the site.
 *
 *  - Research papers: MDPI open-access journals (CC BY 4.0), so the full abstract is shown, with credit.
 *  - R&D news: ScienceDaily, Tech Xplore, MIT News, ETH Zurich, NIST (summary paragraph + link).
 *  - Patents & inventions: IPWatchdog and worldwide Google News searches (headline + link).
 * Full articles from other sites are never copied.
 *
 * Runs daily on GitHub Actions (.github/workflows/daily-news.yml). Node 20+, no packages needed.
 *
 * Environment:
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY   (GitHub Secrets)
 *   BOT_AUTO_PUBLISH   "true" (default) or "false" to send items to the review queue
 *   BOT_MAX_AGE_DAYS   how far back to look (default 3)
 *   BOT_MAX_PER_TOPIC  items per specialization per run (default 2)
 *   DRY_RUN=1          print what would be posted, post nothing
 *   BACKFILL=1         instead of collecting news, add photos to published bot items that have none
 *
 * Photos: research papers get up to 3 figures from the paper itself (MDPI, CC BY 4.0, credited);
 * news items get the cover photo the source publishes for link previews (credited to the source).
 * Images are linked from the source, not copied.
 */

const MAX_AGE_DAYS = Number(process.env.BOT_MAX_AGE_DAYS || 3);
const MAX_PER_SPEC = Number(process.env.BOT_MAX_PER_TOPIC || 2);
const MAX_GENERAL = MAX_PER_SPEC * 2; // items that fit a field but no single specialization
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
const BLOCK = /\b(stock|shares|market size|market analysis|forecast to 20\d\d|cagr|obituary|appoints|celebrity|election|ptab|ipr|copyright|trademark|federal circuit|supreme court|itc|lawsuit|settlement|litigation|galaxy|iphone|smartphone|chatgpt|openai|quantum|semiconductor)\b/i;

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

// ---------------------------------------------------------------- photos
const httpsUrl = (u) => { try { const x = new URL(u); return x.protocol === "https:" ? x.href : null; } catch { return null; } };
const attr = (s) => decode(s || "").replace(/\s+/g, " ").trim();

/** Up to 3 photos for an item: [{type:"image", url, name}], name is the caption with credit. */
async function findImages(link, { kind, sourceName, journal, feedImage }) {
  const out = [];
  const add = (url, name) => { url = httpsUrl(url); if (url && !out.some((m) => m.url === url)) out.push({ type: "image", url, name: name.slice(0, 300) }); };
  if (feedImage) add(feedImage, `Image: ${sourceName}`);
  if (out.length || /news\.google\.com|ipwatchdog\.com/.test(link)) return out; // these block bots
  let html;
  try {
    const r = await fetch(link, { headers: UA, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return out;
    html = (await r.text()).slice(0, 3_000_000);
  } catch { return out; }

  if (kind === "research" && /mdpi\.com/.test(link)) {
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

// ---------------------------------------------------------------- build rows
function toRow(src, it, cls) {
  let title = it.title;
  if (it.source && title.endsWith(` - ${it.source}`)) title = title.slice(0, -(it.source.length + 3)).trim();
  if (title.length < 5 || !/^https?:/.test(it.link)) return null;
  let text = it.summary;
  if (text.startsWith(title) || text.length < 40) text = "";
  const sourceName = src.name || it.source || "News";
  const summary = text ? (text.length > 280 ? text.slice(0, 277).replace(/\s+\S*$/, "") + "…" : text) : null;

  let body;
  if (src.kind === "research") {
    const authors = it.authors.length ? `**Authors:** ${it.authors.slice(0, 8).join(", ")}${it.authors.length > 8 ? " et al." : ""}\n\n` : "";
    body = `${authors}**Abstract**\n\n${text}\n\n*Published in ${it.journal || src.name.replace(/^MDPI /, "")} (MDPI), open access under the [CC BY 4.0 licence](https://creativecommons.org/licenses/by/4.0/). Read the full paper at the link below.*`;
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
    _img: { kind: src.kind, sourceName, journal: it.journal || (src.name || "").replace(/^MDPI /, ""), feedImage: it.image },
    source_url: it.link,
    is_bot: true,
    author_id: null,
    status: PUBLISH ? "approved" : "pending",
  };
}

async function postRows(rows) {
  const base = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_KEY || "";
  if (!base || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY");
  const headers = { apikey: key, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  const r = await fetch(`${base}/rest/v1/articles?on_conflict=source_url`, { method: "POST", headers, body: JSON.stringify(rows) });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase error ${r.status}: ${t}`);
  return JSON.parse(t || "[]").length;
}

// ---------------------------------------------------------------- backfill: photos for items already on the site
if (process.env.BACKFILL) {
  const base = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_KEY || "";
  if (!base || !key) { console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY"); process.exit(1); }
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  const r = await fetch(`${base}/rest/v1/articles?select=id,title,body,source_url&is_bot=eq.true&media=eq.%5B%5D&order=id.desc&limit=500`, { headers });
  if (!r.ok) { console.error(`Supabase error ${r.status}: ${await r.text()}`); process.exit(1); }
  const list = await r.json();
  console.log(`${list.length} bot items without photos`);
  let done = 0;
  for (const a of list) {
    const link = a.source_url || "";
    const research = /mdpi\.com/.test(link);
    const sourceName = (link.match(/sciencedaily|techxplore|news\.mit|ethz|nist/) && { sciencedaily: "ScienceDaily", techxplore: "Tech Xplore", "news.mit": "MIT News", ethz: "ETH Zürich", nist: "NIST" }[link.match(/sciencedaily|techxplore|news\.mit|ethz|nist/)[0]])
      || ((a.body || "").match(/\*Source: ([^.*]+)\./) || [])[1] || "the source";
    const journal = ((a.body || "").match(/\*Published in (.+?) \(MDPI\)/) || [])[1];
    const media = await findImages(link, { kind: research ? "research" : "rnd", sourceName, journal });
    if (!media.length) { console.log(`  -  #${a.id} no photo  ${a.title.slice(0, 70)}`); continue; }
    if (DRY_RUN) { console.log(`  +  #${a.id} ${media.length} photo(s)  ${a.title.slice(0, 70)}`); done++; continue; }
    const u = await fetch(`${base}/rest/v1/articles?id=eq.${a.id}`, { method: "PATCH", headers, body: JSON.stringify({ media }) });
    if (u.ok) { done++; console.log(`  +  #${a.id} ${media.length} photo(s)  ${a.title.slice(0, 70)}`); }
    else console.log(`  !  #${a.id} ${u.status} ${await u.text()}`);
    await sleep(500);
  }
  console.log(`\nDone: photos added to ${done} items${DRY_RUN ? " (DRY_RUN, nothing saved)" : ""}.`);
  process.exit(0);
}

// ---------------------------------------------------------------- main
const now = Date.now();
const maxAgeMs = MAX_AGE_DAYS * 864e5;
const seenLinks = new Set(), seenTitles = new Set();
const buckets = new Map(); // "cat|spec" -> [{rank, date, row}]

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
    const key = `${cls.cat}|${cls.spec || ""}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ kind: src.kind, date: it.date || new Date(), row });
    kept++;
  }
  console.log(`  ${String(items.length).padStart(3)} items, ${String(kept).padStart(3)} relevant  ${src.name || "Google News"}  ${src.url.slice(0, 70)}`);
}

const rows = [];
for (const [key, list] of buckets) {
  // Take items in turn: R&D news, research paper, patent/invention, R&D news, ... newest first within each kind
  const byKind = { rnd: [], research: [], patent: [] };
  for (const x of list) byKind[x.kind].push(x);
  for (const k in byKind) byKind[k].sort((a, b) => b.date - a.date);
  const limit = key.endsWith("|") ? MAX_GENERAL : MAX_PER_SPEC;
  let taken = 0;
  while (taken < limit && Object.values(byKind).some((l) => l.length)) {
    for (const k of ["rnd", "research", "patent"]) {
      if (taken >= limit) break;
      const x = byKind[k].shift();
      if (x) { rows.push(x.row); taken++; }
    }
  }
}

// Photos, a few pages at a time
for (let i = 0; i < rows.length; i += 4)
  await Promise.all(rows.slice(i, i + 4).map(async (r) => { r.media = await findImages(r.source_url, r._img); }));
for (const r of rows) delete r._img;

console.log(`\nSelected ${rows.length} items:`);
for (const r of rows) console.log(`  [${r.category}/${r.specialization || "general"}] ${r.media.length ? `(${r.media.length} photo) ` : ""}${r.title.slice(0, 90)}`);

if (!rows.length) { console.log("Nothing new."); process.exit(0); }
if (DRY_RUN) { console.log("\nDRY_RUN: nothing posted."); process.exit(0); }
try {
  const added = await postRows(rows);
  console.log(`\nDone: ${added} new items posted (${rows.length - added} were already on the site).`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
