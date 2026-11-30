// Browser run for adding, renaming and deleting a knowledge base's sections on
// its front page (picked option A "On the front page"; mockups and parity list
// in docs/design/kb-sections/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-kb-sections.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the front page ends in a dashed "Add section" card and every section
//      card has a "More" menu: Rename, and Delete section, which is off with
//      "Move its N pages out first" while the section holds pages;
//    - the card opens a name box in place; an empty name, General, a taken
//      name and a slash are refused in plain words with nothing sent; Esc
//      closes it and gives focus back;
//    - "Legal" is added as a folder right under the knowledge base and shows
//      at once as an empty card; it is renamed, then deleted, each through the
//      real routes;
//    - the server itself refuses to delete a section that holds pages when
//      asked with ?ifEmpty=1;
//    - dark mode, and 390 px (one column, the name box and the menu inside the
//      window).
//    Then as a member who does not manage the knowledge base: no Add section
//    card, no menus, and no empty section (the page is as it was).
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-kb-sections).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4433).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_kb_sections";
const PORT = Number(process.env.WEB_E2E_PORT || 4433);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-kb-sections");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER = "demo-owner@example.invalid";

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

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // The run asks the server for one refusal on purpose (the 409 below).
    if (msg.type() === "error" && !/status of 409/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const home = (page) => page.locator(".web-kbhome");
const cards = (page) => home(page).locator(".web-kbhome-card:not(.is-add)");
const card = (page, name) => cards(page).filter({ has: page.getByRole("heading", { name, exact: true }) });
const addCard = (page) => home(page).locator(".web-kbhome-card.is-add");
const more = (page, name) => home(page).getByRole("button", { name: `More for ${name}`, exact: true });
const menu = (page) => page.locator(".web-menu.web-kbhome-menu");
const names = (page) => cards(page).locator("h2").allInnerTexts();
const alertText = async (loc) => ((await loc.locator("[role='alert']").count()) ? (await loc.locator("[role='alert']").innerText()).trim() : null);
const insideWindow = (loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
  });
