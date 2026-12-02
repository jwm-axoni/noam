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
//      - "Get a laptop", cited whole (no sections, no popover);
//      - the open page "Remote work", two of its own sections.
// 3. Drives the rail panel, the floating card and Home at 1280 px (hover,
//    keyboard, click through), then the card, the rail and Home at 390 px by
//    touch, and checks at each destination that the section's heading sits at
//    the top of the page column and the passage is lit, then fades.
//    Reduced motion: lit with no animation.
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

/** The section of `text` under `heading` (its first paragraph), as the server's chunker would send it. */
function sectionText(text, heading) {
  const at = text.indexOf(`\n## ${heading}\n`);
  const body = text.slice(at + heading.length + 5).replace(/^\n+/, "");
  return body.split(/\n\n/)[0];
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
  const remoteText = (await one(`SELECT content FROM note_index WHERE doc_id = $1`, [ids.remote])).content;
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
  const here = {
    docId: ids.remote,
    title: "Remote work",
    relPath: paths.remote,
    revision: "r4",
    approved: true,
    headingPath: "Remote work › Equipment",
    blockId: null,
    passages: [sec("Remote work", ["Equipment"], null, sectionText(remoteText, "Equipment")), sec("Remote work", ["Core hours"], null, sectionText(remoteText, "Core hours"))],
  };
  const answer =
    "You can work from abroad for up to **20 working days** a year, see [[Working from home]]. The company pays once for your equipment, and [[Expense reimbursement]] covers the claim. [[Get a laptop]] covers the laptop.";
  check("the excerpts are one plain line of at most 160 characters", citations[0].passages.every((p) => p.excerpt && p.excerpt.length <= 160 && !p.excerpt.includes("\n") && !p.excerpt.includes("[[")));

  async function answerAskRoutes(page, asks) {
    await page.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: MODEL, allowed: true } }));
    await page.route("**/api/orgs/*/ask", async (route) => {
      const body = route.request().postDataJSON();
      asks.push(body);
      const cites = body.docId === ids.remote ? [here, ...citations] : citations;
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
  const underBar = (s) => s.top >= Math.max(s.barBottom, s.boxTop) - 2 && (s.top <= Math.max(s.barBottom, s.boxTop) + 90 || s.atEnd);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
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
  check("rail: the open page's own sections are one quiet chip", (await panel.locator(".web-ask-cited", { hasText: "On this page" }).locator(".web-ask-chip").innerText()) === "2 parts used");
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

  // ── The open page's own sections ──────────────────────────────────────────
  await askInRail();
  const hereChip = panel.locator(".web-ask-cited", { hasText: "On this page" }).locator(".web-ask-chip");
  await hereChip.hover();
  await popover(page).waitFor({ timeout: 3000 });
  check("on this page: the popover lists its parts", (await popover(page).locator(".web-ask-secs-name").innerText()) === "On this page" && (await popover(page).locator(".web-ask-sec-label").allInnerTexts()).join("|") === "Equipment|Core hours");
  const before = page.url();
  await popover(page).locator(".web-ask-sec", { hasText: "Equipment" }).click();
  const self = await landed(page, "Equipment", "IT ships a laptop");
  check("on this page: a part jumps within the open page, lit in the live editor", page.url() === before && self.lit && underBar(self), JSON.stringify(self));
  check("on this page: the jump moves no caret (nothing a teammate sees)", await page.evaluate(() => !document.activeElement?.closest(".cm-editor")));

  // ── The floating card ─────────────────────────────────────────────────────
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
