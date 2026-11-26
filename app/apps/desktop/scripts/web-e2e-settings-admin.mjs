// Browser run for Vault settings option A, PR 1: General, Members and
// Groups & departments.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-settings-admin.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`,
//    then adds, through the real sign-up route and SQL: two members, an
//    identity-provider department (with an `external_id`) holding one of them,
//    a folder grant for it, a plain group, and a SCIM token.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner:
//    - the Vault settings nav lists only the rows whose pages exist, in the
//      picked order, and `/settings` lands on General;
//    - General: Shared is on; picking Read-only asks first (it clears the
//      department's folder grant), Cancel writes nothing, confirming saves and
//      the server reports `readonly`; sign-in methods come from the server;
//      Delete needs the exact name typed (it is never submitted);
//    - Members: the owner row is not editable; filters narrow the table; an
//      invite with a bad address is refused in place, a good one becomes a
//      pending invitation with a copyable link (no mailer here); a role change
//      reaches the server; the row menu removes a member;
//    - Groups & departments: the department shows as provisioned, its folder
//      and members; Add steward and the chip's × write the server's list;
//    - at 390 px each page renders without horizontal scroll, and Groups is a
//      list, then the open group with a way back.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-settings-admin).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4395).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_settings_admin";
const PORT = Number(process.env.WEB_E2E_PORT || 4395);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-settings-admin");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "sample-password-123";
const LENA = { email: "lena@example.com", password: PASSWORD, name: "Lena Ortiz" };
const OLE = { email: "ole@example.com", password: PASSWORD, name: "Ole Hansen" };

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

