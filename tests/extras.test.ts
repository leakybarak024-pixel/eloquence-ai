import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { adminUrl, client, fakeProvider, resetDatabase, startApp } from "./helpers";
import { createDb } from "../src/server/db";
import { loadConfig } from "../src/server/config";
import { claim } from "../src/workers/jobs";
import { documentHandlers } from "../src/modules/documents/handlers";
import { s3Storage, signV4 } from "../src/modules/documents/storage";
import { fuse } from "../src/modules/ai/embeddings";
import { ocrPdf, splitPages } from "../src/modules/documents/ocr";
import { publishOutbox } from "../src/server/outbox";

const listen = (server: ReturnType<typeof createServer>) => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));

describe("pure pieces", () => {
  test("SigV4 matches the AWS documented example", () => {
    const h = signV4({
      method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", headers: { range: "bytes=0-9" }, now: new Date("2013-05-24T00:00:00Z"),
    });
    assert.match(h.authorization!, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  });
  test("rank fusion rewards agreement between lists", () => {
    assert.deepEqual(fuse([[1, 2, 3], [3, 4]]).slice(0, 2), [3, 1]);
    assert.deepEqual(fuse([[], []]), []);
  });
  test("OCR page markers are split and kept in order", () => {
    assert.deepEqual(splitPages("=== PAGE 1 ===\nHello\n=== PAGE 2 ===\nWorld"), ["Hello", "World"]);
    assert.deepEqual(splitPages("no markers here"), ["no markers here"]);
  });
  test("object storage round-trips through a signed, path-style, random-key request", async () => {
    const objects = new Map<string, Buffer>(); const seen: any[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, sse: req.headers["x-amz-server-side-encryption"] });
      if (req.method === "PUT") { objects.set(req.url!, Buffer.concat(chunks)); return void res.writeHead(200).end(); }
      if (req.method === "GET") { const o = objects.get(req.url!); return void (o ? res.writeHead(200).end(o) : res.writeHead(404).end()); }
      objects.delete(req.url!); res.writeHead(204).end();
    });
    const port = await listen(server);
    try {
      const s = s3Storage({ S3_ENDPOINT: `http://127.0.0.1:${port}`, S3_BUCKET: "b", S3_REGION: "auto", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s", S3_SSE: "true" });
      const key = await s.put(Buffer.from("hello"));
      assert.match(key, /^[0-9a-f]{2}\/[0-9a-f]{64}$/);
      assert.equal((await s.get(key)).toString(), "hello");
      await s.remove(key);
      await assert.rejects(s.get(key));
      assert.ok(seen.every((r) => r.auth?.startsWith("AWS4-HMAC-SHA256 Credential=k/")));
      assert.equal(seen[0].sse, "AES256");
      await assert.rejects(s.get("../etc/passwd"));
    } finally { server.close(); }
  });
  test("model OCR returns pages and usage, and refuses long scans", async () => {
    const body: any[] = [];
    const server = createServer(async (req, res) => {
      let raw = ""; for await (const c of req) raw += c; body.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ content: [{ type: "text", text: "=== PAGE 1 ===\nScanned notice period is thirty days.\n=== PAGE 2 ===\nSecond page text." }], usage: { input_tokens: 900, output_tokens: 40 }, stop_reason: "end_turn" }));
    });
    const port = await listen(server);
    try {
      const cfg = { AI_PROVIDER: "anthropic" as const, AI_API_KEY: "k", AI_MODEL: "m", AI_BASE_URL: `http://127.0.0.1:${port}`, OCR_MAX_PAGES: 2 };
      const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type /Page>>endobj\n");
      const r = await ocrPdf(pdf, cfg);
      assert.equal(r.pages.length, 2); assert.equal(r.tokens, 940);
      assert.equal(body[0].messages[0].content[0].type, "document");
      await assert.rejects(ocrPdf(Buffer.from("%PDF-1.4\n" + "<</Type /Page>>".repeat(5)), cfg), /limited to 2/);
    } finally { server.close(); }
  });
});

