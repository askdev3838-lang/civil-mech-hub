"""
Daily engineering news bot.

Reads free RSS feeds per civil / mechanical specialization, keeps the newest stories,
and posts them to the website as "News" articles (headline + short summary +
link to the original — it never copies full articles).

Runs every day on GitHub Actions (see .github/workflows/daily-news.yml).
Uses only the Python standard library — nothing to install.

Environment variables:
  SUPABASE_URL          https://xxxx.supabase.co
  SUPABASE_SERVICE_KEY  secret / service_role key (keep in GitHub Secrets!)
  BOT_AUTO_PUBLISH      "true" (default) publishes immediately; "false" sends to your review queue
  BOT_MAX_AGE_DAYS      how far back to look (default 3; use e.g. 30 once to fill the site)
  BOT_MAX_PER_TOPIC     new items per specialization per run (default 2)
"""
import html
import json
import os
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime

# Google News search per specialization (headline + link only). Edit freely.
# (category, specialization or None, search words)
TOPICS = [
    ("civil", None, '"civil engineering"'),
    ("civil", "Structural Engineering", '"structural engineering" OR "structural engineer" OR "steel structure"'),
    ("civil", "Geotechnical Engineering", 'geotechnical OR "soil mechanics" OR "foundation engineering" OR landslide engineering'),
    ("civil", "Transportation Engineering", '"highway engineering" OR "transportation engineering" OR "metro rail" construction OR expressway construction'),
    ("civil", "Environmental Engineering", '"environmental engineering" OR "wastewater treatment" OR "sewage treatment plant"'),
    ("civil", "Water Resources Engineering", 'dam engineering OR irrigation project OR "water resources" engineering OR canal project'),
    ("civil", "Construction Management", '"construction management" OR "construction project" infrastructure OR "construction industry"'),
    ("civil", "Surveying & Geomatics", 'surveying OR geomatics OR "drone survey" OR "land survey" engineering'),
    ("civil", "Concrete & Building Materials", 'concrete technology OR "cement" construction OR "building materials" OR "green concrete"'),
    ("civil", "Earthquake Engineering", '"earthquake engineering" OR "seismic design" OR "earthquake resistant"'),
    ("civil", "Coastal & Ocean Engineering", '"coastal engineering" OR "port construction" OR seawall OR "offshore structure"'),
    ("civil", "Urban Planning & Infrastructure", '"smart city" infrastructure OR "urban infrastructure" OR "urban planning"'),
    ("civil", None, 'bridge OR tunnel construction engineering'),
    ("mechanical", None, '"mechanical engineering"'),
    ("mechanical", "Thermal Engineering", '"thermal engineering" OR "heat transfer" OR "gas turbine" OR "steam turbine"'),
    ("mechanical", "Manufacturing & Production", '"manufacturing technology" OR "3D printing" industrial OR "additive manufacturing" OR CNC machining'),
    ("mechanical", "Automobile Engineering", '"automotive engineering" OR "electric vehicle" engine OR "vehicle engineering"'),
    ("mechanical", "Mechatronics & Robotics", '"industrial robot" OR mechatronics OR "robotics engineering"'),
    ("mechanical", "HVAC & Refrigeration", 'HVAC OR refrigeration OR "heat pump" engineering'),
    ("mechanical", "Energy & Power Plants", '"power plant" engineering OR "wind turbine" OR hydropower turbine'),
    ("mechanical", "Materials & Metallurgy", 'metallurgy OR "materials engineering" OR "steel" alloy research'),
]
EXTRA_FEEDS = [  # (category, specialization, RSS URL) from engineering publishers
    ("civil", None, "https://www.newcivilengineer.com/feed"),
    ("civil", "Construction Management", "https://www.constructiondive.com/feeds/news/"),
]
MAX_PER_TOPIC = int(os.environ.get("BOT_MAX_PER_TOPIC", "2"))   # new items per topic per run
MAX_AGE = timedelta(days=int(os.environ.get("BOT_MAX_AGE_DAYS", "3")))


def google_news(query: str, days: int) -> str:
    from urllib.parse import quote_plus
    return f"https://news.google.com/rss/search?q={quote_plus(f'({query}) when:{days}d')}&hl=en-IN&gl=IN&ceid=IN:en"


ATOM = "{http://www.w3.org/2005/Atom}"


def http_get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; EngineeringNewsBot/1.0)"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def clean(s: str) -> str:
    s = re.sub(r"<[^>]+>", " ", s or "")
    return re.sub(r"\s+", " ", html.unescape(s)).strip()


