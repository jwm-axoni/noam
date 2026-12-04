// Browser run for factory review (picked option B, "Draft as a document").
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-factory.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server (factory worker on) with WEB_APP_DIR = ./dist-web,
//    then, through the HTTP API as the owner, makes a "Policy draft" factory
//    writing to HR with a recipe over four seeded notes and submits three
//    requests, which the worker turns into real drafts; a fourth is recorded
//    as failed.
// 3. Drives headless Chromium as the owner: no Automations group until the
//    owner turns it on (Features PUT, then a reload); the Factories row opens the
//    factory on its newest draft; the sidebar groups To review / In progress
//    / Done; the page shows the title, status, inputs, the trail and the four
//    sources with their approval lines; a reject with "Save as eval case" asks
//    for a reason and then keeps one; an approve publishes into HR and opens
//    the note; Retry re-queues the failed one; New request makes a draft.
//    Dark mode and 390 px render without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-factory).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4380).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const pg = createRequire(join(fileURLToPath(new URL("..", import.meta.url)), "..", "server", "package.json"))("pg");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_factory";
const PORT = Number(process.env.WEB_E2E_PORT || 4380);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-factory");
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
    FACTORY_WORKER: "on",
    FACTORY_POLL_MS: "200",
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
const db = new pg.Pool({ connectionString: DATABASE_URL });
const byTitle = Object.fromEntries(seed.notes.map((n) => [n.title, n]));

