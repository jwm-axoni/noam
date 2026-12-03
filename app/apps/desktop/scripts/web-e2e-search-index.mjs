// Browser run for Settings › System › Search index (issue #201; picked option B,
// a fifth System tab, plus option A's Index progress bar; parity list in
// docs/design/meaning-search/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-search-index.mjs
//
// 1. Seeds the demo org (WIPES the scratch db; WEB_E2E_SKIP_SEED=1 keeps it).
// 2. Starts a stand-in OpenAI-compatible /embeddings endpoint on loopback (it
//    answers fixed vectors, can be slowed down, and can refuse the key), and
//    the real server with the owner in SYSTEM_ADMIN_EMAILS.
// 3. As the owner: the first-run notice and "Not configured"; Re-index fills
//    the passage index; the built-in model's explanation; External with an
//    endpoint, model and key turns meaning search on with no confirm (nothing
//    to lose), the progress bar, stats and per-collection table move, and the
//    key is stored encrypted and never returned; a model change asks first;
//    a refused key shows in plain words; turning off asks first with the grace
//    days, the paused banner's Resume turns it back on. 1280 and 390, light
//    and dark. As an admin NOT in SYSTEM_ADMIN_EMAILS: the tab and the provider,
//    a plain note where the counts live, no error. As a member: refused.
//    Fails on any uncaught page error, console error or layout problem.
//
//    When the scratch db has no pgvector, it first proves the keyword-only
//    states (the notice, "Missing", "Keyword only · no pgvector"), then installs
//    the extension through WEB_E2E_PG_SUPERUSER_URL and carries on.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4631),
//      WEB_E2E_PG_SUPERUSER_URL (the same db as a superuser, when pgvector is not installed).

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_search_index";
const PORT = Number(process.env.WEB_E2E_PORT || 4631);
const EMBED_PORT = PORT + 8;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-search-index");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const ADMIN = { email: "marcus@testorg.demo", password: "demopass1234" };
const MEMBER = { email: "lena@testorg.demo", password: "demopass1234" };
const KEY = "demo-embed-token-one";

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function run(args) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], { cwd: serverDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    process.exit(1);
  }
}
run(["src/db/migrate.ts"]);
if (process.env.WEB_E2E_SKIP_SEED !== "1") run(["scripts/demo/seed-demo-org.ts", "--reset"]);

// ── the stand-in endpoint ────────────────────────────────────────────────────
const fake = { mode: "ok", delayMs: 0, calls: 0, keys: new Set() };
const DIM = 16;
const embedServer = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    fake.calls++;
    fake.keys.add(req.headers.authorization ?? "");
    if (fake.delayMs) await new Promise((r) => setTimeout(r, fake.delayMs));
    if (fake.mode === "401" || req.headers.authorization !== `Bearer ${fake.key ?? KEY}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end('{"error":"bad key"}');
    }
    const input = JSON.parse(body).input;
    const data = input.map((t, index) => ({ index, embedding: Array.from({ length: DIM }, (_, i) => ((t.length * (i + 1)) % 97) / 97 + 0.01) }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data }));
  });
});
await new Promise((r) => embedServer.listen(EMBED_PORT, "127.0.0.1", r));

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
    SYSTEM_ADMIN_EMAILS: OWNER.email,
    EMBEDDINGS_POLL_MS: "500",
    EMBEDDINGS_BATCH_PAUSE_MS: "0",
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

async function until(fn, what, ms = 60000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${what}`);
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

