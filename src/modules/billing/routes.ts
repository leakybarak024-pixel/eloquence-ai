import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, body, rawBody, type Router } from "../../server/http";
import { audit, type Deps, inWorkspace, rateLimit } from "../../server/context";
import { verifyPaystackSignature } from "./paystack";
import { sha256 } from "../identity/crypto";

export function billingRoutes(router: Router, deps: Deps) {
  const priceFor = (plan: string) => (plan === "pro" ? deps.config.PRICE_PRO_MINOR : plan === "team" ? deps.config.PRICE_TEAM_MINOR : 0);
  const planCode = (plan: string) => (plan === "pro" ? deps.config.PAYSTACK_PLAN_PRO : deps.config.PAYSTACK_PLAN_TEAM);

  // Signed provider events. The signature is the authentication; nothing in the body is trusted for entitlement,
  // the worker re-verifies the payment with the provider before changing a plan.
  router.post("/api/v1/webhooks/paystack", async (ctx) => {
    const raw = await rawBody(ctx);
    if (!verifyPaystackSignature(raw, String(ctx.req.headers["x-paystack-signature"] ?? ""), deps.config.PAYSTACK_SECRET_KEY)) {
      throw new AppError(401, "bad_signature", "Invalid signature");
    }
    let event: any;
    try { event = JSON.parse(raw.toString("utf8")); } catch { throw new AppError(400, "invalid_json", "Not JSON"); }
    if (typeof event?.event !== "string") throw new AppError(400, "invalid_event", "Not an event");
    // Identical redeliveries have identical bytes, so the body hash is a stable event id.
    await deps.db.query("SELECT record_webhook($1,$2,$3,$4::jsonb)", ["paystack", sha256(raw.toString("utf8")), event.event, raw.toString("utf8")]);
    return { ok: true };
  });

  router.get("/api/v1/workspaces/:ws/billing", (ctx) =>
    inWorkspace(deps, ctx, "viewer", async (q, { workspaceId, role }) => {
      const plans = (await q.query("SELECT id, name, monthly_tokens::float8 AS \"monthlyTokens\", max_members AS \"maxMembers\" FROM plans ORDER BY monthly_tokens")).rows;
      const current = (await q.query("SELECT plan_id AS \"planId\" FROM workspaces WHERE id = $1", [workspaceId])).rows[0]!.planId;
      const subscription = role === "owner" || role === "admin"
        ? (await q.query("SELECT status, plan_id AS \"planId\", current_period_end AS \"periodEnd\" FROM subscriptions WHERE workspace_id = $1", [workspaceId])).rows[0] ?? null
        : null;
      const enabled = Boolean(deps.billing);
      return { plans: plans.map((p: any) => ({ ...p, priceMinor: priceFor(p.id), currency: deps.config.BILLING_CURRENCY })), current, subscription, checkoutEnabled: enabled };
    }),
  );

  router.post("/api/v1/workspaces/:ws/billing/checkout", async (ctx) => {
    const reference = `elq_${randomUUID().replaceAll("-", "")}`;
    let input!: { plan: "pro" | "team" };
    // Authorise first, so outsiders learn nothing about whether billing is configured.
    const email = await inWorkspace(deps, ctx, "owner", async (q, { user, workspaceId }) => {
      if (!deps.billing) throw new AppError(503, "billing_not_configured", "Billing is not configured on this server");
      input = await body(ctx, z.object({ plan: z.enum(["pro", "team"]) }));
      if (priceFor(input.plan) <= 0) throw new AppError(503, "price_not_set", "This plan has no price configured");
      await rateLimit(deps.db, `checkout:${workspaceId}`, 10, 3600);
      await q.query("INSERT INTO checkout_intents (reference, workspace_id, user_id, plan_id) VALUES ($1,$2,$3,$4)", [reference, workspaceId, user.id, input.plan]);
      await audit(q, user.id, "billing.checkout_started", workspaceId, input.plan);
      return user.email;
    });
    const { url } = await deps.billing!.initialize({
      email, amountMinor: priceFor(input.plan), currency: deps.config.BILLING_CURRENCY, reference,
      callbackUrl: `${deps.config.APP_URL}/#/settings`, planCode: planCode(input.plan) || undefined,
    });
    // The callback page is not proof of payment: entitlement changes only after the verified webhook.
    return { url };
  });
}
