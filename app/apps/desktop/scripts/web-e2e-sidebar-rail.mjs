// Browser run for the collapsed sidebar (picked option B "Top rows only, the
// rest in one menu"; mockups and parity list in docs/design/sidebar-rail/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-sidebar-rail.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the open sidebar has a Collapse button beside the switcher, named on
//      hover with its shortcut;
//    - a click folds the sidebar to a 56 px bar: the space, Search, New note,
//      Home, Inbox (its number kept as a badge), Knowledge base, All notes
//      and My notes as icons, each named on hover and on keyboard focus,
//      still named for a screen reader; no totals anywhere;
//    - ONE more icon opens a menu with Types, Filters and Starred under their
//      names (Automations, Agents and Sources are off by default); a type opens
//      its list, a starred page opens, arrows walk the menu and Esc gives focus back;
//    - the space switcher still opens from the bar, past its edge;
//    - the choice survives a reload, Ctrl + \ flips it, the Expand button at
//      the foot opens it again;
//    - settings draws its rows as icons too; once the owner turns the three
//      sections on (the Features PUT) the menu lists them, and an Automation's
//      page keeps the full sidebar;
//    - dark mode; at 390 px a collapsed choice changes nothing (the sidebar
//      is the slide-out sheet, with no Collapse button).
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-sidebar-rail).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4431).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_rail";
const PORT = Number(process.env.WEB_E2E_PORT || 4431);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-sidebar-rail");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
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

