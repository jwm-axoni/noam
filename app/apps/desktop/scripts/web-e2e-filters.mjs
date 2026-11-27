// Browser run for saved filters (picked option C "New filter window" + option C
// "Inside the View menu"; mockups and parity list in docs/design/filters/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-filters.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    saves three filters for the owner. Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the sidebar has a Filters group right under Types, open, with a "+" on
//      its head and one row per saved filter, no numbers;
//    - a filter opens as the middle list; the list's top is the same as every
//      other list's (nothing added), and the rows are the ones the server's
//      own filtered read returns;
//    - the View menu starts with a Filter part: one line per rule and
//      "Edit filter…";
//    - "+" opens the New filter window: a name, rule rows of three selects,
//      "+ Add a rule", "N pages match" (the server's count), Cancel and Save
//      filter; a taken name is refused in the window; a saved filter shows in
//      the sidebar and opens as the list;
//    - Edit filter renames it and changes its rules (the list is read again),
//      and Delete, behind a confirm, removes it and falls back to All notes;
//    - the slim bar lists the filters in its one menu, with "New filter";
//    - dark mode, and 390 px (the window inside the screen, a rule's value on
//      its own line, the Filter part in the phone's View menu).
//    Then as another member: the group is there with its "+", and none of the
//    owner's filters (a filter is each person's own).
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-filters).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4437).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_filters";
const PORT = Number(process.env.WEB_E2E_PORT || 4437);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-filters");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER = "demo-owner@example.invalid";
const SEEDED = ["HR policies to review", "My drafts", "Meetings this month"];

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
let expect404 = false;
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // The run asks the server for one refusal on purpose (the 404 at the end).
    if (msg.type() === "error" && !(expect404 && /status of 404/.test(msg.text()))) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const heads = async (page) => (await page.locator(".web-sections .web-sec-head").allInnerTexts()).map((t) => t.trim().toLowerCase());
const band = (page) => page.locator(".web-sec-filters");
const filterRows = async (page) => (await band(page).locator(".web-side-nav-row .web-sec-label").allInnerTexts()).map((t) => t.trim());
const filterRow = (page, name) => band(page).locator(".web-side-nav-row", { hasText: name });
const plus = (page) => band(page).getByRole("button", { name: "New filter", exact: true });
const col = (page) => page.locator(".web-list-col");
const titles = async (page) => (await col(page).locator(".web-list-item .web-list-name").allInnerTexts()).map((t) => t.trim());
const listTitle = async (page) => (await col(page).locator(".web-list-head h2, .web-list-head .web-list-heading > :first-child").first().innerText()).trim();
const dialog = (page) => page.getByRole("dialog");
const viewMenu = (page) => col(page).getByRole("menu", { name: "View" });
const insideWindow = (loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
  });
