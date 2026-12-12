/** Normalises a URL so the same page is not stored twice: lowercase host, no fragment, no tracking params, no default port. */
export function canonicalUrl(raw: string): string {
  const u = new URL(raw);
  u.hash = "";
  u.hostname = u.hostname.toLowerCase();
  for (const key of [...u.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$|mc_(cid|eid)$|ref$)/i.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  let s = u.toString();
  if (u.pathname !== "/" && s.endsWith("/") && !u.search) s = s.slice(0, -1);
  return s;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const decodeEntities = (s: string) =>
  s.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1]!.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENTITIES[e.toLowerCase()] ?? m));

export function htmlToText(html: string): { title: string; text: string; publishedAt: string | null } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  const meta = /<meta[^>]+(?:property|name)=["'](?:article:published_time|date|pubdate)["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1] ?? null;
  const published = meta && !Number.isNaN(Date.parse(meta)) ? new Date(meta).toISOString() : null;
  const text = decodeEntities(html
    .replace(/<head[\s\S]*?<\/head>/i, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title: decodeEntities(title).replace(/\s+/g, " ").slice(0, 300), text, publishedAt: published };
}

export type Passage = { idx: number; text: string; start: number; end: number };

/** Paragraph-aware chunks with stable offsets into the extracted text. */
export function chunk(text: string, target = 900, min = 120): Passage[] {
  const out: Passage[] = [];
  let start = 0, buf = "", bufStart = 0, pos = 0;
  for (const para of text.split(/\n\n+/)) {
    const at = text.indexOf(para, pos);
    pos = at + para.length;
    if (!buf) bufStart = at;
    buf = buf ? buf + "\n\n" + para : para;
    if (buf.length >= target) {
      out.push({ idx: out.length, text: buf, start: bufStart, end: bufStart + buf.length });
      buf = "";
    }
    start = pos;
  }
  void start;
  if (buf.length >= min || (buf && !out.length)) out.push({ idx: out.length, text: buf, start: bufStart, end: bufStart + buf.length });
  return out;
}
