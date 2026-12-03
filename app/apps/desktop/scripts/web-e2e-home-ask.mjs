// Browser run for the Ask bar in Home's welcome card (the Serenity refresh,
// PR 2: option A on the desktop, option B below 700 px).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-home-ask.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts` (one owner, notes in team folders).
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model
//    key, so the browser answers the two Ask routes itself (status: on; each
//    ask: a scripted answer citing real notes of the seed).
// 3. As the owner on Home: the welcome card holds a pill question box with
//    suggested questions; a suggestion asks with NO docId and no history; the
//    answer opens in a soft card under it (a "<helper> · from N pages" byline,
//    bold, a wikilink with no source number, the sources by name with their
//    folders and approval pill, no number badge and no revision id; the
//    message and Edit home stay, the footnote steps aside); a follow-up sends
//    the first turn as history; a source and a wikilink open their notes; the
//    close button brings Home back; a rate limit is said in plain words; 390
//    px keeps the sources under the answer without horizontal scroll. Without
//    the routes answered, the real
//    server says Ask isn't set up: a plain notice, the box disabled, no
//    suggestions; a model the org's rules refuse says so too.
// 4. Answers arrive as an event stream (web-e2e-ask-stream.mjs, picked option
//    B in docs/design/streaming-answers/): the byline line reads "<helper> ·
//    reading N pages", then "writing", with Stop; the source cards appear only
//    once it is done; Stop keeps the text marked "Stopped"; an error event
//    mid-stream discards the text.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-home-ask).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4390).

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
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_home_ask";
const PORT = Number(process.env.WEB_E2E_PORT || 4390);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-home-ask");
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