const matchLine = async (page, want) => {
  await page.waitForFunction(
    (w) => {
      const t = document.querySelector(".web-filter-match")?.textContent?.trim() ?? "";
      return w ? t === w : /match/.test(t);
    },
    want ?? null,
    { timeout: 10000 },
  );
  return (await dialog(page).locator(".web-filter-match").innerText()).trim();
};
const ruleSelect = (page, n, what) => dialog(page).getByLabel(`Rule ${n}: ${what}`, { exact: true });
const api = (page, path, init) =>
  page.evaluate(
    async ([p, i]) => {
      const res = await fetch(p, { credentials: "include", ...(i ?? {}) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [path, init ?? null],
  );
async function openView(page) {
  const btn = col(page).getByRole("button", { name: "View", exact: true });
  if ((await btn.getAttribute("aria-expanded")) !== "true") await btn.click();
  await viewMenu(page).waitFor({ timeout: 5000 });
  return viewMenu(page);
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER]);
  const stored = async () =>
    (await db.query(`SELECT name FROM saved_filters WHERE vault_id = $1 AND user_id = $2 ORDER BY created_at, id`, [vault.id, owner.id])).rows.map((r) => r.name);
  check("the demo seed saves three filters for the owner", (await stored()).join(" | ") === SEEDED.join(" | "), (await stored()).join(" | "));

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The sidebar's Filters group ───────────────────────────────────────────
  await band(page).waitFor({ timeout: 20000 });
  // The groups load one by one: wait for the neighbours before reading the order.
  await page.locator(".web-sections .web-sec-head", { hasText: "Types" }).waitFor({ timeout: 20000 });
  await page.locator(".web-sections .web-sec-head", { hasText: "Starred" }).waitFor({ timeout: 20000 });
  const order = await heads(page);
  check("Filters sits right under Types, before Starred", order.indexOf("filters") === order.indexOf("types") + 1 && order.indexOf("starred") === order.indexOf("filters") + 1, order.join(" | "));
  check("the group starts open", (await band(page).locator(".web-sec-head").getAttribute("aria-expanded")) === "true");
  check("…with one row per saved filter, in the order they were made", (await filterRows(page)).join(" | ") === SEEDED.join(" | "), (await filterRows(page)).join(" | "));
  check("…and no numbers on the rows", (await band(page).locator(".web-sec-count").count()) === 0);
  check("the head has a New filter button", (await plus(page).count()) === 1);
  await band(page).locator(".web-sec-head").click();
  check("the head folds the group", (await filterRows(page)).length === 0 && (await plus(page).count()) === 1);
  await band(page).locator(".web-sec-head").click();

  // ── A filter opens as the list ────────────────────────────────────────────
  const filters = (await api(page, `/api/vaults/${vault.id}/filters`)).body.filters;
  const hrFilter = filters.find((f) => f.name === SEEDED[0]);
  const want = (await api(page, `/api/vaults/${vault.id}/notes-list?filterId=${hrFilter.id}&limit=200`)).body;
  check("the demo's first filter matches some pages, not all", want.total > 0 && want.total < 60, String(want.total));
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await col(page).waitFor({ timeout: 15000 });
  const plainHead = (await col(page).locator(".web-list-head button").evaluateAll((els) => els.map((e) => (e.getAttribute("aria-label") ?? e.textContent?.trim() ?? "").replace(/^Close .*/, "Close")))).join(" | ");
  await filterRow(page, SEEDED[0]).click();
  await page.waitForFunction((n) => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes(n), SEEDED[0], { timeout: 15000 });
  await page.waitForFunction((n) => document.querySelectorAll(".web-list-col .web-list-item").length === n, want.total, { timeout: 15000 });
  check("the filter's row is the open one", (await filterRow(page, SEEDED[0]).getAttribute("aria-pressed")) === "true");
  const shown = await titles(page);
  const wantNames = want.items.map((i) => i.relPath.split("/").pop().replace(/\.md$/, ""));
  check("the list shows the pages the server's filtered read returns", [...shown].sort().join("|") === [...wantNames].sort().join("|"), `${shown.length} rows`);
  const count = (await col(page).locator(".web-list-count").first().innerText()).trim();
  check("…with their count in the list's own header", count.startsWith(String(want.total)), count);
  const filterHead = (await col(page).locator(".web-list-head button").evaluateAll((els) => els.map((e) => (e.getAttribute("aria-label") ?? e.textContent?.trim() ?? "").replace(/^Close .*/, "Close")))).join(" | ");
  check("the list's top has the same buttons as any other list (nothing added)", filterHead === plainHead, `${filterHead} vs ${plainHead}`);
  check("…and no chips or filter bar under it", (await col(page).locator("[class*='filter-bar'], [class*='filter-chip']").count()) === 0);

  // ── The View menu's Filter part ───────────────────────────────────────────
  await col(page).locator(".web-list-item").first().click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.waitForTimeout(600);
  const menu = await openView(page);
  const groups = await menu.locator("[role='group']").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  check("the View menu starts with a Filter part", groups[0] === "Filter" && groups[1] === "Group by", groups.join(" | "));
  const lines = (await menu.locator(".web-list-viewmenu-rule").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check("…one line per rule, in plain words", lines.length === 3 && lines[0] === "Type is Policy" && /^Team is \S/.test(lines[1]) && lines[2] === "Status is Stale", lines.join(" | "));
  const bolds = (await menu.locator(".web-list-viewmenu-rule strong").allInnerTexts()).map((t) => t.trim());
  check("…the value in bold", bolds[0] === "Policy" && bolds[2] === "Stale", bolds.join(" | "));
  check("…then Edit filter…", (await menu.getByRole("menuitem", { name: "Edit filter…" }).count()) === 1);
  check("the menu stays inside the window", await insideWindow(menu));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-1-view-menu-1440.png") });

  // Another list's View menu has no Filter part.
  await page.keyboard.press("Escape");
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("All notes"), null, { timeout: 15000 });
  const plainMenu = await openView(page);
  check("All notes has no Filter part in its View menu", (await plainMenu.locator("[role='group']").first().getAttribute("aria-label")) === "Group by" && (await plainMenu.getByRole("menuitem", { name: "Edit filter…" }).count()) === 0);
  await page.keyboard.press("Escape");

  // ── The New filter window ─────────────────────────────────────────────────
  await plus(page).click();
  await dialog(page).waitFor({ timeout: 5000 });
  check("+ opens the New filter window", (await dialog(page).getByRole("heading").innerText()).trim() === "New filter");
  await dialog(page).getByLabel("Rule 1: value").waitFor({ timeout: 10000 });
  check("the name box has the keyboard", await dialog(page).getByLabel("Name").evaluate((el) => el === document.activeElement));
  const save = dialog(page).getByRole("button", { name: "Save filter" });
  check("Save filter waits for a name", await save.isDisabled());
  check("it starts with one rule, which cannot be removed", (await dialog(page).locator(".web-filter-rule").count()) === 1 && (await dialog(page).getByRole("button", { name: "Remove rule 1" }).isDisabled()));
  const fields = (await ruleSelect(page, 1, "what to look at").locator("option").allInnerTexts()).map((t) => t.trim());
  check("a rule can look at Type, Team, Tag, Status, Owner or Updated", fields.join(" | ") === "Type | Team | Tag | Status | Owner | Updated", fields.join(" | "));

  await dialog(page).getByLabel("Name").fill(SEEDED[0]);
  await ruleSelect(page, 1, "value").selectOption({ label: "Policy" });
  await dialog(page).getByRole("button", { name: "Add a rule" }).click();
  check("+ Add a rule adds a Team rule next", (await ruleSelect(page, 2, "what to look at").inputValue()) === "team");
  const teamName = lines[1].replace(/^Team is /, "");
  await ruleSelect(page, 2, "value").selectOption({ label: teamName });
  await dialog(page).getByRole("button", { name: "Add a rule" }).click();
  await ruleSelect(page, 3, "what to look at").selectOption("status");
  await ruleSelect(page, 3, "value").selectOption({ label: "Stale" });
  const ops = (await ruleSelect(page, 3, "how it compares").locator("option").allInnerTexts()).map((t) => t.trim());
  check("a rule compares with is or is not", ops.join(" | ") === "is | is not", ops.join(" | "));
  const statuses = (await ruleSelect(page, 3, "value").locator("option").allInnerTexts()).map((t) => t.trim());
  check("Status offers the list's own four", statuses.join(" | ") === "Needs review | Stale | Draft | Approved", statuses.join(" | "));
  const line = await matchLine(page, `${want.total} ${want.total === 1 ? "page matches" : "pages match"}`);
  check("the window says how many pages match, the same number the list showed", line.startsWith(String(want.total)), line);
  check("the window is inside the screen", await insideWindow(dialog(page)));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-2-new-window-1440.png") });

  // A name this person already uses is refused in the window, nothing sent.
  await save.click();
  const taken = (await dialog(page).getByRole("alert").innerText()).trim();
  check("a taken name is refused in the window", /already/i.test(taken) && (await stored()).length === 3, taken);

  // "Updated" compares another way, and "Me" leads the owners.
  await ruleSelect(page, 3, "what to look at").selectOption("updated");
  const within = (await ruleSelect(page, 3, "how it compares").locator("option").allInnerTexts()).map((t) => t.trim());
  const windows = (await ruleSelect(page, 3, "value").locator("option").allInnerTexts()).map((t) => t.trim());
  check("Updated is 'in the last' 7, 30 or 90 days", within.join("|") === "in the last" && windows.join(" | ") === "7 days | 30 days | 90 days", `${within.join("|")} / ${windows.join(" | ")}`);
  await ruleSelect(page, 3, "what to look at").selectOption("owner");
  check("Owner starts on Me", (await ruleSelect(page, 3, "value").locator("option").first().innerText()).trim() === "Me");
  await dialog(page).getByRole("button", { name: "Remove rule 3" }).click();
  await dialog(page).getByRole("button", { name: "Remove rule 2" }).click();
  check("× removes a rule", (await dialog(page).locator(".web-filter-rule").count()) === 1);

  await dialog(page).getByLabel("Name").fill("All policies");
  const policies = (await api(page, `/api/vaults/${vault.id}/notes-list?type=policy&limit=1`)).body.total;
  await matchLine(page, `${policies} pages match`);
  await save.click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  check("Save filter stores it for this person", (await stored()).join(" | ") === [...SEEDED, "All policies"].join(" | "), (await stored()).join(" | "));
  check("…adds its row to the sidebar", (await filterRows(page)).join(" | ") === [...SEEDED, "All policies"].join(" | "));
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("All policies"), null, { timeout: 15000 });
  await page.waitForFunction((n) => (document.querySelector(".web-list-col .web-list-count")?.textContent ?? "").trim().startsWith(String(n)), policies, { timeout: 15000 });
  check("…and opens it as the list", (await filterRow(page, "All policies").getAttribute("aria-pressed")) === "true");

  // ── Edit filter… ─────────────────────────────────────────────────────────
  await (await openView(page)).getByRole("menuitem", { name: "Edit filter…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await dialog(page).getByLabel("Rule 1: value").waitFor({ timeout: 10000 });
  check("Edit filter… opens the same window on this filter", (await dialog(page).getByRole("heading").innerText()).trim() === "Edit filter" && (await dialog(page).getByLabel("Name").inputValue()) === "All policies" && (await ruleSelect(page, 1, "value").inputValue()) === "policy");
  await dialog(page).getByLabel("Name").fill("Meeting notes");
  await ruleSelect(page, 1, "value").selectOption({ label: "Meeting" });
  const meetings = (await api(page, `/api/vaults/${vault.id}/notes-list?type=meeting&limit=1`)).body.total;
  await matchLine(page, `${meetings} ${meetings === 1 ? "page matches" : "pages match"}`);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-3-edit-window-1440.png") });
  await dialog(page).getByRole("button", { name: "Save filter" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("Meeting notes"), null, { timeout: 15000 });
  await page.waitForFunction((n) => (document.querySelector(".web-list-col .web-list-count")?.textContent ?? "").trim().startsWith(String(n)), meetings, { timeout: 15000 });
  check("a rename shows in the sidebar and on the list", (await filterRows(page)).includes("Meeting notes") && !(await filterRows(page)).includes("All policies"));
  check("…and the list is read again with the new rules", (await titles(page)).length === Math.min(meetings, 50), `${(await titles(page)).length} of ${meetings}`);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("Meeting notes"), null, { timeout: 20000 });
  check("the open filter is remembered across a reload", (await filterRow(page, "Meeting notes").getAttribute("aria-pressed")) === "true");

  // Esc closes the window without saving.
  await (await openView(page)).getByRole("menuitem", { name: "Edit filter…" }).click();
  await dialog(page).getByLabel("Rule 1: value").waitFor({ timeout: 10000 });
  await dialog(page).getByLabel("Name").fill("Thrown away");
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes the window and saves nothing", (await stored()).includes("Meeting notes") && !(await stored()).includes("Thrown away"));

  // ── Dark mode ─────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await (await openView(page)).getByRole("menuitem", { name: "Edit filter…" }).click();
  await dialog(page).getByLabel("Rule 1: value").waitFor({ timeout: 10000 });
  await matchLine(page);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-4-edit-window-dark-1440.png") });

  // ── Delete, from the Edit window ──────────────────────────────────────────
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  check("Delete asks first, and says no page is touched", /No page is changed/.test(await dialog(page).innerText()) && (await stored()).includes("Meeting notes"));
  await dialog(page).getByRole("button", { name: "Keep it" }).click();
  check("Keep it goes back to the window", (await dialog(page).getByRole("button", { name: "Save filter" }).count()) === 1);
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Delete filter" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  check("Delete filter removes it", (await stored()).join(" | ") === SEEDED.join(" | ") && (await filterRows(page)).join(" | ") === SEEDED.join(" | "));
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("All notes"), null, { timeout: 15000 });
  check("…and the list falls back to All notes", true);
  await page.emulateMedia({ colorScheme: "light" });

  // ── The slim bar: the filters are in its one menu ────────────────────────
  await page.keyboard.press("Control+\\");
  await page.locator("aside.web-sidebar.is-rail").waitFor({ timeout: 5000 });
  await page.locator(".web-rail-menu-btn").click();
  const fly = page.getByRole("menu", { name: "Types and more" });
  await fly.waitFor({ timeout: 5000 });
  const flyText = (await fly.innerText()).replace(/\s+/g, " ");
  check("the slim bar's menu lists the filters after Types, with New filter", /Types .*Filters .*HR policies to review .*My drafts .*Meetings this month .*New filter/i.test(flyText), flyText.slice(0, 200));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-5-slim-bar-1440.png") });
  await fly.getByRole("menuitem", { name: "My drafts" }).click();
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("My drafts"), null, { timeout: 15000 });
  check("…and a pick there opens the filter", true);
  await page.keyboard.press("Control+\\");
  await page.locator("aside.web-sidebar:not(.is-rail)").waitFor({ timeout: 5000 });

  // ── 1280 px, as the other screens are proven ─────────────────────────────
  await page.setViewportSize({ width: 1280, height: 800 });
  await filterRow(page, SEEDED[0]).click();
  await page.waitForFunction((n) => document.querySelectorAll(".web-list-col .web-list-item").length === n, want.total, { timeout: 15000 });
  await openView(page);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-6-view-menu-1280.png") });
  await page.keyboard.press("Escape");
  await plus(page).click();
  await dialog(page).getByLabel("Rule 1: value").waitFor({ timeout: 10000 });
  await dialog(page).getByLabel("Name").fill("Policies");
  await matchLine(page);
  check("at 1280 px the window is inside the screen", (await insideWindow(dialog(page))) && (await noOverflow(page)));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "filters-7-new-window-1280.png") });
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 5000 });
  check("Cancel saves nothing", (await stored()).length === 3);

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await band(phone).waitFor({ timeout: 15000 });
  check("at 390 px the sidebar sheet has the Filters group", (await filterRows(phone)).join(" | ") === SEEDED.join(" | "));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "filters-8-sidebar-390.png") });
  await plus(phone).tap();
  await dialog(phone).getByLabel("Rule 1: value").waitFor({ timeout: 10000 });
  await dialog(phone).getByLabel("Name").fill(SEEDED[0]);
  await ruleSelect(phone, 1, "value").selectOption({ label: "Policy" });
  await dialog(phone).getByRole("button", { name: "Add a rule" }).tap();
  await ruleSelect(phone, 2, "value").selectOption({ label: teamName });
  await dialog(phone).getByRole("button", { name: "Add a rule" }).tap();
  await ruleSelect(phone, 3, "what to look at").selectOption("status");
  await ruleSelect(phone, 3, "value").selectOption({ label: "Stale" });
  await matchLine(phone);
  check("at 390 px the window is inside the screen", (await insideWindow(dialog(phone))) && (await noOverflow(phone)));
  const stackedRule = await dialog(phone).locator(".web-filter-rule").first().evaluate((el) => {
    const [a, b, c] = [...el.querySelectorAll("select")].map((s) => s.getBoundingClientRect());
    return a.top === b.top && c.top > a.bottom - 1 && c.width > a.width;
  });
  check("…a rule's value sits on its own line", stackedRule);
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "filters-9-new-window-390.png") });
  await dialog(phone).getByRole("button", { name: "Cancel" }).tap();
  await dialog(phone).waitFor({ state: "detached", timeout: 5000 });
  if ((await band(phone).isVisible()) === false) await phone.locator(".web-topbar, .web-list-head").getByRole("button", { name: "Open sidebar" }).first().click();
  await filterRow(phone, SEEDED[0]).tap();
  await phone.waitForFunction((n) => document.querySelectorAll(".web-list-col .web-list-item").length === n, want.total, { timeout: 15000 });
  check("a filter's list is in front on the phone", await col(phone).isVisible());
  const phoneMenu = await openView(phone);
  check("…and its View menu has the Filter part, inside the screen", (await phoneMenu.locator(".web-list-viewmenu-rule").count()) === 3 && (await insideWindow(phoneMenu)) && (await noOverflow(phone)));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "filters-10-view-menu-390.png") });
  await phoneCtx.close();

  // ── Someone else: a filter is each person's own ───────────────────────────
  const member = await one(
    `SELECT u.email FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member' ORDER BY u.email LIMIT 1`,
    [org.id],
  );
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p2 = await signIn(ctx2, member.email);
  checkLayoutOnScreenshots(p2, problems, "member ");
  await band(p2).waitFor({ timeout: 20000 });
  check("another member sees none of the owner's filters", (await filterRows(p2)).length === 0);
  check("…but has the group and its + to make their own", (await plus(p2).count()) === 1);
  expect404 = true;
  const peek = await api(p2, `/api/vaults/${vault.id}/notes-list?filterId=${hrFilter.id}`);
  await p2.waitForTimeout(200);
  expect404 = false;
  check("…and the server gives them nothing for the owner's filter id", peek.status === 404 && peek.body?.code === "filter_not_found", JSON.stringify(peek));
  await p2.waitForTimeout(300);
  await p2.screenshot({ path: join(SHOTS, "filters-11-member-1280.png") });
  await ctx2.close();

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
