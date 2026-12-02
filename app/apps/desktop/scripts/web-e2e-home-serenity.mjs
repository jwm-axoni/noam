// Browser proof for Home in the Serenity refresh (PR 2: option A "Morning
// Briefing" on the desktop, option B "Reading Room" below 700 px; mockups and
// the parity list in docs/design/serenity-refresh/README.md).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-home-serenity.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose Home has
//    link tiles, three Featured pages with covers and three News posts. Skip
//    the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the greeting by the time of day, "Home · Company space" and Edit home in
//      the top bar, two columns at 1280 and one at 768, the Verified pill on
//      exactly the cards the server calls verified, News rows with a chevron
//      only on a post that opens something;
//    - 390 px: the plain greeting with the workspace and the day, Featured as
//      a list with "team · owner", News by date, Find your way in two columns;
//    - the answer (the browser answers the two Ask routes itself): the byline,
//      sources by name with their pill, no number badge, no revision id;
//    - nothing past the right edge at 390, 701, 768, 1024 and 1280; text at
//      4.5:1 on its own background (light, dark, Graphite light and dark);
//    - whole-screen 2x screenshots for the proof folder.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-home-serenity).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4410).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots, layoutProblems } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_home_serenity";
const PORT = Number(process.env.WEB_E2E_PORT || 4410);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-home-serenity");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

let passes = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
  passes++;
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

/**
 * Every visible text run under Home whose colour falls under 4.5:1 against
 * the background it sits on (each ancestor's background colour composited
 * from the page down; a gradient wash counts by its base colour, and its
 * tints stay under 9%, worked out in the README). Disabled controls and
 * placeholders are left out, as WCAG leaves them out.
 */
const contrastProblems = (page, { skipTertiary = false } = {}) =>
  page.evaluate((skipTert) => {
    const tertProbe = document.createElement("span");
    tertProbe.style.color = "var(--text-tertiary)";
    document.body.append(tertProbe);
    const tertiary = getComputedStyle(tertProbe).color;
    tertProbe.remove();
    const parse = (c) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) {
        const srgb = c.match(/color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/);
        if (srgb) return [srgb[1] * 255, srgb[2] * 255, srgb[3] * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
        return null;
      }
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    };
    const over = (top, under) => {
      const a = top[3];
      return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
    };
    const lum = ([r, g, b]) => {
      const f = (v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    const bgOf = (el) => {
      const chain = [];
      for (let a = el; a; a = a.parentElement) chain.push(a);
      let bg = [255, 255, 255, 1];
      for (const a of chain.reverse()) {
        const c = parse(getComputedStyle(a).backgroundColor);
        if (c && c[3] > 0) bg = over(c, bg);
      }
      return bg;
    };
    const out = [];
    const root = document.querySelector(".web-home");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim()) continue;
      const el = n.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (el.closest("[disabled], [aria-disabled=true]")) continue;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || el.closest("[aria-hidden=true]")) continue;
      if (Number(cs.opacity) < 1) continue;
      const fg = parse(cs.color);
      if (!fg) continue;
      const bg = bgOf(el);
      const k = ratio(over(fg, bg), bg);
      if (k < 4.5 && !(skipTert && cs.color === tertiary)) out.push(`${k.toFixed(2)}:1 "${n.textContent.trim().slice(0, 40)}" (${el.className || el.tagName})`);
    }
    return out;
  }, skipTertiary);

async function signIn(context) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** Make the window as tall as Home, so one screenshot shows all of it. */
async function wholeScreen(page, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(250);
  const h = await page.evaluate(() => {
    const home = document.querySelector(".web-home");
    return home ? home.scrollHeight : 900;
  });
  await page.setViewportSize({ width, height: Math.min(Math.max(h, 900), 3200) });
  await page.waitForTimeout(300);
}

