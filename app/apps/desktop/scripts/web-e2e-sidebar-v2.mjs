// Browser run for the sidebar v2, the knowledge base front page and the
// outline icons (picked "Yes, build it as drawn" + option B "Wiki front page";
// mockups and parity list in docs/design/sidebar-v2/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-sidebar-v2.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase has
//    a company knowledge base (HR 10, Finance 8, Onboarding 7, IT & Security 6,
//    Teams 4 pages). Skip
//    the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the sidebar: Home, Inbox, Knowledge base, All notes, My notes; no tree,
//      no Folders, no Views; Types open, Filters then Starred under it, and no
//      Automations, Agents or Sources (off by default); outline icons only;
//    - Knowledge base opens the front page: title, counts, search, one card per
//      section (biggest first) with four pages and "See all N", Recently
//      verified, "+ New page"; search finds pages by name, text and tag;
//    - "See all" lands in the list grouped by section, at that section, with
//      its newest page open;
//    - list rows keep their chips on one line, extras behind "+N";
//    - the icon picker from the page's own icon and from a row's Change icon:
//      24 icons, 7 colours, Find an icon, the type's icon back; each change
//      checked on the row at once and in the server's list afterwards;
//    - a team space opens ITS knowledge base, My notes has no row, and an admin
//      sets up a knowledge base that is missing;
//    - 390 px (front page stacked, the list in front after See all, the picker
//      as a bottom sheet) and dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-sidebar-v2).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4423).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_sidebarv2";
const PORT = Number(process.env.WEB_E2E_PORT || 4423);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-sidebar-v2");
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
    problems.push(`console.error: ${msg.text()} ${msg.location().url ?? ""}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
// By its exact name: "Policies" must not also match the saved filter "HR policies to review".
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const col = (page) => page.locator(".web-list-col");
const item = (page, name) => col(page).locator(".web-list-item", { has: page.locator(".web-list-name", { hasText: new RegExp(`^${name}$`) }) });
/**
 * Switch "Show on each row" items on in the open list's View menu: the quiet column (Serenity, the
 * default theme) starts with only Preview text on, so a check that reads chips or states turns them on.
 */
async function showOnRows(page, names) {
  await col(page).getByRole("button", { name: "View", exact: true }).click();
  const menu = col(page).getByRole("menu", { name: "View" });
  await menu.waitFor({ timeout: 5000 });
  for (const n of names) {
    const sw = menu.getByRole("menuitemcheckbox", { name: n, exact: true });
    if ((await sw.getAttribute("aria-checked")) !== "true") {
      await sw.click();
      await page.waitForTimeout(350);
    }
  }
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 5000 });
}
const home = (page) => page.locator(".web-kbhome");
const picker = (page) => page.getByRole("dialog", { name: /^Icon for / });
const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ").trim();
const EMOJI = /\p{Extended_Pictographic}/u;
const switcher = (page) => page.locator(".web-side-top .web-vault-switch");
async function pickSpace(page, name) {
  await switcher(page).click();
  await page.locator(".web-space-menu").waitFor();
  await page.locator(".web-space-menu .web-space-card", { hasText: name }).first().click();
  await page.waitForFunction((n) => document.querySelector(".web-vault-label")?.textContent === n, name, { timeout: 15000 });
}
/** The server's own list row for a page, read as the signed-in person (the index trails a write). */
async function listedIcon(page, vaultId, docId, want) {
  const start = Date.now();
  let got = null;
  while (Date.now() - start < 15000) {
    got = await page.evaluate(
      async ([v, d]) => {
        const r = await (await fetch(`/api/vaults/${v}/notes-list?type=project&limit=200`)).json();
        return r.items.find((i) => i.docId === d)?.icon ?? null;
      },
      [vaultId, docId],
    );
    if (JSON.stringify(got) === JSON.stringify(want)) return got;
    await page.waitForTimeout(500);
  }
  return got;
}
const insideWindow = (page, loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
  });

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  const org = await one(`SELECT id, name FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const kbPages = (
    await db.query(
      `SELECT n.rel_path FROM notes n WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.rel_path LIKE 'Knowledge base/%' ORDER BY n.rel_path`,
      [vault.id],
    )
  ).rows.map((r) => r.rel_path);
  check("the seed has a company knowledge base of 35 pages", kbPages.length === 35, String(kbPages.length));

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The sidebar ───────────────────────────────────────────────────────────
  await sideRow(page, "Knowledge base").waitFor({ timeout: 20000 });
  await page.locator("#web-sec-types .web-side-nav-row").first().waitFor({ timeout: 20000 });
  await page.locator(".web-sec-filters").waitFor({ timeout: 20000 });
  const topRows = (await page.locator(".web-sec-top .web-side-nav-row").allInnerTexts()).map((t) => t.split("\n")[0].trim());
  check("the top band is Home, Inbox, Knowledge base, All notes, My notes", JSON.stringify(topRows) === JSON.stringify(["Home", "Inbox", "Knowledge base", "All notes", "My notes"]), topRows.join(" | "));
  const heads = (await page.locator(".web-sections .web-sec-head").allInnerTexts()).map((h) => h.trim().toLowerCase());
  // Automations, Agents and Sources are off until an admin turns them on (issue #249).
  check("the groups are Types, Filters and Starred: no Automations, Agents or Sources by default", JSON.stringify(heads) === JSON.stringify(["types", "filters", "starred"]), heads.join(" | "));
  check("no Folders, Views, Teams or Archive in the sidebar", !/folders|views|teams|archive/i.test(heads.join(" ")) && (await page.locator(".web-sidebar .web-tree, .web-sec-kb").count()) === 0);
  check("Types is open without a click", (await page.locator(".web-sec-head", { hasText: "Types" }).getAttribute("aria-expanded")) === "true");
  check("…and so is Filters, the person's saved lists", (await page.locator(".web-sec-head", { hasText: "Filters" }).getAttribute("aria-expanded")) === "true");
  check("…and Starred starts closed", (await page.locator(".web-sec-head[aria-expanded='false']").count()) === 1);
  const typeRows = page.locator("#web-sec-types .web-side-nav-row");
  const typeCount = await typeRows.count();
  check("every type row draws an outline icon in a colour", typeCount >= 5 && (await page.locator("#web-sec-types .web-side-nav-row .web-page-icon[style*='--icon-light'] svg").count()) === typeCount, String(typeCount));
  check("every top row has an outline icon", (await page.locator(".web-sec-top .web-side-nav-row > svg, .web-sec-top .web-side-nav-row > span > svg").count()) >= 5);
  check("no emoji anywhere in the sidebar", !EMOJI.test(await page.locator(".web-sidebar").innerText()));
  const numbered = await page.locator(".web-sections .web-side-nav-row").evaluateAll((els) => els.filter((el) => el.querySelector(".web-sec-count")).map((el) => el.querySelector(".web-sec-label")?.textContent));
  check("no row carries a total: only Inbox keeps its number", numbered.every((n) => n === "Inbox") && !/\d/.test(await text(sideRow(page, "Knowledge base"))), numbered.join(" | "));

  // ── The knowledge base front page ─────────────────────────────────────────
  await sideRow(page, "Knowledge base").click();
  await page.waitForURL(/\/v\/demo-vault\/kb$/, { timeout: 15000 });
  await home(page).locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  check("Knowledge base opens the front page", (await text(home(page).locator("h1"))) === `${org.name} knowledge base`);
  check("…with the row as the only open one", (await page.locator(".web-sections .web-side-nav-row.is-active").count()) === 1 && (await sideRow(page, "Knowledge base").getAttribute("aria-current")) === "page");
  check("…and no list column beside it", (await col(page).count()) === 0);
  check("the subtitle counts pages and sections", (await text(home(page).locator(".web-kbhome-sub"))) === "The company wiki. Every page here is verified by its owner. 35 pages, 5 sections.");
  const cards = home(page).locator(".web-kbhome-card:not(.is-add)");
  const cardHeads = await Promise.all([0, 1, 2, 3, 4].map(async (i) => `${await text(cards.nth(i).locator("h2"))} · ${await text(cards.nth(i).locator(".web-kbhome-card-count"))}`));
  check("one card per section, biggest first", (await cards.count()) === 5 && JSON.stringify(cardHeads) === JSON.stringify(["HR · 10 pages", "Finance · 8 pages", "Onboarding · 7 pages", "IT & Security · 6 pages", "Teams · 4 pages"]), cardHeads.join(" | "));
  const hrPages = await cards.nth(0).locator(".web-kbhome-page-name").allInnerTexts();
  check("a card lists its four most recently verified pages", JSON.stringify(hrPages) === JSON.stringify(["Working from home", "Taking parental leave", "Core working hours", "Code of conduct"]), hrPages.join(" | "));
  check("…each marked Verified", (await cards.nth(0).locator(".web-kbhome-page [aria-label='Verified']").count()) === 4);
  const seeAll = await home(page).locator(".web-kbhome-seeall").allInnerTexts();
  check("…and ends in See all N", JSON.stringify(seeAll.map((s) => s.trim())) === JSON.stringify(["See all 10", "See all 8", "See all 7", "See all 6", "See all 4"]), seeAll.join(" | "));
  const recent = await home(page).locator(".web-kbhome-recent .web-kbhome-page").allInnerTexts();
  check("Recently verified leads with the newest three", recent.length === 3 && /^Working from home\s+\dh ago$/.test(recent[0].replace(/\s+/g, " ").trim()), recent.join(" | "));
  check("the top bar names the page and offers + New page", (await text(page.locator(".web-topbar"))).includes("Knowledge base") && (await page.locator(".web-topbar").getByRole("button", { name: "New page" }).count()) === 1);
  check("no emoji on the front page", !EMOJI.test(await home(page).innerText()));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "kb-home-1280.png") });

  // Search: a name, a tag, then nothing.
  const box = home(page).getByRole("searchbox", { name: "Search the knowledge base" });
  await box.fill("laptop");
  const results = home(page).getByRole("region", { name: "Search results" });
  await results.locator(".web-kbhome-result").first().waitFor({ timeout: 5000 });
  const found = await results.locator(".web-kbhome-page-name").allInnerTexts();
  check("search finds a page by its name, name matches first", found[0] === "Setting up your laptop", found.join(" | "));
  check("…and says which section it is in", (await text(results.locator(".web-kbhome-result").first().locator(".web-kbhome-result-section"))) === "IT & Security");
  await page.screenshot({ path: join(SHOTS, "kb-search-1280.png") });
  await box.fill("travel");
  await page.waitForTimeout(150);
  check("…by a tag too", (await results.locator(".web-kbhome-page-name").allInnerTexts()).includes("Booking travel"));
  await box.fill("zzzz");
  await page.waitForTimeout(150);
  check("…and says so when nothing matches", (await text(results)).includes("No page in the knowledge base matches"));
  await box.press("Escape");
  check("Esc clears the search", (await box.inputValue()) === "" && (await results.count()) === 0);

  // ── See all: the list, grouped by section ─────────────────────────────────
  await cards.nth(1).locator(".web-kbhome-seeall").click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  check("See all opens the list beside the page", (await text(col(page).locator("h2"))).startsWith("Knowledge base"));
  check("…arranged by Section", (await col(page).locator(".web-list-sortbtn").getAttribute("title")) === "Arranged by Section");
  check("…with its whole name in the header", await col(page).locator("h2").evaluate((el) => el.scrollWidth <= el.clientWidth));
  check("…and calm rows: name, preview and time", (await col(page).locator(".web-list-tag, .web-list-pill").count()) === 0 && (await col(page).locator(".web-list-when").count()) > 3);
  const groups = (await col(page).locator(".web-list-group-name").allInnerTexts()).map((g) => g.trim().toLowerCase());
  check("…with one group per section, in the cards' order", JSON.stringify(groups) === JSON.stringify(["hr", "finance", "onboarding", "it & security", "teams"]), groups.join(" | "));
  check("…with the section's newest page open", (await text(page.locator(".web-note-title"))) === "Filing an expense claim");
  await page.waitForTimeout(500);
  const finTop = await col(page).locator("[data-group='s:finance'] .web-list-group-head").evaluate((el) => {
    const pane = el.closest(".web-list-col").getBoundingClientRect();
    return el.getBoundingClientRect().top - pane.top;
  });
  check("…and the list scrolled to that section", finTop >= 0 && finTop < 160, String(finTop));
  check("the Knowledge base row stays the open one", (await page.locator(".web-sections .web-side-nav-row.is-active").count()) === 1 && (await sideRow(page, "Knowledge base").getAttribute("class")).includes("is-active"));
  const outline = await page.locator(".web-kb-outline button").allInnerTexts();
  check("the page's properties are not read as a heading", outline.length > 0 && outline.every((o) => !/type:/.test(o)), outline.join(" | "));
  await page.screenshot({ path: join(SHOTS, "kb-list-1280.png") });
  // An icon picked on a row of this list stays on the row once the knowledge base is read again.
  const kbRow = col(page).locator("[data-group='s:it & security'] .web-list-item").last();
  const kbRowName = (await kbRow.locator(".web-list-name").innerText()).trim();
  await kbRow.scrollIntoViewIfNeeded();
  await kbRow.click({ button: "right" });
  await page.getByRole("menu", { name: /^Actions for / }).getByRole("menuitem", { name: "Change icon", exact: true }).click();
  await picker(page).waitFor({ timeout: 5000 });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Find an icon", null, { timeout: 3000 }).catch(() => {});
  check("the picker's search box takes the keyboard", await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Find an icon"));
  await picker(page).getByRole("button", { name: "Star", exact: true }).click();
  const kbRowHasStar = (name) => {
    const row = [...document.querySelectorAll(".web-list-col .web-list-item")].find((r) => r.querySelector(".web-list-name")?.textContent === name);
    return /lucide-star/.test(row?.querySelector(".web-list-icon svg")?.getAttribute("class") ?? "");
  };
  await page.waitForFunction(kbRowHasStar, kbRowName, { timeout: 10000 });
  await page.keyboard.press("Escape");
  await picker(page).waitFor({ state: "detached", timeout: 5000 });
  // Long enough for the read that follows the save, and for the indexer behind it.
  await page.waitForTimeout(3500);
  check("a knowledge base row keeps the icon just picked", await page.evaluate(kbRowHasStar, kbRowName), kbRowName);

  // ── Rows: chips on one line ───────────────────────────────────────────────
  await sideRow(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await item(page, "Working from home").waitFor({ timeout: 15000 });
  await showOnRows(page, ["Tags", "Status"]);
  const lines = await col(page).locator(".web-list-tags").evaluateAll((els) => els.map((el) => ({ h: el.getBoundingClientRect().height, wraps: new Set([...el.children].map((c) => Math.round(c.getBoundingClientRect().top))).size })));
  check("every row's chips sit on one line", lines.length > 3 && lines.every((l) => l.h <= 24 && l.wraps <= 1), JSON.stringify(lines.slice(0, 6)));
  const wfh = item(page, "Working from home");
  const chipTexts = (await wfh.locator(".web-list-tag").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check("two chips show, the rest fold behind +N", chipTexts.length === 3 && chipTexts[0] === "hr" && chipTexts[1] === "remote" && chipTexts[2].startsWith("+1"), chipTexts.join(" | "));
  check("…named in its tooltip", (await wfh.locator(".web-list-tag.is-more").getAttribute("title")) === "equipment");
  check("a verified row says so once: the shield, no second label", (await wfh.locator(".web-list-shield").count()) === 1 && (await col(page).locator(".web-list-pill.is-approved").count()) === 0);
  check("chips have no outline", await wfh.locator(".web-list-tag").first().evaluate((el) => getComputedStyle(el).borderTopWidth === "0px"));
  check("the open type row keeps its type's colour", await sideRow(page, "Policies").locator(".web-page-icon svg").evaluate((el) => getComputedStyle(el).color === getComputedStyle(el.parentElement).color));
  check("rows draw outline icons, never an emoji", !EMOJI.test(await col(page).innerText()) && (await col(page).locator(".web-list-item .web-list-icon svg").count()) === (await col(page).locator(".web-list-item").count()));
  await page.screenshot({ path: join(SHOTS, "list-chips-1280.png") });

  // ── The icon picker ───────────────────────────────────────────────────────
  await sideRow(page, "Projects").click();
  await col(page).locator("h2", { hasText: "Projects" }).waitFor({ timeout: 15000 });
  await item(page, "Website redesign").click();
  await page.waitForFunction(() => document.querySelector(".web-note-title")?.textContent === "Website redesign", null, { timeout: 20000 });
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  const redesign = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'Engineering/Projects/Website redesign.md'`, [vault.id])).id;
  const titleIcon = page.locator(".web-note-icon.is-button");
  // An icon outside the built-in set is fetched on first use (the plain page shows meanwhile).
  await page.waitForFunction(() => /lucide-layout-template/.test(document.querySelector(".web-note-icon svg")?.getAttribute("class") ?? ""), null, { timeout: 10000 });
  check("the page draws its own icon beside its name", true);
  await titleIcon.click();
  await picker(page).waitFor({ timeout: 5000 });
  check("the icon opens the picker, named after the page", (await picker(page).getAttribute("aria-label")) === "Icon for Website redesign");
  check("…inside the window", await insideWindow(page, picker(page)));
  const cells = await picker(page).locator(".web-iconpick-icon").count();
  check("…opening on the drawing's 24 icons, with 7 colours", (await picker(page).locator(".web-iconpick-grid").first().locator(".web-iconpick-icon").count()) === 24 && (await picker(page).locator(".web-iconpick-color").count()) === 7);
  const subjects = (await picker(page).locator(".web-iconpick-sub").allInnerTexts()).map((t) => t.trim());
  check("…and many more below, by subject", cells >= 140 && subjects.join(" | ") === "Pages | People | Planning | Money and rules | Tech | Data and ideas | Places and things", `${cells}: ${subjects.join(" | ")}`);
  const scroll = await picker(page).locator(".web-iconpick-scroll").evaluate((el) => {
    const box = el.getBoundingClientRect();
    const next = el.querySelector(".web-iconpick-sub").getBoundingClientRect();
    return { more: el.scrollHeight - el.clientHeight, peeks: next.top < box.bottom - 12, color: el.parentElement.querySelector(".web-iconpick-colors").getBoundingClientRect().bottom <= window.innerHeight };
  });
  check("…in a list that scrolls, the next group peeking in and the colours still on screen", scroll.more > 200 && scroll.peeks && scroll.color, JSON.stringify(scroll));
  check("…every icon drawn at once, none waiting on a fetch", (await picker(page).locator(".web-iconpick-icon svg:not(.lucide-file)").count()) >= cells - 1, String(cells));
  check("…and the page's colour marked", (await picker(page).locator(".web-iconpick-color.is-on").getAttribute("aria-label")) === "Purple");
  await page.screenshot({ path: join(SHOTS, "icon-picker-1280.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, "icon-picker-dark-1280.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(250);
  await picker(page).getByRole("button", { name: "Plane", exact: true }).click();
  await page.waitForFunction(() => /lucide-plane/.test(document.querySelector(".web-note-icon svg")?.getAttribute("class") ?? ""), null, { timeout: 10000 });
  check("picking an icon changes the page's icon", true);
  // The row is redrawn as soon as the server has taken the change (its own list trails by the indexer).
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll(".web-list-col .web-list-item")].find((r) => r.querySelector(".web-list-name")?.textContent === "Website redesign");
    return /lucide-plane/.test(row?.querySelector(".web-list-icon svg")?.getAttribute("class") ?? "");
  }, null, { timeout: 5000 });
  check("…and its row, without re-reading the list", true);
  check("…and keeps the picker open for the colour", await picker(page).isVisible());
  await picker(page).getByRole("button", { name: "Pink", exact: true }).click();
  await page.waitForFunction(() => document.querySelector(".web-iconpick-color.is-on")?.getAttribute("aria-label") === "Pink", null, { timeout: 10000 });
  const rose = await picker(page).getByRole("button", { name: "Pink", exact: true }).evaluate((el) => getComputedStyle(el).color);
  check("picking a colour recolours the icon", (await page.locator(".web-note-icon .web-page-icon").evaluate((el) => getComputedStyle(el).color)) === rose, rose);
  const stored = await listedIcon(page, vault.id, redesign, { kind: "lucide", id: "plane", color: "rose" });
  check("…and the server's list has it", stored?.id === "plane" && stored?.color === "rose", JSON.stringify(stored));
  // Find an icon.
  const find = picker(page).getByRole("searchbox", { name: "Find an icon" });
  await find.fill("rocket");
  check("Find an icon searches the whole set", (await picker(page).getByRole("button", { name: "Rocket", exact: true }).count()) === 1);
  await find.fill("zzzz");
  check("…and says so when no icon has that name", (await text(picker(page))).includes("No icon is called"));
  await page.keyboard.press("Escape");
  await picker(page).waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes the picker", true);
  // Opened again, the picker marks the page's icon in the page's colour.
  await titleIcon.click();
  await picker(page).waitFor({ timeout: 5000 });
  const marked = await picker(page).evaluate((el) => {
    const on = el.querySelector(".web-iconpick-icon.is-on");
    const off = el.querySelector(".web-iconpick-icon:not(.is-on)");
    const list = el.querySelector(".web-iconpick-scroll").getBoundingClientRect();
    const box = on?.getBoundingClientRect();
    return { on: on && getComputedStyle(on).color, off: getComputedStyle(off).color, dot: getComputedStyle(el.querySelector(".web-iconpick-color.is-on")).color, seen: !!box && box.top >= list.top - 1 && box.bottom <= list.bottom + 1 };
  });
  check("…and the page's icon marked in that colour, inside the list's view", marked.on === marked.dot && marked.on !== marked.off && marked.seen, JSON.stringify(marked));
  await page.keyboard.press("Escape");
  await picker(page).waitFor({ state: "detached", timeout: 5000 });

  // From a row's menu, for a page that is not open.
  await item(page, "Mobile app beta").click({ button: "right" });
  const menu = page.getByRole("menu", { name: /^Actions for / });
  await menu.getByRole("menuitem", { name: "Change icon", exact: true }).click();
  await picker(page).waitFor({ timeout: 5000 });
  check("Change icon in a row's menu opens the picker for that page", (await picker(page).getAttribute("aria-label")) === "Icon for Mobile app beta");
  await picker(page).getByRole("button", { name: "Star", exact: true }).click();
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll(".web-list-col .web-list-item")].find((r) => r.querySelector(".web-list-name")?.textContent === "Mobile app beta");
    return /lucide-star/.test(row?.querySelector(".web-list-icon svg")?.getAttribute("class") ?? "");
  }, null, { timeout: 10000 });
  check("…and the row changes without opening the page", (await text(page.locator(".web-note-title"))) === "Website redesign");
  const beta = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'Engineering/Projects/Mobile app beta.md'`, [vault.id])).id;
  const betaStored = await listedIcon(page, vault.id, beta, { kind: "lucide", id: "star", color: "violet" });
  check("…and the server's list has it", betaStored?.id === "star", JSON.stringify(betaStored));
  await picker(page).getByRole("button", { name: "Use the type's icon" }).click();
  await picker(page).waitFor({ state: "detached", timeout: 10000 });
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll(".web-list-col .web-list-item")].find((r) => r.querySelector(".web-list-name")?.textContent === "Mobile app beta");
    return /lucide-folder-kanban/.test(row?.querySelector(".web-list-icon svg")?.getAttribute("class") ?? "");
  }, null, { timeout: 10000 });
  check("Use the type's icon puts the type's icon back", (await listedIcon(page, vault.id, beta, null)) === null);

  // ── Dark ──────────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await sideRow(page, "Knowledge base").click();
  await home(page).locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "kb-home-dark-1280.png") });
  const darkHeads = (await page.locator(".web-sections .web-sec-head").allInnerTexts()).map((h) => h.trim().toLowerCase());
  check("dark mode draws no Automations, Agents or Sources either", JSON.stringify(darkHeads) === JSON.stringify(["types", "filters", "starred"]), darkHeads.join(" | "));
  // An icon's colour has a shade for dark surfaces: lighter than the one light surfaces get.
  const cardIcon = home(page).locator(".web-kbhome-card .web-page-icon").first();
  const shade = (el) => {
    const [r, g, b] = getComputedStyle(el).color.match(/\d+/g).map(Number);
    return { color: getComputedStyle(el).color, dark: el.style.getPropertyValue("--icon-dark"), light: el.style.getPropertyValue("--icon-light"), sum: r + g + b };
  };
  const inDark = await cardIcon.evaluate(shade);
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(200);
  const inLight = await cardIcon.evaluate(shade);
  check("icons take their dark shade on dark surfaces and their light shade on light ones", inDark.color !== inLight.color && inDark.sum > inLight.sum && inDark.dark !== "" && inLight.light !== "", `${inLight.color} / ${inDark.color}`);

  // ── Spaces ────────────────────────────────────────────────────────────────
  await pickSpace(page, "Sales");
  await sideRow(page, "Knowledge base").click();
  await home(page).locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  check("a team space opens its own knowledge base", (await text(home(page).locator("h1"))) === "Sales knowledge base" && (await text(home(page).locator(".web-kbhome-sub"))).startsWith("This team's wiki."));
  const salesCards = await home(page).locator(".web-kbhome-card h2").allInnerTexts();
  check("…with its own sections", salesCards.includes("Pricing") && !salesCards.includes("HR"), salesCards.join(" | "));
  await page.screenshot({ path: join(SHOTS, "kb-home-team-1280.png") });
  await pickSpace(page, "My notes");
  await page.locator(".web-list-heading").waitFor({ timeout: 15000 });
  check("My notes has no Knowledge base row", (await sideRow(page, "Knowledge base").count()) === 0);
  await pickSpace(page, org.name);
  // Back in the company space its knowledge base is read again: let that land before it is taken away.
  await page.waitForLoadState("networkidle");

  // ── Setting one up ────────────────────────────────────────────────────────
  // Take the company's knowledge base away (the pages stay): an admin is offered to set it up.
  await db.query(`DELETE FROM knowledge_bases WHERE org_id = $1 AND group_id IS NULL`, [org.id]);
  await page.goto(`${ORIGIN}/v/demo-vault/kb`, { waitUntil: "load" });
  const setup = home(page).getByRole("button", { name: "Set up the knowledge base" });
  await setup.waitFor({ timeout: 20000 });
  check("with no knowledge base an admin is offered to set one up", (await text(home(page).locator(".web-kbhome-empty p"))).startsWith("This workspace has no knowledge base yet."));
  check("…with no search box and no + New page", (await home(page).getByRole("searchbox").count()) === 0 && (await page.locator(".web-topbar").getByRole("button", { name: "New page" }).count()) === 0);
  await page.screenshot({ path: join(SHOTS, "kb-home-empty-1280.png") });
  await setup.click();
  await home(page).locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  const back = await one(`SELECT f.path FROM knowledge_bases kb JOIN folders f ON f.id = kb.folder_id WHERE kb.org_id = $1 AND kb.group_id IS NULL`, [org.id]);
  check("Set up makes the knowledge base, and its pages show", back?.path === "Knowledge base" && (await home(page).locator(".web-kbhome-card:not(.is-add)").count()) === 5, back?.path);

  // + New page lands in the knowledge base.
  await page.locator(".web-topbar").getByRole("button", { name: "New page" }).click();
  await page.waitForURL(/\/n\//, { timeout: 20000 });
  const made = await one(`SELECT rel_path FROM notes WHERE vault_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`, [vault.id]);
  check("+ New page makes a page in the knowledge base", /^Knowledge base\/Untitled( \d+)?\.md$/.test(made?.rel_path ?? ""), made?.rel_path);
  // Leave the new page before taking it away again, so the app is not left reading a page that is gone.
  await page.goto(`${ORIGIN}/v/demo-vault/kb`, { waitUntil: "load" });
  await home(page).locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  await db.query(`UPDATE notes SET deleted_at = now() WHERE vault_id = $1 AND rel_path = $2`, [vault.id, made.rel_path]);

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await sideRow(phone, "Knowledge base").waitFor({ timeout: 15000 });
  await phone.waitForTimeout(400);
  await phone.screenshot({ path: join(SHOTS, "sidebar-390.png") });
  const phoneHeads = (await phone.locator(".web-sections .web-sec-head").allInnerTexts()).map((h) => h.trim().toLowerCase());
  check("nor does the 390 px sheet", JSON.stringify(phoneHeads) === JSON.stringify(["types", "filters", "starred"]), phoneHeads.join(" | "));
  await sideRow(phone, "Knowledge base").click();
  await home(phone).locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  await phone.waitForTimeout(400);
  const stacked = await home(phone).locator(".web-kbhome-card:not(.is-add)").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)));
  check("at 390 px the cards stack", stacked.length === 5 && new Set(stacked).size === 1, stacked.join(","));
  check("…and nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "kb-home-390.png") });
  await home(phone).locator(".web-kbhome-seeall").nth(3).click();
  await col(phone).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await phone.waitForTimeout(600);
  check("See all puts the list in front", await col(phone).locator("[data-group='s:it & security'] .web-list-group-head").isVisible());
  check("…the list's whole name in its header", await col(phone).locator("h2").evaluate((el) => el.textContent === "Knowledge base" && el.scrollWidth <= el.clientWidth));
  // The time sits on the name's line in the quiet column (Serenity) and on the last line elsewhere: either way, one line.
  check(
    "…with every row on one line of time and nothing past the edge",
    (await col(phone)
      .locator(".web-list-item")
      .evaluateAll((els) => els.length > 3 && els.every((el) => [el.querySelector(".web-list-when"), el.querySelector(".web-list-foot")].every((x, i) => (i === 1 && !x) || (!!x && x.getBoundingClientRect().height <= 24))))) &&
      (await noOverflow(phone)),
  );
  await phone.screenshot({ path: join(SHOTS, "kb-list-390.png") });
  await item(phone, "Passwords and sign-in").tap();
  await phone.waitForFunction(() => document.querySelector(".web-note-title")?.textContent === "Passwords and sign-in", null, { timeout: 20000 });
  await phone.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  // A knowledge base page opens on its Published side, which is read-only: the icon is changed on the Draft side.
  // (At phone width the switch is two icons, Published then Draft.)
  await phone.locator(".web-kb-switch button").nth(1).tap();
  await phone.locator(".web-note-icon.is-button").tap();
  await picker(phone).waitFor({ timeout: 5000 });
  const sheet = await picker(phone).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
  });
  check("the picker is a sheet across the bottom of the phone", sheet.left === 0 && sheet.right === sheet.vw && Math.abs(sheet.bottom - sheet.vh) < 1, JSON.stringify(sheet));
  const finger = await picker(phone).locator(".web-iconpick-icon").first().evaluate((el) => el.getBoundingClientRect().width);
  check("…with icons big enough for a finger", finger >= 40, String(finger));
  const phoneGrid = await picker(phone).evaluate((el) => {
    const list = el.querySelector(".web-iconpick-scroll");
    return { more: list.scrollHeight - list.clientHeight, colors: el.querySelector(".web-iconpick-colors").getBoundingClientRect().bottom <= window.innerHeight, top: el.getBoundingClientRect().top };
  });
  check("…the icons scrolling inside it, the colours still on screen", phoneGrid.more > 200 && phoneGrid.colors && phoneGrid.top > 40, JSON.stringify(phoneGrid));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "icon-picker-390.png") });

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
