/**
 * Full text for collected items whose licence lets us republish it:
 *  - MDPI papers: open access under CC BY 4.0 (republishing allowed with credit and a note of changes)
 *  - NIST news: U.S. government work, public domain in the United States
 * Everything else (ScienceDaily, Tech Xplore, MIT News, ETH, Google News) stays a summary with a link.
 *
 * Output is plain Markdown: headings, paragraphs and bullet lists. Equations, tables and
 * in-text figures are left out (the article links to the original for those).
 */

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘",
  ldquo: "“", rdquo: "”", hellip: "…", deg: "°", times: "×", plusmn: "±", micro: "µ", minus: "−", le: "≤", ge: "≥", middot: "·" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : NAMED[e] ?? m);

// Containers whose content is never copied as text
const SKIP_TAGS = new Set(["script", "style", "figure", "table", "math", "svg", "button", "noscript", "sup"]);
const SKIP_CLASS = /html-fig|html-table|html-disp-formula|caption|credit|html-app|html-fn|share|social/;
const VOID = new Set(["br", "img", "hr", "input", "meta", "link", "source", "wbr", "col"]);

/** Walk an HTML fragment and return Markdown blocks. `isPara(tag, cls)` says which elements are paragraphs. */
function toBlocks(html, isPara) {
  const blocks = [];
  const stack = []; // {tag, skip, block}
  let buf = null;   // text of the block being collected
  let kind = null;
  const skipping = () => stack.some((s) => s.skip);
  const flush = () => {
    if (buf === null) return;
    let t = decode(buf).replace(/\s+/g, " ")
      .replace(/\s*\[\s*\d+(?:\s*[,–-]\s*\d+)*\s*\]/g, "")   // citation marks like [3,4] or [5–7]
      .replace(/\s+([.,;:)])/g, "$1").trim();
    if (t.length > 1) blocks.push(kind === "li" ? `- ${t}` : kind[0] === "h" ? `${kind === "h2" ? "##" : "###"} ${t.replace(/^\d+(\.\d+)*\.?\s+/, "")}` : t);
    buf = null; kind = null;
  };
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const [, close, rawTag, attrs, selfClose, text] = m;
    if (text !== undefined) { if (buf !== null && !skipping()) buf += text; continue; }
    const tag = rawTag.toLowerCase();
    if (VOID.has(tag) || selfClose) { if (tag === "br" && buf !== null) buf += " "; continue; }
    if (!close) {
      const cls = (attrs.match(/class="([^"]*)"/) || [])[1] || "";
      const skip = SKIP_TAGS.has(tag) || SKIP_CLASS.test(cls);
      let block = null;
      if (!skip && !skipping()) {
        if (/^h[2-4]$/.test(tag)) block = tag === "h2" ? "h2" : "h3";
        else if (tag === "li") block = "li";
        else if (isPara(tag, cls)) block = "p";
        if (block && buf === null) { buf = ""; kind = block; } else block = null;
      }
      stack.push({ tag, skip, block });
    } else {
      // pop to the matching open tag (tolerates unclosed <p>, <li>)
      let i = stack.length - 1;
      while (i >= 0 && stack[i].tag !== tag) i--;
      if (i < 0) continue;
      const closed = stack.splice(i);
      if (closed.some((s) => s.block)) flush();
      else if (buf !== null && !skipping() && /^(div|p|li|h\d)$/.test(tag)) buf += " ";
    }
  }
  flush();
  return blocks;
}

// Blank line between blocks, but bullet points of one list stay together
const joinBlocks = (blocks) => blocks.map((b, i) => (i && b.startsWith("- ") && blocks[i - 1].startsWith("- ") ? "\n" : i ? "\n\n" : "") + b).join("");
const words = (blocks) => blocks.join(" ").split(/\s+/).length;

/**
 * MDPI paper page → { markdown, words, partial } or null.
 * Papers up to maxWords are copied in full; longer ones keep only the Introduction and Conclusions.
 */
export function mdpiFullText(html, { maxWords = 6000 } = {}) {
  const start = html.search(/<section id="sec1-/);
  if (start < 0) return null;
  // Body ends where the back matter starts: plain <h2> (Author Contributions, Funding, References…)
  const rest = html.slice(start);
  const endRel = rest.search(/<h2>\s*(Author Contributions|Funding|Institutional Review|Informed Consent|Data Availability|Acknowledg|Conflicts? of Interest|Abbreviations|Appendix|References|Notes)/i);
  const body = endRel > 0 ? rest.slice(0, endRel) : rest.slice(0, 400000);
  const isPara = (tag, cls) => tag === "div" && /\bhtml-p\b/.test(cls);
  const blocks = toBlocks(body, isPara);
  if (words(blocks) < 300) return null; // extraction failed or only an abstract
  let out = blocks, partial = false;
  if (words(blocks) > maxWords) {
    // Keep the top-level sections (## headings) named Introduction or Conclusion(s)
    const keep = [];
    let on = false;
    for (const b of blocks) {
      if (b.startsWith("## ")) on = /^## (introduction|conclusions?|concluding remarks|summary)\b/i.test(b);
      if (on) keep.push(b);
    }
    // Fallback: first ~1200 words
    out = keep.length && words(keep) > 150 ? keep : blocks.slice(0, Math.max(5, blocks.findIndex((_, i) => words(blocks.slice(0, i)) > 1200)));
    partial = true;
  }
  return { markdown: joinBlocks(out), words: words(out), partial };
}

/** NIST news page → { markdown, words, partial:false } or null. */
export function nistFullText(html) {
  const start = html.indexOf('<div class="text-with-summary">');
  if (start < 0) return null;
  let seg = html.slice(start, start + 200000);
  const end = seg.search(/Media Contact|<footer|class="nist-tags|class="nist-related/);
  if (end > 0) seg = seg.slice(0, end);
  const blocks = toBlocks(seg, (tag) => tag === "p");
  if (words(blocks) < 120) return null;
  return { markdown: joinBlocks(blocks), words: words(blocks), partial: false };
}
