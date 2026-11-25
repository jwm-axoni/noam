// Browser run for the Needs review inbox (picked option B, list + preview).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-review.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`:
//    one owner, notes in team folders, and a freshness row per flagged note.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web and the interval
//    sweep off (FRESHNESS_SWEEP_MINUTES=0), so the seeded states hold.
// 3. Drives headless Chromium: signs in; the sidebar's "Inbox" row
//    shows the server's total; it opens /v/<vault>/review; the chips carry
//    the per-state counts; the list is ordered overdue first and a fresh note
//    is absent; selecting a page shows its breadcrumb, pill, "approved … by …"
//    line and plain-language reasons; a chip filters the list; "Still
//    accurate" removes the page here and on the server (the note is re-swept)
//    and drops the badge by one; Snooze (14 days) removes another and records
//    a snooze; "Open and edit" opens the note; a reload keeps the result. At
//    390 px the list and the preview take turns with a Back button.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-review).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4320).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_review";
const PORT = Number(process.env.WEB_E2E_PORT || 4320);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-review");
const WEB_APP_DIR = join(desktopDir, "dist-web");

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

const migrate = spawnSync("pnpm", ["exec", "tsx", "src/db/migrate.ts"], { cwd: serverDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8" });
if (migrate.status !== 0) {
  console.error(migrate.stdout, migrate.stderr);
  process.exit(1);
}
const seedRun = spawnSync("pnpm", ["exec", "tsx", "scripts/web-e2e-review-seed.ts"], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL },
  encoding: "utf8",
});
if (seedRun.status !== 0) {
  console.error(seedRun.stdout, seedRun.stderr);
  process.exit(1);
}
const seed = JSON.parse(seedRun.stdout.trim().split("\n").pop());
const byTitle = Object.fromEntries(seed.notes.map((n) => [n.title, n]));
const db = new pg.Pool({ connectionString: DATABASE_URL });

