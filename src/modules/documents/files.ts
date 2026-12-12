import { inflateRawSync } from "node:zlib";

export type Kind = "pdf" | "docx" | "txt" | "md";
const EXT: Record<string, Kind> = { pdf: "pdf", docx: "docx", txt: "txt", md: "md", markdown: "md" };

/** File type from signature and name together. Returns null unless they agree and the content is plausible. */
export function sniff(buf: Buffer, filename: string): Kind | null {
  const kind = EXT[filename.split(".").pop()?.toLowerCase() ?? ""];
  if (!kind || buf.length === 0) return null;
  const head = buf.subarray(0, 8).toString("latin1");
  const isPdf = head.startsWith("%PDF-");
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 3 && buf[3] === 4;
  if (kind === "pdf") return isPdf ? "pdf" : null;
  if (kind === "docx") return isZip ? "docx" : null;
  if (isPdf || isZip || head.startsWith("MZ") || head.startsWith("\x7fELF")) return null;
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return null;
  try { new TextDecoder("utf-8", { fatal: true }).decode(sample.subarray(0, sample.length - 3)); } catch { return null; }
  return kind;
}

/** Reads one entry from a ZIP held in memory, with hard limits against decompression bombs. */
export function zipEntry(buf: Buffer, wanted: string, maxBytes = 20_000_000, maxEntries = 2000): Buffer | null {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a valid zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  if (count > maxEntries) throw new Error("archive has too many entries");
  let p = buf.readUInt32LE(eocd + 16);
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip directory");
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    total += usize;
    if (total > maxBytes * 5) throw new Error("archive expands too much");
    if (name === wanted) {
      if (usize > maxBytes) throw new Error("entry too large");
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      const out = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: maxBytes }) : null;
      if (!out) throw new Error("unsupported compression");
      return out;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e]!);

export function docxText(buf: Buffer): string {
  const xml = zipEntry(buf, "word/document.xml");
  if (!xml) throw new Error("document.xml not found");
  return xml.toString("utf8")
    .replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n\n")
    .replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g, (_m, t: string) => decode(t))
    .replace(/<[^>]+>/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Turns a natural-language question into an OR query of its meaningful words (safe for to_tsquery). */
export function searchTerms(question: string, max = 12): string {
  const stop = new Set("the a an and or of to in on for with by at from is are was were be been what which who whom how why when where does did do this that these those it as its about into than then there their".split(" "));
  const words = [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2 && !stop.has(w)))];
  return words.slice(0, max).join(" | ");
}
