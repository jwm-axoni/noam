// Browser proof for the quiet list column in the Serenity refresh (PR 3b: the
// desktop is option 2 "Quiet column", phones are option 3 "Peek sheet"; the
// picked boards and the parity list are in docs/design/serenity-refresh/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-list-serenity.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed: the owner's Inbox
//    has pages to sort (one suggested a Meeting, two made by agents), two
//    policies sent for their approval and pages due a check. Skip the seed with
//    WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. With
//    WEB_E2E_MAIN_WEB set to a web build of main (a `pnpm build:web` of main,
//    copied out), starts a second server on the same database serving it, to
//    prove that Graphite and Paper & Ink are unchanged from main.
// 3. Drives headless Chromium as the demo owner, in Serenity:
//    - the Inbox: three text tabs with counts (a tablist, the chosen tab
//      selected, one Tab stop, arrows walk them), each row its name, time and
//      ONE reason line ("Looks like a Meeting · You", "Priya Nair sent this
//      for approval", "Overdue · last checked …"), no cards, strips or
//      avatars, hairlines between rows; the actions are words that show only
//      on the selected, hovered or focused row (reachable with Tab), the main
//      one sapphire; the selected row a soft fill with an ink edge; "Approve
//      and publish" still asks first and Cancel publishes nothing; File it,
//      Change, Leave it without a type, Publish, Snooze and Still accurate do
//      what they did (web-e2e-inbox.mjs proves them in Graphite);
//    - the page lists (All notes, a type, a filter, My notes, the knowledge
//      base list): icon, name and time on one line, one preview line, nothing
//      else until View switches tags, status, owner or a property on, which
//      then show; View and "+" are where they were; the list's whole name;
//    - text at 4.5:1 and icons at 3:1 against what is really drawn behind
//      them (hovered and selected rows included), light and dark, at the
//      default glass and at Clear;
//    - 390 px with touch: the Inbox fills the screen on /review with every
//      row's actions shown and every target 40 px or more; over an open page
//      the sidebar's Inbox is a bottom sheet (a dialog, the page behind
//      inert), which a pick closes and opens that page, as do Escape, the
//      handle and a tap on the page; nothing scrolls sideways;
//    - Graphite and Paper & Ink: the Inbox and All notes, at 1280 and 390,
//      are element for element what main draws (computed styles and boxes),
//      and the phone's sidebar Inbox still goes to the full-screen list;
//    - whole-screen 2x screenshots, and the side by sides with the picked
//      boards.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Fails on any uncaught page error or console error.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-list-serenity).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4455; the
// main build's server takes the port two above), WEB_E2E_MAIN_WEB.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const repoDir = join(desktopDir, "..", "..", "..");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_list_serenity";
const PORT = Number(process.env.WEB_E2E_PORT || 4455);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const MAIN_PORT = PORT + 2;
const MAIN_ORIGIN = `http://127.0.0.1:${MAIN_PORT}`;
const MAIN_WEB = process.env.WEB_E2E_MAIN_WEB || "";
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-list-serenity");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const BOARD = join(repoDir, "docs", "design", "serenity-refresh", "list-panel-option2-light.png");
const PHONE_BOARD = join(repoDir, "docs", "design", "serenity-refresh", "list-panel-phone-light.png");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}
if (MAIN_WEB && !existsSync(join(MAIN_WEB, "index.html"))) {
  console.error(`WEB_E2E_MAIN_WEB has no index.html: ${MAIN_WEB}`);
  process.exit(1);
}

let passes = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
  passes++;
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
const servers = [];
function startServer(port, webDir) {
  const origin = `http://127.0.0.1:${port}`;
  const proc = spawn("pnpm", ["exec", "tsx", "src/index.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      DATABASE_URL,
      PORT: String(port),
      HOCUSPOCUS_PORT: String(port + 1),
      BETTER_AUTH_URL: origin,
      WEB_APP_DIR: webDir,
      ASK_ANTHROPIC_API_KEY: "",
      FRESHNESS_SWEEP_MINUTES: "0",
      FACTORY_TRIGGER_POLL_SECONDS: "0",
      SOURCES_POLL_SECONDS: "0",
      NODE_ENV: "development",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const s = { proc, origin, log: "" };
  proc.stdout.on("data", (d) => (s.log += d));
  proc.stderr.on("data", (d) => (s.log += d));
  servers.push(s);
  return s;
}
async function waitForHealth(s, ms = 40000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      if ((await fetch(`${s.origin}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${s.log}`);
}
const branchServer = startServer(PORT, WEB_APP_DIR);
const mainServer = MAIN_WEB ? startServer(MAIN_PORT, MAIN_WEB) : null;

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;

/**
 * Every visible text run under `selector` under 4.5:1, and every visible icon
 * (an svg drawn in its `color`) under 3:1, against what is drawn behind it:
 * each ancestor's background composited from the page down, a frosted
 * surface's own ::before layer included. The column itself is opaque paper, so
 * the glass level changes only what is around it; it is measured at Clear
 * anyway. Disabled controls are left out, as WCAG leaves them out.
 */
const contrast = (page, selector) =>
  page.evaluate((sel) => {
    const parse = (c) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) {
        const srgb = c.match(/color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)/);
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
        const before = getComputedStyle(a, "::before");
        if (before.content !== "none" && before.position === "absolute") {
          const g = parse(before.backgroundColor);
          if (g && g[3] > 0) bg = over(g, bg);
        }
      }
      return bg;
    };
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && Number(cs.opacity) >= 1;
    };
    const out = [];
    let texts = 0;
    let icons = 0;
    let minText = Infinity;
    let minIcon = Infinity;
    for (const root of document.querySelectorAll(sel)) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent.trim()) continue;
        const el = n.parentElement;
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (el.closest("[disabled], [aria-disabled=true], .web-sr-only")) continue;
        if (!shown(el) || el.closest("[aria-hidden=true]")) continue;
        const fg = parse(getComputedStyle(el).color);
        if (!fg) continue;
        const bg = bgOf(el);
        const k = ratio(over(fg, bg), bg);
        texts++;
        minText = Math.min(minText, k);
        if (k < 4.5) out.push(`${k.toFixed(2)}:1 "${n.textContent.trim().slice(0, 40)}" (${el.className || el.tagName})`);
      }
      for (const svg of root.querySelectorAll("svg")) {
        if (svg.closest("[disabled], [aria-disabled=true]") || !shown(svg)) continue;
        // An icon is drawn in its colour (stroke or fill = currentColor), on what is behind it.
        const fg = parse(getComputedStyle(svg).color);
        if (!fg) continue;
        const bg = bgOf(svg);
        const k = ratio(over(fg, bg), bg);
        icons++;
        minIcon = Math.min(minIcon, k);
        if (k < 3) out.push(`${k.toFixed(2)}:1 icon in ${svg.parentElement?.className || svg.parentElement?.tagName}`);
      }
    }
    return { out, texts, icons, minText: Number.isFinite(minText) ? minText.toFixed(2) : null, minIcon: Number.isFinite(minIcon) ? minIcon.toFixed(2) : null };
  }, selector);
