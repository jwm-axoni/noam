// Browser run for team spaces from the company directory (picked option A:
// the dropdown plus a linked team home, mockups + parity list in
// docs/design/team-spaces/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-team-spaces.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    builds Sales › GTM Ops › Deal desk and Sales › Sales Engineering from the
//    directory's managers (the owner leads Sales). WEB_E2E_SKIP_SEED=1 skips it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium:
//    - the exec (the owner): own teams as cards, "Teams under you" rows with a
//      fold that opens Deal desk in place; Sales opens to its roll-up home
//      (Lead, Teams chips, people across teams, What changed this week);
//    - Deal desk's home says it is part of GTM Ops "which is part of Sales",
//      its top bar trails Sales › GTM Ops › Deal desk, and a chip opens GTM Ops;
//    - Sales' All notes rolls up every page under it;
//    - a member of Deal desk sees their team as a card and "Teams above yours";
//      their home shows faces and "and N more";
//    - at 390 px the home is one column with no horizontal scroll;
//    - an admin fixes Deal desk's Lead in Settings › Groups (picked fix option A,
//      pickers in place), sees "Fixed by an admin", hands it back, and a loop
//      (GTM Ops inside Deal desk) is refused in plain words.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-team-spaces).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4401).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_teams";
const PORT = Number(process.env.WEB_E2E_PORT || 4401);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-team-spaces");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
// Priya: in Deal desk (led by Amara), HR and the People department.
const MEMBER = { email: "priya@testorg.demo", password: "demopass1234" };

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
    if (msg.type() === "error" && !/40[349]/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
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
  await page.waitForFunction(() => document.querySelectorAll(".web-space-card").length >= 2, null, { timeout: 15000 });
}
async function homeOf(page, name) {
  await page.waitForFunction((n) => document.querySelector(".web-team-title")?.textContent === n, name, { timeout: 20000 });
  await page.locator(".web-team-section").first().waitFor();
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const salesPages = Number(
    (
      await one(
        `SELECT count(*)::int AS n FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND lower(rel_path) LIKE 'sales/%'
           AND rel_path NOT LIKE '%/\\_Index.md'`,
        [vault.id],
      )
    ).n,
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "exec ");

  // ── The exec's dropdown (picked A, 2 of 2) ────────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await page.locator(".web-vault-sub").waitFor({ timeout: 20000 });
  await openMenu(page);
  const menu = page.locator(".web-space-menu");
  await page.waitForFunction(() => document.querySelectorAll(".web-space-row").length >= 2, null, { timeout: 15000 });
  const groups = await menu.locator(".web-menu-group").allInnerTexts();
  check("the menu has Your spaces and Teams under you", groups.map((g) => g.toLowerCase()).join("|").startsWith("your spaces|teams under you"), groups.join(" | "));
  const own = await menu.locator(".web-space-card strong").allInnerTexts();
  check("own teams are cards, then the company and My notes", JSON.stringify(own) === JSON.stringify(["HR", "IT", "Sales", "Demo Workspace", "My notes"]), own.join(" | "));
  const salesSub = await text(menu.locator(".web-space-card", { hasText: "Sales" }).locator(".web-space-text span"));
  check("the Sales card says All your teams", /^All your teams · \d+ people$/.test(salesSub), salesSub);
  const rows = await menu.locator(".web-space-row-label").allInnerTexts();
  check("Teams under you: GTM Ops and Sales Engineering", JSON.stringify(rows) === JSON.stringify(["GTM Ops", "Sales Engineering"]), rows.join(" | "));
  const fold = menu.locator(".web-space-fold");
  check("GTM Ops has a fold naming its teams", (await text(fold)).startsWith("1 team"), await text(fold));
  await fold.click();
  await page.waitForFunction(() => document.querySelectorAll(".web-space-row").length === 3, null, { timeout: 5000 });
  const opened = await menu.locator(".web-space-row-label").allInnerTexts();
  check("the fold opens Deal desk in place, one step in", JSON.stringify(opened) === JSON.stringify(["GTM Ops", "Deal desk", "Sales Engineering"]), opened.join(" | "));
  check("the menu stays open after the fold", (await menu.count()) === 1);
  await fold.click();
  await menu.locator(".web-space-card", { hasText: "Sales" }).first().click();

  // ── Sales' roll-up home ──────────────────────────────────────────────────
  await homeOf(page, "Sales");
  check("the switcher says All your teams", /^All your teams · \d+ people$/.test(await text(page.locator(".web-vault-sub"))));
  const card = await page.locator(".web-team-card dt").allInnerTexts();
  check("a roll-up's card is Lead, Teams, People", JSON.stringify(card) === JSON.stringify(["Lead", "Teams", "People"]), card.join(" | "));
  const chips = await page.locator(".web-team-card .web-team-chip").allInnerTexts();
  check("its Teams are chips", JSON.stringify(chips) === JSON.stringify(["GTM Ops", "Sales Engineering"]), chips.join(" | "));
  const peopleLine = await text(page.locator(".web-team-card > div", { hasText: "People" }).locator("dd"));
  check("people across teams", /^\d+ across 4 teams$/.test(peopleLine), peopleLine);
  const titles = await page.locator(".web-team-section h2").allInnerTexts();
  check(
    "four sections, the last What changed this week",
    titles.map((t) => t.replace(/\s*\d+$/, "").trim()).join("|") === "Knowledge base|Projects|Meetings|What changed this week",
    titles.join(" | "),
  );
  const kbTeams = await page.locator(".web-team-section.is-knowledgeBase .web-team-row-cell:not(.is-badge)").allInnerTexts();
  check("roll-up rows name their team", kbTeams.some((t) => /Deal desk|GTM Ops|Sales Engineering/.test(t)), kbTeams.join(" | "));
  const trail = await page.locator(".web-crumb-trail li").allInnerTexts();
  check("the top bar trails Demo Workspace › Sales", JSON.stringify(trail) === JSON.stringify(["Demo Workspace", "Sales"]), trail.join(" | "));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "team-spaces-A-exec-home.png") });
  await openMenu(page);
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "team-spaces-A-exec-dropdown.png") });
  await page.keyboard.press("Escape");

  // Sales' All notes rolls up its teams' pages.
  await page.locator(".web-sections .web-side-nav-row", { hasText: "All notes" }).click();
  await page.waitForFunction(() => /pages?$/.test(document.querySelector(".web-list-heading .web-list-count")?.textContent ?? ""), null, { timeout: 15000 });
  const listLine = await text(page.locator(".web-list-heading .web-list-count"));
  check("Sales' All notes rolls up every page under it", listLine === `Sales · ${salesPages} pages`, `${listLine} vs ${salesPages}`);

  // ── Deal desk, opened from the fold ──────────────────────────────────────
  await openMenu(page);
  await menu.locator(".web-space-fold").click();
  await menu.locator(".web-space-row", { hasText: "Deal desk" }).click();
  await homeOf(page, "Deal desk");
  const partOf = await text(page.locator(".web-team-card > div", { hasText: "Part of" }).locator("dd"));
  check("Deal desk is part of GTM Ops, which is part of Sales", partOf === "GTM Ops which is part of Sales", partOf);
  const lead = await text(page.locator(".web-team-card > div", { hasText: "Lead" }).locator("dd"));
  check("its lead comes from the directory", lead.endsWith("Amara Okafor"), lead);
  const dealTrail = await page.locator(".web-crumb-trail li").allInnerTexts();
  check("the trail is Sales › GTM Ops › Deal desk", JSON.stringify(dealTrail) === JSON.stringify(["Sales", "GTM Ops", "Deal desk"]), dealTrail.join(" | "));
  const fourth = await text(page.locator(".web-team-section").nth(3).locator("h2"));
  check("one team's fourth section is Working pages", /^Working pages/.test(fourth), fourth);
  await page.locator(".web-team-card .web-team-chip", { hasText: "GTM Ops" }).click();
  await homeOf(page, "GTM Ops");
  check("the Part of chip opens GTM Ops' space", (await text(page.locator(".web-vault-label"))) === "GTM Ops");
  await page.locator(".web-crumb-trail button", { hasText: "Sales" }).click();
  await homeOf(page, "Sales");
  check("a trail crumb opens that space", (await text(page.locator(".web-vault-label"))) === "Sales");

  // A row opens its page.
  const changedTotal = async () => Number((await page.locator(".web-team-section.is-changed .web-team-total").innerText()).trim());
  const before = await changedTotal();
  await page.locator(".web-team-section.is-knowledgeBase .web-team-row").first().click();
  await page.waitForURL(/\/n\//, { timeout: 20000 });
  check("a row opens its page", true);
  // New note lands in Sales' own folder, and Home shows it when it is opened again.
  await page.locator(".web-side-top button[aria-label='New']").click();
  await page.getByRole("menuitem", { name: "Page", exact: true }).click();
  await page.waitForFunction(() => /Untitled/.test(document.querySelector(".web-crumb")?.textContent ?? ""), null, { timeout: 20000 });
  const made = await one(
    `SELECT rel_path FROM notes WHERE vault_id = $1 AND rel_path ILIKE '%Untitled%' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [vault.id],
  );
  check("New note lands in the team's own folder", /^Sales\/Untitled( \d+)?\.md$/.test(made?.rel_path ?? ""), made?.rel_path);
  await page.locator(".web-sections .web-side-nav-row", { hasText: "Home" }).first().click();
  await homeOf(page, "Sales");
  await page.waitForFunction(
    (n) => Number(document.querySelector(".web-team-section.is-changed .web-team-total")?.textContent ?? "0") > n,
    before,
    { timeout: 15000 },
  );
  check("Home is re-read when it is opened again", (await changedTotal()) > before, `${before} -> ${await changedTotal()}`);

  // ── A member of Deal desk (picked A, 1 of 2) ─────────────────────────────
  const mctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const mp = await signIn(mctx, MEMBER);
  checkLayoutOnScreenshots(mp, problems, "member ");
  await mp.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await mp.locator(".web-vault-sub").waitFor({ timeout: 20000 });
  await openMenu(mp);
  const mmenu = mp.locator(".web-space-menu");
  await mp.waitForFunction(() => document.querySelectorAll(".web-space-row").length >= 2, null, { timeout: 15000 });
  const mgroups = (await mmenu.locator(".web-menu-group").allInnerTexts()).map((g) => g.toLowerCase());
  check("a member sees Teams above yours, no Teams under you", mgroups.includes("teams above yours") && !mgroups.includes("teams under you"), mgroups.join(" | "));
  const above = await mmenu.locator(".web-space-row-label").allInnerTexts();
  check("…nearest first: GTM Ops, then Sales", JSON.stringify(above) === JSON.stringify(["GTM Ops", "Sales"]), above.join(" | "));
  await mmenu.locator(".web-space-card", { hasText: "Deal desk" }).click();
  await homeOf(mp, "Deal desk");
  check("the switcher says Your team", /^Your team · \d+ people$/.test(await text(mp.locator(".web-vault-sub"))));
  const faces = await mp.locator(".web-team-card .web-team-face").count();
  check("a member sees faces of their team", faces >= 2, String(faces));
  await mp.waitForTimeout(300);
  await mp.screenshot({ path: join(SHOTS, "team-spaces-A-member-home.png") });
  await openMenu(mp);
  await mp.waitForTimeout(200);
  await mp.screenshot({ path: join(SHOTS, "team-spaces-A-member-dropdown.png") });
  await mctx.close();

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light" });
  const ph = await signIn(phone, OWNER);
  checkLayoutOnScreenshots(ph, problems, "phone ");
  await ph.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await ph.locator(".web-sheet-open").first().click();
  await openMenu(ph);
  check("phone: no horizontal scroll with the menu open", await noOverflow(ph));
  await ph.screenshot({ path: join(SHOTS, "team-spaces-phone-menu.png") });
  await ph.locator(".web-space-menu .web-space-card", { hasText: "Sales" }).click();
  await homeOf(ph, "Sales");
  const cols = await ph.evaluate(() => getComputedStyle(document.querySelector(".web-team-grid")).gridTemplateColumns.split(" ").length);
  check("phone: the home is one column", cols === 1, String(cols));
  check("phone: no horizontal scroll on the home", await noOverflow(ph));
  await ph.screenshot({ path: join(SHOTS, "team-spaces-phone-home.png"), fullPage: true });
  await phone.close();

  // Dark mode, for the badges.
  const dark = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: "dark" });
  const dp = await signIn(dark, MEMBER);
  await dp.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await dp.locator(".web-vault-sub").waitFor({ timeout: 20000 });
  await openMenu(dp);
  await dp.locator(".web-space-menu .web-space-card", { hasText: "Deal desk" }).click();
  await homeOf(dp, "Deal desk");
  await dp.screenshot({ path: join(SHOTS, "team-spaces-member-home-dark.png") });
  await dark.close();

  // ── An admin fixes a team in Settings › Groups (picked fix option A) ─────
  const desk = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'Deal desk' AND deleted_at IS NULL`, [org.id]);
  const ops = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'GTM Ops' AND deleted_at IS NULL`, [org.id]);
  const salesTeam = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'Sales' AND deleted_at IS NULL`, [org.id]);
  const other = await one(
    `SELECT u.id, u.name FROM group_members gm JOIN "user" u ON u.id = gm.user_id
      WHERE gm.group_id = $1 AND u.name <> 'Amara Okafor' ORDER BY u.name LIMIT 1`,
    [desk.id],
  );
  const fixCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const fx = await signIn(fixCtx, OWNER);
  checkLayoutOnScreenshots(fx, problems, "fix ");
  await fx.goto(`${ORIGIN}/v/demo-vault/settings/groups/${desk.id}`, { waitUntil: "load" });
  await fx.locator("#group-part-of").waitFor({ timeout: 20000 });
  const partRow = fx.locator(".web-groups-place dd").nth(0);
  const leadRow = fx.locator(".web-groups-place dd").nth(1);
  check("Part of is filled from the directory", (await fx.locator("#group-part-of").inputValue()) === ops.id);
  check("Part of says it comes from the directory", (await text(partRow.locator(".web-groups-place-note"))) === "From your directory");
  check("Lead is the directory's", (await fx.locator("#group-lead option:checked").innerText()) === "Amara Okafor");
  const reread = fx.waitForResponse((r) => /\/api\/orgs\/[^/]+\/team-spaces$/.test(new URL(r.url()).pathname), { timeout: 10000 }).then(
    () => true,
    () => false,
  );
  await fx.locator("#group-lead").selectOption(other.id);
  await leadRow.locator(".web-groups-fixed").waitFor({ timeout: 10000 });
  check("a saved fix re-reads the space switcher's team tree", await reread);
  check("a changed lead says Fixed by an admin", (await text(leadRow.locator(".web-groups-fixed"))) === "Fixed by an admin");
  const back = await text(leadRow.locator(".web-admin-link"));
  check("with the way back to the directory", back === "Use directory (Amara Okafor)", back);
  const fixedRow = await one(`SELECT lead_override, lead_user_id FROM groups WHERE id = $1`, [desk.id]);
  check("the fix is stored", fixedRow.lead_override === true && fixedRow.lead_user_id === other.id, JSON.stringify(fixedRow));
  // Part of still comes from the directory, now through the new lead's manager.
  check("Part of follows the new lead, still from the directory", (await text(partRow.locator(".web-groups-place-note"))) === "From your directory");
  await fx.screenshot({ path: join(SHOTS, "team-tree-fix-A-pickers.png") });
  await leadRow.locator(".web-admin-link").click();
  await leadRow.locator(".web-groups-fixed").waitFor({ state: "detached", timeout: 10000 });
  check("Use directory hands it back", (await fx.locator("#group-lead option:checked").innerText()) === "Amara Okafor");
  check("…and Part of is GTM Ops again", (await fx.locator("#group-part-of").inputValue()) === ops.id);
  const backRow = await one(`SELECT lead_override FROM groups WHERE id = $1`, [desk.id]);
  check("the fix is cleared", backRow.lead_override === false, JSON.stringify(backRow));
  // A loop is refused in plain words and the picker keeps its answer.
  await fx.goto(`${ORIGIN}/v/demo-vault/settings/groups/${ops.id}`, { waitUntil: "load" });
  await fx.locator("#group-part-of").waitFor({ timeout: 20000 });
  await fx.locator("#group-part-of").selectOption(desk.id);
  const loopMsg = await text(fx.locator(".web-groups-place [role=alert]"));
  check("a loop is refused in plain words", loopMsg === "Deal desk is already inside GTM Ops, so it can't be the team GTM Ops is part of.", loopMsg);
  check("the picker keeps the stored answer", (await fx.locator("#group-part-of").inputValue()) === salesTeam.id);
  const opsRow = await one(`SELECT parent_override FROM groups WHERE id = $1`, [ops.id]);
  check("nothing is stored for a refused loop", opsRow.parent_override === false, JSON.stringify(opsRow));
  // A save that answers after the admin opened another team does not touch that team's pickers.
  await fx.route("**/placement", async (route) => {
    if (route.request().method() === "PUT") await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await fx.locator("#group-part-of").selectOption(desk.id);
  await fx.locator(".web-admin-list-item", { hasText: "Sales Engineering" }).click();
  await fx.waitForTimeout(2500);
  check("a late answer leaves the newly opened team's pickers", (await fx.locator("#group-part-of").count()) === 1);
  check("…and puts no error under them", (await fx.locator(".web-groups-place [role=alert]").count()) === 0);
  await fx.unroute("**/placement");
  await fixCtx.close();
  // Phone width: the pickers stack and nothing scrolls sideways.
  const fixPhone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light" });
  const fp = await signIn(fixPhone, OWNER);
  checkLayoutOnScreenshots(fp, problems, "fix phone ");
  await fp.goto(`${ORIGIN}/v/demo-vault/settings/groups/${desk.id}`, { waitUntil: "load" });
  await fp.locator("#group-part-of").waitFor({ timeout: 20000 });
  check("phone: no horizontal scroll on the pickers", await noOverflow(fp));
  await fp.screenshot({ path: join(SHOTS, "team-tree-fix-A-phone.png"), fullPage: true });
  await fixPhone.close();

  if (problems.length) {
    console.error(problems.join("\n"));
    exitCode = 1;
  } else {
    console.log(`\nall team-space checks passed; screenshots in ${SHOTS}`);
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
