import assert from "node:assert/strict";
import { test } from "node:test";
import { createRobotsCheck, isAllowed, parseRobots } from "../src/modules/research/robots";
import { FetchBlocked } from "../src/modules/research/ssrf";

test("robots: our own group replaces the wildcard group", () => {
  const file = "User-agent: *\nDisallow: /\n\nUser-agent: EloquenceResearchBot\nDisallow: /private\n";
  const rules = parseRobots(file);
  assert.ok(isAllowed(rules, "/article"));
  assert.ok(!isAllowed(rules, "/private/page"));
});

test("robots: longest rule wins, with wildcards and end anchors", () => {
  const rules = parseRobots("User-agent: *\nDisallow: /docs\nAllow: /docs/public\nDisallow: /*.pdf$\nDisallow:\n");
  assert.ok(!isAllowed(rules, "/docs/internal"));
  assert.ok(isAllowed(rules, "/docs/public/a"));
  assert.ok(!isAllowed(rules, "/files/report.pdf"));
  assert.ok(isAllowed(rules, "/files/report.pdf?page=2"));
});

test("robots: a pattern full of wildcards finishes quickly", () => {
  const started = Date.now();
  assert.ok(isAllowed(parseRobots(`User-agent: *\nDisallow: /${"*a".repeat(200)}b`), `/${"a".repeat(5000)}`));
  assert.ok(Date.now() - started < 500);
});

test("robots: missing file allows, server or network failure blocks, result is cached", async () => {
  const page = new URL("https://x.test/page");
  const failing = (error: Error) => createRobotsCheck(async () => { throw error; });
  assert.ok(await failing(new FetchBlocked("HTTP 404"))(page));
  assert.ok(!(await failing(new FetchBlocked("HTTP 503"))(page)));
  assert.ok(!(await failing(new Error("timeout"))(page)));
  let loads = 0;
  const check = createRobotsCheck(async () => (loads++, "User-agent: *\nDisallow: /no"));
  assert.ok(await check(page));
  assert.ok(!(await check(new URL("https://x.test/no"))));
  assert.equal(loads, 1);
});
