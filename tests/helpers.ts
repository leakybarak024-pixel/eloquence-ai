import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { loadConfig } from "../src/server/config";
import { createDb } from "../src/server/db";
import { createApp } from "../src/server/app";
import type { Ctx } from "../src/server/http";
import { createGateway } from "../src/modules/ai/gateway";

export const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "";
export const appUrl = process.env.TEST_DATABASE_URL ?? "";

/** Wipes and re-migrates the test database. */
export async function resetDatabase() {
  if (!new URL(adminUrl).pathname.endsWith("_test")) throw new Error("Refusing to wipe a database whose name does not end in _test");
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await client.end();
  execFileSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], {
    env: { ...process.env, DATABASE_ADMIN_URL: adminUrl, DATABASE_URL: appUrl },
    stdio: "pipe",
  });
}

const listen = (server: Server) => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));

/** A test double at the provider boundary that speaks the streaming wire format. Test code only. */
export async function fakeProvider() {
  const state = { reply: "Improved text.", fail: false, requests: [] as any[] };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    state.requests.push(JSON.parse(raw));
    if (state.fail) return void res.writeHead(500).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (e: object) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    send({ type: "message_start", message: { usage: { input_tokens: 100 } } });
    send({ type: "content_block_delta", delta: { type: "text_delta", text: state.reply } });
    send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } });
    send({ type: "message_stop" });
    res.end();
  });
  return { state, url: `http://127.0.0.1:${await listen(server)}`, close: () => server.close() };
}

/** Stands in for Clerk: the "x-test-user" header carries the Clerk user id. Never used outside tests. */
const authenticate = async (ctx: Ctx) => {
  const id = ctx.req.headers["x-test-user"];
  return typeof id === "string" && id ? { userId: id, sessionId: "test-session" } : null;
};

export async function startApp(providerUrl: string, port = 0, env: Record<string, string> = {}) {
  const probe = createServer();
  if (!port) {
    port = await listen(probe);
    await new Promise((r) => probe.close(r));
  }
  const config = loadConfig({
    NODE_ENV: "test", APP_URL: `http://127.0.0.1:${port}`, APP_SECRET: "t".repeat(40), DATABASE_URL: appUrl,
    AI_API_KEY: "test-key", AI_BASE_URL: providerUrl, STORAGE_DIR: process.env.TEST_STORAGE_DIR ?? "./.test-storage", ...env,
  });
  const db = createDb(config.DATABASE_URL);
  const outbox: { to: string; text: string }[] = [];
  const app = createApp({ config, db, mail: async (m) => void outbox.push(m), authenticate }, createGateway(config), new URL("../dist/web/", import.meta.url));
  await new Promise<void>((r) => app.listen(port, "127.0.0.1", r));
  return {
    base: config.APP_URL, db, outbox,
    close: async () => { app.closeAllConnections(); app.close(); await db.close(); },
  };
}

/** Creates a signed-in test user (as Clerk plus first sign-in would) and returns a client acting as them. */
export async function testUser(app: Awaited<ReturnType<typeof startApp>>, email: string, name = "Test User", verified = true) {
  const clerkId = "user_" + email.replace(/[^a-z0-9]/gi, "_");
  await app.db.query(
    "INSERT INTO users (email, name, clerk_user_id, email_verified_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    [email, name, clerkId, verified ? new Date() : null],
  );
  const { rows } = await app.db.query<{ id: string }>("SELECT id FROM users WHERE clerk_user_id = $1", [clerkId]);
  const id = rows[0]!.id;
  const has = await app.db.tx({ userId: id }, (q) => q.query("SELECT 1 FROM workspace_memberships WHERE user_id = $1", [id]));
  if (!has.rows[0]) await app.db.tx({ userId: id }, (q) => q.query("SELECT create_workspace($1)", [`${name}'s workspace`.slice(0, 80)]));
  return { id, clerkId, call: client(app.base, clerkId) };
}

export function client(base: string, clerkId = "") {
  return async function call(method: string, path: string, data?: unknown, extra: Record<string, string> = {}) {
    const response = await fetch(base + "/api/v1" + path, {
      method,
      headers: { "content-type": "application/json", "x-requested-with": "eloquence", ...(clerkId ? { "x-test-user": clerkId } : {}), ...extra },
      body: method === "GET" ? undefined : JSON.stringify(data ?? {}),
    });
    const text = await response.text();
    let body: any = text;
    if (response.headers.get("content-type")?.includes("application/json")) body = JSON.parse(text);
    return { status: response.status, body, headers: response.headers };
  };
}