// Browser run for Page info (the note rail's outline and "Linked from").
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-info.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. As the owner: types headings (and a `#` line inside a code fence) into
//    "Parental leave" and a [[Parental leave]] link into "Travel booking
//    policy". Page info on Parental leave lists the headings, indented, not
//    the fenced line; a click moves the cursor to the heading; a new heading
//    shows without reopening; "Linked from" lists Travel booking policy with
//    its folder and opens it; a page nothing links to says so. The rail's
//    Page info is off with no note open. 390 px: no horizontal scroll.
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4385).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_info";
const PORT = Number(process.env.WEB_E2E_PORT || 4385);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-info");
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });
  const byTitle = Object.fromEntries(seed.notes.map((n) => [n.title, n]));
  const leave = byTitle["Parental leave"];
  const travel = byTitle["Travel booking policy"];

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  check("with no note open, Page info is off", await page.locator('[data-drawer-toggle="info"]').count() === 0 || (await page.locator('[data-drawer-toggle="info"]').isDisabled()));

  const editor = page.locator(".cm-content[contenteditable='true']");
  const typeAtEnd = async (text) => {
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(text);
  };

  // ── A link from Travel booking policy ─────────────────────────────────────
  await page.goto(`${ORIGIN}/v/sample-org/n/${travel.docId}`, { waitUntil: "load" });
  await editor.waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("Book"), null, { timeout: 15000 }).catch(() => {});
  await typeAtEnd("\nSee [[Parental leave]] for time off.");
  await page.waitForTimeout(400);

  // ── Headings in Parental leave ────────────────────────────────────────────
  await page.goto(`${ORIGIN}/v/sample-org/n/${leave.docId}`, { waitUntil: "load" });
  await editor.waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("Every employee"), null, { timeout: 15000 });
  await typeAtEnd("\n\n# Who qualifies\n\nEveryone.\n\n### Adoption\n\nAlso.\n\n```\n# not a heading\n```\n\n## How to apply\n\nAsk HR.");
  await page.locator('[data-drawer-toggle="info"]').click();
  const panel = page.locator('.web-drawer[data-tab="info"]');
  await panel.waitFor({ timeout: 10000 });
  const headings = panel.locator(".web-info-heading");
  await page.waitForFunction(() => document.querySelectorAll(".web-info-heading").length >= 3, null, { timeout: 10000 });
  check("On this page lists the headings in order", (await headings.allInnerTexts()).join("|") === "Who qualifies|Adoption|How to apply", (await headings.allInnerTexts()).join("|"));
  check("the page's own text is still there", (await editor.innerText()).includes("Every employee gets paid parental leave"));
  check("a # line inside a code fence is not a heading", !(await headings.allInnerTexts()).includes("not a heading"));
  const pad = async (i) => headings.nth(i).evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  check("a deeper heading is indented, one step at most", (await pad(1)) > (await pad(0)) && (await pad(2)) > (await pad(0)) && (await pad(1)) === (await pad(2)));
  await typeAtEnd("\n\n## Questions");
  await page.waitForFunction(() => [...document.querySelectorAll(".web-info-heading")].some((b) => b.textContent === "Questions"), null, { timeout: 10000 });
  check("a new heading shows without reopening", true);
  await headings.filter({ hasText: "Adoption" }).click();
  await page.waitForTimeout(200);
  const line = await page.evaluate(() => {
    const n = window.getSelection()?.anchorNode;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el?.closest?.(".cm-line")?.textContent ?? `(${n?.nodeName})`;
  });
  check("a click moves the cursor to that heading", line.includes("Adoption"), line);

  // ── Linked from ───────────────────────────────────────────────────────────
  // The server's link index follows the text after its debounce; reopen until it lands.
  let found = false;
  for (let i = 0; i < 30 && !found; i++) {
    const r = await page.evaluate(([v, d]) => fetch(`/api/vaults/${v}/notes/${d}/backlinks`, { credentials: "include" }).then((x) => x.json()), [seed.vaultId, leave.docId]);
    found = (r.items ?? []).some((b) => b.id === travel.docId);
    if (!found) await page.waitForTimeout(500);
  }
  check("the server indexed the new link", found);
  await page.locator('[data-drawer-toggle="info"]').click();
  await page.locator('[data-drawer-toggle="info"]').click();
  const link = panel.locator(".web-info-link", { hasText: "Travel booking policy" });
  await link.waitFor({ timeout: 10000 });
  check("Linked from lists the linking page with its folder", (await link.innerText()).includes("Finance"), await link.innerText());
  check("…and counts it", (await panel.locator(".web-info-count").textContent()).includes("1 page"));
  await page.screenshot({ path: join(SHOTS, "page-info.png") });
  await link.click();
  await page.waitForURL(new RegExp(`/n/${travel.docId}$`), { timeout: 10000 });
  check("a linking page opens from there", true);
  await panel.locator(".web-info-empty", { hasText: "No other page links here" }).waitFor({ timeout: 10000 });
  check("a page nothing links to says so", true);

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  await p2.goto(`${ORIGIN}/v/sample-org/n/${leave.docId}`, { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 15000 });
  await p2.screenshot({ path: join(SHOTS, "page-info-phone-390.png") });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await phone.close();

  check("no page or console errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
