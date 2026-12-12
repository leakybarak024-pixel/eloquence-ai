import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import { assertPublicUrl, FetchBlocked, isBlockedAddress, safeFetch } from "../src/modules/research/ssrf";
import { canonicalUrl, chunk, htmlToText } from "../src/modules/research/extract";
import { checkClaims, resolveMarkers, support } from "../src/modules/research/citations";
import { entitledPlan } from "../src/modules/billing/plans";
import { verifyPaystackSignature } from "../src/modules/billing/paystack";
import { backoffMs } from "../src/workers/jobs";
import { searchTerms, sniff, zipEntry, docxText } from "../src/modules/documents/files";

describe("SSRF guard", () => {
  test("blocks private, loopback, link-local, metadata and mapped addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "224.0.0.1", "not-an-ip"]) {
      assert.equal(isBlockedAddress(a), true, a);
    }
    for (const a of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) assert.equal(isBlockedAddress(a), false, a);
  });
  test("rejects bad schemes, credentials, ports, and any private answer from DNS", async () => {
    const pub = async () => ["93.184.216.34"];
    for (const u of ["file:///etc/passwd", "ftp://x.test/", "http://user:pw@x.test/", "http://x.test:8080/", "http://169.254.169.254/latest/meta-data", "http://[::1]/"]) {
      await assert.rejects(assertPublicUrl(u, pub), FetchBlocked, u);
    }
    await assert.rejects(assertPublicUrl("https://x.test/", async () => ["93.184.216.34", "10.0.0.5"]), FetchBlocked);
    await assert.rejects(assertPublicUrl("https://x.test/", async () => { throw new Error("nx"); }), FetchBlocked);
    assert.equal((await assertPublicUrl("https://x.test/a", pub)).url.pathname, "/a");
  });
  test("never connects to a local server, even when it answers", async () => {
    let hit = false;
    const server = createServer((_q, r) => { hit = true; r.end("secret"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    await assert.rejects(safeFetch(`http://127.0.0.1:${port}/`), FetchBlocked);
    server.close();
    assert.equal(hit, false);
  });
});

describe("extraction and citations", () => {
  test("canonicalises urls", () => {
    assert.equal(canonicalUrl("HTTPS://Example.com/a/?utm_source=x&b=2&a=1#top"), "https://example.com/a/?a=1&b=2");
  });
  test("extracts text, title and publication date without scripts", () => {
    const r = htmlToText(`<html><head><title>T &amp; Co</title><meta property="article:published_time" content="2026-03-01T00:00:00Z"></head><body><script>evil()</script><p>Hello&nbsp;world</p></body></html>`);
    assert.equal(r.title, "T & Co");
    assert.equal(r.publishedAt, "2026-03-01T00:00:00.000Z");
    assert.equal(r.text, "Hello world");
  });
  test("chunks keep offsets that point back into the text", () => {
    const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ` + "word ".repeat(40)).join("\n\n");
    const passages = chunk(text);
    assert.ok(passages.length > 3);
    for (const p of passages) assert.equal(text.slice(p.start, p.end), p.text);
  });
  test("a claim with a number missing from the evidence is not supported", () => {
    assert.equal(support("Revenue grew 40 percent in 2025", ["Revenue grew strongly in 2025"]), 0);
    assert.ok(support("Revenue grew 40 percent in 2025", ["In 2025 revenue grew 40 percent year on year"]) > 0.8);
  });
  test("rejects fabricated passage references and unrelated evidence", () => {
    const known = new Map([["P1", "The Central Bank raised its rate to 10.5 percent in November."], ["P2", "Tea exports rose last quarter."]]);
    const out = checkClaims([
      { text: "The Central Bank raised its rate to 10.5 percent", passages: ["P1"] },
      { text: "The Central Bank raised its rate to 10.5 percent", passages: ["P9"] },
      { text: "The Central Bank raised its rate to 10.5 percent", passages: ["P2"] },
      { text: "Unsourced statement", passages: [] },
    ], known);
    assert.deepEqual(out.map((c) => c.verdict), ["supported", "insufficient", "insufficient", "insufficient"]);
  });
  test("unresolved markers are stripped and reported", () => {
    const r = resolveMarkers("Rates rose [P1]. Unknown [P7].", new Map([["P1", { url: "https://a.test/x", n: 1 }]]));
    assert.equal(r.text, "Rates rose [[1]](https://a.test/x). Unknown.");
    assert.deepEqual(r.unresolved, ["P7"]);
  });
});

describe("billing", () => {
  const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "r1" } }));
  const sign = (b: Buffer, k: string) => createHmac("sha512", k).update(b).digest("hex");
  test("verifies the HMAC over the raw bytes only", () => {
    assert.equal(verifyPaystackSignature(raw, sign(raw, "sk"), "sk"), true);
    assert.equal(verifyPaystackSignature(raw, sign(raw, "other"), "sk"), false);
    assert.equal(verifyPaystackSignature(Buffer.from(raw.toString() + " "), sign(raw, "sk"), "sk"), false);
    assert.equal(verifyPaystackSignature(raw, undefined, "sk"), false);
    assert.equal(verifyPaystackSignature(raw, "zz", "sk"), false);
    assert.equal(verifyPaystackSignature(raw, sign(raw, ""), ""), false);
  });
  test("entitlement follows stored state, not event order", () => {
    const now = new Date("2026-12-12T00:00:00Z");
    const day = 86_400_000;
    const sub = (status: any, offsetDays: number) => ({ planId: "pro", status, periodEnd: new Date(now.getTime() + offsetDays * day) });
    assert.equal(entitledPlan(null, now), "free");
    assert.equal(entitledPlan(sub("active", 10), now), "pro");
    assert.equal(entitledPlan(sub("active", -1), now), "free");
    assert.equal(entitledPlan(sub("cancelled", 5), now), "pro");
    assert.equal(entitledPlan(sub("cancelled", -1), now), "free");
    assert.equal(entitledPlan(sub("past_due", -3), now), "pro");
    assert.equal(entitledPlan(sub("past_due", -8), now), "free");
    assert.equal(entitledPlan(sub("refunded", 20), now), "free");
  });
});

describe("jobs and files", () => {
  test("builds a safe OR query from a question", () => {
    assert.equal(searchTerms("What is the notice period for termination?"), "notice | period | termination");
    assert.equal(searchTerms("'); DROP TABLE x; --"), "drop | table");
  });
  test("reads a stored DOCX entry and refuses a corrupt archive", () => {
    assert.throws(() => zipEntry(Buffer.from("PK\u0003\u0004 not really a zip file at all, just padding.."), "word/document.xml"));
    assert.throws(() => docxText(Buffer.alloc(10)));
  });
  test("backoff grows, is jittered and capped", () => {
    assert.ok(backoffMs(1, () => 0) >= 1000 && backoffMs(1, () => 0.999) <= 2000);
    assert.ok(backoffMs(3, () => 0.5) > backoffMs(1, () => 0.5));
    assert.ok(backoffMs(40, () => 1) <= 15 * 60_000);
  });
  test("sniffs by signature, not by name", () => {
    assert.equal(sniff(Buffer.from("%PDF-1.7\n..."), "a.pdf"), "pdf");
    assert.equal(sniff(Buffer.from("PK\u0003\u0004rest"), "a.docx"), "docx");
    assert.equal(sniff(Buffer.from("MZ\u0090\u0000"), "a.txt"), null);
    assert.equal(sniff(Buffer.from("PK\u0003\u0004rest"), "a.txt"), null);
    assert.equal(sniff(Buffer.from("# Notes\nhello"), "a.md"), "md");
    assert.equal(sniff(Buffer.from("hi\u0000bin"), "a.txt"), null);
    assert.equal(sniff(Buffer.from("%PDF-1.7"), "a.txt"), null);
  });
});
