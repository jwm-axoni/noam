// Browser run for Vault settings option A: General, Members, Groups &
// departments (PR 1) and Managed spaces, Service identities, Egress allowlist
// and Billing (PR 2).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-settings-admin.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`,
//    then adds, through the real sign-up route and SQL: two members, an
//    identity-provider department (with an `external_id`) holding one of them,
//    a folder grant for it, a plain group, a SCIM token, an egress allowlist
//    (made-up names) and one refused egress-log row.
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
//    - Groups: a sync token is shown once after Create token, gone after a
//      reload, and Revoke reaches the server; Members reads the join code
//      through the org-scoped `GET /api/orgs/:orgId/join-code`;
//    - Managed spaces: Mark a folder as managed, then the drawer's owning
//      department and model switch save one PUT the server stores;
//    - Egress allowlist: add and remove a model (one full PUT each), the Log
//      tab lists the refusal;
//    - Service identities: create one, its token's plaintext shows once and
//      is gone after a reload (only the prefix stays), revoke token and identity;
//    - Billing: a server with no provider says so plainly;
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

  await db.query(
    `INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'assistant-large'), ($1, 'tool', 'web-search')`,
    [seed.orgId],
  );
  await db.query(
    `INSERT INTO egress_audit (org_id, at, actor_kind, actor_id, action, destination, doc_ids, managed_folder_ids, outcome, reason)
     VALUES ($1, now() - interval '2 hours', 'user', $2, 'public_link', 'public_link', '{}', ARRAY[$3], 'refused', 'managed_space_no_public_link')`,
    [seed.orgId, oleId, hr[0].id],
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await context.newPage();
  const apiCalls = [];
  page.on("request", (req) => apiCalls.push(`${req.method()} ${new URL(req.url()).pathname}`));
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
    "Vault settings lists every page in the picked order",
    JSON.stringify(navRows.map((t) => t.trim()).slice(navRows.findIndex((t) => t.trim() === "General"))) ===
      JSON.stringify(["General", "Members", "Groups & departments", "Managed spaces", "Service identities", "Egress allowlist", "Verification", "Features", "Billing"]),
    navRows.join(" | "),
  );

  // ── General ─────────────────────────────────────────────────────────────
  check("the vault name shows read-only", (await page.getByLabel("Workspace name").getAttribute("readonly")) !== null);
  check("Shared is on", (await page.getByRole("radio", { name: /Shared/ }).getAttribute("aria-checked")) === "true");
  check("the group grant is counted in the confirm's units", await page.getByText("1 group or department grant also applies.").isVisible());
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
  check(
    "the join code comes from the org-scoped route, with no set-active call",
    apiCalls.includes(`GET /api/orgs/${seed.orgId}/join-code`) && !apiCalls.some((c) => c.includes("set-active")),
  );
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
  await page.getByRole("menuitem", { name: "Remove from workspace" }).click();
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

  // ── Sync tokens (on Groups) ─────────────────────────────────────────────
  await page.goto(settingsUrl("groups"), { waitUntil: "load" });
  await page.locator("#sync-tokens").waitFor({ timeout: 10000 });
  await page.getByLabel("Name for a new sync token").fill("Directory sync");
  await page.locator("#sync-tokens").getByRole("button", { name: "Create token" }).click();
  const scimPlain = await page.getByLabel("New token").innerText({ timeout: 10000 });
  check("a new sync token is shown once", scimPlain.startsWith("scim_"), scimPlain.slice(0, 8));
  {
    const { rows } = await db.query(`SELECT token_hash, token_prefix FROM scim_tokens WHERE org_id = $1 AND name = 'Directory sync'`, [seed.orgId]);
    check("…the server keeps only its hash", rows.length === 1 && rows[0].token_hash !== scimPlain && scimPlain.startsWith(rows[0].token_prefix));
  }
  await page.screenshot({ path: join(SHOTS, "groups-synctoken-1280.png"), fullPage: true });
  await page.reload({ waitUntil: "load" });
  await page.locator("#sync-tokens").waitFor({ timeout: 10000 });
  check("…and is gone after a reload", !(await page.locator("body").innerText()).includes(scimPlain));
  const newScim = page.locator("#sync-tokens tbody tr", { hasText: "Directory sync" });
  await newScim.getByRole("button", { name: /^Revoke/ }).click();
  await newScim.getByRole("button", { name: "Yes, revoke" }).click();
  await newScim.waitFor({ state: "detached", timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM scim_tokens WHERE org_id = $1 AND name = 'Directory sync'`, [seed.orgId]);
    check("Revoke removed the sync token", rows[0].n === 0);
  }

  // ── Managed spaces ──────────────────────────────────────────────────────
  await page.locator(".web-settings-nav").getByRole("link", { name: "Managed spaces" }).click();
  await page.waitForURL(settingsUrl("managed"), { timeout: 10000 });
  await page.getByRole("heading", { name: "Managed spaces", level: 1 }).waitFor({ timeout: 10000 });
  check("no folder is managed yet", await page.getByText("No folder is managed yet.").isVisible());
  await page.getByRole("button", { name: "Mark a folder as managed" }).click();
  await page.getByLabel("Folder", { exact: true }).selectOption({ label: "HR" });
  await page.getByRole("button", { name: "Mark as managed" }).click();
  await page.getByText("Saved · folder is now managed").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT allowed_models FROM managed_folders WHERE folder_id = $1`, [hr[0].id]);
    check("Mark as managed stored the folder, following the allowlist", rows.length === 1 && rows[0].allowed_models === null);
  }
  const hrRow = page.locator(".web-admin-managed tbody tr", { hasText: "HR" });
  check("the row lists the allowlist's model", await hrRow.getByText("assistant-large").isVisible());
  check("the footer counts this week's refusals", await page.getByText("1 refusal this week").isVisible());
  await hrRow.getByRole("button", { name: "Edit HR" }).click();
  const drawer = page.getByRole("dialog", { name: "HR" });
  await drawer.waitFor({ timeout: 5000 });
  await drawer.getByLabel("Owning department").selectOption("d-hr");
  check("the note names the owner", await drawer.getByText("Teams other than HR can't be given access").isVisible());
  await drawer.getByRole("switch", { name: "Allow assistant-large here" }).click();
  await page.screenshot({ path: join(SHOTS, "managed-drawer-1280.png") });
  await drawer.getByRole("button", { name: "Save" }).click();
  await page.getByText("Saved · HR", { exact: true }).waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT owner_group_id, allowed_models, allowed_tools FROM managed_folders WHERE folder_id = $1`, [hr[0].id]);
    check(
      "Save stored the owner and the narrowed lists",
      rows[0].owner_group_id === "d-hr" && rows[0].allowed_models.length === 0 && rows[0].allowed_tools === null,
      JSON.stringify(rows[0]),
    );
  }
  check("the row now says AI can't read it", await hrRow.getByText("None — AI can't read this folder").isVisible());
  // Stop managing asks first, and Keep managing leaves the space as it was.
  await hrRow.getByRole("button", { name: "Edit HR" }).click();
  await drawer.waitFor({ timeout: 5000 });
  await drawer.getByRole("button", { name: "Stop managing" }).click();
  check("Stop managing asks first", await drawer.getByText("unapproved AI will be allowed here again").isVisible());
  await drawer.getByRole("button", { name: "Keep managing" }).click();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await drawer.waitFor({ state: "detached", timeout: 5000 });
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM managed_folders WHERE folder_id = $1`, [hr[0].id]);
    check("…and Keep managing kept it", rows[0].n === 1);
  }
  await page.screenshot({ path: join(SHOTS, "managed-1280.png"), fullPage: true });

  // ── Egress allowlist ────────────────────────────────────────────────────
  await page.locator(".web-settings-nav").getByRole("link", { name: "Egress allowlist" }).click();
  await page.waitForURL(settingsUrl("egress"), { timeout: 10000 });
  await page.getByRole("heading", { name: "Egress allowlist", level: 1 }).waitFor({ timeout: 10000 });
  check("the model is listed", await page.locator(".web-admin-allow").getByText("assistant-large").isVisible());
  check("the refusal shows under Recent refusals", await page.getByRole("table", { name: "Recent refusals" }).getByText("Refused").isVisible());
  // Another tab adds a model after this page loaded: this page's add must keep it.
  await db.query(`INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'other-tab-model')`, [seed.orgId]);
  await page.getByRole("button", { name: "Add model or tool" }).click();
  await page.getByLabel("Model name").fill("summarizer-v2");
  await page.getByRole("button", { name: "Add model", exact: true }).click();
  await page.getByText("Saved · summarizer-v2 added").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT name FROM egress_allowlist WHERE org_id = $1 AND kind = 'model' ORDER BY name`, [seed.orgId]);
    check(
      "the add reached the server and kept another tab's model",
      JSON.stringify(rows.map((r) => r.name)) === '["assistant-large","other-tab-model","summarizer-v2"]',
      JSON.stringify(rows.map((r) => r.name)),
    );
  }
  check("the page shows the server's list, other tab included", await page.locator(".web-admin-allow").getByText("other-tab-model").isVisible());
  // Remove always asks first (nothing uses other-tab-model, so it is the plain question); Keep keeps it.
  const allowCount = async (name) =>
    (await db.query(`SELECT count(*)::int AS n FROM egress_allowlist WHERE org_id = $1 AND name = $2`, [seed.orgId, name])).rows[0].n;
  await page.getByRole("button", { name: "Remove other-tab-model" }).click();
  await page.getByRole("button", { name: "Yes, remove other-tab-model" }).waitFor({ timeout: 10000 });
  check(
    "Remove asks first, even for a model nothing uses",
    (await page.locator(".web-admin-allow .web-admin-confirm-inline").innerText()).includes("Remove other-tab-model? Once it's off the list"),
  );
  check("…and nothing is removed yet", (await allowCount("other-tab-model")) === 1);
  await page.locator(".web-admin-allow .web-admin-confirm-inline").getByRole("button", { name: "Keep" }).click();
  check("Keep closes the question", (await page.locator(".web-admin-allow .web-admin-confirm-inline").count()) === 0);
  check("…and keeps the model", (await allowCount("other-tab-model")) === 1);
  await page.getByRole("button", { name: "Remove other-tab-model" }).click();
  await page.getByRole("button", { name: "Yes, remove other-tab-model" }).click();
  await page.getByText("Saved · other-tab-model removed").waitFor({ timeout: 10000 });
  await page.screenshot({ path: join(SHOTS, "egress-1280.png"), fullPage: true });
  await page.getByRole("button", { name: "Remove summarizer-v2" }).click();
  await page.getByRole("button", { name: "Yes, remove summarizer-v2" }).click();
  await page.getByText("Saved · summarizer-v2 removed").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM egress_allowlist WHERE org_id = $1 AND name = 'summarizer-v2'`, [seed.orgId]);
    check("the remove reached the server", rows[0].n === 0);
  }
  await page.getByRole("tab", { name: /Log/ }).click();
  check("the Log tab lists the refusal", await page.getByRole("table", { name: "Egress log" }).getByText("Refused").isVisible());
  await page.screenshot({ path: join(SHOTS, "egress-log-1280.png"), fullPage: true });
  // "Add model or tool" from the Log moves to Models with the form still open.
  await page.getByRole("button", { name: "Add model or tool" }).click();
  check("Add from the Log opens Models", (await page.getByRole("tab", { name: /Models/ }).getAttribute("aria-selected")) === "true");
  check("and keeps the add form open", await page.getByLabel("Model name").isVisible());
  await page.getByRole("button", { name: "Cancel" }).click();

  // ── Service identities ──────────────────────────────────────────────────
  await page.locator(".web-settings-nav").getByRole("link", { name: "Service identities" }).click();
  await page.waitForURL(settingsUrl("service"), { timeout: 10000 });
  await page.getByRole("heading", { name: "Service identities", level: 1 }).waitFor({ timeout: 10000 });
  check("no service identities yet", await page.getByText("No service identities yet.").isVisible());
  await page.getByRole("button", { name: "New service identity" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Handbook bot");
  await page.getByLabel("Add a folder it can reach").selectOption({ label: "HR" });
  await page.getByRole("form", { name: "New service identity" }).getByRole("button", { name: "Create" }).click();
  await page.getByRole("heading", { name: "Handbook bot · tokens" }).waitFor({ timeout: 10000 });
  const { rows: svc } = await db.query(`SELECT id FROM service_identities WHERE org_id = $1 AND name = 'Handbook bot'`, [seed.orgId]);
  check("the identity reached the server", svc.length === 1);
  await page.getByRole("button", { name: "Create token" }).click();
  await page.getByRole("form", { name: "Create token" }).getByRole("button", { name: "Create" }).click();
  const svcPlain = await page.getByLabel("New token").innerText({ timeout: 10000 });
  check("the new token is shown once", svcPlain.startsWith("svc_"), svcPlain.slice(0, 6));
  check("…with the model it declares", await page.getByText("Declared model:").isVisible());
  {
    const { rows } = await db.query(`SELECT token_hash, model FROM service_tokens WHERE identity_id = $1`, [svc[0].id]);
    check("…the server keeps only its hash", rows.length === 1 && rows[0].token_hash !== svcPlain && rows[0].model === "assistant-large");
  }
  // The token is live in this run, so it is masked in the picture.
  await page.screenshot({ path: join(SHOTS, "service-token-1280.png"), fullPage: true, mask: [page.getByLabel("New token")] });
  await page.reload({ waitUntil: "load" });
  await page.getByRole("heading", { name: "Handbook bot · tokens" }).waitFor({ timeout: 10000 });
  check("…and is gone after a reload", !(await page.locator("body").innerText()).includes(svcPlain));
  check("the table shows the declared model", await page.locator(".web-admin-agents").getByText("assistant-large").isVisible());
  // An agent grant given in a page's Access panel shows under Can reach too.
  {
    const { rows: part } = await db.query(`SELECT participant_id FROM service_identities WHERE id = $1`, [svc[0].id]);
    const { rows: note } = await db.query(`SELECT id, rel_path FROM notes WHERE vault_id = $1 AND deleted_at IS NULL ORDER BY rel_path LIMIT 1`, [seed.vaultId]);
    await db.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('s-agent-note', $1, 'file', $2, 'agent', $3, 'view')`,
      [seed.orgId, note[0].id, part[0].participant_id],
    );
    await page.reload({ waitUntil: "load" });
    await page.getByRole("heading", { name: "Handbook bot · tokens" }).waitFor({ timeout: 10000 });
    const stem = note[0].rel_path.split("/").pop().replace(/\.md$/i, "");
    const chip = page.locator(".web-admin-agents .web-admin-chip", { hasText: stem });
    check("Can reach lists the note given in Access", (await chip.count()) === 1 && (await chip.getAttribute("title")) === "Given in Access · View", stem);
  }
  await page.screenshot({ path: join(SHOTS, "service-1280.png"), fullPage: true });
  await page.locator(".web-admin-tokens").getByRole("button", { name: /^Revoke svc_/ }).click();
  await page.locator(".web-admin-tokens").getByRole("button", { name: "Yes, revoke" }).click();
  await page.getByText("No live tokens.").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT revoked_at FROM service_tokens WHERE identity_id = $1`, [svc[0].id]);
    check("token revoke reached the server", rows[0].revoked_at !== null);
  }
  await page.getByRole("button", { name: "Revoke identity" }).click();
  await page.getByRole("button", { name: "Yes, revoke Handbook bot" }).click();
  await page.getByText("No service identities yet.").waitFor({ timeout: 10000 });
  {
    const { rows } = await db.query(`SELECT revoked_at FROM service_identities WHERE id = $1`, [svc[0].id]);
    check("identity revoke reached the server", rows[0].revoked_at !== null);
  }

  // ── Billing ─────────────────────────────────────────────────────────────
  await page.locator(".web-settings-nav").getByRole("link", { name: "Billing" }).click();
  await page.waitForURL(settingsUrl("billing"), { timeout: 10000 });
  await page.getByText("Billing isn't set up on this server.").waitFor({ timeout: 10000 });
  check("a server with no provider says so plainly", true);
  await page.screenshot({ path: join(SHOTS, "billing-off-1280.png"), fullPage: true });

  // ── 390 px ──────────────────────────────────────────────────────────────

  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["general", "members", "groups", "managed", "service", "egress", "billing"]) {
    await page.goto(settingsUrl(tab), { waitUntil: "load" });
    await page.locator(".web-features h1").waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    check(`${tab} at 390 px has no horizontal scroll`, await noOverflow(page));
    await page.screenshot({ path: join(SHOTS, `${tab}${tab === "groups" ? "-list" : ""}-390.png`), fullPage: true });
  }
  await page.goto(settingsUrl("groups"), { waitUntil: "load" });
  await page.locator(".web-features h1").waitFor({ timeout: 10000 });
  await page.waitForTimeout(300);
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
