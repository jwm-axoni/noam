// Browser run for Settings → Verification (route `governance`) (picked option A, one full page).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-governance.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts` (it writes a governance policy), marks
//    HR as a managed space and adds a "Legal stewards" group, through SQL.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner: Settings → Verification shows the
//    stored policy; the default interval, a new folder rule with a group
//    reviewer, an exempt rule, the stale criteria, the feed recipients, the
//    never-approved flag and the AI mode each save one full PUT (checked in
//    the database) and the status line reports the sweep; a bad number is
//    refused in place; removing a rule deletes its row; the preview lists the
//    owner's own feed. Dark mode and 390 px render without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-governance).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4350).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_governance";
const PORT = Number(process.env.WEB_E2E_PORT || 4350);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-governance");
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
let failingOnPurpose = false;
let browser;
let exitCode = 0;
// Each edit is one PUT; wait for the next one to come back and the status to show it.
let puts = 0;
let seenPuts = 0;
async function settled(page) {
  const start = Date.now();
  while (puts <= seenPuts) {
    if (Date.now() - start > 10000) throw new Error("no PUT /governance came back");
    await new Promise((r) => setTimeout(r, 50));
  }
  seenPuts = puts;
  await page.waitForFunction(() => !document.querySelector(".web-features-status")?.textContent?.startsWith("Saving"), null, { timeout: 10000 });
  return page.locator(".web-features-status").innerText();
}
async function policyRow() {
  const { rows } = await db.query("SELECT * FROM governance_policies WHERE org_id = $1", [seed.orgId]);
  return rows[0];
}
async function ruleRows() {
  const { rows } = await db.query(
    "SELECT f.path, r.review_interval_days AS days, r.reviewer_kind AS kind, r.reviewer_group_id AS gid FROM governance_folder_rules r JOIN folders f ON f.id = r.folder_id WHERE r.org_id = $1 ORDER BY f.path",
    [seed.orgId],
  );
  return rows;
}

