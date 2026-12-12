import type { Queryable } from "../../server/db";
import { AppError } from "../../server/http";

const PERIOD = "created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'";

export async function usageSummary(q: Queryable, workspaceId: string) {
  const { rows } = await q.query(
    `SELECT p.name AS plan, p.monthly_tokens::float8 AS limit,
            coalesce((SELECT sum(tokens) FROM usage_ledger WHERE workspace_id = w.id AND ${PERIOD}), 0)::float8 AS used
       FROM workspaces w JOIN plans p ON p.id = w.plan_id WHERE w.id = $1`,
    [workspaceId],
  );
  return rows[0] as { plan: string; limit: number; used: number };
}

/** Debits an upper-bound estimate before the provider call. The lock stops concurrent requests overspending. */
export async function reserve(q: Queryable, workspaceId: string, userId: string, runId: string, tokens: number) {
  await q.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [workspaceId]);
  const { used, limit } = await usageSummary(q, workspaceId);
  if (used + tokens > limit) throw new AppError(402, "quota_exceeded", "This workspace has used its AI allowance for the month");
  await q.query("INSERT INTO usage_ledger (workspace_id, user_id, tokens, reason, idempotency_key) VALUES ($1,$2,$3,'reserve',$4)", [
    workspaceId, userId, tokens, `${runId}:reserve`,
  ]);
}

/** Compensating entry that brings the net debit to what was actually used. Safe to repeat. */
export async function settle(q: Queryable, workspaceId: string, userId: string, runId: string, reserved: number, actual: number) {
  await q.query(
    `INSERT INTO usage_ledger (workspace_id, user_id, tokens, reason, idempotency_key) VALUES ($1,$2,$3,'settle',$4)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [workspaceId, userId, actual - reserved, `${runId}:settle`],
  );
}
