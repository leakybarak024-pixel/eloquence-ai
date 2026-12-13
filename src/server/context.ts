import type { Config } from "./config";
import type { Db, Queryable } from "./db";
import { AppError, type Ctx, uuid } from "./http";
import type { Mailer } from "../infrastructure/email";
import type { BillingProvider } from "../modules/billing/paystack";
import { clerkSession, localUser } from "../modules/identity/clerk";

/** `authenticate` exists only so tests can stand in for Clerk. Production never sets it. */
export type Deps = {
  config: Config;
  db: Db;
  mail: Mailer;
  billing?: BillingProvider;
  authenticate?: (ctx: Ctx) => Promise<{ userId: string; sessionId: string } | null>;
};
export type Role = "owner" | "admin" | "editor" | "viewer";
export type User = { id: string; email: string; name: string; verified: boolean; sessionId: string; clerkUserId?: string };

export const COOKIE = "eloquence_session";

export function readCookie(ctx: Ctx, name: string) {
  for (const part of (ctx.req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

export async function requireUser(deps: Deps, ctx: Ctx): Promise<User> {
  if (deps.authenticate && deps.config.NODE_ENV === "production") throw new Error("Test authentication must never run in production");
  const session = deps.authenticate
    ? await deps.authenticate(ctx)
    : await clerkSession(deps.config, ctx).catch((e) => {
        console.error("clerk_auth_failed", e.message);
        return null;
      });
  if (session) return localUser(deps, session.userId, session.sessionId);
  throw new AppError(401, "unauthenticated", "Please sign in");
}

const RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };

/** Authorises the signed-in user for the workspace in the URL, then runs fn inside its tenant context. */
export async function inWorkspace<T>(
  deps: Deps,
  ctx: Ctx,
  minimum: Role,
  fn: (q: Queryable, scope: { user: User; workspaceId: string; role: Role }) => Promise<T>,
): Promise<T> {
  const user = await requireUser(deps, ctx);
  const workspaceId = uuid(ctx.params.ws);
  return deps.db.tx({ userId: user.id, workspaceId }, async (q) => {
    const { rows } = await q.query<{ role: Role }>(
      "SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
      [workspaceId, user.id],
    );
    const role = rows[0]?.role;
    // 404 rather than 403 so outsiders cannot probe for workspace ids.
    if (!role) throw new AppError(404, "not_found", "Not found");
    if (RANK[role] < RANK[minimum]) throw new AppError(403, "forbidden", "Your role does not allow this");
    return fn(q, { user, workspaceId, role });
  });
}

export const audit = (q: Queryable, actorId: string, action: string, workspaceId: string | null = null, target = "") =>
  q.query("INSERT INTO audit_logs (actor_id, action, workspace_id, target) VALUES ($1,$2,$3,$4)", [actorId, action, workspaceId, target]);

export async function rateLimit(db: Db, key: string, max: number, windowSeconds: number) {
  const { rows } = await db.query<{ hits: number }>(
    `INSERT INTO rate_limits (key, window_start)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2))
     ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + 1 RETURNING hits`,
    [key, windowSeconds],
  );
  if (rows[0]!.hits > max) throw new AppError(429, "rate_limited", "Too many attempts. Please wait and try again.");
}

export async function requirePlatformAdmin(deps: Deps, ctx: Ctx): Promise<User> {
  const user = await requireUser(deps, ctx);
  const { rows } = await deps.db.query("SELECT 1 FROM platform_admins WHERE user_id = $1", [user.id]);
  // 404, not 403: the admin surface should not be discoverable.
  if (!rows[0]) throw new AppError(404, "not_found", "Not found");
  return user;
}