import { emit } from "../../server/outbox";
import { z } from "zod";
import { AppError, body, type Router, uuid } from "../../server/http";
import { audit, type Deps, inWorkspace, rateLimit } from "../../server/context";
import { enqueue } from "../../workers/jobs";
import { usageSummary } from "../usage/ledger";

const COLUMNS = `id, question, scope, status, stage, plan, limitations, error, created_at AS "createdAt", finished_at AS "finishedAt"`;

export function researchRoutes(router: Router, deps: Deps) {
  const base = "/api/v1/workspaces/:ws/research";

  router.post(base, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId }) => {
      if (!user.verified) throw new AppError(403, "email_unverified", "Verify your email address to use research");
      if (!deps.config.AI_API_KEY || deps.config.SEARCH_PROVIDER === "none") throw new AppError(503, "research_not_configured", "Research needs an AI provider and a search provider on this server");
      const input = await body(ctx, z.object({
        question: z.string().trim().min(5).max(2000),
        domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).max(10).default([]),
      }));
      await rateLimit(deps.db, `research:${user.id}`, 10, 3600);
      const open = (await q.query("SELECT count(*)::int AS n FROM research_jobs WHERE workspace_id = $1 AND status IN ('queued','running')", [workspaceId])).rows[0]!.n;
      if (open >= 2) throw new AppError(429, "too_many_jobs", "Two research runs are already in progress in this workspace");
      const usage = await usageSummary(q, workspaceId);
      if (usage.used >= usage.limit) throw new AppError(402, "quota_exceeded", "This workspace has used its AI allowance for the month");
      const { rows } = await q.query(`INSERT INTO research_jobs (workspace_id, created_by, question, scope) VALUES ($1,$2,$3,$4) RETURNING ${COLUMNS}`,
        [workspaceId, user.id, input.question, JSON.stringify({ domains: input.domains })]);
      await enqueue(q, { kind: "research.run", workspaceId, actorId: user.id, payload: { researchId: rows[0]!.id }, maxAttempts: 3 });
      await audit(q, user.id, "research.started", workspaceId, rows[0]!.id);
      await emit(q, "research.started", workspaceId, { researchId: rows[0]!.id });
      return rows[0];
    }));

  router.get(base, (ctx) => inWorkspace(deps, ctx, "viewer", async (q) => ({ research: (await q.query(`SELECT ${COLUMNS} FROM research_jobs ORDER BY created_at DESC LIMIT 50`)).rows })));

  router.get(`${base}/:id`, (ctx) =>
    inWorkspace(deps, ctx, "viewer", async (q) => {
      const id = uuid(ctx.params.id);
      const job = (await q.query(`SELECT ${COLUMNS}, report FROM research_jobs WHERE id = $1`, [id])).rows[0];
      if (!job) throw new AppError(404, "not_found", "Research not found");
      const sources = (await q.query(`SELECT n, url, title, publisher, published_at AS "publishedAt", retrieved_at AS "retrievedAt", status, status_detail AS "statusDetail" FROM research_sources WHERE job_id = $1 ORDER BY n`, [id])).rows;
      const claims = (await q.query(`SELECT text, verdict, reason, passage_refs AS "passageRefs" FROM research_claims WHERE job_id = $1`, [id])).rows;
      return { ...job, sources, claims };
    }));

  router.post(`${base}/:id/cancel`, (ctx) =>
    inWorkspace(deps, ctx, "editor", async (q, { user, workspaceId }) => {
      const id = uuid(ctx.params.id);
      const found = (await q.query("SELECT 1 FROM research_jobs WHERE id = $1 AND status IN ('queued','running')", [id])).rows[0];
      if (!found) throw new AppError(404, "not_found", "No running research with that id");
      // The worker notices at its next checkpoint and records the terminal state.
      await q.query("UPDATE background_jobs SET cancel_requested = true WHERE kind = 'research.run' AND workspace_id = $1 AND payload->>'researchId' = $2", [workspaceId, id]);
      await audit(q, user.id, "research.cancel_requested", workspaceId, id);
      return { ok: true };
    }));
}
