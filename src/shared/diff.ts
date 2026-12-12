export type Chunk = { type: "same"; text: string } | { type: "change"; before: string; after: string };

/** Word-level diff (LCS) grouped into changes that can each be accepted or rejected. */
export function diffWords(before: string, after: string): Chunk[] {
  const a = before.match(/\s+|[^\s]+/g) ?? [];
  const b = after.match(/\s+|[^\s]+/g) ?? [];
  if (a.length * b.length > 16_000_000) return [{ type: "change", before, after }];
  const w = b.length + 1;
  const table = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1]! + 1 : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);

  const chunks: Chunk[] = [];
  let removed = "", added = "", same = "";
  const flushChange = () => {
    if (removed || added) chunks.push({ type: "change", before: removed, after: added });
    removed = added = "";
  };
  const flushSame = () => {
    if (same) chunks.push({ type: "same", text: same });
    same = "";
  };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      // A lone space between two changes belongs to the change, so phrases stay together.
      if ((removed || added) && /^\s+$/.test(a[i]!) && !(a[i + 1] !== undefined && a[i + 1] === b[j + 1])) {
        removed += a[i]; added += b[j];
      } else {
        flushChange();
        same += a[i];
      }
      i++; j++;
    } else {
      flushSame();
      if (j >= b.length || (i < a.length && table[(i + 1) * w + j]! >= table[i * w + j + 1]!)) removed += a[i++];
      else added += b[j++];
    }
  }
  flushChange();
  flushSame();
  return chunks;
}

export const applyChoices = (chunks: Chunk[], accepted: boolean[]) => {
  let n = 0;
  return chunks.map((c) => (c.type === "same" ? c.text : accepted[n++] ? c.after : c.before)).join("");
};