describe("embeddings, outbox, metrics", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL" }, () => {
  let provider: Awaited<ReturnType<typeof fakeProvider>>;
  let embedServer: ReturnType<typeof createServer>;
  let app: Awaited<ReturnType<typeof startApp>>;
  let owner: pg.Client; let workerDb: ReturnType<typeof createDb>;
  let env: Record<string, string>;
  const password = "a-long-test-password";
  // Two-topic fake: anything about ending a contract points one way, everything else the other. No keyword overlap needed.
  const vec = (t: string) => (/notice|ended|end the|terminate|thirty/i.test(t) ? [1, 0.05] : [0.05, 1]);

  before(async () => {
    await resetDatabase();
    embedServer = createServer(async (req, res) => {
      let raw = ""; for await (const c of req) raw += c;
      const { input } = JSON.parse(raw) as { input: string[] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: vec(t) })) }));
    });
    const embedPort = await listen(embedServer);
    provider = await fakeProvider();
    env = { ALLOW_UNSCANNED_UPLOADS: "true", EMBEDDING_API_KEY: "e", EMBEDDING_MODEL: "fake-2d", EMBEDDING_BASE_URL: `http://127.0.0.1:${embedPort}`, METRICS_TOKEN: "metrics-token-123", OCR_PROVIDER: "none" };
    app = await startApp(provider.url, 0, env);
    owner = new pg.Client({ connectionString: adminUrl }); await owner.connect();
    workerDb = createDb(process.env.DATABASE_WORKER_URL!);
  });
  after(async () => { await workerDb?.close(); await owner?.end(); await app?.close(); provider?.close(); embedServer?.close(); });

  test("a paraphrased question finds the passage by meaning, and tenant filtering still applies", async () => {
    const call = client(app.base);
    await call("POST", "/auth/signup", { name: "Ann", email: "ann@example.test", password });
    const tok = [...app.outbox].reverse().find((m) => m.to === "ann@example.test")!.text.match(/\/#\/verify\/([\w-]+)/)![1];
    await call("POST", "/auth/verify", { token: tok }); await call("POST", "/auth/login", { email: "ann@example.test", password });
    const me = (await call("GET", "/me")).body;
    assert.equal(me.features.semanticSearch, true); assert.equal(me.features.billing, false); assert.equal(me.admin, false);
    const ws = me.workspaces[0].id;
    const login = await fetch(`${app.base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "eloquence" }, body: JSON.stringify({ email: "ann@example.test", password }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const up = await fetch(`${app.base}/api/v1/workspaces/${ws}/files?name=terms.txt`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-requested-with": "eloquence", cookie }, body: new Uint8Array(Buffer.from("The notice period is thirty days.\n\nPayment is due on the first of each month.")) });
    assert.equal(up.status, 200);
    const job = await claim(workerDb, "test-worker");
    assert.equal(job?.kind, "document.ingest");
    await documentHandlers["document.ingest"]!(job!, { db: workerDb, config: loadConfig({ NODE_ENV: "test", APP_SECRET: "t".repeat(40), DATABASE_URL: "x", STORAGE_DIR: process.env.TEST_STORAGE_DIR ?? "./.test-storage", ...env }), isCancelled: () => false });
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM chunk_embeddings")).rows[0].n, 1);
    assert.equal((await owner.query("SELECT status FROM document_files")).rows[0].status, "ready");

    const found = await call("POST", `/workspaces/${ws}/knowledge/search`, { question: "How soon can the agreement be ended?" });
    assert.equal(found.status, 200);
    assert.ok(found.body.results.some((r: any) => /thirty days/.test(r.text)), "semantic hit expected");
    assert.equal(found.body.semantic, true);
    // Someone else's workspace id returns nothing, even though the vector is a perfect match.
    const other = client(app.base);
    await other("POST", "/auth/signup", { name: "Bo", email: "bo@example.test", password });
    const t2 = [...app.outbox].reverse().find((m) => m.to === "bo@example.test")!.text.match(/\/#\/verify\/([\w-]+)/)![1];
    await other("POST", "/auth/verify", { token: t2 }); await other("POST", "/auth/login", { email: "bo@example.test", password });
    assert.equal((await other("POST", `/workspaces/${ws}/knowledge/search`, { question: "How soon can the agreement be ended?" })).status, 404);
  });

  test("outbox events are written with the change and delivered once, signed", async () => {
    const pending = (await owner.query("SELECT type FROM outbox_events WHERE published_at IS NULL ORDER BY id")).rows.map((r) => r.type);
    assert.ok(pending.includes("file.uploaded") && pending.includes("file.ready"), pending.join());
    const received: { sig: string; body: string }[] = [];
    const sink = createServer(async (req, res) => { let b = ""; for await (const c of req) b += c; received.push({ sig: String(req.headers["x-eloquence-signature"]), body: b }); res.writeHead(200).end(); });
    const port = await listen(sink);
    try {
      const cfg = { OUTBOX_WEBHOOK_URL: `http://127.0.0.1:${port}`, OUTBOX_WEBHOOK_SECRET: "s".repeat(20) };
      assert.ok((await publishOutbox(workerDb, cfg)) >= 2);
      assert.equal(await publishOutbox(workerDb, cfg), 0);
      assert.equal(received[0]!.sig, createHmac("sha256", cfg.OUTBOX_WEBHOOK_SECRET).update(received[0]!.body).digest("hex"));
      // A failing consumer leaves events pending for retry.
      await owner.query("INSERT INTO outbox_events (type) VALUES ('test.retry')");
      sink.close(); await new Promise((r) => setTimeout(r, 50));
      await assert.rejects(publishOutbox(workerDb, cfg));
      assert.equal((await owner.query("SELECT count(*)::int AS n FROM outbox_events WHERE published_at IS NULL")).rows[0].n, 1);
    } finally { sink.close(); }
  });

  test("metrics need the token and expose queue health, not content", async () => {
    assert.equal((await fetch(`${app.base}/api/metrics`)).status, 404);
    assert.equal((await fetch(`${app.base}/api/metrics`, { headers: { authorization: "Bearer wrong-token-xxxxx" } })).status, 404);
    const ok = await fetch(`${app.base}/api/metrics`, { headers: { authorization: "Bearer metrics-token-123" } });
    assert.equal(ok.status, 200);
    const text = await ok.text();
    assert.match(text, /eloquence_jobs\{status="queued"\}/); assert.match(text, /eloquence_http_requests_total/);
    assert.ok(!/ann@example/.test(text));
  });
});