/** An answer that is done (not one still being written). */
const DONE_TEXT = ".web-home-ask-turn:not(:has(.is-streaming)) .web-home-ask-text";
const problems = [];
let browser;
let exitCode = 0;
try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await context.newPage();
  await streamAskAnswers(page);
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // The scripted rate limit and the real server's "not set up" status are statuses the browser logs itself.
    if (msg.type() === "error" && !/status of (429|503)/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });

  const parental = byTitle["Parental leave"];
  const expenses = byTitle["Expense reimbursement"];
  const welcome = byTitle["Welcome"];
  const rota = byTitle["On-call rota"];
  const asks = [];
  let mode = "answer";
  let status = { configured: true, model: "sample-model", allowed: true };
  const routeStatus = (route) => route.fulfill({ json: status });
  const routeAsk = (route) => {
    const body = route.request().postDataJSON();
    asks.push(body);
    if (mode === "limit") return route.fulfill({ status: 429, json: { error: "rate_limited" } });
    const followUp = (body.history ?? []).length > 0;
    if (mode === "long") {
      const answer = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long answer about leave and claims.`).join("\n\n");
      return route.fulfill({ json: { answer, model: "sample-model", citations: [] } });
    }
    return route.fulfill({
      json: {
        answer: followUp
          ? "Yes. Book it through [[Expense reimbursement]] like any other claim."
          : "Parents get **16 weeks** of paid leave, see [[Parental leave]].\n\nClaim costs through [[Expense reimbursement]]. The [[Missing page]] is not a note.",
        model: "sample-model",
        citations: followUp
          ? [{ docId: expenses.docId, title: "Expense reimbursement", revision: "r2", approved: true }]
          : [
              { docId: parental.docId, title: "Parental leave", revision: "r1", approved: true },
              { docId: expenses.docId, title: "Expense reimbursement", revision: "r2", approved: true },
              { docId: welcome.docId, title: "Welcome", revision: "r3", approved: false },
              // Approved, then edited: its own approval says draft, so the approved text was what was used.
              { docId: rota.docId, title: "On-call rota", revision: "r4", approved: true },
            ],
      },
    });
  };
  await page.route("**/api/orgs/*/ask/status", routeStatus);
  await page.route("**/api/orgs/*/ask", routeAsk);

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  {
    // Give Home a banner, so the run can see its message step aside.
    const put = await page.evaluate(
      ([orgId]) =>
        fetch(`/api/orgs/${orgId}/home`, {
          method: "PUT",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            banner: { title: "Welcome to Sample Org", body: "Everything you need to do your job, in one place. Ask a question, or start with the links below." },
            linkGroups: [],
            featured: [],
            news: [],
          }),
        }).then((r) => r.status),
      [seed.orgId],
    );
    check("the banner is set up over HTTP (PUT /home)", put === 200, String(put));
    await page.reload({ waitUntil: "load" });
  }
  const box = page.locator(".web-home-ask-input");
  await box.waitFor({ timeout: 15000 });
  await page.locator(".web-home-lede", { hasText: "Everything you need to do your job" }).waitFor({ timeout: 15000 });
  await page.locator(".web-home-ask-chip").first().waitFor({ timeout: 15000 });
  check("the banner holds the Ask box", (await page.locator(".web-home-banner .web-home-ask-box").count()) === 1);
  check("…naming the vault", (await box.getAttribute("placeholder")) === "Ask a question about Sample Org…");
  const chips = await page.locator(".web-home-ask-chip").allInnerTexts();
  check("…with suggested questions under it", chips.length === 3 && chips.every((c) => c.endsWith("?")), JSON.stringify(chips));
  check("…and no notice while Ask is on", (await page.locator(".web-home-ask-notice").count()) === 0);
  check("Send is disabled on an empty box", await page.locator(".web-home-ask-send").isDisabled());
  await page.locator(".web-home-main > section").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "home-ask-idle-1280.png") });

  // A suggestion asks at once, about the vault: no docId, no history.
  await page.locator(".web-home-ask-chip").first().click();
  await page.locator(DONE_TEXT).first().waitFor({ timeout: 10000 });
  check("a suggestion asks once, with no docId and no history", asks.length === 1 && !("docId" in asks[0]) && !("history" in asks[0]) && asks[0].question === chips[0], JSON.stringify(asks[0]));
  check("…with the vault's id", asks[0].vaultId === seed.vaultId);
  check("…and the question stays in the box", (await box.inputValue()) === chips[0]);
  const text = await page.locator(".web-home-ask-text").first().innerText();
  check("the answer opens in place under the box", text.includes("Parents get 16 weeks"), text);
  check("…bold drawn as bold", (await page.locator(".web-home-ask-text strong", { hasText: "16 weeks" }).count()) === 1);
  check(
    "…a wikilink opens its note and carries no source number (the owner's pick)",
    (await page.locator(".web-home-ask-link", { hasText: "Parental leave" }).count()) === 1 && (await page.locator(".web-home-ask-text sup, .web-home-ask-cite").count()) === 0,
  );
  check("…a link to no note is plain text", (await page.locator(".web-home-ask-link", { hasText: "Missing page" }).count()) === 0 && text.includes("Missing page"));
  const byline = (await page.locator(".web-home-ask-by").innerText()).trim();
  check("the answer's byline names the helper and how many approved pages it read", byline === "Peekaboo · from 4 pages, 3 approved", byline);
  await page.locator(".web-home-ask-card-badge", { hasText: "Approved text used" }).waitFor({ timeout: 10000 });
  const cards = await page.locator(".web-home-ask-card").evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, " ").trim()));
  check(
    "…the sources by name with folders and approval (an approved note edited since: Approved text used)",
    cards[0] === "Parental leave HR Approved" && cards[1] === "Expense reimbursement HR Approved" && cards[2] === "Welcome Not approved" &&
      cards[3] === "On-call rota Engineering · Runbooks Approved text used",
    JSON.stringify(cards),
  );
  const answerAll = await page.locator(".web-home-ask-answer").innerText();
  check(
    "…with no number badge and no revision id",
    (await page.locator(".web-home-ask-card-n").count()) === 0 && !/\br[1-4]\b/.test(answerAll) && !/rev /.test(answerAll),
    answerAll.slice(0, 200),
  );
  check(
    "the message and Edit home stay while the footnote steps aside",
    (await page.locator(".web-home-lede").count()) === 1 &&
      (await page.locator(".web-home-banner-foot").count()) === 0 &&
      (await page.locator(".web-topbar").getByRole("button", { name: "Edit home" }).count()) === 1,
  );
  check("…the suggestions too", (await page.locator(".web-home-ask-chip").count()) === 0);
  check("…and Featured and News stay below", (await page.locator(".web-home-main > section").count()) >= 2);
  const textBox = await page.locator(".web-home-ask-text").first().boundingBox();
  const sourcesBox = await page.locator(".web-home-ask-sources").boundingBox();
  check("at 1280 the sources sit under the answer, in the same card", sourcesBox.y >= textBox.y + textBox.height - 1 && Math.abs(sourcesBox.x - textBox.x) < 2, JSON.stringify({ textBox, sourcesBox }));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "home-ask-answer-1280.png") });

  // A follow-up sends the first turn as history.
  await page.locator(".web-home-ask-follow").fill("Can I claim childcare?");
  await page.locator(".web-home-ask-follow").press("Enter");
  await page.locator(".web-home-ask-q", { hasText: "Can I claim childcare?" }).waitFor({ timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll(".web-home-ask-turn:not(:has(.is-streaming)) .web-home-ask-text").length === 2, null, { timeout: 10000 });
  check(
    "a follow-up sends the earlier turn as history, still with no docId",
    asks.length === 2 && !("docId" in asks[1]) && JSON.stringify(asks[1].history) === JSON.stringify([
      { role: "user", content: chips[0] },
      { role: "assistant", content: "Parents get **16 weeks** of paid leave, see [[Parental leave]].\n\nClaim costs through [[Expense reimbursement]]. The [[Missing page]] is not a note." },
    ]),
    JSON.stringify(asks[1]),
  );
  check(
    "…and the sources follow the newest answer",
    (await page.locator(".web-home-ask-card").count()) === 1 && (await page.locator(".web-home-ask-by").innerText()).trim() === "Peekaboo · from 1 approved page",
  );
  check("…the follow-up box empties", (await page.locator(".web-home-ask-follow").inputValue()) === "");

  // A card opens its note; back on Home a fresh question starts over.
  await page.locator(".web-home-ask-card", { hasText: "Expense reimbursement" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${expenses.docId}`, { timeout: 15000 });
  check("a source card opens its note", true);
  await page.goBack();
  await box.waitFor({ timeout: 15000 });
  await page.locator(".web-home-ask-chip").first().waitFor({ timeout: 15000 });
  await box.fill("How much parental leave is there?");
  await box.press("Enter");
  await page.locator(".web-home-ask-link", { hasText: "Parental leave" }).click({ timeout: 10000 });
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${parental.docId}`, { timeout: 15000 });
  check("an answer's wikilink opens its note", true);
  check("a question typed in the box starts a new conversation (no history)", asks.length === 3 && !("history" in asks[2]), JSON.stringify(asks[2]));
  await page.goBack();
  await box.waitFor({ timeout: 15000 });

  // Close brings Home back.
  await box.fill("What changed?");
  await page.locator(".web-home-ask-send").click();
  await page.locator(".web-home-ask-answer").waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Close the answer" }).click();
  // Edit home never leaves now; the footnote coming back is what says the card is closed.
  await page.locator(".web-home-banner-foot").waitFor({ timeout: 5000 });
  await page.locator(".web-home-ask-chip").first().waitFor({ timeout: 5000 });
  check(
    "closing the answer brings back the footnote and the suggestions, with the message and Edit home",
    (await page.locator(".web-home-ask-answer").count()) === 0 &&
      (await page.locator(".web-home-lede").count()) === 1 &&
      (await page.locator(".web-home-banner-foot").count()) === 1 &&
      (await page.locator(".web-home-ask-chip").count()) === 3 &&
      (await page.getByRole("button", { name: "Edit home" }).count()) === 1 &&
      (await box.inputValue()) === "",
  );

  // A rate limit, in plain words.
  mode = "limit";
  await box.fill("Again?");
  await box.press("Enter");
  await page.locator(".web-home-ask-error").waitFor({ timeout: 10000 });
  check("a rate limit is said in plain words", (await page.locator(".web-home-ask-error").innerText()).includes("asked a lot in the last minute"));
  mode = "answer";
  await page.getByRole("button", { name: "Close the answer" }).click();

  // Phone, 390 px: the answered state stacks the cards under the answer.
  // ── Streamed (option B, a quiet status line) ───────────────────────────────
  const turnNow = () => page.locator(".web-home-ask-turn").last();
  await page.evaluate(() => (window.__askStream.gate = "reading"));
  await box.fill("How much parental leave is there?");
  await box.press("Enter");
  await turnNow().locator('[data-ask-status="reading"]').waitFor({ timeout: 10000 });
  const homeLine = (await turnNow().locator(".web-home-ask-by").innerText()).replace(/\s+/g, " ");
  check("streamed: before the first word the byline line reads '<helper> · reading 4 pages' with Stop", homeLine.includes("Peekaboo · reading 4 pages") && (await turnNow().locator(".web-ask-stop").count()) === 1, homeLine);
  check("…no source cards, no 'Thinking…'", (await page.locator(".web-home-ask-card").count()) === 0 && !(await turnNow().innerText()).includes("Thinking"));
  await page.screenshot({ path: join(SHOTS, "home-stream-reading-1280.png") });
  await page.evaluate(() => {
    window.__askStream.gate = "writing";
    const r = window.__askStream.release;
    window.__askStream.release = null;
    r?.();
  });
  await turnNow().locator('[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  await turnNow().locator(".web-home-ask-text", { hasText: "16" }).waitFor({ timeout: 5000 });
  check("…then 'writing' with Stop, the text so far with a caret, still no cards", (await turnNow().locator(".web-ask-stop").count()) === 1 && (await turnNow().locator(".web-ask-caret").count()) === 1 && (await page.locator(".web-home-ask-card").count()) === 0);
  await page.screenshot({ path: join(SHOTS, "home-stream-writing-1280.png") });
  await page.evaluate(() => window.__askStreamRelease());
  await page.locator(".web-home-ask-card").first().waitFor({ timeout: 10000 });
  check("…done: today's byline and the source cards", (await turnNow().locator(".web-home-ask-by").innerText()).trim() === "Peekaboo · from 4 pages, 3 approved" && (await page.locator(".web-home-ask-card").count()) === 4 && (await page.locator(".web-ask-stop, .web-ask-caret").count()) === 0);
  await page.screenshot({ path: join(SHOTS, "home-stream-done-1280.png") });
  await page.evaluate(() => (window.__askStream.gate = "writing"));
  await page.locator(".web-home-ask-follow").fill("And for adoption?");
  await page.locator(".web-home-ask-follow").press("Enter");
  await turnNow().locator('[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  await turnNow().locator(".web-home-ask-text", { hasText: "Book" }).waitFor({ timeout: 5000 });
  const abortedBefore = await page.evaluate(() => window.__askStream.aborted);
  await turnNow().getByRole("button", { name: "Stop the answer" }).click();
  await turnNow().locator(".web-home-ask-quiet", { hasText: "Stopped" }).waitFor({ timeout: 5000 });
  check("Stop keeps the text marked Stopped, and ends the request", (await turnNow().locator(".web-home-ask-text").innerText()).includes("Book") && (await page.evaluate(() => window.__askStream.aborted)) === abortedBefore + 1);
  check("…the earlier answer keeps its cards (a stopped turn has none)", (await page.locator(".web-home-ask-card").count()) === 4);
  await page.evaluate(() => {
    window.__askStreamRelease();
    window.__askStream.gate = "writing";
    window.__askStream.errorAfter = 3;
  });
  await page.locator(".web-home-ask-follow").fill("Break it?");
  await page.locator(".web-home-ask-follow").press("Enter");
  // The text is on screen first, so its going away is what the check sees.
  await turnNow().locator(".web-home-ask-text", { hasText: "Book" }).waitFor({ timeout: 10000 });
  await page.evaluate(() => window.__askStreamRelease());
  await turnNow().locator(".web-home-ask-error").waitFor({ timeout: 10000 });
  check("an error event mid-stream fails in today's words, naming the helper, and drops the text", (await turnNow().locator(".web-home-ask-error").innerText()) === "Peekaboo couldn't be reached. Try again in a moment." && (await turnNow().locator(".web-home-ask-text").count()) === 0);
  await page.evaluate(() => (window.__askStream.errorAfter = null));

  // A long answer keeps its newest text in view while the reader is at its end, and leaves one who scrolled up.
  const scrollerOf = () =>
    page.evaluate(() => {
      let n = document.querySelector(".web-home-ask-answer");
      while (n && !/(auto|scroll)/.test(getComputedStyle(n).overflowY)) n = n.parentElement;
      const s = n ?? document.scrollingElement;
      const c = document.querySelector(".web-home-ask-answer .web-ask-caret")?.getBoundingClientRect();
      const bottom = s === document.scrollingElement ? innerHeight : Math.min(s.getBoundingClientRect().bottom, innerHeight);
      return { top: s.scrollTop, overflow: s.scrollHeight - s.clientHeight, caretInView: c ? c.bottom <= bottom + 1 : null };
    });
  const scrollUp = () =>
    page.evaluate(() => {
      let n = document.querySelector(".web-home-ask-answer");
      while (n && !/(auto|scroll)/.test(getComputedStyle(n).overflowY)) n = n.parentElement;
      const s = n ?? document.scrollingElement;
      s.scrollTop = Math.max(0, s.scrollTop - 400);
      return s.scrollTop;
    });
  mode = "long";
  await page.evaluate(() => Object.assign(window.__askStream, { chunkMs: 20, chunkChars: 30 }));
  await page.locator(".web-home-ask-follow").fill("Tell me everything?");
  await page.locator(".web-home-ask-follow").press("Enter");
  await turnNow().locator(".web-home-ask-text", { hasText: "Line 25" }).waitFor({ timeout: 20000 });
  const followed = await scrollerOf();
  check("Home: a long answer writes past the screen and its newest text stays in view", followed.overflow > 200 && followed.caretInView === true, JSON.stringify(followed));
  await turnNow().locator(".web-home-ask-by:not(.is-streaming)").first().waitFor({ timeout: 20000 }).catch(() => {});
  await page.waitForFunction(() => !document.querySelector(".web-home-ask-answer .web-ask-caret"), null, { timeout: 20000 });
  // Slower, so it is still writing when the check looks.
  await page.evaluate(() => Object.assign(window.__askStream, { chunkMs: 60 }));
  await page.locator(".web-home-ask-follow").fill("All of it again?");
  await page.locator(".web-home-ask-follow").press("Enter");
  await turnNow().locator(".web-home-ask-text", { hasText: "Line 18" }).waitFor({ timeout: 20000 });
  const parked = await scrollUp();
  await turnNow().locator(".web-home-ask-text", { hasText: "Line 32" }).waitFor({ timeout: 20000 });
  const after = await scrollerOf();
  check("Home: a reader who scrolled up is not pulled down while it writes", Math.abs(after.top - parked) < 2 && after.caretInView === false, JSON.stringify({ parked, after }));
  await page.waitForFunction(() => !document.querySelector(".web-home-ask-answer .web-ask-caret"), null, { timeout: 20000 });
  await page.waitForTimeout(150);
  const settledHome = await scrollerOf();
  check("Home: …nor when the answer is done (#263 review B)", Math.abs(settledHome.top - parked) < 2, JSON.stringify({ parked, settledHome }));
  mode = "answer";
  await page.evaluate(() => Object.assign(window.__askStream, { chunkMs: 30, chunkChars: 14 }));
  await page.getByRole("button", { name: "Close the answer" }).click();

  // One turn, one name: the helper's saved name arrives after a mid-stream error, and the error says it (#263 review C).
  {
    const late = await browser.newContext({ viewport: { width: 1280, height: 900 }, storageState: await context.storageState() });
    const p3 = await late.newPage();
    p3.on("pageerror", (err) => problems.push(`pageerror(late-helper): ${err.message}`));
    await streamAskAnswers(p3);
    let releaseHelper;
    const helperGate = new Promise((r) => (releaseHelper = r));
    await p3.route("**/api/me/helper", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const resp = await route.fetch();
      const json = await resp.json();
      await helperGate;
      return route.fulfill({ response: resp, json: { ...json, name: "Ziggy" } });
    });
    await p3.route("**/api/orgs/*/ask/status", routeStatus);
    await p3.route("**/api/orgs/*/ask", routeAsk);
    await p3.goto(`${ORIGIN}/v/sample-org`, { waitUntil: "load" });
    await p3.locator(".web-home-ask-chip").first().waitFor({ timeout: 15000 });
    await p3.evaluate(() => Object.assign(window.__askStream, { gate: "writing", errorAfter: 3 }));
    await p3.locator(".web-home-ask-chip").first().click();
    await p3.locator(".web-home-ask-text", { hasText: "Parents" }).waitFor({ timeout: 10000 });
    check("late helper: while the saved name loads, the line says the default", (await p3.locator(".web-home-ask-by").innerText()).includes("Peekaboo"));
    await p3.evaluate(() => window.__askStreamRelease());
    await p3.locator(".web-home-ask-error").waitFor({ timeout: 10000 });
    const before = await p3.locator(".web-home-ask-error").innerText();
    releaseHelper();
    await p3.locator(".web-home-ask-error", { hasText: "Ziggy" }).waitFor({ timeout: 10000 });
    check(
      "late helper: the error names the helper the person has once their name arrives",
      before === "Peekaboo couldn't be reached. Try again in a moment." && (await p3.locator(".web-home-ask-error").innerText()) === "Ziggy couldn't be reached. Try again in a moment.",
      before,
    );
    await late.close();
  }

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", storageState: await context.storageState() });
  const p2 = await phone.newPage();
  await streamAskAnswers(p2);
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error" && !/status of (429|503)/.test(msg.text())) problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.route("**/api/orgs/*/ask/status", routeStatus);
  await p2.route("**/api/orgs/*/ask", routeAsk);
  await p2.goto(`${ORIGIN}/v/sample-org`, { waitUntil: "load" });
  await p2.locator(".web-home-ask-chip").first().waitFor({ timeout: 15000 });
  await p2.locator(".web-home-main > section").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "home-ask-idle-390.png") });
  check("phone idle: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await p2.locator(".web-home-ask-chip").first().click();
  await p2.locator(".web-home-ask-card").first().waitFor({ timeout: 10000 });
  const pa = await p2.locator(".web-home-ask-text").first().boundingBox();
  const ps = await p2.locator(".web-home-ask-sources").boundingBox();
  check("phone: the sources stay under the answer", ps.y > pa.y + pa.height - 1, JSON.stringify({ pa, ps }));
  check("phone: the answer is plain text with a left accent rule", await p2.locator(".web-home-ask-answer").evaluate((el) => getComputedStyle(el).borderLeftWidth === "2px" && getComputedStyle(el).borderTopWidth === "0px"));
  check("phone answered: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await p2.waitForTimeout(150);
  await p2.screenshot({ path: join(SHOTS, "home-ask-answer-390.png"), fullPage: true });

  // Not set up: the real server's status (no model key) — a plain notice, the box disabled.
  await page.unroute("**/api/orgs/*/ask/status");
  await page.unroute("**/api/orgs/*/ask");
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-ask-notice").waitFor({ timeout: 15000 });
  const notice = await page.locator(".web-home-ask-notice").innerText();
  check("without a model key the box says Ask isn't set up", notice.includes("Ask isn't set up on this server yet"), notice);
  check("…the box and Send are disabled", (await box.isDisabled()) && (await page.locator(".web-home-ask-send").isDisabled()));
  check("…and no suggestions are offered", (await page.locator(".web-home-ask-chip").count()) === 0);
  check("…while the banner's message stays", (await page.locator(".web-home-lede").count()) === 1);
  await page.locator(".web-home-main > section").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "home-ask-not-set-up-1280.png") });
  await p2.unroute("**/api/orgs/*/ask/status");
  await p2.unroute("**/api/orgs/*/ask");
  await p2.reload({ waitUntil: "load" });
  await p2.locator(".web-home-ask-notice").waitFor({ timeout: 15000 });
  await p2.locator(".web-home-main > section").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  check("phone not set up: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await p2.screenshot({ path: join(SHOTS, "home-ask-not-set-up-390.png") });

  // A model the org's AI rules refuse.
  status = { configured: true, model: "sample-model", allowed: false };
  await page.route("**/api/orgs/*/ask/status", routeStatus);
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-ask-notice").waitFor({ timeout: 15000 });
  check("a model the org's rules refuse is said so, box disabled", (await page.locator(".web-home-ask-notice").innerText()).includes("AI rules don't allow") && (await box.isDisabled()));

  // Dark mode, answered.
  status = { configured: true, model: "sample-model", allowed: true };
  await page.route("**/api/orgs/*/ask", routeAsk);
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-ask-chip").first().click({ timeout: 15000 });
  await page.locator(".web-home-ask-card").first().waitFor({ timeout: 10000 });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "home-ask-answer-dark.png") });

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
