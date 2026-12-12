// Deterministic meaning-preservation check. It flags surface changes for human review;
// it cannot prove that two texts mean the same thing.
export type Flag = { kind: "number" | "date" | "name" | "negation" | "uncertainty" | "commitment" | "quote"; change: "removed" | "added"; value: string };

const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";
const PATTERNS: Record<Exclude<Flag["kind"], "name">, RegExp> = {
  number: /(?:\b(?:KES|KSh|USD|EUR|GBP)\s?|[$€£])?\b\d+(?:[.,]\d+)*(?:\s?%|(?:k|m|bn)\b)?/gi,
  date: new RegExp(`\\b(?:${MONTHS}|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|today|tomorrow|yesterday)\\b`, "g"),
  negation: /\b(?:not|no|never|none|nor|neither|without|cannot)\b|\b\w+n['’]t\b/gi,
  uncertainty: /\b(?:may|might|could|possibly|perhaps|probably|likely|unlikely|approximately|about|estimated?|appears?|seems?)\b/gi,
  commitment: /\b(?:will|shall|must|guarantees?|promises?|commits?|agreed?)\b/gi,
  quote: /"[^"\n]{3,}"|“[^”\n]{3,}”/g,
};

const COMMON = new Set("I The A An This That These Those We You He She It They Our Your Their His Her Its If When Please Dear Hi Hello Thanks Thank Regards Best Kind Subject However Also But And Or So As At In On For To From With By Of".split(" "));

function names(text: string) {
  const found: string[] = [];
  const months = new RegExp(`^(?:${MONTHS}|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$`);
  for (const match of text.matchAll(/\b(?:[A-Z][a-z]+(?:[A-Z][a-z]+)*|[A-Z]{2,})\b/g)) {
    const word = match[0];
    const before = text.slice(0, match.index).trimEnd();
    const sentenceStart = before === "" || /[.!?:\n#*-]$/.test(before);
    if (!COMMON.has(word) && !months.test(word) && (!sentenceStart || /^[A-Z]{2,}$/.test(word))) found.push(word);
  }
  return found;
}

const normalise = (kind: Flag["kind"], value: string) => {
  if (kind === "number") return value.toLowerCase().replace(/[\s,]/g, "");
  if (kind === "negation") return "negation"; // "isn't" and "is not" are the same thing
  if (kind === "quote") return value.slice(1, -1);
  return kind === "name" || kind === "date" ? value : value.toLowerCase();
};

export function checkPreservation(original: string, revised: string, action: string): Flag[] {
  const flags: Flag[] = [];
  const kinds: Flag["kind"][] =
    action === "translate" ? ["number"] : ["number", "date", "name", "negation", "uncertainty", "commitment", "quote"];
  for (const kind of kinds) {
    const extract = (t: string) => (kind === "name" ? names(t) : [...t.matchAll(PATTERNS[kind])].map((m) => m[0]));
    const before = extract(original);
    const after = extract(revised);
    const count = (list: string[]) => {
      const map = new Map<string, number>();
      for (const v of list) map.set(normalise(kind, v), (map.get(normalise(kind, v)) ?? 0) + 1);
      return map;
    };
    const a = count(before), b = count(after);
    const report = (list: string[], mine: Map<string, number>, theirs: Map<string, number>, change: Flag["change"]) => {
      for (const [key, n] of mine) {
        const other = theirs.get(key) ?? 0;
        const countMatters = kind === "negation"; // losing one of two "not"s changes meaning
        const present = kind === "name" || kind === "quote" ? (change === "removed" ? revised : original).includes(key) : other > 0;
        if (countMatters ? n > other : !present) flags.push({ kind, change, value: list.find((v) => normalise(kind, v) === key)! });
      }
    };
    // A summary is expected to omit things; only additions are suspicious there.
    if (action !== "summarise") report(before, a, b, "removed");
    report(after, b, a, "added");
  }
  return flags;
}
