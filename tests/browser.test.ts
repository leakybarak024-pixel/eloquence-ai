import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { adminUrl, fakeProvider, resetDatabase, startApp } from "./helpers";

test("browser journey: sign up, verify, write, use AI, review, reload", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL", timeout: 90_000 }, async () => {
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
    const email = "writer@example.test", password = "a-long-test-password";
    await page.goto(app.base + "/#/signup");
    await page.getByLabel("Name").fill("Test Writer");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel(/Password/).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByText("Check your email").waitFor();
    const token = app.outbox[0]!.text.match(/verify\/([\w-]+)/)![1];
    await page.goto(`${app.base}/#/verify/${token}`);
    await page.getByRole("button", { name: "Verify my email" }).click();
    await page.getByText("Verified.").waitFor();
    await page.goto(app.base + "/#/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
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
