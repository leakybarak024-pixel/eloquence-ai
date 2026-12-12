import { AppError, type Router, uuid } from "../../server/http";
import { type Deps, rateLimit, requirePlatformAdmin } from "../../server/context";

const STATUSES = ["queued", "running", "dead", "failed", "succeeded", "cancelled"];

/**
 * Operator API. Platform admins are rows in platform_admins, inserted by hand as the database owner:
 *   INSERT INTO platform_admins (user_id) SELECT id FROM users WHERE lower(email) = 'you@example.com';
 * Reads go through SQL functions that re-check admin status and return no customer content. Every call is audited.
 * Suspending users and refunds are not built.
 */
export function adminRoutes(router: Router, deps: Deps) {
  const base = "/api/v1/admin";
  const admin = (action: string, run: (ctx: any, q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }) => Promise<unknown>) => async (ctx: any) => {
    const user = await requirePlatformAdmin(deps, ctx);
    await rateLimit(deps.db, `admin:${user.id}`, 120, 60);
    return deps.db.tx({ userId: user.id }, async (q) => {
      await q.query("INSERT INTO audit_logs (actor_id, action, target) VALUES ($1,$2,$3)", [user.id, `admin.${action}`, ctx.url.pathname.slice(0, 200)]);
      return run(ctx, q);
    });
  };

  router.get(`${base}/summary`, admin("summary", async (_c, q) => (await q.query("SELECT * FROM admin_summary()")).rows[0]));
  router.get(`${base}/jobs`, admin("jobs", async (ctx, q) => {
    const status = ctx.url.searchParams.get("status") ?? "dead";
    if (!STATUSES.includes(status)) throw new AppError(422, "validation_failed", "status: not recognised");
    return { jobs: (await q.query("SELECT * FROM admin_jobs($1)", [status])).rows };
  }));
  router.get(`${base}/workspaces`, admin("workspaces", async (_c, q) => ({ workspaces: (await q.query("SELECT * FROM admin_workspaces()")).rows })));
  router.get(`${base}/webhooks`, admin("webhooks", async (_c, q) => ({ webhooks: (await q.query("SELECT * FROM admin_webhooks()")).rows })));
  router.get(`${base}/audit`, admin("audit", async (_c, q) => ({ audit: (await q.query("SELECT * FROM admin_audit()")).rows })));
  router.post(`${base}/jobs/:id/replay`, admin("job_replay", async (ctx, q) => {
    const ok = (await q.query("SELECT admin_replay_job($1) AS ok", [uuid(ctx.params.id)])).rows[0]!.ok;
    if (!ok) throw new AppError(404, "not_found", "No dead job with that id");
    return { ok: true };
  }));
}