const openFrontPage = async (page) => {
  await page.goto(`${ORIGIN}/v/demo-vault/kb`, { waitUntil: "load" });
  await cards(page).first().waitFor({ timeout: 20000 });
};

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const kb = await one(
    `SELECT k.folder_id, f.path FROM knowledge_bases k JOIN folders f ON f.id = k.folder_id
      WHERE k.org_id = $1 AND k.group_id IS NULL`,
    [org.id],
  );
  check("the demo seed gives the company a knowledge base", !!kb, kb?.path);
  const sectionRow = (name) =>
    one(`SELECT id, name, path FROM folders WHERE parent_id = $1 AND lower(name) = lower($2)`, [kb.folder_id, name]);
  const hr = await sectionRow("HR");

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The front page, for someone who manages the knowledge base ────────────
  await openFrontPage(page);
  const before = await names(page);
  check("the front page lists the sections", before.join(" | ") === "HR | Finance | Onboarding | IT & Security | Teams", before.join(" | "));
  check("a dashed Add section card comes after the last section", (await addCard(page).count()) === 1 && (await addCard(page).innerText()).trim() === "Add section");
  const lastIsAdd = await home(page).locator(".web-kbhome-card").last().evaluate((el) => el.classList.contains("is-add") && getComputedStyle(el).borderTopStyle === "dashed");
  check("…last in the grid, with a dashed outline", lastIsAdd);
  check("every section card has a More menu", (await home(page).locator(".web-kbhome-card-more").count()) === before.length);

  // The ⋯ menu of a section that holds pages.
  await more(page, "HR").click();
  await menu(page).waitFor({ timeout: 5000 });
  const hrCount = Number((await card(page, "HR").locator(".web-kbhome-card-count").innerText()).replace(/\D/g, ""));
  const items = (await menu(page).getByRole("menuitem").allInnerTexts()).map((t) => t.trim());
  check("the menu offers Rename and Delete section", items.join(" | ") === "Rename | Delete section", items.join(" | "));
  const del = menu(page).getByRole("menuitem", { name: "Delete section" });
  check("Delete section is off while the section holds pages", await del.isDisabled());
  const why = (await menu(page).locator(".web-kbhome-menu-why").innerText()).trim();
  check("…and says how many pages are in the way", why === `Move its ${hrCount} pages out first`, why);
  check("the menu stays inside the window", await insideWindow(menu(page)));
  await page.keyboard.press("Escape");
  await menu(page).waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes the menu and gives focus back", await more(page, "HR").evaluate((el) => el === document.activeElement));

  // ── Adding a section ──────────────────────────────────────────────────────
  await addCard(page).click();
  const form = home(page).getByRole("form", { name: "New section" });
  await form.waitFor({ timeout: 5000 });
  const box = form.getByLabel("Section name");
  check("a click opens a name box in place, with the cursor in it", await box.evaluate((el) => el === document.activeElement));
  let folders = Number((await one(`SELECT count(*)::int AS n FROM folders WHERE parent_id = $1`, [kb.folder_id])).n);
  const refuse = async (typed, said) => {
    await box.fill(typed);
    await form.getByRole("button", { name: "Add section" }).click();
    await form.locator("[role='alert']").waitFor({ timeout: 5000 });
    check(`"${typed}" is refused in plain words`, (await alertText(form)) === said, (await alertText(form)) ?? "");
  };
  await refuse("", "Give the section a name.");
  await refuse("General", "General is where pages without a section go. Pick another name.");
  await refuse("hr", "There is already a section with that name.");
  await refuse("Legal/Contracts", 'A name can\'t contain / \\ : * ? " < > |');
  await refuse("Travel policy.md", "A name can't end in .md or .html.");
  const after = Number((await one(`SELECT count(*)::int AS n FROM folders WHERE parent_id = $1`, [kb.folder_id])).n);
  check("…and nothing was added", after === folders);
  await box.fill("Leg");
  check("typing clears the message", (await alertText(form)) === null);
  await page.keyboard.press("Escape");
  await form.waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes the box and gives focus back to the card", await addCard(page).evaluate((el) => el === document.activeElement));

  // As drawn: the name box open with "Legal" in it, and a section's menu open.
  await addCard(page).click();
  await box.fill("Legal");
  await more(page, "HR").click();
  await menu(page).waitFor({ timeout: 5000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "kbsec-1-add-and-menu-1280.png") });
  await page.keyboard.press("Escape");
  await menu(page).waitFor({ state: "detached", timeout: 5000 });
  check("the name typed so far is kept while a menu opens", (await box.inputValue()) === "Legal");
  await box.press("Enter");
  await card(page, "Legal").waitFor({ timeout: 15000 });
  const legal = await sectionRow("Legal");
  check("Enter adds the section as a folder right under the knowledge base", legal?.path === `${kb.path}/Legal`, legal?.path);
  check("…and it shows at once, after the sections with pages", (await names(page)).join(" | ") === "HR | Finance | Onboarding | IT & Security | Teams | Legal", (await names(page)).join(" | "));
  check("…as an empty card", (await card(page, "Legal").locator(".web-kbhome-card-empty").innerText()).trim() === "No pages yet." && (await card(page, "Legal").locator(".web-kbhome-seeall, .web-kbhome-card-count").count()) === 0);
  check("…and the name box is closed again", (await form.count()) === 0 && (await addCard(page).innerText()).trim() === "Add section");
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "kbsec-2-added-1280.png") });

  // ── Renaming ──────────────────────────────────────────────────────────────
  await more(page, "Legal").click();
  await menu(page).getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename section" });
  await rename.waitFor({ timeout: 5000 });
  const renameBox = rename.getByLabel("Section name");
  check("Rename opens a small window with the name selected", (await renameBox.inputValue()) === "Legal" && (await renameBox.evaluate((el) => el === document.activeElement && el.selectionStart === 0 && el.selectionEnd === el.value.length)));
  await renameBox.fill("Finance");
  await rename.getByRole("button", { name: "Rename" }).click();
  check("a taken name is refused in the window", (await alertText(rename)) === "There is already a section with that name.");
  await renameBox.fill("Legal & Compliance");
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "kbsec-3-rename-1280.png") });
  await rename.getByRole("button", { name: "Rename" }).click();
  await card(page, "Legal & Compliance").waitFor({ timeout: 15000 });
  const renamed = await one(`SELECT name, path FROM folders WHERE id = $1`, [legal.id]);
  check("Rename renames the same folder", renamed?.name === "Legal & Compliance" && renamed.path === `${kb.path}/Legal & Compliance`, renamed?.path);
  check("…and the card follows", (await card(page, "Legal").count()) === 0 && (await rename.count()) === 0);
  check("…with focus back on its menu button", await more(page, "Legal & Compliance").evaluate((el) => el === document.activeElement));

  // ── Deleting ──────────────────────────────────────────────────────────────
  await more(page, "Legal & Compliance").click();
  const delEmpty = menu(page).getByRole("menuitem", { name: "Delete section" });
  check("an empty section can be deleted, with no reason line", (await delEmpty.isEnabled()) && (await menu(page).locator(".web-kbhome-menu-why").count()) === 0);
  await delEmpty.click();
  const confirm = page.getByRole("alertdialog");
  await confirm.waitFor({ timeout: 5000 });
  check("Delete asks first, by name", (await confirm.locator("h2").innerText()).trim() === 'Delete the "Legal & Compliance" section?');
  check("…with focus on Cancel", await confirm.getByRole("button", { name: "Cancel" }).evaluate((el) => el === document.activeElement));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "kbsec-4-delete-1280.png") });
  await confirm.getByRole("button", { name: "Delete section" }).click();
  await card(page, "Legal & Compliance").waitFor({ state: "detached", timeout: 15000 });
  check("Delete removes the folder", !(await one(`SELECT id FROM folders WHERE id = $1`, [legal.id])));
  check("…and the page is as it was", (await names(page)).join(" | ") === before.join(" | "));

  // The server's own guard: a section with pages is never deleted this way.
  const guard = await page.evaluate(async (id) => {
    const r = await fetch(`/api/folders/${encodeURIComponent(id)}?ifEmpty=1`, { method: "DELETE", credentials: "include" });
    return { status: r.status, code: (await r.json()).code };
  }, hr.id);
  check("the server refuses to delete a section that holds pages", guard.status === 409 && guard.code === "folder_not_empty" && !!(await one(`SELECT id FROM folders WHERE id = $1`, [hr.id])), JSON.stringify(guard));

  // ── Dark mode ─────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await addCard(page).click();
  await box.fill("Legal");
  await more(page, "HR").click();
  await menu(page).waitFor({ timeout: 5000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "kbsec-5-add-and-menu-dark-1280.png") });
  await page.keyboard.press("Escape");
  await form.getByRole("button", { name: "Cancel" }).click();
  check("Cancel closes the name box and adds nothing", (await form.count()) === 0 && !(await sectionRow("Legal")));
  await page.emulateMedia({ colorScheme: "light" });

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await openFrontPage(phone);
  await addCard(phone).scrollIntoViewIfNeeded();
  await addCard(phone).tap();
  const phoneForm = home(phone).getByRole("form", { name: "New section" });
  await phoneForm.waitFor({ timeout: 5000 });
  await phoneForm.getByLabel("Section name").fill("Legal");
  check("at 390 px the name box fits the one column", (await noOverflow(phone)) && (await phoneForm.evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth)));
  const fontPx = await phoneForm.getByLabel("Section name").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  check("…and typing does not zoom the page (16 px text)", fontPx >= 16, String(fontPx));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "kbsec-6-add-390.png") });
  await phoneForm.getByRole("button", { name: "Cancel" }).tap();
  await home(phone).evaluate(() => window.scrollTo(0, 0));
  await card(phone, "HR").scrollIntoViewIfNeeded();
  await more(phone, "HR").tap();
  await menu(phone).waitFor({ timeout: 5000 });
  check("…and a section's menu opens inside the window", (await insideWindow(menu(phone))) && (await noOverflow(phone)));
  const tapSize = await more(phone, "HR").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return Math.min(r.width, r.height);
  });
  check("…from a button big enough to tap", tapSize >= 28, String(tapSize));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "kbsec-7-menu-390.png") });
  await phoneCtx.close();

  // ── Someone who doesn't manage the knowledge base ────────────────────────
  // An empty section first, so "everyone else sees the page as it was" has something to hide.
  await addCard(page).click();
  await box.fill("Drafts corner");
  await box.press("Enter");
  await card(page, "Drafts corner").waitFor({ timeout: 15000 });
  const member = await one(
    `SELECT u.email FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member'
        AND u.id NOT IN (SELECT user_id FROM group_stewards)
      ORDER BY u.email LIMIT 1`,
    [org.id],
  );
  check("the demo seed has a member who leads nothing", !!member);
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p2 = await signIn(ctx2, member.email);
  checkLayoutOnScreenshots(p2, problems, "member ");
  await openFrontPage(p2);
  check("a member who doesn't manage it gets no Add section card", (await addCard(p2).count()) === 0);
  check("…and no menus on the cards", (await home(p2).locator(".web-kbhome-card-more").count()) === 0);
  // As drawn: everyone else sees the page exactly as it was, so a section with no page yet stays out of it.
  const memberNames = await names(p2);
  check("…and sees the page as it was: the empty section is not on it", memberNames.join(" | ") === before.join(" | "), memberNames.join(" | "));
  await p2.waitForTimeout(300);
  await p2.screenshot({ path: join(SHOTS, "kbsec-8-member-1280.png") });
  await ctx2.close();

  // Leave the seed as it was found.
  await more(page, "Drafts corner").click();
  await menu(page).getByRole("menuitem", { name: "Delete section" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete section" }).click();
  await card(page, "Drafts corner").waitFor({ state: "detached", timeout: 15000 });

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
