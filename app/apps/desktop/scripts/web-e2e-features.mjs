// Browser run for Vault settings → Features (picked option B: presets + an
// Advanced table, with Preview as).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-features.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts`, then adds a plain member (Lena Ortiz)
//    in a "Sales" department through the real sign-up route and SQL.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner: Settings in the sidebar opens
//    Features; the preset cards count features and people; a switch in the
//    edited preset saves one PUT (checked in the database) and comes back;
//    a group is given a preset; Preview as shows what Lena's app leaves out
//    and why; a new preset is renamed and deleted; the no-group default
//    moves; an Advanced audience hides a feature in the preview; Automations
//    starts as Nobody and Everyone turns it on in the preview. Then Lena
//    signs in: her Settings link opens her own settings, and Vault settings
//    sends her there instead. Dark mode and
//    390 px render without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-features).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4340).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_features";
const PORT = Number(process.env.WEB_E2E_PORT || 4340);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-features");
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
let browser;
let exitCode = 0;
const LENA = { email: "lena@example.com", password: "sample-password-123", name: "Lena Ortiz" };

async function settled(page) {
  await page.locator(".web-features-status.is-saved, .web-features-status.is-error").waitFor({ timeout: 10000 });
  return page.locator(".web-features-status").innerText();
}
async function presetFeatures(id) {
  const { rows } = await db.query("SELECT features FROM feature_presets WHERE org_id = $1 AND id = $2", [seed.orgId, id]);
  return rows[0]?.features ?? null;
}

