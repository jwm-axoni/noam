// Browser run for the notes-list column's header (picked option A "One View
// menu": sort, search, one View button and +; mockups and the parity list in
// docs/design/list-header/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-list-header.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium on the Policies list:
//    - the header is title, count, sort, search, View, + and no table/board
//      switch; every row has an outline icon, never an emoji;
//    - the View menu groups by tag (a page under each of its tags), by date,
//      status and owner, sorts by title and by date created (the server's
//      sort), and turns tags, status, preview text and owner on and off;
//    - the choice is remembered per list across a reload; groups fold;
//    - search narrows the loaded rows;
//    - at 390 px the same header and menu fit; plus dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-list-header).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4411).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_listhead";
const PORT = Number(process.env.WEB_E2E_PORT || 4411);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-list-header");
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

const sec = (page, name) => page.locator(".web-sec-head", { hasText: name });
async function expand(page, name) {
  const h = sec(page, name);
  if ((await h.getAttribute("aria-expanded")) !== "true") await h.click();
}
// By its exact name: "Policies" must not also match the saved filter "HR policies to review".
const row = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const col = (page) => page.locator(".web-list-col");
const titles = (page) => col(page).locator(".web-list-item .web-list-name").allInnerTexts();
const groupNames = async (page) => (await col(page).locator(".web-list-group-name").allTextContents()).map((t) => t.trim());

async function openMenu(page) {
  const btn = col(page).getByRole("button", { name: "View", exact: true });
  if ((await btn.getAttribute("aria-expanded")) !== "true") await btn.click();
  await col(page).getByRole("menu", { name: "View" }).waitFor({ timeout: 5000 });
  return col(page).getByRole("menu", { name: "View" });
}
async function closeMenu(page) {
  await page.keyboard.press("Escape");
  await col(page).getByRole("menu", { name: "View" }).waitFor({ state: "detached", timeout: 5000 });
}
async function pick(page, role, name) {
  const menu = await openMenu(page);
  await menu.getByRole(role, { name, exact: true }).click();
  await page.waitForTimeout(350);
}
/**
 * Set one of "Show on each row" to on or off, whatever it starts as: the quiet column (Serenity, the
 * default theme) starts with only Preview text on, every other theme with all four on.
 */
async function setSwitch(page, name, on) {
  const menu = await openMenu(page);
  const sw = menu.getByRole("menuitemcheckbox", { name, exact: true });
  if ((await sw.getAttribute("aria-checked")) !== String(on)) {
    await sw.click();
    await page.waitForTimeout(350);
  }
}

