import { randomUUID } from "node:crypto";
import type { Db } from "../../server/db";
import type { Gateway } from "./gateway";
import { reserve, settle } from "../usage/ledger";

/**
 * One metered model call for non-streaming callers (research, Q&A). Reserves an upper bound under the workspace lock,
 * calls the provider, then settles to actual usage. Works with either the app role (RLS) or the worker role.
 */
export async function runModel(
  db: Db, gateway: Gateway,
  o: { workspaceId: string; userId: string; action: string; promptVersion: string; system: string; prompt: string; maxTokens: number; tier?: "fast" | "standard"; signal?: AbortSignal },
): Promise<{ text: string; truncated: boolean }> {
  const tier = o.tier ?? "standard";
  const id = randomUUID();
  const reserved = Buffer.byteLength(o.system + o.prompt) + 50 + o.maxTokens;
  await db.tx({ userId: o.userId, workspaceId: o.workspaceId }, async (q) => {
    await reserve(q, o.workspaceId, o.userId, id, reserved);
    await q.query("INSERT INTO ai_runs (id, workspace_id, user_id, action, provider, model, prompt_version) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, o.workspaceId, o.userId, o.action, gateway.provider, gateway.modelFor(tier), o.promptVersion]);
  });
  const started = Date.now();
  let text = "", status = "succeeded", code: string | null = null, truncated = false;
  let used = { inputTokens: 0, outputTokens: 0 };
  try {
    const r = await gateway.stream({ system: o.system, prompt: o.prompt, maxTokens: o.maxTokens, tier, signal: o.signal ?? AbortSignal.timeout(120_000) }, (t) => (text += t));
    used = r; truncated = r.truncated;
  } catch (error) {
    status = "failed"; code = (error as any).code ?? "failed";
    if (text) used = { inputTokens: Buffer.byteLength(o.system + o.prompt) >> 2, outputTokens: Buffer.byteLength(text) >> 2 };
    throw error;
  } finally {
    await db.tx({ userId: o.userId, workspaceId: o.workspaceId }, async (q) => {
      await settle(q, o.workspaceId, o.userId, id, reserved, used.inputTokens + used.outputTokens);
      await q.query("UPDATE ai_runs SET status=$2, input_tokens=$3, output_tokens=$4, latency_ms=$5, error_code=$6 WHERE id=$1",
        [id, status, used.inputTokens, used.outputTokens, Date.now() - started, code]);
    }).catch((e: Error) => console.error("settle_failed", e.message));
  }
  return { text, truncated };
}

/** Pulls the first JSON object out of a model reply (models sometimes wrap it in prose or fences). */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model did not return JSON");
  return JSON.parse(text.slice(start, end + 1));
}