async function apiAs(cookie, method, path, body) {
  const r = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: { cookie, origin: ORIGIN, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function until(fn, ms = 20000, what = "condition") {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

try {
  await waitForHealth();
  // ── Seed through the API, as the owner ────────────────────────────────────
  const signIn = await fetch(`${ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email: seed.email, password: seed.password }),
  });
  const cookie = (signIn.headers.getSetCookie?.() ?? [signIn.headers.get("set-cookie")]).map((c) => c.split(";")[0]).join("; ");
  check("seed: the owner signs in", signIn.ok && cookie.length > 0, String(signIn.status));
  const { rows: hr } = await db.query("SELECT id FROM folders WHERE vault_id = $1 AND path = 'HR'", [seed.vaultId]);
  const made = await apiAs(cookie, "POST", "/api/factories", {
    vaultId: seed.vaultId,
    name: "Policy draft",
    outputFolderId: hr[0].id,
    recipe: {
      instructions: "Draft a policy from the sources below.",
      sourceSelector: {
        docIds: ["Parental leave", "On-call rota", "Expense reimbursement", "Acceptable use of AI tools"].map((t) => byTitle[t].docId),
      },
      outputTemplate: "# {{inputs.title}}\n\n## Purpose\n\n{{instructions}}\n\n## Sources\n\n{{sources}}\n",
    },
  });
  check("seed: the factory is made", made.status === 201, JSON.stringify(made.body));
  const fid = made.body.factory.id;
  const other = await apiAs(cookie, "POST", "/api/factories", {
    vaultId: seed.vaultId,
    name: "Empty digest",
    outputFolderId: hr[0].id,
    recipe: { instructions: "Nothing yet.", sourceSelector: { docIds: [byTitle["On-call rota"].docId] }, outputTemplate: "# {{inputs.title}}\n" },
  });
  check("seed: a second factory with no requests", other.status === 201, JSON.stringify(other.body));
  const emptyId = other.body.factory.id;
  const submit = (title, extra = {}) =>
    apiAs(cookie, "POST", `/api/factories/${fid}/requests`, { via: "ui", inputs: { title, ...extra }, idempotencyKey: title });
  for (const [t, extra] of [["Hybrid meeting etiquette", {}], ["Expense limits for field sales", {}], ["Remote work policy", { audience: "All staff" }]]) {
    const r = await submit(t, extra);
    check(`seed: "${t}" is submitted`, r.status === 201, JSON.stringify(r.body));
  }
  const drafts = async () => {
    const { rows } = await db.query("SELECT count(*)::int AS n FROM factory_requests WHERE factory_id = $1 AND status = 'draft_ready'", [fid]);
    return rows[0].n;
  };
  await until(async () => (await drafts()) === 3, 30000, "three drafts");
  check("seed: the worker wrote three drafts", true);
  const { rows: owner } = await db.query(`SELECT "userId" AS id FROM member WHERE "organizationId" = $1 AND role = 'owner'`, [seed.orgId]);
  const failedId = "req-failed-sample";
  await db.query(
    `INSERT INTO factory_requests (id, factory_id, submitted_by, submitted_via, inputs, status, recipe_version, attempt_count, max_attempts, last_error, created_at)
     VALUES ($1, $2, $3, 'api', '{"title":"Contractor onboarding"}', 'failed', 1, 3, 3, 'The last attempt stopped without finishing (lease expired)', now() - interval '2 hours')`,
    [failedId, fid, owner[0].id],
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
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

  // ── Automations is off by default (issue #249); the owner turns it on ──────
  // My notes shows once features/me has answered; give the factory list a moment too.
  await page.locator(".web-sec-top .web-side-nav-row", { hasText: "My notes" }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(1500);
  const head = page.locator(".web-sec-head", { hasText: "Automations" });
  check("a new workspace draws no Automations group", (await head.count()) === 0);
  const cfg = await apiAs(cookie, "GET", `/api/orgs/${seed.orgId}/features`);
  const on = await apiAs(cookie, "PUT", `/api/orgs/${seed.orgId}/features`, {
    audiences: [...cfg.body.audiences.filter((a) => a.feature !== "factories_section"), { feature: "factories_section", audience: "everyone" }],
  });
  check("Settings > Features turns Automations on for everyone", on.status === 200, JSON.stringify(on.body).slice(0, 200));
  await page.reload({ waitUntil: "load" });

  // ── Opening the factory ───────────────────────────────────────────────────
  await head.waitFor({ timeout: 15000 });
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
  await page.locator(".web-sections .web-side-nav-row", { hasText: "Policy draft" }).click();
  await page.waitForURL(new RegExp(`/v/sample-org/factories/${fid}/r/`), { timeout: 15000 });
  await page.locator(".web-factory-doc h1").waitFor({ timeout: 15000 });
  check("the factory opens on its newest draft", (await page.locator(".web-factory-doc h1").innerText()) === "Remote work policy");
  const nav = page.locator(".web-factory-nav");
  check("the sidebar names the factory, its folder and recipe", (await nav.innerText()).includes("Writes to HR") && (await nav.innerText()).includes("Recipe v1"));
  check("…with three to review", (await nav.locator(".web-side-label", { hasText: "To review" }).innerText()).toUpperCase().includes("3"));
  check("…and the failed one in progress with Retry", (await nav.locator(".web-factory-row", { hasText: "Contractor onboarding" }).innerText()).includes("Failed · 3 of 3 tries"));

  // ── The draft as a document ───────────────────────────────────────────────
  const meta = await page.locator(".web-factory-meta").innerText();
  check("status, inputs, destination and recipe are shown", /Draft ready/.test(meta) && /audience: All staff/.test(meta) && /HR/.test(meta) && /v1/.test(meta), meta);
  const trail = await page.locator(".web-factory-trail").innerText();
  check("the trail reads submitted → attempt → your review", /Submitted/.test(trail) && /Attempt 1/.test(trail) && /read 4 sources, wrote draft/.test(trail) && /Your review/.test(trail), trail);
  const srcs = await page.locator(".web-factory-sources li").allInnerTexts();
  check("the four sources are listed", srcs.length === 4, srcs.join(" | "));
  check("an edited-since-approval source says which text was used", srcs.some((s) => /On-call rota/.test(s) && /Edited since approval · used approved text/.test(s)), srcs.join(" | "));
  check("an unapproved source says it used live text", srcs.some((s) => /Not approved · used live text/.test(s)));
  check("the draft body renders under the title", await page.locator(".web-factory-reading").getByText("Purpose").first().isVisible());
  check("the title is not repeated in the body", (await page.locator(".web-factory-reading").innerText()).trim().startsWith("Purpose"));
  await page.screenshot({ path: join(SHOTS, "factory-draft.png"), fullPage: true });

  // ── Reject, keeping an eval case ──────────────────────────────────────────
  await nav.locator(".web-factory-row", { hasText: "Expense limits for field sales" }).locator(".web-factory-row-main").click();
  await page.locator(".web-factory-doc h1", { hasText: "Expense limits for field sales" }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Reject" }).click();
  check("a reject that keeps an eval case asks for a reason", await page.getByText("Say what should change, so the eval case can check the next draft.").isVisible());
  await page.getByLabel("Reason, if you reject").fill("Name the per-day limit for meals.");
  await page.getByRole("button", { name: "Reject" }).click();
  await nav.locator(".web-factory-row", { hasText: "Expense limits for field sales" }).filter({ hasText: "Rejected" }).waitFor({ timeout: 10000 });
  check("the rejected request moves to Done", true);
  const { rows: cases } = await db.query("SELECT count(*)::int AS n FROM factory_eval_cases WHERE factory_id = $1", [fid]);
  check("…and is kept as an eval case", cases[0].n === 1);
  await page.locator(".web-factory-banner.is-rejected").waitFor({ timeout: 10000 });
  check("the page says why it was rejected", (await page.locator(".web-factory-banner.is-rejected").innerText()).includes("per-day limit"));
  check("a decided draft has no review footer", (await page.locator(".web-factory-footer").count()) === 0);

  // ── Approve and publish ───────────────────────────────────────────────────
  await nav.locator(".web-factory-row", { hasText: "Remote work policy" }).locator(".web-factory-row-main").click();
  await page.locator(".web-factory-doc h1", { hasText: "Remote work policy" }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Approve & publish to HR" }).click();
  await page.locator(".web-factory-banner", { hasText: "Published to HR" }).waitFor({ timeout: 20000 });
  check("approving publishes into HR", true);
  const { rows: pub } = await db.query(
    "SELECT n.rel_path FROM factory_receipts r JOIN notes n ON n.id = r.note_id JOIN factory_requests q ON q.id = r.request_id WHERE q.factory_id = $1",
    [fid],
  );
  check("…as a note in HR", pub.length === 1 && pub[0].rel_path.startsWith("HR/Remote work policy"), JSON.stringify(pub));
  await page.getByRole("button", { name: "Open the note" }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: join(SHOTS, "factory-approved.png"), fullPage: true });
  await page.getByRole("button", { name: "Open the note" }).click();
  await page.waitForURL(/\/v\/sample-org\/n\//, { timeout: 10000 });
  check("Open the note goes to the published note", true);
  await page.goBack();
  await page.locator(".web-factory-nav").waitFor({ timeout: 10000 });

  // ── Retry and New request ─────────────────────────────────────────────────
  await nav.locator(".web-factory-row", { hasText: "Contractor onboarding" }).getByRole("button", { name: "Retry" }).click();
  await until(async () => {
    const { rows } = await db.query("SELECT status FROM factory_requests WHERE id = $1", [failedId]);
    return rows[0].status !== "failed";
  }, 10000, "the retry");
  check("Retry puts a failed request back in the queue", true);
  await page.getByRole("button", { name: "New request" }).click();
  await page.getByLabel("What should it be called?").fill("Laptop refresh");
  await page.getByRole("button", { name: "Send" }).click();
  await page.locator(".web-factory-doc h1", { hasText: "Laptop refresh" }).waitFor({ timeout: 10000 });
  await page.locator(".web-factory-meta", { hasText: "Draft ready" }).waitFor({ timeout: 20000 });
  check("a new request becomes a draft on screen without a reload", true);

  // ── Switching factories never carries the last one's request over ─────────
  await page.evaluate((url) => {
    history.pushState({}, "", url);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/v/sample-org/factories/${emptyId}`);
  await page.locator(".web-factory-page", { hasText: "No requests yet." }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(800);
  check("opening another factory shows its own (empty) list", new URL(page.url()).pathname === `/v/sample-org/factories/${emptyId}`, page.url());
  await page.evaluate((url) => {
    history.pushState({}, "", url);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/v/sample-org/factories/${fid}`);
  await page.waitForURL(new RegExp(`/v/sample-org/factories/${fid}/r/`), { timeout: 15000 });
  await page.locator(".web-factory-doc h1").first().waitFor({ timeout: 10000 });
  check("…and coming back opens one of this factory's requests", true);

  // ── Dark and phone ────────────────────────────────────────────────────────
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.screenshot({ path: join(SHOTS, "factory-draft-dark.png"), fullPage: true });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(page.url(), { waitUntil: "load" });
  await p2.locator(".web-factory-doc h1").waitFor({ timeout: 15000 });
  await p2.screenshot({ path: join(SHOTS, "factory-phone-390.png"), fullPage: true });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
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