const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    problems.push(`console.error: ${msg.text()} ${msg.location().url ?? ""}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const aside = (page) => page.locator("aside.web-sidebar");
const railRow = (page, name) => aside(page).locator(`.web-side-nav-row[data-rail-tip^="${name}"]`);
const tip = (page) => page.locator(".web-rail-tip");
const fly = (page) => page.locator(".web-rail-flyout");
const menuBtn = (page) => aside(page).locator(".web-rail-menu-btn");
const width = (loc) => loc.evaluate((el) => Math.round(el.getBoundingClientRect().width));
const stored = (page) => page.evaluate(() => localStorage.getItem("noam.web.sidebar.rail"));
const isRail = (page) => aside(page).evaluate((el) => el.classList.contains("is-rail"));
const SECTION_FEATURES = ["factories_section", "agents_section", "sources_section"];
/** Shows Automations, Agents and Sources to everyone: the PUT Settings > Features > Advanced makes. */
const showSections = (page, orgId) =>
  page.evaluate(
    async ([org, three]) => {
      const cfg = await (await fetch(`/api/orgs/${org}/features`)).json();
      const audiences = [...cfg.audiences.filter((a) => !three.includes(a.feature)), ...three.map((feature) => ({ feature, audience: "everyone" }))];
      const r = await fetch(`/api/orgs/${org}/features`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ audiences }) });
      return r.status;
    },
    [orgId, SECTION_FEATURES],
  );
const insideWindow = (page, loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
  });

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The open sidebar: the Collapse button ─────────────────────────────────
  await page.locator("#web-sec-types .web-side-nav-row").first().waitFor({ timeout: 20000 });
  const typeNames = (await page.locator("#web-sec-types .web-side-nav-row .web-sec-label").allInnerTexts()).map((t) => t.trim());
  const firstType = typeNames[0];
  // Open a type's list and a page, as in the drawing.
  await page.locator("#web-sec-types .web-side-nav-row").first().click();
  await page.locator(".web-list-col .web-list-item").first().waitFor({ timeout: 20000 });
  await page.locator(".web-list-col .web-list-item").first().click();
  await page.locator(".web-note .cm-line").first().waitFor({ timeout: 20000 });
  // The open width is the theme's own (236 px column; a preset may pad it a little).
  const openW = await width(aside(page));
  check("the sidebar starts open", !(await isRail(page)) && openW >= 236 && openW <= 240, String(openW));
  const collapse = aside(page).getByRole("button", { name: "Collapse sidebar" });
  check("a Collapse button sits beside the space switcher", await collapse.isVisible());
  await collapse.hover();
  await tip(page).waitFor({ timeout: 5000 });
  const collapseTip = await tip(page).innerText();
  check("…named with its shortcut on hover", /^Collapse sidebar (Ctrl \\|⌘\\)$/.test(collapseTip), collapseTip);
  const under = await page.evaluate(() => {
    const b = document.querySelector(".web-rail-toggle").getBoundingClientRect();
    const t = document.querySelector(".web-rail-tip").getBoundingClientRect();
    return t.top >= b.bottom && t.right <= window.innerWidth;
  });
  check("…under the button, inside the window", under);
  await page.screenshot({ path: join(SHOTS, "rail-0-collapse-button-1280.png") });

  // ── Collapsed: the slim bar ───────────────────────────────────────────────
  await collapse.click();
  await page.waitForFunction(() => document.querySelector("aside.web-sidebar")?.classList.contains("is-rail"));
  check("a click folds the sidebar to a 56 px bar", (await width(aside(page))) === 56);
  check("…and remembers it on this device", (await stored(page)) === "1");
  check("…with no name left floating", (await tip(page).count()) === 0);
  check("…and focus moves on to the Expand button", await page.evaluate(() => document.activeElement?.classList.contains("is-expand") === true));
  check("the note list and the page keep their places", (await width(page.locator(".web-list-col"))) === 340 && (await page.locator(".web-note .cm-line").first().isVisible()));
  const tips = await aside(page).locator(".web-sec-top .web-side-nav-row").evaluateAll((els) => els.map((el) => el.dataset.railTip));
  check(
    "the bar keeps Home, Inbox, Knowledge base, All notes and My notes",
    tips.length === 5 && /^Home$/.test(tips[0]) && /^Inbox( · \d+)?$/.test(tips[1]) && tips[2] === "Knowledge base" && tips[3] === "All notes" && tips[4] === "My notes",
    tips.join(" | "),
  );
  const rows = await aside(page).locator(".web-side-nav-row").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const svg = el.querySelector("svg")?.getBoundingClientRect();
      const label = el.querySelector(".web-sec-label")?.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), icon: svg ? Math.round(svg.width) : 0, label: label ? Math.round(label.width) : 0, centred: Math.abs(r.left + r.width / 2 - 28) < 1 };
    }),
  );
  check("every row is a centred 36 px tile with an 18 px icon and no name on screen", rows.length === 6 && rows.every((r) => r.w === 36 && r.h === 36 && r.icon === 18 && r.label <= 1 && r.centred), JSON.stringify(rows));
  check("no type has an icon of its own in the bar", (await aside(page).locator(".web-page-icon").count()) === 0 && (await aside(page).locator(".web-sec-head").count()) === 0);
  const names = await aside(page).locator(".web-sec-top .web-side-nav-row").evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  check("a screen reader still gets each row's name", names[0] === "Home" && /^Inbox/.test(names[1]) && names[2] === "Knowledge base" && names[3] === "All notes", names.join(" | "));
  const badge = railRow(page, "Inbox").locator(".web-sec-count.is-rail-badge");
  if (/·/.test(tips[1])) {
    const b = await badge.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.firstChild.textContent, w: r.width, h: r.height, right: r.right };
    });
    check("Inbox keeps its count as a small badge", /^\d+$/.test(b.text) && b.h === 16 && b.w <= 28 && b.right <= 47, JSON.stringify(b));
  }
  check("the open type's list lights the menu icon", await menuBtn(page).evaluate((el) => el.classList.contains("is-active")));
  const topIcons = await aside(page).locator(".web-side-top > *, .web-side-top .web-side-switch-row > *").evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().width > 0 && !el.classList.contains("web-side-switch-row")).map((el) => Math.round(el.getBoundingClientRect().width)));
  check("the space, Search and New note are icons too", topIcons.length === 3 && topIcons.every((w) => w === 36), topIcons.join(","));
  check("nothing scrolls sideways", await noOverflow(page));

  // Names on hover and on keyboard focus.
  await railRow(page, "Knowledge base").hover();
  await tip(page).waitFor({ timeout: 5000 });
  check("hovering an icon names it", (await tip(page).innerText()) === "Knowledge base");
  const beside = await page.evaluate(() => {
    const t = document.querySelector(".web-rail-tip").getBoundingClientRect();
    const r = document.querySelector('aside .web-side-nav-row[data-rail-tip^="Knowledge base"]').getBoundingClientRect();
    return t.left >= r.right && Math.abs(t.top + t.height / 2 - (r.top + r.height / 2)) <= 1;
  });
  check("…beside the icon, level with it", beside);
  await page.screenshot({ path: join(SHOTS, "rail-1-bar-1280.png") });
  await page.mouse.move(700, 400);
  check("the name goes when the pointer leaves", (await tip(page).count()) === 0);
  if (/·/.test(tips[1])) {
    await railRow(page, "Inbox").hover();
    await tip(page).waitFor({ timeout: 5000 });
    check("Inbox is named with what is waiting", /^Inbox · \d+$/.test(await tip(page).innerText()));
    await page.mouse.move(700, 400);
  }
  await aside(page).locator(".web-side-search").hover();
  await tip(page).waitFor({ timeout: 5000 });
  const searchTip = await tip(page).innerText();
  check("Search is named with its shortcut", /^Search (Ctrl K|⌘K)$/.test(searchTip), searchTip);
  await page.mouse.move(700, 400);
  await aside(page).locator(".web-side-search").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await tip(page).waitFor({ timeout: 5000 });
  check("Tab names the focused icon too", (await tip(page).innerText()) === "Home");
  await page.keyboard.press("Escape");
  await page.mouse.click(700, 400);

  // ── The one menu ──────────────────────────────────────────────────────────
  await menuBtn(page).hover();
  await tip(page).waitFor({ timeout: 5000 });
  check("the menu icon is named", (await tip(page).innerText()) === "Types and more" && (await menuBtn(page).getAttribute("aria-label")) === "Types and more");
  await menuBtn(page).click();
  await fly(page).waitFor({ timeout: 5000 });
  check("…and its name steps aside while the menu is open", (await tip(page).count()) === 0);
  const groups = (await fly(page).locator(".web-menu-group").allInnerTexts()).map((g) => g.trim().toLowerCase());
  check("the menu lists Types, Filters and Starred, and no Automations, Agents or Sources by default", JSON.stringify(groups) === JSON.stringify(["types", "filters", "starred"]), groups.join(" | "));
  const flyTypes = (await fly(page).locator("[role='group'][aria-label='Types'] .web-menu-label").allInnerTexts()).map((t) => t.trim());
  // An owner's Types group ends with "New type" (page types, docs/design/types/).
  check("…every type the open sidebar lists, in its order, then New type", JSON.stringify(flyTypes) === JSON.stringify([...typeNames, "New type"]), flyTypes.join(" | "));
  check("…each with its outline icon, and no totals", (await fly(page).locator("[role='group'][aria-label='Types'] .web-menu-item").evaluateAll((els) => els.every((el) => el.querySelector(".web-page-icon svg, .web-sec-icon svg")))) && (await fly(page).locator(".web-sec-count").count()) === 0);
  const current = fly(page).locator(".web-menu-item[aria-current='page']");
  check("…the open type marked and focused", (await current.count()) === 1 && (await current.locator(".web-menu-label").innerText()) === firstType && (await current.evaluate((el) => el === document.activeElement)), `${await current.count()} ${firstType} ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 160))}`);
  check("…beside the bar and inside the window", (await insideWindow(page, fly(page))) && (await fly(page).evaluate((el) => el.getBoundingClientRect().left >= 56)));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "rail-2-menu-1280.png") });
  await page.keyboard.press("ArrowDown");
  check("the arrows walk the menu", (await page.evaluate(() => document.activeElement?.querySelector(".web-menu-label")?.textContent)) === typeNames[1]);
  await page.keyboard.press("Escape");
  check("Esc closes it and gives focus back to the icon", (await fly(page).count()) === 0 && (await menuBtn(page).evaluate((el) => el === document.activeElement)));
  await menuBtn(page).click();
  await fly(page).locator(".web-menu-item", { hasText: typeNames[1] }).first().click();
  await page.waitForFunction((n) => document.querySelector(".web-list-col h2")?.textContent === n, typeNames[1], { timeout: 15000 });
  check("picking a type opens its list and closes the menu", (await fly(page).count()) === 0);
  await menuBtn(page).click();
  await fly(page).waitFor();
  await page.keyboard.press("Tab");
  check("Tab closes the menu and goes on from the icon, never off the page", (await fly(page).count()) === 0 && (await page.evaluate(() => !!document.activeElement?.closest("aside.web-sidebar") && !document.activeElement.classList.contains("web-rail-menu-btn"))));
  await menuBtn(page).click();
  const star = fly(page).locator("[role='group'][aria-label='Starred'] .web-menu-item").first();
  const starName = (await star.locator(".web-menu-label").innerText()).trim();
  await star.click();
  await page.waitForFunction((n) => document.querySelector(".web-note-title")?.textContent === n, starName, { timeout: 20000 });
  check("picking a starred page opens it", true, starName);
  await menuBtn(page).click();
  await fly(page).waitFor();
  await page.mouse.click(900, 500);
  check("a click outside closes the menu", (await fly(page).count()) === 0);

  // The space switcher opens past the bar.
  await aside(page).locator(".web-vault-switch").click();
  await page.locator(".web-space-menu").waitFor({ timeout: 5000 });
  check("the space switcher opens from the bar, whole", (await insideWindow(page, page.locator(".web-space-menu"))) && (await width(page.locator(".web-space-menu"))) > 200);
  const onTop = await page.evaluate(() => {
    const m = document.querySelector(".web-space-menu").getBoundingClientRect();
    return !!document.elementFromPoint(m.left + m.width - 20, m.top + 20)?.closest(".web-space-menu");
  });
  check("…above the note list", onTop);
  await page.screenshot({ path: join(SHOTS, "rail-3-switcher-1280.png") });
  await page.keyboard.press("Escape");

  // ── Remembered, the shortcut, Expand ──────────────────────────────────────
  await page.reload({ waitUntil: "load" });
  await aside(page).locator(".web-sec-top .web-side-nav-row").first().waitFor({ timeout: 20000 });
  check("a reload keeps the slim bar", (await isRail(page)) && (await width(aside(page))) === 56);
  await page.keyboard.press("Control+\\");
  await page.waitForFunction(() => !document.querySelector("aside.web-sidebar")?.classList.contains("is-rail"));
  check("Ctrl + \\ opens the sidebar", (await width(aside(page))) === openW && (await stored(page)) === null);
  await page.locator(".web-note .cm-content").click();
  await page.keyboard.press("Control+\\");
  await page.waitForFunction(() => document.querySelector("aside.web-sidebar")?.classList.contains("is-rail"));
  check("…and folds it from inside the editor, typing nothing", !(await page.locator(".web-note .cm-content").innerText()).includes("\\"));
  const expand = aside(page).getByRole("button", { name: "Expand sidebar" });
  await expand.hover();
  await tip(page).waitFor({ timeout: 5000 });
  const expandTip = await tip(page).innerText();
  check("the Expand button at the foot is named with the shortcut", /^Expand sidebar (Ctrl \\|⌘\\)$/.test(expandTip) && (await insideWindow(page, tip(page))), expandTip);
  const foot = await page.evaluate(() => {
    const b = document.querySelector(".web-rail-toggle.is-expand").getBoundingClientRect();
    const me = document.querySelector(".web-side-me").getBoundingClientRect();
    return { top: b.top, meBottom: me.bottom, gap: window.innerHeight - b.bottom, meW: me.width, w: b.width };
  });
  check("…under your avatar, at the bottom of the bar", foot.top >= foot.meBottom - 1 && foot.gap < 20 && foot.meW <= 56 && foot.w === 36, JSON.stringify(foot));
  await expand.click();
  await page.waitForFunction(() => !document.querySelector("aside.web-sidebar")?.classList.contains("is-rail"));
  check("Expand opens the sidebar again, groups and all", (await page.locator(".web-sections .web-sec-head").count()) >= 2 && (await tip(page).count()) === 0);

  // ── Settings and an Automation's page ─────────────────────────────────────
  await aside(page).getByRole("button", { name: "Collapse sidebar" }).click();
  await aside(page).locator(".web-side-me").click();
  await page.waitForURL(/\/settings\/me$/, { timeout: 15000 });
  await aside(page).locator(".web-settings-nav .web-side-nav-row").first().waitFor();
  const setRows = await aside(page).locator(".web-settings-nav .web-side-nav-row").evaluateAll((els) => els.map((el) => ({ w: Math.round(el.getBoundingClientRect().width), tip: el.dataset.railTip, label: Math.round(el.querySelector(".web-side-row-label").getBoundingClientRect().width) })));
  check("settings draws its rows as named icons too", setRows.length >= 3 && setRows.every((r) => r.w === 36 && r.tip && r.label <= 1), JSON.stringify(setRows.slice(0, 4)));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "rail-4-settings-1280.png") });
  await railRow(page, "Back to notes").click();
  await aside(page).locator(".web-sec-top .web-side-nav-row").first().waitFor({ timeout: 15000 });
  // The owner turns the three sections on; features are read when the app loads, so reload.
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  check("turning Automations, Agents and Sources on saves", (await showSections(page, org.id)) === 200);
  await page.reload({ waitUntil: "load" });
  await aside(page).locator(".web-sec-top .web-side-nav-row").first().waitFor({ timeout: 20000 });
  await menuBtn(page).click();
  await fly(page).locator("[role='group'][aria-label='Automations'] .web-menu-item").first().waitFor({ timeout: 15000 });
  const groupsOn = (await fly(page).locator(".web-menu-group").allInnerTexts()).map((g) => g.trim().toLowerCase());
  check("…and the menu then lists them after Starred", JSON.stringify(groupsOn) === JSON.stringify(["types", "filters", "starred", "automations", "agents", "sources"]), groupsOn.join(" | "));
  check("agents and sources are there to read, with nothing to open", (await fly(page).locator("[role='group'][aria-label='Agents'] .web-menu-item.is-static[aria-disabled='true']").count()) >= 1);
  await fly(page).locator("[role='group'][aria-label='Automations'] .web-menu-item").first().click();
  await page.waitForURL(/\/factories\//, { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector("aside.web-sidebar")?.classList.contains("is-rail"));
  check("an Automation's page keeps the full sidebar (its requests)", (await width(aside(page))) === openW && (await aside(page).getByRole("button", { name: "Collapse sidebar" }).count()) === 0);
  await page.keyboard.press("Control+\\");
  check("…and the shortcut leaves the saved choice alone there", (await stored(page)) === "1");
  await page.goBack();
  await aside(page).locator(".web-sec-top .web-side-nav-row").first().waitFor({ timeout: 15000 });
  check("…and the bar is back on leaving it", await isRail(page));

  // ── Dark mode ─────────────────────────────────────────────────────────────
  const darkCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "dark" });
  await darkCtx.addInitScript(() => localStorage.setItem("noam.web.sidebar.rail", "1"));
  const dark = await signIn(darkCtx, OWNER);
  checkLayoutOnScreenshots(dark, problems, "dark ");
  await menuBtn(dark).waitFor({ timeout: 20000 });
  await menuBtn(dark).click();
  await fly(dark).waitFor();
  await dark.waitForTimeout(300);
  check("dark mode draws the bar and its menu", (await isRail(dark)) && (await fly(dark).locator(".web-menu-item").count()) > 5);
  await dark.screenshot({ path: join(SHOTS, "rail-5-menu-dark-1280.png") });
  await darkCtx.close();

  // ── 390 px: nothing changes ───────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  await phoneCtx.addInitScript(() => localStorage.setItem("noam.web.sidebar.rail", "1"));
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.locator(".web-topbar").getByRole("button", { name: "Open sidebar" }).first().click();
  await phone.locator(".web-sections .web-sec-head").first().waitFor({ timeout: 15000 });
  await phone.waitForTimeout(400);
  check("at 390 px a collapsed choice changes nothing: the sheet is the full sidebar", !(await isRail(phone)) && (await width(aside(phone))) === 390 && (await phone.locator(".web-sections .web-sec-label").first().evaluate((el) => el.getBoundingClientRect().width > 20)));
  check("…with no Collapse or Expand button", (await phone.locator(".web-rail-toggle").evaluateAll((els) => els.every((el) => el.getBoundingClientRect().width === 0))));
  check("…and nothing scrolls sideways", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "rail-6-sheet-390.png") });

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
