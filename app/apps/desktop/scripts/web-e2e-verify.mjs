// Browser run for note verification (picked option A: a shield opens one setup
// window, the byline shows "Verified · <date>", Governance gets a "By note
// type" table, the Inbox says who sent a page for approval).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-verify.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts` then `scripts/web-e2e-sidebar-seed.ts`
//    (frontmatter `type: policy` / `runbook`, a "People Ops" department), and
//    adds a "Legal stewards" group (the owner and an admin) and a plain member
//    in People Ops.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner: Governance → By note type adds
//    three type rules (approval steps by a group, a recurring check, off), each
//    one full PUT stored in `governance_type_rules`, and a later folder edit
//    keeps them; the note's shield opens the Verification window, which names
//    the type default; a custom recurring check with a named verifier and the
//    "I've reviewed" box stores the page rule and a "Still accurate" review and
//    the byline turns "Verified"; "Use type default" clears the page rule;
//    approving under approval steps stores an approval; a server refusal
//    shows inline; "Ask for a review" puts the note In review, which the
//    byline shows and the Inbox lists as sent for approval. A plain member
//    sees the rule locked with the reason. Dark mode and the 390 px bottom
//    sheet render without horizontal scroll; every screenshot runs the layout
//    check.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-verify).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4370).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_verify";
const PORT = Number(process.env.WEB_E2E_PORT || 4370);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-verify");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const MEMBER = { email: "dana@example.com", password: "sample-password-123", name: "Dana Ruiz" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function run(args) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], { cwd: serverDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8" });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    process.exit(1);
  }
  return r.stdout;
}
run(["src/db/migrate.ts"]);
const seed = JSON.parse(run(["scripts/web-e2e-review-seed.ts"]).trim().split("\n").pop());
const extra = JSON.parse(run(["scripts/web-e2e-sidebar-seed.ts", JSON.stringify(seed)]).trim().split("\n").pop());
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

async function until(fn, what, ms = 10000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const problems = [];
let failingOnPurpose = false;
let browser;
let exitCode = 0;
const expenseId = byTitle["Expense reimbursement"].docId;
const typeRules = async () =>
  (await db.query("SELECT type_value, mode, review_interval_days AS days, verifiers FROM governance_type_rules WHERE org_id = $1 ORDER BY type_value", [seed.orgId])).rows;
const pageRule = async () => (await db.query("SELECT mode, review_interval_days AS days, verifiers FROM page_verification WHERE doc_id = $1", [expenseId])).rows[0] ?? null;

// `allowed403`: a request this person is refused by design (a console error names no URL, so the
// refused requests are read off the responses instead).
function watch(page, label, allowed403 = null) {
  checkLayoutOnScreenshots(page, problems, label);
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("status of 403")) problems.push(`console.error(${label}): ${msg.text()}`);
  });
  page.on("response", (res) => {
    if (res.status() !== 403 || failingOnPurpose) return;
    const path = new URL(res.url()).pathname;
    if (allowed403 && allowed403.test(path)) return;
    problems.push(`refused(${label}): 403 ${res.request().method()} ${path}`);
  });
}

async function signIn(page, email, password) {
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
}

async function governancePut(page, action) {
  const done = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/governance"), { timeout: 10000 });
  await action();
  const res = await done;
  await page.waitForFunction(() => !document.querySelector(".web-features-status")?.textContent?.startsWith("Saving"), null, { timeout: 10000 });
  return res;
}

async function openNote(page, title) {
  await page.goto(`${ORIGIN}/v/sample-org/n/${byTitle[title].docId}`, { waitUntil: "load" });
  await page.locator(".web-note-title", { hasText: title }).waitFor({ timeout: 15000 });
}

const dialog = (page) => page.getByRole("dialog", { name: "Verification" });