def parse_date(s: str):
    if not s:
        return None
    try:
        d = parsedate_to_datetime(s)
    except (TypeError, ValueError):
        try:
            d = datetime.fromisoformat(s.replace("Z", "+00:00"))
        except ValueError:
            return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def parse_feed(xml_bytes: bytes):
    root = ET.fromstring(xml_bytes)
    for it in root.iter("item"):  # RSS 2.0
        src = it.find("source")
        yield {
            "title": clean(it.findtext("title")),
            "link": (it.findtext("link") or "").strip(),
            "summary": clean(it.findtext("description")),
            "date": parse_date(it.findtext("pubDate")),
            "source": clean(src.text) if src is not None else "",
        }
    for e in root.iter(ATOM + "entry"):  # Atom
        link_el = e.find(ATOM + "link")
        yield {
            "title": clean(e.findtext(ATOM + "title")),
            "link": (link_el.get("href") if link_el is not None else "") or "",
            "summary": clean(e.findtext(ATOM + "summary") or e.findtext(ATOM + "content")),
            "date": parse_date(e.findtext(ATOM + "updated") or e.findtext(ATOM + "published")),
            "source": "",
        }


# A story is kept only if its headline or summary mentions at least one of these words.
RELEVANT = re.compile(
    r"engineer|construct|infrastructure|bridge|tunnel|concrete|cement|steel|structur|geotech|soil|foundation|"
    r"highway|road|rail|metro|expressway|dam|canal|irrigation|water|sewage|wastewater|drain|survey|"
    r"seismic|earthquake|coastal|port|harbour|harbor|building|housing|smart city|urban|"
    r"mechanic|machin|manufactur|factory|turbine|engine|motor|vehicle|automo|\bev\b|robot|mechatron|"
    r"hvac|refrigerat|heat|thermal|boiler|pump|compressor|power plant|energy|weld|cnc|3d print|additive|"
    r"metal|alloy|metallurg|material|seawall|landslide|contractor|cooling|civils",
    re.I,
)


def to_row(cat: str, spec, item: dict, publish: bool):
    title, source = item["title"], item["source"]
    if source and title.endswith(" - " + source):  # Google News appends " - Publisher"
        title = title[: -len(source) - 3].strip()
    if len(title) < 5 or not item["link"].startswith("http"):
        return None
    if not RELEVANT.search(f"{title} {item['summary']}"):
        return None
    summary = item["summary"]
    if summary.startswith(title) or len(summary) < 40:  # Google News descriptions are just the headline
        summary = ""
    summary = (summary[:297] + "…") if len(summary) > 300 else summary
    where = f"**Source:** {source}\n\n" if source else ""
    body = f"{where}This is an automatically collected news item. Use the button below to read the full story."
    return {
        "title": title[:200],
        "category": cat,
        "specialization": spec,
        "summary": summary or None,
        "body": body.strip(),
        "media": [],
        "source_url": item["link"],
        "is_bot": True,
        "author_id": None,
        "status": "approved" if publish else "pending",
    }


def post_rows(base: str, key: str, rows: list) -> int:
    headers = {
        "apikey": key,
        "Content-Type": "application/json",
        # Skip stories that were already posted (same source_url)
        "Prefer": "resolution=ignore-duplicates,return=representation",
    }
    if not key.startswith("sb_"):  # legacy JWT keys also need the Authorization header
        headers["Authorization"] = f"Bearer {key}"
    req = urllib.request.Request(
        f"{base}/rest/v1/articles?on_conflict=source_url",
        data=json.dumps(rows).encode(),
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return len(json.loads(r.read() or b"[]"))


def main() -> int:
    base = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_KEY", "")
    publish = os.environ.get("BOT_AUTO_PUBLISH", "true").lower() != "false"
    if not base or not key:
        print("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY", file=sys.stderr)
        return 1

    now = datetime.now(timezone.utc)
    days = max(1, MAX_AGE.days)
    sources = [(c, s, google_news(q, days)) for c, s, q in TOPICS] + EXTRA_FEEDS
    seen_links, seen_titles = set(), set()
    rows = []

    for cat, spec, url in sources:
        try:
            items = list(parse_feed(http_get(url)))
        except (urllib.error.URLError, ET.ParseError, TimeoutError) as e:
            print(f"! skipped {url}: {e}")
            continue
        picked = []
        for it in items:
            if it["date"] and now - it["date"] > MAX_AGE:
                continue
            row = to_row(cat, spec, it, publish)
            if not row:
                continue
            norm = re.sub(r"\W+", " ", row["title"].lower()).strip()
            if row["source_url"] in seen_links or norm in seen_titles:
                continue
            seen_links.add(row["source_url"])
            seen_titles.add(norm)
            picked.append((it["date"] or now, row))
        picked.sort(key=lambda x: x[0], reverse=True)
        rows += [r for _, r in picked[:MAX_PER_TOPIC]]
        print(f"  {len(items):3d} items, {min(len(picked), MAX_PER_TOPIC)} kept  {cat}/{spec or 'general'}")

    if not rows:
        print("No new stories found.")
        return 0
    try:
        added = post_rows(base, key, rows)
    except urllib.error.HTTPError as e:
        print(f"Supabase error {e.code}: {e.read().decode(errors='replace')}", file=sys.stderr)
        return 1
    print(f"Done: {added} new stories posted ({len(rows) - added} were already on the site).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
