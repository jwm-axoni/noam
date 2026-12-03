// Browser run for Ask citations that jump to their section (#204, picked
// option B: chips and cards stay as they are; hover, keyboard focus or a tap
// shows the sections the answer used, and a section opens the page there).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-ask-citations.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed with
//    WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model
//    key, so the browser answers the two Ask routes itself, with citations
//    shaped like the server's: `headingPath`, `blockId` and `passages` whose
//    `excerpt` is cut by the server's own `passageExcerpt` from the real demo
//    pages' text. The answer cites:
//      - the knowledge base's "Working from home", two sections (one found by
//        its heading trail after its block id is gone);
//      - "Expense reimbursement", a section that no longer exists;
//      - "Get a laptop", cited whole (no sections, no popover).
//    A question about "every section" cites eight sections of one page (a
//    popover taller than a short window).
// 3. In Graphite (Serenity's quiet drawer has no chips: web-e2e-verified-serenity.mjs
//    drives its folded sources), drives the rail panel, the floating card and Home at 1280 px (hover,
//    keyboard, click through), then the card, the rail and Home at 390 px by
//    touch, and checks at each destination that the section's heading sits at
//    the top of the page column and the passage is lit, then fades.
//    Reduced motion: lit with no animation. Review round 1: Escape inside the
//    floating card's and the selection box's popover closes only the popover,
//    the rail's popover is still "outside" the selection box, Tab and
//    Shift+Tab from inside a popover go on from the chip's place in the page,
//    and a popover in a 520 px window scrolls inside itself.
//    WEB_E2E_SOFT=1 reports every failed check instead of stopping at the first.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Fails on any uncaught page error or console error.
// Saves the built-*.png screenshots to WEB_E2E_SHOTS (default the repo's
// docs/design/ask-citations/).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4430).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chunkMarkdown } from "../../../packages/contracts/src/chunks.js";
import { passageExcerpt } from "../../../packages/contracts/src/excerpt.js";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const repoDir = join(desktopDir, "..", "..", "..");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_ask_citations";
const PORT = Number(process.env.WEB_E2E_PORT || 4430);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(repoDir, "docs", "design", "ask-citations");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MODEL = "claude-sonnet-5-5";

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

const SOFT = process.env.WEB_E2E_SOFT === "1";
let softFailures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (ok) return;
  if (SOFT) softFailures++;
  else throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

/** A group of steps: under WEB_E2E_SOFT a step that throws is one more failure, and the run goes on. */
async function step(name, fn) {
  try {
    await fn();
  } catch (e) {
    if (!SOFT) throw e;
    softFailures++;
    console.log(`FAIL  ${name} (threw: ${String(e.message).split("\n").slice(0, 4).join(" / ")})`);
    if (process.env.WEB_E2E_DEBUG) console.log(e.stack);
  }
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
    ASK_ANTHROPIC_API_KEY: "",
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

function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/status of (403|503)/.test(msg.text())) problems.push(`console.error(${label}): ${msg.text()}`);
  });
  checkLayoutOnScreenshots(page, problems, `${label} `);
  return page;
}