async function shots(page, name, url) {
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ]) {
    for (const scheme of ["light", "dark"]) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: scheme });
      if (url) await page.goto(url, { waitUntil: "load" });
      await page.locator(".web-search-head").waitFor({ timeout: 20000 });
      await page.waitForFunction(() => !document.querySelector(".web-system-panel .web-review-quiet"), null, { timeout: 20000 });
      await page.waitForTimeout(250);
      check(`${name} ${w} ${scheme}: no horizontal scroll`, await noOverflow(page));
      const clipped = await page.evaluate(() => {
        const bar = document.querySelector(".web-system-tabs")?.getBoundingClientRect();
        return [...document.querySelectorAll(".web-system-tabs [role=tab]")].filter((t) => t.getBoundingClientRect().right > (bar?.right ?? 0) + 0.5).length;
      });
      check(`${name} ${w} ${scheme}: every tab fits`, clipped === 0, String(clipped));
      await page.evaluate(() => document.querySelector(".web-features-crumb")?.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: join(SHOTS, `built-${name}-${w}-${scheme}.png`) });
      // The page scrolls inside its column, so the cards below get a shot of their own.
      const lower = page.locator(".web-search-progress, .web-search-hidden").first();
      if (await lower.count()) {
        await lower.scrollIntoViewIfNeeded();
        await page.evaluate(() => document.querySelector(".web-search-progress, .web-search-hidden")?.scrollIntoView({ block: "start" }));
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(SHOTS, `built-${name}-${w}-${scheme}-lower.png`) });
      }
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const hadPgvector = (await one(`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS ok`)).ok;
  if (!hadPgvector && !process.env.WEB_E2E_PG_SUPERUSER_URL) throw new Error("pgvector is not installed: set WEB_E2E_PG_SUPERUSER_URL so the run can install it halfway");
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const base = `${ORIGIN}/v/demo-vault/settings/system`;
  const tabUrl = `${base}?tab=search`;
  const api = (path, init) => page.request.fetch(`${ORIGIN}/api/orgs/${org.id}${path}`, init);

  // ── first run ────────────────────────────────────────────────────────────
  await page.goto(base, { waitUntil: "load" });
  await page.getByRole("tab").first().waitFor({ timeout: 20000 });
  check("five tabs, Search index last", (await page.getByRole("tab").allInnerTexts()).join("|") === "Overview|Problems|Audit log|Connect monitoring|Search index");
  const rows = await page.locator("aside").first().innerText();
  check("no new settings row (System is one row)", (rows.match(/Search index/g) ?? []).length === 0);
  await page.getByRole("tab", { name: "Search index" }).click();
  await page.waitForFunction(() => /tab=search/.test(location.search));
  await page.locator(".web-search-head").waitFor({ timeout: 20000 });
  check("the pill says Not configured", (await page.locator(".web-search-badge").first().innerText()) === "Not configured");
  check("the first-run notice says nothing is embedded", /Nothing is embedded until an admin picks a provider/.test(await page.locator(".web-search-card").innerText()));
  check("Off · Built-in local · External", (await page.getByRole("radio").allInnerTexts()).join("|") === "Off|Built-in local|External");
  check("…Off picked", (await page.getByRole("radio", { name: "Off" }).getAttribute("aria-checked")) === "true");
  await page.locator(".web-search-progress").waitFor({ timeout: 20000 });
  check("Index progress with Re-index and the MCP tool", /Index progress/.test(await page.locator(".web-search-progress").innerText()) && /MCP: get_index_health/.test(await page.locator(".web-search-progress").innerText()));
  check("four stats", (await page.locator(".web-search-stats small").allInnerTexts()).join("|") === "Embedded|Pending|Egress-skipped|Vector store");
  check(`…the vector store says ${hadPgvector ? "pgvector" : "Missing"}`, (await page.locator(".web-search-stats .web-usage-tile").nth(3).innerText()).includes(hadPgvector ? "pgvector" : "Missing"));
  if (!hadPgvector) check("…and the card says keyword search stays on without pgvector", /pgvector extension is not installed.*Keyword search stays on/.test(await page.locator(".web-search-card").innerText()));
  check("the per-collection table names the collection", (await page.locator(".web-search-table tbody tr").first().innerText()).includes("Demo"), await page.locator(".web-search-table tbody tr").first().innerText());

  // Re-index fills the passage index.
  await page.getByRole("button", { name: "Re-index", exact: true }).click();
  await page.locator(".web-search-queued").waitFor({ timeout: 15000 });
  check("Re-index says what it did", /Re-indexing 1 collection|Already indexing/.test(await page.locator(".web-search-queued").innerText()), await page.locator(".web-search-queued").innerText());
  const chunked = await until(async () => {
    const r = await one(`SELECT count(*)::int AS n FROM note_chunks`);
    const job = await one(`SELECT status FROM chunk_backfill LIMIT 1`);
    return r.n > 100 && job?.status === "done" ? r.n : null;
  }, "the passage backfill", 240000);
  check("…the backfill wrote passages", chunked > 100, String(chunked));
  await page.goto(tabUrl, { waitUntil: "load" });
  await page.locator(".web-search-table tbody tr").first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => /0 \/ [1-9][\d,]* passages/.test(document.querySelector(".web-search-count")?.textContent ?? ""), null, { timeout: 20000 });
  check("…the table says Indexed", /Indexed/.test(await page.locator(".web-search-table tbody tr").first().innerText()));

  // A finished backfill that left pages behind never reads as Indexed (#253).
  await db.query(`UPDATE chunk_backfill SET failed = 3, last_error = 'chunk_failed:EIO'`);
  await page.goto(tabUrl, { waitUntil: "load" });
  const vaultRow = page.locator(".web-search-table tbody tr").first();
  await vaultRow.waitFor({ timeout: 20000 });
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate(() => document.querySelector(".web-search-vaults")?.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    check(`partial ${w}: no horizontal scroll`, await noOverflow(page));
    await page.screenshot({ path: join(SHOTS, `built-partial-${w}-light.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  const partial = await vaultRow.innerText();
  check("a finished backfill with failed pages says Failed, never Indexed", /Failed/.test(partial) && !/Indexed/.test(partial), partial);
  check("…and how many pages failed", /3 pages couldn't be split into passages/.test(partial), partial);
  await db.query(`UPDATE chunk_backfill SET failed = 0, last_error = NULL`);
  await shots(page, "1-first-run", tabUrl);

  // The built-in model, explained (not saved: it would download weights).
  await page.getByRole("radio", { name: "Built-in local" }).click();
  check("Built-in local explains itself", /CPU.*air-gapped.*every managed space/.test(await page.locator(".web-search-fields").innerText()));
  check("…with its models", (await page.getByLabel("Model").locator("option").count()) >= 1);
  await page.screenshot({ path: join(SHOTS, "built-2-local-1280-light.png"), fullPage: true });

  // ── External, first time: no confirm ──────────────────────────────────────
  fake.delayMs = 150;
  await page.getByRole("radio", { name: "External" }).click();
  await page.getByLabel("Endpoint URL").fill(`http://127.0.0.1:${EMBED_PORT}/v1`);
  await page.getByLabel("Model").fill("noam-embed-small");
  check("the model hint names the Egress allowlist", /Egress allowlist/.test(await page.locator(".web-search-fields").innerText()));
  await page.getByLabel("API key").fill(KEY);
  await page.getByRole("button", { name: "Save" }).click();
  check("first run saves without a confirm", (await page.getByRole("alertdialog").count()) === 0);
  await page.getByText("Saved. Embedding starts in the background.").waitFor({ timeout: 15000 });
  const row = await one(`SELECT enabled, adapter, model, api_key_enc FROM embedding_settings WHERE org_id = $1`, [org.id]);
  check("…stored on, external, with the key encrypted", row.enabled && row.adapter === "openai" && row.model === "noam-embed-small" && /^v1:/.test(row.api_key_enc) && !row.api_key_enc.includes(KEY));
  const got = await (await api("/embeddings/settings")).text();
  check("…and the key is never sent back", !got.includes(KEY) && JSON.parse(got).hasApiKey === true);
  if (!hadPgvector) {
    await page.waitForFunction(() => document.querySelector(".web-search-badge")?.textContent === "Keyword only · no pgvector", null, { timeout: 30000 });
    check("on without pgvector, the pill says Keyword only · no pgvector", true);
    await shots(page, "3a-no-pgvector", tabUrl);
    const su = new pg.Pool({ connectionString: process.env.WEB_E2E_PG_SUPERUSER_URL });
    await su.query("CREATE EXTENSION IF NOT EXISTS vector");
    await su.end();
    // The server re-checks the extension every 30 s.
    await until(async () => (await (await api("/embeddings/settings")).json()).pgvectorAvailable, "the server to see pgvector", 45000);
    await page.goto(tabUrl, { waitUntil: "load" });
    await page.locator(".web-search-head").waitFor({ timeout: 20000 });
  }
  await page.waitForFunction(() => /Re-indexing|Active/.test(document.querySelector(".web-search-badge")?.textContent ?? ""), null, { timeout: 30000 });
  await until(async () => (await one(`SELECT count(*)::int AS n FROM note_chunks WHERE embedding IS NOT NULL`)).n > 50, "first vectors");
  await page.waitForFunction(() => !/^0 \//.test(document.querySelector(".web-search-count")?.textContent ?? "0 /"), null, { timeout: 30000 });
  check("the endpoint got the key as a bearer", fake.keys.has(`Bearer ${KEY}`));
  const head = await page.locator(".web-search-count").innerText();
  check("the headline counts passages and a percent", /^[\d,]+ \/ [\d,]+ passages \(\d+%\)$/.test(head), head);
  check("the footer counts pending, egress and errors", /^[\d,]+ pending · [\d,]+ keyword-only \(egress\) · [\d,]+ errors?$/.test(await page.locator(".web-search-progress-foot span").first().innerText()));
  check("the key field says one is stored", /stored encrypted/.test(await page.getByLabel("API key").getAttribute("placeholder")));
  await shots(page, "3-external-reindexing", null);

  // ── a model change asks first ─────────────────────────────────────────────
  await page.getByLabel("Model").fill("noam-embed-large");
  await page.getByRole("button", { name: "Save" }).click();
  const sw = page.getByRole("alertdialog", { name: "Switch the embedding model?" });
  await sw.waitFor();
  check("the switch confirm says keyword-only meanwhile and where text goes", /search uses keywords only\..*sent to 127\.0\.0\.1:/.test(await sw.innerText()));
  await page.screenshot({ path: join(SHOTS, "built-4-confirm-switch-1280-light.png") });
  await sw.getByRole("button", { name: "Keep" }).click();
  check("…Keep changes nothing", (await one(`SELECT model FROM embedding_settings WHERE org_id = $1`, [org.id])).model === "noam-embed-small");
  await page.getByRole("button", { name: "Save" }).click();
  await sw.getByRole("button", { name: "Switch and re-embed" }).click();
  await page.getByText("Saved. Every passage is being embedded again.").waitFor({ timeout: 15000 });
  check("…Switch saves the new model", (await one(`SELECT model FROM embedding_settings WHERE org_id = $1`, [org.id])).model === "noam-embed-large");

  // ── a refused key, in plain words ─────────────────────────────────────────
  fake.mode = "401";
  await until(async () => (await one(`SELECT last_error FROM embedding_settings WHERE org_id = $1`, [org.id])).last_error === "unauthorized", "the refused key");
  await page.goto(tabUrl, { waitUntil: "load" });
  await page.locator(".web-search-error").waitFor({ timeout: 20000 });
  check("the pill says Needs attention", (await page.locator(".web-search-badge").first().innerText()) === "Needs attention");
  const errText = await page.locator(".web-search-error").innerText();
  check("…the error is plain words, never the code", /refused the API key/.test(errText) && !/unauthorized/.test(errText), errText);
  await shots(page, "5-error", null);
  fake.mode = "ok";
  fake.key = "demo-embed-token-two";
  await page.getByLabel("API key").fill(fake.key);
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText(/^Saved\./).waitFor({ timeout: 15000 });
  await until(async () => (await one(`SELECT last_error FROM embedding_settings WHERE org_id = $1`, [org.id])).last_error === null, "the error to clear");
  check("a new key clears the error", (await page.locator(".web-search-error").count()) === 0);

  // ── turning off asks first, then the grace banner and Resume ──────────────
  await page.getByRole("radio", { name: "Off" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  const off = page.getByRole("alertdialog", { name: "Turn off meaning search?" });
  await off.waitFor();
  check("the off confirm names the grace days", /deleted after 7 days unless you turn meaning search back on/.test(await off.innerText()), await off.innerText());
  await page.screenshot({ path: join(SHOTS, "built-6-confirm-off-1280-light.png") });
  await off.getByRole("button", { name: "Turn off" }).click();
  await page.locator(".web-search-grace").waitFor({ timeout: 15000 });
  check("the pill says Paused with the grace days", /^Paused · [67]d grace$/.test(await page.locator(".web-search-badge").first().innerText()), await page.locator(".web-search-badge").first().innerText());
  check("…the banner says when the vectors go", /deleted in [67] days unless you resume/.test(await page.locator(".web-search-grace").innerText()));
  const paused = await one(`SELECT enabled, vectors_purge_after FROM embedding_settings WHERE org_id = $1`, [org.id]);
  check("…stored off with a purge date", !paused.enabled && paused.vectors_purge_after !== null);
  await shots(page, "7-paused", tabUrl);
  await page.getByRole("button", { name: "Resume" }).click();
  await page.getByText("Resumed. Embedding carries on in the background.").waitFor({ timeout: 15000 });
  check("Resume turns it back on and clears the purge", await one(`SELECT enabled AND vectors_purge_after IS NULL AS ok FROM embedding_settings WHERE org_id = $1`, [org.id]).then((r) => r.ok));
  check("…the selector is External again", (await page.getByRole("radio", { name: "External" }).getAttribute("aria-checked")) === "true");
  fake.delayMs = 0;
  await until(async () => (await (await api("/embeddings/status")).json()).semanticReady, "the re-embed to finish", 240000);
  await page.goto(tabUrl, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector(".web-search-badge")?.textContent === "Active · pgvector", null, { timeout: 30000 });
  check("once everything is embedded the pill says Active · pgvector", true);
  await shots(page, "8-active", null);

  // ── an admin the server does not name ─────────────────────────────────────
  const actx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const apage = await signIn(actx, ADMIN);
  checkLayoutOnScreenshots(apage, problems, "admin ");
  await apage.goto(`${base}?tab=search`, { waitUntil: "load" });
  await apage.locator(".web-search-hidden").waitFor({ timeout: 20000 });
  check("another admin gets the Audit log and the Search index", (await apage.getByRole("tab").allInnerTexts()).join("|") === "Audit log|Search index");
  check("…the provider card, no error", (await apage.locator(".web-search-card").count()) === 1 && (await apage.locator(".web-features-error").count()) === 0);
  check("…a plain note where the counts live", /only the people listed in SYSTEM_ADMIN_EMAILS see them/.test(await apage.locator(".web-search-hidden").innerText()));
  check("…no audit-log note on this tab", (await apage.locator(".web-system-note").count()) === 0);
  check("…the server refuses it the counts", (await apage.request.get(`${ORIGIN}/api/orgs/${org.id}/embeddings/status`)).status() === 403);
  await shots(apage, "9-workspace-admin", null);

  // ── a member ──────────────────────────────────────────────────────────────
  const mctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const mpage = await signIn(mctx, MEMBER);
  check("a member is refused the settings", (await mpage.request.get(`${ORIGIN}/api/orgs/${org.id}/embeddings/settings`)).status() === 403);
  check("…and cannot change them", (await mpage.request.put(`${ORIGIN}/api/orgs/${org.id}/embeddings/settings`, { data: { enabled: false } })).status() === 403);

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
  embedServer.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
