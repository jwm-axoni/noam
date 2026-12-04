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
//      one sapphire; a hovered row draws its main action and a "⋯" over the
//      end of its reason line, never moving a row, and leaves a floor of the
//      reason readable at 380 and 340 px; the selected row keeps every word,
//      a soft fill with an ink edge; "Approve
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
//      handle and a tap on the page; a row's Change, Choose type and Snooze
//      are the row menu's sheet over a backdrop whose tap closes the menu
//      alone and reaches nothing under it; a tap on its rule or title chooses
//      nothing; Tab and Shift+Tab from anywhere walk its items round, the menu
//      itself holding focus when every item is off; every way it closes
//      (Escape, the dim, a pick, a resize, back, a route change, Ctrl/⌘ K)
//      leaves nothing inert or hidden; toasts show over the Inbox sheet; Ctrl/⌘
//      K opens Search on top of a menu or the sheet with the keyboard; a double
//      tap, two menus at once, a wheel over the dim, the row filed elsewhere;
//      focus stays in the Inbox sheet; nothing scrolls sideways;
//    - the chosen tab's underline paints 2 px, read off the screenshot's
//      pixels (desktop light and dark, the phone's /review and sheet);
//    - Graphite and Paper & Ink: the Inbox and All notes, at 1280 and at 390,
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
// Postgres is shared: the run waits up to 90 s for enough free connections
// (about 60 with main's build, 35 without), stops main's server once its
// comparison is done, and on every way out (a pass, a failure, Ctrl-C) waits
// for its servers to exit before it does.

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

// This run's own reads take two connections at most: the database's budget is shared with the servers
// (two when main's build is compared) and whatever else runs on it. The servers keep their own default
// (20): a vault reconnecting runs its backfill through that pool, and a smaller one stalled a reload.
const db = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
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
/** Whether any process of a server's group (pnpm, tsx, the server itself) is still running. */
const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** This database's open connections, as Postgres counts them. */
const connections = async () => Number((await db.query(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database()`)).rows[0].n);
/**
 * Stops every server this run started and waits until each whole process group has exited (SIGKILL
 * after 10 s), then ends this run's own pool: a server that outlived its run kept its connections and
 * its port, and back-to-back runs ran out of connections (review round 2). Safe to call twice.
 */
async function stopServers(list) {
  for (const s of list) {
    try {
      process.kill(-s.proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const started = Date.now();
  const deadline = started + 10000;
  while (list.some((s) => groupAlive(s.proc.pid)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  console.log(`${list.map((s) => s.origin).join(", ")} stopped ${Date.now() - started} ms after SIGTERM`);
  for (const s of list.filter((x) => groupAlive(x.proc.pid))) {
    console.error(`server group ${s.proc.pid} outlived SIGTERM by 10 s: SIGKILL`);
    try {
      process.kill(-s.proc.pid, "SIGKILL");
    } catch {
      /* gone meanwhile */
    }
  }
}
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await stopServers(servers);
  try {
    console.log(`connections to ${new URL(DATABASE_URL).pathname.slice(1)} after the servers stopped: ${await connections()} (this run's own pool included)`);
  } catch {
    /* the pool could not be reached */
  }
  await db.end().catch(() => undefined);
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanup().finally(() => process.exit(130));
  });
}
/**
 * Connections the Postgres server can still hand out, and the databases holding the most. The server on
 * 5439 is shared with every other run on the machine, and a run that starts with too little room dies
 * halfway at "too many clients" (review round 2): one server here takes about 25 at its peak.
 */
const room = async () => {
  const { rows } = await db.query(
    `SELECT current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
              - (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')::int AS free,
            (SELECT string_agg(datname || ' ' || n, ', ') FROM (SELECT datname, count(*) AS n FROM pg_stat_activity
               WHERE backend_type = 'client backend' AND datname IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 4) t) AS busiest`,
  );
  return rows[0];
};
const NEEDED = MAIN_WEB ? 60 : 35;
for (const deadline = Date.now() + 90000; ; ) {
  const r = await room();
  if (r.free >= NEEDED) {
    console.log(`Postgres has ${r.free} connections free (this run needs about ${NEEDED})`);
    break;
  }
  if (Date.now() > deadline) {
    console.error(`Postgres has only ${r.free} connections free after 90 s; this run needs about ${NEEDED}. Busiest: ${r.busiest}`);
    await db.end();
    process.exit(1);
  }
  await new Promise((res) => setTimeout(res, 1000));
}
// A server already answering on this run's ports (another run, or one left behind) would be tested in
// place of this one.
for (const port of MAIN_WEB ? [PORT, MAIN_PORT] : [PORT]) {
  const taken = await fetch(`http://127.0.0.1:${port}/health`).then(
    () => true,
    () => false,
  );
  if (taken) {
    console.error(`something already answers on port ${port}; stop it or pick another WEB_E2E_PORT`);
    await db.end();
    process.exit(1);
  }
}
console.log(`connections before the servers start: ${await connections()} (this run's own pool included)`);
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
    let handle = null;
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
      // Controls drawn as a shape, not words or an icon (the sheet's grab handle): its fill on what is behind it, 3:1.
      for (const shape of root.querySelectorAll(".web-inbox-handle > span")) {
        if (!shown(shape)) continue;
        const fill = parse(getComputedStyle(shape).backgroundColor);
        if (!fill) continue;
        const bg = bgOf(shape.parentElement);
        const k = ratio(over(fill, bg), bg);
        icons++;
        minIcon = Math.min(minIcon, k);
        handle = k.toFixed(2);
        if (k < 3) out.push(`${k.toFixed(2)}:1 the sheet's handle`);
      }
    }
    return { out, texts, icons, handle, minText: Number.isFinite(minText) ? minText.toFixed(2) : null, minIcon: Number.isFinite(minIcon) ? minIcon.toFixed(2) : null };
  }, selector);
const says = (r) =>
  r.out.join(" | ") || `text ${r.minText}:1 lowest over ${r.texts} runs, icons ${r.minIcon}:1 over ${r.icons}${r.handle ? `; handle ${r.handle}:1` : ""}`;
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

/** A blank page that only decodes screenshots (no app, no app rules), opened once the browser is up. */
let pixelPage = null;
/**
 * CSS px of ink the chosen tab's underline really paints under its words (review round 3: the row's
 * clipping left 1 px of a declared 2): a 2x screenshot of a strip across the tab's foot, each pixel's
 * share of the way from the paper to the tab's ink summed row by row, so a line between two pixel rows
 * still adds up; the hairline under it adds under 0.1.
 */
async function underlinePainted(page, scope) {
  const at = await page.locator(`${scope} [role="tab"][aria-selected="true"]`).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const w = range.getBoundingClientRect();
    return { x: w.left + 2, y: r.bottom - 6, width: w.width - 4, height: 12, ink: getComputedStyle(el).color };
  });
  const shot = await page.screenshot({ clip: { x: at.x, y: at.y, width: at.width, height: at.height } });
  return pixelPage.evaluate(
    async ({ b64, ink }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data;
      const lum = (r, gg, b) => 0.2126 * r + 0.7152 * gg + 0.0722 * b;
      const parts = ink.match(/[\d.]+/g).map(Number);
      const inkL = ink.startsWith("color(") ? lum(...parts.slice(0, 3).map((v) => v * 255)) : lum(...parts.slice(0, 3));
      const paperL = lum(d[0], d[1], d[2]);
      let sum = 0;
      for (let y = 0; y < img.height; y++) {
        let share = 0;
        for (let x = 0; x < img.width; x++) {
          const i = (y * img.width + x) * 4;
          share += Math.min(1, Math.max(0, (lum(d[i], d[i + 1], d[i + 2]) - paperL) / (inkL - paperL)));
        }
        sum += share / img.width;
      }
      return Number((sum / (img.height / 12)).toFixed(2));
    },
    { b64: shot.toString("base64"), ink: at.ink },
  );
}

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
/** Two animation frames: what the last input changed (a hover, a focus) is drawn. */
const frames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
/** The phone's sidebar sheet, open. */
async function openSidebar(page, tap = true) {
  const btn = page.locator(".web-topbar .web-sheet-open, .web-list-col .web-list-menu").filter({ visible: true }).first();
  await (tap ? btn.tap() : btn.click());
  await page.locator(".web-sidebar.is-sheet-open").waitFor({ timeout: 5000 });
}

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

/** The Inbox is up when its rows are drawn and both lists are in (its tabs carry counts only then). */
const inboxReady = (page) =>
  page.waitForFunction(
    () => document.querySelectorAll(".web-inbox-col .web-inbox-row").length > 0 && document.querySelectorAll(".web-inbox-col .web-review-chip > span").length === 3,
    null,
    { timeout: 20000 },
  );
async function openInbox(page) {
  await sideRow(page, "Inbox").click();
  await page.waitForURL(/\/review$/, { timeout: 15000 });
  await inboxReady(page);
}
/** The page `page` shows the Inbox's row for, open beside it (its row marked). */
async function openFromInbox(page, name) {
  await row(page, name).locator(".web-inbox-name").click();
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.waitForFunction((n) => document.querySelector(".web-inbox-row.is-selected .web-inbox-name")?.textContent === n, name, { timeout: 15000 });
}
const stemOf = (relPath) => relPath.split("/").pop().replace(/\.(md|html)$/, "");
/**
 * Switch the middle column to another list and wait until ITS rows are drawn: the column's name
 * changes a render before the old rows go, so a wait on the name or "a row" can read the list it
 * left. The list's own read answers, and its first row is what the column draws first.
 */
