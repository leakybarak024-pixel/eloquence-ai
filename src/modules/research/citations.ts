export type ClaimDraft = { text: string; passages: string[] };
export type CheckedClaim = { text: string; verdict: "supported" | "insufficient"; passages: string[]; reason?: string };

const STOP = new Set("the a an and or of to in on for with by at from is are was were be been that this it as its their his her not no".split(" "));
const tokens = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => /\d/.test(t) || (t.length > 2 && !STOP.has(t)));

/** Share of the claim's content words (and every number) that appear in the cited passages. */
export function support(claim: string, passages: string[]): number {
  const have = new Set(passages.flatMap(tokens));
  const want = [...new Set(tokens(claim))];
  if (!want.length) return 0;
  const numbers = want.filter((t) => /\d/.test(t));
  if (numbers.some((n) => !have.has(n))) return 0; // a figure the evidence does not contain cannot be supported
  return want.filter((t) => have.has(t)).length / want.length;
}

/**
 * Rejects fabricated references and weakly supported claims. `known` maps passage ids to their text.
 * This is a lexical screen, not proof of entailment: keep human review and the evaluation suite for support quality.
 */
export function checkClaims(claims: ClaimDraft[], known: Map<string, string>, threshold = 0.45): CheckedClaim[] {
  return claims.map((c) => {
    const real = [...new Set(c.passages)].filter((id) => known.has(id));
    if (!real.length) return { text: c.text, verdict: "insufficient", passages: [], reason: c.passages.length ? "cites a passage that was not retrieved" : "no evidence cited" };
    const score = support(c.text, real.map((id) => known.get(id)!));
    return score >= threshold ? { text: c.text, verdict: "supported", passages: real } : { text: c.text, verdict: "insufficient", passages: real, reason: "cited passages do not contain the claim's content" };
  });
}

/** Replaces [P12] markers with source links; markers that do not resolve are removed and reported. */
export function resolveMarkers(report: string, sourceOf: Map<string, { url: string; n: number }>): { text: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const text = report.replace(/\s?\[(P\d+)\]/g, (_m, id: string) => {
    const s = sourceOf.get(id);
    if (!s) { unresolved.push(id); return ""; }
    return ` [[${s.n}]](${s.url})`;
  });
  return { text, unresolved };
}
