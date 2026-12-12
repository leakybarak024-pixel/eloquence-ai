import type { Queryable } from "../server/db";

export type Job = {
  id: string; kind: string; workspaceId: string | null; actorId: string | null;
  payload: any; attempts: number; maxAttempts: number; cancelRequested: boolean;
};

/** Exponential backoff with full jitter: 2s, 4s, 8s ... capped at 15 minutes. */
export function backoffMs(attempt: number, random = Math.random) {
  const ceiling = Math.min(15 * 60_000, 1000 * 2 ** attempt);
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}

/** Thrown by a handler for failures that retrying cannot fix (bad input, no permission). */
export class PermanentError extends Error {}
/** Thrown by a handler at a checkpoint when the job was cancelled. */
export class Cancelled extends Error {}

export async function enqueue(
  q: Queryable,
  job: { kind: string; workspaceId?: string; actorId?: string; payload?: object; idempotencyKey?: string; maxAttempts?: number; runAfterSeconds?: number },
) {
  // DO NOTHING (not DO UPDATE) so the web role, which may not update these columns, can enqueue too.
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO background_jobs (kind, workspace_id, actor_id, payload, idempotency_key, max_attempts, run_after)
     VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [job.kind, job.workspaceId ?? null, job.actorId ?? null, JSON.stringify(job.payload ?? {}), job.idempotencyKey ?? null, job.maxAttempts ?? 5, job.runAfterSeconds ?? 0],
  );
  if (rows[0]) return rows[0].id;
  return (await q.query<{ id: string }>("SELECT id FROM background_jobs WHERE idempotency_key = $1", [job.idempotencyKey])).rows[0]!.id;
}

/** Jobs whose lease expired after the last allowed attempt are dead-lettered rather than retried forever. */
export async function reapExpired(q: Queryable) {
  await q.query(
    `UPDATE background_jobs SET status = 'dead', last_error = coalesce(last_error, 'lease expired after final attempt'), finished_at = now(), locked_by = NULL
      WHERE status = 'running' AND locked_until < now() AND attempts >= max_attempts`,
  );
}

/** Claims one runnable job. SKIP LOCKED lets many workers poll without blocking each other. */
export async function claim(q: Queryable, workerId: string, leaseSeconds = 120): Promise<Job | null> {
  const { rows } = await q.query(
    `UPDATE background_jobs j SET status = 'running', attempts = attempts + 1, locked_by = $1, locked_until = now() + make_interval(secs => $2)
      WHERE j.id = (
        SELECT id FROM background_jobs
         WHERE (status = 'queued' AND run_after <= now()) OR (status = 'running' AND locked_until < now() AND attempts < max_attempts)
         ORDER BY run_after FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING j.id, j.kind, j.workspace_id AS "workspaceId", j.actor_id AS "actorId", j.payload, j.attempts, j.max_attempts AS "maxAttempts", j.cancel_requested AS "cancelRequested"`,
    [workerId, leaseSeconds],
  );
  return (rows[0] as Job | undefined) ?? null;
}

export const heartbeat = (q: Queryable, id: string, workerId: string, leaseSeconds = 120) =>
  q.query(
    `UPDATE background_jobs SET locked_until = now() + make_interval(secs => $3) WHERE id = $1 AND locked_by = $2 AND status = 'running' RETURNING cancel_requested`,
    [id, workerId, leaseSeconds],
  );

export const succeed = (q: Queryable, id: string, workerId: string) =>
  q.query("UPDATE background_jobs SET status = 'succeeded', finished_at = now(), locked_by = NULL, last_error = NULL WHERE id = $1 AND locked_by = $2", [id, workerId]);

export async function fail(q: Queryable, job: Job, workerId: string, error: Error) {
  const permanent = error instanceof PermanentError;
  const exhausted = permanent || job.attempts >= job.maxAttempts;
  const message = error.message.slice(0, 500);
  if (exhausted) {
    await q.query("UPDATE background_jobs SET status = 'dead', finished_at = now(), locked_by = NULL, last_error = $3 WHERE id = $1 AND locked_by = $2", [job.id, workerId, message]);
  } else {
    await q.query(
      `UPDATE background_jobs SET status = 'queued', locked_by = NULL, last_error = $3, run_after = now() + make_interval(secs => $4) WHERE id = $1 AND locked_by = $2`,
      [job.id, workerId, message, backoffMs(job.attempts) / 1000],
    );
  }
  return exhausted ? "dead" : "retry";
}

export const markCancelled = (q: Queryable, id: string, workerId: string) =>
  q.query("UPDATE background_jobs SET status = 'cancelled', finished_at = now(), locked_by = NULL WHERE id = $1 AND locked_by = $2", [id, workerId]);

/** Releases AI reservations left behind by a server that died mid-generation, so they do not stay counted until month end. */
export async function releaseStaleReservations(q: Queryable, olderThanMinutes = 10) {
  const released = await q.query(
    `INSERT INTO usage_ledger (workspace_id, user_id, tokens, reason, idempotency_key)
     SELECT r.workspace_id, r.user_id, -r.tokens, 'settle', replace(r.idempotency_key, ':reserve', ':settle')
       FROM usage_ledger r
      WHERE r.reason = 'reserve' AND r.created_at < now() - make_interval(mins => $1)
        AND NOT EXISTS (SELECT 1 FROM usage_ledger s WHERE s.idempotency_key = replace(r.idempotency_key, ':reserve', ':settle'))
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING idempotency_key`,
    [olderThanMinutes],
  );
  await q.query(
    `UPDATE ai_runs SET status = 'failed', error_code = 'abandoned' WHERE status = 'running' AND created_at < now() - make_interval(mins => $1)`,
    [olderThanMinutes],
  );
  return released.rowCount ?? 0;
}