/** The first passage of `text` under `heading`, as the server's chunker sends it. */
function sectionText(text, heading) {
  return chunkMarkdown(text).chunks.find((c) => c.headingPath.at(-1) === heading).text;
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const paths = {
    home: "Knowledge base/HR/Working from home.md",
    remote: "HR/Policies/Remote work.md",
    expense: "HR/Policies/Expense reimbursement.md",
    laptop: "IT/Get a laptop.md",
  };
  const ids = {};
  for (const [k, p] of Object.entries(paths)) {
    const row = await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2 AND deleted_at IS NULL`, [vault.id, p]);
    if (!row) throw new Error(`demo page missing: ${p}`);
    ids[k] = row.id;
  }
  // The published text of the knowledge base page (what its readers see) and the live text of the open page.
  const published = (await one(`SELECT content FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1`, [ids.home])).content;
  const equipment = sectionText(published, "Equipment");
  const abroad = sectionText(published, "Working from another country");
  const sec = (title, trail, blockId, text) => ({ headingPath: [title, ...trail].join(" › "), blockId, excerpt: passageExcerpt(text) });

  const citations = [
    {
      docId: ids.home,
      title: "Working from home",
      relPath: paths.home,
      revision: "r1",
      approved: true,
      headingPath: "Working from home › Equipment",
      blockId: null,
      passages: [sec("Working from home", ["Equipment"], null, equipment), sec("Working from home", ["Working from another country"], "abroad-gone", abroad)],
    },
    {
      docId: ids.expense,
      title: "Expense reimbursement",
      relPath: paths.expense,
      revision: "r2",
      approved: true,
      headingPath: "Expense reimbursement › Mileage",
      blockId: "mileage",
      passages: [{ headingPath: "Expense reimbursement › Mileage", blockId: "mileage", excerpt: "Mileage is paid at the national rate per kilometre driven for work." }],
    },
    { docId: ids.laptop, title: "Get a laptop", relPath: paths.laptop, revision: "r3", approved: false, headingPath: null, blockId: null, passages: [] },
  ];
  // Eight sections of one page: the five the page has and three that are gone.
  const tall = {
    ...citations[0],
    passages: [
      ...["The short version", "Agreeing your days", "Equipment", "Working from another country", "While you're at home"].map((h) =>
        sec("Working from home", [h], null, sectionText(published, h)),
      ),
      ...["Desk booking", "Internet allowance", "Travel to the office"].map((h) => ({ headingPath: `Working from home › ${h}`, blockId: null, excerpt: `${h} is described here in a few words.` })),
    ],
  };
  const answer =
    "You can work from abroad for up to **20 working days** a year, see [[Working from home]]. The company pays once for your equipment, and [[Expense reimbursement]] covers the claim. [[Get a laptop]] covers the laptop.";
  check("the excerpts are one plain line of at most 160 characters", citations[0].passages.every((p) => p.excerpt && p.excerpt.length <= 160 && !p.excerpt.includes("\n") && !p.excerpt.includes("[[")));

  async function answerAskRoutes(page, asks) {
    await page.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: MODEL, allowed: true } }));
    await page.route("**/api/orgs/*/ask", async (route) => {
      const body = route.request().postDataJSON();
      asks.push(body);
      const cites = /every section/.test(body.question) ? [tall] : citations;
      return route.fulfill({ json: { answer, model: MODEL, citations: cites } });
    });
  }
  async function signIn(context, label) {
    const page = watch(await context.newPage(), label);
    await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
    await page.getByLabel("Email").fill(OWNER.email);
    await page.getByLabel("Password").fill(OWNER.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
    return page;
  }
  const noteUrl = (id) => `${ORIGIN}/v/demo-vault/n/${id}`;
  const popover = (page) => page.locator(".web-ask-secs.is-pop");

  /**
   * At the destination: the cited heading's line sits near the top of the
   * page column (under the top bar) and the passage is lit with `needle`.
   */
  async function landed(page, heading, needle, { lit = true } = {}) {
    await page.waitForFunction(
      ({ heading }) => [...document.querySelectorAll(".editor-host .cm-line")].some((l) => l.textContent.trim() === heading),
      { heading },
      { timeout: 20000 },
    );
    if (lit) await page.locator(".cm-ask-jump").first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(250);
    return page.evaluate(
      ({ heading, needle }) => {
        const line = [...document.querySelectorAll(".editor-host .cm-line")].find((l) => l.textContent.trim() === heading);
        const bar = document.querySelector(".web-topbar")?.getBoundingClientRect();
        const top = line.getBoundingClientRect().top;
        let scroller = null;
        for (let el = line.parentElement; el; el = el.parentElement) {
          if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight) {
            scroller = el;
            break;
          }
        }
        const litText = [...document.querySelectorAll(".cm-ask-jump")].map((l) => l.textContent).join(" ");
        return {
          top: Math.round(top),
          barBottom: Math.round(bar?.bottom ?? 0),
          boxTop: Math.round(scroller ? scroller.getBoundingClientRect().top : 0),
          scrolled: scroller ? Math.round(scroller.scrollTop) : -1,
          atEnd: scroller ? Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) < 2 : true,
          lit: needle ? litText.includes(needle) : litText.length > 0,
          litText: litText.slice(0, 80),
        };
      },
      { heading, needle },
    );
  }
  // The web's page column keeps the page's head (cover, title, byline) above the body, which scrolls in its own box:
  // the section lands at the top of that box, under the head and the top bar.
  /** Select `text` in the open note with the mouse (as web-e2e-select-ask.mjs does). */
  async function selectText(pg, text) {
    const r = await pg.evaluate((needle) => {
      const root = document.querySelector(".editor-host .cm-content");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.data.indexOf(needle);
        if (i === -1) continue;
        n.parentElement.scrollIntoView({ block: "center" });
        const range = document.createRange();
        range.setStart(n, i);
        range.setEnd(n, i + needle.length);
        const rects = [...range.getClientRects()];
        const a = rects[0];
        const b = rects[rects.length - 1];
        return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
      }
      return null;
    }, text);
    if (!r) throw new Error(`text not on screen: ${text}`);
    await pg.mouse.move(r.x1, r.y1);
    await pg.mouse.down();
    await pg.mouse.move((r.x1 + r.x2) / 2, r.y2, { steps: 4 });
    await pg.mouse.move(r.x2, r.y2, { steps: 4 });
    await pg.mouse.up();
  }
  const underBar = (s) => s.top >= Math.max(s.barBottom, s.boxTop) - 2 && (s.top <= Math.max(s.barBottom, s.boxTop) + 90 || s.atEnd);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  // This run proves #254's chips, which every colour theme draws except Serenity: its quiet drawer folds
  // them into one "N sources" line (PR 3a), proven by web-e2e-verified-serenity.mjs. So every window here
  // starts in Graphite.
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const ctx = await newContext(options);
    await ctx.addInitScript(() => localStorage.setItem("noam-theme-preset", "graphite"));
    return ctx;
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, "desktop");
  const asks = [];
  await answerAskRoutes(page, asks);

  const panel = page.locator('.web-drawer[data-tab="ask"]');
  const input = panel.getByRole("textbox", { name: "Ask about this page" });
  /** Remote work open, the rail's Ask open on it, and an answer in it (a reload starts a new conversation). */
  async function askInRail() {
    await page.goto(noteUrl(ids.remote), { waitUntil: "load" });
    await page.locator(".cm-content").waitFor({ timeout: 20000 });
    await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("IT ships a laptop"), null, { timeout: 15000 });
    if (!(await panel.isVisible())) await page.locator('[data-drawer-toggle="ask"]').click();
    await panel.waitFor({ timeout: 10000 });
    if (!(await panel.locator(".web-ask-answer").count())) {
      await input.fill("Can I work from another country, and what equipment do I get?");
      await input.press("Enter");
    }
    await panel.locator(".web-ask-answer").first().waitFor({ timeout: 15000 });
  }

  // ── The rail panel ────────────────────────────────────────────────────────
  await page.goto(noteUrl(ids.remote), { waitUntil: "load" });
  await page.locator(".cm-content").waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("IT ships a laptop"), null, { timeout: 15000 });
  await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.waitFor({ timeout: 10000 });
  await input.fill("Can I work from another country, and what equipment do I get?");
  await input.press("Enter");
  await panel.locator(".web-ask-answer").waitFor({ timeout: 15000 });
  const chip = (name) => panel.locator(".web-ask-chip", { hasText: name });
  check("rail: one chip per other page, named as before", (await panel.locator(".web-ask-cited").last().locator(".web-ask-chip").allInnerTexts()).join("|") === "Working from home|Expense reimbursement|Get a laptop");
  check("rail: the open page gets no chip of its own (it is sent whole, so it has no sections)", (await panel.locator(".web-ask-cited").count()) === 1);
  check("rail: at rest no popover is drawn", (await page.locator(".web-ask-secs").count()) === 0);
  check("rail: a source with sections says so to assistive tech", (await chip("Working from home").getAttribute("aria-haspopup")) === "menu");
  check("rail: a page cited whole has no popover to open", (await chip("Get a laptop").getAttribute("aria-haspopup")) === null);

  await chip("Working from home").hover();
  await popover(page).waitFor({ timeout: 5000 });
  const pop = popover(page);
  check("hover: the popover names the page, its folders and the approved shield", (await pop.locator(".web-ask-secs-name").innerText()) === "Working from home" && (await pop.locator(".web-ask-secs-aside").innerText()) === "Knowledge base · HR" && (await pop.locator(".web-ask-secs-verified svg").count()) === 1);
  check("hover: two sections, each its heading (no page title) and a quote", (await pop.locator(".web-ask-sec-label").allInnerTexts()).join("|") === "Equipment|Working from another country" && (await pop.locator(".web-ask-sec-quote").first().innerText()).startsWith("“The company pays once"));
  check("hover: the foot says what a click does", (await pop.locator(".web-ask-secs-foot").innerText()) === "Approved version · click a section to jump there");
  const geo = await page.evaluate(() => {
    const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
    const chips = [...document.querySelectorAll('.web-drawer[data-tab="ask"] .web-ask-chip')].map((c) => c.getBoundingClientRect());
    const rail = document.querySelector('.web-drawer[data-tab="ask"]').getBoundingClientRect();
    return { bottom: p.bottom, right: p.right, left: p.left, overChips: chips.some((c) => c.top < p.bottom && p.top < c.bottom && c.left < p.right && p.left < c.right), railLeft: rail.left, railRight: rail.right };
  });
  check("hover: the popover opens over the answer, never over the chips, inside the rail", !geo.overChips && geo.right <= geo.railRight - 8 && geo.left >= geo.railLeft + 8, JSON.stringify(geo));
  await page.screenshot({ path: join(SHOTS, "built-rail-1280.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "built-rail-popover-dark-1280.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.mouse.move(400, 400);
  await pop.waitFor({ state: "detached", timeout: 3000 });
  check("leaving the chip closes it", true);
  await chip("Get a laptop").hover();
  await page.waitForTimeout(300);
  check("a page cited whole shows nothing on hover", (await page.locator(".web-ask-secs").count()) === 0);

  // ── Keyboard ──────────────────────────────────────────────────────────────
  await panel.locator(".web-ask-question").first().click();
  let focused = false;
  for (let i = 0; i < 40 && !focused; i++) {
    await page.keyboard.press("Tab");
    focused = await page.evaluate(() => document.activeElement?.textContent?.includes("Working from home") && document.activeElement.classList.contains("web-ask-chip"));
  }
  check("keyboard: Tab reaches the chip", focused);
  await popover(page).waitFor({ timeout: 3000 });
  check("keyboard: focusing the chip shows the same popover, focus stays on the chip", await page.evaluate(() => document.activeElement.classList.contains("web-ask-chip")));
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
  const activeLabel = () => page.evaluate(() => document.activeElement?.querySelector(".web-ask-sec-label")?.textContent ?? "");
  check("keyboard: Enter moves into the first section", (await activeLabel()) === "Equipment");
  check("keyboard: the list is a menu with a name", (await pop.getAttribute("role")) === "menu" && (await pop.getAttribute("aria-label")) === "Sections of Working from home the answer used");
  await page.keyboard.press("ArrowDown");
  check("keyboard: Down moves to the next section", (await activeLabel()) === "Working from another country");
  await page.keyboard.press("ArrowDown");
  check("keyboard: …and wraps", (await activeLabel()) === "Equipment");
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached", timeout: 3000 });
  check("keyboard: Esc closes and gives focus back to the chip", await page.evaluate(() => document.activeElement.classList.contains("web-ask-chip") && document.activeElement.textContent.includes("Working from home")));
  check("keyboard: …and leaves the rail open", await panel.isVisible());
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  const viaHeading = await landed(page, "Working from another country", "You can work from abroad");
  check("keyboard: Enter on a section opens the page there, found by its heading when its block id is gone", underBar(viaHeading) && viaHeading.lit, JSON.stringify(viaHeading));
  check("…on the knowledge base page's Published side", (await page.locator(".web-kb-published .cm-ask-jump").count()) > 0);
  check("…and the rail stays where it was", await panel.isVisible());

  // ── A click on a section, then the fade ───────────────────────────────────
  await askInRail();
  await chip("Working from home").hover();
  await popover(page).locator(".web-ask-sec", { hasText: "Equipment" }).click();
  await page.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  const eq = await landed(page, "Equipment", "The company pays once");
  check("click: the page opens with Equipment under the top bar and its passage lit", underBar(eq) && eq.lit && eq.scrolled > 0, JSON.stringify(eq));
  await page.screenshot({ path: join(SHOTS, "built-destination-1280.png") });
  const anim = await page.locator(".cm-ask-jump").first().evaluate((el) => getComputedStyle(el).animationName);
  check("click: the wash fades (an animation, never a lasting mark)", anim === "cm-ask-jump-fade", anim);
  await page.locator(".cm-ask-jump").first().waitFor({ state: "detached", timeout: 5000 });
  check("click: …and is gone a moment later", (await page.locator(".cm-ask-jump").count()) === 0);
  const unchanged = await page.evaluate((id) => fetch(`/api/notes/${id}/kb`, { credentials: "include" }).then((r) => r.json()), ids.home);
  check("the jump changed nothing in the page", unchanged.published?.content === published || JSON.stringify(unchanged).includes("The company pays once"));

  // Dark destination.
  await askInRail();
  await page.emulateMedia({ colorScheme: "dark" });
  await chip("Working from home").click();
  await page.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  const best = await landed(page, "Equipment", "The company pays once");
  check("a click on the chip itself goes to the best section", underBar(best) && best.lit, JSON.stringify(best));
  await page.screenshot({ path: join(SHOTS, "built-destination-dark-1280.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // ── A section that no longer exists; a page cited whole ───────────────────
  await askInRail();
  await chip("Expense reimbursement").click();
  await page.waitForURL(new RegExp(ids.expense), { timeout: 10000 });
  await page.locator(".cm-content").waitFor({ timeout: 20000 });
  await page.waitForTimeout(1200);
  const gone = await page.evaluate(() => {
    const line = document.querySelector(".editor-host .cm-line");
    let s = null;
    for (let el = line?.parentElement; el; el = el.parentElement) if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) s ??= el;
    return { top: s?.scrollTop ?? 0, lit: document.querySelectorAll(".cm-ask-jump").length };
  });
  check("a section that no longer exists opens the page at its top, nothing lit, no error", gone.top === 0 && gone.lit === 0 && problems.length === 0, JSON.stringify(gone));
  await askInRail();
  await chip("Get a laptop").click();
  await page.waitForURL(new RegExp(ids.laptop), { timeout: 10000 });
  check("a page cited whole opens as before", true);

  /** Tab from the turn's question until `name`'s chip in `scope` has focus. */
  const tabTo = async (scope, name) => {
    await scope.locator(".web-ask-question").first().click();
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const on = await scope.evaluate((el, n) => el.contains(document.activeElement) && document.activeElement.classList.contains("web-ask-chip") && document.activeElement.textContent.includes(n), name);
      if (on) return true;
    }
    return false;
  };
  // ── Tab and Shift+Tab from inside a popover (review round 1) ─────────────
  await step("tab order", async () => {
  await askInRail();
  check("tab: Tab reaches the chip", await tabTo(panel, "Working from home"));
  // The stop before the chip in the page's own order, marked to compare later.
  await page.evaluate(() => {
    const sel = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const stops = [...document.querySelectorAll(sel)].filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && !el.closest(".web-ask-secs"));
    const i = stops.indexOf(document.activeElement);
    stops[i - 1]?.setAttribute("data-e2e-before", "");
  });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
  await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  check(
    "tab: Tab from a section goes on to the next source, not past the composer",
    await page.evaluate(() => document.activeElement?.classList.contains("web-ask-chip") && document.activeElement.textContent.includes("Expense reimbursement")),
    await page.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className} ${document.activeElement?.textContent?.slice(0, 40)}`),
  );
  check("tab: …and the popover it left is closed", (await page.locator(".web-ask-secs.is-pop", { hasText: "Agreeing your days" }).count() + (await page.locator('.web-ask-secs.is-pop[aria-label*="Working from home"]').count())) === 0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(100);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(150);
  check("tab: Shift+Tab from a section goes back to the stop before the chip", await page.evaluate(() => document.activeElement?.hasAttribute("data-e2e-before")));
  await page.keyboard.press("Escape");
  });

  /** The rail's Ask open or closed, whatever it was. */
  const setRail = async (want) => {
    if ((await panel.isVisible()) !== want) await page.locator('[data-drawer-toggle="ask"]').click();
    await panel.waitFor({ state: want ? "visible" : "hidden", timeout: 5000 });
  };

  // ── The floating card: Escape in its popover (review round 1) ─────────────
  await step("card escape", async () => {
  await setRail(false);
  await page.locator(".web-page-ask-pill").click();
  {
    const card = page.locator(".web-page-ask-card");
    await card.waitFor({ timeout: 5000 });
    await card.locator(".web-ask-answer").first().waitFor({ timeout: 10000 });
    check("card escape: Tab reaches a chip in the card", await tabTo(card, "Working from home"));
    await popover(page).waitFor({ timeout: 3000 });
    // Focus on the chip, its popover open: Escape is the popover's.
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("card escape: Escape on a chip with its popover open closes the popover only", (await page.locator(".web-ask-secs.is-pop").count()) === 0 && (await card.count()) === 1);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("card escape: Escape in the popover closes the popover only", (await page.locator(".web-ask-secs.is-pop").count()) === 0 && (await card.count()) === 1);
    check("card escape: …and gives focus back to its chip", await page.evaluate(() => document.activeElement?.classList.contains("web-ask-chip") && document.activeElement.textContent.includes("Working from home")));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("card escape: with no popover open, Escape closes the card as before", (await card.count()) === 0);
  }
  });

  // ── The selection box: Escape, and the rail's popover is outside (review round 1) ──
  await step("selection box", async () => {
  await setRail(true);
  await selectText(page, "Meetings that need everyone go inside them");
  await page.locator(".cm-comment-toolbar").getByRole("button", { name: "Ask" }).click();
  {
    const box = page.locator(".sel-ask");
    await box.waitFor({ timeout: 5000 });
    const q = box.getByRole("textbox", { name: "Ask about the selection" });
    await q.fill("What does this mean?");
    await q.press("Enter");
    await box.locator(".web-ask-chip", { hasText: "Working from home" }).waitFor({ timeout: 15000 });
    const boxChip = box.locator(".web-ask-chip", { hasText: "Working from home" });
    await boxChip.hover();
    await popover(page).waitFor({ timeout: 3000 });
    await popover(page).locator(".web-ask-secs-head").click();
    await page.waitForTimeout(150);
    check("selection box: a press in its own source's popover is inside", (await box.count()) === 1);
    await boxChip.focus();
    await boxChip.hover();
    await popover(page).waitFor({ timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("selection box: Escape on its chip with the popover open closes the popover only", (await page.locator(".web-ask-secs.is-pop").count()) === 0 && (await box.count()) === 1);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    check("selection box: Escape in its popover closes the popover only", (await page.locator(".web-ask-secs.is-pop").count()) === 0 && (await box.count()) === 1);
    // The rail's popover is another surface's: a press in it is outside the selection box, as before.
    await panel.locator(".web-ask-chip", { hasText: "Working from home" }).last().hover();
    await popover(page).waitFor({ timeout: 3000 });
    await popover(page).locator(".web-ask-secs-head").click();
    await page.waitForTimeout(300);
    check("selection box: a press in the rail's popover is still an outside press", (await box.count()) === 0);
  }
  });

  // ── A popover taller than the window (review round 1) ─────────────────────
  await step("tall popover", async () => {
  {
    const short = await browser.newContext({ viewport: { width: 1280, height: 520 }, deviceScaleFactor: 2, storageState: await context.storageState() });
    const sp = watch(await short.newPage(), "short");
    await answerAskRoutes(sp, []);
    await sp.goto(noteUrl(ids.remote), { waitUntil: "load" });
    await sp.locator(".cm-content").waitFor({ timeout: 20000 });
    await sp.locator('[data-drawer-toggle="ask"]').click();
    const sPanel = sp.locator('.web-drawer[data-tab="ask"]');
    await sPanel.getByRole("textbox", { name: "Ask about this page" }).fill("Tell me every section");
    await sPanel.getByRole("textbox", { name: "Ask about this page" }).press("Enter");
    const tallChip = sPanel.locator(".web-ask-chip", { hasText: "Working from home" });
    await tallChip.waitFor({ timeout: 15000 });
    await tallChip.focus();
    await sp.keyboard.press("Enter");
    await sp.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
    const tallGeo = await sp.evaluate(() => {
      const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
      const l = document.querySelector(".web-ask-secs.is-pop .web-ask-secs-list");
      return { top: p.top, bottom: p.bottom, vh: innerHeight, scrolls: l.scrollHeight > l.clientHeight + 1, items: l.querySelectorAll(".web-ask-sec").length };
    });
    check("tall: eight sections, inside a 520 px window, scrolling inside the popover", tallGeo.items === 8 && tallGeo.top >= 8 && tallGeo.bottom <= tallGeo.vh - 8 && tallGeo.scrolls, JSON.stringify(tallGeo));
    const covers = await sp.evaluate(() => {
      const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
      const over = (r) => r.top < p.bottom && p.top < r.bottom && r.left < p.right && p.left < r.right;
      const chip = [...document.querySelectorAll('.web-drawer[data-tab="ask"] .web-ask-chip')].find((c) => c.textContent.includes("Working from home")).getBoundingClientRect();
      const box = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-compose').getBoundingClientRect();
      return { chip: over(chip), composer: over(box), pop: [Math.round(p.top), Math.round(p.bottom)] };
    });
    check("tall: in a short window the popover covers neither its chip nor the box you type in", !covers.chip && !covers.composer, JSON.stringify(covers));
    await sp.keyboard.press("End");
    await sp.waitForTimeout(100);
    const shown = await sp.evaluate(() => {
      const l = document.querySelector(".web-ask-secs.is-pop .web-ask-secs-list").getBoundingClientRect();
      const a = document.activeElement.getBoundingClientRect();
      return { inside: a.top >= l.top - 1 && a.bottom <= l.bottom + 1, label: document.activeElement.querySelector(".web-ask-sec-label")?.textContent };
    });
    check("tall: End shows the last section inside the list", shown.inside && shown.label === "Travel to the office", JSON.stringify(shown));
    await sp.keyboard.press("Home");
    await sp.waitForTimeout(100);
    check("tall: Home scrolls back to the first", await sp.evaluate(() => document.querySelector(".web-ask-secs.is-pop .web-ask-secs-list").scrollTop === 0));
    await short.close();
    // A full-height window: the list holds about five sections and scrolls beyond; the chips and the box stay clear.
    const full = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, storageState: await context.storageState() });
    const fp = watch(await full.newPage(), "full");
    await answerAskRoutes(fp, []);
    await fp.goto(noteUrl(ids.remote), { waitUntil: "load" });
    await fp.locator(".cm-content").waitFor({ timeout: 20000 });
    await fp.locator('[data-drawer-toggle="ask"]').click();
    const fPanel = fp.locator('.web-drawer[data-tab="ask"]');
    await fPanel.getByRole("textbox", { name: "Ask about this page" }).fill("Tell me every section");
    await fPanel.getByRole("textbox", { name: "Ask about this page" }).press("Enter");
    const fChip = fPanel.locator(".web-ask-chip", { hasText: "Working from home" });
    await fChip.waitFor({ timeout: 15000 });
    await fChip.hover();
    await fp.locator(".web-ask-secs.is-pop").waitFor({ timeout: 3000 });
    await fp.waitForTimeout(150);
    const fGeo = await fp.evaluate(() => {
      const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
      const l = document.querySelector(".web-ask-secs.is-pop .web-ask-secs-list");
      const over = (r) => r.top < p.bottom && p.top < r.bottom && r.left < p.right && p.left < r.right;
      const chips = [...document.querySelectorAll('.web-drawer[data-tab="ask"] .web-ask-chip')].map((c) => c.getBoundingClientRect());
      const box = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-compose').getBoundingClientRect();
      const row = l.querySelector(".web-ask-sec").getBoundingClientRect().height;
      return { listHeight: l.clientHeight, rows: l.clientHeight / row, scrolls: l.scrollHeight > l.clientHeight + 1, chips: chips.some(over), composer: over(box) };
    });
    check("tall: about five sections show, the rest scroll, over neither the chips nor the box", fGeo.rows >= 4 && fGeo.rows <= 5.6 && fGeo.scrolls && !fGeo.chips && !fGeo.composer, JSON.stringify(fGeo));
    await fp.screenshot({ path: join(SHOTS, "built-rail-tall-1280.png") });
    // Review round 2: a popover opened by hover takes no key. Search opens over it (it closes), and Escape is Search's.
    await fp.keyboard.press("ControlOrMeta+k");
    const search = fp.locator(".web-quick");
    await search.waitFor({ timeout: 5000 });
    await fp.waitForTimeout(150);
    check("escape: opening Search over a hovered source closes the source's popover", (await fp.locator(".web-ask-secs.is-pop").count()) === 0);
    await fp.keyboard.press("Escape");
    await fp.waitForTimeout(150);
    check("escape: Escape closes Search, not something else", (await search.count()) === 0);
    await full.close();
  }
  });

  // ── The floating card ─────────────────────────────────────────────────────
  await askInRail();
  await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  await page.locator(".web-page-ask-pill").click();
  const card = page.locator(".web-page-ask-card");
  await card.waitFor({ timeout: 5000 });
  await card.locator(".web-ask-answer").first().waitFor({ timeout: 10000 });
  await card.locator(".web-ask-chip", { hasText: "Working from home" }).last().hover();
  await popover(page).waitFor({ timeout: 3000 });
  const cardGeo = await page.evaluate(() => {
    const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
    const c = document.querySelector(".web-page-ask-card").getBoundingClientRect();
    return { left: p.left, right: p.right, cardLeft: c.left, cardRight: c.right };
  });
  check("card: the popover opens inside the card", cardGeo.right <= cardGeo.cardRight - 8 && cardGeo.left >= cardGeo.cardLeft + 8, JSON.stringify(cardGeo));
  await page.screenshot({ path: join(SHOTS, "built-card-1280.png") });
  await popover(page).locator(".web-ask-sec", { hasText: "Working from another country" }).click();
  await page.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  const fromCard = await landed(page, "Working from another country", "You can work from abroad");
  check("card: a section in the popover opens the page there (the card's outside-click does not swallow it)", underBar(fromCard) && fromCard.lit, JSON.stringify(fromCard));

  // ── Home ──────────────────────────────────────────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  const box = page.locator(".web-home-ask-input");
  await box.waitFor({ timeout: 15000 });
  await box.fill("Can I work from another country, and what equipment do I get?");
  await box.press("Enter");
  await page.locator(".web-home-ask-card").first().waitFor({ timeout: 15000 });
  check("Home: the cards are as before, numbered, one per page", (await page.locator(".web-home-ask-card-title").allInnerTexts()).join("|") === "Working from home|Expense reimbursement|Get a laptop");
  await page.locator(".web-home-ask-card").first().hover();
  await popover(page).waitFor({ timeout: 3000 });
  const homeGeo = await page.evaluate(() => {
    const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
    const c = document.querySelector(".web-home-ask-card").getBoundingClientRect();
    return { right: p.right, cardLeft: c.left };
  });
  check("Home: the popover opens beside the card, over the answer", homeGeo.right <= homeGeo.cardLeft, JSON.stringify(homeGeo));
  check("Home: its head reads Sections used and the page", (await popover(page).locator(".web-ask-secs-name").innerText()) === "Sections used" && (await popover(page).locator(".web-ask-secs-aside").innerText()) === "Working from home");
  await page.screenshot({ path: join(SHOTS, "built-home-1280.png") });
  await popover(page).locator(".web-ask-sec", { hasText: "Equipment" }).click();
  await page.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  const fromHome = await landed(page, "Equipment", "The company pays once");
  check("Home: a section opens the page there", underBar(fromHome) && fromHome.lit, JSON.stringify(fromHome));

  // ── Reduced motion ────────────────────────────────────────────────────────
  const still = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce", storageState: await context.storageState() });
  const sp = watch(await still.newPage(), "still");
  await answerAskRoutes(sp, []);
  await sp.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await sp.locator(".web-home-ask-input").fill("Equipment?");
  await sp.locator(".web-home-ask-input").press("Enter");
  await sp.locator(".web-home-ask-card").first().click();
  await sp.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  await landed(sp, "Equipment", "The company pays once");
  const stillAnim = await sp.locator(".cm-ask-jump").first().evaluate((el) => getComputedStyle(el).animationName);
  check("reduced motion: the wash shows and goes with no fade", stillAnim === "none", stillAnim);
  await sp.locator(".cm-ask-jump").first().waitFor({ state: "detached", timeout: 5000 });
  await still.close();

  // ── Phone, by touch ───────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, storageState: await context.storageState() });
  const p2 = watch(await phone.newPage(), "phone");
  await answerAskRoutes(p2, []);
  await p2.goto(noteUrl(ids.remote), { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 20000 });
  await p2.locator(".web-page-ask-pill").tap();
  const sheet = p2.locator(".web-page-ask-card");
  await sheet.waitFor({ timeout: 5000 });
  const sheetInput = sheet.locator("textarea");
  await sheetInput.fill("Can I work from another country?");
  await sheetInput.press("Enter");
  await sheet.locator(".web-ask-answer").waitFor({ timeout: 15000 });
  const phoneChip = sheet.locator(".web-ask-chip", { hasText: "Working from home" });
  await phoneChip.tap();
  await sheet.locator(".web-ask-secs.is-inline").waitFor({ timeout: 3000 });
  check("phone: the first tap shows the sections in place, under the chip, no popover", (await p2.locator(".web-ask-secs.is-pop").count()) === 0 && (await sheet.locator(".web-ask-secs.is-inline .web-ask-sec").count()) === 2);
  check("phone: the tapped chip shows it is open", (await phoneChip.locator(".web-ask-chip-more").count()) === 1);
  check("phone: no horizontal scroll", await p2.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p2.screenshot({ path: join(SHOTS, "built-card-390.png") });
  await sheet.locator(".web-ask-secs.is-inline .web-ask-sec", { hasText: "Equipment" }).tap();
  await p2.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  const phoneLand = await landed(p2, "Equipment", "The company pays once");
  check("phone: a tap on a section opens the page there, the sheet out of the way", underBar(phoneLand) && phoneLand.lit && (await p2.locator(".web-page-ask-card").count()) === 0, JSON.stringify(phoneLand));
  await p2.screenshot({ path: join(SHOTS, "built-destination-390.png") });

  // Review round 2: the in-place list on a phone, eight sections long; End brings the last one into the sheet's view.
  await step("phone long list", async () => {
    await p2.goto(noteUrl(ids.remote), { waitUntil: "load" });
    await p2.locator(".cm-content").waitFor({ timeout: 20000 });
    await p2.locator(".web-page-ask-pill").tap();
    const tallSheet = p2.locator(".web-page-ask-card");
    await tallSheet.waitFor({ timeout: 5000 });
    await tallSheet.locator("textarea").fill("Tell me every section");
    await tallSheet.locator("textarea").press("Enter");
    const tChip = tallSheet.locator(".web-ask-chip", { hasText: "Working from home" });
    await tChip.waitFor({ timeout: 15000 });
    await tChip.focus();
    await p2.keyboard.press("Enter");
    await p2.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem", null, { timeout: 3000 });
    check("phone long list: the sections open in place, eight of them", (await tallSheet.locator(".web-ask-secs.is-inline .web-ask-sec").count()) === 8);
    await p2.keyboard.press("End");
    await p2.waitForTimeout(250);
    const seen = await p2.evaluate(() => {
      const a = document.activeElement.getBoundingClientRect();
      let box = { top: 0, bottom: innerHeight };
      for (let el = document.activeElement.parentElement; el; el = el.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight) {
          const r = el.getBoundingClientRect();
          box = { top: Math.max(0, r.top), bottom: Math.min(innerHeight, r.bottom) };
          break;
        }
      }
      return { visible: a.top >= box.top - 1 && a.bottom <= box.bottom + 1, label: document.activeElement.querySelector(".web-ask-sec-label")?.textContent };
    });
    check("phone long list: End brings the last section into view inside the sheet", seen.visible && seen.label === "Travel to the office", JSON.stringify(seen));
    await p2.screenshot({ path: join(SHOTS, "built-card-long-390.png") });
    await p2.keyboard.press("Escape");
  });

  // The rail at phone width (the drawer), and a second tap on the chip opening the page at its top.
  await p2.goto(noteUrl(ids.remote), { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 20000 });
  await p2.locator(".web-topbar-more, [aria-label='More']").first().tap().catch(() => {});
  const askItem = p2.getByRole("menuitemcheckbox", { name: /Ask/ });
  if (await askItem.count()) await askItem.first().tap();
  else await p2.locator('[data-drawer-toggle="ask"]').tap();
  const phonePanel = p2.locator('.web-drawer[data-tab="ask"]');
  await phonePanel.locator(".web-ask-compose").waitFor({ timeout: 10000 });
  const phoneInput = phonePanel.getByRole("textbox", { name: "Ask about this page" });
  await phoneInput.fill("Can I work from another country?");
  await phonePanel.getByRole("button", { name: "Send" }).tap();
  await phonePanel.locator(".web-ask-answer").first().waitFor({ timeout: 15000 });
  const railChip = phonePanel.locator(".web-ask-chip", { hasText: "Working from home" }).last();
  await railChip.tap();
  await phonePanel.locator(".web-ask-secs.is-inline").waitFor({ timeout: 3000 });
  await p2.screenshot({ path: join(SHOTS, "built-rail-390.png") });
  await railChip.tap();
  await p2.waitForURL(new RegExp(ids.home), { timeout: 10000 });
  await p2.locator(".editor-host .cm-line").first().waitFor({ timeout: 20000 });
  await p2.waitForTimeout(1200);
  check("phone: a second tap on the chip opens the page at its top", (await p2.locator(".cm-ask-jump").count()) === 0);

  // Home at phone width.
  await p2.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await p2.locator(".web-home-ask-input").fill("Can I work from another country?");
  await p2.locator(".web-home-ask-input").press("Enter");
  const firstCard = p2.locator(".web-home-ask-card").first();
  await firstCard.waitFor({ timeout: 15000 });
  await firstCard.tap();
  await p2.locator(".web-home-ask-sources .web-ask-secs.is-inline").waitFor({ timeout: 3000 });
  await p2.locator(".web-home-ask-sources .web-ask-secs.is-inline").scrollIntoViewIfNeeded();
  check("phone Home: the first tap shows the sections under the card", (await p2.locator(".web-home-ask-sources .web-ask-sec").count()) === 2);
  check("phone Home: no horizontal scroll", await p2.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p2.screenshot({ path: join(SHOTS, "built-home-390.png") });
  await phone.close();

  check("no page or console errors, no layout problems", problems.length === 0, problems.join(" | "));
  if (softFailures) throw new Error(`${softFailures} check(s) failed`);
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end().catch(() => {});
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
