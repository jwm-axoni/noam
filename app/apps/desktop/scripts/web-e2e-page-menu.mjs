// Browser run for Rename, Move to… and Delete in the open page's ⋯ menu (the
// slim bar over a note). They open the row menu's own windows on the open
// page, so this run checks each one on screen AND in the database, that the
// page stays open (same doc id) after a rename and a move, that Delete asks
// first and then goes Home, that the other ⋯ items still work (Export…, Show
// properties as YAML), that the row menu still works beside it, and the same
// menu at 390 px.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-page-menu.mjs
//
// Seeds a scratch database (WIPES it) with the demo seed; WEB_E2E_SKIP_SEED=1 skips it.
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4425), WEB_E2E_SHOTS.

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_pagemenu";
const PORT = Number(process.env.WEB_E2E_PORT || 4425);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-page-menu");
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
    if (msg.type() !== "error") return;
    // Two refusals this run asks for: the rename to a taken name (400), and the
    // read-tracking "left the page" call for the page it has just deleted (404).
    const url = msg.location().url ?? "";
    const text = msg.text();
    if (/status of 400/.test(text) && /\/api\/notes\/[^/]+$/.test(url)) return;
    if (/status of 404/.test(text) && /\/api\/notes\/[^/]+\/reads$/.test(url)) return;
    problems.push(`console.error: ${text} ${url}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const sec = (page, name) => page.locator(".web-sec-head", { hasText: name });
async function expand(page, name) {
  const h = sec(page, name);
  if ((await h.getAttribute("aria-expanded")) !== "true") await h.click();
}
// By its exact name: "Policies" must not also match the saved filter "HR policies to review".
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const col = (page) => page.locator(".web-list-col");
const item = (page, name) => col(page).locator(".web-list-item", { has: page.locator(".web-list-name", { hasText: new RegExp(`^${name}$`) }) });
const titles = (page) => col(page).locator(".web-list-item .web-list-name").allInnerTexts();
const menuOf = (page) => page.getByRole("menu", { name: /^Actions for / });
const moreBtn = (page) => page.locator(".web-topbar").getByRole("button", { name: "More", exact: true });
const moreMenu = (page) => page.getByRole("menu", { name: "More", exact: true });
async function more(page, action) {
  await moreBtn(page).click();
  await moreMenu(page).waitFor({ timeout: 5000 });
  if (!action) return moreMenu(page);
  await moreMenu(page).getByRole("menuitem", { name: action, exact: true }).click();
  await moreMenu(page).waitFor({ state: "detached", timeout: 5000 });
}
const crumbText = async (page) => (await page.locator(".web-topbar .web-crumb").first().innerText()).replace(/\s+/g, " ").trim();
const toastText = (page, text) => page.locator(".toast-text", { hasText: text }).first().waitFor({ timeout: 10000 });

async function openPolicies(page) {
  await expand(page, "Types");
  await sideRow(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
}
async function rightClick(page, name) {
  await item(page, name).click({ button: "right" });
  await menuOf(page).waitFor({ timeout: 5000 });
  return menuOf(page);
}
async function choose(page, name, action) {
  const menu = await rightClick(page, name);
  await menu.getByRole("menuitem", { name: action, exact: true }).click();
  await menu.waitFor({ state: "detached", timeout: 5000 });
}
const note = async (docId) => (await db.query("SELECT rel_path, folder_id, deleted_at FROM notes WHERE id = $1", [docId])).rows[0];
const idByPath = async (like) => (await db.query("SELECT id FROM notes WHERE rel_path LIKE $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1", [like])).rows[0]?.id ?? null;
const insideWindow = (page, loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
  });


try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  await openPolicies(page);
  const names = await titles(page);
  // Two pages in one folder, outside any knowledge base: one to work on, one whose name is taken.
  const pair = (
    await db.query(
      `SELECT n.id, n.rel_path, regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.md$', '') AS stem,
              regexp_replace(regexp_replace(s.rel_path, '^.*/', ''), '\\.md$', '') AS sibling
         FROM notes n JOIN notes s ON s.folder_id = n.folder_id AND s.id <> n.id AND s.deleted_at IS NULL AND s.rel_path LIKE '%.md'
        WHERE n.deleted_at IS NULL AND n.rel_path NOT ILIKE '%knowledge base%'
          AND regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.md$', '') = ANY($1)
        ORDER BY n.rel_path LIMIT 1`,
      [names],
    )
  ).rows[0];
  check("the list has a page with a neighbour to work on", !!pair, names.join(" | "));
  const { id: docId, stem: target, sibling } = pair;
  await item(page, target).click();
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(400);
  const openUrl = page.url();
  check("the page is open", openUrl.includes(docId), openUrl);

  // ── The menu ──────────────────────────────────────────────────────────────
  const menu = await more(page);
  const labels = (await menu.locator('[role^="menuitem"]').allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const tail = labels.slice(-4);
  check("⋯ ends with Rename, Move to…, Export…, Delete", JSON.stringify(tail) === JSON.stringify(["Rename", "Move to…", "Export…", "Delete"]), labels.join(" | "));
  check("…and still has the tools and Show properties as YAML", labels.includes("Show properties as YAML") && labels.includes("Verification…"), labels.join(" | "));
  check("…Delete sits after its own divider", (await menu.locator(".web-menu-sep").count()) >= 3);
  check("…inside the window", await insideWindow(page, menu));
  await page.screenshot({ path: join(SHOTS, "page-menu-1280.png") });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 5000 });

  // ── Rename ────────────────────────────────────────────────────────────────
  await more(page, "Rename");
  const rename = page.getByRole("dialog", { name: "Rename page" });
  await rename.waitFor({ timeout: 5000 });
  const input = rename.getByLabel("Page name");
  check("Rename opens the window with this page's name", (await input.inputValue()) === target);
  await page.screenshot({ path: join(SHOTS, "page-rename-1280.png") });
  await input.fill(sibling);
  await rename.getByRole("button", { name: "Rename" }).click();
  await rename.getByRole("alert").waitFor({ timeout: 8000 });
  check("…a taken name is refused in the window", (await note(docId)).rel_path === pair.rel_path, await rename.getByRole("alert").innerText());
  await input.fill("a/b");
  await rename.getByRole("button", { name: "Rename" }).click();
  check("…a slash is refused in the window", (await rename.getByRole("alert").innerText()).length > 0 && (await note(docId)).rel_path === pair.rel_path);
  const renamed = `${target} renamed`;
  await input.fill(renamed);
  await rename.getByRole("button", { name: "Rename" }).click();
  await rename.waitFor({ state: "detached", timeout: 10000 });
  const afterRename = await note(docId);
  check("…a good name renames it in the database, same doc id", afterRename.rel_path.endsWith(`/${renamed}.md`) && afterRename.deleted_at === null, afterRename.rel_path);
  await page.waitForFunction((n) => document.querySelector(".web-topbar .web-crumb")?.textContent?.includes(n), renamed, { timeout: 10000 });
  check("…the page stays open under its new name", page.url() === openUrl && (await crumbText(page)).includes(renamed), await crumbText(page));
  check("…the editor is still there", (await page.locator(".web-note .cm-line").count()) > 0);
  await item(page, renamed).waitFor({ timeout: 10000 });
  check("…and the list shows the new name", true);

  // ── Move to… ──────────────────────────────────────────────────────────────
  const fromFolder = afterRename.folder_id;
  await more(page, "Move to…");
  const move = page.getByRole("dialog", { name: `Move "${renamed}" to…` });
  await move.waitFor({ timeout: 5000 });
  const folderRows = move.locator(".web-move-row");
  check("Move to… lists folders this person sees", (await folderRows.count()) >= 2, String(await folderRows.count()));
  await page.screenshot({ path: join(SHOTS, "page-move-1280.png") });
  const pick = folderRows.first();
  const pickLabel = (await pick.locator("span").first().innerText()).trim();
  await pick.click();
  await move.waitFor({ state: "detached", timeout: 10000 });
  await toastText(page, `Moved to ${pickLabel}`);
  const afterMove = await note(docId);
  check("…moves it in the database, folder and path agreeing", afterMove.folder_id !== fromFolder && afterMove.rel_path.endsWith(`/${renamed}.md`), `${afterMove.rel_path} ${afterMove.folder_id}`);
  const folderPath = (await db.query("SELECT path FROM folders WHERE id = $1", [afterMove.folder_id])).rows[0]?.path;
  check("…path is inside the picked folder", afterMove.rel_path === `${folderPath}/${renamed}.md`, `${folderPath} vs ${afterMove.rel_path}`);
  await page.waitForTimeout(800);
  check("…the page stays open", page.url() === openUrl && (await page.locator(".web-note .cm-line").count()) > 0);
  check("…and its breadcrumb names the new folder", (await crumbText(page)).includes(pickLabel), await crumbText(page));

  // ── Nearby items still work ───────────────────────────────────────────────
  await more(page, "Export…");
  const exp = page.getByRole("dialog").filter({ hasText: "Export" }).first();
  await exp.waitFor({ timeout: 5000 });
  check("Export… still opens its window", await exp.isVisible());
  await page.keyboard.press("Escape");
  await exp.waitFor({ state: "detached", timeout: 5000 });
  await moreBtn(page).click();
  await moreMenu(page).locator('[role^="menuitem"]', { hasText: "Show properties as YAML" }).click();
  await moreMenu(page).waitFor({ state: "detached", timeout: 5000 });
  const yamlOn = await moreBtn(page).click().then(() => moreMenu(page).locator('[role^="menuitem"]', { hasText: "Show properties as YAML" }).getAttribute("aria-checked"));
  check("Show properties as YAML still toggles", yamlOn === "true", String(yamlOn));
  await moreMenu(page).locator('[role^="menuitem"]', { hasText: "Show properties as YAML" }).click();
  await moreMenu(page).waitFor({ state: "detached", timeout: 5000 });
  // The row menu beside it still renames.
  await openPolicies(page);
  const other = names.find((n) => n !== target && n !== sibling);
  await item(page, other).click({ button: "right" });
  await menuOf(page).waitFor({ timeout: 5000 });
  await menuOf(page).getByRole("menuitem", { name: "Rename", exact: true }).click();
  const rowRename = page.getByRole("dialog", { name: "Rename page" });
  check("the row menu's Rename still opens on that row's page", (await rowRename.getByLabel("Page name").inputValue()) === other);
  await rowRename.getByRole("button", { name: "Cancel" }).click();
  await rowRename.waitFor({ state: "detached", timeout: 5000 });
  check("…and the open page is still the one we had", page.url() === openUrl);

  // ── Delete ────────────────────────────────────────────────────────────────
  await more(page, "Delete");
  const del = page.getByRole("alertdialog", { name: `Delete "${renamed}"?` });
  await del.waitFor({ timeout: 5000 });
  check("Delete asks first, with Cancel focused", (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "Cancel");
  await page.screenshot({ path: join(SHOTS, "page-delete-1280.png") });
  await del.getByRole("button", { name: "Cancel" }).click();
  await del.waitFor({ state: "detached", timeout: 5000 });
  check("…Cancel deletes nothing", (await note(docId)).deleted_at === null && page.url() === openUrl);
  await more(page, "Delete");
  await del.getByRole("button", { name: "Delete page" }).click();
  await del.waitFor({ state: "detached", timeout: 10000 });
  await toastText(page, "Page deleted");
  check("…Delete page soft-deletes it in the database", (await note(docId)).deleted_at !== null);
  await page.waitForFunction(() => !/\/n\//.test(location.pathname), null, { timeout: 10000 });
  check("…and goes Home", !/\/n\//.test(new URL(page.url()).pathname), page.url());
  await page.screenshot({ path: join(SHOTS, "page-deleted-home-1280.png") });

  // ── Dark + phone ──────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "dark", hasTouch: true, isMobile: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  const phoneId = await idByPath(`%/${sibling}.md`);
  await phone.goto(`${ORIGIN}${new URL(openUrl).pathname.replace(docId, phoneId)}`, { waitUntil: "load" });
  await phone.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await moreBtn(phone).tap();
  await moreMenu(phone).waitFor({ timeout: 5000 });
  const phoneLabels = (await moreMenu(phone).locator('[role^="menuitem"]').allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check("at 390 px the ⋯ menu has Rename, Move to…, Delete", ["Rename", "Move to…", "Delete"].every((l) => phoneLabels.includes(l)), phoneLabels.join(" | "));
  check("…inside the screen", await insideWindow(phone, moreMenu(phone)));
  check("…nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "page-menu-390-dark.png") });
  await moreMenu(phone).getByRole("menuitem", { name: "Rename", exact: true }).tap();
  const pr = phone.getByRole("dialog", { name: "Rename page" });
  await pr.waitFor({ timeout: 5000 });
  check("…Rename's window fits the phone", await insideWindow(phone, pr));
  await phone.screenshot({ path: join(SHOTS, "page-rename-390-dark.png") });
  await pr.getByRole("button", { name: "Cancel" }).tap();
  await pr.waitFor({ state: "detached", timeout: 5000 });
  check("…Cancel changes nothing", (await note(phoneId)).rel_path.endsWith(`/${sibling}.md`));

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
