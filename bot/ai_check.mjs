/**
 * Free AI quality check for collected items.
 *
 * Default: Cloudflare Workers AI (free tier: 10,000 "neurons" a day; a daily run uses a few hundred,
 * a full recheck of ~140 items about 3,000). Needs two GitHub secrets:
 *   CF_ACCOUNT_ID  Cloudflare account ID (dashboard → Workers AI, or the right sidebar of any zone)
 *   CF_AI_TOKEN    API token with the "Workers AI: Read" permission
 * Any other OpenAI-compatible service works too: set AI_API_URL (…/chat/completions) and AI_API_KEY.
 * (GitHub Models, used before, was retired by GitHub on 2026-07-30.)
 *
 * aiReview(items) → Map(index → { keep, category, specialization, score 1-10, reason }) or null when the
 * check is unavailable (not set up, rate limit, outage). Callers must handle null.
 *
 * Environment: AI_MODEL to pick another model, AI_CHECK=off to skip.
 */

function provider() {
  const { AI_API_URL, AI_API_KEY, CF_ACCOUNT_ID, CF_AI_TOKEN, AI_MODEL } = process.env;
  if (AI_API_URL && AI_API_KEY) return { url: AI_API_URL, key: AI_API_KEY, model: AI_MODEL || "gpt-4o-mini" };
  if (CF_ACCOUNT_ID && CF_AI_TOKEN) return {
    url: `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID.trim()}/ai/v1/chat/completions`,
    key: CF_AI_TOKEN.trim(),
    model: AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  };
  return null;
}
export const aiConfigured = () => (process.env.AI_CHECK || "").toLowerCase() !== "off" && !!provider();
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
- anything where a civil or mechanical word only appears by accident (e.g. "beam" in gene editing, "transit" for data),
- corrections/errata notices, event or webinar announcements, awards, job news, funding or business deals.
If unsure, reject.

Give every kept item a "score" from 1 to 10: how much real engineering knowledge it gives a student or practising engineer.
- 9-10: new research results with methods and numbers, or a new technology explained in depth
- 7-8: solid research or lab news with clear technical content
- 4-6: short or general engineering news with little technical detail
- 1-3: thin, promotional or mostly non-technical

For kept items, choose "category" ("civil" or "mechanical") and the best "specialization" from this list, or null if none fits:
${JSON.stringify(specs)}

Answer with JSON only: {"results":[{"n":<number>,"keep":true|false,"category":"civil"|"mechanical"|null,"specialization":<string or null>,"score":<1-10>,"reason":"<max 12 words>"}]}
Include every item exactly once.`;

async function callModel(messages, p) {
  let rateWaits = 0;
  for (let tries = 0; tries < 3; tries++) {
    let r, text;
    try {
      r = await fetch(p.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${p.key}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ model: p.model, messages, temperature: 0, max_tokens: 3000 }),
        signal: AbortSignal.timeout(120000),
      });
      text = await r.text();
    } catch (e) { text = ""; r = { status: 0, ok: false, headers: new Headers(), err: e.message }; }
    if (r.status === 429) {
      const wait = Math.min(65, Number(r.headers.get("retry-after")) || 20 * (rateWaits + 1));
      if (rateWaits++ >= 2) throw new Error("rate limited (daily free limit used up?)");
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
      } catch { /* unusable reply: try again */ }
    }
    console.log(`  AI check: ${p.model} answered ${r.status || r.err} ${JSON.stringify((text || "").slice(0, 160))}`);
    if (r.status === 401 || r.status === 403) throw new Error(`HTTP ${r.status}: check the AI token secret and its permission`);
    await new Promise((res) => setTimeout(res, 3000 * (tries + 1)));
  }
  throw new Error("no usable reply");
}

/**
 * items: [{ title, text, category, specialization }]
 * specs: { civil: [...], mechanical: [...] }
 */
export async function aiReview(items, specs) {
  if ((process.env.AI_CHECK || "").toLowerCase() === "off") return null;
  const p = provider();
  if (!p) { console.log("AI check: not set up (add the CF_ACCOUNT_ID and CF_AI_TOKEN secrets), skipped"); return null; }
  const valid = new Set([...specs.civil, ...specs.mechanical]);
  const out = new Map();
  let failedInRow = 0;
  for (let i = 0; i < items.length; i += BATCH) {
    const part = items.slice(i, i + BATCH);
    const list = part.map((it, j) =>
      `${i + j + 1}. TITLE: ${it.title}\n   TEXT: ${(it.text || "").replace(/\s+/g, " ").slice(0, 450)}\n   GUESS: ${it.category}/${it.specialization || "general"}`).join("\n");
    let res;
    try {
      res = await callModel([{ role: "system", content: SYSTEM(specs) }, { role: "user", content: list }], p);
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
      const score = Math.max(0, Math.min(10, Number(x.score) || 0));
      out.set(n, { keep: !!x.keep && !!category, category, specialization: spec, score, reason: String(x.reason || "").slice(0, 120) });
    }
    if (i + BATCH < items.length) await new Promise((res) => setTimeout(res, 4500)); // stay under 15 requests a minute
  }
  return out.size ? out : null;
}
