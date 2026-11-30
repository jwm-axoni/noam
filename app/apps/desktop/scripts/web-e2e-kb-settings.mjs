// Browser run for Space settings › Knowledge base (picked option B "Plain
// settings"; mockups and the parity list in docs/design/kb-settings/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-kb-settings.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    gives the People department a knowledge base (its steward is its lead).
//    Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the People steward (a lead, not an admin):
//    - the space menu offers Space settings in the People space;
//    - the four rows show the defaults (People leads · 1, everyone at the
//      company, everyone on People, 6 months);
//    - Advanced opens: overdue choice, the type rules table (add, edit,
//      remove), the single-page rules and their pages;
//    - a change saves and survives a reload, a bad number refuses to save;
//    - "+ Add" picks a reviewer from the directory and removing it brings
//      the default back;
//    - a member who is not a lead gets no menu item and a plain refusal;
//    - at 390 px nothing runs off the screen; plus dark mode.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-kb-settings).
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_kbs";
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-kb-settings");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";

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
  const people = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'People' AND deleted_at IS NULL`, [org.id]);
  const lead = await one(
    `SELECT u.id, u.email, u.name FROM group_stewards s JOIN "user" u ON u.id = s.user_id WHERE s.group_id = $1 LIMIT 1`,
    [people.id],
  );
  const kb = await one(`SELECT folder_id FROM knowledge_bases WHERE group_id = $1`, [people.id]);
  check("the demo seed gives People a knowledge base with a lead", !!kb && !!lead);
  const member = await one(
    `SELECT u.email FROM group_members m JOIN "user" u ON u.id = m.user_id
      WHERE m.group_id = $1 AND m.user_id NOT IN (SELECT user_id FROM group_stewards WHERE group_id = $1)
        AND m.user_id NOT IN (SELECT "userId" FROM member WHERE "organizationId" = $2 AND role IN ('owner','admin'))
      LIMIT 1`,
    [people.id, org.id],
  );
  const settingsUrl = `${ORIGIN}/v/demo-vault/kb/${encodeURIComponent(kb.folder_id)}/settings`;

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, lead.email);
  checkLayoutOnScreenshots(page, problems, "lead ");

  // ── The space menu ────────────────────────────────────────────────────────
  await page.locator(".web-vault-switch").click();
  await page.locator(".web-space-card").first().waitFor();
  await page.waitForTimeout(500);
  const more = page.getByText(/^Show \d+ more teams?$/);
  if ((await more.count()) > 0) await more.click();
  await page.waitForTimeout(500);
  await page.locator(".web-space-card", { has: page.locator("strong", { hasText: /^People$/ }) }).click();
  await page.waitForTimeout(600);
  await page.locator(".web-vault-switch").click();
  const item = page.getByRole("menuitem", { name: "Space settings" });
  check("the People space's menu offers Space settings to its lead", await item.isVisible());
  await page.screenshot({ path: join(SHOTS, "kbs-menu-1440.png") });
  await item.click();
  await page.waitForURL(/\/kb\/.+\/settings$/, { timeout: 10000 });
  await page.locator(".web-kbs-row").first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(400);

  // ── The four plain rows, defaults filled in ──────────────────────────────
  const text = (sel) => page.locator(sel).innerText();
  check("titled after the team", (await text(".web-kbs h1")) === "People settings");
  check("breadcrumb names the team", /People\s*\/\s*Space settings/.test(await text(".web-features-crumb")));
  check("Knowledge base is the first tab, and the selected one", (await page.getByRole("tab").first().innerText()) === "Knowledge base" && (await page.getByRole("tab", { selected: true }).innerText()) === "Knowledge base");
  check("reviewers default to the team's leads", /People leads · 1/.test(await page.locator(".web-kbs-chips").first().innerText()), await page.locator(".web-kbs-chips").first().innerText());
  const selects = page.locator(".web-kbs-row-control select");
  const selected = (i) => selects.nth(i).evaluate((s) => s.options[s.selectedIndex].text);
  check("readers default to everyone at the company", /^Everyone at /.test(await selected(0)));
  check("draft writers default to the team", (await selected(1)) === "Everyone on People");
  check("re-check defaults to 6 months", (await page.locator(".web-kbs-recheck input").inputValue()) === "6" && (await selected(2)) === "months");
  check("Save starts disabled", await page.getByRole("button", { name: "Save" }).isDisabled());
  check("Advanced starts closed", (await page.locator(".web-kbs-advanced").getAttribute("aria-expanded")) === "false");
  check("the top bar says Space settings", /Space settings/.test(await text(".web-topbar")));
  await page.screenshot({ path: join(SHOTS, "kbs-plain-1440.png") });

  // ── A bad number refuses to save ─────────────────────────────────────────
  await page.locator(".web-kbs-recheck input").fill("0");
  check("a zero re-check says why", (await page.locator(".web-kbs-recheck [role=alert]").innerText()).length > 0);
  check("…and can't be saved", await page.getByRole("button", { name: "Save" }).isDisabled());
  await page.locator(".web-kbs-recheck input").fill("3");

  // ── Advanced ──────────────────────────────────────────────────────────────
  await page.locator(".web-kbs-advanced").click();
  check("Advanced opens", (await page.locator(".web-kbs-advanced").getAttribute("aria-expanded")) === "true");
  await page.getByRole("button", { name: "+ Add a rule" }).click();
  await page.locator(".web-kbs-rule-fields input").first().fill("Policy");
  await page.locator(".web-kbs-rule-fields input[aria-label='How many']").fill("90");
  await page.locator(".web-kbs-rule-fields select").selectOption("days");
  check("Save waits for the open rule", await page.getByRole("button", { name: "Save" }).isDisabled());
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.getByRole("button", { name: "+ Add a rule" }).click();
  await page.locator(".web-kbs-rule-fields input").first().fill("policy");
  await page.getByRole("button", { name: "Add rule" }).click();
  check("a second rule for the same type is refused", /already has a rule/.test(await text(".web-kbs-types [role=alert]")));
  await page.locator(".web-kbs-rule-fields input").first().fill("Template");
  await page.locator(".web-kbs-rule-fields select").selectOption("never");
  await page.getByRole("button", { name: "Add rule" }).click();
  const rows = page.locator(".web-kbs-table tbody tr");
  check("two type rules show", (await rows.count()) === 2);
  check("…in plain words", /Policy\s+Every 3 months/.test(await rows.nth(0).innerText()) && /Template\s+Never/.test(await rows.nth(1).innerText()));
  await page.locator(".web-kbs-row-control select").nth(3).selectOption("hide");
  const put = page.waitForResponse((r) => r.request().method() === "PUT" && /\/knowledge-bases\/.+\/settings$/.test(r.url()));
  await page.getByRole("button", { name: "Save" }).click();
  check("…the server takes it", (await put).status() === 200);
  await page.locator(".web-kbs-save [role=status]", { hasText: "Saved." }).waitFor({ timeout: 10000 });
  check("the change saves", true);
  const stored = await one(`SELECT recheck_days, overdue_mode FROM knowledge_base_settings WHERE folder_id = $1`, [kb.folder_id]);
  check("…as 90 days and hidden when overdue", stored?.recheck_days === 90 && stored?.overdue_mode === "hide", JSON.stringify(stored));
  const types = (await db.query(`SELECT type_value, recheck_days FROM knowledge_base_type_rules WHERE folder_id = $1 ORDER BY type_value`, [kb.folder_id])).rows;
  check("…with both type rules", JSON.stringify(types) === JSON.stringify([{ type_value: "policy", recheck_days: 90 }, { type_value: "template", recheck_days: null }]), JSON.stringify(types));

  const pageRules = await page.locator(".web-kbs-pages p").innerText();
  check("single-page rules are counted", /pages? ha(s|ve) (its|their) own rule|No page has/.test(pageRules), pageRules);
  if (await page.getByRole("button", { name: "View pages" }).isVisible()) {
    await page.getByRole("button", { name: "View pages" }).click();
    check("…and listed", (await page.locator(".web-kbs-page-list li").count()) > 0);
  }
  await page.locator(".web-kbs-advanced").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, "kbs-advanced-1440.png") });
  // The page scrolls inside its column: a tall window shows the whole form.
  await page.setViewportSize({ width: 1440, height: 1500 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "kbs-advanced-form-1440.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.reload({ waitUntil: "load" });
  await page.locator(".web-kbs-row").first().waitFor({ timeout: 10000 });
  check("the saved re-check holds after a reload", (await page.locator(".web-kbs-recheck input").inputValue()) === "3" && (await selected(2)) === "months");
  check("…with who changed it", /Last changed by /.test(await text(".web-kbs-save")));

  // ── Reviewers from the directory ─────────────────────────────────────────
  await page.getByRole("button", { name: "+ Add" }).first().click();
  await page.getByRole("dialog", { name: "Add a reviewer" }).waitFor();
  await page.screenshot({ path: join(SHOTS, "kbs-add-reviewer-1440.png") });
  await page.getByRole("dialog").getByRole("option").first().click();
  check("adding a reviewer replaces the default", !/leads/.test(await page.locator(".web-kbs-chips").first().innerText()));
  check("…and enables Save", await page.getByRole("button", { name: "Save" }).isEnabled());
  await page.getByRole("button", { name: /^Remove / }).first().click();
  check("removing the last one brings the default back", /People leads · 1/.test(await page.locator(".web-kbs-chips").first().innerText()));
  check("…and nothing is left to save", await page.getByRole("button", { name: "Save" }).isDisabled());

  // ── Phone and dark ───────────────────────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check("390 px: no horizontal scroll", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "kbs-plain-390.png") });
  await page.locator(".web-kbs-advanced").click();
  await page.waitForTimeout(200);
  check("390 px Advanced: no horizontal scroll", await noOverflow(page));
  await page.setViewportSize({ width: 390, height: 2300 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "kbs-advanced-390.png") });
  await page.setViewportSize({ width: 1440, height: 1500 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "kbs-advanced-1440-dark.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });

  // ── Someone who doesn't manage it ────────────────────────────────────────
  if (member) {
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const p2 = await signIn(ctx2, member.email);
    await p2.locator(".web-vault-switch").click();
    await p2.waitForTimeout(300);
    check("a member who isn't a lead gets no Space settings item", (await p2.getByRole("menuitem", { name: "Space settings" }).count()) === 0);
    await p2.keyboard.press("Escape");
    await p2.goto(settingsUrl, { waitUntil: "load" });
    await p2.getByText(/Only workspace owners and admins, or the team's leads/).waitFor({ timeout: 10000 });
    check("…and a plain refusal on the URL", true);
    await ctx2.close();
  }

  if (problems.length > 0) {
    console.log(problems.join("\n"));
    throw new Error(`${problems.length} problem(s) in the browser`);
  }
  console.log(`\nAll checks passed. Screenshots in ${SHOTS}`);
} catch (e) {
  console.error(e);
  try {
    for (const pg of browser?.contexts().flatMap((c) => c.pages()) ?? []) await pg.screenshot({ path: join(SHOTS, "kbs-failure.png") });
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
