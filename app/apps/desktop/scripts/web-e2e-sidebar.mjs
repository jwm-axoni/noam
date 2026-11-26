// Browser run for the sectioned sidebar (picked layout A, three columns).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-sidebar.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts`, then `scripts/web-e2e-sidebar-seed.ts`
//    (frontmatter types, a group the owner is in, a department they are not,
//    two factories).
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner: Inbox and All notes rows with
//    counts; Factories, Types and Folders start collapsed and remember
//    a click across a reload; a type and a team each open the middle list
//    with the server's total, pills and team tags; a row opens its note with
//    the list kept; the chosen list survives a reload; closing it gives the
//    note the space back. Dark mode and 390 px render without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-sidebar).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4360).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_sidebar";
const PORT = Number(process.env.WEB_E2E_PORT || 4360);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-sidebar");
const WEB_APP_DIR = join(desktopDir, "dist-web");

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

const migrate = spawnSync("pnpm", ["exec", "tsx", "src/db/migrate.ts"], { cwd: serverDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8" });
if (migrate.status !== 0) {
  console.error(migrate.stdout, migrate.stderr);
  process.exit(1);
}
const seedRun = spawnSync("pnpm", ["exec", "tsx", "scripts/web-e2e-review-seed.ts"], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL },
  encoding: "utf8",
});
if (seedRun.status !== 0) {
  console.error(seedRun.stdout, seedRun.stderr);
  process.exit(1);
}
const seed = JSON.parse(seedRun.stdout.trim().split("\n").pop());
const byTitle = Object.fromEntries(seed.notes.map((n) => [n.title, n]));
const extraRun = spawnSync("pnpm", ["exec", "tsx", "scripts/web-e2e-sidebar-seed.ts", JSON.stringify(seed)], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL },
  encoding: "utf8",
});
if (extraRun.status !== 0) {
  console.error(extraRun.stdout, extraRun.stderr);
  process.exit(1);
}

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

