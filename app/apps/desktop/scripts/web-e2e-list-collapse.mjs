// Browser run for hiding the page list (picked option A "Edge tab", mockups and
// the parity list in docs/design/list-collapse/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-list-collapse.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium: picks Guides, opens its first page, then
//    - nothing shows at rest; hovering the list's edge shows the round tab, and a
//      click hides the column and gives the page the room, with no top bar change;
//    - the Guides row stays marked; hovering the page's left edge shows the tab
//      that brings the list back, focus moves
//      between the two, and Ctrl Shift \ toggles it (Ctrl \ still folds the sidebar);
//    - the choice holds on another page and after a reload, and picking a list
//      in the sidebar shows it again;
//    - with the sidebar's slim bar on, both fold together;
//    - Home (no page open) keeps its list and has no Hide button;
//    - at 390 px there is no Hide button and no horizontal scroll; plus dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-list-collapse).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4399).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_list_collapse";
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-list-collapse");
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


const colShown = (page) => page.evaluate(() => {
  const c = document.querySelector(".web-list-col");
  return !!c && getComputedStyle(c).display !== "none" && c.getBoundingClientRect().width > 0;
});
const mainWidth = (page) => page.evaluate(() => document.querySelector(".web-main").getBoundingClientRect().width);

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const sidebarRow = (name) => page.locator("aside").getByText(name, { exact: true });
  const hide = page.getByRole("button", { name: "Hide list" });
  const chip = page.getByRole("button", { name: "Show Guides" });
  const opacity = (loc) => loc.evaluate((el) => Number(getComputedStyle(el).opacity));

  await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await sidebarRow("Guides").click();
  await page.locator(".web-list-col li").first().waitFor({ timeout: 20000 });
  check("Home with a list open has no Hide button (no page to make room for)", (await hide.count()) === 0);
  await page.locator(".web-list-col li").first().click();
  await page.locator(".web-note").waitFor({ timeout: 20000 });
  await page.waitForTimeout(800);
  const firstUrl = page.url();

  // ── The button ────────────────────────────────────────────────────────────
  check("beside an open page the list's edge has a Hide list tab", (await hide.count()) === 1);
  await page.mouse.move(900, 500);
  await page.waitForTimeout(300);
  check("…that does not show at rest", (await opacity(hide)) === 0);
  const before = await mainWidth(page);
  const topBefore = await page.locator(".web-topbar").innerText();
  await page.screenshot({ path: join(SHOTS, "list-shown-1280.png") });
  await hide.hover();
  await page.waitForTimeout(250);
  check("…and shows on hover", (await opacity(hide)) === 1);
  await page.waitForTimeout(250);
  const tip = await page.locator(".web-rail-tip").innerText().catch(() => "");
  check("…hovering names it with its shortcut", /Hide list/.test(tip) && tip.includes(process.platform === "darwin" ? "⌘⇧\\" : "Ctrl Shift \\"), tip);
  await page.screenshot({ path: join(SHOTS, "list-hide-tip-1280.png") });
  await hide.focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  check("a click hides the list", !(await colShown(page)));
  check("…the page gets the room", (await mainWidth(page)) > before + 300, `${before} -> ${await mainWidth(page)}`);
  check("…the same page stays open", page.url() === firstUrl);
  check("…a Show Guides tab waits on the page's left edge", (await chip.count()) === 1);
  check("…and the top bar is unchanged", (await page.locator(".web-topbar").innerText()) === topBefore);
  check("…and has the focus", await chip.evaluate((el) => el === document.activeElement));
  check("…the Guides row stays marked", await page.locator("aside [aria-current], aside .is-active").filter({ hasText: "Guides" }).count() > 0);
  check("…the choice is saved on this device", (await page.evaluate(() => localStorage.getItem("noam.web.list.folded"))) === "1");
  check("…nothing scrolls sideways", await noOverflow(page));
  await page.mouse.move(900, 500);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "list-hidden-1280.png") });
  await chip.hover();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "list-hidden-hover-1280.png") });
  await chip.focus();

  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  check("the tab brings the list back", await colShown(page));
  check("…and focus returns to Hide list", await hide.evaluate((el) => el === document.activeElement));

  // ── The shortcut ──────────────────────────────────────────────────────────
  await page.locator(".web-note-title, h1").first().click().catch(() => {});
  await page.keyboard.press("Control+Shift+Backslash");
  await page.waitForTimeout(400);
  check("Ctrl Shift \\ hides the list", !(await colShown(page)));
  await page.keyboard.press("Control+Shift+Backslash");
  await page.waitForTimeout(400);
  check("…and shows it again", await colShown(page));
  // Next to a bracket the editor's own Shift-Mod-\ (jump to the matching bracket) must not swallow it.
  const cm = page.locator(".cm-content").first();
  if ((await cm.count()) && (await cm.getAttribute("contenteditable")) === "true") {
    await cm.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(" (x)");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ControlOrMeta+Shift+Backslash");
    await page.waitForTimeout(400);
    check("in the editor next to a bracket, the shortcut still hides the list", !(await colShown(page)));
    await page.keyboard.press("Control+Shift+Backslash");
    await page.waitForTimeout(400);
    await page.keyboard.press("End");
    for (let i = 0; i < 4; i++) await page.keyboard.press("Backspace");
  }
  // A dialog owns the keyboard: quick open stays, the list behind it does not move.
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(300);
  if (await page.locator('[role="dialog"]').count()) {
    await page.keyboard.press("Control+Shift+Backslash");
    await page.waitForTimeout(300);
    check("with a dialog open, the shortcut leaves the list alone", await colShown(page));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }
  await page.keyboard.press("Control+Backslash");
  await page.waitForTimeout(400);
  check("Ctrl \\ still folds the sidebar, not the list", (await page.locator(".web-workspace.is-rail").count()) === 1 && (await colShown(page)));
  await hide.click();
  await page.waitForTimeout(400);
  check("with the slim bar, both fold together", !(await colShown(page)) && (await chip.count()) === 1 && (await noOverflow(page)));
  await page.screenshot({ path: join(SHOTS, "list-hidden-rail-1280.png") });
  await page.keyboard.press("Control+Backslash");
  await page.waitForTimeout(300);

  // ── It holds ──────────────────────────────────────────────────────────────
  await chip.click();
  await page.waitForTimeout(300);
  await page.locator(".web-list-col li").nth(2).click();
  await page.waitForTimeout(800);
  await hide.click();
  await page.waitForTimeout(300);
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-note").waitFor({ timeout: 20000 });
  await page.waitForTimeout(1200);
  check("hidden holds after a reload", !(await colShown(page)) && (await chip.count()) === 1);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "list-hidden-dark-1280.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await sidebarRow("Policies").click();
  await page.waitForTimeout(800);
  check("picking a list in the sidebar shows it again", await colShown(page));
  check("…and clears the saved choice", (await page.evaluate(() => localStorage.getItem("noam.web.list.folded"))) === null);

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  await phoneCtx.addInitScript(() => localStorage.setItem("noam.web.list.folded", "1"));
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.goto(firstUrl, { waitUntil: "load" });
  await phone.locator(".web-note").waitFor({ timeout: 20000 });
  await phone.waitForTimeout(800);
  check("at 390 px there is no Hide button and no chip, even with a saved choice", (await phone.getByRole("button", { name: "Hide list" }).count()) === 0 && (await phone.locator(".web-list-show").count()) === 0);
  check("…and no horizontal scroll", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "list-390.png") });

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
