// Browser run for the Inbox on the review seed (pages that are only due a check).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-review.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`:
//    one owner, notes in team folders, and a freshness row per flagged note.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web and the interval
//    sweep off (FRESHNESS_SWEEP_MINUTES=0), so the seeded states hold.
// 3. Drives headless Chromium: signs in; the sidebar's "Inbox" row shows the
//    server's total; it opens /v/<vault>/review, where the Inbox is the middle
//    list; the chips carry the counts (nothing to sort here); the rows are
//    ordered overdue first and a fresh note is absent; a row says why it is
//    here in plain sentences with its state; "Still accurate" removes the page
//    here and on the server (the note is re-swept) and drops the number by one;
//    Snooze (14 days) removes another and records a snooze; a reload keeps the
//    result; a row opens the page with the Inbox still beside it. At 390 px the
//    Inbox takes the screen, an opened page covers it and Back returns.
//    (To sort, approvals and the type menu are `web-e2e-inbox.mjs`, demo seed.)
//    In Graphite: the Serenity theme draws the quiet column instead (web-e2e-list-serenity.mjs).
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
  // This run proves option A's rows (the reasons in sentences, the strips, the chips as toggle buttons),
  // which every colour theme draws except Serenity: its quiet column (PR 3b) is proven, with Snooze and
  // Still accurate, by web-e2e-list-serenity.mjs. So every window here starts in Graphite.
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const ctx = await newContext(options);
    await ctx.addInitScript(() => localStorage.setItem("noam-theme-preset", "graphite"));
    return ctx;
  };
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
  check("the sidebar's Inbox number is the server's total", (await badge.innerText()).trim().startsWith("6"), await badge.innerText());

  const inbox = (pg) => pg.locator(".web-inbox-col");
  const rows = (pg) => inbox(pg).locator(".web-inbox-row");
  const row = (pg, name) => rows(pg).filter({ has: pg.locator(".web-inbox-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
  const names = (pg) => inbox(pg).locator(".web-inbox-name").allInnerTexts();
  const chipTexts = async (pg) => (await inbox(pg).locator(".web-review-chip").allInnerTexts()).map((c) => c.replace(/\s+/g, " ").trim());
  const waitBadge = (n) => page.waitForFunction((want) => document.querySelector(".web-sections .web-sec-count")?.textContent?.startsWith(`${want} `), n, { timeout: 10000 });

  await page.locator(".web-side-nav-row", { hasText: "Inbox" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  await rows(page).first().waitFor({ timeout: 15000 });
  check("the row is marked current", (await page.locator(".web-side-nav-row.is-active").count()) === 1);
  check("top bar names the page", (await page.locator(".web-crumb-page").innerText()).includes("Inbox"));
  check("no note rail on the inbox", (await page.locator(".web-rail").count()) === 0);
  check("the page column waits for a pick", /Pick a page on the left/.test(await page.locator(".web-inbox-main").innerText()));

  check("chips carry the counts", JSON.stringify(await chipTexts(page)) === JSON.stringify(["All 6", "To sort 0", "To approve 6"]), JSON.stringify(await chipTexts(page)));
  const titles = await names(page);
  check("overdue first, fresh note absent", titles[0] === "Expense reimbursement" && !titles.includes("Welcome") && titles.length === 6, JSON.stringify(titles));

  const rota = (await row(page, "On-call rota").innerText()).replace(/\s+/g, " ");
  check(
    "a row says why it is here in plain sentences, with its state and both actions",
    rota.includes("changed after it was approved") && /Its review is due \w+ \d+/.test(rota) && rota.includes("Stale") && rota.includes("Snooze") && rota.includes("Still accurate"),
    rota,
  );
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "review-desktop-1440.png") });

  await inbox(page).locator(".web-review-chip", { hasText: "To sort" }).click();
  check("To sort is empty here and says so", (await rows(page).count()) === 0 && /Nothing to sort\./.test(await inbox(page).innerText()));
  await inbox(page).locator(".web-review-chip", { hasText: "To approve" }).click();
  check("To approve lists all six", (await rows(page).count()) === 6);
  await inbox(page).locator(".web-review-chip", { hasText: "All" }).click();

  // Still accurate, from the row.
  await row(page, "On-call rota").getByRole("button", { name: "Still accurate" }).click();
  await row(page, "On-call rota").waitFor({ state: "detached", timeout: 10000 });
  await waitBadge(5);
  check("Still accurate removes the page and drops the number to 5", true);
  const { rows: reviews } = await db.query("SELECT action FROM note_reviews WHERE doc_id = $1", [byTitle["On-call rota"].docId]);
  check("server recorded still_accurate", reviews.length === 1 && reviews[0].action === "still_accurate", JSON.stringify(reviews));

  // Snooze 14 days, from the row.
  await row(page, "VPN setup on a new laptop").getByRole("button", { name: /^Snooze / }).click();
  await page.getByRole("menuitem", { name: "Snooze 14 days" }).click();
  await waitBadge(4);
  const { rows: snoozes } = await db.query(
    "SELECT action, round(extract(epoch FROM snoozed_until - created_at) / 86400) AS days FROM note_reviews WHERE doc_id = $1",
    [byTitle["VPN setup on a new laptop"].docId],
  );
  check("server recorded a 14-day snooze", snoozes.length === 1 && snoozes[0].action === "snooze" && Number(snoozes[0].days) === 14, JSON.stringify(snoozes));

  await page.reload({ waitUntil: "load" });
  await rows(page).first().waitFor({ timeout: 15000 });
  const afterReload = await names(page);
  check("a reload keeps the result", afterReload.length === 4 && !afterReload.includes("On-call rota") && !afterReload.includes("VPN setup on a new laptop"), JSON.stringify(afterReload));
  await page.screenshot({ path: join(SHOTS, "review-after-actions-1440.png") });

  // A row opens the page beside the Inbox.
  await row(page, "Parental leave").locator(".web-inbox-open").click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Parental leave"].docId}`, { timeout: 15000 });
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  check("a row opens the page, the Inbox still beside it with the row marked", (await row(page, "Parental leave").getAttribute("class")).includes("is-selected") && (await rows(page).count()) === 4);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "review-page-open-1440.png") });

  // The vault's id in the URL settles on its slug, like note links.
  await page.goto(`${ORIGIN}/v/${seed.vaultId}/review`, { waitUntil: "load" });
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  check("/v/<vault id>/review settles on the slug URL", true);
  await page.locator(".web-side-nav-row", { hasText: "Inbox" }).locator(".web-sec-count").waitFor({ timeout: 15000 });
  const linkName = await page.locator(".web-side-nav-row", { hasText: "Inbox" }).evaluate((el) => el.textContent);
  check("the row's text reads 'Inbox 4 to approve' for a screen reader", /Inbox\s*4 to approve/.test(linkName), linkName);
  await rows(page).first().waitFor({ timeout: 15000 });
  check("chips are toggle buttons", (await inbox(page).locator('.web-review-chip[aria-pressed="true"]').count()) === 1);

  // Dark theme.
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "review-dark-1440.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Phone: the Inbox takes the screen, a page covers it, Back returns.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org/review`, { waitUntil: "load" });
  await rows(p2).first().waitFor({ timeout: 15000 });
  check("phone: the Inbox takes the screen", (await inbox(p2).evaluate((el) => Math.round(el.getBoundingClientRect().width))) === 390 && !(await p2.locator(".web-inbox-main").isVisible()));
  await p2.screenshot({ path: join(SHOTS, "review-phone-list-390.png") });
  await row(p2, "Acceptable use of AI tools").locator(".web-inbox-open").click();
  await p2.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Acceptable use of AI tools"].docId}`, { timeout: 15000 });
  await p2.locator(".cm-content").first().waitFor({ timeout: 20000 });
  check("phone: an opened page covers the Inbox", !(await inbox(p2).isVisible()));
  await p2.waitForTimeout(300);
  await p2.screenshot({ path: join(SHOTS, "review-phone-page-390.png") });
  await p2.goBack();
  await p2.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  await rows(p2).first().waitFor({ timeout: 15000 });
  check("phone: Back returns to the Inbox", await inbox(p2).isVisible());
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