const sec = (page, name) => page.locator(".web-sec-head", { hasText: name });
async function expand(page, name) {
  const h = sec(page, name);
  if ((await h.getAttribute("aria-expanded")) !== "true") await h.click();
}
const row = (page, name) => page.locator(".web-sections .web-side-nav-row", { hasText: name });
const listTitles = (page) => page.locator(".web-list-col .web-list-title").allInnerTexts();

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  // A Home nobody has set up still greets people (and offers the owner the setup).
  await page.locator(".web-home-banner h1", { hasText: "Welcome to Sample Org" }).waitFor({ timeout: 15000 });
  check("an unconfigured Home still shows a welcome banner", true);
  check("…with Set up Home for the owner", (await page.locator(".web-home-banner .web-home-edit-btn", { hasText: "Set up Home" }).count()) === 1);

  // ── Rows and sections ─────────────────────────────────────────────────────
  await row(page, "Inbox").locator(".web-sec-count").waitFor({ timeout: 15000 });
  check("Inbox shows the Needs review count", /^6/.test((await row(page, "Inbox").locator(".web-sec-count").innerText()).trim()));
  await row(page, "All notes").locator(".web-sec-count").waitFor({ timeout: 15000 });
  check("All notes shows the readable total", (await row(page, "All notes").locator(".web-sec-count").innerText()).trim() === String(seed.notes.length), `${seed.notes.length} notes`);
  await sec(page, "Automations").waitFor({ timeout: 15000 });
  const heads = await page.locator(".web-sec-head").allInnerTexts();
  check("sections are drawn in the mockup's order", heads.map((h) => h.trim().toLowerCase()).join(",") === "automations,types,folders", heads.join(","));
  const expanded = await page.locator(".web-sec-head").evaluateAll((els) => els.map((e) => e.getAttribute("aria-expanded")));
  check("every section starts collapsed", expanded.every((v) => v === "false"), expanded.join(","));
  await page.screenshot({ path: join(SHOTS, "sidebar-collapsed.png") });

  await expand(page, "Types");
  await row(page, "Policies").waitFor({ timeout: 10000 });
  check("Types lists Policies with its count", (await row(page, "Policies").innerText()).includes("4"));
  check("Types lists Runbooks with its count", (await row(page, "Runbooks").innerText()).includes("2"));

  // Teams moved into the space switcher (picked spaces B1): only the teams I'm IN are spaces.
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.locator(".web-space-menu .web-space-card").first().waitFor({ timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll(".web-space-menu .web-space-card").length >= 2, null, { timeout: 10000 });
  const spaceCards = await page.locator(".web-space-menu .web-space-card strong").allInnerTexts();
  check("the switcher lists the vault and the team I'm in, never one I'm not in", spaceCards.includes("Legal team") && !spaceCards.includes("People Ops"), spaceCards.join(" | "));
  await page.keyboard.press("Escape");

  await expand(page, "Automations");
  await row(page, "Weekly project update").waitFor({ timeout: 10000 });
  check("a paused factory says so", (await row(page, "Policy digest").innerText()).includes("paused"));

  // ── Middle list: a type ───────────────────────────────────────────────────
  await row(page, "Policies").click();
  await page.locator(".web-list-col h2", { hasText: "Policies" }).waitFor({ timeout: 10000 });
  await page.locator(".web-list-item").first().waitFor({ timeout: 10000 });
  check("the list header shows the total", (await page.locator(".web-list-count").innerText()).trim() === "4");
  const policyTitles = await listTitles(page);
  check(
    "the list holds the four policies",
    ["Parental leave", "Acceptable use of AI tools", "Travel booking policy", "Expense reimbursement"].every((t) => policyTitles.some((x) => x.includes(t))),
    policyTitles.join(" | "),
  );
  const expenseItem = page.locator(".web-list-item", { hasText: "Expense reimbursement" });
  check("an overdue note reads Needs review", (await expenseItem.locator(".web-list-pill").innerText()).trim() === "Needs review");
  check("the workspace has three columns", (await page.locator(".web-workspace.has-list").count()) === 1);
  await page.screenshot({ path: join(SHOTS, "sidebar-types-list.png") });

  await expenseItem.click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Expense reimbursement"].docId}`, { timeout: 15000 });
  await page.waitForTimeout(800);
  check("the list stays open beside the note", (await page.locator(".web-list-col").count()) === 1);
  check("the open note is marked in the list", (await page.locator(".web-list-item.is-selected", { hasText: "Expense reimbursement" }).count()) === 1);
  await page.screenshot({ path: join(SHOTS, "sidebar-list-and-note.png") });

  // ── A team space: its All notes is what its grant reaches ─────────────────
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.locator(".web-space-menu .web-space-card", { hasText: "Legal team" }).click();
  await page.locator(".web-list-col .web-list-heading", { hasText: "Legal team" }).waitFor({ timeout: 10000 });
  await page.locator(".web-list-item").first().waitFor({ timeout: 10000 });
  const legalTitles = await listTitles(page);
  check("a team lists what its grant reaches", legalTitles.length === 1 && legalTitles[0].includes("Acceptable use of AI tools"), legalTitles.join(" | "));
  check("its items carry the team tag", (await page.locator(".web-list-item .web-list-tag").first().innerText()).trim() === "Legal team");
  // Back to the company space for the rest of the run.
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.locator(".web-space-menu .web-space-card").first().click();
  await page.waitForFunction(() => document.querySelector(".web-vault-sub")?.textContent === "Company space", null, { timeout: 10000 });

  // ── All notes ─────────────────────────────────────────────────────────────
  await row(page, "All notes").click();
  await page.locator(".web-list-col h2", { hasText: "All notes" }).waitFor({ timeout: 10000 });
  await page.waitForFunction((n) => document.querySelectorAll(".web-list-item").length === n, seed.notes.length, { timeout: 10000 });
  check("All notes lists every readable note", (await page.locator(".web-list-item").count()) === seed.notes.length);

  // ── Reload: collapsed state and list are remembered ──────────────────────
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-list-col h2", { hasText: "All notes" }).waitFor({ timeout: 15000 });
  check("the chosen list survives a reload", true);
  check("an opened section stays open after a reload", (await sec(page, "Types").getAttribute("aria-expanded")) === "true");
  check("a section never opened stays closed", (await sec(page, "Folders").getAttribute("aria-expanded")) === "false");

  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "sidebar-dark.png") });
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

  // ── Closing the list ──────────────────────────────────────────────────────
  await page.getByRole("button", { name: "Close All notes" }).click();
  await page.waitForTimeout(200);
  check("closing the list removes the middle column", (await page.locator(".web-list-col").count()) === 0 && (await page.locator(".web-workspace.has-list").count()) === 0);

  // ── Folders still holds the tree ─────────────────────────────────────────
  await expand(page, "Folders");
  await page.locator(".web-tree .tree-row", { hasText: "Welcome" }).waitFor({ timeout: 10000 });
  check("Folders holds the vault tree", true);
  {
    const hr = page.locator(".web-tree .tree-row", { hasText: /^HR$/ }).first();
    if (await hr.count()) await hr.click();
    await page.waitForTimeout(300);
    const idx = await page.locator(".web-tree .tree-row", { hasText: "_Index" }).count();
    check("the tree leaves out the generated index page", idx === 0, `${idx} rows`);
    // …but it still opens by URL (links resolve over the same data).
    const hidden = await page.evaluate(async (vaultId) => {
      const r = await fetch(`/api/notes?vaultId=${encodeURIComponent(vaultId)}&flags=hidden`, { credentials: "include" });
      return ((await r.json()).notes ?? []).filter((n) => n.hidden).map((n) => n.id);
    }, seed.vaultId);
    check("the server flags the index page hidden", hidden.length === 1, `${hidden.length}`);
    const url = `${ORIGIN}/v/sample-org/n/${encodeURIComponent(hidden[0])}`;
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".cm-content").first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(1500);
    check("the index page still opens by URL", page.url() === url, page.url());
  }

  // ── Quick open also searches note text ────────────────────────────────────
  {
    await page.locator(".web-side-search").click();
    const box = page.getByRole("combobox", { name: "Search notes" });
    await box.fill("receipts");
    await page.locator(".web-quick-section", { hasText: "In note text" }).waitFor({ timeout: 10000 });
    const hit = page.locator(".web-quick-hit", { hasText: "Expense reimbursement" });
    check("a word only in a note's text finds it", (await hit.count()) === 1);
    check("…with the match marked in its snippet", (await hit.locator("mark").first().innerText()).toLowerCase() === "receipts");
    await page.screenshot({ path: join(SHOTS, "quick-open-text.png") });
    await box.press("Enter");
    await page.waitForURL(new RegExp(`/n/${byTitle["Expense reimbursement"].docId}$`), { timeout: 10000 });
    check("Enter opens the text hit", true);
    await page.locator(".web-side-search").click();
    await page.getByRole("combobox", { name: "Search notes" }).fill("zzqx nothing");
    await page.locator(".web-quick-empty", { hasText: "No matching notes" }).waitFor({ timeout: 10000 });
    check("no hits says so", true);
    await page.keyboard.press("Escape");
  }

  // ── From the Inbox, picking a list goes where the list shows ─────────────
  await row(page, "Inbox").click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  await row(page, "Policies").click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-list-col h2", { hasText: "Policies" }).waitFor({ timeout: 10000 });
  check("picking a list from the Inbox shows it", (await page.locator(".web-list-col").count()) === 1);

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org`, { waitUntil: "load" });
  await p2.locator(".web-home, .web-main").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(500);
  check("phone: a remembered list does not cover Home on arrival", !(await p2.locator(".web-list-col").isVisible()));
  await p2.getByRole("button", { name: "Open sidebar" }).first().click();
  await row(p2, "Policies").click();
  await p2.locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  check("phone: a chosen list takes the screen", await p2.locator(".web-list-col").isVisible());
  await p2.screenshot({ path: join(SHOTS, "sidebar-phone-390.png"), fullPage: true });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await p2.locator(".web-list-item", { hasText: "Parental leave" }).click();
  await p2.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Parental leave"].docId}`, { timeout: 15000 });
  await p2.waitForTimeout(500);
  check("phone: opening a note puts it in front", !(await p2.locator(".web-list-col").isVisible()) && (await p2.locator(".web-main").isVisible()));
  await p2.getByRole("button", { name: "Open sidebar" }).first().click();
  await row(p2, "All notes").click();
  await p2.locator(".web-list-col h2", { hasText: "All notes" }).waitFor({ timeout: 10000 });
  check("phone: the sidebar brings a list back over the note", await p2.locator(".web-list-col").isVisible());
  check("phone: the list header has the menu button", await p2.locator(".web-list-menu").isVisible());
  await phone.close();

  check("no page or console errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
