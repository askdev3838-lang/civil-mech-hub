"""
Daily engineering news bot.

Reads free RSS feeds, keeps the newest civil / mechanical engineering stories,
and posts them to the website as "News" articles (headline + short summary +
link to the original — it never copies full articles).

Runs every day on GitHub Actions (see .github/workflows/daily-news.yml).
Uses only the Python standard library — nothing to install.

Environment variables:
  SUPABASE_URL          https://xxxx.supabase.co
  SUPABASE_SERVICE_KEY  secret / service_role key (keep in GitHub Secrets!)
  BOT_AUTO_PUBLISH      "true" (default) publishes immediately; "false" sends to your review queue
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

# (category, feed URL). Add or remove feeds freely; a broken feed is skipped.
FEEDS = [
    ("civil", "https://news.google.com/rss/search?q=%22civil+engineering%22+when:2d&hl=en-IN&gl=IN&ceid=IN:en"),
    ("civil", "https://news.google.com/rss/search?q=(bridge+OR+tunnel+OR+infrastructure+OR+geotechnical)+engineering+when:2d&hl=en-IN&gl=IN&ceid=IN:en"),
    ("civil", "https://www.newcivilengineer.com/feed"),
    ("civil", "https://www.constructiondive.com/feeds/news/"),
    ("mechanical", "https://news.google.com/rss/search?q=%22mechanical+engineering%22+when:2d&hl=en-IN&gl=IN&ceid=IN:en"),
]
MAX_PER_CATEGORY = {"civil": 8, "mechanical": 4}   # posts per day
MAX_AGE = timedelta(days=3)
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


def to_row(cat: str, item: dict, publish: bool):
    title, source = item["title"], item["source"]
    if source and title.endswith(" - " + source):  # Google News appends " - Publisher"
        title = title[: -len(source) - 3].strip()
    if len(title) < 5 or not item["link"].startswith("http"):
        return None
    summary = item["summary"]
    if summary.startswith(title) or len(summary) < 40:  # Google News descriptions are just the headline
        summary = ""
    summary = (summary[:297] + "…") if len(summary) > 300 else summary
    where = f"**Source:** {source}\n\n" if source else ""
    body = f"{where}{summary}\n\nThis is an automatically collected news item. Use the button below to read the full story."
    return {
        "title": title[:200],
        "category": cat,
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
    seen_links, seen_titles = set(), set()
    picked = {c: [] for c in MAX_PER_CATEGORY}

    for cat, url in FEEDS:
        try:
            items = list(parse_feed(http_get(url)))
        except (urllib.error.URLError, ET.ParseError, TimeoutError) as e:
            print(f"! skipped {url}: {e}")
            continue
        print(f"  {len(items):3d} items  {url}")
        for it in items:
            if it["date"] and now - it["date"] > MAX_AGE:
                continue
            row = to_row(cat, it, publish)
            if not row:
                continue
            norm = re.sub(r"\W+", " ", row["title"].lower()).strip()
            if row["source_url"] in seen_links or norm in seen_titles:
                continue
            seen_links.add(row["source_url"])
            seen_titles.add(norm)
            picked[cat].append((it["date"] or now, row))

    rows = []
    for cat, lst in picked.items():
        lst.sort(key=lambda x: x[0], reverse=True)
        rows += [r for _, r in lst[: MAX_PER_CATEGORY[cat]]]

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
