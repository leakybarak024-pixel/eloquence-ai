import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createDb, type Queryable } from "../server/db";
import { Cancelled, enqueue, claim, fail, heartbeat, markCancelled, reapExpired, releaseStaleReservations, succeed, type Job } from "./jobs";
import { billingHandlers } from "../modules/billing/handlers";
import { researchHandlers } from "../modules/research/handlers";
import { documentHandlers } from "../modules/documents/handlers";
import type { Config } from "../server/config";
import { publishOutbox } from "../server/outbox";

export type JobContext = { db: ReturnType<typeof createDb>; billingDb?: ReturnType<typeof createDb>; config: Config; isCancelled(): boolean };
export type Handler = (job: Job, ctx: JobContext) => Promise<void>;

export function startWorker(db: ReturnType<typeof createDb>, config: Config, handlers: Record<string, Handler>, billingDb?: ReturnType<typeof createDb>) {
  const workerId = `${process.pid}-${randomUUID().slice(0, 8)}`;
  let stopping = false;
  let running = 0;
  const CONCURRENCY = 4;

  async function runOne(job: Job) {
    const handler = handlers[job.kind];
    let cancelled = job.cancelRequested;
    const beat = setInterval(() => {
      heartbeat(db, job.id, workerId).then((r) => { if (r.rows[0]?.cancel_requested) cancelled = true; }).catch(() => {});
    }, 30_000);
    try {
      if (!handler) throw new Error(`no handler for job kind ${job.kind}`);
      await handler(job, { db, billingDb, config, isCancelled: () => cancelled });
      await succeed(db, job.id, workerId);
    } catch (error) {
      if (error instanceof Cancelled) return void (await markCancelled(db, job.id, workerId));
      const outcome = await fail(db, job, workerId, error as Error);
      console.error(JSON.stringify({ level: "error", msg: "job_failed", jobId: job.id, kind: job.kind, attempt: job.attempts, outcome, error: (error as Error).message }));
    } finally {
      clearInterval(beat);
    }
  }

  async function loop() {
    while (!stopping) {
      if (running >= CONCURRENCY) { await new Promise((r) => setTimeout(r, 200)); continue; }
      const job = await claim(db, workerId).catch((e: Error) => (console.error("claim_failed", e.message), null));
      if (!job) { await new Promise((r) => setTimeout(r, 1000)); continue; }
      running++;
      runOne(job).finally(() => running--);
    }
  }

  const maintenance = setInterval(() => {
    Promise.all([reapExpired(db), releaseStaleReservations(db), publishOutbox(db as any, config), enqueue(db, { kind: "billing.reconcile", idempotencyKey: `reconcile:${Math.floor(Date.now() / 3_600_000)}` })]).catch((e: Error) => console.error("maintenance_failed", e.message));
  }, 60_000);

  void loop();
  return async () => {
    stopping = true;
    clearInterval(maintenance);
    for (let i = 0; i < 100 && running > 0; i++) await new Promise((r) => setTimeout(r, 100));
  };
}

// Compare as file URLs so this also works with Windows paths.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadConfig } = await import("../server/config");
  const config = loadConfig();
  const url = process.env.DATABASE_WORKER_URL;
  if (!url) throw new Error("Set DATABASE_WORKER_URL (the eloquence_worker role)");
  const db = createDb(url);
  const billingDb = process.env.DATABASE_BILLING_URL ? createDb(process.env.DATABASE_BILLING_URL) : undefined;
  const stop = startWorker(db, config, { ...billingHandlers, ...researchHandlers, ...documentHandlers }, billingDb);
  console.log("worker started");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop().then(() => db.close()).then(() => process.exit(0)));
}
export type { Queryable };