async function addMember(person, role = "member") {
  const res = await fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify(person),
  });
  check(`seed: ${person.name} signs up`, res.ok, String(res.status));
  const id = (await res.json()).user.id;
  await db.query(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())`, [
    `m-${id}`,
    seed.orgId,
    id,
    role,
  ]);
  return id;
}

const problems = [];
let browser;
let exitCode = 0;
const settingsUrl = (tab) => `${ORIGIN}/v/sample-org/settings/${tab}`;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

try {
  await waitForHealth();
  const lenaId = await addMember(LENA);
  const oleId = await addMember(OLE);
  await db.query(`INSERT INTO groups (id, org_id, name, kind, external_id) VALUES ('d-hr', $1, 'HR', 'department', 'idp-hr')`, [seed.orgId]);
  await db.query(`INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ('d-hr', $1, 'department', $2), ('d-hr', $1, 'department', $3)`, [
    seed.orgId,
    lenaId,
    oleId,
  ]);
  await db.query(`INSERT INTO groups (id, org_id, name, kind) VALUES ('g-lead', $1, 'Leadership', 'group')`, [seed.orgId]);
  await db.query(`INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ('g-lead', $1, 'group', $2)`, [seed.orgId, oleId]);
  const { rows: hr } = await db.query(`SELECT id FROM folders WHERE vault_id = $1 AND path = 'HR'`, [seed.vaultId]);
  check("seed: the vault has an HR folder", hr.length === 1);
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ('s-hr', $1, 'folder', $2, 'group', 'd-hr', 'edit')`,
    [seed.orgId, hr[0].id],
  );
  await db.query(
    `INSERT INTO scim_tokens (id, org_id, name, token_hash, token_prefix, created_by, last_used_at)
     VALUES ('t-idp', $1, 'Identity provider', 'not-a-real-hash', 'scim_sample', NULL, now() - interval '4 minutes')`,
    [seed.orgId],
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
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

  // ── The nav ─────────────────────────────────────────────────────────────
  await page.goto(`${ORIGIN}/v/sample-org/settings`, { waitUntil: "load" });
  await page.waitForURL(settingsUrl("general"), { timeout: 15000 });
  await page.getByRole("heading", { name: "General", level: 1 }).waitFor({ timeout: 15000 });
  const navRows = await page.locator(".web-settings-nav .web-side-nav-row").allInnerTexts();
  check(
    "Vault settings lists the built pages in the picked order, no dead links",
    JSON.stringify(navRows.map((t) => t.trim()).slice(2)) === JSON.stringify(["General", "Members", "Groups & departments", "Governance", "Features"]),
    navRows.join(" | "),
  );

  // ── General ─────────────────────────────────────────────────────────────
  check("the vault name shows read-only", (await page.getByLabel("Vault name").getAttribute("readonly")) !== null);
  check("Shared is on", (await page.getByRole("radio", { name: /Shared/ }).getAttribute("aria-checked")) === "true");
  check("the group-shared item is counted", await page.getByText("1 item is shared with a group or department.").isVisible());
  check("email and password is on", await page.locator(".web-admin-signin tr", { hasText: "Email and password" }).getByText("On").isVisible());
  check("account sync reads Connected", await page.locator(".web-admin-signin tr", { hasText: "Account sync" }).getByText("Connected").isVisible());
  check("…with its last change", await page.getByText("Last change 4 min ago").isVisible());
  await page.screenshot({ path: join(SHOTS, "general-1280.png"), fullPage: true });
  await page.getByRole("radio", { name: /Read-only/ }).click();
  const confirm = page.getByRole("alertdialog");
  await confirm.waitFor({ timeout: 5000 });
  check("a change that clears a group grant asks first", (await confirm.innerText()).includes("1 group or department grant is removed."));
  await page.screenshot({ path: join(SHOTS, "general-confirm-1280.png"), fullPage: true });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM shares WHERE id = 's-hr'`);
    check("Cancel writes nothing", rows[0].n === 1);
  }
  await page.getByRole("radio", { name: /Read-only/ }).click();
  await page.getByRole("button", { name: "Make it Read-only" }).click();
  await page.locator(".web-features-status.is-saved").waitFor({ timeout: 10000 });
  {
    const res = await page.evaluate(async (org) => (await fetch(`/api/orgs/${org}/team-access`)).json(), seed.orgId);
    check("the server now says readonly", res.mode === "readonly", JSON.stringify(res.mode));
    check("…and the department's folder grant was cleared", (res.groupOverrides ?? []).length === 0);
  }
  await page.getByRole("button", { name: /^Delete Sample Org/ }).click();
  const forever = page.getByRole("button", { name: "Delete forever" });
  check("Delete waits for the name", await forever.isDisabled());
  await page.getByLabel(/Type Sample Org to delete it/).fill("Sample Org");
  check("…and the exact name unlocks it", await forever.isEnabled());
  await page.getByRole("button", { name: "Cancel" }).click();
  // Put the grant back for the Groups page.
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ('s-hr', $1, 'folder', $2, 'group', 'd-hr', 'edit')`,
    [seed.orgId, hr[0].id],
  );

  // ── Members ─────────────────────────────────────────────────────────────
  await page.locator(".web-settings-nav").getByRole("link", { name: "Members" }).click();
  await page.waitForURL(settingsUrl("members"), { timeout: 10000 });
  await page.getByRole("heading", { name: "Members", level: 1 }).waitFor({ timeout: 10000 });
  await page.locator(".web-admin-code").waitFor({ timeout: 10000 });
  const owner = page.locator(".web-admin-members tbody tr", { hasText: "(you)" });
  check("the owner row has no role picker", (await owner.locator("select").count()) === 0);
  check("Lena's department shows", await page.locator(".web-admin-members tbody tr", { hasText: "Lena Ortiz" }).getByText("HR").isVisible());
  await page.screenshot({ path: join(SHOTS, "members-1280.png"), fullPage: true });
  await page.getByLabel("Filter by department").selectOption("d-hr");
  check("the department filter narrows the table", (await page.locator(".web-admin-members tbody tr").count()) === 2);
  await page.getByLabel("Filter by department").selectOption("all");
  await page.getByLabel("Search members").fill("ole");
  check("search finds by name", (await page.locator(".web-admin-members tbody tr").count()) === 1);
  await page.getByLabel("Search members").fill("");

  await page.getByRole("button", { name: "Invite people" }).click();
  await page.getByLabel("Email addresses to invite").fill("not-an-address");
  await page.getByRole("button", { name: "Send" }).click();
  check("a bad address is refused in place", await page.getByText("not-an-address isn't an email address.").isVisible());
  await page.getByLabel("Email addresses to invite").fill("new.person@example.com");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("Invited new.person@example.com.").waitFor({ timeout: 10000 });
  check("with no mailer the invite link is offered", (await page.locator(".web-admin-link-row code").innerText()).includes("/invite/"));
  await page.getByRole("tab", { name: /Invitations\s*1/ }).waitFor({ timeout: 10000 });
  check("…and the Invitations tab counts it", true);
  await page.getByRole("tab", { name: /Invitations/ }).click();
  check("the pending invitation is listed", await page.getByText("new.person@example.com").first().isVisible());
  await page.getByRole("tab", { name: /Members/ }).click();

  await page.getByLabel("Role of Ole Hansen").selectOption("admin");
  await page.getByText("Ole Hansen is now an admin.").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT role FROM member WHERE "userId" = $1`, [oleId]);
    check("the role change reached the server", rows[0].role === "admin");
  }
  await page.getByRole("button", { name: "Actions for Lena Ortiz" }).click();
  await page.screenshot({ path: join(SHOTS, "members-menu-1280.png") });
  await page.getByRole("menuitem", { name: "Remove from vault" }).click();
  await page.getByRole("menuitem", { name: "Yes, remove" }).click();
  await page.getByText("Lena Ortiz was removed from Sample Org.").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM member WHERE "userId" = $1`, [lenaId]);
    check("the removal reached the server", rows[0].n === 0);
  }

  // ── Groups & departments ────────────────────────────────────────────────
  await page.locator(".web-settings-nav").getByRole("link", { name: "Groups & departments" }).click();
  await page.waitForURL(settingsUrl("groups"), { timeout: 10000 });
  await page.getByRole("heading", { name: "HR", level: 2 }).waitFor({ timeout: 10000 });
  check("the banner says it is synced", await page.getByText("Synced with your identity provider").isVisible());
  check("the department is marked provisioned", await page.getByText("Provisioned from your identity provider").isVisible());
  check("its folder shows under Has access to", await page.locator(".web-admin-kv dd").getByText("HR").isVisible());
  check("Ole is a member", await page.locator(".web-groups-members").getByText("Ole Hansen").isVisible());
  await page.getByRole("button", { name: "Add steward" }).click();
  await page.locator(".web-admin-picker").getByRole("button", { name: /Ole Hansen/ }).click();
  await page.locator(".web-groups-members").getByText("Steward").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT user_id FROM group_stewards WHERE group_id = 'd-hr'`);
    check("Add steward wrote the server's list", rows.length === 1 && rows[0].user_id === oleId);
  }
  await page.screenshot({ path: join(SHOTS, "groups-1280.png"), fullPage: true });
  await page.getByRole("button", { name: "Remove Ole Hansen as steward" }).click();
  await page.getByRole("button", { name: "Add steward" }).waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM group_stewards WHERE group_id = 'd-hr'`);
    check("× removed the steward", rows[0].n === 0);
  }
  await page.locator(".web-groups-list").getByRole("button", { name: /Leadership/ }).click();
  await page.waitForURL(`${settingsUrl("groups")}/g-lead`, { timeout: 10000 });
  check("a plain group has no stewards", (await page.getByRole("heading", { name: "Stewards" }).count()) === 0);

  // ── 390 px ──────────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["general", "members", "groups"]) {
    await page.goto(settingsUrl(tab), { waitUntil: "load" });
    await page.locator(".web-features h1").waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    check(`${tab} at 390 px has no horizontal scroll`, await noOverflow(page));
    await page.screenshot({ path: join(SHOTS, `${tab}${tab === "groups" ? "-list" : ""}-390.png`), fullPage: true });
  }
  check("on a phone Groups starts as the list", await page.locator(".web-groups-list").isVisible());
  await page.locator(".web-groups-list").getByRole("button", { name: /HR/ }).click();
  await page.waitForURL(`${settingsUrl("groups")}/d-hr`, { timeout: 10000 });
  check("…then the open group, with the list gone", (await page.locator(".web-groups-list").isVisible()) === false);
  check("…and a way back", await page.getByRole("button", { name: "Groups & departments" }).isVisible());
  check("groups detail at 390 px has no horizontal scroll", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "groups-390.png"), fullPage: true });
  await page.getByRole("button", { name: "Groups & departments" }).click();
  await page.waitForURL(settingsUrl("groups"), { timeout: 10000 });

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
