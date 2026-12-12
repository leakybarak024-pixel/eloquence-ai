import type { Config } from "../../server/config";

export type Embedder = { model: string; embed(texts: string[], signal?: AbortSignal): Promise<number[][]> };

/** OpenAI-compatible /v1/embeddings client. Returns null when embeddings are not configured (keyword search only). */
export function createEmbedder(c: Pick<Config, "EMBEDDING_API_KEY" | "EMBEDDING_MODEL" | "EMBEDDING_BASE_URL" | "EMBEDDING_DIMENSIONS">): Embedder | null {
  if (!c.EMBEDDING_API_KEY || !c.EMBEDDING_MODEL) return null;
  const base = c.EMBEDDING_BASE_URL.replace(/\/(v1\/?)?$/, "");
  return {
    model: c.EMBEDDING_MODEL,
    async embed(texts, signal) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 64) {
        const batch = texts.slice(i, i + 64).map((t) => t.slice(0, 8000));
        const res = await fetch(`${base}/v1/embeddings`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${c.EMBEDDING_API_KEY}` },
          body: JSON.stringify({ model: c.EMBEDDING_MODEL, input: batch, ...(c.EMBEDDING_DIMENSIONS ? { dimensions: c.EMBEDDING_DIMENSIONS } : {}) }),
          signal: signal ?? AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`embedding provider returned ${res.status}`);
        const json = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
        if (!json.data || json.data.length !== batch.length) throw new Error("embedding provider returned an unexpected shape");
        out.push(...json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding));
      }
      return out;
    },
  };
}

/** pgvector text literal. Numbers only, so it cannot carry SQL. */
export const vectorLiteral = (v: number[]) => {
  if (!v.length || v.some((n) => !Number.isFinite(n))) throw new Error("invalid embedding");
  return `[${v.join(",")}]`;
};

/** Reciprocal-rank fusion of ranked id lists: robust way to merge keyword and vector results without calibrating scores. */
export function fuse(lists: number[][], k = 60): number[] {
  const score = new Map<number, number>();
  for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}
