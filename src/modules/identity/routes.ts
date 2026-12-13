
import { z } from "zod";
import { AppError, body } from "../../server/http";
import { audit, type Deps, rateLimit, requireUser } from "../../server/context";
import type { Router } from "../../server/http";
import { clerk } from "./clerk";

const dashboardPreferencesSchema = z.object({
  theme: z.enum(["light", "dark", "system"]).optional(),
  preset: z.enum(["sunset", "arctic", "midnight", "minimal", "aurora"]).optional(),
  accent: z.enum(["coral", "magenta", "violet", "blue", "teal"]).optional(),
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  density: z.enum(["compact", "comfortable", "spacious"]).optional(),
  layout: z.enum(["focus", "balanced", "creative", "research"]).optional(),
  glass: z.number().int().min(35).max(95).optional(),
  blur: z.number().int().min(0).max(30).optional(),
  radius: z.number().int().min(12).max(30).optional(),
  sidebarCollapsed: z.boolean().optional(),
  widgets: z.object({
    overview: z.boolean().optional(),
    recent: z.boolean().optional(),
    activity: z.boolean().optional(),
    usage: z.boolean().optional(),
    team: z.boolean().optional(),
    quickActions: z.boolean().optional(),
  }).optional(),
});

export function identityRoutes(router: Router, deps: Deps) {
  const { db, config } = deps;

  // Public by design: the publishable key is meant to be in the browser.
  router.get("/api/v1/public-config", async () => ({
    clerkPublishableKey: config.CLERK_PUBLISHABLE_KEY,
  }));

  router.get("/api/v1/me", async (ctx) => {
    const user = await requireUser(deps, ctx);
    const profile = await db.query("SELECT preferences FROM users WHERE id = $1", [user.id]);

    const workspaces = await db.tx({ userId: user.id }, (q) =>
      q.query(
        `SELECT w.id, w.name, w.plan_id AS plan, m.role FROM workspaces w
           JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = $1 ORDER BY w.created_at`,
        [user.id],
      ),
    );

    return {
      user: { id: user.id, email: user.email, name: user.name, verified: user.verified },
      preferences: profile.rows[0]!.preferences,
      workspaces: workspaces.rows,
      ai: { configured: Boolean(config.AI_API_KEY) },
      admin: Boolean((await db.query("SELECT 1 FROM platform_admins WHERE user_id = $1", [user.id])).rows[0]),
      features: {
        research: Boolean(config.AI_API_KEY) && config.SEARCH_PROVIDER !== "none",
        uploads: Boolean(config.CLAMD_HOST) || config.ALLOW_UNSCANNED_UPLOADS === "true",
        semanticSearch: Boolean(config.EMBEDDING_API_KEY),
        ocr: config.OCR_PROVIDER === "model" && Boolean(config.AI_API_KEY),
        billing: Boolean(deps.billing),
      },
    };
  });

  router.patch("/api/v1/me", async (ctx) => {
    const user = await requireUser(deps, ctx);

    const input = await body(
      ctx,
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        preferences: z.object({
          tone: z.string().max(40).optional(),
          audience: z.string().max(200).optional(),
          english: z.enum(["British", "American", "Kenyan"]).optional(),
          styleNotes: z.string().max(2000).optional(),
          dashboard: dashboardPreferencesSchema.optional(),
        }).optional(),
      }).refine((value) => value.name !== undefined || value.preferences !== undefined, {
        message: "Provide a name or preferences to update",
      }),
    );

    await db.query(
      `UPDATE users
          SET name = COALESCE($2, name),
              preferences = COALESCE(preferences, '{}'::jsonb) || $3::jsonb
        WHERE id = $1`,
      [
        user.id,
        input.name ?? null,
        JSON.stringify(input.preferences ?? {}),
      ],
    );

    return { ok: true };
  });

  router.get("/api/v1/account/export", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await rateLimit(db, `export:${user.id}`, 5, 3600);

    const profile = (await db.query(
      "SELECT email, name, preferences, created_at FROM users WHERE id = $1",
      [user.id],
    )).rows[0];

    const owned = await db.tx({ userId: user.id }, (q) =>
      q.query<{ id: string; name: string }>(
        "SELECT w.id, w.name FROM workspaces w JOIN workspace_memberships m ON m.workspace_id = w.id AND m.user_id = $1",
        [user.id],
      ),
    );

    const workspaces = [];
    for (const ws of owned.rows) {
      workspaces.push(
        await db.tx({ userId: user.id, workspaceId: ws.id }, async (q) => {
          const mine = "WHERE created_by = $1";
          const documents = (await q.query(
            `SELECT id, title, content, created_at, updated_at FROM documents ${mine}`,
            [user.id],
          )).rows;
          const versions = (await q.query(
            `SELECT document_id, title, content, reason, created_at FROM document_versions ${mine}`,
            [user.id],
          )).rows;
          return { name: ws.name, documents, versions };
        }),
      );
    }

    await db.tx({ userId: user.id }, (q) => audit(q, user.id, "account.exported"));
    ctx.res.setHeader("content-disposition", 'attachment; filename="eloquence-export.json"');
    return { exportedAt: new Date().toISOString(), profile, workspaces };
  });

  router.post("/api/v1/account/delete", async (ctx) => {
    const user = await requireUser(deps, ctx);
    await body(ctx, z.object({ confirm: z.literal("DELETE") }));

    const deleted = await db.tx({ userId: user.id }, (q) =>
      q.query<{ ok: boolean }>("SELECT delete_account() AS ok"),
    );

    if (!deleted.rows[0]!.ok) {
      throw new AppError(409, "sole_owner", "Make another member an owner of your shared workspace first");
    }

    if (user.clerkUserId && config.CLERK_SECRET_KEY) {
      await clerk(config).users.deleteUser(user.clerkUserId)
        .catch((e) => console.error("clerk_delete_failed", e.message));
    }

    return { ok: true };
  });
}
