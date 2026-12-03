// Browser run for the web Ask panel (picked option A: a rail panel "on this page").
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-ask.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model
//    key, so the browser answers the two Ask routes itself (status: on; each
//    ask: a scripted answer with two suggested changes planned against the
//    note's real live revision). The note, its sync and the Apply are real.
// 3. As the owner on "On-call rota": the rail opens Ask on this page; an
//    answer draws bold and wikilinks, lists the pages it read (Serenity's
//    folded "N sources" line) and two
//    numbered changes; Apply writes both into the page as one undoable edit
//    that reaches the server; an Apply after the page moved on is refused and
//    writes nothing; Reject closes the changes; history goes with the next
//    ask; a rate limit is said in plain words. Without the routes answered,
//    the panel says Ask isn't set up. 390 px renders without horizontal scroll.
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

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_ask";
const PORT = Number(process.env.WEB_E2E_PORT || 4380);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-ask");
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

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // The scripted rate limit below is a 429 the browser logs on its own.
    if (msg.type() === "error" && !msg.text().includes("status of 429")) problems.push(`console.error: ${msg.text()}`);
  });

  // The server's Ask needs a model key this run doesn't have, so its two
  // routes are answered here: status says it is on, and each ask answers
  // from a script. Everything else (the note, its live sync, the Apply) is
  // the real server.
  const rota = seed.notes.find((n) => n.title === "On-call rota");
  const asks = [];
  let mode = "edit";
  await page.route("**/api/orgs/*/ask/status", (route) =>
    route.fulfill({ json: { configured: true, model: "claude-sonnet-5-5", allowed: true } }),
  );
  await page.route("**/api/orgs/*/ask", async (route) => {
    const body = route.request().postDataJSON();
    asks.push(body);
    if (mode === "limit") return route.fulfill({ status: 429, json: { error: "rate_limited" } });
    const live = await page.evaluate(
      (id) => fetch(`/api/notes/${id}/approval`, { credentials: "include" }).then((r) => r.json()),
      body.docId,
    );
    return route.fulfill({
      json: {
        answer: "The rota runs on a **two-week** cycle, see [[Parental leave]] for time off. I suggest a three-week cycle and a line about holidays.",
        model: "claude-sonnet-5-5",
        citations: [
          { docId: body.docId, title: "On-call rota", revision: live.liveRevision, approved: false },
          { docId: seed.notes.find((n) => n.title === "Parental leave").docId, title: "Parental leave", revision: "x", approved: true },
        ],
        suggestions: [
          // A CRLF insert first: every later op must still land where it was planned.
          { id: "s0", docId: body.docId, revision: live.liveRevision, description: "Heading", edit: { type: "insert_before", anchor: "The on-call rota now", text: "Rota.\r\n" } },
          { id: "s1", docId: body.docId, revision: live.liveRevision, description: "Longer cycle", edit: { type: "replace", find: "two-week cycle", replace: "three-week cycle" } },
          { id: "s2", docId: body.docId, revision: live.liveRevision, description: "Holidays", edit: { type: "insert_after", anchor: "48 hours ahead.", text: " A public holiday counts as a full week." } },
        ],
      },
    });
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.goto(`${ORIGIN}/v/sample-org/n/${rota.docId}`, { waitUntil: "load" });
  const editor = page.locator(".cm-content[contenteditable='true']");
  await editor.waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("two-week cycle"), null, { timeout: 15000 });

  // ── Opening it ────────────────────────────────────────────────────────────
  await page.locator('[data-drawer-toggle="ask"]').click();
  const panel = page.locator('.web-drawer[data-tab="ask"]');
  await panel.waitFor({ timeout: 10000 });
  // Serenity's quiet drawer (PR 3a) heads it "Ask" alone; the box says it is about this page.
  check("the rail opens Ask on this page", (await panel.locator(".web-drawer-title").innerText()).trim() === "Ask" && (await panel.getByRole("textbox", { name: "Ask about this page" }).count()) === 1);
  check("the footer names the model and the server", (await panel.locator(".web-ask-foot").innerText()).includes("claude-sonnet-5-5"));

  // ── An answer with suggested changes ──────────────────────────────────────
  const input = panel.getByRole("textbox", { name: "Ask about this page" });
  await input.fill("Make the rota clearer and mention holidays.");
  await input.press("Enter");
  await panel.locator(".web-ask-changes").waitFor({ timeout: 15000 });
  check("the ask sent the open page", asks[0]?.docId === rota.docId && asks[0]?.vaultId === seed.vaultId);
  check("the question shows as the person's bubble", (await panel.locator(".web-ask-question").innerText()).includes("holidays"));
  check("bold in the answer is drawn bold", (await panel.locator(".web-ask-answer strong").innerText()) === "two-week");
  check("a wikilink in the answer is a link", (await panel.locator(".web-ask-link", { hasText: "Parental leave" }).count()) === 1);
  // Serenity (the default) folds the pages it read into one line that opens to their names (PR 3a).
  await panel.locator(".web-ask-sources-toggle").click();
  check(
    "the pages it read fold into '2 sources', which opens to their names, the open page first and not a link",
    (await panel.locator(".web-ask-sources-toggle").innerText()).trim() === "2 sources" &&
      (await panel.locator(".web-ask-sources-list > li").allInnerTexts()).map((s) => s.trim()).join("|") === "On-call rota · this page|Parental leave" &&
      (await panel.locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Parental leave",
  );
  check("three numbered changes, not applied yet", (await panel.locator(".web-ask-change").count()) === 3 && (await panel.locator(".web-ask-pill").innerText()) === "Not applied yet");
  check("a replace shows the old text struck and the new inserted", (await panel.locator(".web-ask-change").nth(1).locator("del").innerText()).includes("two") && (await panel.locator(".web-ask-change").nth(1).locator("ins").innerText()).includes("three"));
  check("nothing in the page changed before Apply", (await editor.innerText()).includes("two-week cycle"));
  await page.screenshot({ path: join(SHOTS, "ask-suggestions.png") });

  await panel.getByRole("button", { name: "Apply changes" }).click();
  await panel.locator(".web-ask-pill", { hasText: "Applied" }).waitFor({ timeout: 10000 });
  const after = await editor.innerText();
  check("Apply writes every change into the page, after a CRLF insert too", after.includes("Rota.") && after.includes("three-week cycle") && after.includes("48 hours ahead. A public holiday counts as a full week."), after.slice(0, 260));
  check("the buttons go once applied", (await panel.getByRole("button", { name: "Apply changes" }).count()) === 0);
  // The edit reaches the server like typing does.
  let synced = false;
  for (let i = 0; i < 40 && !synced; i++) {
    const r = await page.evaluate((id) => fetch(`/api/vaults/${id}/search?q=holiday&limit=5`, { credentials: "include" }).then((x) => x.json()), seed.vaultId);
    synced = (r.items ?? []).some((it) => it.docId === rota.docId);
    if (!synced) await page.waitForTimeout(500);
  }
  check("the applied text reaches the server", synced);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+z");
  await page.waitForTimeout(300);
  check("one undo takes the whole Apply back", (await editor.innerText()).includes("two-week cycle") && !(await editor.innerText()).includes("public holiday") && !(await editor.innerText()).includes("Rota."));
  await page.screenshot({ path: join(SHOTS, "ask-applied.png") });

  // ── A page that moved on is refused ───────────────────────────────────────
  await input.fill("Again please.");
  await input.press("Enter");
  await panel.locator(".web-ask-changes").nth(1).waitFor({ timeout: 15000 });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Edited.");
  await panel.locator(".web-ask-changes").nth(1).getByRole("button", { name: "Apply changes" }).click();
  await panel.locator(".web-ask-changes").nth(1).locator(".web-ask-error").waitFor({ timeout: 10000 });
  check("an Apply after the page changed is refused in plain words", (await panel.locator(".web-ask-changes").nth(1).locator(".web-ask-error").innerText()).includes("changed after Claude read it"));
  check("…and writes nothing", !(await editor.innerText()).includes("three-week"));

  // ── Reject, a refusal, history ────────────────────────────────────────────
  await panel.locator(".web-ask-changes").nth(1).getByRole("button", { name: "Reject" }).click();
  check("Reject closes the changes", (await panel.locator(".web-ask-changes").nth(1).locator(".web-ask-pill").innerText()) === "Rejected");
  check("the second ask carried the first as history", Array.isArray(asks[1]?.history) && asks[1].history[0]?.role === "user" && asks[1].history.length === 2);
  mode = "limit";
  await input.fill("One more?");
  await input.press("Enter");
  await panel.locator(".web-ask-error", { hasText: "Wait a moment" }).waitFor({ timeout: 10000 });
  check("a rate limit is said in plain words", true);
  await page.screenshot({ path: join(SHOTS, "ask-refused.png") });

  // ── Off on this server ────────────────────────────────────────────────────
  const off = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: await context.storageState() });
  const p3 = await off.newPage();
  p3.on("pageerror", (err) => problems.push(`pageerror(off): ${err.message}`));
  await p3.goto(`${ORIGIN}/v/sample-org/n/${rota.docId}`, { waitUntil: "load" });
  await p3.locator('[data-drawer-toggle="ask"]').click();
  await p3.locator("[data-ask-blocked]").waitFor({ timeout: 10000 });
  check("with no model key, the panel says Ask isn't set up", (await p3.locator("[data-ask-blocked]").innerText()).includes("isn't set up"));
  check("…and the box is disabled", await p3.getByRole("textbox", { name: "Ask about this page" }).isDisabled());
  await off.close();

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  await p2.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: "claude-sonnet-5-5", allowed: true } }));
  await p2.goto(`${ORIGIN}/v/sample-org/n/${rota.docId}`, { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 15000 });
  await p2.locator(".web-topbar-more, [aria-label='More']").first().click().catch(() => {});
  const askItem = p2.getByRole("menuitemcheckbox", { name: /Ask/ });
  if (await askItem.count()) await askItem.first().click();
  else await p2.locator('[data-drawer-toggle="ask"]').click();
  await p2.locator('.web-drawer[data-tab="ask"] .web-ask-compose').waitFor({ timeout: 10000 });
  await p2.screenshot({ path: join(SHOTS, "ask-phone-390.png") });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await phone.close();

  check("no page or console errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
