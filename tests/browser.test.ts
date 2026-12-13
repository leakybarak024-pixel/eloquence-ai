import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { adminUrl, fakeProvider, resetDatabase, startApp, testUser } from "./helpers";

test("browser journey: write, use AI, review, reload", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL", timeout: 90_000 }, async () => {
  await resetDatabase();
  const provider = await fakeProvider();
  const app = await startApp(provider.url);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !m.text().includes("401") && errors.push(m.text()));
  const shot = async (name: string) => process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }));
  try {
    // Clerk's sign-in screens need a real Clerk instance, so the browser acts as an already signed-in test user.
    const user = await testUser(app, "writer@example.test", "Test Writer");
    await page.setExtraHTTPHeaders({ "x-test-user": user.clerkId });
    await page.goto(app.base + "/#/documents");
    await page.getByText("A blank page").waitFor();
    await shot("empty");

    await page.getByRole("button", { name: "New document", exact: true }).click();
    const body = page.getByLabel("Document text (Markdown)");
    await page.getByLabel("Title").fill("Quarterly update");
    await body.fill("We will not ship before Friday.");
    await page.locator(".save.saved").waitFor();

    provider.state.reply = "We will ship before Friday.";
    await page.getByRole("button", { name: "Run on selection or document" }).click();
    await page.getByText("Check the meaning").waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await shot("review");
    await page.getByRole("button", { name: "Select all" }).click();
    await page.getByRole("button", { name: "Apply selected" }).click();
    await page.waitForFunction(() => (document.querySelector("textarea.body") as HTMLTextAreaElement).value === "We will ship before Friday.");
    await body.press("Control+z");
    assert.equal(await body.inputValue(), "We will not ship before Friday.");
    await page.locator(".save.saved").waitFor();
    await page.reload();
    await body.waitFor();
    assert.equal(await body.inputValue(), "We will not ship before Friday.");

    await page.getByRole("button", { name: "History" }).click();
    await page.getByText("Before AI edit").waitFor();
    await page.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("tab", { name: "Workspace" }).click();
    await page.getByText(/of 200,000 tokens/).waitFor();
    await page.getByRole("link", { name: "Compose" }).click();
    await page.getByRole("button", { name: "Draft" }).waitFor();

    await page.setViewportSize({ width: 390, height: 800 });
    await page.getByRole("link", { name: "Documents" }).click();
    await page.getByText("Quarterly update").click();
    await body.waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways scroll on mobile");
    await shot("mobile");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.close();
    provider.close();
  }
});