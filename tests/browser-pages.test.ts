import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { chromium } from "playwright";
import { adminUrl, client, fakeProvider, resetDatabase, startApp } from "./helpers";
import { createDb } from "../src/server/db";
import { loadConfig } from "../src/server/config";
import { claim } from "../src/workers/jobs";
import { documentHandlers } from "../src/modules/documents/handlers";

test("browser: research, knowledge, billing and operator screens", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL", timeout: 120_000 }, async () => {
  await resetDatabase();
  const provider = await fakeProvider();
  const env = { ALLOW_UNSCANNED_UPLOADS: "true", SEARCH_PROVIDER: "none" };
  const app = await startApp(provider.url, 0, env);
  const owner = new pg.Client({ connectionString: adminUrl }); await owner.connect();
  const workerDb = createDb(process.env.DATABASE_WORKER_URL!);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/40[14]|404/.test(m.text()) && errors.push(m.text()));
  const shot = async (n: string) => process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/${n}.png` }));
  try {
    const email = "pages@example.test", password = "a-long-test-password";
    const call = client(app.base);
    await call("POST", "/auth/signup", { name: "Page Tester", email, password });
    await call("POST", "/auth/verify", { token: app.outbox[0]!.text.match(/verify\/([\w-]+)/)![1] });
    await page.goto(app.base + "/#/login");
    await page.getByLabel("Email").fill(email); await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByText("A blank page").waitFor();

    // Research is honestly off when no search provider exists.
    await page.getByRole("link", { name: "Research" }).click();
    await page.getByText("Research is not switched on").waitFor();
    await shot("research-off");

    // Knowledge: upload, wait for the worker, find passages.
    await page.getByRole("link", { name: "Knowledge" }).click();
    await page.getByText("No files yet").waitFor();
    await page.setInputFiles("input[type=file]", { name: "contract.txt", mimeType: "text/plain", buffer: Buffer.from("The notice period is thirty days.\n\nInvoices are payable within fourteen days of receipt.") });
    await page.getByText("contract.txt").waitFor();
    await page.getByText("scanning").waitFor();
    const job = await claim(workerDb, "browser-worker");
    assert.equal(job?.kind, "document.ingest");
    await documentHandlers["document.ingest"]!(job!, { db: workerDb, config: loadConfig({ NODE_ENV: "test", APP_SECRET: "t".repeat(40), DATABASE_URL: "x", STORAGE_DIR: process.env.TEST_STORAGE_DIR ?? "./.test-storage", ...env }), isCancelled: () => false });
    await page.locator(".pill.ok", { hasText: "ready" }).waitFor({ timeout: 10_000 }); // the page polls
    await page.getByLabel("Question").fill("notice period");
    await page.getByRole("button", { name: "Find passages" }).click();
    await page.getByText(/thirty days/).waitFor();
    await shot("knowledge");
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByText("No files yet").waitFor();

    // Billing tab shows the real plan and allowance; no operator link for ordinary users.
    await page.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("tab", { name: "Billing" }).click();
    await page.getByText("Current plan").waitFor();
    await page.getByRole("progressbar").waitFor();
    await shot("billing");
    assert.equal(await page.getByRole("link", { name: "Operator" }).count(), 0);
    await page.goto(app.base + "/#/admin");
    await page.getByText("A blank page").waitFor(); // falls through to the home page, not the console

    // Make this user an operator: the link appears and the console loads real counts.
    await owner.query("INSERT INTO platform_admins (user_id) SELECT id FROM users WHERE email = $1", [email]);
    await page.reload();
    await page.getByRole("link", { name: "Operator" }).click();
    await page.getByRole("heading", { name: "Operator console" }).waitFor();
    await page.getByRole("tab", { name: "Jobs" }).click();
    await page.getByRole("button", { name: "dead" }).waitFor();
    await shot("operator");

    await page.setViewportSize({ width: 390, height: 800 });
    for (const route of ["knowledge", "research", "settings", "admin"]) {
      await page.goto(`${app.base}/#/${route}`);
      await page.waitForTimeout(250);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `no sideways scroll on mobile: ${route}`);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); await workerDb.close(); await owner.end(); await app.close(); provider.close();
  }
});
