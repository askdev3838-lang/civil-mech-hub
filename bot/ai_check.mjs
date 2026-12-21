/**
 * Free AI quality check for collected items, using GitHub Models.
 *
 * Inside GitHub Actions the built-in GITHUB_TOKEN can call GitHub Models for free
 * (the workflow needs `permissions: models: read`). No account, key or card is needed.
 * Free limits are small (about 150 requests a day for the "low" tier models), so items
 * are checked in batches: a normal daily run uses 3–8 requests.
 *
 * aiReview(items) → Map(index → { keep, category, specialization, reason }) or null when the
 * check is unavailable (no token, rate limit, outage). Callers must handle null.
 *
 * Environment: GITHUB_TOKEN (set by Actions), AI_MODEL (default openai/gpt-4.1-mini), AI_CHECK=off to skip.
 */

// Where to ask, in order. If one answers with something unusable (seen: 200 with a plain "OK" body),
// the next one is tried; the first that works is kept for the rest of the run.
const GH = "https://models.github.ai/inference/chat/completions";
const ROUTES = [
  { url: GH, model: process.env.AI_MODEL || "openai/gpt-4.1-mini" },
  { url: GH, model: "openai/gpt-4o-mini" },
  { url: "https://models.inference.ai.azure.com/chat/completions", model: "gpt-4o-mini" }, // older GitHub Models address
];
let route = 0;
const BATCH = 15;

const SYSTEM = (specs) => `You are the editor of CoreEngineers, a website ONLY for civil engineering and mechanical engineering.
You get a numbered list of news items and research papers. For each one decide if it belongs on the site.

KEEP an item only if its main subject is civil or mechanical engineering, for example:
- Civil: structures, bridges, buildings as structures, concrete and building materials, geotechnics, foundations, tunnels,
  transportation and pavements, water resources, hydraulics, environmental engineering (water/wastewater treatment),
  surveying, construction management, earthquake and coastal engineering, urban infrastructure.
- Mechanical: machines, engines, turbines, thermal and heat transfer, fluid mechanics, HVAC, manufacturing, machining,
  welding, additive manufacturing, materials and metallurgy for mechanical use, vehicles and powertrains, robotics hardware,
  mechanical design, tribology, energy and power plant equipment.

REJECT items whose main subject is:
- electrical or electronic engineering (circuits, chips, semiconductors, power electronics, power grids, microgrids,
  electricity markets, antennas, telecom, signal processing), computer science or AI/software as the main topic,
- medicine, biology, biotech, pharma, health, chemistry or physics with no engineering application,
- business, finance, stock prices, law, lawsuits, patents news about non-engineering fields, politics, war,
- social science, sports, urban sociology, tourism, design/typeface/UX research,
- anything where a civil or mechanical word only appears by accident (e.g. "beam" in gene editing, "transit" for data).
If unsure, reject.

For kept items, choose "category" ("civil" or "mechanical") and the best "specialization" from this list, or null if none fits:
${JSON.stringify(specs)}

Answer with JSON only: {"results":[{"n":<number>,"keep":true|false,"category":"civil"|"mechanical"|null,"specialization":<string or null>,"reason":"<max 12 words>"}]}
Include every item exactly once.`;

async function callModel(messages, token) {
  let rateWaits = 0;
  for (let tries = 0; tries < ROUTES.length + 2; tries++) {
    const { url, model } = ROUTES[route];
    let r, text;
    try {
      r = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json", "X-GitHub-Api-Version": "2022-11-28" },
        body: JSON.stringify({ model, messages, temperature: 0, max_tokens: 3000, response_format: { type: "json_object" } }),
        signal: AbortSignal.timeout(90000),
      });
      text = await r.text();
    } catch (e) { text = ""; r = { status: 0, ok: false, headers: new Headers(), err: e.message }; }
    if (r.status === 429) {
      const wait = Math.min(65, Number(r.headers.get("retry-after")) || 20 * (rateWaits + 1));
      if (rateWaits++ >= 2) throw new Error("rate limited");
      console.log(`  AI check: rate limited, waiting ${wait}s`);
      await new Promise((res) => setTimeout(res, wait * 1000));
      tries--;
      continue;
    }
    if (r.ok) {
      try {
        const content = JSON.parse(text).choices?.[0]?.message?.content || "";
        const m = content.match(/\{[\s\S]*\}/);
        return JSON.parse(m ? m[0] : content);
      } catch { /* unusable reply: try the next route */ }
    }
    console.log(`  AI check: ${new URL(url).host} ${model} answered ${r.status || r.err} ${r.headers.get("content-type") || ""} ${JSON.stringify((text || "").slice(0, 120))}`);
    if (r.status === 401 || r.status === 403) throw new Error(`HTTP ${r.status} (is \`models: read\` in the workflow permissions?)`);
    route = (route + 1) % ROUTES.length;
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error("no usable reply");
}

/**
 * items: [{ title, text, category, specialization }]
 * specs: { civil: [...], mechanical: [...] }
 */
export async function aiReview(items, specs) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_MODELS_TOKEN || "";
  if ((process.env.AI_CHECK || "").toLowerCase() === "off") return null;
  if (!token) { console.log("AI check: no GITHUB_TOKEN, skipped"); return null; }
  const valid = new Set([...specs.civil, ...specs.mechanical]);
  const out = new Map();
  let failedInRow = 0;
  for (let i = 0; i < items.length; i += BATCH) {
    const part = items.slice(i, i + BATCH);
    const list = part.map((it, j) =>
      `${i + j + 1}. TITLE: ${it.title}\n   TEXT: ${(it.text || "").replace(/\s+/g, " ").slice(0, 450)}\n   GUESS: ${it.category}/${it.specialization || "general"}`).join("\n");
    let res;
    try {
      res = await callModel([{ role: "system", content: SYSTEM(specs) }, { role: "user", content: list }], token);
      failedInRow = 0;
    } catch (e) {
      // One bad batch only leaves those items without a verdict (callers treat that safely).
      console.log(`  AI check: items ${i + 1}-${i + part.length} skipped (${e.message})`);
      if (++failedInRow >= 2) { console.log("AI check unavailable (2 batches in a row failed)"); break; }
      continue;
    }
    for (const x of res.results || []) {
      const n = Number(x.n) - 1;
      if (!(n >= i && n < i + part.length)) continue;
      const category = x.category === "civil" || x.category === "mechanical" ? x.category : null;
      const spec = valid.has(x.specialization) && specs[category]?.includes(x.specialization) ? x.specialization : null;
      out.set(n, { keep: !!x.keep && !!category, category, specialization: spec, reason: String(x.reason || "").slice(0, 120) });
    }
    if (i + BATCH < items.length) await new Promise((res) => setTimeout(res, 4500)); // stay under 15 requests a minute
  }
  return out.size ? out : null;
}