try {
  await waitForHealth();
  // A plain member in a Sales department, made the way the app would.
  const signUp = await fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify(LENA),
  });
  check("seed: Lena signs up", signUp.ok, String(signUp.status));
  const lenaId = (await signUp.json()).user.id;
  await db.query(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`, [
    `m-${lenaId}`,
    seed.orgId,
    lenaId,
  ]);
  await db.query(`INSERT INTO groups (id, org_id, name, kind) VALUES ('g-sales', $1, 'Sales', 'department')`, [seed.orgId]);
  await db.query(`INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ('g-sales', $1, 'department', $2)`, [seed.orgId, lenaId]);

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

  // Settings → Features.
  // Settings lives in the space menu (and behind the name at the foot), never as a sidebar row.
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  // Settings lands on General, the first Vault settings row.
  await page.waitForURL(`${ORIGIN}/v/sample-org/settings/general`);
  await page.locator(".web-settings-nav").getByRole("link", { name: "Features" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/settings/features`);
  await page.getByRole("heading", { name: "Features", level: 1 }).waitFor({ timeout: 15000 });
  await page.locator(".web-features-card").first().waitFor();
  check("the sidebar swaps to the settings list", (await page.locator(".web-settings-nav").innerText()).includes("Back to notes"));
  const cardText = await page.locator(".web-features-card:not(.is-new)").allInnerTexts();
  check(
    "three built-in presets with their counts",
    cardText.length === 3 && /Simple\s+3 of 9/.test(cardText[0]) && /Standard\s+6 of 9/.test(cardText[1]) && /Power\s+9 of 9/.test(cardText[2]),
    JSON.stringify(cardText),
  );
  check("Standard is for people in no group (Lena, until Sales gets a preset)", /1 person \+ everyone else/.test(cardText[1]), cardText[1]);
  check("…and says presets do not limit owners and admins, while audiences, overrides and their own choices do", (await page.locator(".web-features-default").innerText()).includes("Presets do not limit owners and admins. Who sees a feature, personal overrides and their own choices still do."));

  // Edit Simple: one switch, one PUT, stored, and back.
  await page.locator(".web-features-card", { hasText: "Simple" }).click();
  const graphSwitch = page.getByRole("switch", { name: "Graph view in Simple" });
  check("Simple's Graph view starts off", (await graphSwitch.getAttribute("aria-checked")) === "false");
  await graphSwitch.click();
  check("a switch saves", (await settled(page)).startsWith("Saved"));
  check("…and turns the feature on in the database", (await presetFeatures("simple")).includes("graph_view"));
  check("…and the card counts it", /4 of 9/.test(await page.locator(".web-features-card", { hasText: "Simple" }).innerText()));
  await graphSwitch.click();
  await page.waitForFunction(() => document.querySelector('[role=switch][aria-label="Graph view in Simple"]')?.getAttribute("aria-checked") === "false");
  check("…and off again", !(await presetFeatures("simple")).includes("graph_view"));

  // Give Sales the Simple preset.
  await page.getByRole("button", { name: /Choose groups/ }).click();
  await page.locator(".web-features-groups").getByLabel("Sales").click();
  await settled(page);
  const { rows: assigned } = await db.query("SELECT preset_id FROM feature_group_presets WHERE org_id = $1 AND group_id = 'g-sales'", [seed.orgId]);
  check("Sales gets Simple", assigned[0]?.preset_id === "simple", JSON.stringify(assigned));
  check("…and the card shows it", /Sales[\s\S]*1 person/.test(await page.locator(".web-features-card", { hasText: "Simple" }).innerText()));

  // Preview as Lena.
  await page.getByRole("button", { name: "Preview as…" }).click();
  const previewPane = page.getByRole("complementary", { name: "Preview as" });
  await previewPane.locator(".web-features-mini").waitFor({ timeout: 10000 });
  await previewPane.locator("select").selectOption({ label: LENA.name });
  await page.waitForFunction(() => document.querySelector(".web-features-preview-sub")?.textContent?.includes("Sales"), null, { timeout: 10000 });
  const pv = await previewPane.innerText();
  check("preview names her group and preset", pv.includes("Sales · Simple"), pv);
  // Automations, Agents and Sources are off by default (issue #249), for her and for admins.
  check("…lists what her app leaves out and why", /Not in Lena's app[\s\S]*Automations section\s+Hidden for everyone/.test(pv) && /Graph view\s+Simple/.test(pv), pv);
  const sections = () => previewPane.locator(".web-features-mini-section").evaluateAll((els) => els.map((e) => e.textContent));
  const s1 = await sections();
  check("…and her sidebar keeps My notes but not Automations", s1.includes("My notes") && !s1.includes("Automations"), JSON.stringify(s1));
  await page.screenshot({ path: join(SHOTS, "features-desktop.png") });

  // Advanced: Personal space for admins only, shown in the preview.
  await page.getByRole("button", { name: /Advanced/ }).click();
  await page.getByLabel("Who sees Personal space (My notes)").selectOption("admins_only");
  await settled(page);
  await page.waitForFunction(() => document.querySelector(".web-features-missing")?.textContent?.includes("Personal space"), null, { timeout: 10000 });
  const pv2 = await previewPane.innerText();
  check("an Advanced audience reaches the preview", /Personal space \(My notes\)\s+Admins only/.test(pv2) && !(await sections()).includes("My notes"), pv2);
  const { rows: aud } = await db.query("SELECT audience FROM feature_audiences WHERE org_id = $1 AND feature = 'personal_space'", [seed.orgId]);
  check("…stored as admins_only", aud[0]?.audience === "admins_only");
  await page.screenshot({ path: join(SHOTS, "features-advanced.png"), fullPage: true });
  await page.getByLabel("Who sees Personal space (My notes)").selectOption("presets");
  await settled(page);
  const { rows: aud2 } = await db.query("SELECT 1 FROM feature_audiences WHERE org_id = $1 AND feature = 'personal_space'", [seed.orgId]);
  check("…and back to presets removes the row", aud2.length === 0);

  // Automations starts hidden for everyone; picking Everyone turns it on, and the preview agrees.
  const whoAutomations = page.getByLabel("Who sees Automations section");
  check("Automations starts as Nobody under Advanced", (await whoAutomations.inputValue()) === "nobody");
  check("…and so do Agents and Sources", (await page.getByLabel("Who sees Agents section").inputValue()) === "nobody" && (await page.getByLabel("Who sees Sources section").inputValue()) === "nobody");
  await whoAutomations.selectOption("everyone");
  await settled(page);
  await page.waitForFunction(() => [...document.querySelectorAll(".web-features-mini-section")].some((e) => e.textContent === "Automations"), null, { timeout: 10000 });
  const { rows: aud3 } = await db.query("SELECT audience FROM feature_audiences WHERE org_id = $1 AND feature = 'factories_section'", [seed.orgId]);
  check("Everyone turns Automations on: stored, and in Lena's preview sidebar", aud3[0]?.audience === "everyone" && (await sections()).includes("Automations"));
  check("…while Agents and Sources stay off", !(await sections()).includes("Agents") && !(await sections()).includes("Sources"));
  await whoAutomations.selectOption("nobody");
  await settled(page);
  await page.waitForFunction(() => ![...document.querySelectorAll(".web-features-mini-section")].some((e) => e.textContent === "Automations"), null, { timeout: 10000 });
  check("…and Nobody hides it again", true);

  // A new preset: rename, then delete.
  await page.getByRole("button", { name: "New preset" }).click();
  const nameField = page.getByLabel("Preset name");
  await nameField.waitFor({ timeout: 10000 });
  check("a new preset opens its name for editing", (await nameField.inputValue()) === "New preset");
  await nameField.fill("power");
  await page.getByRole("button", { name: "Save name" }).click();
  check("a taken name is refused in place", (await page.locator(".web-features-rename [role=alert]").innerText()).includes("already called"));
  await nameField.fill("Field team");
  await page.getByRole("button", { name: "Save name" }).click();
  await page.locator(".web-features-card", { hasText: "Field team" }).waitFor({ timeout: 10000 });
  check("…renamed", (await page.locator(".web-features-card:not(.is-new)").count()) === 4);
  await page.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Yes, delete" }).click();
  await settled(page);
  await page.waitForFunction(() => document.querySelectorAll(".web-features-card:not(.is-new)").length === 3, null, { timeout: 10000 });
  const { rows: customs } = await db.query("SELECT id FROM feature_presets WHERE org_id = $1 AND NOT builtin", [seed.orgId]);
  check("…and deleted", customs.length === 0);

  // The no-group default.
  await page.locator(".web-features-default select").selectOption("simple");
  await settled(page);
  const { rows: def } = await db.query("SELECT default_preset_id FROM feature_settings WHERE org_id = $1", [seed.orgId]);
  check("people in no group can get another preset", def[0]?.default_preset_id === "simple");
  await page.locator(".web-features-default select").selectOption("standard");
  await settled(page);

  // Dark.
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "features-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Phone.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org/settings/features`, { waitUntil: "load" });
  await p2.locator(".web-features-card").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "features-phone-390.png"), fullPage: true });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await phone.close();

  // Lena: Settings is her own page; Vault settings is not offered.
  const lenaCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p3 = await lenaCtx.newPage();
  checkLayoutOnScreenshots(p3, problems, "p3 ");
  p3.on("pageerror", (err) => problems.push(`pageerror(lena): ${err.message}`));
  p3.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(lena): ${msg.text()}`);
  });
  await p3.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await p3.getByLabel("Email").fill(LENA.email);
  await p3.getByLabel("Password").fill(LENA.password);
  await p3.getByRole("button", { name: "Sign in" }).click();
  await p3.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await p3.locator(".web-side-nav").getByRole("link", { name: "Home" }).waitFor({ timeout: 15000 });
  await p3.waitForTimeout(500);
  check("no Settings row in the sidebar", (await p3.locator(".web-sections").getByText("Settings", { exact: true }).count()) === 0);
  await p3.locator(".web-side-top .web-vault-switch").click();
  await p3.getByRole("menuitem", { name: "Your settings", exact: true }).click();
  check("a member's menu says Your settings and opens their own settings", await p3.waitForURL(`${ORIGIN}/v/sample-org/settings/me`, { timeout: 15000 }).then(() => true, () => false));
  await p3.goto(`${ORIGIN}/v/sample-org/settings/features`, { waitUntil: "load" });
  await p3.waitForURL(`${ORIGIN}/v/sample-org/settings/me`, { timeout: 15000 });
  await p3.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 15000 });
  check("…and Vault settings sends a member to their own instead", (await p3.locator(".web-settings-nav").getByText("Workspace settings").count()) === 0);
  await lenaCtx.close();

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
