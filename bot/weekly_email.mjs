/**
 * CoreEngineers: weekly e-mail with the top 5 articles, only to members who switched it on.
 *
 * Runs on GitHub Actions (.github/workflows/weekly-email.yml). Node 20+, no packages needed.
 * Everyone gets it at most once a week. The free Resend plan allows 100 e-mails a day, shared with
 * sign-up and password e-mails, so each run stops at EMAIL_MAX and the next weekday continues.
 *
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY, RESEND_API_KEY   (GitHub Secrets)
 *   EMAIL_MODE = send | test (only admins who switched it on) | dry (sends nothing)
 *
 * The run log is public: never print names, addresses or unsubscribe links here.
 */
import { pathToFileURL } from "node:url";

const SITE = (process.env.SITE_URL || "https://coreengineerslab.com/").replace(/\/?$/, "/");
const FROM = process.env.EMAIL_FROM || "CoreEngineers <weekly@coreengineerslab.com>";
const DAY = 86400000;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const clip = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…"; };

// Monday 00:00 UTC of the current week
export const weekStart = (now = new Date()) => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return new Date(d - ((d.getUTCDay() + 6) % 7) * DAY);
};

// Editors' picks first, then members' own articles and likes; newer wins a tie
export const score = (a, likes) => (a.featured ? 6 : 0) + (a.is_bot ? 0 : 3) + Math.min(10, Math.max(-5, likes)) * 2;
const field = (stream) => (/^Civil/.test(stream) ? "civil" : /^Mechanical/.test(stream) ? "mechanical" : null);

// Five articles, mostly (up to 4) from the reader's own field
export function pickFive(ranked, stream) {
  const f = field(stream);
  if (!f) return ranked.slice(0, 5);
  const own = ranked.filter((a) => a.category === f), other = ranked.filter((a) => a.category !== f);
  const mine = own.slice(0, Math.max(4, 5 - other.length));
  return [...mine, ...other.slice(0, 5 - mine.length)];
}

export function buildEmail(person, arts) {
  const first = clip(String(person.full_name || "").trim().split(/\s+/)[0], 30) || "there";
  const off = `${SITE}#/unsubscribe?t=${person.token}`;
  const link = (a) => `${SITE}#/article/${a.id}`;
  const by = (a) => [a.category === "civil" ? "Civil" : "Mechanical", a.is_bot ? "Research & news" : `By ${a.author?.full_name || "a member"}`].join(" · ");
  const subject = clip(arts[0].title, 70) + (arts.length > 1 ? ` + ${arts.length - 1} more` : "");
  const rows = arts.map((a, i) => `<tr><td style="padding:16px 0;${i ? "border-top:1px solid #eee3d3;" : ""}">
          <div style="font-size:12px;color:#7a6f66;margin-bottom:4px">${esc(by(a))}</div>
          <a href="${esc(link(a))}" style="font-size:17px;line-height:1.35;font-weight:700;color:#7a2c22;text-decoration:none">${esc(a.title)}</a>
          ${a.summary ? `<div style="margin-top:6px;font-size:14px;line-height:1.55;color:#4d433c">${esc(clip(a.summary, 180))}</div>` : ""}
        </td></tr>`).join("");
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head><body style="margin:0;background:#f6efe4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6efe4;padding:24px 12px;font-family:Segoe UI,Arial,sans-serif">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;border:1px solid #e6dccb">
      <tr><td style="background:#7a2c22;border-radius:14px 14px 0 0;padding:20px 28px;color:#f6e7d4;font-size:20px;font-weight:700">&#9881; Core<span style="color:#e0b25a">Engineers</span></td></tr>
      <tr><td style="padding:24px 28px 8px;color:#2b2420;font-size:15px;line-height:1.6">
        <h1 style="margin:0 0 6px;font-size:21px">This week's top articles</h1>
        <p style="margin:0 0 6px">Hi ${esc(first)}, here is what's worth reading this week.</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
        <p style="margin:14px 0 18px"><a href="${SITE}" style="display:inline-block;background:#7a2c22;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 24px;border-radius:10px">See all articles</a></p>
      </td></tr>
      <tr><td style="padding:16px 28px;border-top:1px solid #eee3d3;color:#7a6f66;font-size:12px;line-height:1.6">
        You get this because you switched on the weekly e-mail at CoreEngineers. <a href="${esc(off)}" style="color:#7a2c22">Unsubscribe</a>
      </td></tr>
    </table>
  </td></tr>
</table></body></html>`;
  const text = [`Hi ${first}, here is what's worth reading this week on CoreEngineers.`, "",
    ...arts.flatMap((a, i) => [`${i + 1}. ${a.title}`, `   ${by(a)}`, `   ${link(a)}`, ""]),
    "You get this because you switched on the weekly e-mail.", `Unsubscribe: ${off}`].join("\n");
  return { subject, html, text, headers: { "List-Unsubscribe": `<${off}>` } };
}

