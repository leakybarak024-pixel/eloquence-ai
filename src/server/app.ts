import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { AppError, createRouter, type Ctx } from "./http";
import type { Deps } from "./context";
import type { Gateway } from "../modules/ai/gateway";
import { clerkHost } from "../modules/identity/clerk";
import { identityRoutes } from "../modules/identity/routes";
import { workspaceRoutes } from "../modules/workspaces/routes";
import { writingRoutes } from "../modules/writing/routes";
import { aiRoutes } from "../modules/writing/ai-routes";
import { sharingRoutes } from "../modules/sharing/routes";
import { billingRoutes } from "../modules/billing/routes";
import { documentRoutes } from "../modules/documents/routes";
import { researchRoutes } from "../modules/research/routes";
import { adminRoutes } from "../modules/admin/routes";

const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};

/** Process-local counters in Prometheus text format. Scrape each web instance; queue gauges come from the database. */
const metrics = { started: Date.now(), requests: new Map<string, number>(), ms: 0, count: 0 };
const bucket = (status: number) => `${Math.floor(status / 100)}xx`;

export function createApp(deps: Deps, gateway: Gateway, webDir: URL) {
  const router = createRouter();
  identityRoutes(router, deps);
  workspaceRoutes(router, deps);
  writingRoutes(router, deps);
  sharingRoutes(router, deps);
  aiRoutes(router, deps, gateway);
  billingRoutes(router, deps);
  documentRoutes(router, deps, gateway);
  researchRoutes(router, deps);
  adminRoutes(router, deps);
  router.get("/api/health", async () => {
    await deps.db.query("SELECT 1");
    return { status: "ok" };
  });

  router.get("/api/metrics", async (ctx) => {
    const token = deps.config.METRICS_TOKEN;
    const given = String(ctx.req.headers.authorization ?? "").replace(/^Bearer /, "");
    // Off unless a token is set; 404 rather than 401 so the endpoint is not discoverable.
    if (!token || given.length !== token.length || !timingSafeEqual(Buffer.from(given), Buffer.from(token))) throw new AppError(404, "not_found", "Not found");
    const q = (await deps.db.query("SELECT * FROM queue_stats()")).rows[0] ?? {};
    const lines = [
      "# TYPE eloquence_http_requests_total counter",
      ...[...metrics.requests].map(([k, n]) => `eloquence_http_requests_total{status="${k}"} ${n}`),
      "# TYPE eloquence_http_request_seconds_sum counter", `eloquence_http_request_seconds_sum ${(metrics.ms / 1000).toFixed(3)}`,
      "# TYPE eloquence_http_request_seconds_count counter", `eloquence_http_request_seconds_count ${metrics.count}`,
      "# TYPE eloquence_uptime_seconds gauge", `eloquence_uptime_seconds ${Math.floor((Date.now() - metrics.started) / 1000)}`,
      "# TYPE eloquence_jobs gauge",
      `eloquence_jobs{status="queued"} ${q.queued ?? 0}`, `eloquence_jobs{status="running"} ${q.running ?? 0}`, `eloquence_jobs{status="dead"} ${q.dead ?? 0}`,
      "# TYPE eloquence_oldest_queued_job_seconds gauge", `eloquence_oldest_queued_job_seconds ${q.oldest_queued_seconds ?? 0}`,
      "# TYPE eloquence_outbox_pending gauge", `eloquence_outbox_pending ${q.outbox_pending ?? 0}`,
    ];
    ctx.res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    ctx.res.end(lines.join("\n") + "\n");
    return undefined;
  });

  // Clerk loads its sign-in screens from your Clerk frontend host, so the policy must allow it.
  const fapi = clerkHost(deps.config.CLERK_PUBLISHABLE_KEY);
  const csp = [
    "default-src 'self'",
    `script-src 'self' https://${fapi} https://challenges.cloudflare.com https://*.protect.clerk.com:*`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://img.clerk.com",
    `connect-src 'self' https://${fapi} https://clerk-telemetry.com https://*.clerk-telemetry.com https://*.protect.clerk.com:*`,
    "worker-src 'self' blob:",
    "frame-src https://challenges.cloudflare.com https://*.protect.clerk.com",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");

  const origin = new URL(deps.config.APP_URL).origin;

  return createServer(async (req, res) => {
    const started = Date.now();
    const requestId = randomUUID();
    let path = "/";
    res.setHeader("x-request-id", requestId);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", csp);
    if (origin.startsWith("https")) res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
    res.on("finish", () => {
      // Path only: no query strings, bodies or cookies in logs.
      if (path.startsWith("/api/")) { metrics.count++; metrics.ms += Date.now() - started; const k = bucket(res.statusCode); metrics.requests.set(k, (metrics.requests.get(k) ?? 0) + 1); }
      if (path.startsWith("/api/")) console.log(JSON.stringify({ level: "info", requestId, method: req.method, path, status: res.statusCode, ms: Date.now() - started }));
    });

    try {
      const url = new URL(req.url ?? "/", "http://internal");
      path = url.pathname;
      const method = req.method ?? "GET";

      if (!path.startsWith("/api/")) {
        const file = STATIC[path];
        if (!file || (method !== "GET" && method !== "HEAD")) throw new AppError(404, "not_found", "Not found");
        const data = await readFile(new URL(file[0], webDir));
        res.writeHead(200, { "content-type": file[1], "cache-control": "no-cache" });
        res.end(data);
        return;
      }

      // CSRF: browsers cannot send a custom header cross-origin without a preflight, which is never granted.
      if (method !== "GET" && method !== "HEAD" && !path.startsWith("/api/v1/webhooks/")) {
        const from = req.headers.origin;
        if (req.headers["x-requested-with"] !== "eloquence" || (from && from !== origin)) {
          throw new AppError(403, "csrf", "Request blocked. Check that APP_URL matches the address in your browser.");
        }
      }
      const match = router.match(method, path);
      if (!match) throw new AppError(404, "not_found", "Not found");
      res.setHeader("cache-control", "no-store");
      const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim();
      const ip = (deps.config.TRUST_PROXY === "true" && forwarded) || req.socket.remoteAddress || "unknown";
      const ctx: Ctx = { req, res, requestId, url, ip, params: match.params };
      const result = await match.handler(ctx);
      if (!res.headersSent) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      }
    } catch (error) {
      const known = error instanceof AppError;
      if (!known) console.error(JSON.stringify({ level: "error", requestId, path, error: (error as Error).stack }));
      if (res.headersSent) return void res.end();
      res.writeHead(known ? error.status : 500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: known ? { code: error.code, message: error.message, details: error.details, requestId } : { code: "internal", message: "Something went wrong", requestId } }));
    }
  });
}