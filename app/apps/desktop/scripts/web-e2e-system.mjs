// Browser run for Settings › System (picked option B "one System row with
// tabs", mockups docs/design/system-health/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-system.mjs
//
// 1. Seeds the demo org (WIPES the scratch db; WEB_E2E_SKIP_SEED=1 keeps it),
//    whose showcase writes 29 days of samples, grouped problems and a month
//    of admin changes.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web, the owner named in
//    SYSTEM_ADMIN_EMAILS and STORAGE_LIMIT_GB set.
// 3. As the owner: Overview's yellow line, four cards and two charts; See
//    problems opens Problems, a row opens the drawer with what it means, the
//    fix and the support text, Copy and the log download work, the period and
//    kind filters re-read; the Audit log lists the changes, filters by area and
//    downloads a CSV; Connect monitoring mints a metrics token that /metrics
//    accepts, and the alert switch saves. 390 px: no horizontal scroll on any
//    tab. As an admin NOT in SYSTEM_ADMIN_EMAILS: only the Audit log, with the
//    reason. As a member: no System row, and the routes refuse them. Fails on
//    any uncaught page error, console error or layout problem.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4421).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_system";
const PORT = Number(process.env.WEB_E2E_PORT || 4421);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-system");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MEMBER = { email: "lena@testorg.demo", password: "demopass1234" };
const ADMIN = { email: "marcus@testorg.demo", password: "demopass1234" };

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
// A limit the scratch db is about 60% of, so the Storage card has a forecast to show.
const dbSize = Number((await db.query(`SELECT pg_database_size(current_database()) AS n`)).rows[0].n);
const STORAGE_LIMIT_GB = ((dbSize / 0.6) / 1024 ** 3).toFixed(4);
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
    SYSTEM_ADMIN_EMAILS: OWNER.email,
    STORAGE_LIMIT_GB,
    LOG_FORMAT: "json",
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

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const samples = await one(`SELECT count(*)::int AS n FROM system_samples WHERE run_id = 'demo'`);
  check("seed: 29 days of samples", samples.n >= 29 * 12, String(samples.n));

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light", acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const base = `${ORIGIN}/v/demo-vault/settings/system`;

  // ── the row ────────────────────────────────────────────────────────────────
  await page.goto(base, { waitUntil: "load" });
  await page.locator(".web-system-tiles .web-usage-tile").first().waitFor({ timeout: 20000 });
  const rows = await page.locator("aside").first().innerText();
  check("System sits in the settings list, before Billing", /Features[\s\S]*System[\s\S]*Billing/.test(rows));
  check("…the page says what it is", (await page.locator(".web-system h1").innerText()) === "System" && (await page.locator(".web-system .web-features-lede").innerText()).includes("Admins only"));
  check("…five tabs, Overview open", (await page.getByRole("tab").allInnerTexts()).join("|") === "Overview|Problems|Audit log|Connect monitoring|Search index" && (await page.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")) === "true");

  // ── Overview ───────────────────────────────────────────────────────────────
  const banner = page.locator(".web-system-banner");
  await banner.waitFor();
  check("the yellow line says email is failing in plain words", /Email is failing \(14 today\)\. Everything else is fine\./.test(await banner.innerText()), await banner.innerText());
  const tiles = await page.locator(".web-system-tiles .web-usage-tile").allInnerTexts();
  check("Status, CPU, Memory and Storage cards", tiles.length === 4 && /^Status/.test(tiles[0]) && /^CPU/.test(tiles[1]) && /^Memory/.test(tiles[2]) && /^Storage/.test(tiles[3]), tiles.join(" | ").replace(/\n/g, " "));
  check("…Status names the version and uptime", /Version .+ · up /.test(tiles[0]));
  check("…CPU names the cores and the peak", /of \d+ cores? · peak \d+%/.test(tiles[1]), tiles[1]);
  check("…Storage says when it fills", /of [\d.]+ (GB|MB) · (full in about|\d+%)/.test(tiles[3]), tiles[3]);
  check("…three meters", (await page.locator(".web-system-meter").count()) === 3);
  const charts = await page.locator(".web-system-chart h2").allInnerTexts();
  check("CPU and Storage over 30 days", charts.length === 2 && /^CPU over 3\d days$/.test(charts[0]) && /^Storage over 3\d days$/.test(charts[1]), charts.join(" | "));
  check("…a bar per day", (await page.locator(".web-system-chart").first().locator(".web-usage-bars i").count()) >= 29);
  check("…storage growth and its parts", /^\+.+ in \d+ days · files .+ · database .+$/.test(await page.locator(".web-system-chart-foot").innerText()));
  await page.screenshot({ path: join(SHOTS, "built-optB-1-overview-1280.png") });

  // ── Problems ───────────────────────────────────────────────────────────────
  await banner.getByRole("button", { name: "See problems" }).click();
  check("See problems opens Problems", (await page.getByRole("tab", { name: "Problems" }).getAttribute("aria-selected")) === "true");
  await page.waitForFunction(() => /tab=problems/.test(location.search));
  await page.locator(".web-system-problems tbody tr").first().waitFor({ timeout: 15000 });
  const plist = await page.locator(".web-system-problems tbody tr").allInnerTexts();
  check("the week's problems, errors before warnings", plist.length >= 4 && /^Error/.test(plist[0]) && /^Warning/.test(plist[plist.length - 1]), plist.join(" | ").replace(/\s+/g, " "));
  check("…grouped with a plain title, where and times", plist.some((t) => /Couldn't reach the mail server\s+Email\s+14 today/.test(t)), plist.join(" | "));
  check("…no crash this week", !plist.some((t) => /Crash/.test(t)));
  await page.locator(".web-system-problems").getByRole("button", { name: /Couldn't reach the mail server/ }).click();
  const drawer = page.getByRole("dialog", { name: "Couldn't reach the mail server" });
  await drawer.locator(".web-system-kv").waitFor({ timeout: 15000 });
  const dtext = await drawer.innerText();
  check("the drawer says how often", /14 times today · first .+ · last \d+ min ago/.test(dtext), dtext.split("\n").slice(0, 4).join(" / "));
  check("…where, what it means and the likely fix", /Where\s+Email/.test(dtext) && /What it means\s+Invitations and password resets/.test(dtext) && /Likely fix\s+Check the host and port in SMTP_URL/.test(dtext));
  const support = await drawer.locator(".web-system-code").innerText();
  check("…and support text with the code, no secrets", /^noam .+ · node /.test(support) && /code=ETIMEDOUT/.test(support) && /never included/.test(support), support);
  await page.screenshot({ path: join(SHOTS, "built-optB-2-problems-1280.png") });
  await drawer.getByRole("button", { name: "Copy for support" }).click();
  await drawer.getByRole("button", { name: "Copied" }).waitFor();
  check("Copy for support copies it", (await page.evaluate(() => navigator.clipboard.readText())) === support);
  const [logDl] = await Promise.all([page.waitForEvent("download"), drawer.getByRole("button", { name: "Download last 24h log" }).click()]);
  check("Download last 24h log saves the log", /^noam-log-.+\.ndjson$/.test(logDl.suggestedFilename()), logDl.suggestedFilename());
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  await page.getByLabel("Period").selectOption("30");
  await page.waitForFunction(() => [...document.querySelectorAll(".web-system-problems tbody tr")].some((r) => r.textContent.includes("Crash")), null, { timeout: 15000 });
  const plist30 = await page.locator(".web-system-problems tbody tr").allInnerTexts();
  check("30 days brings in the crash, first", /^Crash\s+Server ran out of memory/.test(plist30[0]), plist30[0]);
  await page.getByLabel("Kind").selectOption("warning");
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll(".web-system-problems tbody tr")];
    return rows.length > 0 && rows.every((r) => r.textContent.startsWith("Warning"));
  }, null, { timeout: 15000 });
  check("All kinds narrows to warnings", (await page.locator(".web-system-problems tbody tr").count()) >= 2);

  // ── Audit log ──────────────────────────────────────────────────────────────
  await page.getByRole("tab", { name: "Audit log" }).click();
  await page.locator(".web-system-audit tbody tr").first().waitFor({ timeout: 15000 });
  const audit = await page.locator(".web-system-audit tbody tr").allInnerTexts();
  check("the month's admin changes, newest first", audit.length >= 10 && /^Today, /.test(audit[0]), `${audit.length}: ${audit[0]}`);
  check("…who, what changed in a sentence, and the area", audit.some((t) => /Demo Owner\s+Created directory sync \(SCIM\) token “Okta”\s+Sign-in/.test(t)), audit[0]);
  check("…Directory sync is a who of its own", audit.some((t) => /Directory sync\s+Removed 3 people/.test(t)));
  check("…the filters", (await page.getByLabel("Who").locator("option").first().innerText()) === "Anyone" && (await page.getByLabel("Area").locator("option").first().innerText()) === "All areas");
  await page.screenshot({ path: join(SHOTS, "built-optB-3-audit-log-1280.png") });
  await page.getByLabel("Area").selectOption("members");
  await page.waitForFunction(() => {
    const pills = [...document.querySelectorAll(".web-system-audit .web-usage-pill")];
    return pills.length > 0 && pills.every((p) => p.textContent === "Members");
  }, null, { timeout: 15000 });
  check("All areas narrows to Members", true);
  const [csvDl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download CSV" }).click()]);
  check("Download CSV saves the audit log", /^noam-audit-log-.+\.csv$/.test(csvDl.suggestedFilename()), csvDl.suggestedFilename());

  // ── Connect monitoring ─────────────────────────────────────────────────────
  await page.getByRole("tab", { name: "Connect monitoring" }).click();
  await page.locator(".web-system-url").waitFor({ timeout: 15000 });
  check("the metrics address is the server's own", (await page.locator(".web-system-url").innerText()) === `${ORIGIN}/metrics`);
  check("…four cards", (await page.locator(".web-system-card h2").allInnerTexts()).join("|") === "Metrics for Grafana, Datadog or Prometheus|Server logs|Alerts|For agents");
  await page.screenshot({ path: join(SHOTS, "built-optB-4-connect-monitoring-1280.png") });
  check("/metrics refuses no token", (await fetch(`${ORIGIN}/metrics`)).status === 401);
  await page.getByRole("button", { name: "Create metrics token" }).click();
  const tok = (await page.getByLabel("New token").innerText()).trim();
  check("Create metrics token shows it once", /^nmx_/.test(tok));
  const metrics = await fetch(`${ORIGIN}/metrics`, { headers: { authorization: `Bearer ${tok}` } });
  check("…and /metrics accepts it", metrics.status === 200 && /noam_/.test(await metrics.text()));
  await page.locator(".web-system-tokens li").filter({ hasText: tok.slice(0, 10) }).waitFor();
  check("…it is listed by prefix", true);
  await page.screenshot({ path: join(SHOTS, "built-optB-4-token-1280.png") });
  await page.getByRole("button", { name: "Done" }).click();
  const onBtn = page.locator(".web-system-card").filter({ hasText: "Alerts" }).getByRole("button", { name: "On" });
  await onBtn.click();
  await page.locator(".web-system-card").filter({ hasText: "Alerts" }).getByRole("button", { name: "Off" }).waitFor();
  await page.waitForTimeout(300);
  check("the alert switch saves", (await one(`SELECT alerts_enabled FROM system_settings`)).alerts_enabled === false);
  await page.getByLabel("Storage alert at").selectOption("90");
  await page.waitForTimeout(500);
  check("…and so does the percent", (await one(`SELECT storage_alert_pct FROM system_settings`)).storage_alert_pct === 90);
  await page.locator(".web-system-card").filter({ hasText: "Alerts" }).getByRole("button", { name: "Off" }).click();
  await onBtn.waitFor();

  // ── 390 px ─────────────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [tab, name] of [["overview", "1-overview"], ["problems", "2-problems"], ["audit", "3-audit-log"], ["monitoring", "4-connect-monitoring"]]) {
    await page.goto(`${base}?tab=${tab}`, { waitUntil: "load" });
    await page.locator(".web-system-panel").waitFor({ timeout: 20000 });
    await page.waitForFunction(() => !document.querySelector(".web-system-panel .web-review-quiet"), null, { timeout: 15000 });
    await page.waitForTimeout(200);
    check(`390 px: ${tab} has no horizontal scroll`, await noOverflow(page));
    await page.screenshot({ path: join(SHOTS, `built-optB-${name}-390.png`) });
  }
  await page.goto(`${base}?tab=problems`, { waitUntil: "load" });
  await page.locator(".web-system-problems").getByRole("button").first().click();
  await page.getByRole("dialog").locator(".web-system-kv").waitFor({ timeout: 15000 });
  check("390 px: the drawer fits", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "built-optB-2-drawer-390.png") });

  // ── an admin the server does not name ──────────────────────────────────────
  const actx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const apage = await signIn(actx, ADMIN);
  checkLayoutOnScreenshots(apage, problems, "admin ");
  await apage.goto(`${base}?tab=overview`, { waitUntil: "load" });
  await apage.locator(".web-system-audit tbody tr").first().waitFor({ timeout: 20000 });
  check("another admin gets only the Audit log and the Search index", (await apage.getByRole("tab").allInnerTexts()).join("|") === "Audit log|Search index");
  check("…with the reason", /SYSTEM_ADMIN_EMAILS/.test(await apage.locator(".web-system-note").innerText()));
  check("…and the server refuses its health", (await apage.request.get(`${ORIGIN}/api/orgs/${org.id}/system/overview`)).status() === 403);
  await apage.screenshot({ path: join(SHOTS, "built-optB-3-audit-only-admin-1280.png") });

  // ── a member ───────────────────────────────────────────────────────────────
  const mctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const mpage = await signIn(mctx, MEMBER);
  const access = await mpage.request.get(`${ORIGIN}/api/orgs/${org.id}/system/access`);
  check("a member is refused the System routes", access.status() === 403);
  const audit403 = await mpage.request.get(`${ORIGIN}/api/orgs/${org.id}/system/audit`);
  check("…the audit log too", audit403.status() === 403);

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  for (const p of browser?.contexts().flatMap((c) => c.pages()) ?? []) {
    await p.screenshot({ path: join(SHOTS, `failure-${Date.now()}.png`) }).catch(() => {});
  }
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
