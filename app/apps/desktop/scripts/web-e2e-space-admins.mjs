// Browser run for Space settings › Reviewers by section, "Also tell" and the
// Admins tab (picked option A; parity list in docs/design/space-admins/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-space-admins.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed: the company's
//    knowledge base has HR, Finance and IT & Security sections, and the People
//    department has a knowledge base whose steward is its lead.
//    Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium:
//    - as the owner, on the company knowledge base's settings: the sections
//      table lists every section with its pages and "Uses the reviewers above
//      (…)"; Change gives HR its own reviewer, "Also tell" gets a person, Save
//      stores both and a reload shows them; the company space has no Admins tab;
//    - as the People steward: the Admins tab lists them as a built-in admin
//      that can't be removed here, "+ Add an admin" adds a member ("Added by …"),
//      Remove asks first and takes them off; the workspace admins are named;
//    - a member who runs nothing gets a plain refusal on the Admins URL;
//    - at 390 px nothing runs off the screen; plus dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-space-admins).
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_sad";
const PORT = Number(process.env.WEB_E2E_PORT || 4401);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-space-admins");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER_EMAIL = "demo-owner@example.invalid";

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

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/status of 403/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const companyKb = await one(`SELECT folder_id FROM knowledge_bases WHERE org_id = $1 AND group_id IS NULL`, [org.id]);
  const people = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'People' AND deleted_at IS NULL`, [org.id]);
  const lead = await one(
    `SELECT u.id, u.email, u.name FROM group_stewards s JOIN "user" u ON u.id = s.user_id WHERE s.group_id = $1 LIMIT 1`,
    [people.id],
  );
  const peopleKb = await one(`SELECT folder_id FROM knowledge_bases WHERE group_id = $1`, [people.id]);
  check("the demo seed has a company knowledge base and a People one with a lead", !!companyKb && !!peopleKb && !!lead);
  const member = await one(
    `SELECT u.id, u.email, u.name FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member'
        AND u.id NOT IN (SELECT user_id FROM group_stewards)
        AND u.id NOT IN (SELECT user_id FROM group_members WHERE group_id = $2)
      ORDER BY u.name LIMIT 1`,
    [org.id, people.id],
  );
  check("…and a member who runs no space", !!member);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const text = (page, sel) => page.locator(sel).innerText();

  // ── The owner: reviewers by section and Also tell ─────────────────────────
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1500 }, deviceScaleFactor: 2, colorScheme: "light" });
    const page = await signIn(ctx, OWNER_EMAIL);
    checkLayoutOnScreenshots(page, problems, "owner ");
    await page.goto(`${ORIGIN}/v/demo-vault/kb/${encodeURIComponent(companyKb.folder_id)}/settings`, { waitUntil: "load" });
    await page.locator(".web-kbs-sec-table").waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);
    const names = await page.locator(".web-kbs-sec-name").allInnerTexts();
    check("the sections table lists each section, General last", names.includes("HR") && names.includes("Finance") && names[names.length - 1] === "General", names.join(", "));
    const hrRow = page.locator(".web-kbs-sec-table tbody tr", { has: page.locator("th", { hasText: /^HR$/ }) });
    check("HR shows its page count", /^\d+/.test(await hrRow.locator(".web-kbs-sec-pages").innerText()));
    check("a section with none of its own uses the reviewers above", /^Uses the reviewers above \(.+\)$/.test(await hrRow.locator(".web-kbs-sec-fallback").innerText()));
    check("the company space has no Admins tab", (await page.getByRole("tab", { name: "Admins" }).count()) === 0);

    await hrRow.getByRole("button", { name: "Change HR reviewers" }).click();
    await page.getByRole("dialog", { name: "Add a reviewer" }).waitFor();
    await page.getByRole("dialog").getByRole("searchbox").fill(lead.name);
    await page.getByRole("dialog").getByRole("option").first().click();
    await hrRow.getByRole("button", { name: "Done with HR" }).click();
    check("HR now shows its own reviewer", (await hrRow.locator(".web-kbs-chip").count()) === 1 && (await hrRow.locator(".web-kbs-sec-fallback").count()) === 0);

    const alsoRow = page.locator(".web-kbs-row", { has: page.locator("h3", { hasText: "Also tell when pages need a check" }) });
    check("Also tell says what it does, without promising email", (await alsoRow.locator("p").innerText()) === "They see it in their Inbox. They can't publish.");
    await alsoRow.getByRole("button", { name: "+ Add" }).click();
    await page.getByRole("dialog").getByRole("searchbox").fill(member.name);
    await page.getByRole("dialog").getByRole("option").first().click();
    check("Also tell shows the person", (await alsoRow.locator(".web-kbs-chip").count()) === 1);

    const put = page.waitForResponse((r) => r.request().method() === "PUT" && /\/knowledge-bases\/.+\/settings$/.test(r.url()));
    await page.getByRole("button", { name: "Save" }).click();
    check("the server takes the save", (await put).status() === 200);
    await page.locator(".web-kbs-save [role=status]", { hasText: "Saved." }).waitFor({ timeout: 10000 });
    const hr = await one(`SELECT id FROM folders WHERE id IN (SELECT section_folder_id FROM knowledge_base_section_reviewers WHERE kb_folder_id = $1)`, [companyKb.folder_id]);
    const stored = await one(`SELECT reviewers FROM knowledge_base_section_reviewers WHERE kb_folder_id = $1`, [companyKb.folder_id]);
    const isJust = (list, id) => Array.isArray(list) && list.length === 1 && list[0].kind === "user" && list[0].id === id;
    check("HR's reviewer is stored", !!hr && isJust(stored.reviewers, lead.id), JSON.stringify(stored));
    const also = await one(`SELECT also_notify FROM knowledge_base_settings WHERE folder_id = $1`, [companyKb.folder_id]);
    check("…and Also tell", isJust(also.also_notify, member.id), JSON.stringify(also));

    await page.reload({ waitUntil: "load" });
    await page.locator(".web-kbs-sec-table").waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);
    check("both hold after a reload", (await hrRow.locator(".web-kbs-chip").count()) === 1 && (await alsoRow.locator(".web-kbs-chip").count()) === 1);
    await page.screenshot({ path: join(SHOTS, "kb-sections-1440-light.png") });

    await page.setViewportSize({ width: 390, height: 1800 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    check("390 px sections: no horizontal scroll", await noOverflow(page));
    await page.screenshot({ path: join(SHOTS, "kb-sections-390-dark.png") });
    await ctx.close();
  }

  // ── The People steward: the Admins tab ────────────────────────────────────
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, colorScheme: "light" });
    const page = await signIn(ctx, lead.email);
    checkLayoutOnScreenshots(page, problems, "lead ");
    await page.goto(`${ORIGIN}/v/demo-vault/kb/${encodeURIComponent(peopleKb.folder_id)}/settings`, { waitUntil: "load" });
    await page.locator(".web-kbs-row").first().waitFor({ timeout: 15000 });
    const tab = page.getByRole("tab", { name: "Admins" });
    check("a team's space has an Admins tab", await tab.isVisible());
    await tab.click();
    await page.waitForURL(/\/space\/team\/.+\/admins$/, { timeout: 10000 });
    await page.locator(".web-sad-table").waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    check("titled after the team", (await text(page, ".web-kbs h1")) === "People settings");
    check("the Admins tab is the selected one", (await page.getByRole("tab", { selected: true }).innerText()) === "Admins");
    const leadRow = page.locator(".web-sad-table tbody tr", { hasText: lead.name });
    check("the lead is listed with why", /(Team lead|Steward)/.test(await leadRow.locator(".web-sad-why").innerText()));
    check("…and can't be removed here", (await leadRow.locator(".web-sad-act").innerText()) === "Can't be removed here");
    check("workspace admins are named", /They can always change any space\.$/.test(await text(page, ".web-sad-workspace p")));

    await page.getByRole("button", { name: "+ Add an admin" }).click();
    await page.getByRole("dialog", { name: "Add an admin" }).waitFor();
    await page.getByRole("dialog").getByRole("searchbox").fill(member.name);
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SHOTS, "space-admins-add-1440-light.png") });
    const post = page.waitForResponse((r) => r.request().method() === "POST" && /\/spaces\/.+\/admins$/.test(r.url()));
    await page.getByRole("dialog").getByRole("option").first().click();
    check("the server adds them", (await post).status() === 200);
    const addedRow = page.locator(".web-sad-table tbody tr", { hasText: member.name });
    await addedRow.waitFor();
    check("the new admin says who added them", new RegExp(`^Added by ${lead.name} · `).test(await addedRow.locator(".web-sad-why").innerText()));
    const row = await one(`SELECT added_by FROM space_admins WHERE group_id = $1 AND user_id = $2`, [people.id, member.id]);
    check("…and it is stored", row?.added_by === lead.id);
    await page.screenshot({ path: join(SHOTS, "space-admins-1440-light.png") });

    await page.setViewportSize({ width: 390, height: 1000 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    check("390 px Admins: no horizontal scroll", await noOverflow(page));
    await page.screenshot({ path: join(SHOTS, "space-admins-390-dark.png") });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: "light" });

    await addedRow.getByRole("button", { name: `Remove ${member.name}` }).click();
    check("Remove asks first", await addedRow.getByRole("group", { name: `Remove ${member.name}?` }).isVisible());
    await addedRow.getByRole("button", { name: "Keep" }).click();
    check("Keep leaves them", (await page.locator(".web-sad-table tbody tr", { hasText: member.name }).count()) === 1);
    await addedRow.getByRole("button", { name: `Remove ${member.name}` }).click();
    const del = page.waitForResponse((r) => r.request().method() === "DELETE" && /\/admins\//.test(r.url()));
    await addedRow.getByRole("button", { name: "Remove", exact: true }).click();
    check("the server removes them", (await del).status() === 200);
    await page.locator(".web-sad-table tbody tr", { hasText: member.name }).waitFor({ state: "detached" });
    check("…and the row goes", (await one(`SELECT count(*)::int AS n FROM space_admins WHERE group_id = $1`, [people.id])).n === 0);

    await page.getByRole("tab", { name: "Verified pages" }).click();
    await page.waitForURL(/\/settings\/verified$|\/verified$/, { timeout: 10000 });
    await page.getByRole("tab", { name: "Admins" }).waitFor();
    check("the Verified pages tab leads back to Admins", true);
    await ctx.close();
  }

  // ── Someone who runs nothing ──────────────────────────────────────────────
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const page = await signIn(ctx, member.email);
    await page.goto(`${ORIGIN}/v/demo-vault/space/team/${encodeURIComponent(people.id)}/admins`, { waitUntil: "load" });
    await page.getByText(/Only this space's admins, or a workspace admin, can see who runs it\./).waitFor({ timeout: 10000 });
    check("a member who runs nothing gets a plain refusal", true);
    await ctx.close();
  }

  if (problems.length > 0) {
    console.log(problems.join("\n"));
    throw new Error(`${problems.length} problem(s) in the browser`);
  }
  console.log(`\nAll checks passed. Screenshots in ${SHOTS}`);
} catch (e) {
  console.error(e);
  try {
    for (const p of browser?.contexts().flatMap((c) => c.pages()) ?? []) await p.screenshot({ path: join(SHOTS, "space-admins-failure.png") });
  } catch {
    /* no page to capture */
  }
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