async function openList(page, open, want = /./) {
  const read = page.waitForResponse((r) => r.request().method() === "GET" && /\/api\/vaults\/[^/]+\/notes-list/.test(r.url()) && want.test(decodeURIComponent(r.url())), {
    timeout: 20000,
  });
  await open();
  const body = await (await read).json();
  const first = body.items?.[0] ? stemOf(body.items[0].relPath) : null;
  await page.waitForFunction(
    (n) => (n === null ? !!document.querySelector(".web-list-col:not(.web-inbox-col) .web-list-quiet") : document.querySelector(".web-list-col:not(.web-inbox-col) .web-list-item .web-list-name")?.textContent === n),
    first,
    { timeout: 15000 },
  );
  return body;
}
// All notes asks for no type, filter or folder; a type's list names its type.
const ALL_NOTES = /^(?!.*[?&](type|filterId|folderId)=).*$/;
const openAllNotes = (page) => openList(page, () => sideRow(page, "All notes").click(), ALL_NOTES);
const openPolicies = async (page) => {
  await expand(page, "Types");
  return openList(page, () => sideRow(page, "Policies").click(), /[?&]type=policy\b/i);
};
/** The knowledge base list: its rows are the front page's own read, handed in with its name in one render. */
async function openKbList(page, tap = false) {
  await (tap ? sideRow(page, "Knowledge base").tap() : sideRow(page, "Knowledge base").click());
  const seeAll = page.locator(".web-kbhome-seeall").first();
  await (tap ? seeAll.tap() : seeAll.click());
  await page.waitForFunction(
    () => document.querySelector(".web-list-col:not(.web-inbox-col) h2")?.textContent === "Knowledge base" && document.querySelectorAll(".web-list-col .web-list-group-head").length > 1,
    null,
    { timeout: 15000 },
  );
}
/** Pick an Inbox tab and wait until the list shows that tab's rows. */
async function shownTab(page, label, count) {
  await page.waitForFunction(
    ([l, n]) => {
      const t = document.querySelector('.web-inbox-col [role="tab"][aria-selected="true"]');
      return !!t && t.textContent.replace(/\s+/g, " ").trim().startsWith(l) && document.querySelectorAll(".web-inbox-col .web-inbox-row").length === n;
    },
    [label, count],
    { timeout: 10000 },
  );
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
  console.log(`connections with the servers up: ${await connections()}`);
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  pixelPage = await browser.newPage();

  // ── Graphite and Paper & Ink are what main draws (first, before anything changes the data) ──
  if (mainServer) {
    // Both builds draw "10m ago" from one clock: a page loaded on either side of a minute's turn would
    // otherwise draw "9m ago" against "10m ago", words of another width.
    const frozen = Date.now();
    for (const preset of ["graphite", "paper-ink"]) {
      for (const width of [1280, 390]) {
        const ctx = {};
        const pages = {};
        for (const [who, origin] of [["branch", ORIGIN], ["main", MAIN_ORIGIN]]) {
          ctx[who] = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 800 }, deviceScaleFactor: 2, colorScheme: "light", ...(width < 700 ? { hasTouch: true, isMobile: true } : {}) });
          await ctx[who].clock.setFixedTime(frozen);
          await ctx[who].addInitScript((p) => localStorage.setItem("noam-theme-preset", p), preset);
          pages[who] = await signIn(ctx[who], `${preset}-${who}-${width}`, origin);
        }
        const capture = async (sel) => {
          const out = {};
          for (const who of ["branch", "main"]) {
            await park(pages[who]);
            await frames(pages[who]);
            out[who] = await drawn(pages[who], sel);
          }
          return out;
        };
        const same = async (label, sel) => {
          const got = await capture(sel);
          check(`${preset} at ${width}: ${label} is what main draws`, !firstDiff(got.branch, got.main) && got.branch.length > 20, firstDiff(got.branch, got.main) ?? `${got.branch.length} elements`);
        };
        for (const who of ["branch", "main"]) {
          await pages[who].goto(`${who === "branch" ? ORIGIN : MAIN_ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
          await inboxReady(pages[who]);
          // The sidebar's sections and its Inbox number are part of the screen compared below.
          // (at 390 the sidebar is a closed sheet, so the number is there but not drawn).
          await pages[who].locator(".web-sections .web-side-nav-row .web-sec-count").first().waitFor({ state: "attached", timeout: 15000 });
        }
        await same("the Inbox on /review", ".web-inbox-col");
        await same("the whole screen on /review (sidebar, Inbox, page column)", ".web-workspace");
        const second = await text(rows(pages.branch).nth(1).locator(".web-inbox-name"));
        if (width > 700) {
          for (const who of ["branch", "main"]) await openFromInbox(pages[who], second);
          await same("the Inbox beside an open page", ".web-inbox-col");
          for (const who of ["branch", "main"]) await openAllNotes(pages[who]);
          await same("All notes", ".web-list-col");
          await pages.branch.screenshot({ path: join(SHOTS, `list-${preset}-allnotes-${width}-light.png`) });
        } else {
          // The phone's sidebar Inbox over an open page still goes to the full-screen list (no sheet).
          for (const who of ["branch", "main"]) {
            await row(pages[who], second).locator(".web-inbox-name").click();
            await pages[who].waitForURL(/\/n\//, { timeout: 15000 });
            await openSidebar(pages[who], false);
            await sideRow(pages[who], "Inbox").click();
            await pages[who].waitForURL(/\/review$/, { timeout: 15000 });
            await inboxReady(pages[who]);
          }
          check(`${preset} at 390: the sidebar's Inbox over a page goes to the full-screen list`, (await pages.branch.locator(".web-inbox-col.is-sheet").count()) === 0 && new URL(pages.branch.url()).pathname.endsWith("/review"));
          await same("the Inbox after it", ".web-inbox-col");
          await pages.branch.screenshot({ path: join(SHOTS, `list-${preset}-inbox-${width}-light.png`) });
          // All notes at 390, from the sidebar as a person opens it there.
          for (const who of ["branch", "main"]) {
            await openSidebar(pages[who], false);
            await openList(pages[who], () => sideRow(pages[who], "All notes").click(), ALL_NOTES);
          }
          await same("All notes", ".web-list-col:not(.web-inbox-col)");
          await pages.branch.screenshot({ path: join(SHOTS, `list-${preset}-allnotes-${width}-light.png`) });
        }
        await ctx.branch.close();
        await ctx.main.close();
      }
    }
    // Its comparison done, main's server goes: the rest of the run holds one server's connections.
    await stopServers([mainServer]);
    console.log(`connections with main's server stopped: ${await connections()}`);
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
  await park(page);
  await frames(page);
  const deskLine = await underlinePainted(page, ".web-inbox-col");
  check("…and its underline paints 2 px, as the board's (read off the screenshot)", deskLine >= 1.85 && deskLine <= 2.3, `${deskLine} px`);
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
    const buttons = [...s.querySelectorAll("button")]
      .filter((b) => b.getClientRects().length > 0)
      .map((b) => ({ t: b.textContent.trim() || b.getAttribute("aria-label"), c: getComputedStyle(b).color, bg: getComputedStyle(b).backgroundColor, b: getComputedStyle(b).borderTopWidth }));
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
  const moreFor = (b) => /^Change the type for /.test(b.t ?? "");
  check(
    "hovering a row shows its main action as a word and a ⋯ for the one beside it (Change)",
    hovered.shown && hovered.words === "File it" && hovered.buttons.length === 2 && moreFor(hovered.buttons[1]) && hovered.buttons.every((b) => b.bg === "rgba(0, 0, 0, 0)" && b.b === "0px"),
    JSON.stringify(hovered),
  );
  check("…the main one sapphire, the ⋯ grey", hovered.buttons[0].c === hovered.ink && hovered.buttons[1].c !== hovered.ink, JSON.stringify(hovered.buttons));
  check("…and the hovered row a soft fill", hovered.fill !== "rgba(0, 0, 0, 0)", hovered.fill);
  await page.screenshot({ path: join(SHOTS, "list-inbox-hover-1280-light.png") });
  let c = await contrast(page, ".web-inbox-col");
  note("light", c);
  check("light: the Inbox with a hovered row, text 4.5:1 and icons 3:1", c.out.length === 0 && c.texts > 30, says(c));
  await park(page);
  await frames(page);
  check("…and they go when the pointer leaves", (await shownStrips(page)) === 0);

  // Nothing moves under the pointer: a hovered row draws its actions over the end of its line, at its
  // own height, so moving down the list never shifts the rows (review round 1: a row collapsing as the
  // pointer left it slid another row's File it under the pointer, and a click filed that page).
  /** Moves the pointer over each of the first rows (name, middle, the line's right end where the actions are); the first change of any row's top, or null. */
  const shiftUnderPointer = async () => {
    const boxes = await rows(page).evaluateAll((els) => els.slice(0, 8).map((e) => e.getBoundingClientRect().toJSON()));
    const tops = () => rows(page).evaluateAll((els) => els.slice(0, 8).map((e) => Math.round(e.getBoundingClientRect().top)).join(","));
    const before = await tops();
    for (const b of boxes) {
      for (const [fx, fy] of [[0.3, 0.3], [0.5, 0.55], [0.88, 0.75], [0.88, 0.97], [0.5, 1.02]]) {
        await page.mouse.move(b.left + b.width * fx, b.top + b.height * fy);
        await frames(page);
        const now = await tops();
        if (now !== before) return `${before} → ${now} at row ${boxes.indexOf(b)}`;
      }
    }
    return null;
  };
  const shifted = await shiftUnderPointer();
  check("moving the pointer down the rows moves no row", shifted === null, shifted ?? "every row's top held");
  // The reviewer's path: the first row hovered at its actions, then a click on the second row's name.
  const [firstBox, secondName] = await rows(page).evaluateAll((els) => [els[0].getBoundingClientRect().toJSON(), els[1].querySelector(".web-inbox-name").getBoundingClientRect().toJSON()]);
  const secondRow = await text(rows(page).nth(1).locator(".web-inbox-name"));
  const toSortBefore = (await api(page, `/api/vaults/${vault.id}/to-sort`)).total;
  await page.mouse.move(firstBox.left + firstBox.width * 0.88, firstBox.top + firstBox.height * 0.75);
  await frames(page);
  await page.mouse.click(secondName.left + Math.min(40, secondName.width / 2), secondName.top + secondName.height / 2);
  await page.waitForFunction((n) => document.querySelector(".web-inbox-row.is-selected .web-inbox-name")?.textContent === n, secondRow, { timeout: 15000 });
  check(
    "…and a click on the next row's name opens that row, and files nothing",
    /\/n\//.test(page.url()) && (await api(page, `/api/vaults/${vault.id}/to-sort`)).total === toSortBefore,
    `${secondRow}; to sort ${toSortBefore}`,
  );
  await openInbox(page);
  await park(page);
  const noType = rows(page).filter({ hasText: "No type yet" }).first();
  await noType.hover();
  check("a page with no suggestion offers Choose type, in sapphire", (await text(noType.locator(".web-inbox-strip"))) === "Choose type" && (await noType.locator(".web-inbox-btn.is-main").count()) === 1);
  const checkRow = rows(page).filter({ has: page.locator("[data-strip='check']") }).first();
  await checkRow.hover();
  check(
    "a page due a check offers Still accurate, and Snooze behind its ⋯",
    (await text(checkRow.locator(".web-inbox-strip"))) === "Still accurate" && (await checkRow.getByRole("button", { name: /^Snooze / }).isVisible()),
    await text(checkRow.locator(".web-inbox-strip")),
  );
  const waitingRow = row(page, "Acceptable use of AI tools");
  await waitingRow.hover();
  check("a page waiting on you offers Approve and publish alone (the row itself opens it)", (await text(waitingRow.locator(".web-inbox-strip"))) === "Approve and publish");
  await park(page);

  // The keyboard reaches them: a row's own button shows them, Tab goes on into them.
  await page.keyboard.press("Escape");
  await call.locator(".web-inbox-open").focus();
  check("a focused row shows its actions", (await shownStrips(page)) === 1);
  await page.keyboard.press("Tab");
  check("…and Tab goes into them", (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "File it" && (await shownStrips(page)) === 1);
  await page.keyboard.press("Tab");
  check("…its ⋯ after File it", /^Change the type for /.test((await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) ?? ""));
  await page.keyboard.press("Tab");
  check("…then the next row, whose own actions show in turn", (await page.evaluate(() => document.activeElement?.classList.contains("web-inbox-open"))) && (await shownStrips(page)) === 1);

  // The tabs are walked with the arrow keys.
  const tab = (name) => inbox(page).getByRole("tab", { name: new RegExp(`^${esc(name)}`) });
  await tab("All").focus();
  await page.keyboard.press("ArrowRight");
  await shownTab(page, "To sort", sort.total);
  check("ArrowRight picks To sort and focuses it", await page.evaluate(() => document.activeElement?.textContent?.replace(/\s+/g, " ").trim().startsWith("To sort")));
  check("…which shows only pages to sort", await rows(page).evaluateAll((els) => els.every((e) => e.dataset.kind === "sort")));
  await page.keyboard.press("End");
  await shownTab(page, "To approve", feed.counts.total);
  check("End picks To approve", true);
  await page.keyboard.press("ArrowRight");
  await shownTab(page, "All", ALL);
  check("…ArrowRight goes round to All", true);
  await tab("To sort").click();
  await shownTab(page, "To sort", sort.total);
  check("a click picks a tab too", true);
  await tab("All").click();
  await shownTab(page, "All", ALL);

  // A page opened from the Inbox: the selected row is a soft fill with an ink edge, its actions shown.
  await openFromInbox(page, "Expense reimbursement");
  await page.locator(".cm-content, .web-kb-read, .web-read").first().waitFor({ timeout: 20000 });
  await park(page);
  await frames(page);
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
  // Where the board draws them, measured off its pixels (review round 2): the open row 87 px tall with its
  // hairline, an unselected one 62; the header's name, the tabs' first word and every row's words 20 px in.
  const deskFit = await page.locator(".web-inbox-col").evaluate((el) => {
    const left = el.getBoundingClientRect().left;
    const words = (node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Math.round(range.getBoundingClientRect().left - left);
    };
    const rowsNow = [...el.querySelectorAll(".web-inbox-row")];
    return {
      selected: Math.round(el.querySelector(".web-inbox-row.is-selected").getBoundingClientRect().height),
      plain: Math.round(rowsNow.find((r) => !r.classList.contains("is-selected")).getBoundingClientRect().height),
      head: words(el.querySelector(".web-list-head h2")),
      tab: words(el.querySelector('[role="tab"]')),
      names: rowsNow.slice(0, 4).map((r) => words(r.querySelector(".web-inbox-name"))),
    };
  });
  check(
    "…the column's rows and words sit where the board draws them",
    Math.abs(deskFit.selected - 87) <= 3 && Math.abs(deskFit.plain - 62) <= 2 && deskFit.head === 20 && deskFit.tab === 20 && deskFit.names.every((x) => x === 20),
    JSON.stringify(deskFit),
  );
  const shiftedBeside = await shiftUnderPointer();
  check("beside an open page too, moving the pointer down the rows moves no row", shiftedBeside === null, shiftedBeside ?? "every row's top held");
  await park(page);
  await frames(page);
  await page.screenshot({ path: join(SHOTS, "list-inbox-1280-light.png") });
  // A second row hovered too, for the board's "the other rows on hover".
  await row(page, "Call notes - Northwind renewal").hover();
  await frames(page);
  const overlay = await row(page, "Call notes - Northwind renewal").evaluate((el) => {
    const s = el.querySelector(".web-inbox-strip").getBoundingClientRect();
    const r = el.querySelector(".web-inbox-reason").getBoundingClientRect();
    return { inRow: s.bottom <= el.getBoundingClientRect().bottom && s.top >= el.getBoundingClientRect().top, onLine: Math.abs(s.top + s.height / 2 - (r.top + r.height / 2)) < 4, right: Math.round(el.getBoundingClientRect().right - s.right) };
  });
  check("a hovered row's actions sit at the right end of its reason line, inside the row", overlay.inRow && overlay.onLine && overlay.right === 18, JSON.stringify(overlay));
  // How much of the reason a hover leaves readable, for the widest overlay ("Approve and publish"), in the
  // Inbox's 380 px column and in a 340 px one (review round 2: with "Open" beside it, 99 px of 304).
  /** Px of the hovered row's reason line before the overlay's fade starts, and before its first word. */
  const reasonRoom = async (name) => {
    await row(page, name).hover();
    await frames(page);
    return row(page, name).evaluate((el) => {
      const reason = el.querySelector(".web-inbox-reason").getBoundingClientRect();
      const strip = el.querySelector(".web-inbox-strip").getBoundingClientRect();
      const first = [...el.querySelectorAll(".web-inbox-strip button")].find((b) => b.getClientRects().length > 0).getBoundingClientRect();
      return { line: Math.round(reason.width), solid: Math.round(strip.left - reason.left), toWords: Math.round(first.left - reason.left), words: el.querySelector(".web-inbox-strip").innerText.trim() };
    });
  };
  const room380 = await reasonRoom("Acceptable use of AI tools");
  const narrow = await page.addStyleTag({ content: ".web-workspace.has-inbox { grid-template-columns: 236px 340px minmax(0, 1fr) !important; }" });
  await park(page);
  await page.waitForFunction(() => Math.round(document.querySelector(".web-inbox-col").getBoundingClientRect().width) === 340, null, { timeout: 5000 });
  const room340 = await reasonRoom("Acceptable use of AI tools");
  await narrow.evaluate((el) => el.remove());
  await park(page);
  await page.waitForFunction(() => Math.round(document.querySelector(".web-inbox-col").getBoundingClientRect().width) === 380, null, { timeout: 5000 });
  console.log(`reason room for "Approve and publish": 380 px column ${JSON.stringify(room380)}; 340 px column ${JSON.stringify(room340)}`);
  check("a hover leaves 190 px or more of the reason line clear in the 380 px column", room380.words === "Approve and publish" && room380.solid >= 190, JSON.stringify(room380));
  check("…and 150 px or more in a 340 px one", room340.words === "Approve and publish" && room340.solid >= 150, JSON.stringify(room340));
  // The side by side opens a page whose top looks like the board's (no cover, waiting for approval), then
  // goes back to Expense reimbursement for the checks after it.
  const titled = (t) => page.waitForFunction((x) => document.querySelector(".web-note-title")?.textContent?.includes(x), t, { timeout: 20000 });
  await openFromInbox(page, "Acceptable use of AI tools");
  await titled("Acceptable use of AI tools");
  await row(page, "Call notes - Northwind renewal").hover();
  await frames(page);
  await page.screenshot({ path: join(SHOTS, "list-inbox-hover-open-1280-light.png") });
  c = await contrast(page, ".web-inbox-col");
  note("light", c);
  check("light: the Inbox beside a page, a selected and a hovered row, 4.5:1 and 3:1", c.out.length === 0, says(c));
  await openFromInbox(page, "Expense reimbursement");
  await titled("Expense reimbursement");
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

  // Every action still does what it did, from the words the hovered row shows. The checks after this
  // leave Call notes, Expense reimbursement and Call prep in the Inbox; Acceptable use of AI tools is
  // published last, once the phone has drawn its sheet over that page while it still waits.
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
  const tabsSay = (want) =>
    page.waitForFunction((w) => [...document.querySelectorAll('.web-inbox-col [role="tab"]')].map((t) => t.textContent.replace(/\s+/g, " ").trim()).join(" | ") === w, want, { timeout: 15000 });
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
  check("Change opens its menu inside the column", menuBox.inside && menuBox.items.at(-1) === "Leave it without a type", JSON.stringify(menuBox));
  await page.screenshot({ path: join(SHOTS, "list-inbox-change-menu-1280-light.png") });
  // On the desktop a row's menu is not modal, as before: Tab closes it and nothing is made inert (only a
  // phone's sheet keeps Tab).
  await page.keyboard.press("Tab");
  await changeMenu.waitFor({ state: "detached", timeout: 5000 });
  check("on the desktop, Tab still closes a row's menu and leaves the page as it was", (await page.locator("[inert]").count()) === 0);
  await row(page, "Competitor teardown - Vantor").hover();
  await row(page, "Competitor teardown - Vantor").getByRole("button", { name: /^Change the type/ }).click();
  await changeMenu.waitFor({ timeout: 5000 });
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
  const counted = `All ${ALL - 5} | To sort ${sort.total - 3} | To approve ${feed.counts.total - 2}`;
  await tabsSay(counted);
  check("…and the tabs' counts follow", true, counted);

  // ── Serenity at 1280: the page lists ─────────────────────────────────────
  await openAllNotes(page);
  await park(page);
  await frames(page);
  let lshape = await listRowShape(page);
  check("All notes: icon, name and time on one line, then one preview line, nothing else", quietRowsOk(lshape), JSON.stringify(lshape.find((s) => !(s.icon && s.name && s.time && s.preview && !s.foot && !s.avatar)) ?? lshape[0]));
  const head = col(page).locator(".web-list-head");
  check("…its whole name in the header", await head.locator("h2").evaluate((el) => el.textContent === "All notes" && el.scrollWidth <= el.clientWidth));
  check("…View and + are still there", (await head.getByRole("button", { name: "View", exact: true }).isVisible()) && (await head.getByRole("button", { name: "New page", exact: true }).isVisible()) && (await head.getByRole("button", { name: /^Sorted by/ }).isVisible()));
  /** Open the list's `n`th page and wait until its row is the marked one. */
  const openListRow = async (pg, n) => {
    const name = await text(col(pg).locator(".web-list-item .web-list-name").nth(n));
    await col(pg).locator(".web-list-item").nth(n).click();
    await pg.waitForURL(/\/n\//, { timeout: 15000 });
    await pg.waitForFunction((x) => document.querySelector(".web-list-col .web-list-item.is-selected .web-list-name")?.textContent === x, name, { timeout: 15000 });
  };
  await openListRow(page, 1);
  await park(page);
  await frames(page);
  const lsel = await col(page).locator(".web-list-item.is-selected").evaluate((el) => ({ fill: getComputedStyle(el).backgroundColor, edge: getComputedStyle(el).borderLeftWidth, current: el.getAttribute("aria-current") }));
  check("…the open page's row: a soft fill and the ink edge", lsel.current === "true" && lsel.fill !== "rgba(0, 0, 0, 0)" && lsel.edge === "2px", JSON.stringify(lsel));
  // The toasts the Inbox's actions left ("Filed …", "Snoozed …") are dismissed first: this picture is the list's.
  // They slide in and out, so each one's Dismiss is pressed from the page until none is left.
  await page.waitForFunction(
    () => {
      for (const b of document.querySelectorAll(".toast-close")) b.click();
      return document.querySelectorAll(".toast").length === 0;
    },
    null,
    { timeout: 10000, polling: 200 },
  );
  await col(page).locator(".web-list-item").nth(3).hover();
  await frames(page);
  await page.screenshot({ path: join(SHOTS, "list-allnotes-1280-light.png") });
  c = await contrast(page, ".web-list-col");
  note("light", c);
  check("light: All notes with a selected and a hovered row, 4.5:1 and 3:1", c.out.length === 0 && c.icons > 10, says(c));
  await park(page);

  // What View switches on still shows (in Policies, whose pages carry tags, states, owners and properties).
  await openPolicies(page);
  const viewMenu = () => col(page).locator(".web-list-viewmenu");
  const pick = async (role, name) => {
    if (!(await viewMenu().isVisible())) await head.getByRole("button", { name: "View", exact: true }).click();
    await viewMenu().getByRole(role, { name, exact: true }).click();
  };
  const closeView = async () => {
    await page.keyboard.press("Escape");
    await viewMenu().waitFor({ state: "detached", timeout: 5000 });
  };
  const sw = (name) => viewMenu().getByRole("menuitemcheckbox", { name, exact: true });
  await head.getByRole("button", { name: "View", exact: true }).click();
  check("View starts on Preview text alone", (await sw("Preview text").getAttribute("aria-checked")) === "true" && (await sw("Tags").getAttribute("aria-checked")) === "false" && (await sw("Status").getAttribute("aria-checked")) === "false" && (await sw("Owner").getAttribute("aria-checked")) === "false");
  await pick("menuitemcheckbox", "Tags");
  await pick("menuitemcheckbox", "Status");
  await pick("menuitemcheckbox", "Owner");
  // The menu offers page properties once the rows are read again with theirs.
  const propKey = viewMenu().locator('[role="menuitemcheckbox"][aria-label^="Property "]').first();
  await propKey.waitFor({ timeout: 15000 });
  const propName = (await propKey.getAttribute("aria-label")).replace(/^Property /, "");
  await propKey.click();
  await closeView();
  await page.waitForFunction(() => ["web-list-tag.is-prop", "web-list-pill", "web-list-tag:not(.is-prop)"].every((c) => document.querySelector(`.web-list-col .${c}`)), null, { timeout: 15000 });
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
  await viewMenu().locator(`[aria-label="Property ${propName}"]`).click();
  await closeView();
  await page.waitForFunction(() => !document.querySelector(".web-list-col .web-list-foot"), null, { timeout: 10000 });
  check("switched off again, the rows are quiet again", quietRowsOk(await listRowShape(page)));

  // A type, a filter, My notes and the knowledge base list are quiet too.
  await openPolicies(page);
  lshape = await listRowShape(page);
  check("a type's list (Policies) is quiet, under its own name, its verified pages keep the blue shield", quietRowsOk(lshape) && (await text(col(page).locator("h2"))) === "Policies" && (await col(page).locator(".web-list-shield").count()) > 0, JSON.stringify(lshape[0]));
  await page.screenshot({ path: join(SHOTS, "list-type-1280-light.png") });
  await expand(page, "Filters");
  await openList(page, () => sideRow(page, "HR policies to review").click(), /[?&]filterId=/);
  check("a filter's list is quiet, under its own name", quietRowsOk(await listRowShape(page)) && (await text(col(page).locator("h2"))) === "HR policies to review");
  await openList(page, () => sideRow(page, "My notes").click(), /[?&]folderId=/);
  check("My notes is quiet, under its own name", quietRowsOk(await listRowShape(page)) && (await text(col(page).locator("h2"))) === "My notes");
  await openKbList(page);
  check("the knowledge base list is quiet, in its sections, under its own name", quietRowsOk(await listRowShape(page)) && (await text(col(page).locator("h2"))) === "Knowledge base");
  await page.screenshot({ path: join(SHOTS, "list-kb-1280-light.png") });
  c = await contrast(page, ".web-list-col");
  note("light", c);
  check("…and reads: 4.5:1 and 3:1", c.out.length === 0, says(c));

  // ── Dark ──────────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await setTheme(page, "dark");
  await openAllNotes(page);
  await openListRow(page, 1);
  await col(page).locator(".web-list-item").nth(3).hover();
  await frames(page);
  await page.screenshot({ path: join(SHOTS, "list-allnotes-1280-dark.png") });
  c = await contrast(page, ".web-list-col");
  note("dark", c);
  check("dark: All notes, 4.5:1 and 3:1", c.out.length === 0 && c.icons > 10, says(c));
  // What View switches on reads in dark too, and the knowledge base list's section headings.
  await openPolicies(page);
  for (const f of ["Tags", "Status", "Owner"]) await pick("menuitemcheckbox", f);
  await closeView();
  await page.waitForFunction(() => document.querySelector(".web-list-col .web-list-pill") && document.querySelector(".web-list-col .web-list-foot"), null, { timeout: 10000 });
  await col(page).locator(".web-list-item").nth(1).hover();
  await frames(page);
  c = await contrast(page, ".web-list-col");
  note("dark", c);
  check("dark: tags, status and owner switched on read, 4.5:1 and 3:1", c.out.length === 0, says(c));
  await page.screenshot({ path: join(SHOTS, "list-view-on-1280-dark.png") });
  for (const f of ["Tags", "Status", "Owner"]) await pick("menuitemcheckbox", f);
  await closeView();
  await openKbList(page);
  await col(page).locator(".web-list-item").nth(1).hover();
  await frames(page);
  c = await contrast(page, ".web-list-col");
  note("dark", c);
  check("dark: the knowledge base list and its section headings, 4.5:1 and 3:1", c.out.length === 0, says(c));
  await openInbox(page);
  await openFromInbox(page, "Expense reimbursement");
  await row(page, "Call notes - Northwind renewal").hover();
  await frames(page);
  await page.screenshot({ path: join(SHOTS, "list-inbox-1280-dark.png") });
  c = await contrast(page, ".web-inbox-col");
  note("dark", c);
  check("dark: the Inbox with a selected and a hovered row, 4.5:1 and 3:1", c.out.length === 0, says(c));
  const darkEdge = await row(page, "Expense reimbursement").evaluate((el) => getComputedStyle(el).borderLeftColor);
  check("dark: the edge is the ink, light on the dark paper", (await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--text-primary").trim())) === "#f3f0ea" && /243, 240, 234/.test(darkEdge), darkEdge);
  await park(page);
  await frames(page);
  const darkLine = await underlinePainted(page, ".web-inbox-col");
  check("dark: the chosen tab's underline paints 2 px (read off the screenshot)", darkLine >= 1.85 && darkLine <= 2.3, `${darkLine} px`);

  // ── Clear glass (the column is paper; what is around it changes) ─────────
  await page.evaluate(() => localStorage.setItem("noam.glass", "100"));
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
    await inboxReady(page);
    await setTheme(page, mode);
    await openFromInbox(page, "Expense reimbursement");
    await row(page, "Call notes - Northwind renewal").hover();
    await frames(page);
    c = await contrast(page, ".web-inbox-col");
    note(mode, c);
    check(`Clear glass, ${mode}: the Inbox with a selected and a hovered row is 4.5:1 and 3:1`, c.out.length === 0, says(c));
    await openAllNotes(page);
    await col(page).locator(".web-list-item").nth(2).hover();
    await frames(page);
    c = await contrast(page, ".web-list-col");
    note(mode, c);
    check(`Clear glass, ${mode}: All notes is 4.5:1 and 3:1`, c.out.length === 0, says(c));
  }
  await page.evaluate(() => localStorage.removeItem("noam.glass"));
  await page.emulateMedia({ colorScheme: "light" });

  // ── 390 px with touch ─────────────────────────────────────────────────────
  /**
   * Layout containers left `inert` or `aria-hidden` (the page under an open Inbox sheet is meant to be
   * inert, nothing else ever is): checked after every way a phone menu or the sheet closes.
   */
  const leftovers = (p) =>
    p.evaluate(() => {
      const sheetOpen = !!document.querySelector(".web-inbox-col.is-sheet");
      const inert = [...document.querySelectorAll("[inert]")].filter((el) => !(sheetOpen && el.matches(".web-main")));
      const hidden = [...document.querySelectorAll("body > *, .web-workspace, .web-main, .web-sidebar, .web-inbox-col, .web-list-col")].filter((el) => el.getAttribute("aria-hidden") === "true");
      return [...inert, ...hidden].map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}${el.hasAttribute("inert") ? " inert" : " aria-hidden"}`);
    });
  /**
   * Every row menu (Change, Choose type, Snooze), opened from the last row that has it, is the row menu's
   * own sheet (RowMenu.tsx MenuSheetButton): inside the window with 44 px items, over a backdrop.
   * Review round 2: a tap on the dim over another row's main action closes only the menu and sends
   * nothing. Round 3: Tab and Shift+Tab walk its items round, and Escape gives focus back to its button.
   * Round 4: a tap on its rule or title chooses nothing and keeps focus in it; Tab from the body lands
   * inside; with a write pending (every item off) the menu itself holds focus; every way it closes
   * (Escape, the backdrop, a pick, a resize, the browser's back, Ctrl/⌘ K) leaves nothing inert; a
   * failed write's toast shows over the Inbox sheet and takes the tap; and what a person could also do:
   * a double tap on an item, two menus tapped at once, a wheel over the dim, the row filed elsewhere.
   */
  const phoneMenus = async (p, where, scope, inSheet, reopen) => {
    const kinds = [
      { label: "Change", rowsOf: scope.locator(".web-inbox-row", { hasText: "Looks like" }), button: /^Change the type/ },
      { label: "Choose type", rowsOf: scope.locator(".web-inbox-row", { hasText: "No type yet" }), button: /^Choose a type/ },
      { label: "Snooze", rowsOf: scope.locator(".web-inbox-row", { has: p.locator("[data-strip='check']") }), button: /^Snooze / },
    ];
    const menu = p.getByRole("menu");
    const writes = [];
    // Any write but the open page's own read tracking (a view is recorded on its own clock).
    const onRequest = (r) => r.method() !== "GET" && /\/api\//.test(r.url()) && !/\/(reads|view)$/.test(new URL(r.url()).pathname) && writes.push(`${r.method()} ${new URL(r.url()).pathname}`);
    p.on("request", onRequest);
    const openMenu = async (k, nth = -1) => {
      const n = await k.rowsOf.count();
      await k.rowsOf.nth(nth < 0 ? n + nth : nth).getByRole("button", { name: k.button }).tap();
      await menu.waitFor({ timeout: 5000 });
    };
    const stillOpen = async () => !inSheet || (await p.locator(".web-inbox-col.is-sheet").count()) === 1;
    const focusNow = () =>
      p.evaluate(() => {
        const a = document.activeElement;
        if (a?.getAttribute("role") === "menu") return "MENU";
        return a?.closest('[role="menu"]') && a.getAttribute("role")?.startsWith("menuitem") ? a.textContent.trim() : `OUTSIDE ${a?.getAttribute("aria-label") || a?.tagName}`;
      });
    const closedClean = async (label) => {
      const left = await leftovers(p);
      check(`phone ${where}: ${label}, and leaves nothing inert or hidden`, (await menu.count()) === 0 && left.length === 0, left.join(", ") || "none");
    };
    let menuTop = 844;
    const lists = async () => `${(await api(p, `/api/vaults/${vault.id}/to-sort`)).total}/${(await api(p, `/api/orgs/${org.id}/needs-review`)).counts.total}`;
    const centre = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    for (const k of kinds) {
      const n = await k.rowsOf.count();
      check(`phone ${where}: some row offers ${k.label}`, n > 0, String(n));
      // A double tap on the button opens one menu at most and chooses nothing in it (review round 5: the second
      // tap fell on the item the sheet had just slid under the finger, and filed the page).
      const dblButton = k.rowsOf.last().getByRole("button", { name: k.button });
      await dblButton.scrollIntoViewIfNeeded();
      const dblAt = await dblButton.evaluate(centre);
      const [dblBefore, dblLists] = [writes.length, await lists()];
      await p.touchscreen.tap(dblAt.x, dblAt.y);
      await p.touchscreen.tap(dblAt.x, dblAt.y);
      await frames(p);
      check(
        `phone ${where}: a double tap on ${k.label} sends nothing and leaves one menu at most`,
        writes.length === dblBefore && (await menu.count()) <= 1 && (await lists()) === dblLists,
        `${await menu.count()} menu; writes ${writes.slice(dblBefore).join(", ") || "none"}`,
      );
      if ((await menu.count()) === 1) {
        await p.keyboard.press("Escape");
        await menu.waitFor({ state: "detached", timeout: 5000 });
      }
      await openMenu(k);
      const m = await menu.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          left: Math.round(r.left),
          right: Math.round(r.right),
          backdrop: !!el.parentElement?.matches(".web-rowmenu-backdrop[aria-modal='true']"),
          title: el.querySelector(".web-rowmenu-title")?.textContent ?? "",
          items: [...el.querySelectorAll('[role="menuitem"]')].map((i) => Math.round(i.getBoundingClientRect().height)),
        };
      });
      menuTop = Math.min(menuTop, m.top);
      const inWindow = m.top >= 0 && m.bottom <= 844 && m.left >= 0 && m.right <= 390;
      check(`phone ${where}: the last row's ${k.label} menu is the row menu's sheet, inside the window over its backdrop, named by its page, every item 44 px or more`, inWindow && m.backdrop && m.title.length > 0 && m.items.length > 0 && m.items.every((h) => h >= 44), JSON.stringify(m));
      if (where === "light, the sheet" && k.label === "Choose type") {
        // For the picture only, never a check: the browser's tap highlight on the button under the menu fades first.
        await p.waitForTimeout(600);
        await p.screenshot({ path: join(SHOTS, "list-sheet-menu-390-light.png") });
      }
      // Tab and Shift+Tab walk its items round past either end, and nothing is sent (review round 3).
      const kbBefore = writes.length;
      const names = (await menu.locator('[role^="menuitem"]:not(:disabled)').allInnerTexts()).map((t) => t.trim());
      const steps = names.length + 2;
      const walk = [await focusNow()];
      for (let i = 0; i < steps; i++) {
        await p.keyboard.press("Tab");
        walk.push(await focusNow());
      }
      for (let i = 0; i < steps; i++) {
        await p.keyboard.press("Shift+Tab");
        walk.push(await focusNow());
      }
      const want = [0, ...Array.from({ length: steps }, (_, i) => i + 1), ...Array.from({ length: steps }, (_, i) => steps - i - 1)].map((i) => names[((i % names.length) + names.length) % names.length]);
      check(
        `phone ${where}: in the ${k.label} menu, Tab and Shift+Tab ${steps} times each walk its items round, and nothing is sent`,
        walk.join("|") === want.join("|") && writes.length === kbBefore,
        `walk ${walk.join(" > ")}; writes ${writes.slice(kbBefore).join(", ") || "none"}`,
      );
      // A tap on its rule (its title where it has none) chooses nothing and keeps focus in it (review
      // round 4: a tap centred on the rule chose "Leave it without a type", and focus fell to the body).
      const blank = await menu.evaluate((el) => {
        const sep = el.querySelector('[role="separator"]');
        const box = (sep ?? el.querySelector(".web-rowmenu-title")).getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2, what: sep ? "rule" : "title" };
      });
      const tapBefore = writes.length;
      await p.touchscreen.tap(blank.x, blank.y);
      await frames(p);
      const afterBlank = await focusNow();
      check(`phone ${where}: a tap on the ${k.label} menu's ${blank.what} chooses nothing, and focus stays in it`, writes.length === tapBefore && (await menu.count()) === 1 && !afterBlank.startsWith("OUTSIDE"), `${afterBlank}; writes ${writes.slice(tapBefore).join(", ") || "none"}`);
      await p.evaluate(() => document.activeElement?.blur());
      await p.keyboard.press("Tab");
      const fromBody = await focusNow();
      await p.evaluate(() => document.activeElement?.blur());
      await p.keyboard.press("Shift+Tab");
      const fromBodyBack = await focusNow();
      check(`phone ${where}: …with focus on the body, Tab lands on its first item and Shift+Tab on its last`, fromBody === names[0] && fromBodyBack === names.at(-1), `${fromBody} / ${fromBodyBack}`);
      await p.evaluate(() => document.activeElement?.blur());
      await p.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      const backOn = await p.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
      check(`phone ${where}: …Escape from the body closes the menu alone, sends nothing and gives focus back to its button`, (await stillOpen()) && writes.length === tapBefore && k.button.test(backOn), backOn);
      await closedClean(`Escape closes the ${k.label} menu`);
      // A tap on the dim, right where another row's main action is drawn under it.
      await openMenu(k);
      const target = await scope.locator(".web-inbox-row").evaluateAll((els, menuTop) => {
        for (const r of els) {
          for (const b of r.querySelectorAll(".web-inbox-btn.is-main")) {
            const box = b.getBoundingClientRect();
            if (box.height > 0 && box.top > 60 && box.bottom < menuTop - 4) return { x: box.left + box.width / 2, y: box.top + box.height / 2, label: b.textContent.trim(), row: r.querySelector(".web-inbox-name")?.textContent };
          }
        }
        return null;
      }, m.top);
      check(`phone ${where}: another row's main action lies under the dim`, !!target, JSON.stringify(target));
      const [before, url] = [writes.length, p.url()];
      const listsBefore = await lists();
      await p.touchscreen.tap(target.x, target.y);
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await frames(p);
      check(
        `phone ${where}: a tap on the dim over "${target.label}" (${target.row}) closes the menu and does nothing else`,
        writes.length === before && (await lists()) === listsBefore && p.url() === url && (await p.locator("[data-strip='confirm']").count()) === 0 && (await stillOpen()),
        `writes ${writes.slice(before).join(", ") || "none"}; lists ${listsBefore}`,
      );
      await closedClean(`a tap on the dim closes the ${k.label} menu`);
    }
    if (inSheet) {
      await openMenu(kinds[0]);
      await p.touchscreen.tap(195, 100);
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await frames(p);
      check(`phone ${where}: a tap on the dimmed page above closes the menu and leaves the Inbox sheet open`, await stillOpen());
      await closedClean("the tap on the dimmed page");
    }

    // While a write is pending every item is off: the menu itself takes focus and Tab keeps it there (review
    // round 4: focus had nowhere to go). The write is held, then answered 503, so nothing changes.
    const holdOnce = async (pattern) => {
      let release;
      // A write that never comes fails the run in 10 s rather than leave it waiting.
      const held = Promise.race([new Promise((r) => (release = r)), new Promise((_, no) => setTimeout(() => no(new Error(`no write to ${pattern} within 10 s`)), 10000))]);
      await p.route(pattern, (route) => release(route));
      return { held, done: () => p.unroute(pattern) };
    };
    const fileHold = await holdOnce("**/api/notes/*/property");
    await kinds[0].rowsOf.first().getByRole("button", { name: "File it" }).tap();
    const fileRoute = await fileHold.held;
    await openMenu(kinds[1]);
    const offMenu = await menu.evaluate((el) => ({ items: el.querySelectorAll('[role="menuitem"]').length, on: el.querySelectorAll('[role="menuitem"]:not(:disabled)').length, focused: document.activeElement === el }));
    await p.keyboard.press("Tab");
    const offTab = await focusNow();
    await p.keyboard.press("Shift+Tab");
    const offShift = await focusNow();
    check(`phone ${where}: with a write pending every item is off, the menu itself takes focus, and Tab and Shift+Tab keep it there`, offMenu.items > 0 && offMenu.on === 0 && offMenu.focused && offTab === "MENU" && offShift === "MENU", `${JSON.stringify(offMenu)} ${offTab} ${offShift}`);
    await p.keyboard.press("Escape");
    await menu.waitFor({ state: "detached", timeout: 5000 });
    await closedClean("Escape closes the menu of off items");
    // The held write fails: its toast shows over the Inbox and takes the tap (review round 4: the sheet,
    // above the toasts' layer, hid it, and a tap on its Dismiss went to a row).
    await fileRoute.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
    await fileHold.done();
    await p.locator(".toast").first().waitFor({ timeout: 5000 });
    const toastHit = await p.evaluate(() => {
      const b = document.querySelector(".toast .toast-close");
      const r = b.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { hit: !!top && (b === top || b.contains(top)), at: Math.round(r.top), sheetTop: Math.round(document.querySelector(".web-inbox-col.is-sheet")?.getBoundingClientRect().top ?? -1) };
    });
    check(`phone ${where}: the failed write's toast is on top, its Dismiss the element under its own centre`, toastHit.hit, JSON.stringify(toastHit));
    const dismissAt = writes.length;
    await p.locator(".toast .toast-close").first().tap();
    await p.locator(".toast").first().waitFor({ state: "detached", timeout: 5000 });
    check(`phone ${where}: …a tap on Dismiss closes the toast and nothing else`, writes.length === dismissAt && (await stillOpen()));

    // A pick closes the menu (its write held, then failed); a quick second tap at the same place, where the
    // closed menu was, reaches nothing under it. The pick waits out the sheet's first moment, as a person does
    // (SHEET_TAP_GRACE_MS, 350 ms).
    const snoozeHold = await holdOnce("**/api/notes/*/review");
    await openMenu(kinds[2]);
    await p.waitForTimeout(450);
    const pickAt = await menu.locator('[role="menuitem"]').first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const pickBefore = writes.length;
    await p.touchscreen.tap(pickAt.x, pickAt.y);
    await p.touchscreen.tap(pickAt.x, pickAt.y);
    const snoozeRoute = await snoozeHold.held;
    await frames(p);
    check(
      `phone ${where}: a double tap on "Snooze 7 days" sends that one snooze and nothing else, and opens nothing`,
      writes.length === pickBefore + 1 && /\/review$/.test(writes.at(-1)) && (await menu.count()) === 0 && (await p.locator("[data-strip='confirm']").count()) === 0,
      writes.slice(pickBefore).join(", "),
    );
    await closedClean("a pick closes the menu");
    await snoozeRoute.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
    await snoozeHold.done();
    await p.locator(".toast").first().waitFor({ timeout: 5000 });
    await p.locator(".toast .toast-close").first().tap();
    await p.locator(".toast").first().waitFor({ state: "detached", timeout: 5000 });

    // Two menus tapped one right after the other (the second above where the first one's sheet comes up):
    // the second tap lands on the first one's backdrop.
    // Both from the menu buttons in view (the list's scroller clips the rest), the second above where the
    // first menu comes up.
    await scope.locator(".web-list").first().evaluate((el) => el.scrollTo(0, 0));
    const inView = await scope.locator(".web-inbox-btn[aria-haspopup='menu']").evaluateAll((els) =>
      els
        .map((el) => {
          const r = el.getBoundingClientRect();
          const list = el.closest(".web-list").getBoundingClientRect();
          return r.height > 0 && r.top >= list.top && r.bottom <= list.bottom ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
        })
        .filter(Boolean),
    );
    const b = inView.find((t) => t.y < menuTop - 30) ?? null;
    const a = [...inView].reverse().find((t) => t !== b) ?? null;
    check(`phone ${where}: two menu buttons are in view, one above where the first menu comes up`, !!a && !!b, JSON.stringify({ a, b, menuTop }));
    const twoBefore = writes.length;
    await p.touchscreen.tap(a.x, a.y);
    await p.touchscreen.tap(b.x, b.y);
    await frames(p);
    check(`phone ${where}: two menus tapped at once open one at most, and send nothing`, (await menu.count()) <= 1 && writes.length === twoBefore && (await stillOpen()), String(await menu.count()));
    if ((await menu.count()) === 1) {
      await p.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
    }
    await closedClean("Escape, after two menus tapped at once, closes what opened");
    // …and with the second button where the first menu comes up: its tap lands on an item the sheet has just
    // slid there, which takes no tap so soon (review round 5: this wrote a type).
    const under = inView.find((t) => t !== b && t.y > menuTop + 30) ?? null;
    check(`phone ${where}: a menu button is in view where the first menu comes up`, !!under, JSON.stringify({ under, menuTop }));
    const underBefore = writes.length;
    await p.touchscreen.tap(b.x, b.y);
    await p.touchscreen.tap(under.x, under.y);
    await frames(p);
    check(`phone ${where}: a quick tap on another button under the new menu chooses nothing`, writes.length === underBefore && (await menu.count()) <= 1, `${await menu.count()} menu; writes ${writes.slice(underBefore).join(", ") || "none"}`);
    if ((await menu.count()) === 1) {
      await p.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
    }
    // Once the sheet has been up a moment a tap on an item does choose it, and the keyboard never waits:
    // Enter or Space on the button, then Enter at once on its first item. Each write is held, then answered
    // 503, so nothing changes.
    const pickOnce = async (label, choose) => {
      const hold = await holdOnce("**/api/notes/*/property");
      const before = writes.length;
      await choose();
      const route = await hold.held;
      check(`phone ${where}: ${label} sends that one write`, writes.length === before + 1 && /\/property$/.test(writes.at(-1)) && (await menu.count()) === 0, writes.slice(before).join(", "));
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
      await hold.done();
      await p.locator(".toast").first().waitFor({ timeout: 5000 });
      await p.locator(".toast .toast-close").first().tap();
      await p.locator(".toast").first().waitFor({ state: "detached", timeout: 5000 });
    };
    const chooser = () => kinds[1].rowsOf.last().getByRole("button", { name: kinds[1].button });
    await pickOnce("a tap on an item once the sheet has been up a moment", async () => {
      await openMenu(kinds[1]);
      // The guard is a time (SHEET_TAP_GRACE_MS, 350 ms): this wait is the pause a person makes before choosing.
      await p.waitForTimeout(450);
      await menu.locator('[role="menuitem"]').first().tap();
    });
    for (const key of ["Enter", "Space"]) {
      await pickOnce(`${key} on the button, then Enter at once on its first item,`, async () => {
        await chooser().focus();
        await p.keyboard.press(key);
        await menu.waitFor({ timeout: 5000 });
        await p.keyboard.press("Enter");
      });
    }

    // A wheel over the dim does not scroll the list behind it.
    await openMenu(kinds[1]);
    const scrollOf = () => p.evaluate(() => document.querySelector(".web-inbox-col .web-list")?.scrollTop ?? -1);
    const scrollBefore = await scrollOf();
    await p.mouse.move(195, 150);
    await p.mouse.wheel(0, 600);
    await frames(p);
    check(`phone ${where}: a wheel over the dim leaves the list behind it where it was`, (await scrollOf()) === scrollBefore && (await menu.count()) === 1, `${scrollBefore} → ${await scrollOf()}`);
    await p.keyboard.press("Escape");
    await menu.waitFor({ state: "detached", timeout: 5000 });

    // Ctrl/⌘ K with a menu open: the menu closes and Search opens on top with the keyboard, as it does over
    // the sidebar's sheet (review round 4: Search opened behind the menu, without focus).
    await openMenu(kinds[0]);
    await p.keyboard.press("Control+k");
    await p.locator(".web-quick").waitFor({ timeout: 5000 });
    const inQuick = () => p.evaluate(() => !!document.activeElement?.closest(".web-quick"));
    const quickFocused = await inQuick();
    await p.keyboard.press("Tab");
    const quickKept = await inQuick();
    check(`phone ${where}: Ctrl+K with a menu open closes it and opens Search on top, which keeps the keyboard`, (await menu.count()) === 0 && quickFocused && quickKept);
    await p.keyboard.press("Escape");
    await p.locator(".web-quick").waitFor({ state: "detached", timeout: 5000 });
    await closedClean("Escape then closes Search");
    if (inSheet) await reopen();

    // A resize across the 700 px line closes the menu; coming back opens nothing.
    await openMenu(kinds[1]);
    await p.setViewportSize({ width: 820, height: 844 });
    await menu.waitFor({ state: "detached", timeout: 5000 });
    await closedClean("widening the window past 700 px closes the menu");
    await p.setViewportSize({ width: 390, height: 844 });
    await frames(p);
    await closedClean("narrowing it again opens nothing");
    if (inSheet) {
      await reopen();
      // The browser's back with a menu open: whatever the page becomes, nothing is left inert.
      await openMenu(kinds[1]);
      const backFrom = p.url();
      await p.goBack();
      await p.waitForURL((u) => u.href !== backFrom, { timeout: 15000 });
      // Nothing pressed or tapped first (review round 5: an Escape here hid that Back left the menu open).
      const backClosed = await menu.waitFor({ state: "detached", timeout: 5000 }).then(
        () => true,
        () => false,
      );
      check(`phone ${where}: the browser's back alone closes a menu that is open`, backClosed, `${await menu.count()} menu after Back`);
      await closedClean("the browser's back with a menu open");
      await p.goForward();
      await p.waitForURL(backFrom, { timeout: 15000 });
      await reopen();
      // The row filed elsewhere while its menu is open. The web Inbox reads its lists on /review and after its
      // own actions, not on another session's change, so the row and its menu stay; the menu still closes as
      // any does. The type is put back after.
      const sortItems = (await api(p, `/api/vaults/${vault.id}/to-sort`)).items;
      // Not "Call prep - Halden Foods", which a later check opens from the sheet.
      const filedRow = kinds[1].rowsOf.filter({ hasNotText: "Call prep - Halden Foods" }).last();
      const lastName = await text(filedRow.locator(".web-inbox-name"));
      const lastDoc = sortItems.find((it) => stemOf(it.relPath) === lastName)?.docId;
      await filedRow.getByRole("button", { name: kinds[1].button }).tap();
      await menu.waitFor({ timeout: 5000 });
      const setType = (value) =>
        p.evaluate(
          ({ id, value }) => fetch(`/api/notes/${id}/property`, { method: "PUT", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "type", value }) }).then((r) => r.status),
          { id: lastDoc, value },
        );
      check(`phone ${where}: the last "No type yet" row is filed elsewhere while its menu is open (${lastName})`, !!lastDoc && (await setType("doc")) === 200, String(lastDoc));
      await p.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await closedClean("…its menu then closes as any does");
      check(`phone ${where}: …its type is put back`, (await setType(null)) === 200);
      // A route change while a menu is open takes the Inbox away, and its menu with it: nothing is left inert,
      // and the keyboard is not stuck. (A link elsewhere, or the app moving on by itself.)
      await openMenu(kinds[0]);
      const onPage = p.url();
      await p.evaluate(() => {
        history.pushState({}, "", "/v/demo-vault/settings/me");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await p.locator(".web-inbox-col").waitFor({ state: "detached", timeout: 10000 });
      await menu.waitFor({ state: "detached", timeout: 5000 });
      await closedClean("a route change with a menu open takes the menu with the Inbox");
      await p.keyboard.press("Tab");
      check(`phone ${where}: …and Tab moves on in the page it shows`, await p.evaluate(() => document.activeElement !== document.body));
      await p.goBack();
      await p.waitForURL(onPage, { timeout: 15000 });
      await reopen();
    }
    p.off("request", onRequest);
  };
  for (const mode of ["light", "dark"]) {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: mode, hasTouch: true, isMobile: true, storageState: await context.storageState() });
    const p = watch(await phone.newPage(), `phone-${mode}`);
    await p.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
    await inboxReady(p);
    await setTheme(p, mode);
    await frames(p);
    const full = await inbox(p).evaluate((el) => Math.round(el.getBoundingClientRect().width));
    check(`phone ${mode}: on /review the Inbox fills the screen`, full === 390 && !(await p.locator(".web-inbox-main").isVisible()) && (await p.locator(".web-inbox-col.is-sheet").count()) === 0, String(full));
    check(`phone ${mode}: on touch every row shows its actions`, (await shownStrips(p)) === (await rows(p).count()));
    const reviewLine = await underlinePainted(p, ".web-inbox-col");
    check(`phone ${mode}: the chosen tab's underline paints 2 px (read off the screenshot)`, reviewLine >= 1.85 && reviewLine <= 2.3, `${reviewLine} px`);
    const small = await smallTargets(p, ".web-inbox-col");
    check(`phone ${mode}: every target in the Inbox is 40 px or more`, small.length === 0, small.join(" | "));
    check(`phone ${mode}: nothing scrolls sideways`, await noOverflowX(p));
    await p.screenshot({ path: join(SHOTS, `list-inbox-390-${mode}.png`) });
    c = await contrast(p, ".web-inbox-col");
    note(mode, c);
    check(`phone ${mode}: the Inbox is 4.5:1 and 3:1`, c.out.length === 0, says(c));
    await phoneMenus(p, `${mode}, /review`, inbox(p), false);
    await p.evaluate(() => document.querySelector(".web-inbox-col .web-list")?.scrollTo(0, 0));

    // A pick opens the page; the Inbox steps behind it. The board's page has no cover, so this one hasn't.
    const BOARD_LIKE = "Acceptable use of AI tools";
    await row(p, BOARD_LIKE).locator(".web-inbox-open").tap();
    await p.waitForURL(/\/n\//, { timeout: 15000 });
    await p.waitForFunction((t) => document.querySelector(".web-note-title")?.textContent?.includes(t), BOARD_LIKE, { timeout: 20000 });
    check(`phone ${mode}: a page picked from it covers the Inbox`, !(await inbox(p).isVisible()));
    // Over the open page, the sidebar's Inbox is the peek sheet.
    const openSheet = async () => {
      await openSidebar(p);
      await sideRow(p, "Inbox").tap();
      await p.locator(".web-inbox-col.is-sheet").waitFor({ timeout: 5000 });
      await p.waitForFunction(() => document.activeElement?.getAttribute("aria-selected") === "true", null, { timeout: 5000 });
    };
    const sheetGone = () => p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
    const pageUrl = p.url();
    await openSheet();
    const sheet = await p.locator(".web-inbox-col.is-sheet").evaluate((el) => {
      const r = el.getBoundingClientRect();
      const title = document.querySelector(".web-note-title")?.getBoundingClientRect();
      const byline = document.querySelector(".web-verify-byline")?.getBoundingClientRect() ?? null;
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
        titleAbove: !!title && title.bottom <= r.top,
        bylineAbove: !byline || byline.bottom <= r.top,
      };
    });
    check(`phone ${mode}: over an open page the sidebar's Inbox is a bottom sheet, the board's 72% of the screen`, sheet.role === "dialog" && sheet.modal === "true" && sheet.position === "fixed" && sheet.bottom === 844 && sheet.width === 390 && sheet.top >= 230 && sheet.top <= 242, JSON.stringify(sheet));
    check(`phone ${mode}: …the page stays in place above it, its name and byline in view, dimmed and out of reach`, p.url() === pageUrl && sheet.inert && sheet.scrim && sheet.titleAbove && sheet.bylineAbove, JSON.stringify(sheet));
    check(`phone ${mode}: …focus starts on its chosen tab`, sheet.focusIn);
    const sheetSmall = await smallTargets(p, ".web-inbox-col.is-sheet");
    check(`phone ${mode}: …every target in the sheet is 40 px or more`, sheetSmall.length === 0, sheetSmall.join(" | "));
    // Where the board draws them, measured off its pixels (review round 2): the handle's bar 38 × 5, 8 px
    // under the sheet's edge; the tabs' first word 32 px in and 18 px between a count and the next tab, the
    // underline under the chosen one's words only; the first row 5 px further under the tabs than on the
    // desktop; the open page's row a fill 8 px in from either side, rounded, with no ink edge, its words 18 px in.
    const fit = await p.locator(".web-inbox-col.is-sheet").evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const bar = el.querySelector(".web-inbox-handle > span").getBoundingClientRect();
      const words = (node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect();
      };
      const tabEls = [...el.querySelectorAll('[role="tab"]')];
      const tabs = tabEls.map(words);
      const chosen = tabEls.findIndex((t) => t.getAttribute("aria-selected") === "true");
      const chosenBox = tabEls[chosen].getBoundingClientRect();
      const sel = el.querySelector(".web-inbox-row.is-selected");
      const sr = sel?.getBoundingClientRect();
      const cs = sel && getComputedStyle(sel);
      return {
        bar: `${Math.round(bar.width)}x${Math.round(bar.height)} at ${Math.round(bar.top - top)}`,
        firstTab: Math.round(tabs[0].left),
        gaps: tabs.slice(1).map((t, i) => Math.round(t.left - tabs[i].right)),
        // The underline's width, drawn as the tab's background, against its words'.
        underline: `${Math.round(chosenBox.width - 8)} under ${Math.round(tabs[chosen].width)}`,
        underlineSize: getComputedStyle(tabEls[chosen]).backgroundSize,
        firstRow: Math.round(el.querySelector(".web-inbox-row").getBoundingClientRect().top - el.querySelector(".web-inbox-tabs").getBoundingClientRect().bottom),
        row: sel ? { left: Math.round(sr.left), right: Math.round(390 - sr.right), radius: cs.borderTopLeftRadius, edge: cs.borderLeftColor === "rgba(0, 0, 0, 0)" ? "none" : cs.borderLeftColor, words: Math.round(words(sel.querySelector(".web-inbox-name")).left) } : null,
        others: [...el.querySelectorAll(".web-inbox-row:not(.is-selected) .web-inbox-name")].slice(0, 3).map((n) => Math.round(words(n).left)),
      };
    });
    check(
      `phone ${mode}: …its handle, tabs and open row sit where the board draws them`,
      fit.bar === "38x5 at 8" && Math.abs(fit.firstTab - 32) <= 1 && fit.gaps.every((g) => Math.abs(g - 18) <= 1) && /calc\(100% - 8px\) 2px/.test(fit.underlineSize) && Math.abs(Number(fit.underline.split(" under ")[0]) - Number(fit.underline.split(" under ")[1])) <= 1 && fit.firstRow === 5 && fit.row?.left === 8 && fit.row.right === 8 && fit.row.radius === "10px" && fit.row.edge === "none" && fit.row.words === 18 && fit.others.every((x) => x === 18),
      JSON.stringify(fit),
    );
    const sheetLine = await underlinePainted(p, ".web-inbox-col.is-sheet");
    check(`phone ${mode}: …and the chosen tab's underline paints 2 px (read off the screenshot)`, sheetLine >= 1.85 && sheetLine <= 2.3, `${sheetLine} px`);
    await p.screenshot({ path: join(SHOTS, `list-sheet-390-${mode}.png`) });
    c = await contrast(p, ".web-inbox-col.is-sheet");
    note(mode, c);
    check(`phone ${mode}: the sheet is 4.5:1 and 3:1, its handle measured`, c.out.length === 0 && c.handle !== null && Number(c.handle) >= 3, says(c));
    // Its row menus stay in the window too, and Escape in one closes the menu, not the sheet.
    const reopenSheet = async () => {
      if ((await p.locator(".web-inbox-col.is-sheet").count()) === 0) await openSheet();
    };
    await phoneMenus(p, `${mode}, the sheet`, p.locator(".web-inbox-col.is-sheet"), true, reopenSheet);
    check(`phone ${mode}: …and the sheet is still open after them`, (await p.locator(".web-inbox-col.is-sheet").count()) === 1);
    // Ctrl/⌘ K over the Inbox sheet itself: the sheet gives way, as the sidebar's does, and Search keeps the
    // keyboard (review round 4: the sheet's Tab trap would pull focus back out of Search).
    await p.keyboard.press("Control+k");
    await p.locator(".web-quick").waitFor({ timeout: 5000 });
    const overSheet = { gone: (await p.locator(".web-inbox-col.is-sheet").count()) === 0, focus: await p.evaluate(() => !!document.activeElement?.closest(".web-quick")) };
    await p.keyboard.press("Tab");
    overSheet.kept = await p.evaluate(() => !!document.activeElement?.closest(".web-quick"));
    check(`phone ${mode}: Ctrl+K over the Inbox sheet closes it and opens Search, which keeps the keyboard`, overSheet.gone && overSheet.focus && overSheet.kept, JSON.stringify(overSheet));
    await p.keyboard.press("Escape");
    await p.locator(".web-quick").waitFor({ state: "detached", timeout: 5000 });
    const afterQuick = await leftovers(p);
    check(`phone ${mode}: …Escape closes Search and leaves nothing inert or hidden`, afterQuick.length === 0 && p.url() === pageUrl, afterQuick.join(", ") || "none");
    await reopenSheet();
    // Focus stays in the sheet both ways round, and Escape closes it wherever focus is.
    const inSheet = () => p.evaluate(() => !!document.activeElement?.closest(".web-inbox-col.is-sheet"));
    await p.locator('.web-inbox-col.is-sheet [role="tab"][aria-selected="true"]').focus();
    const back = [];
    for (let i = 0; i < 3; i++) {
      await p.keyboard.press("Shift+Tab");
      back.push(await inSheet());
    }
    const stops = await p.locator(".web-inbox-col.is-sheet").evaluate((el) => [...el.querySelectorAll("button, [href], [tabindex]")].filter((b) => b.tabIndex >= 0 && b.getClientRects().length > 0).length);
    const ahead = [];
    for (let i = 0; i < stops + 2; i++) {
      await p.keyboard.press("Tab");
      ahead.push(await inSheet());
    }
    check(`phone ${mode}: Shift+Tab and Tab go round inside the sheet`, back.every(Boolean) && ahead.every(Boolean), `back ${back.join(",")}; ahead over ${stops} stops ${ahead.every(Boolean)}`);
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press("Escape");
    await sheetGone();
    check(`phone ${mode}: Escape closes it even with focus nowhere, focus back on the top bar`, p.url() === pageUrl && !(await p.evaluate(() => document.querySelector(".web-main")?.inert)) && (await p.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Open sidebar");
    await openSheet();
    await p.keyboard.press("Escape");
    await sheetGone();
    check(`phone ${mode}: Escape from its tab puts it away, the page as it was`, p.url() === pageUrl && (await leftovers(p)).length === 0, (await leftovers(p)).join(", ") || "Escape from its tab: nothing left inert or hidden");
    await openSheet();
    await p.locator(".web-inbox-scrim").tap({ position: { x: 195, y: 40 } });
    await sheetGone();
    check(`phone ${mode}: a tap on the page behind puts it away`, p.url() === pageUrl && (await leftovers(p)).length === 0, (await leftovers(p)).join(", ") || "a tap on the page: nothing left inert or hidden");
    await openSheet();
    await p.locator(".web-inbox-handle").tap();
    await sheetGone();
    check(`phone ${mode}: so does its handle`, p.url() === pageUrl && (await leftovers(p)).length === 0, (await leftovers(p)).join(", ") || "its handle: nothing left inert or hidden");
    await openSheet();
    await row(p, "Call prep - Halden Foods").locator(".web-inbox-open").tap();
    await p.waitForURL((u) => u.href !== pageUrl, { timeout: 15000 });
    await sheetGone();
    await p.waitForFunction(() => document.querySelector(".web-note-title")?.textContent?.includes("Call prep - Halden Foods"), null, { timeout: 20000 });
    check(`phone ${mode}: picking a row closes the sheet and shows that page`, !(await inbox(p).isVisible()) && !(await p.evaluate(() => document.querySelector(".web-main")?.inert)));
    check(`phone ${mode}: nothing scrolls sideways with a page open`, await noOverflowX(p));

    // A page list at 390.
    await openSidebar(p);
    await openList(p, () => sideRow(p, "All notes").tap(), ALL_NOTES);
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
    await openSidebar(p);
    await openKbList(p, true);
    check(`phone ${mode}: the knowledge base list keeps its whole name`, await col(p).locator("h2").evaluate((el) => el.textContent === "Knowledge base" && el.scrollWidth <= el.clientWidth));
    const kbSmall = await smallTargets(p, ".web-list-col");
    check(`phone ${mode}: …every target in it is 40 px or more, its section headings too`, kbSmall.length === 0, kbSmall.join(" | "));
    check(`phone ${mode}: …and it is quiet`, quietRowsOk(await listRowShape(p)) && (await noOverflowX(p)));
    await p.screenshot({ path: join(SHOTS, `list-kb-390-${mode}.png`) });
    await phone.close();
  }

  // Publish, last: the phone drew its sheet over this page while it still waited for approval.
  await openInbox(page);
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
  await tabsSay(`All ${ALL - 6} | To sort ${sort.total - 3} | To approve ${feed.counts.total - 3}`);
  check("…and the tabs' counts follow it", true);
  console.log(`connections at the end of the run, servers still up: ${await connections()}`);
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
  // What the servers said last, and what the open windows show, for a failure that does not explain itself.
  for (const s of servers) console.error(`--- server ${s.origin}, last lines:\n${s.log.split("\n").slice(-40).join("\n")}`);
  for (const ctx of browser?.contexts() ?? []) {
    for (const pg of ctx.pages()) {
      const at = pg.url();
      const inboxState = await pg.evaluate(() => document.querySelector(".web-inbox-col")?.innerText.slice(0, 400) ?? "(no Inbox)").catch(() => "(gone)");
      console.error(`--- window ${at}\n${inboxState}`);
      await pg.screenshot({ path: join(SHOTS, `failure-${Date.now()}.png`) }).catch(() => undefined);
    }
  }
  exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  await cleanup();
}
console.log(exitCode === 0 ? `ALL PASS: ${passes} checks (shots in ${SHOTS})` : `FAILED after ${passes} passing checks`);
process.exit(exitCode);
