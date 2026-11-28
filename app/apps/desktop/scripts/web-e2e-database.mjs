// Browser run for the database page (picked option A "Database is a page
// type, views as tabs"; mockups and parity list in docs/design/database/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-database.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    adds "Projects tracker": a database page over the pages of type `project`.
//    Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the page says "Database page" over its title, shows its description,
//      no empty Properties row, and List / Table / Board tabs;
//    - Table: Name, Status, Owner, Due, Tags; one row per project page the
//      server lists (never the database itself), in the page's sort; a row
//      opens its page;
//    - Sort and Properties change what THIS person sees and edit nothing;
//      "Reset" puts the page's own look back, "Save for everyone" writes it
//      into the page as one edit;
//    - Board: a lane per status; a card moved by keyboard writes the page's
//      status; a lane's "+ New" makes a page with the type and that status;
//    - List: each row's name and values; Filter narrows the rows;
//    - the sidebar's "+" offers Page and Database; the New database window
//      refuses an empty name, makes a database over a set-up type (whose
//      properties are its columns) and over a brand new type (its first row
//      starts with that type);
//    - an agent's tools make the same changes: create_database,
//      update_database (the open page follows) and set_page_property;
//    - a database nobody pointed at a type shows the setup card;
//    - none of the databases shows in the Inbox's To sort;
//    - dark mode, 1280 px, 390 px, and the slim sidebar's New menu.
//    Then as a member on a locked database: no "Save for everyone".
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-database).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4443).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_database";
const PORT = Number(process.env.WEB_E2E_PORT || 4443);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-database");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER = "demo-owner@example.invalid";
const TRACKER = "Engineering/Projects tracker.md";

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
let expectRefusal = false;
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  // A failed request's console line names no address, so the last few are kept to say which one it was.
  const refused = [];
  page.on("response", (res) => {
    if (res.status() >= 400) refused.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
  });
  page.on("console", (msg) => {
    // The run asks for two refusals on purpose: a database with no name, and a name that is taken.
    // And a member who may not manage a page's sharing is told so (403), which the top bar draws as "Share".
    if (msg.type() === "error" && /status of 403/.test(msg.text()) && refused.at(-1) === "403 GET /api/resolve-access") return;
    if (msg.type() === "error" && !(expectRefusal && /status of 4\d\d/.test(msg.text()))) problems.push(`console.error: ${msg.text()} [${refused.slice(-3).join(", ")}]`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const dbv = (page) => page.locator(".web-db-view");
const tab = (page, name) => dbv(page).getByRole("tab", { name, exact: true });
const tools = (page) => dbv(page).locator(".web-db-tools");
const headers = async (page) => (await dbv(page).locator(".web-view-table thead th").allInnerTexts()).map((t) => t.replace(/[↑↓]/g, "").replace(/\s+/g, " ").trim());
const rowNames = async (page) => (await dbv(page).locator(".web-view-table tbody .web-view-open").allInnerTexts()).map((t) => t.trim());
const lanes = (page) =>
  dbv(page)
    .locator(".web-lane")
    .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
const mineLinks = async (page) => (await dbv(page).locator(".web-db-mine button").allInnerTexts()).map((t) => t.trim());
const dialog = (page) => page.getByRole("dialog");
const api = (page, path, init) =>
  page.evaluate(
    async ([p, i]) => {
      const res = await fetch(p, { credentials: "include", ...(i ?? {}) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [path, init ?? null],
  );
/** One item of the open menu, whatever kind it is (a plain item or a checked choice). */
const menuItem = (page, name) => page.locator('[role="menu"] [role^="menuitem"]').filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) }).first();
const json = (body, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
/** The text the server's index holds for a page. */
const textOf = async (docId) => (await one(`SELECT content FROM note_index WHERE doc_id = $1`, [docId]))?.content ?? "";
/** Wait until the server's copy of a page satisfies `test` (the index trails a write by about 2 s). */
async function waitText(docId, test, what) {
  const start = Date.now();
  let text = "";
  while (Date.now() - start < 20000) {
    text = await textOf(docId);
    if (test(text)) return text;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`the server never showed ${what}: ${text.slice(0, 300).replace(/\n/g, "⏎")}`);
}
async function openDatabase(page, docId, view = ".web-view-table tbody tr") {
  await page.goto(`${ORIGIN}/v/demo-vault/n/${docId}`, { waitUntil: "load" });
  await dbv(page).waitFor({ timeout: 20000 });
  if (view) await dbv(page).locator(view).first().waitFor({ timeout: 20000 });
}
async function pickMenu(page, button, item) {
  await tools(page).getByRole("button", { name: button }).click();
  await menuItem(page, item).click();
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  const tracker = await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2 AND deleted_at IS NULL`, [vault.id, TRACKER]);
  check("the demo seed has the Projects tracker", !!tracker);
  const seeded = await textOf(tracker.id);
  check(
    "…an ordinary page whose frontmatter says it is a database over the project pages",
    /^---\nnoam_kind: database\n/.test(seeded) && /^noam_database_type: project$/m.test(seeded) && /^noam_database_view: table$/m.test(seeded),
    seeded.slice(0, 200).replace(/\n/g, "⏎"),
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The page ──────────────────────────────────────────────────────────────
  await openDatabase(page, tracker.id);
  const want = (await api(page, `/api/vaults/${vault.id}/notes-list?type=project&properties=1&sort=title&limit=200`)).body.items.filter((i) => i.docId !== tracker.id);
  const stem = (i) => i.relPath.split("/").pop().replace(/\.md$/, "");
  check("the server lists the project pages", want.length >= 9, String(want.length));
  check("the page says what it is over its title", (await page.locator(".web-db-kicker").innerText()).trim() === "Database page");
  check("…its title stands alone while its icon is the one a database starts with", (await page.locator(".web-note-titleline .web-note-icon").count()) === 0 && (await page.locator(".web-note-title").innerText()).trim() === "Projects tracker");
  check("…its text is its description", (await page.locator(".cm-content").innerText()).includes("Each row is its own page."));
  check("…its settings are not listed as properties, and there is no empty Properties row", (await page.locator(".prop-panel").evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().height > 0).length)) === 0);
  const tabs = await dbv(page).getByRole("tab").evaluateAll((els) => els.map((el) => `${el.textContent.trim()}${el.getAttribute("aria-selected") === "true" ? "*" : ""}`));
  check("the tabs are List, Table and Board, opening on the page's own (Table)", tabs.join(" ") === "List Table* Board", tabs.join(" "));
  const toolNames = await tools(page).locator("button").evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  check("the tools are Filter, Sort, Properties and New, nothing else", toolNames.join(" | ") === "Filter | Sort: Due | Properties | New", toolNames.join(" | "));
  const newStyle = await tools(page).locator(".web-db-new").evaluate((el) => getComputedStyle(el).backgroundColor);
  check("New is a soft button, never solid black", !/^rgb\((0|1\d|2\d), (0|1\d|2\d), (0|1\d|2\d)\)$/.test(newStyle), newStyle);

  // ── Table ─────────────────────────────────────────────────────────────────
  check("Table: Name, then the page's properties in order", (await headers(page)).join(" | ") === "Name | Status | Owner | Due | Tags", (await headers(page)).join(" | "));
  const names = await rowNames(page);
  check("one row per project page, never the database itself", names.length === want.length && !names.includes("Projects tracker"), `${names.length} of ${want.length}`);
  const dueOf = (n) => want.find((i) => stem(i) === n)?.properties?.due?.[0] ?? null;
  const dated = names.filter((n) => dueOf(n));
  check("rows are in the page's sort: by Due, earliest first, pages with none last", dated.length >= 9 && dated.every((n, i) => i === 0 || dueOf(dated[i - 1]) <= dueOf(n)) && names.slice(0, dated.length).join() === dated.join(), names.join(" | "));
  const first = dbv(page).locator(".web-view-table tbody tr").first();
  check("a row shows the page's icon, its status, owner, date and tags", (await first.locator(".web-page-icon").count()) === 1 && (await first.locator(".web-view-pill").count()) === 1 && (await first.locator(".web-view-who").count()) === 1 && (await first.locator(".web-list-tag").count()) >= 1);
  check("under the last row: + New row (a new page)", (await dbv(page).locator(".web-view-add").innerText()).trim() === "+ New row (a new page)");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "database-01-table-1440.png") });

  await first.locator(".web-view-open").click();
  await page.waitForURL((u) => !u.pathname.endsWith(tracker.id), { timeout: 10000 });
  check("a row opens its page", (await page.locator(".web-note-title").innerText()).trim() === names[0], names[0]);
  await openDatabase(page, tracker.id);

  // ── Sort and Properties are this person's own; the page changes only on Save ─
  check("nothing to reset before anything is clicked", (await dbv(page).locator(".web-db-mine").count()) === 0);
  await tools(page).getByRole("button", { name: "Sort: Due" }).click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "database-02-sort-menu.png") });
  await menuItem(page, "Name").click();
  await tools(page).getByRole("button", { name: "Sort: Name" }).waitFor({ timeout: 5000 });
  const byName = await rowNames(page);
  check("Sort: Name puts the rows A to Z", byName.join() === [...byName].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })).join(), byName.slice(0, 4).join(" | "));
  check("…and offers Reset and Save for everyone", (await mineLinks(page)).join(" | ") === "Reset | Save for everyone", (await mineLinks(page)).join(" | "));
  await tools(page).getByRole("button", { name: "Properties" }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "database-03-properties-menu.png") });
  await page.getByRole("group", { name: "Properties" }).getByLabel("Tags").uncheck();
  await page.keyboard.press("Escape");
  await page.locator(".web-db-kicker").click(); // a click outside closes the menu
  check("Properties hides a column", (await headers(page)).join(" | ") === "Name | Status | Owner | Due", (await headers(page)).join(" | "));
  await page.waitForTimeout(3500);
  check("none of that edited the page", (await textOf(tracker.id)) === seeded);
  await dbv(page).getByRole("button", { name: "Reset" }).click();
  check("Reset puts the page's own look back", (await headers(page)).join(" | ") === "Name | Status | Owner | Due | Tags" && (await rowNames(page)).join() === names.join() && (await dbv(page).locator(".web-db-mine").count()) === 0);

  await tools(page).getByRole("button", { name: "Properties" }).click();
  await page.getByRole("group", { name: "Properties" }).getByLabel("Tags").uncheck();
  await page.locator(".web-db-kicker").click(); // a click outside closes the menu
  await dbv(page).getByRole("button", { name: "Save for everyone" }).click();
  const saved = await waitText(tracker.id, (t) => /^noam_database_columns: .*status, owner, due"?$/m.test(t) && !/due, tags/.test(t), "the saved columns");
  check("Save for everyone writes the look into the page, and only that", saved.endsWith("---\nEverything Engineering is running this quarter. Each row is its own page.\n") && /^noam_database_type: project$/m.test(saved) && /^noam_database_sort: /m.test(saved));
  check("…and there is nothing left to save", (await dbv(page).locator(".web-db-mine").count()) === 0);
  check("…nor anything kept on this device", (await page.evaluate((k) => localStorage.getItem(k), `noam.web.database.${tracker.id}`)) === null);
  await openDatabase(page, tracker.id);
  check("the page now opens with three properties", (await headers(page)).join(" | ") === "Name | Status | Owner | Due");

  // ── Board ─────────────────────────────────────────────────────────────────
  await tab(page, "Board").click();
  await dbv(page).locator(".web-board").waitFor({ timeout: 5000 });
  const count = (s) => want.filter((i) => (i.properties?.status?.[0] ?? "") === s).length;
  const wantLanes = ["Planned", "In progress", "Blocked", "Done"].map((s) => `${s}, ${count(s)}`);
  check("Board: a lane per status, each with its count", (await lanes(page)).join(" | ") === wantLanes.join(" | "), (await lanes(page)).join(" | "));
  const boardTools = await tools(page).locator("button").evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  check("…with Group by where Properties was", boardTools.join(" | ") === "Filter | Sort: Due | Group by: Status | Reset | Save for everyone | New", boardTools.join(" | "));
  const card = dbv(page).locator(".web-card").first();
  check("a card is the page's name, its owner and its date", (await card.locator(".web-card-title").count()) === 1 && (await card.locator(".web-view-who").count()) === 1 && (await dbv(page).locator(".web-card .web-view-verified").count()) === 0);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "database-04-board-1440.png") });

  const moved = want.find((i) => stem(i) === "New hire laptop kit");
  await dbv(page).getByRole("button", { name: "New hire laptop kit", exact: true }).focus();
  await page.keyboard.press("]");
  await page.waitForFunction(() => document.querySelector(".web-db-view .web-lane[aria-label^='In progress'] .web-card[aria-label='New hire laptop kit']"), null, { timeout: 5000 });
  const movedText = await waitText(moved.docId, (t) => /^status: In progress$/m.test(t), "the card's new status");
  check("a card moved to the next lane writes that page's status, and nothing else", /^type: project$/m.test(movedText) && /^due: /m.test(movedText) && movedText.includes("One standard laptop image"));
  check("…the lanes count it", (await lanes(page)).join(" | ") === [`Planned, ${count("Planned") - 1}`, `In progress, ${count("In progress") + 1}`, wantLanes[2], wantLanes[3]].join(" | "), (await lanes(page)).join(" | "));
  check("looking at the board did not edit the database page", /^noam_database_view: table$/m.test(await textOf(tracker.id)));

  await dbv(page).locator(".web-lane[aria-label^='Blocked'] .web-lane-new").click();
  await page.waitForURL((u) => !u.pathname.endsWith(tracker.id), { timeout: 15000 });
  const rowId = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
  const made = await one(`SELECT rel_path FROM notes WHERE id = $1`, [rowId]);
  check("a lane's + New makes a page beside the other rows and opens it", /^Engineering\/Projects\/Untitled( \d+)?\.md$/.test(made?.rel_path ?? ""), made?.rel_path);
  const rowText = await waitText(rowId, (t) => /^type: /m.test(t), "the new row's properties");
  check("…that starts with the type and the lane's status", /^type: project$/m.test(rowText) && /^status: Blocked$/m.test(rowText), rowText.replace(/\n/g, "⏎"));
  await openDatabase(page, tracker.id, ".web-board");
  await page.waitForFunction((n) => document.querySelector(".web-db-view .web-lane[aria-label^='Blocked']")?.getAttribute("aria-label") === `Blocked, ${n}`, count("Blocked") + 1, { timeout: 20000 });
  check("…and shows as a card in that lane", true);

  // ── List, and Filter ──────────────────────────────────────────────────────
  await tab(page, "List").click();
  await dbv(page).locator(".web-db-list").waitFor({ timeout: 5000 });
  const listRows = dbv(page).locator(".web-db-row");
  check("List: one row per page, with its values at the end", (await listRows.count()) === want.length + 1 && (await listRows.first().locator(".web-view-pill").count()) === 1);
  await page.screenshot({ path: join(SHOTS, "database-05-list-1440.png") });
  await tools(page).getByRole("button", { name: "Filter" }).click();
  await tools(page).getByLabel("Filter pages").fill("wiki");
  await page.waitForFunction(() => document.querySelectorAll(".web-db-view .web-db-row").length === 1, null, { timeout: 5000 });
  check("Filter narrows the rows", (await listRows.first().locator(".web-db-row-name").innerText()).trim() === "Wiki migration");
  await tools(page).getByLabel("Filter pages").fill("zzzz");
  await dbv(page).getByText("No row matches “zzzz”.").waitFor({ timeout: 5000 });
  check("…and says so when none match", true);
  await tools(page).getByLabel("Filter pages").press("Escape");
  await dbv(page).getByRole("button", { name: "Reset" }).click();

  // ── New › Database ────────────────────────────────────────────────────────
  const newBtn = page.locator(".web-side-top button[aria-label='New']");
  await newBtn.click();
  const items = await page.locator(".web-side-top [role='menu'] [role^='menuitem']").evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  check("the sidebar's + offers a page or a database", items.length === 2 && /^Page/.test(items[0]) && /^Database/.test(items[1]), items.join(" | "));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "database-06-new-menu.png") });
  await page.getByRole("menuitem", { name: /^Database/ }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  check("New database asks for a name and which pages are its rows", (await dialog(page).locator("h2").innerText()) === "New database" && (await dialog(page).getByLabel("Name", { exact: true }).count()) === 1 && (await dialog(page).getByLabel("Rows are pages of type").count()) === 1);
  const offered = await dialog(page).locator("select option").allInnerTexts();
  check("…offering the set-up type first, then the types pages already say", offered[0] === "Meeting" && offered.includes("Project") && offered[offered.length - 1] === "A new type…", offered.join(" | "));
  await page.screenshot({ path: join(SHOTS, "database-07-new-database.png") });
  await dialog(page).getByRole("button", { name: "Create database" }).click();
  check("an empty name is refused in the window", (await dialog(page).getByRole("alert").count()) === 1 && (await one(`SELECT count(*)::int AS n FROM notes WHERE vault_id = $1 AND rel_path = 'Meeting log.md'`, [vault.id])).n === 0);
  await dialog(page).getByLabel("Name", { exact: true }).fill("Meeting log");
  await dialog(page).getByRole("button", { name: "Create database" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await dbv(page).locator(".web-view-table tbody tr").first().waitFor({ timeout: 20000 });
  const log = await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'Meeting log.md' AND deleted_at IS NULL`, [vault.id]);
  check("it makes the page and opens it", !!log && page.url().endsWith(log.id) && (await page.locator(".web-db-kicker").count()) === 1);
  const meetings = (await api(page, `/api/vaults/${vault.id}/notes-list?type=Meeting&limit=200`)).body.items.length;
  check("…whose rows are the meetings", (await rowNames(page)).length === meetings && meetings > 0, String(meetings));
  check("…and whose columns are the type's own properties", (await headers(page)).join(" | ") === "Name | Date | Participants | Related to | Tags", (await headers(page)).join(" | "));
  await page.screenshot({ path: join(SHOTS, "database-08-new-over-meetings.png") });

  await newBtn.click();
  await page.getByRole("menuitem", { name: /^Database/ }).click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Meeting log");
  expectRefusal = true;
  await dialog(page).getByRole("button", { name: "Create database" }).click();
  await dialog(page).getByRole("alert").waitFor({ timeout: 10000 });
  expectRefusal = false;
  check("a taken name is refused in the window", true, (await dialog(page).getByRole("alert").innerText()).trim());
  await dialog(page).getByLabel("Name", { exact: true }).fill("Risk register");
  await dialog(page).locator("select").selectOption("");
  await dialog(page).getByLabel("New type name").fill("Risk");
  await dialog(page).getByRole("button", { name: "Create database" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await dbv(page).locator(".web-view-add").waitFor({ timeout: 20000 });
  const risks = await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'Risk register.md' AND deleted_at IS NULL`, [vault.id]);
  check("a database over a brand new type opens empty, with its + New row", (await rowNames(page)).length === 0 && page.url().endsWith(risks.id));
  await page.screenshot({ path: join(SHOTS, "database-09-empty.png") });
  await dbv(page).locator(".web-view-add").click();
  await page.waitForURL((u) => !u.pathname.endsWith(risks.id), { timeout: 15000 });
  const riskId = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
  const riskText = await waitText(riskId, (t) => /^type: Risk$/m.test(t), "the first row's type");
  check("its first row is a page of that type, beside the database", /^type: Risk$/m.test(riskText) && /^Untitled( \d+)?\.md$/.test((await one(`SELECT rel_path FROM notes WHERE id = $1`, [riskId])).rel_path));
  await openDatabase(page, risks.id);
  check("…and is its one row", (await rowNames(page)).length === 1);

  // ── An agent's tools make the same changes ────────────────────────────────
  const agent = await one(`SELECT id FROM participants WHERE organization_id = $1 AND kind = 'agent' AND deactivated_at IS NULL ORDER BY created_at LIMIT 1`, [org.id]);
  const minted = await api(page, "/api/mcp/tokens", json({ kind: "agent", participantId: agent.id, name: "Browser run", preset: "editor" }));
  check("an agent token is minted for the run", minted.status === 201 && typeof minted.body.token === "string", String(minted.status));
  let rpc = 0;
  const tool = async (name, args) => {
    const res = await api(page, "/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.body.token}` },
      credentials: "omit",
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = res.body?.result?.content?.[0]?.text ?? "";
    let data = res.body?.result?.structuredContent;
    if (data === undefined) {
      try {
        data = JSON.parse(text);
      } catch {
        /* an error's text is not JSON */
      }
    }
    return { isError: res.body?.result?.isError ?? !res.body?.result, data, text };
  };
  const agentDb = await tool("create_database", { vaultId: vault.id, relPath: "Engineering/Decision log.md", type: "decision", columns: ["owner"], description: "Every decision Engineering has written down." });
  check("create_database makes a database page", !agentDb.isError && agentDb.data?.database?.type === "decision", agentDb.text.slice(0, 200));
  await openDatabase(page, agentDb.data.docId);
  check("…that opens like one a person made", (await page.locator(".web-db-kicker").count()) === 1 && (await headers(page)).join(" | ") === "Name | Owner" && (await rowNames(page)).length > 0, (await headers(page)).join(" | "));
  const flipped = await tool("update_database", { docId: agentDb.data.docId, view: "list", columns: null });
  check("update_database changes its settings", !flipped.isError && flipped.data?.database?.view === "list" && flipped.data.database.columns === null, flipped.text.slice(0, 200));
  await dbv(page).locator(".web-db-list").waitFor({ timeout: 15000 });
  check("…and the open page follows, with nobody touching it", (await tab(page, "List").getAttribute("aria-selected")) === "true");
  const cell = await tool("set_page_property", { docId: moved.docId, key: "status", value: "Done" });
  check("set_page_property changes one cell of a row", !cell.isError && cell.data?.changed === true, cell.text.slice(0, 200));
  await waitText(moved.docId, (t) => /^status: Done$/m.test(t), "the agent's status");
  const bare = await tool("create_note", { vaultId: vault.id, relPath: "Engineering/Untitled database.md", content: "---\nnoam_kind: database\n---\n" });
  check("a database page with no type yet can exist (an agent or a hand edit)", !bare.isError, bare.text.slice(0, 200));

  // ── A database nobody pointed at a type ───────────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault/n/${bare.data.docId}`, { waitUntil: "load" });
  const setup = page.locator(".web-db-setup");
  await setup.waitFor({ timeout: 20000 });
  check("it asks which pages are its rows", (await setup.locator(".web-db-setup-lead").innerText()).trim() === "Which pages are this database's rows?" && (await dbv(page).count()) === 0);
  await page.screenshot({ path: join(SHOTS, "database-10-setup.png") });
  await setup.locator("select").selectOption({ label: "Project" });
  await setup.getByRole("button", { name: "Use this type" }).click();
  await dbv(page).locator(".web-view-table tbody tr").first().waitFor({ timeout: 20000 });
  const pointed = await waitText(bare.data.docId, (t) => /^noam_database_type: /m.test(t), "the picked type");
  check("picking one writes it into the page and shows the rows", /^noam_database_type: project$/m.test(pointed) && (await rowNames(page)).length === want.length + 1, pointed.replace(/\n/g, "⏎"));

  // ── Never something to sort ───────────────────────────────────────────────
  await db.query(`UPDATE notes SET created_by = (SELECT "userId" FROM member WHERE "organizationId" = $1 AND role = 'owner' LIMIT 1), created_at = now() WHERE id = $2`, [org.id, tracker.id]);
  const toSort = (await api(page, `/api/vaults/${vault.id}/to-sort`)).body.items.map((i) => i.relPath);
  check("no database page is in the Inbox's To sort", !toSort.some((p) => /tracker|Meeting log|Risk register|Decision log|Untitled database/.test(p)), toSort.join(" | "));

  // ── Dark, 1280 px, the slim sidebar ───────────────────────────────────────
  const dark = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "dark" });
  const dp = await signIn(dark, OWNER);
  checkLayoutOnScreenshots(dp, problems, "dark ");
  await openDatabase(dp, tracker.id);
  await tab(dp, "Board").click();
  await dbv(dp).locator(".web-board").waitFor({ timeout: 5000 });
  await dp.waitForTimeout(300);
  await dp.screenshot({ path: join(SHOTS, "database-11-board-dark-1280.png") });
  await dark.close();

  const mid = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const mp = await signIn(mid, OWNER);
  checkLayoutOnScreenshots(mp, problems, "1280 ");
  await openDatabase(mp, tracker.id);
  await mp.waitForTimeout(300);
  check("nothing scrolls sideways at 1280 px", await noOverflow(mp));
  await mp.screenshot({ path: join(SHOTS, "database-12-table-1280.png") });
  await tab(mp, "Board").click();
  await dbv(mp).locator(".web-board").waitFor({ timeout: 5000 });
  await mp.waitForTimeout(300);
  await mp.screenshot({ path: join(SHOTS, "database-13-board-1280.png") });
  await mp.keyboard.press("Control+\\");
  await mp.locator(".web-workspace.is-rail").waitFor({ timeout: 5000 });
  await mp.locator(".web-side-top button[aria-label='New']").click();
  const railMenu = mp.locator(".web-side-top [role='menu']");
  await railMenu.waitFor({ timeout: 5000 });
  const inside = await railMenu.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= window.innerWidth && r.width > 120;
  });
  check("the slim sidebar's + opens the same menu, inside the window", inside && (await railMenu.locator("[role^='menuitem']").count()) === 2);
  await mp.screenshot({ path: join(SHOTS, "database-14-rail-new-menu.png") });
  await mid.close();

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "390 ");
  await openDatabase(phone, tracker.id);
  await phone.waitForTimeout(300);
  check("at 390 px the page does not scroll sideways (the table scrolls inside itself)", await noOverflow(phone));
  check("…and New sits at the end of the tabs", (await dbv(phone).locator(".web-db-tabs .web-db-new").count()) === 1 && (await tools(phone).locator(".web-db-new").count()) === 0);
  await phone.screenshot({ path: join(SHOTS, "database-15-table-390.png") });
  await tab(phone, "Board").click();
  await dbv(phone).locator(".web-board").waitFor({ timeout: 5000 });
  await phone.waitForTimeout(300);
  check("the board is one lane at a time, picked by its chips", (await dbv(phone).locator(".web-board-chips [role='tab']").count()) === 4 && (await noOverflow(phone)));
  await phone.screenshot({ path: join(SHOTS, "database-16-board-390.png") });
  await tab(phone, "List").click();
  await dbv(phone).locator(".web-db-list").waitFor({ timeout: 5000 });
  await phone.screenshot({ path: join(SHOTS, "database-17-list-390.png") });
  await phoneCtx.close();

  // ── A member on a database they can only read ─────────────────────────────
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES (gen_random_uuid()::text, $1, 'file', $2, 'org', $1, 'locked')`,
    [org.id, tracker.id],
  );
  const member = await one(
    `SELECT u.email FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member' ORDER BY u.email LIMIT 1`,
    [org.id],
  );
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p2 = await signIn(ctx2, member.email);
  checkLayoutOnScreenshots(p2, problems, "member ");
  await openDatabase(p2, tracker.id);
  await tab(p2, "Board").click();
  await dbv(p2).locator(".web-board").waitFor({ timeout: 5000 });
  check("someone who can only read the database still looks at it their way, and can't save that for everyone", (await mineLinks(p2)).join(" | ") === "Reset", (await mineLinks(p2)).join(" | "));
  await p2.screenshot({ path: join(SHOTS, "database-18-reader-1280.png") });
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
