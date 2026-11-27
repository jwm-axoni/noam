// Browser run for page types (picked option B "A type is its set of
// properties"; mockup and parity list in docs/design/types/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-types.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    sets up a Meeting type (date and participants required) and three pages
//    that say no type: two with both, one with only a date. Skip the seed with
//    WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the sidebar's Types head has a "+"; Meetings is ONE row, with no number;
//    - the Meetings list holds the pages that say `type: meeting` AND the two
//      that only have a date and participants, whose text is untouched;
//    - the list's top is the same as every other list's; the View menu starts
//      with a Type part ("Filed by date, participants") and "Edit type…";
//    - Edit type… opens the window from the drawing: the type's name, the line
//      that says when a page becomes one, the properties with what each holds
//      and which are required, "+ Add property", the two dashed lines with the
//      server's page counts, Cancel and Save;
//    - a change to what is required changes the dashed lines; Cancel and Esc
//      save nothing; Save stores the properties;
//    - "+" makes a new type (a taken name is refused in the window), which
//      shows in the sidebar before its first page and opens as the list; "+"
//      on that list makes a page that starts with the type and its properties;
//    - Delete, behind a confirm, removes a type's setup and changes no page;
//    - the slim bar's menu has "New type"; dark mode; 1280 px; 390 px.
//    Then as another member: no "+", the View menu says how pages are filed
//    with no "Edit type…", and the server refuses a save.
//    Last, as the owner again: Meeting's setup is deleted, and its list keeps
//    the pages that say the type and drops the ones that were only filed.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-types).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4439).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_types";
const PORT = Number(process.env.WEB_E2E_PORT || 4439);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-types");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER = "demo-owner@example.invalid";
const FILED = ["2026-11-25 Hiring sync", "2026-11-26 Vendor call"];
const PARTIAL = "Offsite notes";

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
  page.on("console", (msg) => {
    // The run asks the server for one refusal on purpose (the member's save at the end).
    if (msg.type() === "error" && !(expectRefusal && /status of 403/.test(msg.text()))) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const typesBand = (page) => page.locator(".web-sections .web-sec").filter({ has: page.locator(".web-sec-head", { hasText: /^\s*Types\s*$/ }) });
const typeRowNames = async (page) => (await typesBand(page).locator(".web-side-nav-row .web-sec-label").allInnerTexts()).map((t) => t.trim());
const typeRow = (page, label) => typesBand(page).locator(".web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^\\s*${label}\\s*$`) }) });
const plus = (page) => typesBand(page).getByRole("button", { name: "New type", exact: true });
const col = (page) => page.locator(".web-list-col");
const titles = async (page) => (await col(page).locator(".web-list-item .web-list-name").allInnerTexts()).map((t) => t.trim());
const headButtons = (page) =>
  col(page)
    .locator(".web-list-head button")
    .evaluateAll((els) => els.map((e) => (e.getAttribute("aria-label") ?? e.textContent?.trim() ?? "").replace(/^Close .*/, "Close")));
const dialog = (page) => page.getByRole("dialog");
const viewMenu = (page) => col(page).getByRole("menu", { name: "View" });
const insideWindow = (loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
  });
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
async function openList(page, label, total) {
  await typeRow(page, label).click();
  await page.waitForFunction((n) => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes(n), label, { timeout: 15000 });
  if (total !== undefined) {
    await page.waitForFunction((n) => document.querySelectorAll(".web-list-col .web-list-item").length === n, Math.min(total, 50), { timeout: 15000 });
  }
}
/** The window's property rows as [name, what it holds, required]. */
const propRows = (page) =>
  dialog(page)
    .locator(".web-type-prop")
    .evaluateAll((els) =>
      els.map((el) => [
        el.querySelector(".web-type-prop-name").value,
        el.querySelector(".web-type-prop-kind").value,
        el.querySelector(".web-type-prop-req").getAttribute("aria-pressed") === "true",
      ]),
    );
/** The dashed lines as "words | count", once every count is in. */
async function previewText(page, want) {
  await page.waitForFunction(
    (w) => {
      const lines = [...document.querySelectorAll(".web-type-dlg .web-type-line")];
      if (lines.length === 0) return false;
      const text = lines.map((l) => [...l.querySelectorAll("span")].map((s) => s.textContent.trim()).join(" | ") || l.textContent.trim()).join(" || ");
      if (w) return text === w;
      return lines.every((l) => l.classList.contains("is-hint") || (l.querySelector(".web-type-line-count")?.textContent ?? "") !== "");
    },
    want ?? null,
    { timeout: 10000 },
  );
  return (
    await dialog(page)
      .locator(".web-type-line")
      .evaluateAll((els) => els.map((l) => [...l.querySelectorAll("span")].map((s) => s.textContent.trim()).join(" | ") || l.textContent.trim()))
  ).join(" || ");
}
const pagesWord = (n) => (n === 0 ? "No pages" : n === 1 ? "1 page" : `${n} pages`);

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  const stored = async () =>
    (await db.query(`SELECT name, properties FROM page_types WHERE vault_id = $1 ORDER BY name`, [vault.id])).rows.map(
      (r) => `${r.name}: ${r.properties.map((p) => `${p.key}${p.required ? "*" : ""}`).join(", ")}`,
    );
  const MEETING = "Meeting: date*, participants*, Related to, tags";
  check("the demo seed sets up one type, Meeting, with two required properties", (await stored()).join(" | ") === MEETING, (await stored()).join(" | "));
  const textOf = async (name) =>
    (
      await one(
        `SELECT ni.content FROM notes n JOIN note_index ni ON ni.doc_id = n.id
          WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.rel_path LIKE $2`,
        [vault.id, `%/${name}.md`],
      )
    )?.content ?? "";
  const before = await textOf(FILED[0]);
  check("the seed's filed pages say no type", /^---\n/.test(before) && !/^type:/m.test(before) && /^date:/m.test(before) && /^participants:/m.test(before), before.slice(0, 120).replace(/\n/g, "⏎"));

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The sidebar's Types group ─────────────────────────────────────────────
  await typesBand(page).waitFor({ timeout: 20000 });
  await typeRow(page, "Meetings").first().waitFor({ timeout: 20000 });
  const rowNames = await typeRowNames(page);
  check("Meetings is one row (pages that say `meeting` and the type named Meeting are the same type)", rowNames.filter((n) => n === "Meetings").length === 1, rowNames.join(" | "));
  check("…and the rows carry no numbers", (await typesBand(page).locator(".web-sec-count").count()) === 0);
  check("the Types head has a New type button for an owner", (await plus(page).count()) === 1);

  // ── The Meetings list: pages that say so, and pages filed by their properties ─
  const want = (await api(page, `/api/vaults/${vault.id}/notes-list?type=Meeting&limit=200`)).body;
  const wantNames = want.items.map((i) => i.relPath.split("/").pop().replace(/\.md$/, ""));
  check("the server lists the two pages with a date and participants as meetings", FILED.every((n) => wantNames.includes(n)), wantNames.join(" | "));
  check("…and not the one with only a date", !wantNames.includes(PARTIAL));
  const saying = want.items.length - FILED.length;
  check("…beside the pages that say they are meetings", saying > 0, String(saying));
  await typesBand(page).locator(".web-side-nav-row").first().waitFor();
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await col(page).waitFor({ timeout: 15000 });
  const plainHead = (await headButtons(page)).join(" | ");
  await openList(page, "Meetings", want.total);
  const shown = await titles(page);
  check("the Meetings list shows them", [...shown].sort().join("|") === [...wantNames].sort().join("|"), `${shown.length} rows`);
  check("the row is the open one", (await typeRow(page, "Meetings").getAttribute("aria-pressed")) === "true");
  check("the list's top has the same buttons as any other list (nothing added)", (await headButtons(page)).join(" | ") === plainHead, `${(await headButtons(page)).join(" | ")} vs ${plainHead}`);
  check("no page was rewritten to say its type", (await textOf(FILED[0])) === before);

  // ── The View menu's Type part ─────────────────────────────────────────────
  const menu = await openView(page);
  const groups = await menu.locator("[role='group']").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  check("the View menu starts with a Type part", groups[0] === "Type" && groups[1] === "Group by", groups.join(" | "));
  const summary = (await menu.locator(".web-list-viewmenu-rule").first().innerText()).replace(/\s+/g, " ").trim();
  check("…that says what files a page here", summary === "Filed by date, participants", summary);
  check("…then Edit type…", (await menu.getByRole("menuitem", { name: "Edit type…" }).count()) === 1);
  check("the menu stays inside the window", await insideWindow(menu));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-1-view-menu-1440.png") });
  await page.keyboard.press("Escape");
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("All notes"), null, { timeout: 15000 });
  const plainMenu = await openView(page);
  check("All notes has no Type part in its View menu", (await plainMenu.locator("[role='group']").first().getAttribute("aria-label")) === "Group by");
  await page.keyboard.press("Escape");

  // ── The type window, on Meeting ───────────────────────────────────────────
  await openList(page, "Meetings", want.total);
  await (await openView(page)).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  check("Edit type… opens the window under the type's name", (await dialog(page).getByRole("heading").innerText()).trim() === "Meetings");
  const intro = (await dialog(page).locator(".web-type-intro").innerText()).replace(/\s+/g, " ").trim();
  check(
    "it says when a page becomes one",
    intro === "A page becomes a Meeting when it says type: meeting, or when it has the required properties below. Agents set the type when they create a page.",
    intro,
  );
  check("…with what the page says drawn as code", (await dialog(page).locator(".web-type-intro code").innerText()).trim() === "type: meeting");
  check("the properties are listed under PROPERTIES", (await dialog(page).locator(".web-type-h").innerText()).trim().toUpperCase() === "PROPERTIES");
  const rows = await propRows(page);
  check(
    "one row per property: its name, what it holds, and whether it is required",
    JSON.stringify(rows) === JSON.stringify([["date", "date", true], ["participants", "people", true], ["Related to", "pages", false], ["tags", "tags", false]]),
    JSON.stringify(rows),
  );
  const kinds = (await dialog(page).locator(".web-type-prop-kind").first().locator("option").allInnerTexts()).map((t) => t.trim());
  check("a property holds text, a number, a date, a checkbox, tags, people or pages", kinds.join(" | ") === "text | number | date | checkbox | tags | people | pages", kinds.join(" | "));
  check("+ Add property is under the rows", (await dialog(page).getByRole("button", { name: "Add property" }).count()) === 1);
  const counts = (await api(page, `/api/vaults/${vault.id}/page-types/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Meeting", properties: [{ key: "date", kind: "date", required: true }, { key: "participants", kind: "people", required: true }] }),
  })).body;
  // Only some: the showcase's page with just a date, and the Inbox's new call notes (a date too).
  check("the server counts two pages it files and two with only some", counts.filed === 2 && counts.partial === 2, JSON.stringify(counts));
  const lines = await previewText(page);
  check(
    "the two dashed lines say what happens, with the server's counts",
    lines === `Has both required properties → filed as Meeting | 2 pages || Has only some of them → not filed; new ones wait in the Inbox | 2 pages`,
    lines,
  );
  const foot = (await dialog(page).locator(".web-filter-actions button").allInnerTexts()).map((t) => t.trim());
  check("Delete, Cancel and Save close the window", foot.join(" | ") === "Delete | Cancel | Save", foot.join(" | "));
  check("Save is the soft button, never solid black", await dialog(page).getByRole("button", { name: "Save", exact: true }).evaluate((el) => el.classList.contains("primary-soft") && !el.classList.contains("primary-dark")));
  check("the window is inside the screen", await insideWindow(dialog(page)));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-2-window-1440.png") });

  // What is required decides the dashed lines.
  await dialog(page).getByRole("button", { name: "participants: required" }).click();
  const loose = (await api(page, `/api/vaults/${vault.id}/page-types/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Meeting", properties: [{ key: "date", kind: "date", required: true }] }),
  })).body;
  const oneLine = await previewText(page, `Has the required property → filed as Meeting | ${pagesWord(loose.filed)}`);
  check("with only the date required, the pages with only a date would be filed too", loose.filed === 4 && /4 pages$/.test(oneLine), oneLine);
  await dialog(page).getByRole("button", { name: "date: required" }).click();
  const hint = await previewText(page);
  check("with nothing required, the window says pages are only filed by saying their type", /^Mark a property as required/.test(hint), hint);
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 5000 });
  check("Cancel saves nothing", (await stored()).join(" | ") === MEETING);

  // Add a property and save.
  await (await openView(page)).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await dialog(page).getByRole("button", { name: "Add property" }).click();
  check("+ Add property adds an empty row with the keyboard in it", (await dialog(page).locator(".web-type-prop").count()) === 5 && (await dialog(page).getByLabel("Property 5: name").evaluate((el) => el === document.activeElement)));
  await dialog(page).getByLabel("Property 5: name").fill("type");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  const reserved = (await dialog(page).getByRole("alert").innerText()).trim();
  check("a name Noam keeps for itself is refused in the window", /keeps for itself/.test(reserved) && (await stored()).join(" | ") === MEETING, reserved);
  await dialog(page).getByLabel("Property 5: name").fill("location");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  check("Save stores the type's properties", (await stored()).join(" | ") === `${MEETING}, location`, (await stored()).join(" | "));
  check("…and the list still holds the same pages", (await titles(page)).length === Math.min(want.total, 50));
  await (await openView(page)).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await dialog(page).getByRole("button", { name: "Remove location" }).click();
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes the window and saves nothing", (await stored()).join(" | ") === `${MEETING}, location`);

  // ── A new type, from the "+" ──────────────────────────────────────────────
  await plus(page).click();
  await dialog(page).waitFor({ timeout: 5000 });
  check("+ opens the New type window", (await dialog(page).getByRole("heading").innerText()).trim() === "New type");
  check("the name box has the keyboard", await dialog(page).getByLabel("Name", { exact: true }).evaluate((el) => el === document.activeElement));
  const save = dialog(page).getByRole("button", { name: "Save", exact: true });
  check("Save waits for a name", await save.isDisabled());
  check("a new type has no Delete", (await dialog(page).getByRole("button", { name: "Delete", exact: true }).count()) === 0);
  await dialog(page).getByLabel("Name", { exact: true }).fill("meeting");
  await save.click();
  const taken = (await dialog(page).getByRole("alert").innerText()).trim();
  check("a name a type already has is refused in the window", /already a type/.test(taken), taken);
  await dialog(page).getByLabel("Name", { exact: true }).fill("Idea");
  const ideaIntro = (await dialog(page).locator(".web-type-intro").innerText()).replace(/\s+/g, " ").trim();
  check("the line follows the name", ideaIntro.startsWith("A page becomes an Idea when it says type: idea,"), ideaIntro);
  await dialog(page).getByLabel("Property 1: name").fill("stage");
  await dialog(page).getByRole("button", { name: "stage: required" }).click();
  await dialog(page).getByRole("button", { name: "Add property" }).click();
  await dialog(page).getByLabel("Property 2: name").fill("due");
  await dialog(page).getByLabel("due: what it holds").selectOption("date");
  const newLines = await previewText(page);
  check("a type no page fits yet says so", newLines === "Has the required property → filed as Idea | No pages", newLines);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-3-new-window-1440.png") });
  await save.click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  check("Save stores the new type", (await stored()).join(" | ") === `Idea: stage*, due | ${MEETING}, location`, (await stored()).join(" | "));
  await typeRow(page, "Ideas").waitFor({ timeout: 15000 });
  check("it shows in the sidebar before it has a page", (await typeRowNames(page)).includes("Ideas"));
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("Ideas"), null, { timeout: 15000 });
  check("…and opens as the list, empty", (await typeRow(page, "Ideas").getAttribute("aria-pressed")) === "true" && (await titles(page)).length === 0);

  // "+" on the type's list: a page that starts with the type and its properties.
  await col(page).locator(".web-list-head").getByRole("button", { name: /^New / }).click();
  await page.waitForURL(/\/n\//, { timeout: 20000 });
  let seeded = "";
  for (let i = 0; i < 60 && !/^type: Idea$/m.test(seeded); i++) {
    await page.waitForTimeout(500);
    seeded = (await one(`SELECT ni.content FROM notes n JOIN note_index ni ON ni.doc_id = n.id WHERE n.vault_id = $1 AND n.deleted_at IS NULL ORDER BY n.created_at DESC LIMIT 1`, [vault.id]))?.content ?? "";
  }
  check("a new page of the type starts with the type and its properties as empty fields", seeded.startsWith("---\ntype: Idea\nstage:\ndue:\n---"), seeded.slice(0, 80).replace(/\n/g, "⏎"));
  await page.waitForFunction(() => document.querySelectorAll(".web-list-col .web-list-item").length === 1, null, { timeout: 20000 });
  check("…and shows in the type's list", (await titles(page)).length === 1);

  // ── Delete, behind a confirm ──────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await (await openView(page)).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await previewText(page);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-4-window-dark-1440.png") });
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  check("Delete asks first, and says no page is touched", /No page is changed/.test(await dialog(page).innerText()) && (await stored()).length === 2);
  await dialog(page).getByRole("button", { name: "Keep it" }).click();
  check("Keep it goes back to the window", (await dialog(page).getByRole("button", { name: "Save", exact: true }).count()) === 1);
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Delete type" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  check("Delete type removes the setup", (await stored()).join(" | ") === `${MEETING}, location`, (await stored()).join(" | "));
  // The list's fate is decided when the counts are read again: give that read time to land.
  await page.waitForTimeout(2000);
  check("…and the page that says the type keeps it, so its list is still there", /^type: Idea$/m.test(seeded) && (await typeRowNames(page)).includes("Ideas") && (await titles(page)).length === 1);
  await page.emulateMedia({ colorScheme: "light" });

  // A type nobody has a page of is gone with its setup.
  await plus(page).click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Scratch");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("Scratches"), null, { timeout: 15000 });
  const scratchMenu = await openView(page);
  const scratchLine = (await scratchMenu.locator(".web-list-viewmenu-rule").first().innerText()).trim();
  check("a type with no properties says so in the View menu", scratchLine === "No properties yet", scratchLine);
  await scratchMenu.getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Delete type" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("All notes"), null, { timeout: 15000 });
  check("deleting a type no page has drops its row and falls back to All notes", !(await typeRowNames(page)).includes("Scratches"));

  // So is a type whose only pages were filed by their properties: they stop counting as it.
  await plus(page).click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Dated");
  await dialog(page).getByLabel("Property 1: name").fill("date");
  await dialog(page).getByRole("button", { name: "date: required" }).click();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("Dated") && document.querySelectorAll(".web-list-col .web-list-item").length > 0,
    null,
    { timeout: 15000 },
  );
  const dated = await titles(page);
  check("a page with the one required property is filed under the new type", dated.some((t) => /Offsite notes/.test(t)) && !dated.some((t) => /Hiring sync/.test(t)), dated.join(" | "));
  await (await openView(page)).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Delete type" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("All notes"), null, { timeout: 15000 });
  check("deleting a type whose pages were only filed by their properties falls back to All notes", !(await typeRowNames(page)).some((n) => /^Dated/.test(n)));

  // ── The slim bar: New type is in its one menu ─────────────────────────────
  await page.keyboard.press("Control+\\");
  await page.locator("aside.web-sidebar.is-rail").waitFor({ timeout: 5000 });
  await page.locator(".web-rail-menu-btn").click();
  const fly = page.getByRole("menu", { name: "Types and more" });
  await fly.waitFor({ timeout: 5000 });
  const flyText = (await fly.innerText()).replace(/\s+/g, " ");
  check("the slim bar's menu lists the types, then New type, then the filters", /Types .*Meetings .*New type .*Filters/i.test(flyText), flyText.slice(0, 200));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-5-slim-bar-1440.png") });
  await fly.getByRole("menuitem", { name: "New type" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  check("…and New type there opens the window", (await dialog(page).getByRole("heading").innerText()).trim() === "New type");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 5000 });
  await page.keyboard.press("Control+\\");
  await page.locator("aside.web-sidebar:not(.is-rail)").waitFor({ timeout: 5000 });

  // ── 1280 px, as the other screens are proven ─────────────────────────────
  // Back to the seed's Meeting, so the screens match the drawing's four properties.
  await db.query(`UPDATE page_types SET properties = properties - 4 WHERE vault_id = $1 AND key = 'meeting'`, [vault.id]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload({ waitUntil: "load" });
  await typeRow(page, "Meetings").first().waitFor({ timeout: 20000 });
  await openList(page, "Meetings", want.total);
  await openView(page);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-6-view-menu-1280.png") });
  await viewMenu(page).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(page).waitFor({ timeout: 5000 });
  await previewText(page);
  check("at 1280 px the window is inside the screen", (await insideWindow(dialog(page))) && (await noOverflow(page)));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "types-7-window-1280.png") });
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await dialog(page).waitFor({ state: "detached", timeout: 5000 });

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await typeRow(phone, "Meetings").first().waitFor({ timeout: 15000 });
  check("at 390 px the sidebar sheet's Types head has the +", (await plus(phone).count()) === 1 && (await insideWindow(plus(phone))));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "types-8-sidebar-390.png") });
  await typeRow(phone, "Meetings").tap();
  await phone.waitForFunction((n) => document.querySelectorAll(".web-list-col .web-list-item").length === n, Math.min(want.total, 50), { timeout: 15000 });
  const phoneMenu = await openView(phone);
  check("the phone's View menu has the Type part, inside the screen", (await phoneMenu.locator("[role='group']").first().getAttribute("aria-label")) === "Type" && (await insideWindow(phoneMenu)) && (await noOverflow(phone)));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "types-9-view-menu-390.png") });
  await phoneMenu.getByRole("menuitem", { name: "Edit type…" }).tap();
  await dialog(phone).waitFor({ timeout: 5000 });
  await previewText(phone);
  check("at 390 px the window is inside the screen", (await insideWindow(dialog(phone))) && (await noOverflow(phone)));
  const stacked = await dialog(phone).locator(".web-type-prop").first().evaluate((el) => {
    const name = el.querySelector(".web-type-prop-name").getBoundingClientRect();
    const kind = el.querySelector(".web-type-prop-kind").getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return kind.top > name.bottom - 1 && kind.right <= box.right && parseFloat(getComputedStyle(el.querySelector(".web-type-prop-name")).fontSize) >= 16;
  });
  check("…a property's name has its own line, at 16 px", stacked);
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "types-10-window-390.png") });
  await phoneCtx.close();

  // ── Someone who is not an owner or admin ──────────────────────────────────
  const member = await one(
    `SELECT u.email FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member' ORDER BY u.email LIMIT 1`,
    [org.id],
  );
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p2 = await signIn(ctx2, member.email);
  checkLayoutOnScreenshots(p2, problems, "member ");
  await typeRow(p2, "Meetings").first().waitFor({ timeout: 20000 });
  check("a member has no + on Types", (await plus(p2).count()) === 0);
  await typeRow(p2, "Meetings").click();
  await p2.waitForFunction(() => document.querySelector(".web-list-col .web-list-head")?.textContent?.includes("Meetings"), null, { timeout: 15000 });
  const m2 = await openView(p2);
  check(
    "their View menu says how pages are filed, with no Edit type…",
    (await m2.locator(".web-list-viewmenu-rule").first().innerText()).replace(/\s+/g, " ").trim() === "Filed by date, participants" && (await m2.getByRole("menuitem", { name: "Edit type…" }).count()) === 0,
  );
  await p2.waitForTimeout(300);
  await p2.screenshot({ path: join(SHOTS, "types-11-member-1280.png") });
  expectRefusal = true;
  const refused = await api(p2, `/api/vaults/${vault.id}/page-types/meeting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Meeting", properties: [] }),
  });
  await p2.waitForTimeout(200);
  expectRefusal = false;
  check("…and the server refuses a save from them", refused.status === 403 && refused.body?.code === "not_admin" && (await stored()).join(" | ") === MEETING, JSON.stringify(refused));
  await ctx2.close();

  // ── Deleting a set-up type its pages still say ────────────────────────────
  // The demo's pages write `type: meeting` and the type is named "Meeting": with the setup gone the open
  // list follows the pages' own spelling instead of going empty.
  const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p3 = await signIn(ctx3, OWNER);
  checkLayoutOnScreenshots(p3, problems, "owner, last ");
  await typeRow(p3, "Meetings").first().waitFor({ timeout: 20000 });
  await typeRow(p3, "Meetings").click();
  await p3.waitForFunction(() => document.querySelectorAll(".web-list-col .web-list-item").length > 0, null, { timeout: 15000 });
  const beforeDelete = await titles(p3);
  await (await openView(p3)).getByRole("menuitem", { name: "Edit type…" }).click();
  await dialog(p3).waitFor({ timeout: 5000 });
  await dialog(p3).getByRole("button", { name: "Delete", exact: true }).click();
  await dialog(p3).getByRole("button", { name: "Delete type" }).click();
  await dialog(p3).waitFor({ state: "detached", timeout: 15000 });
  await p3.waitForFunction((n) => { const c = document.querySelectorAll(".web-list-col .web-list-item").length; return c > 0 && c < n; }, beforeDelete.length, { timeout: 20000 });
  await p3.waitForTimeout(1500);
  const afterDelete = await titles(p3);
  check(
    "with Meeting's setup deleted, its list keeps the pages that say the type and drops the ones only filed",
    afterDelete.length === beforeDelete.length - 2 && !afterDelete.some((t) => /Hiring sync|Vendor call/.test(t)) && (await typeRow(p3, "Meetings").first().getAttribute("aria-pressed")) === "true",
    `${beforeDelete.length} → ${afterDelete.length}`,
  );
  await ctx3.close();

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
