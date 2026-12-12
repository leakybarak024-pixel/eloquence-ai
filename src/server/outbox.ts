import { createHmac } from "node:crypto";
import type { Queryable } from "./db";
import type { Config } from "./config";

/** Writes an event in the caller's transaction, so it exists if and only if the business change committed. */
export const emit = (q: Queryable, type: string, workspaceId: string | null, payload: object = {}) =>
  q.query("INSERT INTO outbox_events (workspace_id, type, payload) VALUES ($1,$2,$3)", [workspaceId, type, JSON.stringify(payload)]);

/** Delivers unpublished events in order. With OUTBOX_WEBHOOK_URL they are POSTed, HMAC-signed; without it they are logged and closed.
 *  A failed delivery leaves rows unpublished, so the next tick retries (at-least-once: consumers must dedupe on `id`). */
export async function publishOutbox(db: { tx: (ctx: object, fn: (q: Queryable) => Promise<number>) => Promise<number> }, c: Pick<Config, "OUTBOX_WEBHOOK_URL" | "OUTBOX_WEBHOOK_SECRET">, fetcher: typeof fetch = fetch) {
  return db.tx({}, async (q) => {
    const { rows } = await q.query<{ id: string; type: string; workspace_id: string | null; payload: unknown; created_at: string }>(
      "SELECT id, type, workspace_id, payload, created_at FROM outbox_events WHERE published_at IS NULL ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED");
    if (!rows.length) return 0;
    if (c.OUTBOX_WEBHOOK_URL) {
      const body = JSON.stringify({ events: rows.map((r) => ({ id: Number(r.id), type: r.type, workspaceId: r.workspace_id, payload: r.payload, createdAt: r.created_at })) });
      const res = await fetcher(c.OUTBOX_WEBHOOK_URL, {
        method: "POST", body, signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json", "x-eloquence-signature": createHmac("sha256", c.OUTBOX_WEBHOOK_SECRET).update(body).digest("hex") },
      });
      if (!res.ok) throw new Error(`outbox consumer returned ${res.status}`);
    } else {
      for (const r of rows) console.log(JSON.stringify({ level: "info", msg: "event", id: Number(r.id), type: r.type, workspaceId: r.workspace_id }));
    }
    await q.query("UPDATE outbox_events SET published_at = now() WHERE id = ANY($1::bigint[])", [rows.map((r) => r.id)]);
    return rows.length;
  });
}