async function openPolicies(page) {
  await expand(page, "Types");
  await row(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
}

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The header ────────────────────────────────────────────────────────────
  await openPolicies(page);
  const head = col(page).locator(".web-list-head");
  const count = await head.locator(".web-list-count").getAttribute("title");
  const rows = await col(page).locator(".web-list-item").count();
  check("the header counts the pages", count === `${rows} pages` && rows >= 8, count);
  check("…shows the sort", (await head.locator(".web-list-sortbtn").innerText()).trim() === "Updated");
  check("…has search, View and New page", (await head.getByRole("button", { name: "Search this list" }).count()) === 1 && (await head.getByRole("button", { name: "View", exact: true }).count()) === 1 && (await head.getByRole("button", { name: "New page" }).count()) === 1);
  check("…and no list/table/board switch", (await page.locator(".web-view-switch").count()) === 0);
  check("every row has an outline icon", (await col(page).locator(".web-list-item .web-list-icon svg").count()) === rows);
  const coloured = await col(page).locator(".web-list-item", { hasText: "Remote work" }).locator(".web-list-icon").evaluate((el) => el.style.getPropertyValue("--icon-light"));
  check("…in the page's own colour", coloured !== "", coloured);
  check("…and no emoji in any title", !(await titles(page)).some((t) => /\p{Extended_Pictographic}/u.test(t)));
  check("the note stays beside the list", await page.locator(".web-main").isVisible());
  await col(page).locator(".web-list-item", { hasText: "Remote work" }).click();
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, "list-header-1280.png") });

  // ── The View menu ─────────────────────────────────────────────────────────
  const menu = await openMenu(page);
  const labels = (await menu.locator(".web-list-viewmenu-h").allTextContents()).map((t) => t.trim().toLowerCase());
  // An owner on a type's list also gets the Type part first (page types, docs/design/types/).
  check("the View menu has Type, Group by, Sort by and Show on each row", JSON.stringify(labels) === JSON.stringify(["type", "group by", "sort by", "show on each row"]), labels.join(" | "));
  // The list's page properties join the menu once its rows have been read with them.
  await menu.locator('[role="menuitemcheckbox"][aria-label^="Property "]').first().waitFor({ timeout: 10000 });
  check("…with five ways to group", (await menu.getByRole("menuitemradio").count()) === 8 && (await menu.locator('[role="menuitemcheckbox"]:not([aria-label^="Property "])').count()) === 4);
  check("…None and Last updated chosen at first", (await menu.getByRole("menuitemradio", { name: "None" }).getAttribute("aria-checked")) === "true" && (await menu.getByRole("menuitemradio", { name: /^Last updated/ }).getAttribute("aria-checked")) === "true");
  await menu.getByRole("menuitemradio", { name: "Date updated", exact: true }).click();
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(SHOTS, "list-view-menu-1280.png") });
  await closeMenu(page);
  const dateGroups = await groupNames(page);
  const ORDER = ["Today", "Yesterday", "This week", "This month", "Earlier"];
  check("grouping by date draws date headings in calendar order", dateGroups.length >= 1 && dateGroups.every((g) => ORDER.includes(g)) && JSON.stringify(dateGroups) === JSON.stringify(ORDER.filter((g) => dateGroups.includes(g))), dateGroups.join(" | "));

  // Group by tag, sorted by title, tags and preview text off (the mockup's second state).
  await pick(page, "menuitemradio", "Tag");
  await pick(page, "menuitemradio", "Title A to Z");
  await setSwitch(page, "Tags", false);
  await setSwitch(page, "Preview text", false);
  await setSwitch(page, "Status", true);
  await closeMenu(page);
  const tagGroups = await groupNames(page);
  check("grouping by tag draws a heading per tag", tagGroups.includes("# hr") && tagGroups.includes("# finance") && tagGroups.includes("# legal"), tagGroups.join(" | "));
  check("…biggest first", tagGroups[0] === "# hr", tagGroups.join(" | "));
  const under = (g) => col(page).locator(".web-list-group", { has: page.locator(".web-list-group-name", { hasText: new RegExp(`^# ${g}$`) }) }).locator(".web-list-name").allInnerTexts();
  check("a page with two tags shows under both", (await under("hr")).includes("Expense reimbursement") && (await under("finance")).includes("Expense reimbursement"));
  const hr = await under("hr");
  check("…rows inside a group are A to Z", JSON.stringify(hr) === JSON.stringify([...hr].sort((a, b) => a.localeCompare(b))), hr.join(" | "));
  check("the header says Title", (await head.locator(".web-list-sortbtn").innerText()).trim() === "Title");
  check("tags and preview text are off the rows", (await col(page).locator(".web-list-tag").count()) === 0 && (await col(page).locator(".web-list-excerpt").count()) === 0);
  check("…status stays", (await col(page).locator(".web-list-pill").count()) > 0);
  await page.screenshot({ path: join(SHOTS, "list-grouped-by-tag-1280.png") });

  // Groups fold.
  const hrHead = col(page).locator(".web-list-group-head", { hasText: "# hr" });
  const before = await col(page).locator(".web-list-item").count();
  await hrHead.click();
  check("a group folds", (await hrHead.getAttribute("aria-expanded")) === "false" && (await col(page).locator(".web-list-item").count()) === before - hr.length);
  await hrHead.click();

  // The choice is this list's, on this device.
  await page.reload({ waitUntil: "load" });
  await col(page).locator(".web-list-group-head").first().waitFor({ timeout: 20000 });
  check("the view is remembered after a reload", (await groupNames(page))[0] === "# hr" && (await col(page).locator(".web-list-excerpt").count()) === 0);
  await expand(page, "Types");
  await row(page, "Projects").click();
  await col(page).locator("h2", { hasText: "Projects" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  check("…and another list keeps its own", (await col(page).locator(".web-list-group-head").count()) === 0 && (await col(page).locator(".web-list-sortbtn").innerText()).trim() === "Updated");

  // Status and owner groups, then back to a plain list sorted by date created.
  await row(page, "Policies").click();
  await col(page).locator(".web-list-group-head").first().waitFor({ timeout: 15000 });
  await pick(page, "menuitemradio", "Status");
  await closeMenu(page);
  const statusGroups = await groupNames(page);
  const SORDER = ["Stale", "Needs review", "Draft", "Approved", "No status"];
  check("grouping by status puts what needs attention first", statusGroups.length >= 2 && JSON.stringify(statusGroups) === JSON.stringify(SORDER.filter((g) => statusGroups.includes(g))), statusGroups.join(" | "));
  await page.screenshot({ path: join(SHOTS, "list-grouped-by-status-1280.png") });
  await pick(page, "menuitemradio", "Owner");
  await closeMenu(page);
  check("grouping by owner names people", (await groupNames(page)).length >= 2);
  await pick(page, "menuitemradio", "None");
  await pick(page, "menuitemradio", "Date created");
  await setSwitch(page, "Tags", true);
  await setSwitch(page, "Preview text", true);
  await setSwitch(page, "Owner", false);
  await closeMenu(page);
  const created = await titles(page);
  const expected = (await db.query(
    `SELECT n.rel_path FROM notes n JOIN note_index i ON i.doc_id = n.id
      WHERE n.deleted_at IS NULL AND i.content ~ '(^|\n)type: policy(\n|$)' ORDER BY n.created_at DESC, n.id COLLATE "C" DESC`,
  )).rows.map((r) => r.rel_path.split("/").pop().replace(/\.md$/, ""));
  check("Date created is the server's order, newest page first", JSON.stringify(created) === JSON.stringify(expected.filter((t) => created.includes(t)).slice(0, created.length)) && created.length >= 8, created.join(" | "));
  check("…the header says Created", (await head.locator(".web-list-sortbtn").innerText()).trim() === "Created");
  check("…and the owner is off the rows", !(await col(page).locator(".web-list-when").allInnerTexts()).some((t) => t.includes("·")));

  // ── Search ────────────────────────────────────────────────────────────────
  await head.getByRole("button", { name: "Search this list" }).click();
  const box = col(page).getByRole("searchbox", { name: "Search Policies" });
  await box.fill("leave");
  await page.waitForTimeout(200);
  const found = await titles(page);
  check("search narrows the list", found.length >= 1 && found.length < created.length && found.includes("Parental leave"), found.join(" | "));
  await page.screenshot({ path: join(SHOTS, "list-search-1280.png") });
  await box.fill("zzzz nothing");
  check("…and says when nothing matches", (await col(page).locator(".web-list-quiet").innerText()).includes("No page here matches"));
  await box.press("Escape");
  check("Esc clears it", (await titles(page)).length === created.length && (await box.count()) === 0);

  // Dark mode, grouped by tag.
  await pick(page, "menuitemradio", "Tag");
  await closeMenu(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await openMenu(page);
  await page.screenshot({ path: join(SHOTS, "list-view-menu-dark-1280.png") });
  await closeMenu(page);
  await page.emulateMedia({ colorScheme: "light" });

  // ── Keyboard: the menu takes focus, arrows walk it, Esc hands focus back ──
  await pick(page, "menuitemradio", "None");
  await closeMenu(page);
  const sortBtn = head.locator(".web-list-sortbtn");
  await sortBtn.click();
  const kbMenu = col(page).getByRole("menu", { name: "View" });
  await kbMenu.waitFor({ timeout: 5000 });
  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  check("opening the menu puts focus on the chosen grouping", (await focused()) === "None", await focused());
  await page.keyboard.press("ArrowDown");
  check("…Arrow Down moves to the next item", (await focused()) === "Date updated", await focused());
  await page.keyboard.press("End");
  const lastItem = (await kbMenu.locator("[role^='menuitem']").last().innerText()).trim();
  check("…End goes to the last item", (await focused()) === lastItem, `${await focused()} / ${lastItem}`);
  await sortBtn.click();
  check("the sort button closes the menu it opened", (await kbMenu.count()) === 0);
  await sortBtn.click();
  await kbMenu.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await kbMenu.waitFor({ state: "detached", timeout: 5000 });
  check("Esc hands focus back to the button that opened it", await sortBtn.evaluate((el) => el === document.activeElement));

  // ── Header room: a long list's name is whole, and a space's line stays clear of the tools ──
  const uncut = (loc) => loc.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  check("Policies is not cut off", await uncut(head.locator("h2")));
  await row(page, "All notes").click();
  await col(page).locator("h2", { hasText: "All notes" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  // The old list's rows stay up until the new one lands, so wait for the count itself to change.
  await head.locator('.web-list-count[title*=" of "]').waitFor({ timeout: 15000 }).catch(() => {});
  const allLine = (await head.locator(".web-list-count").getAttribute("title")) ?? "";
  check("All notes counts what is loaded of the total", /^50 of [\d,]+ pages$/.test(allLine), allLine);
  check("…and its name is not cut off", await uncut(head.locator("h2")));
  await page.screenshot({ path: join(SHOTS, "list-all-notes-1280.png") });
  // Opening View asks for the rows' properties: the rows "Load more" brought stay where they are.
  await col(page).getByRole("button", { name: /Load more/ }).click();
  await page.waitForFunction(() => document.querySelectorAll(".web-list-col .web-list-item").length === 100, null, { timeout: 15000 });
  const propsRead = page.waitForResponse((r) => r.url().includes("/notes-list") && r.url().includes("properties=1"), { timeout: 15000 });
  await openMenu(page);
  const propsLimit = new URL((await propsRead).url()).searchParams.get("limit");
  await page.waitForTimeout(300);
  await closeMenu(page);
  check("opening View re-reads every row on screen", propsLimit === "100", String(propsLimit));
  check("opening View keeps the rows Load more brought", (await col(page).locator(".web-list-item").count()) === 100, String(await col(page).locator(".web-list-item").count()));

  // ── Page properties on each row ──────────────────────────────────────────────
  await row(page, "Projects").click();
  await col(page).locator("h2", { hasText: "Projects" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  const propSwitch = (name) => col(page).getByRole("menuitemcheckbox", { name: `Property ${name}`, exact: true });
  // The team and tags are what fold behind +N below: they are on, whatever the theme starts with.
  await setSwitch(page, "Tags", true);
  const pm = await openMenu(page);
  await propSwitch("due").waitFor({ timeout: 10000 });
  const offered = (await pm.locator(".web-list-viewmenu-key").allInnerTexts()).map((t) => t.trim());
  check("View offers the properties this list's pages have", offered.includes("status") && offered.includes("due") && offered.includes("owner"), offered.join(" | "));
  check("…never the type or the tags, which the row already says", !offered.includes("type") && !offered.includes("tags"), offered.join(" | "));
  check("…all off at first", (await pm.locator('[role="menuitemcheckbox"][aria-label^="Property "][aria-checked="true"]').count()) === 0 && (await col(page).locator(".web-list-tag.is-prop").count()) === 0);
  const menuFits = await pm.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight);
  check("…and the longer menu still fits the window", menuFits);
  await propSwitch("due").click();
  await page.waitForTimeout(350);
  check("a property's switch turns on", (await propSwitch("due").getAttribute("aria-checked")) === "true");
  await page.screenshot({ path: join(SHOTS, "list-view-menu-properties-1280.png") });
  await closeMenu(page);
  const dueChips = (await col(page).locator(".web-list-tag.is-prop").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check("…and each page that has it shows it as a chip", dueChips.length >= 5 && dueChips.every((t) => /^due \d{4}-\d{2}-\d{2}$/.test(t)), dueChips.slice(0, 4).join(" | "));
  const oneLine = () =>
    col(page).locator(".web-list-tags").evaluateAll((els) => els.every((el) => new Set([...el.children].map((c) => Math.round(c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2))).size <= 1));
  check("…on the row's one line of chips", await oneLine());
  await pick(page, "menuitemcheckbox", "Property status");
  await closeMenu(page);
  const firstRow = col(page).locator(".web-list-item", { has: page.locator(".web-list-tag.is-prop") }).first();
  const firstChips = (await firstRow.locator(".web-list-tag.is-prop").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check("with two on, a row shows both in the order they were switched on", firstChips.length === 2 && firstChips[0].startsWith("due ") && firstChips[1].startsWith("status "), firstChips.join(" | "));
  const folded = (await firstRow.locator(".web-list-tag.is-more").getAttribute("title").catch(() => null)) ?? "";
  check("…the team and tags folding behind +N, still one line", folded.length > 0 && (await oneLine()), folded);
  await page.screenshot({ path: join(SHOTS, "list-row-properties-1280.png") });
  await page.reload({ waitUntil: "load" });
  await col(page).locator(".web-list-tag.is-prop").first().waitFor({ timeout: 20000 });
  check("the choice is remembered after a reload", (await col(page).locator(".web-list-tag.is-prop").count()) >= 5);
  await expand(page, "Types");
  await row(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  check("…and it is this list's alone", (await col(page).locator(".web-list-tag.is-prop").count()) === 0);
  await row(page, "Projects").click();
  await col(page).locator("h2", { hasText: "Projects" }).waitFor({ timeout: 15000 });
  await pick(page, "menuitemcheckbox", "Property due");
  await pick(page, "menuitemcheckbox", "Property status");
  await closeMenu(page);
  check("switching them off takes the chips away", (await col(page).locator(".web-list-tag.is-prop").count()) === 0);

  // My notes, empty or not: "+" makes the page inside My notes, never at the shared root.
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.locator(".web-space-menu .web-space-card", { hasText: "My notes" }).click();
  await col(page).locator(".web-list-heading").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => /pages?$/.test(document.querySelector(".web-list-heading .web-list-count")?.textContent ?? ""), null, { timeout: 15000 });
  const clear = await page.evaluate(() => {
    const line = document.querySelector(".web-list-heading").getBoundingClientRect();
    const tools = document.querySelector(".web-list-tools").getBoundingClientRect();
    return line.right <= tools.left + 1;
  });
  check("in a space the heading stays clear of the tools", clear);
  await page.screenshot({ path: join(SHOTS, "list-my-notes-1280.png") });
  const rootBefore = (await db.query("SELECT count(*)::int AS n FROM notes WHERE rel_path NOT LIKE '%/%' AND deleted_at IS NULL")).rows[0].n;
  const urlBefore = page.url();
  await head.getByRole("button", { name: "New page" }).click();
  await page.waitForURL((u) => u.toString() !== urlBefore && /\/n\//.test(u.toString()), { timeout: 20000 });
  const madeId = decodeURIComponent(page.url().split("/n/")[1].split(/[?#]/)[0]);
  const made = (await db.query("SELECT rel_path FROM notes WHERE id = $1", [madeId])).rows[0]?.rel_path ?? "";
  check("New page from My notes lands in My notes", /^My notes - [^/]+\/Untitled/.test(made), made);
  const rootAfter = (await db.query("SELECT count(*)::int AS n FROM notes WHERE rel_path NOT LIKE '%/%' AND deleted_at IS NULL")).rows[0].n;
  check("…and nothing new sits at the shared root", rootAfter === rootBefore, `${rootBefore} → ${rootAfter}`);
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.locator(".web-space-menu .web-space-card", { hasText: "Demo Workspace" }).click();
  await page.waitForFunction(() => document.querySelector(".web-vault-sub")?.textContent === "Company space", null, { timeout: 15000 });

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await expand(phone, "Types");
  await row(phone, "Policies").click();
  await col(phone).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await phone.waitForTimeout(400);
  check("at 390 px the list takes the screen with the same header", (await col(phone).locator(".web-list-sortbtn").isVisible()) && (await col(phone).getByRole("button", { name: "View", exact: true }).isVisible()));
  check("…and nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "list-header-390.png") });
  // The mockup's first state: grouped by date, the menu open.
  await pick(phone, "menuitemradio", "Date updated");
  await openMenu(phone);
  const fits = await col(phone).getByRole("menu", { name: "View" }).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
  });
  check("…the View menu fits the screen", fits);
  await phone.screenshot({ path: join(SHOTS, "list-view-menu-390.png") });
  // The mockup's second state: grouped by tag, sorted by title, tags and preview text off.
  await pick(phone, "menuitemradio", "Tag");
  await pick(phone, "menuitemradio", "Title A to Z");
  await setSwitch(phone, "Tags", false);
  await setSwitch(phone, "Preview text", false);
  await phone.keyboard.press("Escape");
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "list-grouped-by-tag-390.png") });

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
