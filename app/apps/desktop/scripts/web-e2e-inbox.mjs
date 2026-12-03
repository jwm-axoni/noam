// Browser run for the Inbox (picked option A "one Inbox with To sort and To
// approve chips"; mockup and parity list in docs/design/inbox/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-inbox.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    leaves the owner three new pages with no type (one their own with a date,
//    two dropped in by their agents) beside their My notes pages, and two
//    policies a teammate sent for approval. Skip the seed with
//    WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the sidebar's Inbox number is what is waiting to be approved, never the
//      pages to sort;
//    - the Inbox is the middle list: its name and count, three soft chips (All,
//      To sort, To approve) and nothing else in its header;
//    - a page to sort says what it looks like ("Looks like a Meeting") with
//      Change and File it; an agent's page names the agent; a page with no
//      suggestion says "No type yet" with Choose type;
//    - a page opened from the Inbox opens beside it, and the Inbox stays;
//    - File it writes the type into the page and the row leaves; Change files
//      it under another type in one step; "Leave it without a type" takes it out
//      of this person's list and changes no page;
//    - a page sent for approval says who sent it and "Waiting on you", with
//      Open and Approve and publish, which asks once and then publishes;
//    - a page that is only out of date keeps Snooze and Still accurate;
//    - choosing a list puts that list back; dark mode; the slim bar; 1280 px;
//      390 px (the Inbox takes the screen, a page covers it).
//    Then as another member: none of the owner's pages are in their To sort.
//    In Graphite: the Serenity theme draws the quiet column instead (web-e2e-list-serenity.mjs).
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-inbox).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4441).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_inbox";
const PORT = Number(process.env.WEB_E2E_PORT || 4441);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-inbox");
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
let expectRefusal = false;
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !expectRefusal) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${esc(name)}$`) }) });
const inbox = (page) => page.locator(".web-inbox-col");
const rows = (page) => inbox(page).locator(".web-inbox-row");
const row = (page, name) => rows(page).filter({ has: page.locator(".web-inbox-name", { hasText: new RegExp(`^${esc(name)}$`) }) });
const names = async (page) => (await inbox(page).locator(".web-inbox-name").allInnerTexts()).map((t) => t.trim());
const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ").trim();
const chip = (page, label) => inbox(page).locator(".web-review-chip").filter({ hasText: new RegExp(`^\\s*${esc(label)}\\b`) });
const chips = async (page) => (await inbox(page).locator(".web-review-chip").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
const badge = async (page) => parseInt(await sideRow(page, "Inbox").locator(".web-sec-count").first().evaluate((el) => el.textContent ?? ""), 10);
const noOverflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const api = (page, path, init) =>
  page.evaluate(
    async ([p, i]) => {
      const res = await fetch(p, { credentials: "include", ...(i ?? {}) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [path, init ?? null],
  );
const stemOf = (relPath) => relPath.split("/").pop().replace(/\.md$/, "");
async function waitChips(page, want) {
  await page.waitForFunction(
    (w) => [...document.querySelectorAll(".web-inbox-col .web-review-chip")].map((c) => c.textContent.replace(/\s+/g, " ").trim()).join(" | ") === w,
    want,
    { timeout: 15000 },
  );
}
async function openInbox(page) {
  await sideRow(page, "Inbox").click();
  await page.waitForURL(/\/review$/, { timeout: 15000 });
  await rows(page).first().waitFor({ timeout: 20000 });
}

const CALL = "Call notes - Northwind renewal";
const VANTOR = "Competitor teardown - Vantor";
const DIGEST = "Weekly digest W48";
const EXPENSE = "Expense reimbursement";
const AI = "Acceptable use of AI tools";

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER]);
  const docOf = async (name) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND rel_path LIKE $2`, [vault.id, `%/${name}.md`]))?.id;
  const textOf = async (name) =>
    (await one(`SELECT ni.content FROM notes n JOIN note_index ni ON ni.doc_id = n.id WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.rel_path LIKE $2`, [vault.id, `%/${name}.md`]))?.content ?? "";
  const untilText = async (name, re) => {
    let t = "";
    for (let i = 0; i < 60 && !re.test(t); i++) {
      await new Promise((r) => setTimeout(r, 250));
      t = await textOf(name);
    }
    return t;
  };

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  // This run proves option A's look (soft chips, the strips and their words, buttons always shown),
  // which every colour theme draws except Serenity: its quiet column (PR 3b) is proven, with the same
  // actions (File it, Change, Leave, Approve and publish, Snooze, Still accurate), by
  // web-e2e-list-serenity.mjs. So every window here starts in Graphite.
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const ctx = await newContext(options);
    await ctx.addInitScript(() => localStorage.setItem("noam-theme-preset", "graphite"));
    return ctx;
  };
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── What the server says is waiting ───────────────────────────────────────
  await sideRow(page, "Inbox").waitFor({ timeout: 20000 });
  const sort = (await api(page, `/api/vaults/${vault.id}/to-sort`)).body;
  const sortNames = sort.items.map((i) => stemOf(i.relPath));
  check("To sort holds the owner's new pages with no type, newest first", sortNames.slice(0, 3).join(" | ") === [CALL, VANTOR, DIGEST].join(" | "), sortNames.join(" | "));
  check("…and none of the workspace's older pages", sort.total === sortNames.length && sort.total < 12 && !sort.truncated, String(sort.total));
  const byName = Object.fromEntries(sort.items.map((i) => [stemOf(i.relPath), i]));
  check(
    "a page with a date looks like a Meeting; an agent's page tagged doc looks like a doc",
    byName[CALL].suggestion?.type === "Meeting" && byName[CALL].by.kind === "you" && byName[VANTOR].suggestion?.type === "doc" && byName[VANTOR].by.name === "Sales researcher" && byName[DIGEST].by.name === "Docs steward",
    JSON.stringify([byName[CALL].suggestion, byName[VANTOR].suggestion, byName[VANTOR].by]),
  );
  const feed = (await api(page, `/api/orgs/${org.id}/needs-review`)).body;
  const waiting = feed.items.filter((i) => i.request);
  check(
    "two policies wait on the owner's approval, each with who sent it",
    waiting.length === 2 && waiting.every((i) => i.canApprove === true && i.request?.by) && waiting.map((i) => stemOf(i.relPath)).sort().join(" | ") === [AI, EXPENSE].join(" | "),
    JSON.stringify(waiting.map((i) => [i.relPath, i.canApprove, i.request])),
  );
  const ALL = sort.total + feed.counts.total;
  await page.waitForFunction((n) => parseInt(document.querySelector(".web-sections .web-side-nav-row .web-sec-count")?.textContent ?? "", 10) === n, feed.counts.total, { timeout: 15000 });
  check("the sidebar's Inbox number is the To approve count, not the pages to sort", sort.total > 0 && (await badge(page)) === feed.counts.total, `${await badge(page)} vs ${feed.counts.total} to approve (${sort.total} to sort)`);

  // ── The Inbox is the middle list ──────────────────────────────────────────
  await openInbox(page);
  await waitChips(page, `All ${ALL} | To sort ${sort.total} | To approve ${feed.counts.total}`);
  const headText = await text(inbox(page).locator(".web-list-head"));
  check("its header is its name and count", headText === `Inbox ${ALL}`, headText);
  const headButtons = await inbox(page).locator(".web-list-head button").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().width > 0).length);
  check("…with no buttons on it", headButtons === 0, String(headButtons));
  const chipLook = await chip(page, "All").evaluate((el) => {
    const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g).map(Number);
    return { pressed: el.getAttribute("aria-pressed"), alpha: m.length > 3 ? m[3] : 1 };
  });
  check("the chosen chip is a soft tint, never a solid block", chipLook.pressed === "true" && chipLook.alpha > 0 && chipLook.alpha < 0.4, JSON.stringify(chipLook));
  check("the sidebar's Inbox row is the open one", (await sideRow(page, "Inbox").getAttribute("aria-current")) === "page" || /is-active/.test((await sideRow(page, "Inbox").getAttribute("class")) ?? ""));
  check("nothing is opened yet: the page column says so", /Pick a page on the left/.test(await text(page.locator(".web-inbox-main"))));
  const allNames = await names(page);
  check("All is both lists, newest first", allNames.length === ALL && allNames[0] === CALL && allNames.indexOf(EXPENSE) < allNames.indexOf(AI), allNames.join(" | "));

  // ── A page to sort ────────────────────────────────────────────────────────
  const callRow = row(page, CALL);
  const callText = await text(callRow);
  check("a page to sort says what it looks like, with Change and File it", /Rollout timeline/.test(callText) && /You/.test(callText) && /Looks like a Meeting/.test(callText) && /Change/.test(callText) && /File it/.test(callText), callText);
  const vantorText = await text(row(page, VANTOR));
  check("an agent's page names the agent", /Sales researcher via MCP/.test(vantorText) && /Looks like a Doc/.test(vantorText), vantorText);
  const fileBtn = await callRow.getByRole("button", { name: "File it" }).evaluate((el) => {
    // rgb(…) is 0 to 255 a channel, color(srgb …) is 0 to 1.
    const bg = getComputedStyle(el).backgroundColor;
    const m = bg.match(/[\d.]+/g).map(Number);
    return (m[0] + m[1] + m[2]) * (bg.startsWith("color(") ? 255 : 1);
  });
  check("File it is the soft button, not solid black", fileBtn > 450, String(fileBtn));
  const oneLine = await rows(page).evaluateAll((els) =>
    els.every((el) => {
      const s = el.querySelector(".web-inbox-strip");
      const a = s.querySelector(".web-inbox-strip-actions").getBoundingClientRect();
      const t = s.querySelector(".web-inbox-strip-text").getBoundingClientRect();
      return Math.abs(a.top + a.height / 2 - (t.top + t.height / 2)) < 6 && a.right <= s.getBoundingClientRect().right;
    }),
  );
  check("every strip keeps its words and its buttons on one line", oneLine);

  // ── A page opens beside the Inbox ─────────────────────────────────────────
  await row(page, EXPENSE).locator(".web-inbox-open").click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.locator(".cm-content, .web-kb-read, .web-read").first().waitFor({ timeout: 20000 });
  await rows(page).first().waitFor({ timeout: 15000 });
  check("the Inbox stays beside the page it opened, its row marked", (await row(page, EXPENSE).getAttribute("class")).includes("is-selected") && (await names(page)).length === ALL);
  check("…and the sidebar still says Inbox", /is-active/.test((await sideRow(page, "Inbox").getAttribute("class")) ?? "") || (await sideRow(page, "Inbox").getAttribute("aria-current")) === "page");
  const expText = await text(row(page, EXPENSE));
  check("a page sent for approval says who sent it and waits on you", /Priya Nair sent this for approval/.test(expText) && /Waiting on you/.test(expText) && /Open/.test(expText) && /Approve and publish/.test(expText), expText);
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(SHOTS, "inbox-1-all-1440.png") });

  // ── The chips ─────────────────────────────────────────────────────────────
  await chip(page, "To sort").click();
  await page.waitForFunction((n) => document.querySelectorAll(".web-inbox-col .web-inbox-row").length === n, sort.total, { timeout: 5000 });
  check("To sort shows only pages to sort", (await rows(page).evaluateAll((els) => els.every((e) => e.dataset.kind === "sort"))) && (await names(page)).join(" | ") === sortNames.join(" | "));
  const noType = rows(page).filter({ hasText: "No type yet" });
  check("a page with nothing to go on says so, with Choose type", (await noType.count()) >= 1 && /Choose type/.test(await text(noType.first())) && !/File it/.test(await text(noType.first())));
  await callRow.getByRole("button", { name: /^Change the type/ }).click();
  const menu = inbox(page).getByRole("menu");
  await menu.waitFor({ timeout: 5000 });
  const menuItems = (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim());
  check("Change lists the types, the suggested one first, then a way to leave it", menuItems[0] === "Meeting" && menuItems.includes("Policy") && menuItems.at(-1) === "Leave it without a type", menuItems.join(" | "));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "inbox-2-change-menu-1440.png") });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 5000 });

  await chip(page, "To approve").click();
  await page.waitForFunction((n) => document.querySelectorAll(".web-inbox-col .web-inbox-row").length === n, feed.counts.total, { timeout: 5000 });
  const approveNames = await names(page);
  check("To approve leads with what waits on you", approveNames.slice(0, 2).sort().join(" | ") === [AI, EXPENSE].join(" | "), approveNames.join(" | "));
  const checkRow = rows(page).filter({ has: page.locator("[data-strip='check']") }).first();
  const checkText = await text(checkRow);
  check("a page that is only out of date keeps Snooze and Still accurate", /Snooze/.test(checkText) && /Still accurate/.test(checkText) && /(Overdue|Stale|Not approved|Due)/.test(checkText), checkText);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "inbox-3-to-approve-1440.png") });

  // ── File it ───────────────────────────────────────────────────────────────
  await chip(page, "To sort").click();
  await callRow.getByRole("button", { name: "File it" }).click();
  await callRow.waitFor({ state: "detached", timeout: 15000 });
  await waitChips(page, `All ${ALL - 1} | To sort ${sort.total - 1} | To approve ${feed.counts.total}`);
  const filed = await untilText(CALL, /^type: Meeting$/m);
  check("File it writes the type into the page and nothing else changes", /^---\ntype: Meeting\ndate: \d{4}-\d\d-\d\d\n---\nRollout timeline/.test(filed) || /^---\ndate: \d{4}-\d\d-\d\d\ntype: Meeting\n---\nRollout timeline/.test(filed), filed.slice(0, 120).replace(/\n/g, "⏎"));
  check("…and the sidebar's number does not move for a filed page", (await badge(page)) === feed.counts.total, String(await badge(page)));
  // The page waits out the few seconds the index takes; it must not come back.
  await page.waitForTimeout(4500);
  check("the filed page does not come back", (await row(page, CALL).count()) === 0 && (await names(page)).length === sort.total - 1);
  const meetings = (await api(page, `/api/vaults/${vault.id}/notes-list?type=Meeting&limit=200`)).body.items.map((i) => stemOf(i.relPath));
  check("it is in the Meetings list now", meetings.includes(CALL));

  // ── Change: another type, in one step ─────────────────────────────────────
  await row(page, VANTOR).getByRole("button", { name: /^Change the type/ }).click();
  await inbox(page).getByRole("menuitem", { name: "Policy", exact: true }).click();
  await row(page, VANTOR).waitFor({ state: "detached", timeout: 15000 });
  const changed = await untilText(VANTOR, /^type: policy$/m);
  check("Change files it under the picked type, as pages write it", /^type: policy$/m.test(changed) && /^tags: \[doc, competitors\]$/m.test(changed), changed.slice(0, 120).replace(/\n/g, "⏎"));

  // ── Leave it without a type ───────────────────────────────────────────────
  const leaveName = (await names(page)).find((n) => n !== DIGEST);
  const leaveBefore = await textOf(leaveName);
  await row(page, leaveName).getByRole("button", { name: /^Choose a type/ }).click();
  await inbox(page).getByRole("menuitem", { name: "Leave it without a type" }).click();
  await row(page, leaveName).waitFor({ state: "detached", timeout: 15000 });
  const dismissed = await one(`SELECT count(*)::int AS n FROM inbox_dismissals WHERE user_id = $1 AND doc_id = $2`, [owner.id, await docOf(leaveName)]);
  check("leaving a page takes it out of this person's list and changes no page", dismissed.n === 1 && (await textOf(leaveName)) === leaveBefore);
  await waitChips(page, `All ${ALL - 3} | To sort ${sort.total - 3} | To approve ${feed.counts.total}`);

  // ── Approve and publish ───────────────────────────────────────────────────
  await chip(page, "To approve").click();
  const aiRow = row(page, AI);
  await aiRow.getByRole("button", { name: "Approve and publish" }).click();
  const confirmText = await text(aiRow.locator("[data-strip='confirm']"));
  check("Approve and publish asks once", /Publish this version\?/.test(confirmText) && /Cancel/.test(confirmText) && /Publish/.test(confirmText), confirmText);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "inbox-4-confirm-1440.png") });
  await aiRow.getByRole("button", { name: "Cancel" }).click();
  check("Cancel publishes nothing", (await aiRow.locator("[data-strip='waiting']").count()) === 1 && (await one(`SELECT count(*)::int AS n FROM note_approvals WHERE doc_id = $1`, [await docOf(AI)])).n === 0);
  await aiRow.getByRole("button", { name: "Approve and publish" }).click();
  await aiRow.getByRole("button", { name: "Publish", exact: true }).click();
  await aiRow.waitFor({ state: "detached", timeout: 15000 });
  const approval = await one(
    `SELECT a.revision, encode(sha256(convert_to(ni.content, 'UTF8')), 'hex') AS live, a.approved_by
       FROM note_approvals a JOIN note_index ni ON ni.doc_id = a.doc_id WHERE a.doc_id = $1 ORDER BY a.approved_at DESC LIMIT 1`,
    [await docOf(AI)],
  );
  check("Publish approves the page as it is now, as the owner", approval?.revision === approval?.live && approval?.approved_by === owner.id, JSON.stringify(approval));
  check("…and its request is over", (await one(`SELECT count(*)::int AS n FROM note_lifecycle WHERE doc_id = $1`, [await docOf(AI)])).n === 0);
  await waitChips(page, `All ${ALL - 4} | To sort ${sort.total - 3} | To approve ${feed.counts.total - 1}`);

  // ── Snooze ────────────────────────────────────────────────────────────────
  const snoozeName = (await text(checkRow.locator(".web-inbox-name")));
  await checkRow.getByRole("button", { name: /^Snooze / }).click();
  await inbox(page).getByRole("menuitem", { name: "Snooze 7 days" }).click();
  await row(page, snoozeName).waitFor({ state: "detached", timeout: 15000 });
  await waitChips(page, `All ${ALL - 5} | To sort ${sort.total - 3} | To approve ${feed.counts.total - 2}`);
  check("Snooze takes a page out of the list, and the sidebar's number follows", (await badge(page)) === feed.counts.total - 2, String(await badge(page)));

  // ── Dark mode, the slim bar, 1280 px ──────────────────────────────────────
  await chip(page, "All").click();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "inbox-5-dark-1440.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.keyboard.press("Control+\\");
  await page.locator("aside.web-sidebar.is-rail").waitFor({ timeout: 5000 });
  check("with the slim bar the Inbox keeps its column", (await inbox(page).evaluate((el) => Math.round(el.getBoundingClientRect().width))) === 380 && (await noOverflowX(page)));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "inbox-6-slim-bar-1440.png") });
  await page.keyboard.press("Control+\\");
  await page.locator("aside.web-sidebar:not(.is-rail)").waitFor({ timeout: 5000 });

  // ── Choosing a list puts the list back; the Inbox's close does too ────────
  await sideRow(page, "All notes").click();
  await page.locator(".web-list-col:not(.web-inbox-col)").waitFor({ timeout: 15000 });
  check("choosing a list replaces the Inbox with that list", (await inbox(page).count()) === 0 && /All notes/.test(await text(page.locator(".web-list-col .web-list-head"))));
  await openInbox(page);
  await row(page, EXPENSE).getByRole("button", { name: "Open", exact: true }).click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await inbox(page).getByRole("button", { name: "Close Inbox" }).click();
  await page.locator(".web-list-col:not(.web-inbox-col)").waitFor({ timeout: 15000 });
  check("closing the Inbox beside a page puts the list back", (await inbox(page).count()) === 0);

  const ctx1280 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p1280 = await signIn(ctx1280, OWNER);
  checkLayoutOnScreenshots(p1280, problems, "1280 ");
  await sideRow(p1280, "Inbox").waitFor({ timeout: 20000 });
  await openInbox(p1280);
  await p1280.waitForTimeout(400);
  await p1280.screenshot({ path: join(SHOTS, "inbox-7-empty-main-1280.png") });
  await row(p1280, EXPENSE).locator(".web-inbox-open").click();
  await p1280.waitForURL(/\/n\//, { timeout: 15000 });
  await p1280.locator(".cm-content, .web-kb-read, .web-read").first().waitFor({ timeout: 20000 });
  check("at 1280 px nothing runs past the window", await noOverflowX(p1280));
  await p1280.waitForTimeout(600);
  await p1280.screenshot({ path: join(SHOTS, "inbox-8-all-1280.png") });
  await ctx1280.close();

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await sideRow(phone, "Inbox").waitFor({ timeout: 15000 });
  await sideRow(phone, "Inbox").tap();
  await phone.waitForURL(/\/review$/, { timeout: 15000 });
  await rows(phone).first().waitFor({ timeout: 20000 });
  const phoneCol = await inbox(phone).evaluate((el) => Math.round(el.getBoundingClientRect().width));
  check("at 390 px the Inbox takes the screen", phoneCol === 390 && (await noOverflowX(phone)) && !(await phone.locator(".web-inbox-main").isVisible()), String(phoneCol));
  check("…with a way back to the sidebar", await inbox(phone).getByRole("button", { name: "Open sidebar" }).isVisible());
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: join(SHOTS, "inbox-9-all-390.png") });
  await row(phone, EXPENSE).locator(".web-inbox-open").tap();
  await phone.waitForURL(/\/n\//, { timeout: 15000 });
  await phone.locator(".cm-content, .web-kb-read, .web-read").first().waitFor({ timeout: 20000 });
  check("a page opened from it covers the Inbox", !(await inbox(phone).isVisible()));
  await phone.waitForTimeout(500);
  await phone.screenshot({ path: join(SHOTS, "inbox-10-page-390.png") });
  await phoneCtx.close();

  // ── Someone else: their own Inbox ─────────────────────────────────────────
  const member = await one(
    `SELECT u.email FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member' ORDER BY u.email LIMIT 1`,
    [org.id],
  );
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p2 = await signIn(ctx2, member.email);
  checkLayoutOnScreenshots(p2, problems, "member ");
  await sideRow(p2, "Inbox").waitFor({ timeout: 20000 });
  const theirs = (await api(p2, `/api/vaults/${vault.id}/to-sort`)).body;
  check("another member's To sort has none of the owner's pages", !theirs.items.some((i) => [DIGEST, CALL, VANTOR].includes(stemOf(i.relPath))), theirs.items.map((i) => i.relPath).join(" | "));
  await sideRow(p2, "Inbox").click();
  await p2.waitForURL(/\/review$/, { timeout: 15000 });
  await inbox(p2).locator(".web-review-chip").first().waitFor({ timeout: 15000 });
  await p2.waitForFunction(() => !/Loading/.test(document.querySelector(".web-inbox-col")?.textContent ?? ""), null, { timeout: 15000 });
  check("…and nothing of theirs offers Approve and publish unless it waits on them", (await inbox(p2).getByRole("button", { name: "Approve and publish" }).count()) === (await inbox(p2).locator("[data-strip='waiting']").count()));
  await p2.waitForTimeout(300);
  await p2.screenshot({ path: join(SHOTS, "inbox-11-member-1280.png") });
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