try {
  await waitForHealth();
  // A plain member in People Ops, and a "Legal stewards" group of the owner and the admin.
  const signUp = await fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify(MEMBER),
  });
  check("the member signs up", signUp.ok, String(signUp.status));
  const { rows: users } = await db.query(`SELECT id, email FROM "user"`);
  const uid = Object.fromEntries(users.map((u) => [u.email, u.id]));
  await db.query(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ('m-dana', $1, $2, 'member', now())`, [seed.orgId, uid[MEMBER.email]]);
  await db.query("INSERT INTO group_members (group_id, org_id, kind, user_id) SELECT id, org_id, kind, $2 FROM groups WHERE id = $1", [extra.peopleGroupId, uid[MEMBER.email]]);
  await db.query("INSERT INTO groups (id, org_id, name, kind) VALUES ('g-stewards', $1, 'Legal stewards', 'group')", [seed.orgId]);
  for (const email of [seed.email, "approver@example.com"]) {
    await db.query("INSERT INTO group_members (group_id, org_id, kind, user_id) SELECT id, org_id, kind, $1 FROM groups WHERE id = 'g-stewards'", [uid[email]]);
  }

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  watch(page, "page ");
  await signIn(page, seed.email, seed.password);

  // ---- Governance → By note type -------------------------------------------------
  await page.goto(`${ORIGIN}/v/sample-org/settings/governance`, { waitUntil: "load" });
  await page.getByRole("heading", { name: "By note type" }).waitFor({ timeout: 15000 });
  check("the folder table is now 'By folder or space'", (await page.getByRole("heading", { name: "By folder or space" }).count()) === 1);

  const addType = async (name) => {
    await page.getByRole("button", { name: "+ Add a type" }).click();
    await page.getByLabel("Note type to add").fill(name);
    await governancePut(page, () => page.getByRole("button", { name: "Add", exact: true }).click());
  };
  await addType("Policy");
  await page.getByRole("row", { name: /^policy/i }).waitFor();
  const policyMode = page.getByLabel("policy: how it stays accurate", { exact: false });
  await governancePut(page, () => policyMode.selectOption("approval"));
  const policyEvery = page.getByLabel(/policy: check every/i);
  await policyEvery.fill("360");
  await governancePut(page, () => policyEvery.press("Enter"));
  await governancePut(page, () => page.getByLabel(/policy: verified by/i).selectOption({ label: "Legal stewards" }));
  await addType("Runbook");
  await addType("Meetings");
  await governancePut(page, () => page.getByLabel(/meetings: how it stays accurate/i).selectOption("off"));
  let rules = await typeRules();
  check(
    "three type rules are stored",
    JSON.stringify(rules) ===
      JSON.stringify([
        { type_value: "meetings", mode: "off", days: null, verifiers: [] },
        { type_value: "policy", mode: "approval", days: 360, verifiers: [{ id: "g-stewards", kind: "group" }] },
        { type_value: "runbook", mode: "recurring", days: 90, verifiers: [] },
      ]),
    JSON.stringify(rules),
  );
  const typeTable = await page.locator(".web-gov-types").innerText();
  check("the table shows the vault's spelling", /policy/i.test(typeTable) && typeTable.includes("Approval steps"), typeTable);
  // A typed duplicate is refused in place.
  await page.getByRole("button", { name: "+ Add a type" }).click();
  await page.getByLabel("Note type to add").fill("POLICY ");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  check("a duplicate type is refused in place", (await page.locator(".web-gov-add-type [role=alert]").innerText()).includes("already has a rule"));
  await page.locator(".web-gov-add-type").getByRole("button", { name: "Cancel" }).click();
  // An unrelated edit (the vault default) keeps the type rules (one full PUT carrying them).
  const def = page.getByLabel("Whole workspace: re-review every");
  await def.fill("120");
  await governancePut(page, () => def.press("Enter"));
  rules = await typeRules();
  check("an unrelated edit keeps the type rules", rules.length === 3, JSON.stringify(rules));
  await page.screenshot({ path: join(SHOTS, "governance-types-desktop.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "governance-types-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // ---- The note's shield and the setup window ----------------------------------------
  await openNote(page, "Expense reimbursement");
  await page.getByRole("button", { name: "Verification" }).click();
  const dlg = dialog(page);
  await dlg.locator(".web-verify-banner").waitFor({ timeout: 10000 });
  let banner = await dlg.locator(".web-verify-banner").innerText();
  check("the window names the type default", /The Policy default is approval steps, every 12 months\./i.test(banner), banner);
  check("the inherited mode is selected", (await dlg.getByRole("radio", { name: /Approval steps/ }).getAttribute("aria-checked")) === "true");
  check("the type's verifiers show as inherited", (await dlg.locator(".web-verify-inherited").innerText()).includes("Legal stewards"));

  await dlg.getByRole("radio", { name: /Recurring check/ }).click();
  await dlg.getByLabel("Check every").fill("90");
  await dlg.getByLabel("Unit").selectOption("days");
  await dlg.getByLabel("Add a person or group").fill("Dana");
  await dlg.getByRole("option", { name: /Dana Ruiz/ }).waitFor();
  check("a person's department shows in the picker", (await dlg.getByRole("option", { name: /Dana Ruiz/ }).innerText()).includes("People Ops"));
  await dlg.getByRole("option", { name: /Dana Ruiz/ }).click();
  await dlg.getByLabel("Add a person or group").fill("stew");
  await dlg.getByRole("option", { name: /Legal stewards/ }).click();
  check("two verifiers are listed", (await dlg.locator(".web-verify-people li").count()) === 2);
  await dlg.getByLabel("I've reviewed this page and it's accurate").check();
  check("the due line counts from today", (await dlg.locator(".web-verify-due").innerText()).startsWith("Next due "));
  check("the primary button says Verify", (await dlg.getByRole("button", { name: "Verify" }).count()) === 1);
  await page.screenshot({ path: join(SHOTS, "verify-window-desktop.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "verify-window-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // A server refusal shows inline, in the server's words.
  await page.route(`**/api/notes/${expenseId}/verification`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Only a workspace owner or admin can turn verification off", code: "not_allowed" }) })
      : route.fallback(),
  );
  failingOnPurpose = true;
  await dlg.getByRole("button", { name: "Verify" }).click();
  await dlg.locator(".web-verify-error").waitFor();
  check("a refusal shows inline", (await dlg.locator(".web-verify-error").innerText()) === "Only a workspace owner or admin can turn verification off.");
  check("…and stores nothing", (await pageRule()) === null);
  await page.unroute(`**/api/notes/${expenseId}/verification`);
  failingOnPurpose = false;

  await dlg.getByRole("button", { name: "Verify" }).click();
  await dlg.waitFor({ state: "detached", timeout: 10000 });
  const stored = await pageRule();
  check(
    "the page rule is stored with its verifiers",
    stored?.mode === "recurring" && stored.days === 90 && stored.verifiers.length === 2,
    JSON.stringify(stored),
  );
  const { rows: reviews } = await db.query("SELECT action FROM note_reviews WHERE doc_id = $1", [expenseId]);
  check("…and the check is recorded as Still accurate", reviews.some((r) => r.action === "still_accurate"));
  const badge = page.locator(".web-verify-badge");
  await until(async () => (await badge.count()) === 1 && (await badge.innerText()).startsWith("Verified · "), "the Verified badge");
  check("the byline says Verified", (await badge.getAttribute("class")).includes("is-verified"), await badge.innerText());
  await page.screenshot({ path: join(SHOTS, "verify-badge-desktop.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "verify-badge-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // The badge reopens the window, now custom; "Use type default" goes back.
  await badge.click();
  await dlg.locator(".web-verify-banner").waitFor();
  banner = await dlg.locator(".web-verify-banner").innerText();
  check("the window says the page is custom", banner.startsWith("Custom for this page."), banner);
  check("…and opens on its own rule", (await dlg.getByLabel("Check every").inputValue()) === "90");
  await dlg.getByRole("button", { name: "Use type default" }).click();
  await until(async () => (await pageRule()) === null, "the page rule to clear");
  await until(async () => (await dlg.locator(".web-verify-banner").innerText()).startsWith("This page follows its type."), "the banner to update");
  check("Use type default clears the page rule", true);

  // Approval steps: the box approves this version.
  check("the inherited approval steps are selected again", (await dlg.getByRole("radio", { name: /Approval steps/ }).getAttribute("aria-checked")) === "true");
  await dlg.getByLabel("I've reviewed this page and approve this version").check();
  await dlg.getByRole("button", { name: "Verify" }).click();
  await dlg.waitFor({ state: "detached", timeout: 10000 });
  const { rows: approvals } = await db.query("SELECT revision FROM note_approvals WHERE doc_id = $1", [expenseId]);
  check("approving stores an approval", approvals.length === 1);
  check("…and stores no page rule", (await pageRule()) === null);

  // Ask for a review: In review on the byline, and a row in the Inbox.
  await page.getByRole("button", { name: "Verification" }).click();
  await dlg.getByRole("button", { name: "Ask for a review" }).click();
  await until(async () => (await db.query("SELECT state FROM note_lifecycle WHERE doc_id = $1", [expenseId])).rows[0]?.state === "in_review", "the review request");
  await until(async () => (await dlg.getByRole("button", { name: "Withdraw review request" }).count()) === 1, "the withdraw button");
  await dlg.getByRole("button", { name: "Close" }).click();
  await until(async () => (await badge.innerText()) === "In review", "the In review badge");
  check("the byline says In review", true);

  await page.goto(`${ORIGIN}/v/sample-org/review`, { waitUntil: "load" });
  await page.locator(".web-inbox-row").first().waitFor({ timeout: 15000 });
  const card = page.locator(".web-inbox-row", { hasText: "Expense reimbursement" });
  const cardText = (await card.innerText()).replace(/\s+/g, " ");
  check("the Inbox says who sent it for approval, and that it waits on someone who can approve", /sent this for approval/.test(cardText) && cardText.includes("Waiting on you") && cardText.includes("Approve and publish"), cardText);
  check("it leads To approve", (await page.locator(".web-inbox-row .web-inbox-name").first().innerText()) === "Expense reimbursement");
  await page.screenshot({ path: join(SHOTS, "needs-review-in-review.png") });

  // ---- Phone: the bottom sheet ------------------------------------------------------
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  watch(p2, "phone ");
  await openNote(p2, "Travel booking policy");
  await p2.getByRole("button", { name: "More" }).click();
  await p2.getByRole("menuitem", { name: "Verification…" }).click();
  const sheet = dialog(p2);
  await sheet.locator(".web-verify-banner").waitFor({ timeout: 10000 });
  const box = await sheet.boundingBox();
  check("phone: the window is a bottom sheet", Math.abs(box.y + box.height - 844) < 2 && box.width >= 389, JSON.stringify(box));
  await sheet.getByRole("radio", { name: /Recurring check/ }).click();
  await sheet.getByLabel("Check every").fill("90");
  await sheet.getByLabel("Unit").selectOption("days");
  await sheet.getByLabel("I've reviewed this page and it's accurate").check();
  await p2.screenshot({ path: join(SHOTS, "verify-sheet-phone.png") });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await p2.waitForTimeout(150);
  await p2.screenshot({ path: join(SHOTS, "verify-sheet-phone-dark.png") });
  await sheet.getByRole("button", { name: "Verify" }).click();
  await sheet.waitFor({ state: "detached", timeout: 10000 });
  await until(async () => ((await p2.locator(".web-verify-badge").count()) === 1 ? (await p2.locator(".web-verify-badge").innerText()).startsWith("Verified") : false), "the phone badge");
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await p2.waitForTimeout(150);
  await p2.screenshot({ path: join(SHOTS, "verify-badge-phone.png") });
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await p2.waitForTimeout(150);
  await p2.screenshot({ path: join(SHOTS, "verify-badge-phone-dark.png") });
  await p2.goto(`${ORIGIN}/v/sample-org/settings/governance`, { waitUntil: "load" });
  await p2.getByRole("heading", { name: "By note type" }).waitFor({ timeout: 15000 });
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await p2.waitForTimeout(150);
  await p2.screenshot({ path: join(SHOTS, "governance-types-phone.png"), fullPage: true });
  check("phone: governance has no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await phone.close();

  // ---- A plain member: the rule is locked, with the reason --------------------------------
  const mctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const p3 = await mctx.newPage();
  // A plain member may not manage this page's sharing, so the Share button's read is refused (403)
  // and the button just says "Share".
  watch(p3, "member ", /^\/api\/resolve-access$/);
  await signIn(p3, MEMBER.email, MEMBER.password);
  await openNote(p3, "Parental leave");
  await p3.getByRole("button", { name: "Verification" }).click();
  const mdlg = dialog(p3);
  await mdlg.locator(".web-verify-lock").waitFor({ timeout: 10000 });
  check("a member sees why the rule is locked", (await mdlg.locator(".web-verify-lock").innerText()).includes("Only a workspace owner or admin, or the page's author"));
  check("…the mode cards are disabled", await mdlg.getByRole("radio", { name: /Recurring check/ }).isDisabled());
  check("…and there is no verifier picker", (await mdlg.getByLabel("Add a person or group").count()) === 0);
  await p3.screenshot({ path: join(SHOTS, "verify-window-member.png") });
  await mctx.close();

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
