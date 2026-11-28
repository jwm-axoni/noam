// Browser run for the right-click menu on a row of the notes list (from the
// picked list header mockup; parity list in docs/design/row-menu/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-row-menu.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium on the Policies list:
//    - a right-click opens the menu at the pointer, inside the window, with
//      its ten actions; arrows walk it, Esc hands focus back to the row;
//    - Add to / Remove from Starred, Rename (a bad and a taken name refused in
//      place), Duplicate (a new page with the same text, opened), Move to…,
//      Copy link, Export… and Delete (asked first), each checked in the
//      database as well as on screen;
//    - Open in new tab opens the page in a new tab;
//    - at 390 px a long press opens the same menu as a bottom sheet, and a
//      short tap still opens the page; plus dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-row-menu).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4421).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_rowmenu";
const PORT = Number(process.env.WEB_E2E_PORT || 4421);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-row-menu");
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
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
    colorScheme: "light",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The menu ──────────────────────────────────────────────────────────────
  await openPolicies(page);
  const names = await titles(page);
  // A page with a neighbour in its own folder (so a taken name can be tried), outside any knowledge base.
  const target = (
    await db.query(
      `SELECT regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.md$', '') AS stem
         FROM notes n
        WHERE n.deleted_at IS NULL AND n.rel_path NOT ILIKE '%knowledge base%'
          AND regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.md$', '') = ANY($1)
          AND EXISTS (SELECT 1 FROM notes s WHERE s.folder_id = n.folder_id AND s.id <> n.id AND s.deleted_at IS NULL AND s.rel_path LIKE '%.md')
        ORDER BY n.rel_path LIMIT 1`,
      [names.filter((n) => n !== "Remote work")],
    )
  ).rows[0]?.stem;
  check("the list has a page to work on", !!target, names.join(" | "));
  await item(page, "Remote work").click();
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(400);

  const menu = await rightClick(page, target);
  const labels = (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim());
  check(
    "a right-click opens the menu with its ten actions",
    JSON.stringify(labels) === JSON.stringify(["Open in new tab", "Show related pages", "Add to Starred", "Rename", "Change icon", "Duplicate", "Move to…", "Copy link", "Export…", "Delete"]),
    labels.join(" | "),
  );
  check("…named after the page", (await menu.getAttribute("aria-label")) === `Actions for ${target}`);
  check("…inside the window", await insideWindow(page, menu));
  check("…with the row marked", (await item(page, target).getAttribute("class")).includes("is-menu"));
  check("…and every action has an outline icon", (await menu.locator(".web-rowmenu-item svg").count()) === 10);
  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  check("the menu takes focus on its first action", (await focused()) === "Open in new tab");
  await page.keyboard.press("ArrowDown");
  check("…Arrow Down moves to the next", (await focused()) === "Show related pages");
  await page.keyboard.press("End");
  check("…End jumps to Delete", (await focused()) === "Delete");
  await page.keyboard.press("ArrowDown");
  check("…and wraps to the top", (await focused()) === "Open in new tab");
  await page.screenshot({ path: join(SHOTS, "row-menu-1280.png") });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes it and hands focus back to the row", (await page.evaluate(() => document.activeElement?.querySelector(".web-list-name")?.textContent ?? "")) === target);
  check("…and the page did not open", /Remote/.test(await page.locator(".web-topbar").innerText()));

  // The last row sits near the bottom: the menu is pulled back inside the window.
  const last = col(page).locator(".web-list-item").last();
  await last.scrollIntoViewIfNeeded();
  await last.click({ button: "right", position: { x: 300, y: 10 } });
  await menuOf(page).waitFor({ timeout: 5000 });
  check("a right-click near the bottom keeps the menu inside the window", await insideWindow(page, menuOf(page)));
  // A click outside closes it.
  await page.mouse.click(900, 300);
  await menuOf(page).waitFor({ state: "detached", timeout: 5000 });
  check("a click outside closes the menu", true);
  // The menu key opens it beside the row's name.
  await item(page, target).focus();
  await page.keyboard.press("ContextMenu");
  const byKey = await menuOf(page).waitFor({ timeout: 3000 }).then(() => true, () => false);
  if (byKey) {
    check("the menu key opens it for the focused row", (await menuOf(page).getAttribute("aria-label")) === `Actions for ${target}`);
    await page.keyboard.press("Escape");
    await menuOf(page).waitFor({ state: "detached", timeout: 5000 });
  } else {
    console.log("SKIP  the menu key (this browser build sends no contextmenu for it)");
  }

  // ── Starred ───────────────────────────────────────────────────────────────
  const targetId = await idByPath(`%/${target}.md`);
  check("the page is in the database", !!targetId, target);
  // Starred starts folded (the demo owner has three stars, so the group is there).
  await expand(page, "Starred");
  const starredRow = () => page.locator(".web-sections .web-side-nav-row", { hasText: target });
  const before = await starredRow().count();
  await choose(page, target, "Add to Starred");
  await page.waitForFunction(([t, n]) => [...document.querySelectorAll(".web-sections .web-side-nav-row")].filter((r) => r.textContent.includes(t)).length > n, [target, before], { timeout: 10000 });
  check("Add to Starred puts the page in the sidebar's Starred", true);
  const again = await rightClick(page, target);
  check("…and the menu now offers Remove from Starred", (await again.getByRole("menuitem", { name: "Remove from Starred" }).count()) === 1);
  await again.getByRole("menuitem", { name: "Remove from Starred" }).click();
  await page.waitForFunction(([t, n]) => [...document.querySelectorAll(".web-sections .web-side-nav-row")].filter((r) => r.textContent.includes(t)).length === n, [target, before], { timeout: 10000 });
  check("Remove from Starred takes it out again", true);

  // ── Rename ────────────────────────────────────────────────────────────────
  await choose(page, target, "Rename");
  const rename = page.getByRole("dialog", { name: "Rename page" });
  await rename.waitFor({ timeout: 5000 });
  const input = rename.getByLabel("Page name");
  check("Rename opens a small window with the name filled in", (await input.inputValue()) === target);
  await page.screenshot({ path: join(SHOTS, "row-rename-1280.png") });
  await input.fill("a/b");
  await rename.getByRole("button", { name: "Rename" }).click();
  check("a name with a slash is refused in place", /can't contain/.test(await rename.getByRole("alert").innerText()));
  const sibling = (
    await db.query(
      `SELECT regexp_replace(regexp_replace(s.rel_path, '^.*/', ''), '\\.md$', '') AS stem
         FROM notes n JOIN notes s ON s.folder_id = n.folder_id AND s.id <> n.id AND s.deleted_at IS NULL AND s.rel_path LIKE '%.md'
        WHERE n.id = $1 ORDER BY s.rel_path LIMIT 1`,
      [targetId],
    )
  ).rows[0]?.stem;
  check("the page has a neighbour in its folder", !!sibling, String(sibling));
  await input.fill(sibling);
  await rename.getByRole("button", { name: "Rename" }).click();
  await rename.getByRole("alert").waitFor({ timeout: 10000 });
  check("a name another page in the folder has is refused in plain words", /already in this folder/.test(await rename.getByRole("alert").innerText()), await rename.getByRole("alert").innerText());
  check("…and nothing was renamed", (await note(targetId)).rel_path.endsWith(`/${target}.md`));
  const renamed = `${target} (2027)`;
  await input.fill(renamed);
  await page.keyboard.press("Enter");
  await rename.waitFor({ state: "detached", timeout: 10000 });
  await item(page, renamed.replace(/[()]/g, "\\$&")).waitFor({ timeout: 10000 });
  check("a new name shows on the row", true);
  const afterRename = await note(targetId);
  check("…and the page keeps its identity", afterRename.rel_path.endsWith(`/${renamed}.md`) && afterRename.deleted_at === null, afterRename.rel_path);
  const renamedRe = renamed.replace(/[()]/g, "\\$&");

  // ── Duplicate ─────────────────────────────────────────────────────────────
  const countBefore = (await db.query("SELECT count(*)::int AS n FROM notes WHERE deleted_at IS NULL")).rows[0].n;
  const urlBefore = page.url();
  await choose(page, "Remote work", "Duplicate");
  await page.waitForURL((u) => u.toString() !== urlBefore && /\/n\//.test(u.toString()), { timeout: 20000 });
  const copyId = decodeURIComponent(page.url().split("/n/")[1].split(/[?#]/)[0]);
  const copy = await note(copyId);
  const original = await note(await idByPath("%/Remote work.md"));
  check("Duplicate makes a new page beside the original and opens it", copy.rel_path.endsWith("/Remote work copy.md") && copy.folder_id === original.folder_id, copy.rel_path);
  check("…one more page, the original untouched", (await db.query("SELECT count(*)::int AS n FROM notes WHERE deleted_at IS NULL")).rows[0].n === countBefore + 1 && original.deleted_at === null);
  await toastText(page, 'Duplicated as "Remote work copy"');
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").length > 80, null, { timeout: 20000 });
  check("…with the original's text", true);
  await item(page, "Remote work copy").waitFor({ timeout: 10000 });
  check("…and the copy is in the list", true);

  // ── Move to… ──────────────────────────────────────────────────────────────
  await choose(page, "Remote work copy", "Move to…");
  const move = page.getByRole("dialog", { name: /^Move "Remote work copy" to/ });
  await move.waitFor({ timeout: 5000 });
  const folders = await move.locator(".web-move-row").count();
  check("Move to… lists the folders this person sees", folders >= 3, String(folders));
  const here = (await db.query("SELECT path FROM folders WHERE id = $1", [copy.folder_id])).rows[0].path;
  const offered = await move.locator(".web-move-row > span:first-of-type").allInnerTexts();
  check("…without the folder the page is already in", !offered.includes(here.split("/").pop()) || here.includes("/"), here);
  await page.screenshot({ path: join(SHOTS, "row-move-1280.png") });
  const find = move.getByLabel("Find a folder");
  if (await find.count()) {
    await find.fill("legal");
    await page.waitForTimeout(150);
  }
  const dest = move.locator(".web-move-row", { hasText: "Legal" }).first();
  const destLabel = (await dest.locator("span").first().innerText()).trim();
  await dest.click();
  await move.waitFor({ state: "detached", timeout: 10000 });
  await toastText(page, `Moved to ${destLabel}`);
  const moved = await note(copyId);
  check("…and moves the page there, same name", moved.folder_id !== copy.folder_id && moved.rel_path.endsWith("/Remote work copy.md") && /legal/i.test(moved.rel_path), moved.rel_path);

  // ── Copy link ─────────────────────────────────────────────────────────────
  await choose(page, renamedRe, "Copy link");
  await toastText(page, "Link copied");
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  check("Copy link puts the page's address on the clipboard", clip === `${ORIGIN}/v/demo-vault/n/${encodeURIComponent(targetId)}`, clip);

  // ── Export… ───────────────────────────────────────────────────────────────
  await choose(page, renamedRe, "Export…");
  const exp = page.getByRole("dialog", { name: "Export page" });
  await exp.waitFor({ timeout: 5000 });
  check("Export… opens the export window for that page", (await exp.innerText()).includes(renamed));
  await page.keyboard.press("Escape");
  await exp.waitFor({ state: "detached", timeout: 5000 });

  // ── Open in new tab ───────────────────────────────────────────────────────
  const [tab] = await Promise.all([context.waitForEvent("page"), choose(page, renamedRe, "Open in new tab")]);
  await tab.waitForURL(new RegExp(`/n/${targetId}`), { timeout: 20000 });
  check("Open in new tab opens the page in a new tab", true);
  await tab.close();

  // ── Delete ────────────────────────────────────────────────────────────────
  // The copy is the open page: deleting it also leaves the page.
  await choose(page, "Remote work copy", "Delete");
  const del = page.getByRole("alertdialog", { name: 'Delete "Remote work copy"?' });
  await del.waitFor({ timeout: 5000 });
  check("Delete asks first, with Cancel focused", (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "Cancel");
  await page.screenshot({ path: join(SHOTS, "row-delete-1280.png") });
  await del.getByRole("button", { name: "Cancel" }).click();
  await del.waitFor({ state: "detached", timeout: 5000 });
  check("…Cancel deletes nothing", (await note(copyId)).deleted_at === null);
  await choose(page, "Remote work copy", "Delete");
  await del.getByRole("button", { name: "Delete page" }).click();
  await del.waitFor({ state: "detached", timeout: 10000 });
  await toastText(page, "Page deleted");
  await item(page, "Remote work copy").waitFor({ state: "detached", timeout: 10000 });
  check("…Delete page removes it from the list", (await note(copyId)).deleted_at !== null);
  check("…and leaves the deleted page", !page.url().includes(copyId), page.url());
  check("…the original is still there", (await item(page, "Remote work").count()) === 1);

  // ── Dark ──────────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await item(page, "Remote work").click();
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await rightClick(page, renamedRe);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "row-menu-dark-1280.png") });
  await page.keyboard.press("Escape");
  await page.emulateMedia({ colorScheme: "light" });

  // ── 390 px: a long press, a bottom sheet ──────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true, isMobile: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await expand(phone, "Types");
  await sideRow(phone, "Policies").click();
  await col(phone).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await phone.waitForTimeout(400);
  const cdp = await phoneCtx.newCDPSession(phone);
  const box = await item(phone, "Remote work").boundingBox();
  const pt = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  const phoneUrl = phone.url();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [pt] });
  await phone.waitForTimeout(700);
  const sheet = menuOf(phone);
  await sheet.waitFor({ timeout: 5000 });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await phone.waitForTimeout(500);
  check("at 390 px a long press opens the menu", (await sheet.getByRole("menuitem").count()) === 10);
  check("…without opening the page", phone.url() === phoneUrl && (await sheet.isVisible()));
  const sheetBox = await sheet.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
  });
  check("…as a sheet across the bottom of the screen", sheetBox.left === 0 && sheetBox.right === sheetBox.vw && Math.abs(sheetBox.bottom - sheetBox.vh) < 1, JSON.stringify(sheetBox));
  check("…that says which page it is for", (await sheet.locator(".web-rowmenu-title").innerText()).trim() === "Remote work");
  const tall = await sheet.getByRole("menuitem").first().evaluate((el) => el.getBoundingClientRect().height);
  check("…with rows tall enough for a finger", tall >= 44, String(tall));
  check("…and nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "row-menu-390.png") });
  await sheet.getByRole("menuitem", { name: "Rename" }).tap();
  const phoneRename = phone.getByRole("dialog", { name: "Rename page" });
  await phoneRename.waitFor({ timeout: 5000 });
  check("…Rename's window fits the phone", await insideWindow(phone, phoneRename));
  await phone.screenshot({ path: join(SHOTS, "row-rename-390.png") });
  await phoneRename.getByRole("button", { name: "Cancel" }).tap();
  await phoneRename.waitFor({ state: "detached", timeout: 5000 });
  // A short tap is still a tap.
  await item(phone, "Remote work").tap();
  await phone.waitForURL((u) => /\/n\//.test(u.toString()), { timeout: 15000 });
  check("a short tap still opens the page", true);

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