const says = (r) => r.out.join(" | ") || `text ${r.minText}:1 lowest over ${r.texts} runs, icons ${r.minIcon}:1 over ${r.icons}`;
/** The lowest ratios the run measured, by mode, for the parity notes. */
const lowest = { light: { text: Infinity, icon: Infinity }, dark: { text: Infinity, icon: Infinity } };
const note = (mode, r) => {
  if (r.minText) lowest[mode].text = Math.min(lowest[mode].text, Number(r.minText));
  if (r.minIcon) lowest[mode].icon = Math.min(lowest[mode].icon, Number(r.minIcon));
};

/** Every visible control under `sel` smaller than 40 × 40 px. */
const smallTargets = (page, sel) =>
  page.evaluate((s) => {
    const out = [];
    for (const el of document.querySelectorAll(`${s} button, ${s} a[href], ${s} input, ${s} [role="tab"]`)) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden") continue;
      if (r.width < 40 || r.height < 40) out.push(`${Math.round(r.width)}x${Math.round(r.height)} "${(el.getAttribute("aria-label") || el.innerText || el.tagName).trim().slice(0, 30)}"`);
    }
    return out;
  }, sel);

/**
 * The column as drawn, element by element: tag, the ARIA a person's tools read,
 * its own words (relative times normalised, two reads of one list may be a
 * minute apart), its box inside the column and the computed styles that make
 * its look. Class names are left out: a look is what is compared.
 */
const drawn = (page, sel) =>
  page.evaluate((s) => {
    const root = document.querySelector(s);
    if (!root) return null;
    const props = ["display", "position", "color", "background-color", "border-top", "border-right", "border-bottom", "border-left", "border-radius", "font-family", "font-size", "font-weight", "line-height", "padding", "margin", "box-shadow", "opacity", "text-decoration-line", "white-space", "visibility", "gap"];
    const norm = (t) => t.replace(/\b\d+[mh] ago\b|just now|\b\d+ days ago\b|yesterday/g, "<ago>");
    const rr = root.getBoundingClientRect();
    const attrs = ["role", "aria-pressed", "aria-selected", "aria-current", "aria-label", "aria-expanded", "aria-controls", "tabindex", "title"];
    return [root, ...root.querySelectorAll("*")].map((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();
      const a = attrs.filter((x) => el.hasAttribute(x)).map((x) => `${x}=${norm(el.getAttribute(x))}`).join(",");
      return `${el.tagName}|${a}|${norm(own)}|${Math.round(r.left - rr.left)},${Math.round(r.top - rr.top)},${Math.round(r.width)},${Math.round(r.height)}|${props.map((p) => cs.getPropertyValue(p)).join(";")}`;
    });
  }, sel);
const firstDiff = (a, b) => {
  if (!a || !b) return `missing (${!a ? "branch" : "main"})`;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return `#${i}: branch ${a[i] ?? "—"} || main ${b[i] ?? "—"}`;
  return null;
};

const setTheme = (page, mode) => page.evaluate((m) => document.documentElement.setAttribute("data-theme", m), mode);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${esc(name)}$`) }) });
const inbox = (page) => page.locator(".web-inbox-col");
const rows = (page) => inbox(page).locator(".web-inbox-row");
const row = (page, name) => rows(page).filter({ has: page.locator(".web-inbox-name", { hasText: new RegExp(`^${esc(name)}$`) }) });
const col = (page) => page.locator(".web-list-col:not(.web-inbox-col)");
const item = (page, name) => col(page).locator(".web-list-item", { has: page.locator(".web-list-name", { hasText: new RegExp(`^${esc(name)}$`) }) });
const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ").trim();
const noOverflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** Rows whose actions are on screen. */
const shownStrips = (page) => rows(page).locator(".web-inbox-strip").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height > 0).length);
const api = (page, path) =>
  page.evaluate(async (p) => {
    const res = await fetch(p, { credentials: "include" });
    return res.json();
  }, path);
const sec = (page, name) => page.locator(".web-sec-head", { hasText: name });
async function expand(page, name) {
  const h = sec(page, name);
  if ((await h.getAttribute("aria-expanded")) !== "true") await h.click();
}
const park = (page) => page.mouse.move(page.viewportSize().width - 60, page.viewportSize().height - 40);

function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/status of (403|503)/.test(msg.text())) problems.push(`console.error(${label}): ${msg.text()}`);
  });
  checkLayoutOnScreenshots(page, problems, `${label} `);
  return page;
}

async function signIn(context, label, origin = ORIGIN) {
  const page = watch(await context.newPage(), label);
  await page.goto(`${origin}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

