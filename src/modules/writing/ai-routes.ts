import { randomUUID } from "node:crypto";
import { body, AppError, type Router } from "../../server/http";
import { type Deps, inWorkspace, rateLimit, requireUser } from "../../server/context";
import { buildPrompt, generateInput, PROMPT_VERSION } from "../ai/prompts";
import { type Gateway, ProviderError } from "../ai/gateway";
import { reserve, settle } from "../usage/ledger";
import { checkPreservation } from "../../shared/semantic";
import { EDIT_ACTIONS } from "../ai/prompts";

const TIMEOUT_MS = 120_000;
const FAST = new Set(["proofread", "shorten", "headline", "define"]);

export function aiRoutes(router: Router, deps: Deps, gateway: Gateway) {
  router.post("/api/v1/workspaces/:ws/writing/generate", async (ctx) => {
    if (!deps.config.AI_API_KEY) throw new AppError(503, "ai_not_configured", "No AI provider is configured on this server");
    const user = await requireUser(deps, ctx);
    if (!user.verified) throw new AppError(403, "email_unverified", "Verify your email address to use AI tools");
    const input = await body(ctx, generateInput);
    await rateLimit(deps.db, `ai:${user.id}`, 20, 60);

    const prefs = (await deps.db.query("SELECT preferences FROM users WHERE id = $1", [user.id])).rows[0]!.preferences;
    const tier = FAST.has(input.action) ? "fast" : "standard";
    const prompts = Array.from({ length: input.variants }, (_, i) => buildPrompt(input, prefs, i));
    const runs = prompts.map((p) => {
      // UTF-8 bytes are a safe upper bound on token count, so the reservation cannot under-estimate.
      const inputBound = Buffer.byteLength(p.system + p.prompt) + 50;
      const maxTokens = Math.min(8000, Math.max(1500, Math.ceil(input.text.length / 2)));
      return { ...p, id: randomUUID(), maxTokens, reserved: inputBound + maxTokens };
    });

    // All variants are authorised and reserved atomically before anything is sent to the provider.
    let workspaceId = "";
    await inWorkspace(deps, ctx, "editor", async (q, scope) => {
      workspaceId = scope.workspaceId;
      for (const run of runs) {
        await reserve(q, workspaceId, user.id, run.id, run.reserved);
        await q.query(
          "INSERT INTO ai_runs (id, workspace_id, user_id, action, provider, model, prompt_version) VALUES ($1,$2,$3,$4,$5,$6,$7)",
          [run.id, workspaceId, user.id, input.action, gateway.provider, gateway.modelFor(tier), PROMPT_VERSION],
        );
      }
    });

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    ctx.res.on("close", () => abort.abort());
    ctx.res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
    const send = (event: object) => !ctx.res.writableEnded && !ctx.res.destroyed && ctx.res.write(JSON.stringify(event) + "\n");

    try {
      for (const [variant, run] of runs.entries()) {
        const started = Date.now();
        let output = "";
        let status = "succeeded";
        let errorCode: string | null = null;
        let usage = { inputTokens: 0, outputTokens: 0 };
        try {
          abort.signal.throwIfAborted();
          const result = await gateway.stream({ system: run.system, prompt: run.prompt, maxTokens: run.maxTokens, tier, signal: abort.signal }, (text) => {
            output += text;
            send({ type: "delta", variant, text });
          });
          usage = result;
          const flags = input.action in EDIT_ACTIONS ? checkPreservation(input.text, output, input.action) : [];
          send({ type: "done", variant, flags, truncated: result.truncated });
        } catch (error) {
          status = abort.signal.aborted ? "cancelled" : "failed";
          errorCode = error instanceof ProviderError ? error.code : status;
          // Output already produced is billable; a call that produced nothing is not charged.
          if (output) usage = { inputTokens: Buffer.byteLength(run.system + run.prompt) >> 2, outputTokens: Buffer.byteLength(output) >> 2 };
          if (!(error instanceof ProviderError) && !abort.signal.aborted) console.error("generation_failed", (error as Error).message);
          send({ type: "error", variant, code: errorCode, message: error instanceof ProviderError ? error.message : "Generation did not finish" });
        }
        await deps.db.tx({ userId: user.id, workspaceId }, async (q) => {
          await settle(q, workspaceId, user.id, run.id, run.reserved, usage.inputTokens + usage.outputTokens);
          await q.query("UPDATE ai_runs SET status=$2, input_tokens=$3, output_tokens=$4, latency_ms=$5, error_code=$6 WHERE id=$1", [
            run.id, status, usage.inputTokens, usage.outputTokens, Date.now() - started, errorCode,
          ]);
        });
      }
    } finally {
      clearTimeout(timer);
      ctx.res.end();
    }
  });
}
