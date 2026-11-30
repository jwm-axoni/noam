// Browser run for Vault settings › Connections (picked option B, plus the
// picked "Whose AI people can use" option A; mockups and the parity list in
// docs/design/connections/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-admin-connections.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, then gives the
//    owner a browser sign-in and a member a personal token in this workspace.
//    Skip the demo seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web and NO Ask key.
// 3. Drives headless Chromium:
//    - Vault settings has a Connections row after Service identities;
//    - six cards in two groups, with the server's real status;
//    - Add API key stores the key (encrypted, never shown again) and the card says On;
//    - Set up company sign-in shows this server's redirect and tile addresses;
//    - switching to "Only the company's AI" asks first with the real counts, then
//      signs both tools out on the server;
//    - the owner's own Connections page then shows the lock notice;
//    - dark mode, and 390 px with no horizontal scroll.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-admin-connections).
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_connections";
const PORT = Number(process.env.WEB_E2E_PORT || 4401);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-admin-connections");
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
    ASK_ANTHROPIC_API_KEY: "",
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
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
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
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER.email]);
  const member = await one(
    `SELECT m."userId" AS id FROM member m WHERE m."organizationId" = $1 AND m.role = 'member' ORDER BY m."createdAt" LIMIT 1`,
    [org.id],
  );
  await db.query(`DELETE FROM org_ai_settings WHERE org_id = $1`, [org.id]);
  await db.query(`DELETE FROM "oauthApplication" WHERE "clientId" = 'e2e-aconn-claude'`);
  await db.query(
    `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "userId") VALUES ($1, 'Claude Code', $1, 'http://127.0.0.1/cb', 'public', $2)`,
    ["e2e-aconn-claude", owner.id],
  );
  await db.query(
    `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes, "createdAt", "updatedAt")
     VALUES ('e2e-aconn-t', 'e2e-aconn-a', 'e2e-aconn-r', now() + interval '1 hour', now() + interval '30 days', 'e2e-aconn-claude', $1, 'openid', now(), now())`,
    [owner.id],
  );
  await db.query(`INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ('e2e-aconn-claude', $1, $2)`, [owner.id, org.id]);
  await db.query(`DELETE FROM mcp_tokens WHERE id = 'e2e-aconn-token'`);
  await db.query(
    `INSERT INTO mcp_tokens (id, user_id, organization_id, name, token_hash, token_prefix, kind, created_at)
     VALUES ('e2e-aconn-token', $1, $2, 'laptop', 'e2e-aconn-hash', 'mcp_Ab12…', 'user', now())`,
    [member.id, org.id],
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  await page.goto(`${ORIGIN}/v/demo-vault/settings/general`, { waitUntil: "load" });
  const navRow = page.locator('.web-side-nav-row[href$="/settings/connections"]');
  await navRow.first().waitFor({ timeout: 20000 });
  const order = await page.locator(".web-side-nav-row").allInnerTexts();
  const svc = order.findIndex((t) => t.trim() === "Service identities");
  check("Vault settings has a Connections row after Service identities", svc >= 0 && order[svc + 1]?.trim() === "Connections", JSON.stringify(order));
  await navRow.click();
  await page.waitForURL(/\/settings\/connections$/, { timeout: 10000 });
  await page.getByRole("heading", { name: "Whose AI people can use" }).waitFor({ timeout: 20000 });
  await page.waitForTimeout(300);

  const titles = await page.locator(".web-aconn-card .web-conn-name").allInnerTexts();
  check(
    "six cards in the mockup's order",
    JSON.stringify(titles) === JSON.stringify(["Company sign-in (SSO)", "Account sync (SCIM)", "Google Workspace", "Email and password", "Anthropic", "Company agents"]),
    JSON.stringify(titles),
  );
  const card = (name) => page.locator(".web-aconn-card", { has: page.locator(".web-conn-name", { hasText: new RegExp(`^${name}$`) }) });
  check("Anthropic says Not set up", (await card("Anthropic").locator(".web-admin-pill").innerText()) === "Not set up");
  const note = await page.locator(".web-aconn-note").innerText();
  check("the note counts what a switch would sign out", note.includes("signs out 2 connected tools across 2 people"), note);
  await page.screenshot({ path: join(SHOTS, "admin-connections-1280.png"), fullPage: true });

  // Ask key.
  const KEY = "sk-ant-api03-e2e" + "k".repeat(40) + "WXYZ";
  await card("Anthropic").getByRole("button", { name: "Add API key" }).click();
  const drawer = page.getByRole("dialog");
  await drawer.waitFor({ timeout: 5000 });
  await drawer.getByLabel("API key").fill(KEY);
  await page.screenshot({ path: join(SHOTS, "admin-connections-key-drawer.png") });
  await drawer.getByRole("button", { name: "Save key" }).click();
  await drawer.waitFor({ state: "detached", timeout: 10000 });
  check("after saving, Anthropic says On", (await card("Anthropic").locator(".web-admin-pill").innerText()) === "On");
  const row = await one(`SELECT anthropic_key_enc, anthropic_key_last4 FROM org_ai_settings WHERE org_id = $1`, [org.id]);
  check("…the key is stored encrypted", row.anthropic_key_enc.startsWith("v1:") && !row.anthropic_key_enc.includes(KEY) && row.anthropic_key_last4 === "WXYZ");
  check("…and never drawn on the page", !(await page.content()).includes(KEY.slice(0, 24)));
  const status = await (await fetch(`${ORIGIN}/api/orgs/${org.id}/ask/status`, { headers: { cookie: (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ") } })).json();
  check("…and the Ask is set up", status.configured === true, JSON.stringify(status));
  await card("Anthropic").getByRole("button", { name: "Manage" }).click();
  await drawer.waitFor({ timeout: 5000 });
  check("Manage shows only the key's last four", (await drawer.innerText()).includes("Key ending WXYZ"));
  await drawer.getByRole("button", { name: "Close" }).click();

  // Company sign-in setup.
  await card("Company sign-in \\(SSO\\)").getByRole("button", { name: "Set up" }).click();
  await drawer.waitFor({ timeout: 5000 });
  const sso = await drawer.innerText();
  check("Set up shows this server's redirect and tile addresses", sso.includes(`${ORIGIN}/api/auth/sso/oidc/callback`) && sso.includes(`${ORIGIN}/api/auth/sso/oidc/initiate`), sso.slice(0, 300));
  await drawer.getByRole("button", { name: "Copy Sign-in redirect" }).click();
  await page.waitForTimeout(200);
  check("…and Copy puts the redirect on the clipboard", (await page.evaluate(() => navigator.clipboard.readText())) === `${ORIGIN}/api/auth/sso/oidc/callback`);
  await page.screenshot({ path: join(SHOTS, "admin-connections-sso-drawer.png") });
  await drawer.getByRole("button", { name: "Close" }).click();

  // Whose AI people can use.
  await page.getByRole("radio", { name: /Only the company's AI/ }).check();
  await page.locator(".web-aconn-policy").getByRole("button", { name: "Save" }).click();
  const confirm = page.getByRole("group", { name: "Confirm switch" });
  await confirm.waitFor({ timeout: 5000 });
  check("switching asks first, with the real counts", (await confirm.innerText()).includes("signs out 2 connected tools across 2 people"));
  await page.screenshot({ path: join(SHOTS, "admin-connections-confirm.png") });
  await confirm.getByRole("button", { name: /Switch to the company's AI only/ }).click();
  await page.getByText("Saved. Signed out 2 tools across 2 people.").waitFor({ timeout: 10000 });
  const tok = await one(`SELECT count(*)::int AS n FROM "oauthAccessToken" WHERE "clientId" = 'e2e-aconn-claude'`);
  const per = await one(`SELECT count(*)::int AS n FROM mcp_tokens WHERE id = 'e2e-aconn-token'`);
  check("…then both tools are signed out on the server", tok.n === 0 && per.n === 0, JSON.stringify({ tok, per }));

  // What a person sees now.
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me/connections`, { waitUntil: "load" });
  await page.getByText("Your admin allows only the company's AI").waitFor({ timeout: 20000 });
  const rows = await page.locator("section[aria-labelledby=conn-add] .web-conn-row .web-features-muted").allInnerTexts();
  check("a person's own page shows the lock, with no setup to copy", rows.length === 3 && rows.every((r) => r === "Not available in this workspace") && (await page.locator("section[aria-labelledby=conn-add] code").count()) === 0, JSON.stringify(rows));
  await page.screenshot({ path: join(SHOTS, "your-connections-locked-1280.png"), fullPage: true });

  await page.goto(`${ORIGIN}/v/demo-vault/settings/connections`, { waitUntil: "load" });
  await page.getByRole("heading", { name: "Whose AI people can use" }).waitFor({ timeout: 20000 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "admin-connections-dark-1280.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });

  // Back to allowed, so the demo database is left as the seed made it.
  await page.getByRole("radio", { name: /The company's AI, and their own tools/ }).check();
  await page.locator(".web-aconn-policy").getByRole("button", { name: "Save" }).click();
  await page.getByText("Saved. People can connect their own tools again.").waitFor({ timeout: 10000 });

  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.goto(`${ORIGIN}/v/demo-vault/settings/connections`, { waitUntil: "load" });
  await phone.getByRole("heading", { name: "Whose AI people can use" }).waitFor({ timeout: 20000 });
  await phone.waitForTimeout(300);
  check("at 390 px nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "admin-connections-390.png"), fullPage: true });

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