try {
  await waitForHealth();
  const { rows: fs } = await db.query("SELECT id, path FROM folders WHERE vault_id = $1", [seed.vaultId]);
  const folderByPath = Object.fromEntries(fs.map((f) => [f.path, f.id]));
  await db.query("INSERT INTO managed_folders (folder_id, org_id) VALUES ($1, $2)", [folderByPath["HR"], seed.orgId]);
  await db.query("INSERT INTO groups (id, org_id, name, kind) VALUES ('g-legal', $1, 'Legal stewards', 'group')", [seed.orgId]);
  // Age the HR and IT notes 200 days, so the sweep after each save has something to find.
  await db.query(
    "UPDATE notes SET created_at = now() - interval '200 days', last_edited_at = NULL WHERE vault_id = $1 AND (rel_path LIKE 'HR/%' OR rel_path LIKE 'IT/%')",
    [seed.vaultId],
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("response", (r) => {
    if (r.request().method() === "PUT" && r.url().endsWith("/governance")) puts++;
  });
  page.on("console", (msg) => {
    // The one 500 this run fakes on purpose is logged by the browser; anything else is a problem.
    if (msg.type() === "error" && !(failingOnPurpose && msg.text().includes("status of 500"))) problems.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });

  // Settings → Verification.
  // Settings lives in the space menu (and behind the name at the foot), never as a sidebar row.
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  // Settings lands on General, the first Vault settings row.
  await page.waitForURL(`${ORIGIN}/v/sample-org/settings/general`);
  await page.locator(".web-settings-nav").getByRole("link", { name: "Verification" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/settings/governance`);
  await page.getByRole("heading", { name: "Verification", level: 1 }).waitFor({ timeout: 15000 });
  check(
    "the Verification row is the current settings page",
    (await page.locator(".web-settings-nav [aria-current=page]").innerText()).includes("Verification"),
  );
  check("the stored default interval shows", (await page.getByLabel("Whole workspace: re-review every").inputValue()) === "90");
  check("the stored no-edit days show", (await page.getByLabel("Stale after no edit for").inputValue()) === "180");
  check("the stored drift days show", (await page.getByLabel("Stale after edited since approval for").inputValue()) === "14");

  // Default interval: a bad number is refused in place, a good one saves.
  const def = page.getByLabel("Whole workspace: re-review every");
  await def.fill("0");
  await def.press("Enter");
  check("a bad number is refused in place", (await page.locator(".web-gov-days [role=alert]").first().innerText()).includes("1 to 3650"));
  check("…and nothing is written", (await policyRow()).review_interval_days === 90);
  await def.fill("180");
  await def.press("Enter");
  const line = await settled(page);
  check("a good one saves and reports the sweep", /^Saved · \d+ notes? needs? review/.test(line), line);
  check("…stored", (await policyRow()).review_interval_days === 180);

  // A failed save does not leave its number on screen.
  await page.route("**/api/orgs/*/governance", (route) =>
    route.request().method() === "PUT" ? route.fulfill({ status: 500, body: "{}" }) : route.fallback(),
  );
  failingOnPurpose = true;
  await def.fill("30");
  await def.press("Enter");
  check("a failed save says so", (await settled(page)).length > 0 && (await page.locator(".web-features-status.is-error").count()) === 1);
  check("…and the field goes back to what is stored", (await def.inputValue()) === "180");
  await page.unroute("**/api/orgs/*/governance");
  failingOnPurpose = false;

  // A folder rule on the managed HR space, reviewed by a group.
  await page.getByRole("button", { name: "+ Add folder or space" }).click();
  const pick = page.getByLabel("Folder to add");
  const options = await pick.locator("option").allInnerTexts();
  check("managed spaces are offered first", options[1] === "HR (managed)", JSON.stringify(options));
  await pick.selectOption({ label: "HR (managed)" });
  await settled(page);
  await page.getByRole("row", { name: /HR/ }).waitFor();
  check("the new row is marked Managed", (await page.getByRole("row", { name: /HR/ }).innerText()).includes("Managed"));
  await page.getByLabel("HR: re-review every").fill("60");
  await page.getByLabel("HR: re-review every").press("Enter");
  await settled(page);
  await page.getByLabel("HR: reviewed by").selectOption({ label: "Legal stewards" });
  await settled(page);
  let rules = await ruleRows();
  check("…stored with its days and group reviewer", rules.some((r) => r.path === "HR" && r.days === 60 && r.kind === "group" && r.gid === "g-legal"), JSON.stringify(rules));

  // An exempt rule.
  await page.getByRole("button", { name: "+ Add folder or space" }).click();
  await page.getByLabel("Folder to add").selectOption({ label: "IT" });
  await settled(page);
  await page.getByLabel("IT: how often").selectOption("never");
  await settled(page);
  rules = await ruleRows();
  check("a folder can be exempt", rules.some((r) => r.path === "IT" && r.days === null), JSON.stringify(rules));
  check("…and says so", (await page.getByRole("row", { name: /^IT/ }).innerText()).includes("Exempt"));

  // Stale criteria.
  const dueBefore = (await policyRow()).review_due_counts;
  await page.getByLabel("Its review date above has passed").click();
  await settled(page);
  check("review-due toggles", (await policyRow()).review_due_counts === !dueBefore);
  await page.getByLabel("Nobody has edited it in").click();
  await settled(page);
  check("no-edit can be turned off", (await policyRow()).stale_after_no_edit_days === null);
  await page.getByLabel("Nobody has edited it in").click();
  await settled(page);
  check("…and back on at 180", (await policyRow()).stale_after_no_edit_days === 180);

  // Feed and enforcement.
  await page.locator(".web-gov-recipients").getByLabel("Admins").click();
  await settled(page);
  check("admins can be added to the feed", (await policyRow()).feed_recipients.includes("admins"));
  await page.getByRole("switch", { name: "Flag never-approved notes" }).click();
  await settled(page);
  check("the never-approved flag turns on at 3 days", (await policyRow()).flag_unapproved_in_managed_after_days === 3);
  await page.getByLabel("Stale notes and AI reads").selectOption("approved_text_flag");
  await settled(page);
  check("the AI mode saves", (await policyRow()).ai_stale_mode === "approved_text_flag");

  // The preview is the owner's own feed.
  const preview = page.getByRole("complementary", { name: "Needs review preview" });
  await preview.locator(".web-gov-preview-sum").waitFor({ timeout: 10000 });
  await preview.locator(".web-gov-preview li").first().waitFor({ timeout: 10000 });
  const pv = await preview.innerText();
  check("the preview lists the owner's own feed", /What you see with these rules\. \d+ notes?/.test(pv) && pv.includes("Open"), pv);
  await page.screenshot({ path: join(SHOTS, "governance-desktop.png") });
  await page.screenshot({ path: join(SHOTS, "governance-full.png"), fullPage: true });

  // Every days box takes a positive whole number: letters, a minus, a fraction and 0 are refused in
  // place, nothing is written, and the status line no longer says "Saved" beside the refused box.
  {
    const drift = page.getByLabel("Stale after edited since approval for");
    const before = (await policyRow()).approval_drift_days;
    const putsBefore = puts;
    for (const bad of ["abc", "-5", "2.5", "0"]) {
      await drift.fill(bad);
      await drift.blur();
      const alert = await page.locator(".web-gov-days [role=alert]").first().innerText();
      check(`drift days: "${bad}" is refused in place`, /whole number|1 to 3650/.test(alert), alert);
      check(`…the status line does not say Saved`, !(await page.locator(".web-features-status").innerText()).startsWith("Saved"));
    }
    await page.waitForTimeout(500);
    check("…and nothing was sent or written", puts === putsBefore && (await policyRow()).approval_drift_days === before);
    await page.screenshot({ path: join(SHOTS, "governance-days-refused.png") });
    await drift.press("Escape");
    await drift.blur();
    check("Escape puts the stored number back", (await drift.inputValue()) === String(before));
  }

  // The boxes in each column line up and are one size, whatever their words (the owner's call,
  // 2026-11-30): "Every" and "Never (exempt)" are as wide, and so are the reviewer pickers.
  {
    const boxes = await page.evaluate(() =>
      [...document.querySelectorAll("table.web-gov-table:not(.web-gov-types) tbody tr")].map((tr) => {
        const sel = [...tr.querySelectorAll("select")].map((el) => el.getBoundingClientRect());
        return sel.map((r) => [Math.round(r.left), Math.round(r.width)]);
      }),
    );
    const firsts = boxes.map((b) => b[0]).filter(Boolean);
    check(
      "every \"how often\" box starts at the same edge and has the same width",
      firsts.length >= 3 && firsts.every((f) => f[0] === firsts[0][0] && f[1] === firsts[0][1]),
      JSON.stringify(boxes),
    );
    const seconds = boxes.map((b) => b[1]).filter(Boolean);
    check(
      "every \"reviewed by\" box starts at the same edge and has the same width",
      seconds.length >= 2 && seconds.every((f) => f[0] === seconds[0][0] && f[1] === seconds[0][1]),
      JSON.stringify(boxes),
    );
  }

  // Removing a rule asks first in a small confirm window (picked option C); Keep keeps it.
  const dialog = page.getByRole("alertdialog", { name: "Remove the rule for IT?" });
  const ask = page.getByRole("button", { name: "Remove the rule for IT" });
  await ask.click();
  await dialog.waitFor({ timeout: 10000 });
  await page.screenshot({ path: join(SHOTS, "governance-remove-confirm.png") });
  check("× asks first and removes nothing yet", (await ruleRows()).some((r) => r.path === "IT"));
  {
    const q = await dialog.innerText();
    check("the window asks the question and says what happens", q.includes("Remove the rule for IT?") && q.includes("next rule up"), q);
  }
  check("…with focus on Keep", await page.evaluate(() => document.activeElement?.textContent === "Keep"));
  await page.keyboard.press("Escape");
  check("Escape keeps the rule", (await dialog.count()) === 0 && (await ruleRows()).some((r) => r.path === "IT"));
  check("…and focus goes back to the ×", await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Remove the rule for IT"));
  await ask.click();
  await dialog.getByRole("button", { name: "Keep" }).click();
  check("Keep closes the window", (await dialog.count()) === 0);
  check("…and keeps the rule", (await ruleRows()).some((r) => r.path === "IT"));
  await ask.click();
  await page.locator(".web-confirm-scrim").click({ position: { x: 10, y: 10 } });
  check("a click outside keeps the rule too", (await dialog.count()) === 0 && (await ruleRows()).some((r) => r.path === "IT"));
  await ask.click();
  await dialog.getByRole("button", { name: "Remove rule" }).click();
  await settled(page);
  rules = await ruleRows();
  check("removing a rule deletes its row", !rules.some((r) => r.path === "IT") && rules.some((r) => r.path === "HR"), JSON.stringify(rules));
  check("…and the window closes", (await page.getByRole("alertdialog").count()) === 0);

  // Dark.
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "governance-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Open in the preview goes to the note.
  await preview.getByRole("button", { name: "Open" }).first().click();
  await page.waitForURL(/\/v\/sample-org\/n\//, { timeout: 10000 });
  check("Open in the preview opens the note", true);

  // Phone.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org/settings/governance`, { waitUntil: "load" });
  await p2.getByRole("heading", { name: "Verification", level: 1 }).waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "governance-phone-390.png"), fullPage: true });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  {
    const x = p2.getByRole("button", { name: /^Remove the rule for / }).first();
    if (await x.count()) {
      await x.click();
      const sheet = p2.locator(".web-confirm-window");
      await sheet.waitFor({ timeout: 10000 });
      const box = await sheet.boundingBox();
      check("phone: the confirm is a bottom sheet", !!box && Math.abs(box.y + box.height - 844) <= 2 && box.width >= 388, JSON.stringify(box));
      await p2.screenshot({ path: join(SHOTS, "governance-phone-remove-confirm.png") });
      await p2.keyboard.press("Escape");
    }
  }
  await phone.close();

  check("no page or console errors", problems.length === 0, problems.join(" | "));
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
