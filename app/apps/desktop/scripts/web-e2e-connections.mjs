// Browser run for Your settings › Connections (picked option B, mockups and
// the parity list in docs/design/connections/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-connections.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, then gives the
//    owner a browser sign-in (an OAuth client, as Claude Code leaves one), a
//    sign-in bound to ANOTHER workspace (must not show) and an older personal
//    token. Skip the demo seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium:
//    - the sidebar's Your settings has a Connections row that opens the page;
//    - Connected lists exactly the owner's sign-in and token for this workspace;
//    - Add a tool shows Claude Code / Codex / Claude Desktop / Another tool,
//      each with this server's /api/mcp address, and Copy puts it on the clipboard;
//    - Disconnect asks first, then the sign-in is gone (server rows too);
//    - dark mode, and 390 px with no horizontal scroll.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-connections).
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
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-connections");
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
  // A second workspace the owner is in, so a sign-in bound there must not show here.
  await db.query(`INSERT INTO organization (id, name, slug, "createdAt") VALUES ('e2e-conn-other', 'Other', 'e2e-conn-other', now()) ON CONFLICT DO NOTHING`);
  await db.query(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ('e2e-conn-m', 'e2e-conn-other', $1, 'member', now()) ON CONFLICT DO NOTHING`, [owner.id]);
  const signin = async (clientId, name, orgId, ageDays) => {
    await db.query(`DELETE FROM "oauthApplication" WHERE "clientId" = $1`, [clientId]);
    await db.query(
      `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "userId") VALUES ($1, $2, $1, 'http://127.0.0.1/cb', 'public', $3)`,
      [clientId, name, owner.id],
    );
    await db.query(
      `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes, "createdAt", "updatedAt")
       VALUES ($1 || '-t', $1 || '-a', $1 || '-r', now() + interval '1 hour', now() + interval '30 days', $1, $2, 'openid', now() - ($3 || ' days')::interval, now() - interval '4 minutes')`,
      [clientId, owner.id, String(ageDays)],
    );
    await db.query(`INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ($1, $2, $3)`, [clientId, owner.id, orgId]);
  };
  await signin("e2e-conn-claude", "Claude Code", org.id, 2);
  await signin("e2e-conn-elsewhere", "Elsewhere tool", "e2e-conn-other", 5);
  await db.query(`DELETE FROM mcp_tokens WHERE id = 'e2e-conn-token'`);
  await db.query(
    `INSERT INTO mcp_tokens (id, user_id, organization_id, name, token_hash, token_prefix, kind, created_at, last_used_at, last_client)
     VALUES ('e2e-conn-token', $1, $2, 'laptop', 'e2e-hash-not-a-token', 'mcp_Xy12…', 'user', now() - interval '9 days', now() - interval '1 day', 'codex-cli/1.2')`,
    [owner.id, org.id],
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  await page.goto(`${ORIGIN}/v/demo-vault/settings/me`, { waitUntil: "load" });
  // Your settings' row (Vault settings has its own Connections row too).
  const navRow = page.locator('.web-side-nav-row[href$="/settings/me/connections"]');
  await navRow.first().waitFor({ timeout: 20000 });
  check("Your settings has a Connections row", (await navRow.count()) === 1);
  await navRow.click();
  await page.waitForURL(/\/settings\/me\/connections$/, { timeout: 10000 });
  await page.getByRole("heading", { name: "Connected" }).waitFor({ timeout: 20000 });
  await page.waitForTimeout(300);

  const connected = page.locator("section[aria-labelledby=conn-connected] .web-conn-row");
  const names = await connected.locator(".web-conn-name").allInnerTexts();
  check("Connected lists the sign-in and the token for this workspace only", names.length === 2 && names[0] === "Claude Code" && names[1].startsWith("laptop · token mcp_Xy12"), JSON.stringify(names));
  const meta = await connected.first().locator(".web-features-muted").innerText();
  check("…a sign-in says when it signed in and was last active", /^Signed in \w{3} \d+ · last active 4m ago · works as you$/.test(meta), meta);
  check("…the row is active in the sidebar", (await navRow.getAttribute("aria-current")) === "page");

  const add = page.locator("section[aria-labelledby=conn-add] .web-conn-row");
  const tools = await add.locator(".web-conn-name").allInnerTexts();
  check("Add a tool lists the four setups in order", JSON.stringify(tools) === JSON.stringify(["Claude Code", "Codex", "Claude Desktop and Cowork", "Another tool"]), JSON.stringify(tools));
  const cmd = await add.first().locator("code").innerText();
  check("…Claude Code's commands name this server and sign in", cmd === `claude mcp add --transport http noam ${ORIGIN}/api/mcp\nclaude mcp login noam`, cmd);
  await page.screenshot({ path: join(SHOTS, "connections-1280.png"), fullPage: true });

  await add.first().getByRole("button", { name: /Copy/ }).click();
  await page.waitForTimeout(200);
  check("Copy puts the command on the clipboard", (await page.evaluate(() => navigator.clipboard.readText())) === cmd);
  check("…and says Copied", (await add.first().getByRole("button", { name: /Copy/ }).innerText()).includes("Copied"));

  // Disconnect asks first.
  await connected.first().getByRole("button", { name: "Disconnect" }).click();
  const confirm = connected.first().locator(".web-conn-confirm");
  await confirm.waitFor({ timeout: 5000 });
  check("Disconnect asks first", /^Sign Claude Code out of this workspace\?/.test(await confirm.innerText()));
  await page.screenshot({ path: join(SHOTS, "connections-confirm-1280.png") });
  await confirm.getByRole("button", { name: "Disconnect" }).click();
  await page.waitForFunction(() => document.querySelectorAll("section[aria-labelledby=conn-connected] .web-conn-row").length === 1, null, { timeout: 10000 });
  const left = await one(`SELECT count(*)::int AS n FROM "oauthAccessToken" WHERE "clientId" = 'e2e-conn-claude'`);
  const other = await one(`SELECT count(*)::int AS n FROM "oauthAccessToken" WHERE "clientId" = 'e2e-conn-elsewhere'`);
  check("…then the sign-in is gone, here and on the server", left.n === 0, JSON.stringify(left));
  check("…and the other workspace's sign-in is untouched", other.n === 1);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "connections-dark-1280.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });

  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.goto(`${ORIGIN}/v/demo-vault/settings/me/connections`, { waitUntil: "load" });
  await phone.getByRole("heading", { name: "Add a tool" }).waitFor({ timeout: 20000 });
  await phone.waitForTimeout(300);
  check("at 390 px nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "connections-390.png"), fullPage: true });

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
