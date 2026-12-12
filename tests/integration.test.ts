import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { adminUrl, appUrl, client, fakeProvider, resetDatabase, startApp } from "./helpers";
import { totpCode } from "../src/modules/identity/crypto";

describe("API and database", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL" }, () => {
  let provider: Awaited<ReturnType<typeof fakeProvider>>;
  let app: Awaited<ReturnType<typeof startApp>>;
  const password = "a-long-test-password";

  const linkToken = (to: string, page: string) =>
    [...app.outbox].reverse().find((m) => m.to === to && m.text.includes(`/#/${page}/`))!.text.match(new RegExp(`/#/${page}/([\\w-]+)`))![1]!;

  async function account(email: string, verify = true) {
    const call = client(app.base);
    assert.equal((await call("POST", "/auth/signup", { name: email.split("@")[0], email, password })).status, 200);
    if (verify) assert.equal((await call("POST", "/auth/verify", { token: linkToken(email, "verify") })).status, 200);
    assert.equal((await call("POST", "/auth/login", { email, password })).status, 200);
    const me = (await call("GET", "/me")).body;
    return { call, email, id: me.user.id as string, ws: me.workspaces[0].id as string };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  let alice: Account, bob: Account, docId: string;

  before(async () => {
    await resetDatabase();
    provider = await fakeProvider();
    app = await startApp(provider.url);
    alice = await account("alice@example.test");
    bob = await account("bob@example.test");
  });
  after(async () => { await app?.close(); provider?.close(); });

  test("rejects anonymous, cross-site and malformed requests", async () => {
    assert.equal((await client(app.base)("GET", "/me")).status, 401);
    assert.equal((await alice.call("POST", "/workspaces", { name: "x" }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await alice.call("POST", "/workspaces", { name: "x" }, { "x-requested-with": "" })).status, 403);
    assert.equal((await alice.call("POST", `/workspaces/${alice.ws}/documents`, { title: 5 })).status, 422);
  });

  test("signup does not reveal existing accounts", async () => {
    const res = await client(app.base)("POST", "/auth/signup", { name: "x", email: alice.email, password });
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
  });

  test("documents save, version, detect conflicts, restore and export", async () => {
    const base = `/workspaces/${alice.ws}/documents`;
    const created = (await alice.call("POST", base, { title: "Plan", content: "# Plan\n\n- **one**\n\n| a | b |\n|---|---|\n| 1 | 2 |" })).body;
    docId = created.id;
    const saved = await alice.call("PATCH", `${base}/${docId}`, { title: "Plan", content: "second", revision: 1, checkpoint: "Saved version" });
    assert.equal(saved.body.revision, 2);
    const stale = await alice.call("PATCH", `${base}/${docId}`, { title: "Plan", content: "stale", revision: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.details.content, "second");
    const versions = (await alice.call("GET", `${base}/${docId}/versions`)).body.versions;
    assert.equal(versions.length, 1);
    const restored = await alice.call("POST", `${base}/${docId}/versions/${versions[0].id}/restore`);
    assert.match(restored.body.content, /# Plan/);
    const docx = await alice.call("GET", `${base}/${docId}/export?format=docx`);
    assert.equal(docx.status, 200);
    assert.ok(String(docx.body).startsWith("PK"));
    assert.equal((await alice.call("GET", `${base}?q=Plan`)).body.documents.length, 1);
    assert.equal((await alice.call("GET", `${base}?q=%25zzz`)).body.documents.length, 0);
  });

  test("another tenant cannot read, change, export or bill against a workspace", async () => {
    const theirs = `/workspaces/${alice.ws}`;
    const mine = `/workspaces/${bob.ws}`;
    for (const [method, path] of [
      ["GET", `${theirs}/documents`], ["GET", `${theirs}/documents/${docId}`], ["DELETE", `${theirs}/documents/${docId}`],
      ["GET", `${theirs}/usage`], ["GET", `${theirs}/members`], ["GET", `${theirs}/audit`], ["GET", `${theirs}/templates`],
      // Guessing an id through your own workspace must fail too.
      ["GET", `${mine}/documents/${docId}`], ["GET", `${mine}/documents/${docId}/export?format=md`], ["DELETE", `${mine}/documents/${docId}`],
    ] as const) {
      assert.equal((await bob.call(method, path)).status, 404, `${method} ${path}`);
    }
    assert.equal((await bob.call("POST", `${theirs}/writing/generate`, { action: "rewrite", text: "x" })).status, 404);
    assert.equal((await alice.call("GET", `${theirs}/documents/${docId}`)).status, 200);
  });

  test("row-level security holds even without application checks", async () => {
    const count = "SELECT count(*)::int AS n FROM documents";
    assert.equal((await app.db.query(count)).rows[0]!.n, 0);
    await app.db.tx({ userId: bob.id, workspaceId: alice.ws }, async (q) => {
      assert.equal((await q.query(count)).rows[0]!.n, 0);
    });
    await assert.rejects(app.db.tx({ userId: bob.id, workspaceId: alice.ws }, (q) =>
      q.query("INSERT INTO documents (workspace_id, title) VALUES ($1, 'x')", [alice.ws])), /row-level security/);
    await assert.rejects(app.db.tx({ userId: alice.id, workspaceId: alice.ws }, (q) =>
      q.query("UPDATE workspaces SET plan_id = 'team' WHERE id = $1", [alice.ws])), /permission denied/);
    await assert.rejects(app.db.tx({ userId: alice.id, workspaceId: alice.ws }, (q) => q.query("DELETE FROM usage_ledger")), /permission denied/);
    assert.notEqual(appUrl, adminUrl);
  });

  test("AI generation streams, flags meaning changes and records real usage", async () => {
    provider.state.reply = "We will pay 900 shillings.";
    const res = await alice.call("POST", `/workspaces/${alice.ws}/writing/generate`, { action: "rewrite", text: "We will not pay 500 shillings.", variants: 2 });
    assert.equal(res.status, 200);
    const events = String(res.body).trim().split("\n").map((l) => JSON.parse(l));
    const done = events.filter((e) => e.type === "done");
    assert.equal(done.length, 2);
    assert.ok(done[0].flags.some((f: any) => f.kind === "negation"));
    assert.equal((await alice.call("GET", `/workspaces/${alice.ws}/usage`)).body.used, 240);
    assert.equal(provider.state.requests.at(-1).stream, true);
  });

  test("provider failure is reported and not charged", async () => {
    provider.state.fail = true;
    const res = await alice.call("POST", `/workspaces/${alice.ws}/writing/generate`, { action: "rewrite", text: "hello" });
    provider.state.fail = false;
    assert.match(String(res.body), /provider_unavailable/);
    assert.equal((await alice.call("GET", `/workspaces/${alice.ws}/usage`)).body.used, 240);
  });

  test("unverified accounts cannot spend AI allowance", async () => {
    const carol = await account("carol@example.test", false);
    assert.equal((await carol.call("POST", `/workspaces/${carol.ws}/writing/generate`, { action: "rewrite", text: "x" })).status, 403);
  });

  test("concurrent requests cannot overspend the quota", async () => {
    const owner = (await import("pg")).default;
    const admin = new owner.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("UPDATE plans SET monthly_tokens = 4000 WHERE id = 'free'");
    provider.state.reply = "ok";
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      bob.call("POST", `/workspaces/${bob.ws}/writing/generate`, { action: "rewrite", text: "hello" })));
    await admin.query("UPDATE plans SET monthly_tokens = 200000 WHERE id = 'free'");
    await admin.end();
    const statuses = results.map((r) => r.status);
    assert.ok(statuses.includes(200) && statuses.includes(402), statuses.join());
    assert.ok((await bob.call("GET", `/workspaces/${bob.ws}/usage`)).body.used <= 4000);
  });

  test("invitations bind to the invited email and roles are enforced", async () => {
    assert.equal((await alice.call("POST", `/workspaces/${alice.ws}/invitations`, { email: bob.email, role: "viewer" })).status, 200);
    const token = linkToken(bob.email, "invite");
    const mallory = await account("mallory@example.test");
    assert.equal((await mallory.call("POST", "/invitations/accept", { token })).status, 400);
    assert.equal((await bob.call("POST", "/invitations/accept", { token })).status, 200);
    const base = `/workspaces/${alice.ws}`;
    assert.equal((await bob.call("GET", `${base}/documents/${docId}`)).status, 200);
    assert.equal((await bob.call("POST", `${base}/documents`, {})).status, 403);
    assert.equal((await bob.call("GET", `${base}/audit`)).status, 403);
    assert.equal((await bob.call("PATCH", `${base}/members/${alice.id}`, { role: "viewer" })).status, 403);
    assert.equal((await alice.call("POST", "/account/delete", { password })).status, 409);
  });

  test("two-factor blocks replay, and recovery codes work once", async () => {
    const dan = await account("dan@example.test");
    const { secret } = (await dan.call("POST", "/mfa/setup", { password })).body;
    const now = () => totpCode(secret, Math.floor(Date.now() / 30_000));
    const { recoveryCodes } = (await dan.call("POST", "/mfa/enable", { code: now() })).body;
    const login = (code?: string) => client(app.base)("POST", "/auth/login", { email: dan.email, password, code });
    assert.equal((await login()).body.error.code, "mfa_required");
    const code = now();
    assert.equal((await login(code)).status, 200);
    assert.equal((await login(code)).status, 401);
    assert.equal((await login(recoveryCodes[0])).status, 200);
    assert.equal((await login(recoveryCodes[0])).status, 401);
  });

  test("password reset is single-use and ends existing sessions", async () => {
    const erin = await account("erin@example.test");
    await client(app.base)("POST", "/auth/forgot", { email: erin.email });
    await new Promise((r) => setTimeout(r, 200));
    const token = linkToken(erin.email, "reset");
    assert.equal((await client(app.base)("POST", "/auth/reset", { token, password: "another-long-password" })).status, 200);
    assert.equal((await client(app.base)("POST", "/auth/reset", { token, password: "another-long-password" })).status, 400);
    assert.equal((await erin.call("GET", "/me")).status, 401);
  });

  test("export then deletion removes the account and its private workspace", async () => {
    const fay = await account("fay@example.test");
    await fay.call("POST", `/workspaces/${fay.ws}/documents`, { title: "Mine" });
    assert.equal((await fay.call("GET", "/account/export")).body.workspaces[0].documents[0].title, "Mine");
    assert.equal((await fay.call("POST", "/account/delete", { password: "wrong" })).status, 403);
    assert.equal((await fay.call("POST", "/account/delete", { password })).status, 200);
    assert.equal((await client(app.base)("POST", "/auth/login", { email: fay.email, password })).status, 401);
  });

  test("repeated sign-in failures are rate limited", async () => {
    let status = 0;
    for (let i = 0; i < 10; i++) status = (await client(app.base)("POST", "/auth/login", { email: "nobody@example.test", password: "x" })).status;
    assert.equal(status, 429);
  });
});