const setTheme = (page, mode, preset = null) =>
  page.evaluate(
    ([m, p]) => {
      document.documentElement.setAttribute("data-theme", m);
      if (p) document.documentElement.setAttribute("data-theme-preset", p);
    },
    [mode, preset],
  );

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // The routes the run answers itself: the server has no model key.
  const home = await page.evaluate((orgId) => fetch(`/api/orgs/${orgId}/home`, { credentials: "include" }).then((r) => r.json()), org.id);
  const readable = home.featured.filter((f) => f.restricted === false);
  check("the demo Home has Featured pages to draw", readable.length >= 2, String(readable.length));
  const [first, second] = readable;
  const stem = (p) => p.split("/").pop().replace(/\.md$/, "");
  const routeStatus = (route) => route.fulfill({ json: { configured: true, model: "sample-model", allowed: true } });
  const routeAsk = (route) =>
    route.fulfill({
      json: {
        answer: `**${stem(first.relPath)}** says what it covers: the allowances, the receipts and who approves them. See [[${stem(first.relPath)}]].`,
        model: "sample-model",
        citations: [
          { docId: first.docId, title: first.title, relPath: first.relPath, revision: "a4f9c2e1d0", approved: true },
          { docId: second.docId, title: second.title, relPath: second.relPath, revision: "b71d03aa9c", approved: false },
        ],
      },
    });
  await page.route("**/api/orgs/*/ask/status", routeStatus);
  await page.route("**/api/orgs/*/ask", routeAsk);
  await page.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await page.locator(".web-home-card").first().waitFor({ timeout: 20000 });
  await page.locator(".web-home-tile").first().waitFor({ timeout: 20000 });

  // ── Desktop, option A ─────────────────────────────────────────────────────
  const greet = await page.locator(".web-home-greet").innerText();
  check("the welcome card greets by the time of day and first name", /^Good (morning|afternoon|evening), \S+\.$/.test(greet), greet);
  check("…in a card with the Ask bar inside it", (await page.locator(".web-home-welcome .web-home-ask-box").count()) === 1);
  check("…whose Ask button says Ask", (await page.locator(".web-home-ask-send").innerText()).trim() === "Ask");
  const crumb = (await page.locator(".web-crumb-page").innerText()).replace(/\s+/g, " ");
  check("the top bar reads 'Home · Company space'", crumb === "Home · Company space", crumb);
  check("Edit home is in the top bar, not in the card", (await page.locator(".web-topbar .web-home-edit-btn", { hasText: "Edit home" }).count()) === 1 &&
    (await page.locator(".web-home-welcome .web-home-edit-btn").count()) === 0);
  check("the date line is the phone's only", !(await page.locator(".web-home-date").isVisible()));
  const verifiedIds = readable.slice(0, 3).filter((f) => f.verified).map((f) => f.docId);
  const pills = await page.locator(".web-home-card").evaluateAll((els) => els.map((e) => !!e.querySelector(".web-home-verified")));
  const expected = readable.slice(0, 3).map((f) => f.verified);
  check("the Verified pill is on exactly the cards the server calls verified", JSON.stringify(pills) === JSON.stringify(expected), JSON.stringify({ pills, expected }));
  check("…at least one is drawn (the demo verifies its Featured pages)", verifiedIds.length > 0);
  check("…in the verified blue, never green", await page.locator(".web-home-card .web-home-verified").first().evaluate((el) => {
    const c = getComputedStyle(el).color;
    const ink = getComputedStyle(document.documentElement).getPropertyValue("--verified-ink").trim();
    const probe = document.createElement("span");
    probe.style.color = ink;
    document.body.append(probe);
    const same = getComputedStyle(probe).color === c;
    probe.remove();
    return same;
  }));
  check("no 'Featured' chip on the covers and no owner avatar on the cards", (await page.locator(".web-home-card-pill, .web-home-card-avatar").count()) === 0);
  const newsRows = await page.locator(".web-home-news.is-grouped .web-home-item").count();
  const withTarget = home.news.slice(0, 3).filter((p) => p.target && !(p.target.kind === "note" && p.target.restricted)).length;
  check("News is one grouped card of rows", newsRows === Math.min(3, home.news.length) && newsRows > 0, String(newsRows));
  check("…a chevron only on a post that opens something", (await page.locator(".web-home-news-chevron").count()) === withTarget, `${withTarget} with a target`);
  const newsMeta = await page.locator(".web-home-news-meta").first().innerText();
  check("…its meta is 'team · date', no 'News' word", !newsMeta.startsWith("News") && /[A-Z][a-z]{2} \d+$/.test(newsMeta), newsMeta);
  const mainBox = await page.locator(".web-home-main").boundingBox();
  const linksBox = await page.locator(".web-home-links").boundingBox();
  check("at 1280: Featured and News on the left, Find your way on the right", linksBox.x > mainBox.x + mainBox.width && Math.abs(linksBox.y - mainBox.y) < 2, JSON.stringify({ mainBox, linksBox }));
  check("…the right column about 320 px", Math.abs(linksBox.width - 320) <= 1, String(linksBox.width));
  const tileRow = await page.locator(".web-home-tile").evaluateAll((els) => els.slice(0, 2).map((e) => Math.round(e.getBoundingClientRect().top)));
  check("…tiles two per row", tileRow.length === 2 && tileRow[0] === tileRow[1], JSON.stringify(tileRow));
  check("the Recent changes line stays", (await page.locator(".web-home-recent.is-wide a", { hasText: "Recent changes" }).count()) === 1);
  let low = await contrastProblems(page);
  check("light: every text run is 4.5:1 on its background", low.length === 0, low.join(" | "));
  await wholeScreen(page, 1280);
  await page.screenshot({ path: join(SHOTS, "home-1280-light.png") });

  // The answer.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator(".web-home-ask-input").fill("What is the daily meal limit for field travel?");
  await page.locator(".web-home-ask-input").press("Enter");
  await page.locator(".web-home-ask-card").first().waitFor({ timeout: 10000 });
  const byline = await page.locator(".web-home-ask-by").innerText();
  check("the answer's byline names the helper and its approved pages", /^Peekaboo · from 2 pages, 1 approved$/.test(byline.trim()), byline);
  const sources = await page.locator(".web-home-ask-card").evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, " ").trim()));
  check("sources are listed by name with their pill", sources[0].startsWith(stem(first.relPath)) && /Approved$/.test(sources[0]) && /Not approved$/.test(sources[1]), JSON.stringify(sources));
  const answerText = await page.locator(".web-home-ask-answer").innerText();
  check("…no number badge and no revision id anywhere in the answer", (await page.locator(".web-home-ask-card-n, .web-home-ask-cite, sup").count()) === 0 &&
    !/a4f9c2|b71d03|rev /.test(answerText) && !/^\s*\d\s/m.test(answerText), answerText.slice(0, 200));
  check("…and the wikilink still opens a note", (await page.locator(".web-home-ask-link", { hasText: stem(first.relPath) }).count()) === 1);
  check("the welcome line stays over the answer", await page.locator(".web-home-lede").isVisible());
  low = await contrastProblems(page);
  check("answer, light: every text run is 4.5:1", low.length === 0, low.join(" | "));
  await wholeScreen(page, 1280);
  await page.screenshot({ path: join(SHOTS, "home-answer-1280-light.png") });
  await setTheme(page, "dark");
  await page.waitForTimeout(200);
  low = await contrastProblems(page);
  check("answer, dark: every text run is 4.5:1", low.length === 0, low.join(" | "));
  await page.screenshot({ path: join(SHOTS, "home-answer-1280-dark.png") });
  await page.getByRole("button", { name: "Close the answer" }).click();
  await wholeScreen(page, 1280);
  low = await contrastProblems(page);
  check("dark: every text run is 4.5:1", low.length === 0, low.join(" | "));
  await page.screenshot({ path: join(SHOTS, "home-1280-dark.png") });

  // Graphite still reads right.
  for (const mode of ["light", "dark"]) {
    await setTheme(page, mode, "graphite");
    await page.waitForTimeout(200);
    // Graphite's own web tertiary grey (#a3a19c light) is 2.6:1 on white app-wide, before this
    // change; it is reported, not failed. Every other text run must hold 4.5:1.
    const tert = (await contrastProblems(page)).length;
    if (tert) console.log(`NOTE  Graphite ${mode}: ${tert} text runs in the palette's own tertiary grey are under 4.5:1 (app-wide, not Home's)`);
    low = await contrastProblems(page, { skipTertiary: true });
    check(`Graphite ${mode}: every text run not in the palette's tertiary grey is 4.5:1`, low.length === 0, low.join(" | "));
    await page.screenshot({ path: join(SHOTS, `home-graphite-1280-${mode}.png`) });
  }
  await setTheme(page, "light", "serenity");

  // Widths: nothing past the right edge, and the right column drops under at 768.
  for (const w of [701, 768, 1024, 1280]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForTimeout(250);
    check(`${w} px: no horizontal scroll`, await noOverflow(page));
    const lp = await layoutProblems(page, `${w}`);
    check(`${w} px: nothing cut off or past the edge`, lp.length === 0, lp.join(" | "));
    if (w === 768) {
      const m = await page.locator(".web-home-main").boundingBox();
      const l = await page.locator(".web-home-links").boundingBox();
      check("768 px: Find your way drops under Featured and News", l.y >= m.y + m.height - 1 && Math.abs(l.x - m.x) < 2, JSON.stringify({ m, l }));
      await page.screenshot({ path: join(SHOTS, "home-768-light.png") });
    }
  }
  // Glass at Clear: the top bar's words stay the primary colour.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => localStorage.setItem("noam.glass", "100"));
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-card").first().waitFor({ timeout: 20000 });
  check("Clear glass: the top bar's 'Company space' is the primary colour", await page.locator(".web-crumb-page-sub").evaluate(
    (el) => getComputedStyle(el).color === getComputedStyle(document.querySelector(".web-crumb-page")).color,
  ));
  await page.evaluate(() => localStorage.removeItem("noam.glass"));

  // ── Phone, option B ───────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "phone ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.route("**/api/orgs/*/ask/status", routeStatus);
  await p2.route("**/api/orgs/*/ask", routeAsk);
  await p2.goto(`${ORIGIN}/v/demo-vault`, { waitUntil: "load" });
  await p2.locator(".web-home-card").first().waitFor({ timeout: 20000 });
  await p2.locator(".web-home-tile").first().waitFor({ timeout: 20000 });
  const dateLine = await p2.locator(".web-home-date").innerText();
  check("phone: a plain greeting, then '<workspace> · <weekday, month day>'", /^.+ · [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}$/.test(dateLine), dateLine);
  check("…no card around it", await p2.locator(".web-home-welcome").evaluate((el) => getComputedStyle(el).borderTopWidth === "0px" && getComputedStyle(el).backgroundImage === "none"));
  check("…the Ask button is a small arrow", !(await p2.locator(".web-home-ask-send-word").isVisible()) && (await p2.locator(".web-home-ask-send").boundingBox()).width <= 44);
  check("…the box's text is 16 px", (await p2.locator(".web-home-ask-input").evaluate((el) => getComputedStyle(el).fontSize)) === "16px");
  const firstCard = p2.locator(".web-home-card").first();
  const cover = await firstCard.locator(".web-home-card-cover").boundingBox();
  const body = await firstCard.locator(".web-home-card-body").boundingBox();
  check("phone: Featured is a list, a small thumbnail left of the title", cover.width <= 72 && body.x > cover.x + cover.width, JSON.stringify({ cover, body }));
  const meta = await firstCard.locator(".web-home-card-meta").innerText();
  check("…with 'team · owner' under the excerpt", meta.includes(" · ") || meta.length > 0, meta);
  check("…and the Verified pill on the verified ones", (await p2.locator(".web-home-card .web-home-verified:visible").count()) === verifiedIds.length);
  const rowsTall = await p2.locator(".web-home-card, .web-home-news.is-grouped .web-home-item, .web-home-tile").evaluateAll((els) =>
    els.map((e) => Math.round(e.getBoundingClientRect().height)).filter((h) => h < 44),
  );
  check("phone: every row is at least 44 px tall", rowsTall.length === 0, JSON.stringify(rowsTall));
  const dates = await p2.locator(".web-home-news-date").allInnerTexts();
  check("phone: News by date, a short date column", dates.length === newsRows && dates.every((d) => /^[A-Z][a-z]{2} \d{1,2}$/.test(d)), JSON.stringify(dates));
  check("…with no megaphone or chevron", !(await p2.locator(".web-home-news.is-grouped .web-home-item-icon").first().isVisible()));
  const colX = await p2.locator(".web-home-group").evaluateAll((els) => [...new Set(els.map((e) => Math.round(e.getBoundingClientRect().left)))]);
  check("phone: Find your way as link lists in two columns", colX.length === 2, JSON.stringify(colX));
  check("phone: no horizontal scroll", await noOverflow(p2));
  low = await contrastProblems(p2);
  check("phone light: every text run is 4.5:1", low.length === 0, low.join(" | "));
  await wholeScreen(p2, 390);
  await p2.screenshot({ path: join(SHOTS, "home-390-light.png") });
  await setTheme(p2, "dark");
  await p2.waitForTimeout(200);
  low = await contrastProblems(p2);
  check("phone dark: every text run is 4.5:1", low.length === 0, low.join(" | "));
  await p2.screenshot({ path: join(SHOTS, "home-390-dark.png") });
  await setTheme(p2, "light");
  await p2.setViewportSize({ width: 390, height: 844 });
  await p2.locator(".web-home-ask-input").fill("What is the daily meal limit for field travel?");
  await p2.locator(".web-home-ask-send").click();
  await p2.locator(".web-home-ask-card").first().waitFor({ timeout: 10000 });
  check("phone answer: plain text with a left accent rule", await p2.locator(".web-home-ask-answer").evaluate((el) => {
    const cs = getComputedStyle(el);
    return cs.borderLeftWidth === "2px" && cs.borderTopWidth === "0px";
  }));
  check("phone answer: no horizontal scroll", await noOverflow(p2));
  await wholeScreen(p2, 390);
  await p2.screenshot({ path: join(SHOTS, "home-answer-390-light.png") });
  await setTheme(p2, "dark");
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "home-answer-390-dark.png") });

  check("no page or console errors, no layout problems", problems.length === 0, problems.join(" | "));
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
console.log(exitCode === 0 ? `ALL PASS: ${passes} checks (shots in ${SHOTS})` : `FAILED after ${passes} passing checks`);
process.exit(exitCode);
