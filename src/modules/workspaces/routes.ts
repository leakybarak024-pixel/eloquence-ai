import { z } from "zod";
import { AppError, body, type Router, uuid } from "../../server/http";
import { audit, type Deps, inWorkspace, rateLimit, requireUser } from "../../server/context";
import { newToken, sha256 } from "../identity/crypto";
import { usageSummary } from "../usage/ledger";

export function workspaceRoutes(router: Router, deps: Deps) {
  const base = "/api/v1/workspaces";

  router.post(base, async (ctx) => {
    const user = await requireUser(deps, ctx);
    const { name } = await body(ctx, z.object({ name: z.string().trim().min(1).max(80) }));
    await rateLimit(deps.db, `workspace:${user.id}`, 5, 86400);
    // Each account may own only a few workspaces: every one carries its own free allowance.
    return deps.db.tx({ userId: user.id }, async (q) => {
      const owned = await q.query("SELECT count(*)::int AS n FROM workspace_memberships WHERE user_id = $1 AND role = 'owner'", [user.id]);
      if (owned.rows[0]!.n >= 3) throw new AppError(403, "workspace_limit", "You can own up to 3 workspaces");
      const { rows } = await q.query("SELECT create_workspace($1) AS id", [name]);
      await audit(q, user.id, "workspace.created", rows[0]!.id);
      return { id: rows[0]!.id };
    });
  });

  router.patch(`${base}/:ws`, (ctx) =>
    inWorkspace(deps, ctx, "admin", async (q, { user, workspaceId }) => {
      const { name } = await body(ctx, z.object({ name: z.string().trim().min(1).max(80) }));
      await q.query("UPDATE workspaces SET name = $2 WHERE id = $1", [workspaceId, name]);
      await audit(q, user.id, "workspace.renamed", workspaceId);
      return { ok: true };
    }),
  );

  router.get(`${base}/:ws/usage`, (ctx) => inWorkspace(deps, ctx, "viewer", (q, s) => usageSummary(q, s.workspaceId)));

  router.get(`${base}/:ws/members`, (ctx) =>
    inWorkspace(deps, ctx, "viewer", async (q, { workspaceId }) => ({
      members: (
        await q.query(
          `SELECT u.id, u.name, u.email, m.role FROM workspace_memberships m JOIN users u ON u.id = m.user_id
            WHERE m.workspace_id = $1 ORDER BY m.created_at`,
          [workspaceId],
        )
      ).rows,
    })),
  );

  router.post(`${base}/:ws/invitations`, async (ctx) => {
    const input = await body(ctx, z.object({ email: z.string().trim().toLowerCase().email(), role: z.enum(["admin", "editor", "viewer"]) }));
    const token = newToken();
    const workspace = await inWorkspace(deps, ctx, "admin", async (q, { user, workspaceId, role }) => {
      if (input.role === "admin" && role !== "owner") throw new AppError(403, "forbidden", "Only an owner can invite admins");
      await rateLimit(deps.db, `invite:${workspaceId}`, 20, 86400);
      await q.query(
        `INSERT INTO invitations (workspace_id, email, role, token_hash, expires_at) VALUES ($1,$2,$3,$4, now() + interval '7 days')
         ON CONFLICT (workspace_id, email) DO UPDATE SET role = $3, token_hash = $4, expires_at = now() + interval '7 days', accepted_at = NULL`,
        [workspaceId, input.email, input.role, sha256(token)],
      );
      await audit(q, user.id, "member.invited", workspaceId, input.email);
      return (await q.query("SELECT name FROM workspaces WHERE id = $1", [workspaceId])).rows[0]!.name as string;
    });
    await deps.mail({
      to: input.email,
      subject: "You are invited to an Eloquence workspace",
      text: `Join "${workspace}". Sign up or sign in with this email address, then open:\n${deps.config.APP_URL}/#/invite/${token}`,
    });
    return { ok: true };
  });

  router.post("/api/v1/invitations/accept", async (ctx) => {
    const user = await requireUser(deps, ctx);
    const { token } = await body(ctx, z.object({ token: z.string().max(100) }));
    return deps.db.tx({ userId: user.id }, async (q) => {
      let id: string | null;
      try {
        id = (await q.query("SELECT accept_invitation($1) AS id", [sha256(token)])).rows[0]!.id;
      } catch (error) {
        if ((error as Error).message.includes("seat_limit")) throw new AppError(402, "seat_limit", "This workspace has no free seats");
        throw error;
      }
      if (!id) throw new AppError(400, "invalid_invitation", "This invitation is invalid, expired or for another email address");
      await audit(q, user.id, "member.joined", id);
      return { workspaceId: id };
    });
  });

  router.patch(`${base}/:ws/members/:user`, (ctx) =>
    inWorkspace(deps, ctx, "owner", async (q, { user, workspaceId }) => {
      const { role } = await body(ctx, z.object({ role: z.enum(["owner", "admin", "editor", "viewer"]) }));
      const target = uuid(ctx.params.user);
      // Blocking self-changes guarantees at least one owner always remains.
      if (target === user.id) throw new AppError(409, "own_role", "Another owner has to change your role");
      const result = await q.query("UPDATE workspace_memberships SET role = $3 WHERE workspace_id = $1 AND user_id = $2", [workspaceId, target, role]);
      if (!result.rowCount) throw new AppError(404, "not_found", "Not found");
      await audit(q, user.id, "member.role_changed", workspaceId, `${target}:${role}`);
      return { ok: true };
    }),
  );

  router.delete(`${base}/:ws/members/:user`, (ctx) =>
    inWorkspace(deps, ctx, "owner", async (q, { user, workspaceId }) => {
      const target = uuid(ctx.params.user);
      if (target === user.id) throw new AppError(409, "own_role", "Owners cannot remove themselves");
      const result = await q.query("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [workspaceId, target]);
      if (!result.rowCount) throw new AppError(404, "not_found", "Not found");
      await audit(q, user.id, "member.removed", workspaceId, target);
      return { ok: true };
    }),
  );

  router.get(`${base}/:ws/audit`, (ctx) =>
    inWorkspace(deps, ctx, "admin", async (q, { workspaceId }) => ({
      entries: (
        await q.query(
          `SELECT a.id::text, a.action, a.target, a.created_at AS "createdAt", u.name AS actor FROM audit_logs a
             LEFT JOIN users u ON u.id = a.actor_id WHERE a.workspace_id = $1 ORDER BY a.id DESC LIMIT 100`,
          [workspaceId],
        )
      ).rows,
    })),
  );
}
