import type { Handler } from "../../workers/main";
import { PermanentError } from "../../workers/jobs";
import { createPaystack } from "./paystack";
import { entitledPlan, type SubStatus } from "./plans";
import type { Queryable } from "../../server/db";

const PERIOD_DAYS = 31;

/** Recomputes workspaces.plan_id from stored subscription state. Idempotent; the only writer of plan_id. */
export async function reconcileWorkspace(q: Queryable, workspaceId: string, now = new Date()) {
  const sub = (await q.query<{ planId: string; status: SubStatus; periodEnd: Date | null }>(
    `SELECT plan_id AS "planId", status, current_period_end AS "periodEnd" FROM subscriptions WHERE workspace_id = $1`, [workspaceId])).rows[0] ?? null;
  const target = entitledPlan(sub, now);
  const { rows } = await q.query(`UPDATE workspaces SET plan_id = $2 WHERE id = $1 AND plan_id <> $2 RETURNING id`, [workspaceId, target]);
  if (rows[0]) await q.query("INSERT INTO audit_logs (workspace_id, action, target) VALUES ($1,'billing.plan_changed',$2)", [workspaceId, target]);
  return target;
}

export const billingHandlers: Record<string, Handler> = {
  async "billing.webhook"(job, { billingDb, config }) {
    if (!billingDb) throw new Error("DATABASE_BILLING_URL is not set for the worker");
    const db = billingDb;
    const inbox = (await db.query("SELECT id, event_type, payload, status FROM webhook_inbox WHERE id = $1", [job.payload.inboxId])).rows[0];
    if (!inbox) throw new PermanentError("inbox row missing");
    if (inbox.status === "processed" || inbox.status === "ignored") return; // idempotent redelivery
    const event = inbox.payload as { event: string; data: any };
    const data = event.data ?? {};
    const mark = (status: string, error?: string) =>
      db.query("UPDATE webhook_inbox SET status = $2, error = $3, processed_at = now() WHERE id = $1", [inbox.id, status, error ?? null]);
    const findByCustomer = async (code?: string) =>
      code ? (await db.query<{ workspace_id: string }>("SELECT workspace_id FROM subscriptions WHERE provider = 'paystack' AND provider_customer = $1", [code])).rows[0]?.workspace_id : undefined;

    try {
      let workspaceId: string | undefined;
      if (event.event === "charge.success") {
        const provider = createPaystack(config.PAYSTACK_SECRET_KEY);
        // Do not trust the webhook body for money: ask the provider.
        const tx = await provider.verify(String(data.reference));
        const intent = (await db.query("SELECT workspace_id, plan_id FROM checkout_intents WHERE reference = $1", [tx.reference])).rows[0];
        const customer = data.customer?.customer_code ?? tx.customerCode;
        const existing = intent ? undefined : await findByCustomer(customer);
        workspaceId = intent?.workspace_id ?? existing;
        if (!workspaceId) return void (await mark("ignored", "no matching checkout or subscription"));
        const planId: string = intent?.plan_id ?? (await db.query("SELECT plan_id FROM subscriptions WHERE workspace_id = $1", [workspaceId])).rows[0]?.plan_id;
        const expected = planId === "pro" ? config.PRICE_PRO_MINOR : config.PRICE_TEAM_MINOR;
        if (tx.status !== "success" || tx.currency !== config.BILLING_CURRENCY || tx.amountMinor < expected) {
          return void (await mark("failed", `verification mismatch: ${tx.status} ${tx.amountMinor} ${tx.currency}`));
        }
        await db.query(
          `INSERT INTO payment_events (workspace_id, provider, reference, kind, amount_minor, currency) VALUES ($1,'paystack',$2,'charge',$3,$4) ON CONFLICT DO NOTHING`,
          [workspaceId, tx.reference, tx.amountMinor, tx.currency]);
        await db.query(
          `INSERT INTO subscriptions (workspace_id, provider, provider_customer, plan_id, status, current_period_end)
           VALUES ($1,'paystack',$2,$3,'active', now() + make_interval(days => $4))
           ON CONFLICT (workspace_id) DO UPDATE SET provider_customer = coalesce($2, subscriptions.provider_customer), plan_id = $3, status = 'active',
             current_period_end = greatest(coalesce(subscriptions.current_period_end, now()), now()) + make_interval(days => $4), updated_at = now()`,
          [workspaceId, customer ?? null, planId, PERIOD_DAYS]);
      } else if (["subscription.disable", "subscription.not_renew", "invoice.payment_failed", "refund.processed"].includes(event.event)) {
        workspaceId = await findByCustomer(data.customer?.customer_code);
        if (!workspaceId) return void (await mark("ignored", "unknown customer"));
        const status = event.event === "invoice.payment_failed" ? "past_due" : event.event === "refund.processed" ? "refunded" : "cancelled";
        await db.query("UPDATE subscriptions SET status = $2, updated_at = now() WHERE workspace_id = $1", [workspaceId, status]);
        if (status === "refunded") {
          await db.query(`INSERT INTO payment_events (workspace_id, provider, reference, kind, amount_minor, currency) VALUES ($1,'paystack',$2,'refund',$3,$4) ON CONFLICT DO NOTHING`,
            [workspaceId, String(data.transaction_reference ?? data.id), Number(data.amount ?? 0), String(data.currency ?? config.BILLING_CURRENCY)]);
        }
      } else {
        return void (await mark("ignored", "event type not handled"));
      }
      await reconcileWorkspace(db, workspaceId);
      await mark("processed");
    } catch (error) {
      await mark("failed", (error as Error).message.slice(0, 300)).catch(() => {});
      throw error; // lets the runner back off and retry (provider outage, etc.)
    }
  },

  async "billing.reconcile"(_job, { billingDb }) {
    if (!billingDb) return;
    const { rows } = await billingDb.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM subscriptions WHERE current_period_end IS NOT NULL AND current_period_end < now()`);
    for (const row of rows) await reconcileWorkspace(billingDb, row.workspace_id);
  },
};
