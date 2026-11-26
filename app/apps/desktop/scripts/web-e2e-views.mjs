// Browser run for the list's Table and Board views (picked option A: a
// List · Table · Board switch in the middle list).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-views.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`), whose showcase carries
//    nine typed `project` notes in Engineering/Projects with status, owner and
//    due. The run then puts an org lock on "Benefits portal refresh", so the
//    board has a read-only card. Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - Types → Projects, then Table: the list widens over the note, the
//      columns are Name, Status, Owner, Team, Due, Verified and Updated, a
//      header click sorts, Filter narrows, Columns hides a column;
//    - Board: lanes Planned / In progress / Blocked / Done with counts; a card
//      dragged to another lane and a card moved with "]" both change that one
//      line of the page's Markdown on the server, and a lane a move empties
//      stays on the board; the locked card has a padlock, is not draggable and
//      does not move;
//    - a re-read right after a move (List and back) still shows the card where
//      it was dropped while the server's index catches up;
//    - "+ New" in the emptied lane makes a page that opens with `type` and that lane's
//      status in its frontmatter; back in the table that page's own row opens it
//      again;
//    - at 390 px the board is lane chips + one lane, a long-press (here the
//      context menu) opens "Move to…", and the move reaches the server; the
//      table scrolls inside itself, never the page.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-views).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4405).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_views";
const PORT = Number(process.env.WEB_E2E_PORT || 4405);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-views");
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

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/403/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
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
const row = (page, name) => page.locator(".web-sections .web-side-nav-row", { hasText: name });
const lane = (page, label) => page.locator(`.web-lane[aria-label^="${label},"]`);
const card = (page, title) => page.locator(".web-card", { hasText: title });
const laneTitles = async (page, label) => lane(page, label).locator(".web-card-title").allInnerTexts();

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const noteId = async (path) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, path])).id;
  const P = (name) => `Engineering/Projects/${name}.md`;
  const laptop = await noteId(P("New hire laptop kit"));
  const mobile = await noteId(P("Mobile app beta"));
  const benefits = await noteId(P("Benefits portal refresh"));
  const wiki = await noteId(P("Wiki migration"));
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES (gen_random_uuid()::text, $1, 'file', $2, 'org', $1, 'locked')
     ON CONFLICT DO NOTHING`,
    [org.id, benefits],
  );
  // The server's own copy of a page's text, as the index derives it from the CRDT.
  const serverText = async (docId) => (await one(`SELECT content FROM note_index WHERE doc_id = $1`, [docId]))?.content ?? "";
  async function waitForText(docId, re, ms = 15000) {
    const start = Date.now();
    let text = "";
    while (Date.now() - start < ms) {
      text = await serverText(docId);
      if (re.test(text)) return text;
      await new Promise((r) => setTimeout(r, 250));
    }
    return text;
  }
  const before = await serverText(laptop);
  check("seed: New hire laptop kit is Planned", /^status: Planned$/m.test(before));

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── Table ─────────────────────────────────────────────────────────────────
  await expand(page, "Types");
  await row(page, "Projects").click();
  await page.locator(".web-list-col h2", { hasText: "Projects" }).waitFor({ timeout: 15000 });
  await page.locator(".web-list-col .web-view-switch").getByRole("button", { name: "Table" }).click();
  await page.locator(".web-view-table tbody tr").first().waitFor({ timeout: 15000 });
  check("the table widens the list over the note", (await page.locator(".web-workspace.list-wide").count()) === 1 && !(await page.locator(".web-main").isVisible()));
  const heads = (await page.locator(".web-view-table thead th").allInnerTexts()).map((t) => t.replace(/[↑↓]/g, "").trim());
  check("the columns are the picked mockup's", JSON.stringify(heads) === JSON.stringify(["Name", "Status", "Owner", "Team", "Due", "Verified", "Updated"]), heads.join(" | "));
  const sub = (await page.locator(".web-view-sub").innerText()).trim();
  const rowCount = await page.locator(".web-view-table tbody tr").count();
  check("the subtitle counts the pages", sub === `${rowCount} pages · type: project` && rowCount >= 9, sub);
  const names = await page.locator(".web-view-table tbody .web-view-open").allInnerTexts();
  check("rows start sorted by name", JSON.stringify(names) === JSON.stringify([...names].sort((a, b) => a.localeCompare(b))), names.join(" | "));
  const statusCell = page.locator(".web-view-table tbody tr", { hasText: "Mobile app beta" }).locator(".web-view-pill");
  check("a status shows as a pill", (await statusCell.innerText()).trim() === "Blocked");
  const verified = (name) => page.locator(".web-view-table tbody tr", { hasText: name }).locator(".web-view-verified").innerText();
  check("an approved page reads Verified with its day", /^Verified · \w{3} \d+$/.test((await verified("Website redesign")).trim()));
  check("an overdue page reads Review overdue", (await verified("Single sign-on for all apps")).trim() === "Review overdue");
  check("the list's row is the highlighted one", (await row(page, "Projects").getAttribute("class")).includes("is-active") && !(await page.locator(".web-side-nav a", { hasText: "Home" }).getAttribute("class")).includes("is-active"));
  await page.screenshot({ path: join(SHOTS, "views-table-1280.png") });

  await page.locator(".web-view-th", { hasText: "Status" }).click();
  const byStatus = await page.locator(".web-view-table tbody tr td:nth-child(2)").allInnerTexts();
  check("a header click sorts by that column", byStatus[0].trim() === "Blocked", byStatus.join(" | "));
  await page.locator(".web-view-filter-btn").click();
  await page.getByLabel("Filter pages").fill("wiki");
  check("Filter narrows the rows", (await page.locator(".web-view-table tbody tr").count()) === 1);
  await page.getByLabel("Filter pages").fill("");
  await page.locator(".web-view-menu > .web-btn").click();
  await page.locator(".web-view-pop .web-view-check", { hasText: "Due" }).locator("input").uncheck();
  check("Columns hides a column", !(await page.locator(".web-view-table thead th").allInnerTexts()).some((t) => t.includes("Due")));
  await page.locator(".web-view-pop .web-view-check", { hasText: "Due" }).locator("input").check();
  await page.keyboard.press("Escape");
  await page.locator(".web-view-th", { hasText: "Name" }).click();

  // ── Board ─────────────────────────────────────────────────────────────────
  await page.locator(".web-list-col .web-view-switch").getByRole("button", { name: "Board" }).click();
  await page.locator(".web-lane").first().waitFor({ timeout: 10000 });
  const lanes = await page.locator(".web-lane .web-lane-head").allInnerTexts();
  const laneNames = lanes.map((t) => t.replace(/\d+\s*$/, "").trim());
  check("lanes read Planned, In progress, Blocked, Done", JSON.stringify(laneNames) === JSON.stringify(["Planned", "In progress", "Blocked", "Done"]), lanes.join(" | "));
  check("the subtitle says how it is grouped", (await page.locator(".web-view-sub").innerText()).includes("grouped by Status"));
  const locked = card(page, "Benefits portal refresh");
  check("a page the caller can't change is locked", (await locked.locator(".web-card-lock").count()) === 1 && (await locked.getAttribute("draggable")) !== "true");
  check("an overdue card says so", (await card(page, "Single sign-on for all apps").innerText()).includes("Overdue"));
  const addLane = page.locator(".web-lane-add .web-lane-new");
  const addBox = await addLane.boundingBox();
  check("four lanes and + Add a status fit at 1280", addBox && addBox.x + addBox.width <= 1280, JSON.stringify(addBox));
  await page.screenshot({ path: join(SHOTS, "views-board-1280.png") });

  await card(page, "New hire laptop kit").dragTo(lane(page, "In progress"));
  check("a dragged card lands in its new lane", (await laneTitles(page, "In progress")).some((t) => t.includes("New hire laptop kit")));
  // Straight to List and back (two re-reads), before the server's index has caught up: the move still shows.
  await page.locator(".web-list-col .web-view-switch").getByRole("button", { name: "List" }).click();
  await page.locator(".web-list-col .web-list-item").first().waitFor({ timeout: 10000 });
  await page.locator(".web-list-col .web-view-switch").getByRole("button", { name: "Board" }).click();
  await lane(page, "In progress").waitFor({ timeout: 10000 });
  check("a reload right after the move keeps the card in its new lane", (await laneTitles(page, "In progress")).some((t) => t.includes("New hire laptop kit")));
  const after = await waitForText(laptop, /^status: In progress$/m);
  check("the drag changed that one line on the server", after === before.replace("status: Planned", "status: In progress"), after.slice(0, 200));

  await card(page, "Mobile app beta").focus();
  await page.keyboard.press("]");
  check("] moves a card one lane right", (await laneTitles(page, "Done")).some((t) => t.includes("Mobile app beta")));
  check("the keyboard move reached the server", /^status: Done$/m.test(await waitForText(mobile, /^status: Done$/m)));
  check("the moved card keeps focus", await card(page, "Mobile app beta").evaluate((el) => el === document.activeElement));
  check("the lane it emptied stays, so the card can go back", (await lane(page, "Blocked").count()) === 1 && (await laneTitles(page, "Blocked")).length === 0);

  await locked.focus();
  await page.keyboard.press("[");
  await page.waitForTimeout(400);
  check("the locked card stays put", (await laneTitles(page, "Done")).some((t) => t.includes("Benefits portal refresh")));
  check("the locked page is unchanged", /^status: Done$/m.test(await serverText(benefits)));

  // "+ New" in a lane: a page that starts with the list's type and that lane.
  await lane(page, "Blocked").locator(".web-lane-new").click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  const newId = page.url().split("/n/")[1].split(/[?#]/)[0];
  check("the new page lands in the list's folder", (await one(`SELECT rel_path FROM notes WHERE id = $1`, [newId])).rel_path.startsWith("Engineering/Projects/"));
  check("the new page opens over the board", await page.locator(".web-main").waitFor({ state: "visible", timeout: 10000 }).then(() => true, () => false));
  const seeded = await waitForText(newId, /status: Blocked/, 20000);
  check("the new page starts with type and the lane's status", seeded.startsWith("---\ntype: project\nstatus: Blocked\n---\n"), JSON.stringify(seeded.slice(0, 80)));
  await page.screenshot({ path: join(SHOTS, "views-new-page-1280.png") });
  // The open page's own row, from the table: it shows again.
  await page.locator(".web-list-col .web-view-switch").getByRole("button", { name: "Table" }).click();
  await page.locator(".web-view-table tbody tr").first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(300);
  check("a table hides the open page", !(await page.locator(".web-main").isVisible()));
  await page.locator(".web-view-table tbody tr.is-selected .web-view-open").click();
  check("clicking the open page's own row shows it", await page.locator(".web-main").waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false));
  // Closed with × beside the open page, then chosen again: it comes back as the table it was.
  await page.locator(".web-list-col").getByRole("button", { name: "Close Projects" }).click();
  await page.locator(".web-list-col").waitFor({ state: "detached", timeout: 5000 });
  await row(page, "Projects").click();
  check("a list chosen again opens wide in its remembered view", await page.locator(".web-view-table").waitFor({ timeout: 10000 }).then(() => true, () => false));
  await page.locator(".web-side-nav a", { hasText: "Home" }).click();
  check(
    "Home folds the wide list back and shows the page under it",
    await page.locator(".web-main").waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false) &&
      (await page.locator(".web-workspace.list-wide").count()) === 0,
  );

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "phone ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error" && !/403/.test(msg.text())) problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await p2.getByRole("button", { name: "Open sidebar" }).first().click();
  await expand(p2, "Types");
  await row(p2, "Projects").click();
  await p2.locator(".web-list-col h2", { hasText: "Projects" }).waitFor({ timeout: 15000 });
  await p2.locator(".web-list-col .web-view-switch").getByRole("button", { name: "Board" }).click();
  await p2.locator(".web-board-chips").waitFor({ timeout: 10000 });
  const chips = await p2.locator(".web-board-chips [role=tab]").allInnerTexts();
  check("phone: lanes are chips", chips.length === 4, chips.join(" | "));
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "views-board-390.png") });
  check("phone: no horizontal scroll on the board", await noOverflow(p2));
  await p2.locator(".web-board-chips [role=tab]", { hasText: "Planned" }).click();
  await card(p2, "Wiki migration").waitFor({ timeout: 5000 }).catch(() => {});
  if (!(await card(p2, "Wiki migration").count())) await p2.locator(".web-board-chips [role=tab]", { hasText: "In progress" }).click();
  await card(p2, "Wiki migration").click({ button: "right" });
  const sheet = p2.getByRole("dialog", { name: "Move to" });
  await sheet.waitFor({ timeout: 5000 });
  await p2.screenshot({ path: join(SHOTS, "views-move-sheet-390.png") });
  await sheet.locator(".web-move-option", { hasText: "Done" }).click();
  check("phone: Move to… reaches the server", /^status: Done$/m.test(await waitForText(wiki, /^status: Done$/m)));

  await p2.locator(".web-list-col .web-view-switch").getByRole("button", { name: "Table" }).click();
  await p2.locator(".web-view-table tbody tr").first().waitFor({ timeout: 10000 });
  await p2.screenshot({ path: join(SHOTS, "views-table-390.png") });
  check("phone: the table scrolls inside itself, not the page", await noOverflow(p2));
  await phone.close();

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