const server = spawn("pnpm", ["exec", "tsx", "src/index.ts"], {
  cwd: serverDir,
  env: {
    ...process.env,
    DATABASE_URL,
    PORT: String(PORT),
    HOCUSPOCUS_PORT: String(PORT + 1),
    BETTER_AUTH_URL: ORIGIN,
    WEB_APP_DIR,
    FRESHNESS_SWEEP_MINUTES: "0",
    FACTORY_TRIGGER_POLL_SECONDS: "0",
    NODE_ENV: "development",
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

async function waitForHealth(ms = 30000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      if ((await fetch(`${ORIGIN}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${serverLog}`);
}

const problems = [];
let browser;
let exitCode = 0;
try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });

  const badge = page.locator(".web-side-nav-row", { hasText: "Inbox" }).locator(".web-sec-count");
  await badge.waitFor({ timeout: 15000 });
  check("sidebar Needs review badge shows the server's total", (await badge.innerText()).trim().startsWith("6"), await badge.innerText());

  await page.locator(".web-side-nav-row", { hasText: "Inbox" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  await page.locator(".web-review-item").first().waitFor({ timeout: 15000 });
  check("the row is marked current", (await page.locator(".web-side-nav-row.is-active").count()) === 1);
  check("top bar names the page", (await page.locator(".web-crumb-page").innerText()).includes("Needs review"));
  check("no note rail on the inbox", (await page.locator(".web-rail").count()) === 0);

  const chips = await page.locator(".web-review-chip").allInnerTexts();
  check(
    "chips carry the per-state counts",
    JSON.stringify(chips.map((c) => c.replace(/\s+/g, " ").trim())) ===
      JSON.stringify(["All 6", "Overdue 2", "Stale 2", "Not approved 1", "Due soon 1"]),
    JSON.stringify(chips),
  );
  const titles = await page.locator(".web-review-item-title").allInnerTexts();
  check("overdue first, fresh note absent", titles[0] === "Expense reimbursement" && !titles.includes("Welcome") && titles.length === 6, JSON.stringify(titles));

  await page.locator(".web-review-item", { hasText: "On-call rota" }).click();
  await page.locator(".web-review-preview h2", { hasText: "On-call rota" }).waitFor();
  await page.locator(".web-review-status", { hasText: "approved" }).waitFor({ timeout: 10000 });
  const crumb = await page.locator(".web-review-crumb").innerText();
  check("preview breadcrumb is the folders", crumb === "Engineering / Runbooks", crumb);
  const status = await page.locator(".web-review-status").innerText();
  check("preview shows pill and 'approved … by Maya Chen'", status.includes("Stale") && /approved \w+ \d+ by Maya Chen/.test(status), status);
  const reasons = await page.locator(".web-review-reason").allInnerTexts();
  check(
    "reasons are plain sentences",
    reasons.length === 2 && reasons[0].includes("changed after it was approved") && /Its review is due \w+ \d+/.test(reasons[1]),
    JSON.stringify(reasons),
  );
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "review-desktop-1440.png") });

  await page.locator(".web-review-chip", { hasText: "Stale" }).click();
  const staleTitles = await page.locator(".web-review-item-title").allInnerTexts();
  check("Stale chip filters the list", JSON.stringify(staleTitles) === JSON.stringify(["On-call rota", "VPN setup on a new laptop"]), JSON.stringify(staleTitles));
  await page.locator(".web-review-chip", { hasText: "All" }).click();

  // Still accurate on the selected page.
  await page.locator(".web-review-item", { hasText: "On-call rota" }).click();
  await page.getByRole("button", { name: "Still accurate" }).click();
  await page.waitForFunction(() => ![...document.querySelectorAll(".web-review-item-title")].some((e) => e.textContent === "On-call rota"), null, { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector(".web-sections .web-sec-count")?.textContent?.startsWith("5 "), null, { timeout: 10000 });
  check("Still accurate removes the page and drops the badge to 5", true);
  const { rows: reviews } = await db.query("SELECT action FROM note_reviews WHERE doc_id = $1", [byTitle["On-call rota"].docId]);
  check("server recorded still_accurate", reviews.length === 1 && reviews[0].action === "still_accurate", JSON.stringify(reviews));
  const selectedAfter = await page.locator(".web-review-preview h2").innerText();
  check("selection moves to the page that took its place", selectedAfter === "VPN setup on a new laptop", selectedAfter);

  // Snooze 14 days on the newly selected page.
  await page.getByRole("button", { name: "Snooze" }).click();
  await page.getByRole("menuitem", { name: "Snooze 14 days" }).click();
  await page.waitForFunction(() => document.querySelector(".web-sections .web-sec-count")?.textContent?.startsWith("4 "), null, { timeout: 10000 });
  const { rows: snoozes } = await db.query(
    "SELECT action, round(extract(epoch FROM snoozed_until - created_at) / 86400) AS days FROM note_reviews WHERE doc_id = $1",
    [byTitle["VPN setup on a new laptop"].docId],
  );
  check("server recorded a 14-day snooze", snoozes.length === 1 && snoozes[0].action === "snooze" && Number(snoozes[0].days) === 14, JSON.stringify(snoozes));

  await page.reload({ waitUntil: "load" });
  await page.locator(".web-review-item").first().waitFor({ timeout: 15000 });
  const afterReload = await page.locator(".web-review-item-title").allInnerTexts();
  check("a reload keeps the result", afterReload.length === 4 && !afterReload.includes("On-call rota") && !afterReload.includes("VPN setup on a new laptop"), JSON.stringify(afterReload));
  await page.screenshot({ path: join(SHOTS, "review-after-actions-1440.png") });

  // Open and edit → the note.
  await page.locator(".web-review-item", { hasText: "Parental leave" }).click();
  await page.getByRole("button", { name: "Open and edit" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Parental leave"].docId}`, { timeout: 15000 });
  check("Open and edit opens the note", true);

  // The vault's id in the URL settles on its slug, like note links.
  await page.goto(`${ORIGIN}/v/${seed.vaultId}/review`, { waitUntil: "load" });
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  check("/v/<vault id>/review settles on the slug URL", true);
  await page.locator(".web-side-nav-row", { hasText: "Inbox" }).locator(".web-sec-count").waitFor({ timeout: 15000 });
  const linkName = await page.locator(".web-side-nav-row", { hasText: "Inbox" }).evaluate((el) => el.textContent);
  check("the row's text reads 'Inbox 4 to review' for a screen reader", /Inbox\s*4 to review/.test(linkName), linkName);
  check("chips are toggle buttons", (await page.locator('.web-review-chip[aria-pressed="true"]').count()) === 1);

  // Dark theme.
  await page.goto(`${ORIGIN}/v/sample-org/review`, { waitUntil: "load" });
  await page.locator(".web-review-item").first().waitFor({ timeout: 15000 });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "review-dark-1440.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Phone: list, then preview with Back.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org/review`, { waitUntil: "load" });
  await p2.locator(".web-review-item").first().waitFor({ timeout: 15000 });
  check("phone: the preview is hidden until a page is picked", !(await p2.locator(".web-review-preview").isVisible()));
  await p2.screenshot({ path: join(SHOTS, "review-phone-list-390.png") });
  await p2.locator(".web-review-item", { hasText: "Acceptable use of AI tools" }).click();
  await p2.locator(".web-review-preview h2", { hasText: "Acceptable use of AI tools" }).waitFor();
  check("phone: picking a page shows its preview alone", !(await p2.locator(".web-review-list").isVisible()));
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "review-phone-preview-390.png") });
  await p2.getByRole("button", { name: "All pages" }).click();
  check("phone: Back returns to the list", await p2.locator(".web-review-list").isVisible());
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  check("phone: no horizontal scroll", !overflow);

  check("no page or console errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
