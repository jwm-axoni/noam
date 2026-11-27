// Browser run for the page width toggle (picked option A: a ↔ button in the
// top bar, plus Page width under Your settings › Appearance; mockups and the
// parity list in docs/design/page-width/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-width.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium on "Expense reimbursement" (a cover + a table):
//    - a new device opens at the normal 660 px column with the button off;
//    - the button flips the text to full width (88% of the pane, so a margin
//      stays), the cover banner still spans the column, and the choice holds
//      on another page and after a reload;
//    - Your settings › Appearance › Page width shows the same choice, and
//      picking Normal there brings the column back;
//    - with the Comments drawer open, full width follows the narrower pane;
//    - at 390 px there is no button and no horizontal scroll; plus dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-width).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4397).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_width";
const PORT = Number(process.env.WEB_E2E_PORT || 4397);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-width");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function run(args) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], {
    cwd: serverDir,
    env: { ...process.env, DATABASE_URL },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    process.exit(1);
  }
}
run(["src/db/migrate.ts"]);
if (process.env.WEB_E2E_SKIP_SEED !== "1") run(["scripts/demo/seed-demo-org.ts", "--reset"]);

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
    SOURCES_POLL_SECONDS: "0",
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

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** The text column's geometry: the first line's content box and the pane. */
const geometry = (page) =>
  page.evaluate(() => {
    const note = document.querySelector(".web-note");
    const line = document.querySelector(".web-note .cm-line");
    const cs = getComputedStyle(line);
    const r = line.getBoundingClientRect();
    const text = r.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const cover = document.querySelector(".web-cover");
    return {
      pane: note.clientWidth,
      text,
      width: note.dataset.width,
      cover: cover ? cover.getBoundingClientRect().width : null,
    };
  });

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const noteId = async (path) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, path])).id;
  const expense = await noteId("HR/Policies/Expense reimbursement.md");
  const remote = await noteId("HR/Policies/Remote work.md");
  const noteUrl = (id) => `${ORIGIN}/v/demo-vault/n/${id}`;

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const open = async (id) => {
    await page.goto(noteUrl(id), { waitUntil: "load" });
    await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
    await page.waitForTimeout(600);
  };
  const button = page.locator(".web-topbar .web-width");

  // ── Normal, the default ───────────────────────────────────────────────────
  await open(expense);
  let g = await geometry(page);
  check("a new device opens at normal width", g.width === "normal", JSON.stringify(g));
  check("…a 660 px text column", Math.abs(g.text - 660) < 2, JSON.stringify(g));
  check("…with the button off", (await button.getAttribute("aria-pressed")) === "false");
  check("…titled by what a click does", (await button.getAttribute("title")) === "Use full width");
  await page.screenshot({ path: join(SHOTS, "width-normal-1280.png") });

  // ── Full width ────────────────────────────────────────────────────────────
  await button.click();
  await page.waitForTimeout(300);
  g = await geometry(page);
  check("the button turns on full width", g.width === "full" && (await button.getAttribute("aria-pressed")) === "true", JSON.stringify(g));
  check("…the text uses about 88% of the pane (a margin stays)", Math.abs(g.text - g.pane * 0.88) < 12, JSON.stringify(g));
  check("…the cover still spans the column", g.cover !== null && Math.abs(g.cover - g.pane) < 2, JSON.stringify(g));
  check("…and the title line (its icon first) follows the text's left edge", await page.evaluate(() => {
    // The page's icon leads its name, so the drawn icon is what lines up with the text.
    const t = (document.querySelector(".web-note-icon svg") ?? document.querySelector(".web-note-title")).getBoundingClientRect().left;
    const l = document.querySelector(".web-note .cm-line");
    return Math.abs(t - (l.getBoundingClientRect().left + parseFloat(getComputedStyle(l).paddingLeft))) < 2;
  }));
  check("…titled Use normal width", (await button.getAttribute("title")) === "Use normal width");
  await page.screenshot({ path: join(SHOTS, "width-full-1280.png") });

  await open(remote);
  g = await geometry(page);
  check("full width holds on another page", g.width === "full" && Math.abs(g.text - g.pane * 0.88) < 12, JSON.stringify(g));
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(400);
  check("…and after a reload", (await geometry(page)).width === "full");

  // The Comments drawer narrows the pane; full width follows it.
  await page.getByRole("button", { name: /^Comments/ }).first().click();
  await page.locator(".web-drawer").waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  const gd = await geometry(page);
  check("with the Comments drawer open, the text stays inside the narrower pane", gd.pane < g.pane && gd.text < gd.pane && gd.text > gd.pane * 0.75, JSON.stringify({ before: g, after: gd }));
  check("…and nothing scrolls sideways", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "width-full-comments-1280.png") });
  await page.keyboard.press("Escape");

  // Dark mode, full width.
  await page.emulateMedia({ colorScheme: "dark" });
  await open(expense);
  await page.screenshot({ path: join(SHOTS, "width-full-dark-1280.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // ── Your settings › Appearance › Page width ───────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me`, { waitUntil: "load" });
  const group = page.getByRole("radiogroup", { name: "Page width" });
  await group.waitFor({ timeout: 20000 });
  check("Your settings shows Page width with Full width chosen", (await group.getByRole("radio", { name: /Full width/ }).getAttribute("aria-checked")) === "true");
  await group.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, "width-settings-1280.png") });
  await group.getByRole("radio", { name: /Normal/ }).click();
  check("…picking Normal checks it", (await group.getByRole("radio", { name: /Normal/ }).getAttribute("aria-checked")) === "true");
  await open(expense);
  g = await geometry(page);
  check("…and the page is back to the 660 px column", g.width === "normal" && Math.abs(g.text - 660) < 2, JSON.stringify(g));
  check("…with the button off", (await button.getAttribute("aria-pressed")) === "false");

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.goto(noteUrl(expense), { waitUntil: "load" });
  await phone.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await phone.waitForTimeout(500);
  check("at 390 px there is no width button", !(await phone.locator(".web-topbar .web-width").isVisible()));
  check("…and no horizontal scroll", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "width-390.png") });
  await phone.goto(`${ORIGIN}/v/demo-vault/settings/me`, { waitUntil: "load" });
  await phone.getByRole("radiogroup", { name: "Page width" }).waitFor({ timeout: 20000 });
  await phone.getByRole("radiogroup", { name: "Page width" }).scrollIntoViewIfNeeded();
  check("…the settings page fits too", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "width-settings-390.png") });

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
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
