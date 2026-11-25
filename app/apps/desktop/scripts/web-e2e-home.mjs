// Browser run for the Home page (picked option B, "Portal").
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-home.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts` (one owner, notes in team folders).
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium: sign-in lands on /v/<vault> with Home showing
//    the default welcome and the What's new feed (titles are filename stems);
//    the owner saves banner, link tiles and an announcement through
//    PUT /api/orgs/:orgId/home; a reload shows them; a note tile opens its
//    note in the app; the Home row in the sidebar comes back; the Approved
//    tab filters; dark mode and 390 px render without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-home).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4330).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_home";
const PORT = Number(process.env.WEB_E2E_PORT || 4330);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-home");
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
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home").waitFor({ timeout: 15000 });
  check("sign-in lands on the vault's Home", true, new URL(page.url()).pathname);
  check("top bar names the page", (await page.locator(".web-crumb-page").innerText()).includes("Home"));
  check("the sidebar's Home row is current", (await page.locator(".web-side-nav-row.is-active", { hasText: "Home" }).count()) === 1);
  check("no note rail on Home", (await page.locator(".web-rail").count()) === 0);

  await page.locator(".web-home-item").first().waitFor({ timeout: 15000 });
  const feedTitles = await page.locator(".web-home-item-title strong").allInnerTexts();
  check(
    "What's new lists the notes by filename stem, never a path",
    feedTitles.includes("Welcome") && feedTitles.includes("On-call rota") && feedTitles.every((t) => !t.includes("/") && !t.endsWith(".md")),
    JSON.stringify(feedTitles),
  );
  const tabs = await page.locator(".web-home-tabs [role=tab]").allInnerTexts();
  check("feed tabs are Everything / Approved / My teams", JSON.stringify(tabs) === JSON.stringify(["Everything", "Approved", "My teams"]), JSON.stringify(tabs));

  // The owner sets the page up through the real API.
  const welcome = byTitle["Welcome"];
  const vpn = byTitle["VPN setup on a new laptop"];
  const put = await page.evaluate(
    async ({ orgId, vaultId, welcome, vpn }) => {
      const r = await fetch(`/api/orgs/${orgId}/home`, {
        method: "PUT",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          banner: { title: "Welcome to Sample Org", body: "Everything you need to do your job, in one place. Start with the links below." },
          linkGroups: [
            {
              title: "Getting started",
              links: [
                { label: "Start here", icon: "hand", color: 0, target: { kind: "note", docId: welcome, vaultId } },
                { label: "VPN setup", icon: "wifi", color: 1, target: { kind: "note", docId: vpn, vaultId } },
                { label: "Help center", icon: "help", color: 2, target: { kind: "url", href: "https://example.com/help" } },
              ],
            },
          ],
          announcement: { title: "Office closed Friday", body: "The office is closed this Friday for maintenance." },
        }),
      });
      return r.status;
    },
    { orgId: seed.orgId, vaultId: seed.vaultId, welcome: welcome.docId, vpn: vpn.docId },
  );
  check("the owner saves Home through PUT /home", put === 200, String(put));

  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-banner h1").waitFor({ timeout: 15000 });
  check("the banner shows the saved title", (await page.locator(".web-home-banner h1").innerText()).includes("Welcome to Sample Org"));
  const foot = await page.locator(".web-home-banner-foot").innerText();
  check("…with who edited it", foot.includes("Sample Owner"), foot);
  const tiles = await page.locator(".web-home-tile-label").allInnerTexts();
  check("the link tiles render under their group", JSON.stringify(tiles) === JSON.stringify(["Start here", "VPN setup", "Help center"]), JSON.stringify(tiles));
  const ext = page.locator(".web-home-tile", { hasText: "Help center" });
  check(
    "a web link opens in a new tab, without an opener",
    (await ext.getAttribute("target")) === "_blank" && (await ext.getAttribute("rel"))?.includes("noopener"),
  );
  await page.locator(".web-home-item").first().waitFor();
  const first = await page.locator(".web-home-item-title").first().innerText();
  check("the announcement sits in What's new", (await page.locator(".web-home-item", { hasText: "Office closed Friday" }).count()) === 1, first);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "home-desktop.png") });

  // Approved filter: only the approved note, excerpted from the APPROVED text,
  // badged Draft because its live text has moved on since; no announcement.
  await page.getByRole("tab", { name: "Approved" }).click();
  const settled = await page
    .waitForFunction(
      () => {
        const t = document.querySelector(".web-home-feed")?.textContent ?? "";
        return !t.includes("Loading…") && document.querySelectorAll(".web-home-item").length === 1;
      },
      null,
      { timeout: 15000 },
    )
    .then(() => true, () => false);
  const approvedText = await page.locator(".web-home-feed").innerText();
  check("the Approved tab lists only the approved note", settled && approvedText.includes("On-call rota was approved"), approvedText.slice(0, 300));
  check("…excerpted from the approved text, badged Draft", approvedText.includes("The on-call rota runs weekly.") && approvedText.includes("Draft"));
  check("…and without the announcement", !approvedText.includes("Office closed Friday"));
  await page.getByRole("tab", { name: "Everything" }).click();

  // A note tile opens its note in the app; the Home row brings Home back.
  await page.locator(".web-home-tile", { hasText: "VPN setup" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${vpn.docId}`, { timeout: 15000 });
  const opened = await page
    .waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("self-service portal"), null, { timeout: 15000 })
    .then(() => true, () => false);
  check("a note tile opens the note", opened);
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });
  check("the sidebar's Home row goes back to Home", true);

  // A feed row opens its note too.
  await page.locator(".web-home-item-title a", { hasText: "Parental leave" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Parental leave"].docId}`, { timeout: 15000 });
  check("a What's new row opens its note", true);
  await page.goBack();
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });

  // A note a teammate creates after this tab loaded its tree: Home's feed lists
  // it, and clicking it opens it (the tree is re-read once) instead of
  // bouncing back to Home.
  const lateId = crypto.randomUUID();
  await db.query(
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by) VALUES ($1, $2, NULL, $3, $3, $1, NULL)`,
    [lateId, seed.vaultId, "Q4 plan.md"],
  );
  await page.locator(".web-side-nav-row", { hasText: "Needs review" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.locator(".web-home-item-title a", { hasText: "Q4 plan" }).click({ timeout: 15000 });
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${lateId}`, { timeout: 15000 });
  await page.waitForTimeout(1500);
  check("a note created after the tree loaded opens from the feed", new URL(page.url()).pathname === `/v/sample-org/n/${lateId}`, new URL(page.url()).pathname);
  check("…and now shows in the tree", (await page.locator(".web-tree .tree-row", { hasText: "Q4 plan" }).count()) === 1);
  // A note that does not exist still falls back to Home.
  await page.goto(`${ORIGIN}/v/sample-org/n/${crypto.randomUUID()}`, { waitUntil: "load" });
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  check("a missing note lands on Home", true);
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });

  // Dark mode.
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "home-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Phone.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org`, { waitUntil: "load" });
  await p2.locator(".web-home-banner").waitFor({ timeout: 15000 });
  await p2.locator(".web-home-item").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "home-phone-390.png"), fullPage: true });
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
