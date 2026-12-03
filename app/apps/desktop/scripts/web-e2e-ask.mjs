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
// 4. Streamed answers (picked option B, docs/design/streaming-answers/): the
//    browser answers as an event stream with a visible delay. The helper's line
//    reads "reading N pages" then "writing" with Stop; the finished turn is the
//    JSON path's turn exactly; Stop keeps the text, marked stopped, and never
//    goes back as history; an error event mid-stream discards the text. The
//    three states are shot at 1280 and 390 px, light and dark. A long answer
//    keeps its newest text in view while the reader is at its end, and leaves a
//    reader who scrolled up where they are. The line and the panel header name
//    the person's helper (Peekaboo, then a new name saved through /api/me/helper).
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
import { streamAskAnswers } from "./web-e2e-ask-stream.mjs";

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
  await streamAskAnswers(page);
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
  const answerAsk = (pg) => async (route) => {
    const body = route.request().postDataJSON();
    asks.push(body);
    if (mode === "limit") return route.fulfill({ status: 429, json: { error: "rate_limited" } });
    const live = await pg.evaluate(
      (id) => fetch(`/api/notes/${id}/approval`, { credentials: "include" }).then((r) => r.json()),
      body.docId,
    );
    if (mode === "long") {
      const answer = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long answer about the rota and its weeks.`).join("\n\n");
      const leave = seed.notes.find((n) => n.title === "Parental leave");
      return route.fulfill({ json: { answer, model: "claude-sonnet-5-5", citations: [{ docId: leave.docId, title: "Parental leave", revision: "x", approved: true }], suggestions: [] } });
    }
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
  };
  await page.route("**/api/orgs/*/ask", answerAsk(page));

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
  const askTitle = await panel.locator(".web-drawer-title").boundingBox();
  const headMascot = await panel.locator(".web-drawer-title .ask-mascot").boundingBox();
  check("the panel header draws the person's mascot where the sparkle was, 18 px and still", !!headMascot && Math.round(headMascot.width) === 18 && (await panel.locator(".web-drawer-title svg").count()) === 1 && !(await panel.locator(".web-drawer-title .ask-mascot").getAttribute("data-awake")), JSON.stringify(headMascot));
  check("…inside the title's line, centred on it", !!askTitle && !!headMascot && Math.abs(headMascot.y + headMascot.height / 2 - (askTitle.y + askTitle.height / 2)) <= 2, JSON.stringify({ askTitle, headMascot }));
  await page.locator('[data-drawer-toggle="info"]').click();
  const infoTitle = await page.locator('.web-drawer[data-tab="info"] .web-drawer-title').boundingBox();
  check("…and the header keeps the height the other tools' headers have", !!infoTitle && Math.abs(infoTitle.height - askTitle.height) < 0.5, JSON.stringify({ infoTitle, askTitle }));
  await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.waitFor({ timeout: 10000 });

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
  // Taken before the sources line is opened: the plain JSON turn below is compared folded.
  const streamedTurn = await panel.locator(".web-ask-turn").first().innerHTML();
  await panel.locator(".web-ask-sources-toggle").click();
  check(
    "the pages it read fold into '2 sources', which opens to their names, the open page first and not a link",
    (await panel.locator(".web-ask-sources-toggle").innerText()).trim() === "2 sources" &&
      (await panel.locator(".web-ask-sources-list > li").allInnerTexts()).map((s) => s.trim()).join("|") === "On-call rota · this page|Parental leave" &&
      (await panel.locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Parental leave",
  );
  check("three numbered changes, not applied yet", (await panel.locator(".web-ask-change").count()) === 3 && (await panel.locator(".web-ask-pill").innerText()) === "Not applied yet");
  check("that answer came as an event stream", (await page.evaluate(() => window.__askStream.streamed)) === 1);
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
  check("an Apply after the page changed is refused in plain words", (await panel.locator(".web-ask-changes").nth(1).locator(".web-ask-error").innerText()).includes("changed after Peekaboo read it"));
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

  // ── Streamed answers (option B, a quiet status line) ──────────────────────
  mode = "edit";
  // The finished turn is exactly the JSON path's turn: the same ask answered
  // as plain JSON (no stand-in) draws the same markup.
  const jsonPage = await context.newPage();
  await jsonPage.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: "claude-sonnet-5-5", allowed: true } }));
  await jsonPage.route("**/api/orgs/*/ask", answerAsk(jsonPage));
  await jsonPage.goto(`${ORIGIN}/v/sample-org/n/${rota.docId}`, { waitUntil: "load" });
  await jsonPage.locator(".cm-content[contenteditable='true']").waitFor({ timeout: 15000 });
  await jsonPage.locator('[data-drawer-toggle="ask"]').click();
  const jsonPanel = jsonPage.locator('.web-drawer[data-tab="ask"]');
  await jsonPanel.getByRole("textbox", { name: "Ask about this page" }).fill("Make the rota clearer and mention holidays.");
  await jsonPanel.getByRole("textbox", { name: "Ask about this page" }).press("Enter");
  await jsonPanel.locator(".web-ask-changes").waitFor({ timeout: 15000 });
  check("the streamed turn, once done, is the JSON turn exactly", (await jsonPanel.locator(".web-ask-turn").first().innerHTML()) === streamedTurn);
  await jsonPage.close();

  const parental = seed.notes.find((n) => n.title === "Parental leave");
  const extra = { docId: "extra-source", title: "Holiday calendar", relPath: "Team/Holiday calendar.md", revision: "y", approved: false };
  const lastTurn = () => panel.locator(".web-ask-turn").last();
  await page.evaluate((x) => Object.assign(window.__askStream, { gate: "reading", extraSources: [x], chunkMs: 40 }), extra);
  await input.fill("How long is the cycle?");
  await input.press("Enter");
  await lastTurn().locator('.web-ask-who.is-streaming [data-ask-status="reading"]').waitFor({ timeout: 10000 });
  const readingLine = await lastTurn().locator(".web-ask-who").innerText();
  check("before the first word the helper's line reads 'Peekaboo · reading 2 pages' (the open page left out)", readingLine.replace(/\s+/g, " ").includes("Peekaboo · reading 2 pages"), readingLine);
  check("…its tooltip names the pages", (await lastTurn().locator(".web-ask-who").getAttribute("title")) === "Parental leave, Holiday calendar");
  check("…Stop is at the end of the line", (await lastTurn().locator(".web-ask-who .web-ask-stop").count()) === 1);
  check("…no answer text, no chips, no 'Thinking…' yet", (await lastTurn().locator(".web-ask-answer, .web-ask-sources-toggle").count()) === 0 && !(await lastTurn().innerText()).includes("Thinking"));
  await page.screenshot({ path: join(SHOTS, "stream-reading.png") });
  await page.evaluate(() => {
    window.__askStream.gate = "writing";
    const r = window.__askStream.release;
    window.__askStream.release = null;
    r?.();
  });
  await lastTurn().locator('[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  check("while text arrives the line reads 'Peekaboo · writing' with Stop", (await lastTurn().locator(".web-ask-who").innerText()).replace(/\s+/g, " ").includes("Peekaboo · writing") && (await lastTurn().locator(".web-ask-stop").count()) === 1);
  const partial = await lastTurn().locator(".web-ask-answer").innerText();
  check("…the text written so far shows, with a soft caret", partial.length > 0 && partial.length < 60 && (await lastTurn().locator(".web-ask-answer .web-ask-caret").count()) === 1, partial);
  check("…an unfinished **bold is not drawn as raw markup", !partial.includes("*"), partial);
  check("…still no chips and no changes", (await lastTurn().locator(".web-ask-sources-toggle, .web-ask-changes").count()) === 0);
  await input.fill("A second question");
  check("…the box waits while it writes", await panel.getByRole("button", { name: "Send" }).isDisabled());
  await input.fill("");
  await page.screenshot({ path: join(SHOTS, "stream-writing.png") });
  await page.evaluate(() => window.__askStreamRelease());
  await lastTurn().locator(".web-ask-changes").waitFor({ timeout: 10000 });
  // Serenity's quiet drawer (PR 3a) names the helper only while it works, and folds the pages it read.
  check("done: the helper's line steps aside, no Stop", (await lastTurn().locator(".web-ask-who, .web-ask-stop, .is-streaming").count()) === 0);
  await lastTurn().locator(".web-ask-sources-toggle").click();
  check("done: the cited pages only, under the answer (a page read but not cited is gone)", (await lastTurn().locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Parental leave");
  check("done: no caret left", (await lastTurn().locator(".web-ask-caret").count()) === 0);
  await page.screenshot({ path: join(SHOTS, "stream-done.png") });

  // Stop keeps what was written, marked stopped.
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "writing", extraSources: [] }));
  await input.fill("Stop this one.");
  await input.press("Enter");
  await lastTurn().locator('[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  // The stand-in holds after its second piece.
  await lastTurn().locator(".web-ask-answer", { hasText: "two-wee" }).waitFor({ timeout: 5000 });
  const keptText = (await lastTurn().locator(".web-ask-answer").innerText()).trim();
  await lastTurn().getByRole("button", { name: "Stop the answer" }).click();
  await lastTurn().locator(".web-ask-note", { hasText: "Stopped" }).waitFor({ timeout: 5000 });
  check("Stop ends the request", (await page.evaluate(() => window.__askStream.aborted)) === 1);
  check("…the turn keeps what was written under 'Stopped'", (await lastTurn().locator(".web-ask-answer").innerText()).trim() === keptText && keptText.length > 0, keptText);
  check("…with no chips, no changes, no Stop", (await lastTurn().locator(".web-ask-sources-toggle, .web-ask-changes, .web-ask-stop").count()) === 0);
  await page.evaluate(() => window.__askStreamRelease());
  const before = asks.length;
  await input.fill("And after a stop?");
  await input.press("Enter");
  await lastTurn().locator(".web-ask-changes").waitFor({ timeout: 10000 });
  const hist = asks[before]?.history ?? [];
  check("a stopped turn never goes back as history", hist.length > 0 && !hist.some((h) => h.content === "Stop this one." || h.content === keptText), JSON.stringify(hist.map((h) => h.content.slice(0, 20))));

  // An error event mid-stream discards the text and fails with today's words.
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "writing", errorAfter: 3 }));
  await input.fill("Break it.");
  await input.press("Enter");
  // The text is on screen first, so its going away is what the check sees.
  await lastTurn().locator(".web-ask-answer", { hasText: "two-wee" }).waitFor({ timeout: 10000 });
  await page.evaluate(() => window.__askStreamRelease());
  await lastTurn().locator(".web-ask-error").waitFor({ timeout: 10000 });
  check("an error event fails the turn in today's words, naming the helper", (await lastTurn().locator(".web-ask-error").innerText()) === "Peekaboo couldn't be reached. Try again in a moment.");
  check("…and the text already shown is gone", (await lastTurn().locator(".web-ask-answer, .web-ask-stop").count()) === 0);
  await page.evaluate(() => Object.assign(window.__askStream, { errorAfter: null }));

  // A long answer follows its newest text while the reader is at its end …
  const log = panel.locator(".web-ask-log");
  const caretInView = () =>
    page.evaluate(() => {
      const c = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-caret')?.getBoundingClientRect();
      const l = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-log')?.getBoundingClientRect();
      return c && l ? c.bottom <= l.bottom + 1 && c.top >= l.top - 1 : null;
    });
  mode = "long";
  await page.evaluate(() => Object.assign(window.__askStream, { chunkMs: 20, chunkChars: 30 }));
  await input.fill("Tell me everything about the rota.");
  await input.press("Enter");
  await lastTurn().locator(".web-ask-answer", { hasText: "Line 25" }).waitFor({ timeout: 20000 });
  const overflowing = await log.evaluate((el) => el.scrollHeight > el.clientHeight + 200);
  check("a long answer writes past the list's height", overflowing);
  check("…and its newest text stays in view while the reader is at the end", (await caretInView()) === true);
  await lastTurn().locator(".web-ask-sources-toggle").waitFor({ timeout: 20000 });
  const chipInView = () =>
    page.evaluate(() => {
      const l = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-log').getBoundingClientRect();
      const c = [...document.querySelectorAll('.web-drawer[data-tab="ask"] .web-ask-turn')].pop().querySelector(".web-ask-sources-toggle").getBoundingClientRect();
      return c.bottom <= l.bottom + 1 && c.top >= l.top - 1;
    });
  await page.waitForTimeout(150);
  check("…and a reader at the end sees the chips come into view when it is done (#263 review B)", await chipInView());
  // … and leaves a reader who scrolled up to read where they are.
  await input.fill("And again, all of it.");
  await input.press("Enter");
  await lastTurn().locator(".web-ask-answer", { hasText: "Line 18" }).waitFor({ timeout: 20000 });
  await log.evaluate((el) => (el.scrollTop = Math.max(0, el.scrollTop - 400)));
  const parked = await log.evaluate((el) => el.scrollTop);
  await lastTurn().locator(".web-ask-answer", { hasText: "Line 32" }).waitFor({ timeout: 20000 });
  check("a reader who scrolled up is not pulled down while it writes", Math.abs((await log.evaluate((el) => el.scrollTop)) - parked) < 2 && (await caretInView()) === false);
  await lastTurn().locator(".web-ask-sources-toggle").waitFor({ timeout: 20000 });
  await page.waitForTimeout(150);
  check("…nor when it is done: still where they were, the chips below (#263 review B)", Math.abs((await log.evaluate((el) => el.scrollTop)) - parked) < 2 && !(await chipInView()));
  // Before the first word (#263 review B, third pass): an error or Stop while it still says "reading"
  // leaves a reader who scrolled up where they were, and takes a reader at the end to the end.
  const logTop = () => log.evaluate((el) => el.scrollTop);
  const logAtEnd = () => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4);
  const askReading = async (q) => {
    await input.fill(q);
    await input.press("Enter");
    await lastTurn().locator(".web-ask-who", { hasText: "reading" }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(100);
  };
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "reading", errorAfter: 0 }));
  await askReading("One more, then fail before a word.");
  await log.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(100);
  await page.evaluate(() => window.__askStreamRelease());
  await lastTurn().locator(".web-ask-error").waitFor({ timeout: 10000 });
  await page.waitForTimeout(150);
  const afterError = await logTop();
  check("a reader who scrolled up while it reads stays there when it fails before its first word", afterError < 2, String(afterError));
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "reading", errorAfter: null }));
  await askReading("One more, then stop before a word.");
  await log.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(100);
  await lastTurn().getByRole("button", { name: "Stop the answer" }).dispatchEvent("click"); // not .click(): that scrolls the button into view first
  await lastTurn().locator(".web-ask-note", { hasText: "Stopped" }).waitFor({ timeout: 5000 });
  await page.waitForTimeout(150);
  const afterStop = await logTop();
  check("…and when they press Stop before its first word", afterStop < 2, String(afterStop));
  await page.evaluate(() => window.__askStreamRelease());
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "reading", errorAfter: 0 }));
  await askReading("One more, fail, reader at the end.");
  await page.evaluate(() => window.__askStreamRelease());
  await lastTurn().locator(".web-ask-error").waitFor({ timeout: 10000 });
  await page.waitForTimeout(150);
  check("a reader at the end while it reads is at the end when it fails", await logAtEnd());
  await page.evaluate(() => Object.assign(window.__askStream, { errorAfter: null, plain: true }));
  await input.fill("One more, in one piece.");
  await input.press("Enter");
  await lastTurn().locator(".web-ask-sources-toggle").waitFor({ timeout: 20000 });
  await page.waitForTimeout(150);
  check("…and at the end when a plain JSON answer lands, its chips in view", (await logAtEnd()) && (await chipInView()));
  await page.evaluate(() => Object.assign(window.__askStream, { plain: false }));
  mode = "edit";
  await page.evaluate(() => Object.assign(window.__askStream, { chunkMs: 40, chunkChars: 14 }));

  // The line names the person's helper: renamed through Your helper, it says the new name.
  const helperPut = (name) =>
    page.evaluate(
      (n) =>
        fetch("/api/me/helper", {
          method: "PUT",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: n, color: "theme", accessory: "none", tone: "friendly", customInstructions: null, instructionsDocId: null }),
        }).then((r) => r.status),
      name,
    );
  check("the helper is renamed through PUT /api/me/helper", (await helperPut("Ziggy")) === 200);
  await page.reload({ waitUntil: "load" });
  await page.locator(".cm-content").waitFor({ timeout: 15000 });
  if (!(await panel.isVisible().catch(() => false))) await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.locator(".web-ask-compose").waitFor({ timeout: 10000 });
  await page.evaluate(() => (window.__askStream.gate = "reading"));
  await input.fill("Who answers now?");
  await input.press("Enter");
  await lastTurn().locator('[data-ask-status="reading"]').waitFor({ timeout: 10000 });
  check("renamed, the line reads 'Ziggy · reading 1 page'", (await lastTurn().locator(".web-ask-who").innerText()).replace(/\s+/g, " ").includes("Ziggy · reading 1 page"));
  await page.evaluate(() => window.__askStreamRelease());
  await lastTurn().locator(".web-ask-changes").waitFor({ timeout: 10000 });
  check("…and the line steps aside once done", (await lastTurn().locator(".web-ask-who").count()) === 0);
  check("the default name is put back", (await helperPut("Peekaboo")) === 200);

  // The three states at 1280 and 390 px, light and dark, for the parity list.
  for (const [width, height] of [[1280, 820], [390, 844]]) {
    for (const scheme of ["light", "dark"]) {
      const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: scheme, storageState: await context.storageState() });
      const pg = await ctx.newPage();
      await streamAskAnswers(pg);
      pg.on("pageerror", (err) => problems.push(`pageerror(${width}-${scheme}): ${err.message}`));
      await pg.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: "claude-sonnet-5-5", allowed: true } }));
      await pg.route("**/api/orgs/*/ask", answerAsk(pg));
      await pg.goto(`${ORIGIN}/v/sample-org/n/${rota.docId}`, { waitUntil: "load" });
      await pg.locator(".cm-content").waitFor({ timeout: 15000 });
      if (width < 700) {
        await pg.locator(".web-topbar-more, [aria-label='More']").first().click().catch(() => {});
        const item = pg.getByRole("menuitemcheckbox", { name: /Ask/ });
        if (await item.count()) await item.first().click();
        else await pg.locator('[data-drawer-toggle="ask"]').click();
      } else {
        await pg.locator('[data-drawer-toggle="ask"]').click();
      }
      const pnl = pg.locator('.web-drawer[data-tab="ask"]');
      await pnl.locator(".web-ask-compose").waitFor({ timeout: 10000 });
      await pg.evaluate((x) => Object.assign(window.__askStream, { gate: "reading", extraSources: [x] }), extra);
      const box = pnl.getByRole("textbox", { name: "Ask about this page" });
      await box.fill("How long is the on-call cycle?");
      await box.press("Enter");
      const tag = `${width}${scheme === "dark" ? "-dark" : ""}`;
      await pnl.locator('[data-ask-status="reading"]').waitFor({ timeout: 10000 });
      await pg.screenshot({ path: join(SHOTS, `built-rail-${tag}-reading.png`) });
      await pg.evaluate(() => {
        window.__askStream.gate = "writing";
        const r = window.__askStream.release;
        window.__askStream.release = null;
        r?.();
      });
      await pnl.locator('[data-ask-status="writing"]').waitFor({ timeout: 10000 });
      await pg.screenshot({ path: join(SHOTS, `built-rail-${tag}-writing.png`) });
      await pg.evaluate(() => window.__askStreamRelease());
      await pnl.locator(".web-ask-changes").waitFor({ timeout: 10000 });
      await pg.screenshot({ path: join(SHOTS, `built-rail-${tag}-done.png`) });
      check(`${tag}: no horizontal scroll while it streams`, !(await pg.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
      await ctx.close();
    }
  }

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
