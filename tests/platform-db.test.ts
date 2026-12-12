import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { adminUrl, client, fakeProvider, resetDatabase, startApp } from "./helpers";
import { createDb } from "../src/server/db";
import { claim, enqueue, fail, releaseStaleReservations, type Job } from "../src/workers/jobs";
import { reconcileWorkspace } from "../src/modules/billing/handlers";

const SECRET = "sk_test_secret";

describe("files, jobs, billing and admin", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL" }, () => {
  let provider: Awaited<ReturnType<typeof fakeProvider>>;
  let app: Awaited<ReturnType<typeof startApp>>;
  let owner: pg.Client;
  let ownerDb: ReturnType<typeof createDb>;
  const password = "a-long-test-password";

  const token = (to: string) => [...app.outbox].reverse().find((m) => m.to === to && m.text.includes("/#/verify/"))!.text.match(/\/#\/verify\/([\w-]+)/)![1]!;
  async function account(email: string) {
    const call = client(app.base);
    await call("POST", "/auth/signup", { name: email.split("@")[0], email, password });
    await call("POST", "/auth/verify", { token: token(email) });
    await call("POST", "/auth/login", { email, password });
    const me = (await call("GET", "/me")).body;
    return { call, id: me.user.id as string, ws: me.workspaces[0].id as string };
  }
  let alice: Awaited<ReturnType<typeof account>>, bob: Awaited<ReturnType<typeof account>>;

  before(async () => {
    await resetDatabase();
    provider = await fakeProvider();
    app = await startApp(provider.url, 0, { PAYSTACK_SECRET_KEY: SECRET, SEARCH_PROVIDER: "none" });
    owner = new pg.Client({ connectionString: adminUrl });
    await owner.connect();
    ownerDb = createDb(adminUrl);
    alice = await account("alice@example.test");
    bob = await account("bob@example.test");
  });
  after(async () => { await ownerDb?.close(); await owner?.end(); await app?.close(); provider?.close(); });

  test("another tenant cannot reach files, knowledge search or research", async () => {
    const created = (await alice.call("POST", `/workspaces/${alice.ws}/research`, { question: "What changed in the rate?" }));
    assert.equal(created.status, 503); // no search provider configured: refuses rather than pretending
    for (const [method, path] of [
      ["GET", `/workspaces/${alice.ws}/files`], ["GET", `/workspaces/${alice.ws}/research`],
      ["POST", `/workspaces/${alice.ws}/knowledge/search`], ["POST", `/workspaces/${alice.ws}/research`], ["POST", `/workspaces/${alice.ws}/billing/checkout`],
      ["GET", `/workspaces/${alice.ws}/billing`],
    ] as const) {
      assert.equal((await bob.call(method, path, { question: "anything at all", plan: "pro" })).status, 404, `${method} ${path}`);
    }
  });

  test("uploads must match their declared type and are quarantined", async () => {
    // The helper client keeps its cookie privately, so sign in again to read it for raw-body requests.
    const raw = await fetch(`${app.base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "eloquence" }, body: JSON.stringify({ email: "alice@example.test", password }) });
    const cookie = raw.headers.get("set-cookie")!.split(";")[0]!;
    const send = (name: string, data: Buffer, type = "application/octet-stream") =>
      fetch(`${app.base}/api/v1/workspaces/${alice.ws}/files?name=${encodeURIComponent(name)}`, { method: "POST", body: new Uint8Array(data), headers: { "content-type": type, "x-requested-with": "eloquence", cookie } });
    assert.equal((await send("notes.txt", Buffer.from("MZ\u0090\u0000 executable"))).status, 415);
    assert.equal((await send("a.pdf", Buffer.from("just text"))).status, 415);
    assert.equal((await send("a.txt", Buffer.from("hello world"), "application/json")).status, 415);
    const ok = await send("notes.txt", Buffer.from("The notice period is thirty days."));
    assert.equal(ok.status, 200);
    const file = await ok.json() as any;
    assert.equal(file.status, "quarantined");
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM background_jobs WHERE kind = 'document.ingest'")).rows[0].n, 1);
    // Bob cannot read, search by id, or delete it, in any workspace.
    assert.equal((await bob.call("GET", `/workspaces/${alice.ws}/files/${file.id}`)).status, 404);
    assert.equal((await bob.call("GET", `/workspaces/${bob.ws}/files/${file.id}`)).status, 404);
    assert.equal((await bob.call("DELETE", `/workspaces/${bob.ws}/files/${file.id}`)).status, 404);
    assert.equal((await alice.call("DELETE", `/workspaces/${alice.ws}/files/${file.id}`)).status, 200);
  });

  test("web role can read chunks but cannot write them; tenant filter is in the query", async () => {
    await owner.query("INSERT INTO document_files (id, workspace_id, name, kind, size_bytes, sha256, storage_key, status) VALUES ('11111111-1111-1111-1111-111111111111', $1, 'a.txt', 'txt', 1, 'x', 'k1', 'ready')", [alice.ws]);
    await owner.query("INSERT INTO file_chunks (workspace_id, file_id, idx, text) VALUES ($1, '11111111-1111-1111-1111-111111111111', 0, 'The notice period for termination is thirty days.')", [alice.ws]);
    const hit = await alice.call("POST", `/workspaces/${alice.ws}/knowledge/search`, { question: "What is the notice period?" });
    assert.equal(hit.body.results.length, 1);
    assert.equal((await bob.call("POST", `/workspaces/${bob.ws}/knowledge/search`, { question: "What is the notice period?" })).body.results.length, 0);
    await assert.rejects(app.db.tx({ userId: alice.id, workspaceId: alice.ws }, (q) => q.query("INSERT INTO file_chunks (workspace_id, file_id, idx, text) VALUES ($1,'11111111-1111-1111-1111-111111111111',9,'x')", [alice.ws])), /permission denied/);
    // Nothing found means no model call and an honest answer.
    const before = provider.state.requests.length;
    const none = await alice.call("POST", `/workspaces/${alice.ws}/knowledge/ask`, { question: "Quantum chromodynamics lattice" });
    assert.equal(none.body.found, false);
    assert.equal(provider.state.requests.length, before);
  });

  test("a grounded answer cites real excerpts and a fabricated citation is dropped", async () => {
    provider.state.reply = "The notice period is thirty days [C1]. Fees are waived [C7].";
    const res = await alice.call("POST", `/workspaces/${alice.ws}/knowledge/ask`, { question: "What is the notice period?" });
    assert.equal(res.body.found, true);
    assert.ok(!res.body.answer.includes("C7"));
    assert.equal(res.body.references[0].fileName, "a.txt");
    provider.state.reply = "Invented answer with no citation.";
    assert.equal((await alice.call("POST", `/workspaces/${alice.ws}/knowledge/ask`, { question: "What is the notice period?" })).body.found, false);
    provider.state.reply = "Improved text.";
  });

  test("webhooks need a valid signature and duplicates create one job", async () => {
    const raw = JSON.stringify({ event: "charge.success", data: { reference: "elq_x", customer: { customer_code: "CUS_1" } } });
    const sign = (body: string, key = SECRET) => createHmac("sha512", key).update(body).digest("hex");
    const post = (body: string, sig: string) => fetch(`${app.base}/api/v1/webhooks/paystack`, { method: "POST", body, headers: { "content-type": "application/json", "x-paystack-signature": sig } });
    assert.equal((await post(raw, sign(raw, "wrong"))).status, 401);
    assert.equal((await post(raw, "")).status, 401);
    assert.equal((await post(raw, sign(raw))).status, 200);
    assert.equal((await post(raw, sign(raw))).status, 200);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM webhook_inbox")).rows[0].n, 1);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM background_jobs WHERE kind = 'billing.webhook'")).rows[0].n, 1);
    // The web role cannot read the inbox or change plans.
    await assert.rejects(app.db.query("SELECT * FROM webhook_inbox"), /permission denied/);
    await assert.rejects(app.db.tx({ userId: alice.id, workspaceId: alice.ws }, (q) => q.query("UPDATE background_jobs SET payload = '{}'")), /permission denied/);
  });

  test("entitlement is recomputed from subscription state, and only by the billing path", async () => {
    await owner.query("INSERT INTO subscriptions (workspace_id, provider, plan_id, status, current_period_end) VALUES ($1,'paystack','pro','active', now() + interval '10 days')", [alice.ws]);
    assert.equal(await reconcileWorkspace(ownerDb, alice.ws), "pro");
    assert.equal((await alice.call("GET", `/workspaces/${alice.ws}/billing`)).body.current, "pro");
    await owner.query("UPDATE subscriptions SET status = 'refunded' WHERE workspace_id = $1", [alice.ws]);
    assert.equal(await reconcileWorkspace(ownerDb, alice.ws), "free");
    assert.equal(await reconcileWorkspace(ownerDb, alice.ws), "free"); // repeatable
  });

  test("job claiming never hands one job to two workers; retries back off, then dead-letter", async () => {
    await owner.query("DELETE FROM background_jobs");
    for (let i = 0; i < 3; i++) await enqueue(ownerDb, { kind: "noop", payload: { i } });
    const claimed = (await Promise.all(Array.from({ length: 8 }, (_, i) => claim(ownerDb, `w${i}`)))).filter(Boolean) as Job[];
    assert.equal(claimed.length, 3);
    assert.equal(new Set(claimed.map((j) => j.id)).size, 3);
    const job = claimed[0]!;
    const lock = (await owner.query("SELECT locked_by FROM background_jobs WHERE id = $1", [job.id])).rows[0].locked_by;
    assert.equal(await fail(ownerDb, { ...job, maxAttempts: 2 }, lock, new Error("boom")), "retry");
    assert.equal((await owner.query("SELECT status FROM background_jobs WHERE id = $1", [job.id])).rows[0].status, "queued");
    await owner.query("UPDATE background_jobs SET status = 'running', locked_by = 'x', attempts = 2 WHERE id = $1", [job.id]);
    assert.equal(await fail(ownerDb, { ...job, attempts: 2, maxAttempts: 2 }, "x", new Error("boom")), "dead");
    assert.equal((await owner.query("SELECT status FROM background_jobs WHERE id = $1", [job.id])).rows[0].status, "dead");
    // enqueue is idempotent by key
    const a = await enqueue(ownerDb, { kind: "noop", idempotencyKey: "k" }), b = await enqueue(ownerDb, { kind: "noop", idempotencyKey: "k" });
    assert.equal(a, b);
  });

  test("a reservation abandoned by a dead server is released", async () => {
    await owner.query("INSERT INTO usage_ledger (workspace_id, user_id, tokens, reason, idempotency_key, created_at) VALUES ($1,$2,5000,'reserve','dead-run:reserve', now() - interval '30 minutes')", [bob.ws, bob.id]);
    const used = async () => (await bob.call("GET", `/workspaces/${bob.ws}/usage`)).body.used as number;
    const before = await used();
    assert.equal(await releaseStaleReservations(ownerDb), 1);
    assert.equal(await used(), before - 5000);
    assert.equal(await releaseStaleReservations(ownerDb), 0);
  });

  test("the operator API is invisible to ordinary users and audited for admins", async () => {
    assert.equal((await alice.call("GET", "/admin/summary")).status, 404);
    assert.equal((await alice.call("GET", "/admin/audit")).status, 404);
    await owner.query("INSERT INTO platform_admins (user_id) VALUES ($1)", [alice.id]);
    const summary = await alice.call("GET", "/admin/summary");
    assert.equal(summary.status, 200);
    assert.ok(summary.body.users >= 2);
    assert.equal((await alice.call("GET", "/admin/jobs?status=bogus")).status, 422);
    assert.ok((await owner.query("SELECT 1 FROM audit_logs WHERE action = 'admin.summary'")).rowCount! >= 1);
    // Being a workspace owner is not enough: bob still sees nothing, and admins cannot read document text through the API.
    assert.equal((await bob.call("GET", "/admin/summary")).status, 404);
    assert.ok(!JSON.stringify((await alice.call("GET", "/admin/workspaces")).body).includes("notice period"));
  });
});
