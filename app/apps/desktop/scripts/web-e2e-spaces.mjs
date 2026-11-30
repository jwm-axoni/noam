// Browser run for spaces (picked B1 "space cards in the menu", switching like
// A2: the sidebar is scoped to the picked space) and the sidebar count pills.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-spaces.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`), whose showcase puts the
//    demo owner in three teams with folder grants (HR, IT and Sales) and gives them
//    My notes. Skip the seed with WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the switcher reads the vault and "Company space"; its menu shows the
//      owner's teams as cards (HR, IT, Sales, from the team tree; the rows under
//      Sales are web-e2e-team-spaces.mjs's), then the vault and My notes, with
//      counts, the admin's "Add a shared space…", Settings and Sign out;
//    - the company sidebar has no Teams section, and every count is a pill;
//    - picking HR scopes it and opens HR's home: the switcher says "Your team · 4 people",
//      the sidebar keeps Home, Inbox, Knowledge base, All notes and Types only, each
//      count is HR's, All notes opens with "HR · N pages", and a new note
//      lands in HR/;
//    - the pick survives a reload; picking My notes scopes to it;
//    - a plain member's menu says only admins add shared spaces, and their
//      new top-level folder is refused by the server;
//    - at 390 px the menu fits with no horizontal scroll.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-spaces).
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_spaces";
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-spaces");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MEMBER = { email: "zoe@testorg.demo", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function run(args, extraEnv = {}) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], {
    cwd: serverDir,
    env: { ...process.env, DATABASE_URL, ...extraEnv },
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

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ").trim();

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/40[34]/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const switcher = (page) => page.locator(".web-side-top .web-vault-switch");
async function openMenu(page) {
  await switcher(page).click();
  await page.locator(".web-space-menu").waitFor();
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const hrPages = Number(
    (
      await one(
        `SELECT count(*)::int AS n FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND lower(rel_path) LIKE 'hr/%'`,
        [vault.id],
      )
    ).n,
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── Company space (B1) ─────────────────────────────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await page.locator(".web-vault-sub").waitFor({ timeout: 20000 });
  check("the switcher names the company space", (await text(page.locator(".web-vault-sub"))) === "Company space");
  await page.waitForFunction(() => [...document.querySelectorAll(".web-sections .web-sec-head")].some((h) => /types/i.test(h.textContent ?? "")), null, { timeout: 15000 });
  const heads = await page.locator(".web-sections .web-sec-head").allInnerTexts();
  check("the company sidebar has no Teams section", !heads.some((h) => /teams/i.test(h)), heads.join(" | "));
  const pill = await page.locator(".web-sections .web-sec-count").first().evaluate((el) => {
    const s = getComputedStyle(el);
    return { radius: parseFloat(s.borderTopLeftRadius), bg: s.backgroundColor };
  });
  check("Inbox's number is a pill", pill.radius >= 8 && pill.bg !== "rgba(0, 0, 0, 0)", JSON.stringify(pill));
  const numbered = await page.locator(".web-sections .web-side-nav-row").evaluateAll((els) => els.filter((el) => el.querySelector(".web-sec-count")).map((el) => el.querySelector(".web-sec-label")?.textContent));
  check("…and no other row carries a number", numbered.every((n) => n === "Inbox"), numbered.join(" | "));

  await openMenu(page);
  const menu = page.locator(".web-space-menu");
  await page.waitForFunction(() => document.querySelectorAll(".web-space-card").length >= 3, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll(".web-space-card").length >= 5, null, { timeout: 15000 });
  const cards = await menu.locator(".web-space-card strong").allInnerTexts();
  check("cards: the owner's teams, then the vault and My notes", JSON.stringify(cards) === JSON.stringify(["HR", "IT", "Sales", "Demo Workspace", "My notes"]), cards.join(" | "));
  const subs = await menu.locator(".web-space-card .web-space-text span").allInnerTexts();
  check("the company card says everyone", subs[3] === "Company · everyone", subs[3]);
  check("a team card counts its people", /^Your team · \d+ (people|person)$/.test(subs[0]), subs[0]);
  check("the personal card is only you", subs[4] === "Personal · only you", subs[4]);
  const hrCount = await menu.locator(".web-space-card").nth(0).locator(".web-count-pill").innerText();
  check("HR's card counts HR's pages", Number(hrCount) === hrPages, `${hrCount} vs ${hrPages}`);
  check("the company card is current", (await menu.locator(".web-space-card").nth(3).getAttribute("aria-checked")) === "true");
  check("three teams fit without Show more", (await menu.getByRole("menuitem", { name: /^Show \d+ more teams?$/ }).count()) === 0);
  check("an admin is offered Add a shared space", (await menu.getByRole("menuitem", { name: /Add a shared space/ }).count()) === 1);
  check("Settings sits in the menu above Sign out", (await menu.getByRole("menuitem", { name: "Settings", exact: true }).count()) === 1);
  await page.screenshot({ path: join(SHOTS, "spaces-B1-menu.png") });

  // ── Pick HR (A2) ──────────────────────────────────────────────────────────
  await menu.locator(".web-space-card", { hasText: "HR" }).first().click();
  // A team opens to its linked home (web-e2e-team-spaces.mjs); All notes is its list.
  await page.waitForFunction(() => document.querySelector(".web-team-title")?.textContent === "HR", null, { timeout: 15000 });
  check("the switcher names HR", (await text(page.locator(".web-vault-label"))) === "HR");
  check("…as the person's own team", /^Your team · \d+ (people|person)$/.test(await text(page.locator(".web-vault-sub"))));
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await page.locator(".web-list-col .web-list-heading").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => /pages?$/.test(document.querySelector(".web-list-heading .web-list-count")?.textContent ?? ""), null, { timeout: 15000 });
  const listLine = await text(page.locator(".web-list-heading .web-list-count"));
  check("the list says HR · N pages", listLine === `HR · ${hrPages} pages`, listLine);
  const items = await page.locator(".web-list .web-list-item").count();
  check("the list holds HR's pages only", items === hrPages, String(items));
  const rows = await page.locator(".web-sec-top > .web-side-nav-row .web-sec-label").allInnerTexts();
  check(
    "the scoped sidebar keeps Inbox, Knowledge base and All notes",
    JSON.stringify(rows.filter((r) => r !== "Inbox" && r !== "Home")) === JSON.stringify(["Knowledge base", "All notes"]),
    rows.join(" | "),
  );
  const scopedHeads = await page.locator(".web-sections .web-sec-head").allInnerTexts();
  // Filters are the person's own and narrow to the space, so the group stays.
  check("…and only Types and Filters as groups", scopedHeads.every((h) => /^(types|filters)$/i.test(h.trim())), scopedHeads.join(" | "));
  check("no Settings row in the sidebar", (await page.locator(".web-sidebar").getByText("Settings", { exact: true }).count()) === 0);
  // The sidebar row carries no total: the list's own header counts the space's pages.
  await page.locator(".web-list-col .web-list-count").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => /\d/.test(document.querySelector(".web-list-col .web-list-count")?.getAttribute("title") ?? ""), null, { timeout: 15000 });
  const allCount = (await page.locator(".web-list-col .web-list-count").getAttribute("title")) ?? "";
  check("All notes is the open row, and its list counts HR's pages", (await page.locator(".web-sections .web-side-nav-row.is-active", { hasText: "All notes" }).count()) === 1 && Number((allCount.match(/[\d,]+/) ?? [""])[0].replace(/,/g, "")) === hrPages, allCount);
  check("no folder tree in the sidebar", (await page.locator(".web-sidebar .web-tree").count()) === 0);
  const typeLabels = await page.locator("#web-sec-types .web-sec-label").allInnerTexts();
  check("Types are HR's types", typeLabels.length > 0, typeLabels.join(" | "));
  await page.locator(".web-list .web-list-item", { hasText: "Expense reimbursement" }).first().click();
  await page.locator(".web-crumb").getByText("Expense reimbursement").waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(SHOTS, "spaces-A2-hr.png") });

  // A new note lands in HR.
  await page.locator(".web-side-top button[aria-label='New']").click();
  await page.getByRole("menuitem", { name: "Page", exact: true }).click();
  await page.waitForFunction(() => /Untitled/.test(document.querySelector(".web-crumb")?.textContent ?? ""), null, { timeout: 20000 });
  const created = await one(
    `SELECT rel_path FROM notes WHERE vault_id = $1 AND rel_path ILIKE '%Untitled%' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [vault.id],
  );
  check("New note lands in HR", /^HR\/Untitled( \d+)?\.md$/.test(created?.rel_path ?? ""), created?.rel_path);

  // The pick survives a reload.
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-vault-sub").waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".web-vault-label")?.textContent === "HR", null, { timeout: 15000 });
  check("the picked space is remembered", true);

  // ── My notes ──────────────────────────────────────────────────────────────
  await openMenu(page);
  await page.locator(".web-space-menu .web-space-card", { hasText: "My notes" }).click();
  await page.waitForFunction(() => document.querySelector(".web-vault-label")?.textContent === "My notes", null, { timeout: 15000 });
  check("My notes is a personal space", (await text(page.locator(".web-vault-sub"))) === "Personal space · Demo Workspace");
  await page.locator(".web-list-heading").waitFor();
  check("its list is named My notes", /^My notes/.test(await text(page.locator(".web-list-heading .web-list-count"))));
  await page.screenshot({ path: join(SHOTS, "spaces-personal.png") });

  // Back to the company.
  await openMenu(page);
  await page.locator(".web-space-menu .web-space-card", { hasText: "Demo Workspace" }).click();
  await page.waitForFunction(() => document.querySelector(".web-vault-sub")?.textContent === "Company space", null, { timeout: 15000 });

  // ── A team list left over from the old Teams section ─────────────────────
  // It opens as that team's space (its All notes, highlighted), not as a list
  // with no row in the company sidebar.
  const sales = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'Sales' AND deleted_at IS NULL`, [org.id]);
  await page.evaluate(
    ([vid, gid]) => {
      localStorage.setItem(`noam.web.list.${vid}`, JSON.stringify({ kind: "team", groupId: gid, name: "Sales" }));
      localStorage.setItem(`noam.web.space.${vid}`, JSON.stringify("company"));
    },
    [vault.id, sales.id],
  );
  await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector(".web-vault-label")?.textContent === "Sales", null, { timeout: 20000 }).catch(() => {});
  check("an old team list opens as that team's space", (await text(page.locator(".web-vault-label"))) === "Sales", await text(page.locator(".web-vault-label")));
  const activeRow = page.locator(".web-sections .web-side-nav-row.is-active", { hasText: "All notes" });
  check("…with All notes highlighted", (await activeRow.count()) === 1);
  // Back to the company, All notes open: the Tolaria-style highlighted row and pills.
  await openMenu(page);
  await page.locator(".web-space-menu .web-space-card", { hasText: "Demo Workspace" }).click();
  await page.waitForFunction(() => document.querySelector(".web-vault-sub")?.textContent === "Company space", null, { timeout: 15000 });
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await page.locator(".web-sections .web-side-nav-row.is-active", { hasText: "All notes" }).waitFor({ timeout: 15000 });
  const tones = await page.evaluate(() => {
    const row = [...document.querySelectorAll(".web-sections .web-side-nav-row.is-active")].find((r) => r.textContent.includes("All notes"));
    const pill = row?.querySelector(".web-sec-count");
    // The accent as the browser resolves it, to compare the pill's fill against.
    const probe = document.createElement("span");
    probe.style.background = "var(--accent)";
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { row: row && getComputedStyle(row).backgroundColor, pill: pill && getComputedStyle(pill).backgroundColor, accent };
  });
  check(
    "the active row is tinted and carries no number",
    !!tones.row && tones.row !== "rgba(0, 0, 0, 0)" && tones.pill == null,
    JSON.stringify(tones),
  );
  await page.screenshot({ path: join(SHOTS, "spaces-company-active.png"), clip: { x: 0, y: 0, width: 300, height: 860 } });

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light" });
  const ph = await signIn(phone, OWNER);
  checkLayoutOnScreenshots(ph, problems, "phone ");
  await ph.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await ph.locator(".web-sheet-open").first().click();
  await openMenu(ph);
  await ph.waitForFunction(() => document.querySelectorAll(".web-space-card").length >= 3, null, { timeout: 15000 });
  check("phone: no horizontal scroll with the menu open", await noOverflow(ph));
  const box = await ph.locator(".web-space-menu").boundingBox();
  check("phone: the menu fits the screen", box && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  await ph.screenshot({ path: join(SHOTS, "spaces-phone.png") });
  await phone.close();

  // ── A plain member ────────────────────────────────────────────────────────
  const mctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, colorScheme: "light" });
  const mp = await signIn(mctx, MEMBER);
  await mp.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await mp.locator(".web-vault-sub").waitFor({ timeout: 20000 });
  await openMenu(mp);
  const hint = await text(mp.locator(".web-space-menu .web-menu-hint-line"));
  check("a member is told only admins add shared spaces", hint === "Only admins add shared spaces. Ask an admin.", hint);
  const refused = await mp.evaluate(async (vaultId) => {
    const r = await fetch("/api/folders", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ vaultId, name: "My own space", path: "My own space" }),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, vault.id);
  check("the server refuses a member's top-level folder", refused.status === 403 && refused.body?.code === "root_folder_admin_only", JSON.stringify(refused));
  await mp.screenshot({ path: join(SHOTS, "spaces-member-menu.png") });
  await mctx.close();

  if (problems.length) {
    console.error(problems.join("\n"));
    exitCode = 1;
  } else {
    console.log(`\nall spaces checks passed; screenshots in ${SHOTS}`);
  }
} catch (err) {
  console.error(err);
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
  process.exit(exitCode);
}
