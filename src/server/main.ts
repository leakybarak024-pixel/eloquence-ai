import { loadConfig } from "./config";
import { createDb } from "./db";
import { createApp } from "./app";
import { createMailer } from "../infrastructure/email";
import { createGateway } from "../modules/ai/gateway";
import { createPaystack } from "../modules/billing/paystack";

const config = loadConfig();
const db = createDb(config.DATABASE_URL);

// Fail fast if the app is connected as a role that would bypass row-level security.
const role = await db.query<{ bypass: boolean }>(
  `SELECT rolsuper OR rolbypassrls OR EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'documents' AND tableowner = current_user) AS bypass
     FROM pg_roles WHERE rolname = current_user`,
);
if (role.rows[0]?.bypass) throw new Error("DATABASE_URL must use the eloquence_app role, not an owner or superuser");

const server = createApp({ config, db, mail: createMailer(config), billing: config.PAYSTACK_SECRET_KEY ? createPaystack(config.PAYSTACK_SECRET_KEY) : undefined }, createGateway(config), new URL("../../dist/web/", import.meta.url));
server.listen(config.PORT, () => {
  console.log(`Eloquence running at ${config.APP_URL}`);
  if (!config.AI_API_KEY) console.log("AI_API_KEY is empty: AI tools are disabled until you set it.");
});

const cleanup = setInterval(() => {
  db.query("DELETE FROM sessions WHERE expires_at < now()")
    .then(() => db.query("DELETE FROM auth_tokens WHERE expires_at < now()"))
    .then(() => db.query("DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'"))
    .catch((e: Error) => console.error("cleanup_failed", e.message));
}, 3600_000);
cleanup.unref();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => db.close().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
