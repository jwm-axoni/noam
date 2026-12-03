// Browser run for the "/" menu (picked option B: list + live preview) and its
// new blocks, on the real built web app against the real server.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-slash.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner on the "Welcome" note, at 1440 px
//    in light and dark: "/" opens the grouped menu (Basic, Layout, Media,
//    Noam), each row with an icon and a description, and the preview pane
//    beside it; "/col" narrows to the column items (plus Table); arrows move
//    the highlight and the pane follows, showing the exact Markdown under
//    "Saved as"; Enter inserts "2 columns" as a `::: columns` fence (checked
//    in the server's Yjs text), which draws side by side once the caret
//    leaves it; Toggle inserts `> [!note]- Title` and starts folded on reload.
//    At 390 px the menu is a list with no preview pane and the columns stack.
// Every screenshot runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-slash).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4390).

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
const Y = serverRequire("yjs");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_slash";
const PORT = Number(process.env.WEB_E2E_PORT || 4390);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-slash");
const WEB_APP_DIR = join(desktopDir, "dist-web");

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

// A scratch database of its own: create it when it is missing.
{
  const url = new URL(DATABASE_URL);
  const dbName = url.pathname.slice(1);
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
  await admin.end();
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
const welcome = seed.notes.find((n) => n.title === "Welcome");
const noteUrl = `${ORIGIN}/v/${seed.orgSlug}/n/${welcome.docId}`;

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

const db = new pg.Client({ connectionString: DATABASE_URL });

/** The note's text as the server holds it: its Yjs snapshot + updates. */
async function serverText(docId) {
  const doc = new Y.Doc();
  const snap = await db.query("SELECT snapshot FROM doc_snapshots WHERE doc_id = $1", [docId]);
  if (snap.rows[0]) Y.applyUpdate(doc, new Uint8Array(snap.rows[0].snapshot));
  const ups = await db.query("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY id ASC", [docId]);
  for (const r of ups.rows) Y.applyUpdate(doc, new Uint8Array(r.update));
  const text = doc.getText("content").toString();
  doc.destroy();
  return text;
}
async function waitServer(docId, pred, ms = 15000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < ms) {
    last = await serverText(docId);
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  return last;
}

const problems = [];
let browser;
let exitCode = 0;

function watch(page, who) {
  checkLayoutOnScreenshots(page, problems, `${who} `);
  page.on("pageerror", (err) => problems.push(`pageerror(${who}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(${who}): ${msg.text()}`);
  });
}

async function signIn(viewport, colorScheme, who) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme, ...(viewport.width < 700 ? { isMobile: true, hasTouch: true } : {}) });
  const page = await ctx.newPage();
  watch(page, who);
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\//, { timeout: 15000 });
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".web-note .cm-content").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("Start here"), null, { timeout: 15000 });
  return { ctx, page };
}

const menu = (page) => page.locator(".cm-tooltip-autocomplete");
const info = (page) => page.locator(".cm-tooltip-autocomplete .cm-completionInfo");
const selectedLabel = (page) => menu(page).locator("li[aria-selected] .cm-completionLabel").innerText();

/** Put the caret on a fresh line at the end of the note. */
async function newLineAtEnd(page) {
  await page.locator(".web-note .cm-line", { hasText: "Start here" }).first().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
}

async function openMenu(page, query) {
  await page.keyboard.type(query, { delay: 30 });
  await menu(page).waitFor({ state: "visible", timeout: 5000 }).catch(async (e) => {
    await page.screenshot({ path: join(SHOTS, "debug-menu-missing.png") });
    console.error("doc:", JSON.stringify(await page.locator(".web-note .cm-content").innerText()));
    throw e;
  });
  await page.waitForTimeout(250);
}