async function openInbox(page) {
  await sideRow(page, "Inbox").click();
  await page.waitForURL(/\/review$/, { timeout: 15000 });
  await rows(page).first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(400);
}
async function openAllNotes(page) {
  await sideRow(page, "All notes").click();
  await col(page).locator("h2", { hasText: "All notes" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
}

/** A quiet page-list row as it is drawn: icon, name, then the time, on one line; one preview line; the line after it, if any. */
const listRowShape = (page) =>
  col(page).locator(".web-list-item").evaluateAll((els) =>
    els.slice(0, 12).map((el) => {
      const title = el.querySelector(".web-list-title");
      const top = title?.querySelector(".web-list-when.is-top");
      const ex = el.querySelector(".web-list-excerpt");
      const exCs = ex ? getComputedStyle(ex) : null;
      return {
        icon: !!title?.querySelector(".web-list-icon svg"),
        name: !!title?.querySelector(".web-list-name"),
        time: !!top && title.lastElementChild === top && Math.abs(top.getBoundingClientRect().top - title.querySelector(".web-list-name").getBoundingClientRect().top) < 4,
        preview: !ex || (exCs.whiteSpace === "nowrap" && ex.getBoundingClientRect().height <= 22),
        foot: !!el.querySelector(".web-list-foot"),
        avatar: !!el.querySelector("img, .web-avatar, .web-av"),
        edge: getComputedStyle(el).borderLeftWidth,
        line: getComputedStyle(el).borderBottomWidth,
      };
    }),
  );
const quietRowsOk = (shape) => shape.length > 0 && shape.every((s) => s.icon && s.name && s.time && s.preview && !s.foot && !s.avatar && s.line === "1px");

try {
  await waitForHealth(branchServer);
  if (mainServer) await waitForHealth(mainServer);
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();

  // ── Graphite and Paper & Ink are what main draws (first, before anything changes the data) ──
  if (mainServer) {
    for (const preset of ["graphite", "paper-ink"]) {
      for (const width of preset === "graphite" ? [1280, 390] : [1280]) {
        const ctx = {};
        const pages = {};
        for (const [who, origin] of [["branch", ORIGIN], ["main", MAIN_ORIGIN]]) {
          ctx[who] = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 800 }, deviceScaleFactor: 2, colorScheme: "light", ...(width < 700 ? { hasTouch: true, isMobile: true } : {}) });
          await ctx[who].addInitScript((p) => localStorage.setItem("noam-theme-preset", p), preset);
          pages[who] = await signIn(ctx[who], `${preset}-${who}-${width}`, origin);
        }
        const capture = async (sel) => {
          const out = {};
          for (const who of ["branch", "main"]) {
            await park(pages[who]);
            await pages[who].waitForTimeout(300);
            out[who] = await drawn(pages[who], sel);
          }
          return out;
        };
        const same = async (label, sel) => {
          let got = await capture(sel);
          // A relative time can tick over between the two reads: read both again once.
          if (firstDiff(got.branch, got.main)) got = await capture(sel);
          check(`${preset} at ${width}: ${label} is what main draws`, !firstDiff(got.branch, got.main) && got.branch.length > 20, firstDiff(got.branch, got.main) ?? `${got.branch.length} elements`);
        };
        for (const who of ["branch", "main"]) {
          await pages[who].goto(`${who === "branch" ? ORIGIN : MAIN_ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
          await rows(pages[who]).first().waitFor({ timeout: 20000 });
        }
        await same("the Inbox on /review", ".web-inbox-col");
        await same("the whole screen on /review (sidebar, Inbox, page column)", ".web-workspace");
        if (width > 700) {
          for (const who of ["branch", "main"]) {
            await rows(pages[who]).nth(1).locator(".web-inbox-open").click();
            await pages[who].waitForURL(/\/n\//, { timeout: 15000 });
            await pages[who].waitForTimeout(800);
          }
          await same("the Inbox beside an open page", ".web-inbox-col");
          for (const who of ["branch", "main"]) await openAllNotes(pages[who]);
          await same("All notes", ".web-list-col");
          await pages.branch.screenshot({ path: join(SHOTS, `list-${preset}-allnotes-${width}-light.png`) });
        } else {
          // The phone's sidebar Inbox over an open page still goes to the full-screen list (no sheet).
          for (const who of ["branch", "main"]) {
            await rows(pages[who]).nth(1).locator(".web-inbox-open").click();
            await pages[who].waitForURL(/\/n\//, { timeout: 15000 });
            await pages[who].getByRole("button", { name: "Open sidebar" }).first().click();
            await pages[who].waitForTimeout(400);
            await sideRow(pages[who], "Inbox").click();
            await pages[who].waitForURL(/\/review$/, { timeout: 15000 });
          }
          check(`${preset} at 390: the sidebar's Inbox over a page goes to the full-screen list`, (await pages.branch.locator(".web-inbox-col.is-sheet").count()) === 0 && new URL(pages.branch.url()).pathname.endsWith("/review"));
          await same("the Inbox after it", ".web-inbox-col");
          await pages.branch.screenshot({ path: join(SHOTS, `list-${preset}-inbox-${width}-light.png`) });
        }
        await ctx.branch.close();
        await ctx.main.close();
      }
    }
  } else {
    console.log("SKIP  Graphite and Paper & Ink against main (set WEB_E2E_MAIN_WEB to a web build of main)");
  }

  // ── Serenity at 1280: the Inbox ───────────────────────────────────────────
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, "owner");
  check("the theme is Serenity, the default", (await page.evaluate(() => document.documentElement.getAttribute("data-theme-preset"))) === "serenity");
  const sort = await api(page, `/api/vaults/${vault.id}/to-sort`);
  const feed = await api(page, `/api/orgs/${org.id}/needs-review`);
  const ALL = sort.total + feed.counts.total;
  await openInbox(page);
  await park(page);

  /** A CSS colour (a token) as the page resolves it now: "rgb(25, 23, 28)". */
  const resolved = (expr) =>
    page.evaluate((e) => {
      const x = document.createElement("span");
      x.style.color = e;
      document.body.append(x);
      const out = getComputedStyle(x).color;
      x.remove();
      return out;
    }, expr);
  const inkRgb = await resolved("var(--text-primary)");
  const tabs = await inbox(page).locator('[role="tablist"] [role="tab"]').evaluateAll((els) =>
    els.map((el) => ({
      text: el.textContent.replace(/\s+/g, " ").trim(),
      selected: el.getAttribute("aria-selected"),
      tabIndex: el.tabIndex,
      controls: el.getAttribute("aria-controls"),
      underline: getComputedStyle(el).boxShadow,
      bg: getComputedStyle(el).backgroundColor,
      border: getComputedStyle(el).borderTopWidth,
    })),
  );
  check("three text tabs with their counts", tabs.map((t) => t.text).join(" | ") === `All ${ALL} | To sort ${sort.total} | To approve ${feed.counts.total}`, tabs.map((t) => t.text).join(" | "));
  check("…a tablist whose chosen tab is selected and the one Tab stop", tabs.map((t) => `${t.selected}/${t.tabIndex}`).join(" ") === "true/0 false/-1 false/-1");
  const panel = await inbox(page).locator('[role="tabpanel"]').evaluate((el) => ({ id: el.id, by: el.getAttribute("aria-labelledby"), byText: document.getElementById(el.getAttribute("aria-labelledby"))?.textContent ?? "" }));
  check("…each tab controls the list, which is labelled by the chosen tab", tabs.every((t) => t.controls === panel.id) && /^All/.test(panel.byText), JSON.stringify(panel));
  check(
    "…the chosen tab is underlined in ink, the others not, and none is a chip",
    tabs[0].underline === `${inkRgb} 0px -2px 0px 0px inset` && tabs.slice(1).every((t) => t.underline.startsWith("rgba(0, 0, 0, 0)")) && tabs.every((t) => t.bg === "rgba(0, 0, 0, 0)" && t.border === "0px"),
    JSON.stringify(tabs.map((t) => t.underline)),
  );
  const headText = await text(inbox(page).locator(".web-list-head"));
  check("the header is its name and count", headText === `Inbox ${ALL}`, headText);

  // The rows: name, time, one reason line; no cards, no avatars, hairlines.
  const shape = await rows(page).evaluateAll((els) =>
    els.map((el) => {
      const reason = el.querySelector(".web-inbox-reason");
      const strip = el.querySelector(".web-inbox-strip");
      const cs = getComputedStyle(el);
      return {
        name: el.querySelector(".web-inbox-name")?.textContent ?? "",
        when: !!el.querySelector(".web-inbox-when")?.textContent,
        reason: reason?.textContent ?? "",
        oneLine: !!reason && getComputedStyle(reason).whiteSpace === "nowrap" && reason.getBoundingClientRect().height <= 22,
        extra: el.querySelectorAll(".web-inbox-summary, .web-inbox-by, .web-inbox-agent, .web-review-pill, img, .web-avatar").length,
        line: cs.borderBottomWidth,
        stripBox: strip ? `${getComputedStyle(strip).borderTopWidth}/${getComputedStyle(strip).backgroundColor}` : "none",
      };
    }),
  );
  check("every row is its name, its time and one reason line", shape.length === ALL && shape.every((r) => r.name && r.when && r.oneLine), JSON.stringify(shape.find((r) => !(r.name && r.when && r.oneLine)) ?? {}));
  check("…with no cards, pills, avatars or second lines, and a hairline under each", shape.every((r) => r.extra === 0 && r.line === "1px" && (r.stripBox === "0px/rgba(0, 0, 0, 0)" || r.stripBox === "none")), JSON.stringify(shape.find((r) => r.extra || r.line !== "1px") ?? {}));
  const reasonOf = (name) => shape.find((r) => r.name === name)?.reason ?? "";
  check("a page to sort says what it looks like and who made it", reasonOf("Call notes - Northwind renewal") === "Looks like a Meeting · You" && reasonOf("Competitor teardown - Vantor") === "Looks like a Doc · Sales researcher via MCP", `${reasonOf("Call notes - Northwind renewal")} / ${reasonOf("Competitor teardown - Vantor")}`);
  check("a page sent for approval names who sent it", /^Priya Nair sent this for approval/.test(reasonOf("Expense reimbursement")), reasonOf("Expense reimbursement"));
  const states = /^(Overdue|Stale|Not approved|Due [A-Z][a-z]{2} \d+|Due soon) · /;
  const checkRows = shape.filter((r) => states.test(r.reason));
  check(
    "a page due a check says its state, then when it was last checked (or, never checked, why it is here)",
    checkRows.length > 0 && checkRows.some((r) => / · last checked (today|yesterday|\d+ days ago)$/.test(r.reason)) && checkRows.every((r) => / · (last checked .+|[a-z].+)$/.test(r.reason)),
    checkRows.map((r) => r.reason).join(" | "),
  );
  check("…its other words are in the row's tooltip", /sent this for approval/.test((await row(page, "Expense reimbursement").locator(".web-inbox-open").getAttribute("title")) ?? ""));
  const strong = await row(page, "Expense reimbursement").locator(".web-inbox-reason strong").evaluate((el) => [el.textContent, getComputedStyle(el).fontWeight]);
  check("…the person's name is the word that stands out", strong[0] === "Priya Nair" && Number(strong[1]) >= 500, strong.join(" "));

  // Actions: none on screen until a row is in hand.
  check("no row shows its actions while none is hovered, focused or open", (await shownStrips(page)) === 0, String(await shownStrips(page)));
  const call = row(page, "Call notes - Northwind renewal");
  await call.hover();
  const hovered = await call.evaluate((el) => {
    const s = el.querySelector(".web-inbox-strip");
    const buttons = [...s.querySelectorAll("button")].map((b) => ({ t: b.textContent.trim(), c: getComputedStyle(b).color, bg: getComputedStyle(b).backgroundColor, b: getComputedStyle(b).borderTopWidth }));
    const ink = (() => {
      const x = document.createElement("span");
      x.style.color = "var(--verified-ink)";
      document.body.append(x);
      const c = getComputedStyle(x).color;
      x.remove();
      return c;
    })();
    return { shown: s.getBoundingClientRect().height > 0, words: s.innerText.replace(/\s+/g, " ").trim(), buttons, ink, fill: getComputedStyle(el).backgroundColor };
  });
  check("hovering a row shows its actions as words", hovered.shown && hovered.words === "Change File it" && hovered.buttons.every((b) => b.bg === "rgba(0, 0, 0, 0)" && b.b === "0px"), JSON.stringify(hovered));
  check("…the main one sapphire, the other ink", hovered.buttons.find((b) => b.t === "File it")?.c === hovered.ink && hovered.buttons.find((b) => b.t === "Change")?.c !== hovered.ink, JSON.stringify(hovered.buttons));
  check("…and the hovered row a soft fill", hovered.fill !== "rgba(0, 0, 0, 0)", hovered.fill);
  await page.screenshot({ path: join(SHOTS, "list-inbox-hover-1280-light.png") });
  let c = await contrast(page, ".web-inbox-col");
  note("light", c);
  check("light: the Inbox with a hovered row, text 4.5:1 and icons 3:1", c.out.length === 0 && c.texts > 30, says(c));
  await park(page);
  check("…and they go when the pointer leaves", (await shownStrips(page)) === 0);
  const noType = rows(page).filter({ hasText: "No type yet" }).first();
  await noType.hover();
  check("a page with no suggestion offers Choose type, in sapphire", (await text(noType.locator(".web-inbox-strip"))) === "Choose type" && (await noType.locator(".web-inbox-btn.is-main").count()) === 1);
  const checkRow = rows(page).filter({ has: page.locator("[data-strip='check']") }).first();
  await checkRow.hover();
  check("a page due a check offers Snooze and Still accurate", /^Snooze\s*Still accurate$/.test(await text(checkRow.locator(".web-inbox-strip"))), await text(checkRow.locator(".web-inbox-strip")));
  await park(page);

  // The keyboard reaches them: a row's own button shows them, Tab goes on into them.
  await page.keyboard.press("Escape");
  await call.locator(".web-inbox-open").focus();
  check("a focused row shows its actions", (await shownStrips(page)) === 1);
  await page.keyboard.press("Tab");
  check("…and Tab goes into them", (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "Change" && (await shownStrips(page)) === 1);
  await page.keyboard.press("Tab");
  check("…File it after Change", (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "File it");
  await page.keyboard.press("Tab");
  check("…then the next row, whose own actions show in turn", (await page.evaluate(() => document.activeElement?.classList.contains("web-inbox-open"))) && (await shownStrips(page)) === 1);

  // The tabs are walked with the arrow keys.
  const tab = (name) => inbox(page).getByRole("tab", { name: new RegExp(`^${esc(name)}`) });
  await tab("All").focus();
  await page.keyboard.press("ArrowRight");
  check("ArrowRight picks To sort and focuses it", (await tab("To sort").getAttribute("aria-selected")) === "true" && (await page.evaluate(() => document.activeElement?.textContent?.replace(/\s+/g, " ").trim().startsWith("To sort"))));
  check("…which shows only pages to sort", (await rows(page).evaluateAll((els) => els.every((e) => e.dataset.kind === "sort"))) && (await rows(page).count()) === sort.total);
  await page.keyboard.press("End");
  check("End picks To approve", (await tab("To approve").getAttribute("aria-selected")) === "true" && (await rows(page).count()) === feed.counts.total);
  await page.keyboard.press("ArrowRight");
  check("…ArrowRight goes round to All", (await tab("All").getAttribute("aria-selected")) === "true" && (await rows(page).count()) === ALL);
  await tab("To sort").click();
  check("a click picks a tab too", (await tab("To sort").getAttribute("aria-selected")) === "true");
  await tab("All").click();

  // A page opened from the Inbox: the selected row is a soft fill with an ink edge, its actions shown.
  await row(page, "Expense reimbursement").locator(".web-inbox-open").click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.locator(".cm-content, .web-kb-read, .web-read").first().waitFor({ timeout: 20000 });
  await park(page);
  await page.waitForTimeout(600);
  const sel = await row(page, "Expense reimbursement").evaluate((el) => {
    const cs = getComputedStyle(el);
    const ink = getComputedStyle(document.documentElement).getPropertyValue("--text-primary").trim();
    const probe = document.createElement("span");
    probe.style.color = ink;
    document.body.append(probe);
    const inkRgb = getComputedStyle(probe).color;
    probe.remove();
    return {
      current: el.querySelector(".web-inbox-open").getAttribute("aria-current"),
      fill: cs.backgroundColor,
      edge: `${cs.borderLeftWidth} ${cs.borderLeftColor}`,
      inkRgb,
      strip: el.querySelector(".web-inbox-strip").innerText.replace(/\s+/g, " ").trim(),
      shown: el.querySelector(".web-inbox-strip").getBoundingClientRect().height > 0,
    };
  });
  check("the open page's row is marked: a soft fill and a 2 px ink edge", sel.current === "true" && sel.fill !== "rgba(0, 0, 0, 0)" && sel.edge === `2px ${sel.inkRgb}`, JSON.stringify(sel));
  check("…with its actions shown without a hover", sel.shown && sel.strip === "Open Approve and publish", sel.strip);
  check("…and only its own", (await shownStrips(page)) === 1);
  await page.screenshot({ path: join(SHOTS, "list-inbox-1280-light.png") });
  // A second row hovered too, for the board's "the other rows on hover".
  await row(page, "Call notes - Northwind renewal").hover();
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "list-inbox-hover-open-1280-light.png") });
  c = await contrast(page, ".web-inbox-col");
  note("light", c);
  check("light: the Inbox beside a page, a selected and a hovered row, 4.5:1 and 3:1", c.out.length === 0, says(c));
  await park(page);
  // "Approve and publish" still asks first, and Cancel publishes nothing.
  const exp = row(page, "Expense reimbursement");
  const approvals = async () => (await one(`SELECT count(*)::int AS n FROM note_approvals a JOIN notes n ON n.id = a.doc_id WHERE n.rel_path LIKE '%/Expense reimbursement.md'`)).n;
  const approvedBefore = await approvals();
  await exp.getByRole("button", { name: "Approve and publish" }).click();
  await exp.locator("[data-strip='confirm']").waitFor({ timeout: 5000 });
  await park(page);
  check("Approve and publish asks first: Publish this version? Cancel, Publish", (await text(exp.locator(".web-inbox-strip"))) === "Publish this version? Cancel Publish" && (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "Publish");
  c = await contrast(page, ".web-inbox-col");
  note("light", c);
  check("…its question and buttons are 4.5:1", c.out.length === 0, says(c));
  await page.screenshot({ path: join(SHOTS, "list-inbox-confirm-1280-light.png") });
  await exp.getByRole("button", { name: "Cancel" }).click();
  const waitingAgain = await exp.locator("[data-strip='waiting']").count();
  check("…Cancel publishes nothing", waitingAgain === 1 && (await approvals()) === approvedBefore, `${waitingAgain} waiting strip, ${approvedBefore} → ${await approvals()} approvals`);
  check("at 1280 nothing scrolls sideways", await noOverflowX(page));

  // Every action still does what it did, from the words the hovered row shows (pages the checks
  // after this leave alone: Call notes and Expense reimbursement stay in the Inbox).
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER.email]);
  const docOf = async (name) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND rel_path LIKE $2`, [vault.id, `%/${name}.md`]))?.id;
  const textOf = async (name) => (await one(`SELECT ni.content FROM notes n JOIN note_index ni ON ni.doc_id = n.id WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.rel_path LIKE $2`, [vault.id, `%/${name}.md`]))?.content ?? "";
  const untilText = async (name, re) => {
    let t = "";
    for (let i = 0; i < 60 && !re.test(t); i++) {
      await new Promise((r) => setTimeout(r, 250));
      t = await textOf(name);
    }
    return t;
  };
  const gone = (name) => row(page, name).waitFor({ state: "detached", timeout: 15000 });
  await row(page, "Weekly digest W48").hover();
  await row(page, "Weekly digest W48").getByRole("button", { name: "File it" }).click();
  await gone("Weekly digest W48");
  check("File it files the page under its suggested type", /^type: doc$/im.test(await untilText("Weekly digest W48", /^type: doc$/im)));
  await row(page, "Competitor teardown - Vantor").hover();
  await row(page, "Competitor teardown - Vantor").getByRole("button", { name: /^Change the type/ }).click();
  const changeMenu = inbox(page).getByRole("menu");
  await changeMenu.waitFor({ timeout: 5000 });
  const menuBox = await changeMenu.evaluate((el) => {
    const m = el.getBoundingClientRect();
    const c = el.closest(".web-inbox-col").getBoundingClientRect();
    return { inside: m.left >= c.left && m.right <= c.right, items: [...el.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent.trim()) };
  });
  check("Change opens its menu inside the column (the action is at the row's left)", menuBox.inside && menuBox.items.at(-1) === "Leave it without a type", JSON.stringify(menuBox));
  await page.screenshot({ path: join(SHOTS, "list-inbox-change-menu-1280-light.png") });
  await inbox(page).getByRole("menuitem", { name: "Policy", exact: true }).click();
  await gone("Competitor teardown - Vantor");
  check("Change files it under the type picked from its menu", /^type: policy$/m.test(await untilText("Competitor teardown - Vantor", /^type: policy$/m)));
  const leaveBefore = await textOf("Objection notes");
  await row(page, "Objection notes").hover();
  await row(page, "Objection notes").getByRole("button", { name: /^Choose a type/ }).click();
  await inbox(page).getByRole("menuitem", { name: "Leave it without a type" }).click();
  await gone("Objection notes");
  const dismissed = await one(`SELECT count(*)::int AS n FROM inbox_dismissals WHERE user_id = $1 AND doc_id = $2`, [owner.id, await docOf("Objection notes")]);
  check("Leave it without a type takes it out of this person's list and changes no page", dismissed.n === 1 && (await textOf("Objection notes")) === leaveBefore);
  const ai = row(page, "Acceptable use of AI tools");
  await ai.hover();
  await ai.getByRole("button", { name: "Approve and publish" }).click();
  await ai.getByRole("button", { name: "Publish", exact: true }).click();
  await gone("Acceptable use of AI tools");
  const approval = await one(
    `SELECT a.revision, encode(sha256(convert_to(ni.content, 'UTF8')), 'hex') AS live, a.approved_by
       FROM note_approvals a JOIN note_index ni ON ni.doc_id = a.doc_id WHERE a.doc_id = $1 ORDER BY a.approved_at DESC LIMIT 1`,
    [await docOf("Acceptable use of AI tools")],
  );
  check("Publish approves the page as it is now, as the owner", approval?.revision === approval?.live && approval?.approved_by === owner.id, JSON.stringify(approval));
  const checks = rows(page).filter({ has: page.locator("[data-strip='check']") });
  const snoozed = await text(checks.first().locator(".web-inbox-name"));
  await checks.first().hover();
  await checks.first().getByRole("button", { name: /^Snooze / }).click();
  await inbox(page).getByRole("menuitem", { name: "Snooze 7 days" }).click();
  await gone(snoozed);
  check("Snooze takes a page out of the list", (await one(`SELECT count(*)::int AS n FROM note_reviews WHERE doc_id = $1 AND action = 'snooze'`, [await docOf(snoozed)])).n >= 1);
  const confirmed = await text(checks.first().locator(".web-inbox-name"));
  await checks.first().hover();
  await checks.first().getByRole("button", { name: "Still accurate" }).click();
  await gone(confirmed);
  check("Still accurate takes it out too, and records the check", (await one(`SELECT count(*)::int AS n FROM note_reviews WHERE doc_id = $1 AND action = 'still_accurate'`, [await docOf(confirmed)])).n >= 1);
  const after = await inbox(page).locator('[role="tab"]').allInnerTexts();
  check("…and the tabs' counts follow", after.map((t) => t.replace(/\s+/g, " ").trim()).join(" | ") === `All ${ALL - 6} | To sort ${sort.total - 3} | To approve ${feed.counts.total - 3}`, after.join(" | "));

  // ── Serenity at 1280: the page lists ─────────────────────────────────────
  await openAllNotes(page);
  await park(page);
  await page.waitForTimeout(400);
  let lshape = await listRowShape(page);
  check("All notes: icon, name and time on one line, then one preview line, nothing else", quietRowsOk(lshape), JSON.stringify(lshape.find((s) => !(s.icon && s.name && s.time && s.preview && !s.foot && !s.avatar)) ?? lshape[0]));
  const head = col(page).locator(".web-list-head");
  check("…its whole name in the header", await head.locator("h2").evaluate((el) => el.textContent === "All notes" && el.scrollWidth <= el.clientWidth));
  check("…View and + are still there", (await head.getByRole("button", { name: "View", exact: true }).isVisible()) && (await head.getByRole("button", { name: "New page", exact: true }).isVisible()) && (await head.getByRole("button", { name: /^Sorted by/ }).isVisible()));
  await col(page).locator(".web-list-item").nth(1).click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await park(page);
  await page.waitForTimeout(600);
  const lsel = await col(page).locator(".web-list-item.is-selected").evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, edge: getComputedStyle(el).borderLeftWidth, current: el.getAttribute("aria-current") }));
  check("…the open page's row: a soft fill and the ink edge", lsel.current === "true" && lsel.fill !== "rgba(0, 0, 0, 0)" && lsel.edge === "2px", JSON.stringify(lsel));
  await col(page).locator(".web-list-item").nth(3).hover();
  await page.screenshot({ path: join(SHOTS, "list-allnotes-1280-light.png") });
  c = await contrast(page, ".web-list-col");
  note("light", c);
  check("light: All notes with a selected and a hovered row, 4.5:1 and 3:1", c.out.length === 0 && c.icons > 10, says(c));
  await park(page);

  // What View switches on still shows (in Policies, whose pages carry tags, states, owners and properties).
  await expand(page, "Types");
  await sideRow(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  const pick = async (role, name) => {
    if (!(await col(page).locator(".web-list-viewmenu").isVisible())) await head.getByRole("button", { name: "View", exact: true }).click();
    await col(page).locator(".web-list-viewmenu").getByRole(role, { name, exact: true }).click();
  };
  const sw = (name) => col(page).locator(".web-list-viewmenu").getByRole("menuitemcheckbox", { name, exact: true });
  await head.getByRole("button", { name: "View", exact: true }).click();
  check("View starts on Preview text alone", (await sw("Preview text").getAttribute("aria-checked")) === "true" && (await sw("Tags").getAttribute("aria-checked")) === "false" && (await sw("Status").getAttribute("aria-checked")) === "false" && (await sw("Owner").getAttribute("aria-checked")) === "false");
  await pick("menuitemcheckbox", "Tags");
  await pick("menuitemcheckbox", "Status");
  await pick("menuitemcheckbox", "Owner");
  const propKey = col(page).locator('.web-list-viewmenu [role="menuitemcheckbox"][aria-label^="Property "]').first();
  await propKey.waitFor({ timeout: 15000 });
  const propName = (await propKey.getAttribute("aria-label")).replace(/^Property /, "");
  await propKey.click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(800);
  const on = await col(page).evaluate((el) => ({
    tags: el.querySelectorAll(".web-list-tag:not(.is-prop):not(.is-more)").length,
    pills: el.querySelectorAll(".web-list-pill").length,
    owners: [...el.querySelectorAll(".web-list-foot .web-list-when")].filter((w) => w.textContent.trim()).length,
    props: el.querySelectorAll(".web-list-tag.is-prop").length,
    times: el.querySelectorAll(".web-list-title .web-list-when.is-top").length,
  }));
  check(`switched on, tags, status, owner and a property (${propName}) all show, the time still beside the name`, on.tags > 0 && on.pills > 0 && on.owners > 0 && on.props > 0 && on.times > 5, JSON.stringify(on));
  await page.screenshot({ path: join(SHOTS, "list-view-on-1280-light.png") });
  c = await contrast(page, ".web-list-col");
  note("light", c);
  check("…and they read: 4.5:1 and 3:1", c.out.length === 0, says(c));
  for (const f of ["Tags", "Status", "Owner"]) await pick("menuitemcheckbox", f);
  await col(page).locator(`.web-list-viewmenu [aria-label="Property ${propName}"]`).click();
  await page.keyboard.press("Escape");
  check("switched off again, the rows are quiet again", quietRowsOk(await listRowShape(page)));

  // A type, a filter, My notes and the knowledge base list are quiet too.
  await expand(page, "Types");
  await sideRow(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  lshape = await listRowShape(page);
  check("a type's list (Policies) is quiet, its verified pages keep the blue shield", quietRowsOk(lshape) && (await col(page).locator(".web-list-shield").count()) > 0, JSON.stringify(lshape[0]));
  await page.screenshot({ path: join(SHOTS, "list-type-1280-light.png") });
  await expand(page, "Filters");
  await sideRow(page, "HR policies to review").click();
  await col(page).locator("h2", { hasText: "HR policies to review" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  check("a filter's list is quiet", quietRowsOk(await listRowShape(page)));
  await sideRow(page, "My notes").click();
  await col(page).locator("h2", { hasText: "My notes" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  check("My notes is quiet", quietRowsOk(await listRowShape(page)));
  await sideRow(page, "Knowledge base").click();
  await page.locator(".web-kbhome-seeall").first().click();
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  check("the knowledge base list is quiet, in its sections", quietRowsOk(await listRowShape(page)) && (await col(page).locator(".web-list-group-head").count()) > 1);
  await page.screenshot({ path: join(SHOTS, "list-kb-1280-light.png") });
  c = await contrast(page, ".web-list-col");
  note("light", c);
  check("…and reads: 4.5:1 and 3:1", c.out.length === 0, says(c));

  // ── Dark ──────────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await setTheme(page, "dark");
  await openAllNotes(page);
  await col(page).locator(".web-list-item").nth(1).click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.waitForTimeout(600);
  await col(page).locator(".web-list-item").nth(3).hover();
  await page.screenshot({ path: join(SHOTS, "list-allnotes-1280-dark.png") });
  c = await contrast(page, ".web-list-col");
  note("dark", c);
  check("dark: All notes, 4.5:1 and 3:1", c.out.length === 0 && c.icons > 10, says(c));
  // What View switches on reads in dark too, and the knowledge base list's section headings.
  await expand(page, "Types");
  await sideRow(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  for (const f of ["Tags", "Status", "Owner"]) await pick("menuitemcheckbox", f);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  await col(page).locator(".web-list-item").nth(1).hover();
  c = await contrast(page, ".web-list-col");
  note("dark", c);
  check("dark: tags, status and owner switched on read, 4.5:1 and 3:1", c.out.length === 0 && (await col(page).locator(".web-list-pill").count()) > 0, says(c));
  await page.screenshot({ path: join(SHOTS, "list-view-on-1280-dark.png") });
  for (const f of ["Tags", "Status", "Owner"]) await pick("menuitemcheckbox", f);
  await page.keyboard.press("Escape");
  await sideRow(page, "Knowledge base").click();
  await page.locator(".web-kbhome-seeall").first().click();
  await col(page).locator(".web-list-item").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  await col(page).locator(".web-list-item").nth(1).hover();
  c = await contrast(page, ".web-list-col");
  note("dark", c);
  check("dark: the knowledge base list and its section headings, 4.5:1 and 3:1", c.out.length === 0, says(c));
  await openInbox(page);
  await row(page, "Expense reimbursement").locator(".web-inbox-open").click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.waitForTimeout(800);
  await row(page, "Call notes - Northwind renewal").hover();
  await page.screenshot({ path: join(SHOTS, "list-inbox-1280-dark.png") });
  c = await contrast(page, ".web-inbox-col");
  note("dark", c);
  check("dark: the Inbox with a selected and a hovered row, 4.5:1 and 3:1", c.out.length === 0, says(c));
  const darkEdge = await row(page, "Expense reimbursement").evaluate((el) => getComputedStyle(el).borderLeftColor);
  check("dark: the edge is the ink, light on the dark paper", (await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--text-primary").trim())) === "#f3f0ea" && /243, 240, 234/.test(darkEdge), darkEdge);

  // ── Clear glass (the column is paper; what is around it changes) ─────────
  await page.evaluate(() => localStorage.setItem("noam.glass", "100"));
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
    await rows(page).first().waitFor({ timeout: 20000 });
    await setTheme(page, mode);
    await page.waitForTimeout(500);
    await row(page, "Expense reimbursement").locator(".web-inbox-open").click();
    await page.waitForURL(/\/n\//, { timeout: 15000 });
    await page.waitForTimeout(600);
    await row(page, "Call notes - Northwind renewal").hover();
    c = await contrast(page, ".web-inbox-col");
    note(mode, c);
    check(`Clear glass, ${mode}: the Inbox with a selected and a hovered row is 4.5:1 and 3:1`, c.out.length === 0, says(c));
    await openAllNotes(page);
    await col(page).locator(".web-list-item").nth(2).hover();
    c = await contrast(page, ".web-list-col");
    note(mode, c);
    check(`Clear glass, ${mode}: All notes is 4.5:1 and 3:1`, c.out.length === 0, says(c));
  }
  await page.evaluate(() => localStorage.removeItem("noam.glass"));
  await page.emulateMedia({ colorScheme: "light" });

  // ── 390 px with touch ─────────────────────────────────────────────────────
  for (const mode of ["light", "dark"]) {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: mode, hasTouch: true, isMobile: true, storageState: await context.storageState() });
    const p = watch(await phone.newPage(), `phone-${mode}`);
    await p.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
    await rows(p).first().waitFor({ timeout: 20000 });
    await setTheme(p, mode);
    await p.waitForTimeout(500);
    const full = await inbox(p).evaluate((el) => Math.round(el.getBoundingClientRect().width));
    check(`phone ${mode}: on /review the Inbox fills the screen`, full === 390 && !(await p.locator(".web-inbox-main").isVisible()) && (await p.locator(".web-inbox-col.is-sheet").count()) === 0, String(full));
    check(`phone ${mode}: on touch every row shows its actions`, (await shownStrips(p)) === (await rows(p).count()));
    const small = await smallTargets(p, ".web-inbox-col");
    check(`phone ${mode}: every target in the Inbox is 40 px or more`, small.length === 0, small.join(" | "));
    check(`phone ${mode}: nothing scrolls sideways`, await noOverflowX(p));
    await p.screenshot({ path: join(SHOTS, `list-inbox-390-${mode}.png`) });
    c = await contrast(p, ".web-inbox-col");
    note(mode, c);
    check(`phone ${mode}: the Inbox is 4.5:1 and 3:1`, c.out.length === 0, says(c));

    // A pick opens the page; the Inbox steps behind it.
    await row(p, "Expense reimbursement").locator(".web-inbox-open").tap();
    await p.waitForURL(/\/n\//, { timeout: 15000 });
    await p.waitForTimeout(800);
    check(`phone ${mode}: a page picked from it covers the Inbox`, !(await inbox(p).isVisible()));
    // Over the open page, the sidebar's Inbox is the peek sheet.
    const openSheet = async () => {
      await p.getByRole("button", { name: "Open sidebar" }).first().tap();
      await p.waitForTimeout(400);
      await sideRow(p, "Inbox").tap();
      await p.locator(".web-inbox-col.is-sheet").waitFor({ timeout: 5000 });
      await p.waitForTimeout(300);
    };
    const pageUrl = p.url();
    await openSheet();
    const sheet = await p.locator(".web-inbox-col.is-sheet").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return {
        role: el.getAttribute("role"),
        modal: el.getAttribute("aria-modal"),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        width: Math.round(r.width),
        position: getComputedStyle(el).position,
        focusIn: el.contains(document.activeElement) && document.activeElement.getAttribute("aria-selected") === "true",
        inert: document.querySelector(".web-main")?.inert === true,
        scrim: !!document.querySelector(".web-inbox-scrim"),
      };
    });
    check(`phone ${mode}: over an open page the sidebar's Inbox is a bottom sheet`, sheet.role === "dialog" && sheet.modal === "true" && sheet.position === "fixed" && sheet.bottom === 844 && sheet.width === 390 && sheet.top > 120, JSON.stringify(sheet));
    check(`phone ${mode}: …the page stays in place under it, dimmed and out of reach`, p.url() === pageUrl && sheet.inert && sheet.scrim && (await p.locator(".web-note-title, .web-kb-title").first().isVisible()));
    check(`phone ${mode}: …focus starts on its chosen tab`, sheet.focusIn);
    const sheetSmall = await smallTargets(p, ".web-inbox-col.is-sheet");
    check(`phone ${mode}: …every target in the sheet is 40 px or more`, sheetSmall.length === 0, sheetSmall.join(" | "));
    await p.screenshot({ path: join(SHOTS, `list-sheet-390-${mode}.png`) });
    c = await contrast(p, ".web-inbox-col.is-sheet");
    note(mode, c);
    check(`phone ${mode}: the sheet is 4.5:1 and 3:1`, c.out.length === 0, says(c));
    await p.keyboard.press("Escape");
    await p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
    check(`phone ${mode}: Escape puts it away, the page as it was`, p.url() === pageUrl && !(await p.evaluate(() => document.querySelector(".web-main")?.inert)) && (await p.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Open sidebar");
    await openSheet();
    await p.locator(".web-inbox-scrim").tap({ position: { x: 195, y: 40 } });
    await p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
    check(`phone ${mode}: a tap on the page behind puts it away`, p.url() === pageUrl);
    await openSheet();
    await p.locator(".web-inbox-handle").tap();
    await p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
    check(`phone ${mode}: so does its handle`, p.url() === pageUrl);
    await openSheet();
    await row(p, "Call prep - Halden Foods").locator(".web-inbox-open").tap();
    await p.waitForURL((u) => u.href !== pageUrl, { timeout: 15000 });
    await p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
    await p.waitForFunction(() => document.querySelector(".web-note-title")?.textContent?.includes("Call prep - Halden Foods"), null, { timeout: 20000 });
    check(`phone ${mode}: picking a row closes the sheet and shows that page`, !(await inbox(p).isVisible()) && !(await p.evaluate(() => document.querySelector(".web-main")?.inert)));
    check(`phone ${mode}: nothing scrolls sideways with a page open`, await noOverflowX(p));

    // A page list at 390.
    await p.getByRole("button", { name: "Open sidebar" }).first().tap();
    await p.waitForTimeout(400);
    await sideRow(p, "All notes").tap();
    await col(p).locator(".web-list-item").first().waitFor({ timeout: 15000 });
    await p.waitForTimeout(500);
    check(`phone ${mode}: All notes is quiet`, quietRowsOk(await listRowShape(p)));
    check(`phone ${mode}: …its whole name in the header`, await col(p).locator("h2").evaluate((el) => el.textContent === "All notes" && el.scrollWidth <= el.clientWidth));
    const listSmall = await smallTargets(p, ".web-list-col");
    check(`phone ${mode}: …every target in it is 40 px or more`, listSmall.length === 0, listSmall.join(" | "));
    check(`phone ${mode}: …nothing scrolls sideways`, await noOverflowX(p));
    await p.screenshot({ path: join(SHOTS, `list-allnotes-390-${mode}.png`) });
    c = await contrast(p, ".web-list-col");
    note(mode, c);
    check(`phone ${mode}: All notes is 4.5:1 and 3:1`, c.out.length === 0, says(c));
    // The longest list name beside six finger-sized buttons: the knowledge base list.
    await p.getByRole("button", { name: "Open sidebar" }).first().tap();
    await p.waitForTimeout(400);
    await sideRow(p, "Knowledge base").tap();
    await p.locator(".web-kbhome-seeall").first().tap();
    await col(p).locator(".web-list-item").first().waitFor({ timeout: 15000 });
    await p.waitForTimeout(500);
    check(`phone ${mode}: the knowledge base list keeps its whole name`, await col(p).locator("h2").evaluate((el) => el.textContent === "Knowledge base" && el.scrollWidth <= el.clientWidth));
    const kbSmall = await smallTargets(p, ".web-list-col");
    check(`phone ${mode}: …every target in it is 40 px or more, its section headings too`, kbSmall.length === 0, kbSmall.join(" | "));
    check(`phone ${mode}: …and it is quiet`, quietRowsOk(await listRowShape(p)) && (await noOverflowX(p)));
    await p.screenshot({ path: join(SHOTS, `list-kb-390-${mode}.png`) });
    await phone.close();
  }
  console.log(`lowest contrast: light text ${lowest.light.text.toFixed(2)}:1, icons ${lowest.light.icon.toFixed(2)}:1; dark text ${lowest.dark.text.toFixed(2)}:1, icons ${lowest.dark.icon.toFixed(2)}:1`);

  // ── Side by side with the picked boards ───────────────────────────────────
  const png = (f) => `data:image/png;base64,${readFileSync(f).toString("base64")}`;
  const board = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const compose = (spec) =>
    board.evaluate(async ({ left, right, title, row }) => {
      const load = (u) => new Promise((r) => {
        const i = new Image();
        i.onload = () => r(i);
        i.src = u;
      });
      const pad = 40, head = 70, band = 34, gap = 30, H = 1100;
      const lefts = await Promise.all(left.map((f) => load(f.url)));
      const rights = await Promise.all(right.map((f) => load(f.url)));
      const fh = Math.round((H - left.length * band - (left.length - 1) * gap) / left.length);
      // `row`: the built frames side by side, each the full height (phone screens); else stacked.
      const rh = row ? H - band : Math.round((H - right.length * band - (right.length - 1) * gap) / right.length);
      const lw = Math.max(...left.map((f, i) => Math.round(((f.box?.[2] ?? lefts[i].width) * fh) / (f.box?.[3] ?? lefts[i].height))));
      const widths = right.map((f, i) => Math.round((rights[i].width * rh) / rights[i].height));
      const rw = row ? widths.reduce((a, b) => a + b, 0) + gap * (widths.length - 1) : Math.max(...widths);
      const c = document.createElement("canvas");
      c.width = pad * 3 + lw + rw;
      c.height = head + H + pad;
      const g = c.getContext("2d");
      g.fillStyle = "#ebe7e0";
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = "#19171c";
      g.font = "600 30px Inter, -apple-system, sans-serif";
      g.fillText(title[0], pad, 48);
      g.fillText(title[1], pad * 2 + lw, 48);
      const draw = (frames, imgs, x, h, across) => {
        let at = x;
        frames.forEach((f, i) => {
          const [sx, sy, sw, sh] = f.box ?? [0, 0, imgs[i].width, imgs[i].height];
          const w = Math.round((sw * h) / sh);
          const y = across ? head + band : head + i * (band + h + gap) + band;
          g.font = "500 20px Inter, -apple-system, sans-serif";
          g.fillStyle = "#4e4954";
          g.fillText(f.label, at, y - 10);
          g.drawImage(imgs[i], sx, sy, sw, sh, at, y, w, h);
          if (across) at += w + gap;
        });
      };
      draw(left, lefts, pad, fh, false);
      draw(right, rights, pad * 2 + lw, rh, row);
      return c.toDataURL("image/png");
    }, spec);
  let data = await compose({
    title: ["Picked board (option 2, 1280)", "Built (demo workspace)"],
    left: [
      { url: png(BOARD), label: "Inbox, a page selected, a row hovered", box: [56, 432, 2552, 1564] },
      { url: png(BOARD), label: "All notes", box: [56, 2392, 2552, 1564] },
    ],
    right: [
      { url: png(join(SHOTS, "list-inbox-hover-open-1280-light.png")), label: "Inbox beside an open page, a row hovered" },
      { url: png(join(SHOTS, "list-allnotes-1280-light.png")), label: "All notes beside an open page" },
    ],
  });
  writeFileSync(join(SHOTS, "sxs-list-pr3b-1280-light.png"), Buffer.from(data.split(",")[1], "base64"));
  data = await compose({
    title: ["Picked board (option 3, 390)", "Built: the sheet, and /review"],
    left: [{ url: png(PHONE_BOARD), label: "3 · Peek sheet", box: [1726, 306, 785, 1566] }],
    right: [
      { url: png(join(SHOTS, "list-sheet-390-light.png")), label: "Over an open page" },
      { url: png(join(SHOTS, "list-inbox-390-light.png")), label: "/review, no page open" },
    ],
    row: true,
  });
  writeFileSync(join(SHOTS, "sxs-inbox-pr3b-390-light.png"), Buffer.from(data.split(",")[1], "base64"));
  await board.close();
  check("the side by sides are written", existsSync(join(SHOTS, "sxs-list-pr3b-1280-light.png")) && existsSync(join(SHOTS, "sxs-inbox-pr3b-390-light.png")));

  check("no page or console errors, no layout problems", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end();
  for (const s of servers) {
    try {
      process.kill(-s.proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}
console.log(exitCode === 0 ? `ALL PASS: ${passes} checks (shots in ${SHOTS})` : `FAILED after ${passes} passing checks`);
process.exit(exitCode);
