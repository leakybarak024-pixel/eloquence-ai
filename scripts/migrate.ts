import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

const adminUrl = process.env.DATABASE_ADMIN_URL;
const appUrl = process.env.DATABASE_URL;
if (!adminUrl || !appUrl) throw new Error("Set DATABASE_ADMIN_URL and DATABASE_URL (see .env.example)");

const password = decodeURIComponent(new URL(appUrl).password);
// Optional login credentials for the worker and billing roles (created by migration 002).
const extraRoles = [["eloquence_worker", process.env.DATABASE_WORKER_URL], ["eloquence_billing", process.env.DATABASE_BILLING_URL]] as const;
const client = new pg.Client({ connectionString: adminUrl });
await client.connect();
try {
  await client.query("SELECT pg_advisory_lock(727274)");
  const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'eloquence_app'");
  const literal = `'${password.replaceAll("'", "''")}'`;
  await client.query(`${role.rowCount ? "ALTER" : "CREATE"} ROLE eloquence_app LOGIN PASSWORD ${literal}`);
  await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const dir = new URL("../db/migrations/", import.meta.url);
  for (const name of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    if ((await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name])).rowCount) continue;
    await client.query("BEGIN");
    try {
      await client.query(await readFile(new URL(name, dir), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
      console.log("applied", name);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  for (const [name, url] of extraRoles) {
    if (!url) continue;
    const pw = decodeURIComponent(new URL(url).password).replaceAll("'", "''");
    await client.query(`ALTER ROLE ${name} LOGIN PASSWORD '${pw}'`);
  }
  console.log("database is up to date");
} finally {
  await client.end();
}