try {
  await waitForHealth();
  await db.connect();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();

  // ── Desktop, light ────────────────────────────────────────────────────────
  {
    const { ctx, page } = await signIn({ width: 1440, height: 900 }, "light", "desktop-light");

    // Sample content first: a heading and a 2-column block, made with the menu.
    await newLineAtEnd(page);
    await page.keyboard.type("## Travel guide");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await openMenu(page, "/col");
    const filtered = await menu(page).locator("li .cm-completionLabel").allInnerTexts();
    check("'/col' shows the column items (and Table)", JSON.stringify(filtered) === JSON.stringify(["Table", "2 columns", "3 columns", "4 columns", "5 columns"]), JSON.stringify(filtered));
    const sections = await menu(page).locator("completion-section").allInnerTexts();
    check("…under the Basic and Layout headers", JSON.stringify(sections.map((s) => s.toUpperCase())) === JSON.stringify(["BASIC", "LAYOUT"]), JSON.stringify(sections));
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(200);
    check("ArrowDown moves the highlight to '2 columns'", (await selectedLabel(page)) === "2 columns");
    await info(page).waitFor({ state: "visible", timeout: 5000 });
    const saved = await info(page).locator(".cm-slash-preview-md").innerText();
    check("the preview pane shows the exact Markdown under 'Saved as'", saved === "::: columns\nColumn 1\n+++\nColumn 2\n:::", JSON.stringify(saved));
    check("…and two column boxes", (await info(page).locator(".cm-slash-v-col").count()) === 2);
    const boxes = await page.evaluate(() => {
      const list = document.querySelector(".cm-tooltip-autocomplete > ul").getBoundingClientRect();
      const pane = document.querySelector(".cm-tooltip-autocomplete .cm-completionInfo").getBoundingClientRect();
      return { listRight: list.right, paneLeft: pane.left, listTop: list.top, paneTop: pane.top };
    });
    check("the pane sits beside the list, top-aligned", Math.abs(boxes.paneLeft - boxes.listRight) < 12 && Math.abs(boxes.paneTop - boxes.listTop) < 12, JSON.stringify(boxes));
    await page.screenshot({ path: join(SHOTS, "slash-desktop-light-columns.png") });
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(150);
    check("the pane follows the highlight", (await info(page).locator(".cm-slash-v-col").count()) === 3);
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(150);
    await page.keyboard.press("Enter");
    // The first placeholder is selected: type over it, then the second.
    await page.keyboard.type("Before you travel: book through the travel desk two weeks ahead.");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    await page.keyboard.type("After you're back: submit receipts within 30 days.");
    const withCols = await waitServer(welcome.docId, (t) => t.includes("After you're back"));
    check(
      "Enter inserts a ::: columns fence as plain Markdown (server text)",
      withCols.includes("::: columns\nBefore you travel: book through the travel desk two weeks ahead.\n+++\nAfter you're back: submit receipts within 30 days.\n:::"),
      JSON.stringify(withCols),
    );
    check("…shown raw while the caret is inside it", (await page.locator(".web-note .cm-columns").count()) === 0);

    // A toggle below it.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await openMenu(page, "/tog");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Visa rules");
    const withToggle = await waitServer(welcome.docId, (t) => t.includes("> [!note]- Visa rules\n> Content"));
    check("Toggle inserts a folded callout", withToggle.includes("> [!note]- Visa rules\n> Content"), JSON.stringify(withToggle.slice(-60)));

    // Leave the fence: it draws side by side.
    await page.locator(".web-note .cm-line", { hasText: "Start here" }).first().click();
    await page.locator(".web-note .cm-columns").waitFor({ timeout: 5000 });
    const cols = await page.locator(".web-note .cm-columns-col").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
    check("the fence renders as two side-by-side columns once the caret leaves", cols.length === 2 && Math.abs(cols[0] - cols[1]) < 2, JSON.stringify(cols));

    // The full menu, Basic first.
    await newLineAtEnd(page);
    await openMenu(page, "/");
    const allSections = (await menu(page).locator("completion-section").allInnerTexts()).map((s) => s.toUpperCase());
    check("'/' groups Basic, Layout, Media, Noam", JSON.stringify(allSections) === JSON.stringify(["BASIC", "LAYOUT", "MEDIA", "NOAM"]), JSON.stringify(allSections));
    const firstRow = menu(page).locator("li.cm-slash-option").first();
    check("rows carry an icon tile and a description", (await firstRow.locator(".cm-completionIcon").count()) === 1 && (await firstRow.locator(".cm-completionDetail").innerText()).length > 0);
    await page.screenshot({ path: join(SHOTS, "slash-desktop-light-all.png") });
    await page.keyboard.press("Escape");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");

    // Reload: the toggle starts folded, the columns are drawn.
    await page.reload({ waitUntil: "load" });
    await page.locator(".web-note .cm-columns").waitFor({ timeout: 15000 });
    const hiddenBody = await page.locator(".web-note .cm-line", { hasText: /^Content$/ }).count();
    check("after a reload the toggle is folded (its body is not drawn)", hiddenBody === 0 && (await page.locator(".web-note .cm-foldPlaceholder").count()) >= 1);
    await page.screenshot({ path: join(SHOTS, "slash-desktop-light-blocks.png") });
    await ctx.close();
  }

  // ── Desktop, dark ─────────────────────────────────────────────────────────
  {
    const { ctx, page } = await signIn({ width: 1440, height: 900 }, "dark", "desktop-dark");
    check("dark: the page is dark", (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === "dark");
    await newLineAtEnd(page);
    await openMenu(page, "/col");
    await page.keyboard.press("ArrowDown");
    await info(page).waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SHOTS, "slash-desktop-dark-columns.png") });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await openMenu(page, "/");
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SHOTS, "slash-desktop-dark-all.png") });
    await page.keyboard.press("Escape");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
    await ctx.close();
  }

  // ── Phone, 390 px, light and dark ─────────────────────────────────────────
  for (const scheme of ["light", "dark"]) {
    const { ctx, page } = await signIn({ width: 390, height: 844 }, scheme, `phone-${scheme}`);
    await page.locator(".web-note .cm-columns").waitFor({ timeout: 15000 });
    const cols = await page.locator(".web-note .cm-columns-col").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
    check(`phone ${scheme}: the columns stack`, cols.length === 2 && cols[1] > cols[0] + 4, JSON.stringify(cols));
    await page.screenshot({ path: join(SHOTS, `slash-phone-${scheme}-blocks.png`) });
    await page.locator(".web-note .cm-line", { hasText: "Start here" }).first().tap();
    await page.waitForTimeout(700);
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await openMenu(page, "/");
    check(`phone ${scheme}: no preview pane`, !(await info(page).isVisible().catch(() => false)));
    const rect = await page.evaluate(() => document.querySelector(".cm-tooltip-autocomplete").getBoundingClientRect().right);
    check(`phone ${scheme}: the menu fits the screen`, rect <= 390, String(rect));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(150);
    check(`phone ${scheme}: arrows still move the highlight`, (await selectedLabel(page)) === "Heading 2");
    await page.screenshot({ path: join(SHOTS, `slash-phone-${scheme}-menu.png`) });
    check(`phone ${scheme}: no horizontal scroll`, !(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Delete");
    await page.waitForTimeout(800);
    await ctx.close();
  }

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end().catch(() => {});
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