export async function run({ env = process.env, now = new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log } = {}) {
  const mode = env.EMAIL_MODE || "dry", max = Math.min(100, Math.max(1, +env.EMAIL_MAX || 60));
  const base = (env.SUPABASE_URL || "").replace(/\/+$/, ""), key = env.SUPABASE_SERVICE_KEY || "";
  if (!base || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY");
  if (mode !== "dry" && !env.RESEND_API_KEY) {
    if (mode === "test") throw new Error("Missing the RESEND_API_KEY secret");
    return log("The RESEND_API_KEY secret isn't set yet: nothing sent.");
  }
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  const db = async (path, init = {}) => {
    const r = await fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...headers, ...init.headers } });
    const body = await r.text();
    if (!r.ok) {
      const code = (body.match(/"code":\s*"(\w+)"/) || [])[1]; // not the whole answer: the log is public
      throw Object.assign(new Error(`Database ${r.status} ${code || ""} at ${path.split("?")[0]}`), { code });
    }
    return body ? JSON.parse(body) : null;
  };

  const since = weekStart(now), from = new Date(since - 7 * DAY); // the full week before Monday
  let people;
  try {
    people = await db("rpc/weekly_email_recipients", { method: "POST", body: JSON.stringify({ since: since.toISOString(), only_admins: mode === "test", max_rows: max }) });
  } catch (e) {
    if (e.code === "PGRST202") return log("Database update 011 hasn't been run yet: nothing sent.");
    throw e;
  }
  log(`${people.length} member(s) to send to.`);
  if (!people.length && mode !== "dry") return;

  const arts = await db(`articles?select=id,title,summary,category,is_bot,featured,published_at,author:profiles!articles_author_id_fkey(full_name)&status=eq.approved&published_at=gte.${from.toISOString()}&published_at=lt.${since.toISOString()}&order=published_at.desc&limit=200`);
  if (!arts.length) return log("No articles last week: nothing sent.");
  const stats = await db(`article_stats?select=article_id,likes,dislikes&article_id=in.(${arts.map((a) => a.id).join(",")})`);
  const likes = new Map(stats.map((s) => [s.article_id, s.likes - s.dislikes]));
  const val = (a) => score(a, likes.get(a.id) || 0);
  const ranked = arts.sort((a, b) => val(b) - val(a) || b.published_at.localeCompare(a.published_at));
  log(`${arts.length} article(s) last week. Top 5: ${ranked.slice(0, 5).map((a) => `#${a.id}`).join(", ")}`);
  if (mode === "dry") return log("Dry run: nothing sent.");

  let sent = 0, failed = 0;
  for (const p of people) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json",
        ...(mode === "send" && { "Idempotency-Key": `weekly-${since.toISOString().slice(0, 10)}-${p.user_id}` }), // a repeated run can't send twice
      },
      body: JSON.stringify({ from: FROM, to: [p.email], ...buildEmail(p, pickFive(ranked, p.stream)) }),
    });
    if (r.ok) {
      sent++;
      if (mode === "send") await db(`email_prefs?user_id=eq.${p.user_id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ last_sent_at: new Date().toISOString() }) });
    } else {
      failed++;
      const name = (await r.json().catch(() => ({}))).name || "";
      log(`Resend answered ${r.status} ${name}`);
      if ([401, 403].includes(r.status) || /quota/.test(name)) break; // wrong key or used up: the rest would fail too
    }
    await wait(250);
  }
  log(`Sent ${sent}, failed ${failed}, left for the next run ${people.length - sent - failed}.`);
  if (failed && !sent) throw new Error("No e-mail could be sent.");
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) run().catch((e) => { console.error(e.message); process.exit(1); });
