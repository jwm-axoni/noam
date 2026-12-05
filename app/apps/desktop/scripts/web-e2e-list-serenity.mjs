// Browser proof for the quiet list column in the Serenity refresh (PR 3b, the
// desktop's: option 2 "Quiet column", wider than 700 px; the phone Inbox, option
// 3, is proved by web-e2e-inbox-phone-serenity.mjs. The picked boards and the
// parity list are in docs/design/serenity-refresh/).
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
//    prove that Graphite and Paper & Ink, and Serenity at 700 px and under,
//    are unchanged from main.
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
//    - the chosen tab's underline paints 2 px, read off the screenshot's
//      pixels (light and dark);
//    - the 700 px line: 701, 1024 and 1280 draw the quiet column, 700 and
//      699 the phone Inbox (700 is the app's phone width), nothing past the
//      right edge; resizing across it both ways with a page open, a row
//      hovered, a row's menu or a phone row's choices open leaves no stray
//      menu, no row open or showing its actions and nothing inert;
//    - Graphite and Paper & Ink: the Inbox and All notes, at 1280 and at 390,
//      are element for element what main draws (computed styles and boxes),
//      and the phone's sidebar Inbox still goes to the full-screen list;
//      Graphite at 390 (touch) and 699 (mouse) and Paper & Ink at 390: Escape
//      in a row's menu, a pick from a menu and File it send and say what
//      main's do;
//    - Serenity at 390 with touch and at 699 with a mouse, light and dark: All
//      notes, a type's list and the knowledge base list are element for
//      element what main draws (the phone Inbox is
//      web-e2e-inbox-phone-serenity.mjs's);
//    - whole-screen 2x screenshots, the side by side with the picked board,
//      and Serenity at 390 beside main's.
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
const says = (r) =>
  r.out.join(" | ") || `text ${r.minText}:1 lowest over ${r.texts} runs, icons ${r.minIcon}:1 over ${r.icons}`;
/** The lowest ratios the run measured, by mode, for the parity notes. */
const lowest = { light: { text: Infinity, icon: Infinity }, dark: { text: Infinity, icon: Infinity } };
const note = (mode, r) => {
  if (r.minText) lowest[mode].text = Math.min(lowest[mode].text, Number(r.minText));
  if (r.minIcon) lowest[mode].icon = Math.min(lowest[mode].icon, Number(r.minIcon));
};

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
/**
 * Until the page is still: fonts in, then 15 frames in a row with the same hovered elements and no transition or
 * animation with an end running. Review round 2 found a Paper & Ink button's background once different from main's:
 * the pointer was parked on a row's File it, and with touch the browser takes hover back to the last finger about
 * 145 ms after a move, then hands it to whatever is under the pointer again at the next layout change (a re-read),
 * so whether File it read as hovered depended on the run's timing (traced on both builds, every time). The
 * comparisons park the pointer off the page (`offPage`), where no layout change can hover anything, and wait here.
 */
const still = (page) =>
  page.evaluate(async () => {
    await document.fonts.ready;
    const hovered = () => [...document.querySelectorAll(":hover")].map((e) => `${e.tagName}.${e.className}`).join(">");
    let last = hovered();
    for (let calm = 0, i = 0; calm < 15 && i < 180; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const now = hovered();
      const moving = document.getAnimations().some((a) => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity));
      calm = now === last && !moving ? calm + 1 : 0;
      last = now;
    }
  });
/** The pointer off the page: nothing under it to hover, whatever moves (see `still`). */
const offPage = (page) => page.mouse.move(-5, -5);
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
            await offPage(pages[who]);
            await still(pages[who]);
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
    // ── What the Inbox does at phone width, as main, where this branch draws main's Inbox ──
    // Graphite at 390 with touch and at 699 with a mouse, Paper & Ink at 390 with touch: Escape in a row's menu gives
    // focus back to its button, a pick from Choose type's menu and File it send what main sends and say what it
    // says. Their writes are answered with a 200, so the server's pages stay as they are. On a clock that runs: a
    // frozen one holds every animation still, and a dismissed toast would never leave. (Serenity at 700 px and under
    // has no row menus: its phone Inbox opens choices in the row, and web-e2e-inbox-phone-serenity.mjs compares what
    // those send and say with main's menus.)
    for (const [preset, width, touch] of [
      ["graphite", 390, true],
      ["graphite", 699, false],
      ["paper-ink", 390, true],
    ]) {
      const tag = `${preset} at ${width} (${touch ? "touch" : "mouse"})`;
      const press = (loc) => (touch ? loc.tap() : loc.click());
      const ctx = {};
      const pages = {};
      for (const [who, origin] of [["branch", ORIGIN], ["main", MAIN_ORIGIN]]) {
        ctx[who] = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", ...(touch ? { hasTouch: true, isMobile: true } : {}) });
        await ctx[who].addInitScript((p) => localStorage.setItem("noam-theme-preset", p), preset);
        pages[who] = await signIn(ctx[who], `${preset}-${who}-${width}-acts`, origin);
      }
      const sent = { branch: [], main: [] };
      for (const who of ["branch", "main"]) {
        const p = pages[who];
        await p.route(/\/api\/notes\/[^/]+\/property$/, (route) =>
          route.request().method() === "PUT" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revision: "0".repeat(64), changed: true }) }) : route.continue(),
        );
        p.on("request", (r) => {
          if (r.method() !== "GET" && /\/api\/notes\//.test(r.url()) && !/\/(reads|view)$/.test(new URL(r.url()).pathname)) sent[who].push(`${r.method()} ${new URL(r.url()).pathname} ${r.postData() ?? ""}`);
        });
        await p.goto(`${who === "branch" ? ORIGIN : MAIN_ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
        await inboxReady(p);
      }
      check(`${tag}: the theme is ${preset} and the Inbox is main's (no phone Inbox)`, (await pages.branch.evaluate(() => document.documentElement.getAttribute("data-theme-preset"))) === preset && (await pages.branch.locator(".web-inbox-col.is-phone").count()) === 0);
      const backOn = {};
      for (const who of ["branch", "main"]) {
        const p = pages[who];
        const b = inbox(p).locator(".web-inbox-row", { hasText: "Looks like" }).first().getByRole("button", { name: /^Change the type/ });
        await b.scrollIntoViewIfNeeded();
        await press(b);
        const menu = p.getByRole("menu");
        await menu.waitFor({ timeout: 5000 });
        await menu.locator('[role^="menuitem"]').first().focus();
        await p.keyboard.press("Escape");
        await menu.waitFor({ state: "detached", timeout: 5000 });
        backOn[who] = await p.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);
      }
      check(`${tag}: Escape closes a row's menu and gives focus back to its button, as on main`, backOn.branch === backOn.main && /^Change the type/.test(backOn.branch ?? ""), `${backOn.branch} | main: ${backOn.main}`);
      const said = { branch: [], main: [] };
      for (const [label, act] of [
        [
          "a pick from Choose type's menu",
          async (p) => {
            const b = inbox(p).locator(".web-inbox-row", { hasText: "No type yet" }).first().getByRole("button", { name: /^Choose a type/ });
            await b.scrollIntoViewIfNeeded();
            await press(b);
            await press(p.getByRole("menu").locator('[role="menuitem"]').first());
          },
        ],
        [
          "File it",
          async (p) => {
            const b = inbox(p).locator(".web-inbox-row", { hasText: "Looks like" }).first().getByRole("button", { name: "File it" });
            await b.scrollIntoViewIfNeeded();
            await press(b);
          },
        ],
      ]) {
        for (const who of ["branch", "main"]) {
          const p = pages[who];
          const before = sent[who].length;
          await act(p);
          const t = p.locator(".toast").first();
          await t.waitFor({ timeout: 5000 });
          said[who] = `${sent[who].slice(before).join(", ")} → "${await text(t)}"`;
          await press(p.locator(".toast .toast-close").first());
          await t.waitFor({ state: "detached", timeout: 5000 });
        }
        check(`${tag}: ${label} sends what main sends and says what it says`, said.branch === said.main && /^PUT \/api\/notes\/[^/]+\/property \{"key":"type"/.test(said.branch), `${said.branch} | main: ${said.main}`);
      }
      await ctx.branch.close();
      await ctx.main.close();
    }
    // ── Serenity at 700 px and under: the page lists are what main draws ──
    // 390 × 844 with touch, and 699 px with a mouse (a narrow desktop window), light and dark: All notes, a type's
    // list and the knowledge base list, element for element. The Inbox at this width is the phone Inbox (the
    // sheet and the rows that open in place), proved against main by web-e2e-inbox-phone-serenity.mjs.
    let comparedBelow = 0;
    for (const width of [390, 699]) {
      for (const mode of ["light", "dark"]) {
        const touch = width === 390;
        const tag = `Serenity ${mode} at ${width} (${touch ? "touch" : "mouse"})`;
        const ctx = {};
        const pages = {};
        for (const [who, origin] of [["branch", ORIGIN], ["main", MAIN_ORIGIN]]) {
          ctx[who] = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, colorScheme: mode, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
          await ctx[who].clock.setFixedTime(frozen);
          await ctx[who].addInitScript((m) => {
            localStorage.setItem("noam-theme-preset", "serenity");
            localStorage.setItem("cbk-theme", m);
          }, mode);
          pages[who] = await signIn(ctx[who], `serenity-${mode}-${who}-${width}`, origin);
        }
        const same = async (label, sel) => {
          const got = {};
          for (const who of ["branch", "main"]) {
            // Off the page, so hover is the same on both sides (after a tap, the browser updates it on a timer,
            // and one side's capture could beat it; see `still`).
            await offPage(pages[who]);
            await still(pages[who]);
            got[who] = await drawn(pages[who], sel);
          }
          let diff = !got.branch && !got.main ? null : firstDiff(got.branch, got.main);
          if (diff) {
            // What each side has under the pointer, for a difference that is a hover.
            const under = async (p) =>
              p.evaluate(() => {
                const name = (el) => (el ? `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}` : "none");
                const hov = [...document.querySelectorAll(":hover")].at(-1);
                return `hover ${name(hov)}; at the spot ${name(document.elementFromPoint(window.innerWidth - 60, window.innerHeight - 40))}`;
              });
            diff += ` [branch ${await under(pages.branch)} | main ${await under(pages.main)}]`;
          }
          comparedBelow += got.branch?.length ?? 0;
          check(`${tag}: ${label} is what main draws`, !diff && (!got.branch || got.branch.length > 20), diff ?? (got.branch ? `${got.branch.length} elements` : "neither draws it"));
        };
        for (const who of ["branch", "main"]) {
          await pages[who].goto(`${who === "branch" ? ORIGIN : MAIN_ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
          await inboxReady(pages[who]);
          await pages[who].locator(".web-sections .web-side-nav-row .web-sec-count").first().waitFor({ state: "attached", timeout: 15000 });
        }
        const themes = {};
        for (const who of ["branch", "main"]) themes[who] = await pages[who].evaluate(() => `${document.documentElement.getAttribute("data-theme-preset")} ${document.documentElement.getAttribute("data-theme")}`);
        check(`${tag}: the theme is Serenity ${mode} on both`, themes.branch === `serenity ${mode}` && themes.main === themes.branch, `${themes.branch} | main: ${themes.main}`);
        // The page lists, opened from the sidebar as a person opens them there.
        for (const who of ["branch", "main"]) {
          await openSidebar(pages[who], false);
          await openList(pages[who], () => sideRow(pages[who], "All notes").click(), ALL_NOTES);
        }
        await same("All notes", ".web-list-col:not(.web-inbox-col)");
        for (const who of ["branch", "main"]) {
          await openSidebar(pages[who], false);
          await openPolicies(pages[who]);
        }
        await same("a type's list (Policies)", ".web-list-col:not(.web-inbox-col)");
        for (const who of ["branch", "main"]) {
          await openSidebar(pages[who], false);
          await openKbList(pages[who], false);
        }
        await same("the knowledge base list", ".web-list-col:not(.web-inbox-col)");
        await ctx.branch.close();
        await ctx.main.close();
      }
    }
    console.log(`Serenity at 700 px and under: ${comparedBelow} elements compared with main`);
    // Its comparison done, main's server goes: the rest of the run holds one server's connections.
    await stopServers([mainServer]);
    console.log(`connections with main's server stopped: ${await connections()}`);
  } else {
    console.log("SKIP  Graphite, Paper & Ink and Serenity at 700 px and under against main (set WEB_E2E_MAIN_WEB to a web build of main)");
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
  // Crossing 700 px redraws the list as main's rows. An open "Publish this version?" must not come back
  // with Publish focused: with Cancel focused, a resize to 700 and Enter publishes nothing (review round 9).
  {
    const size = page.viewportSize();
    await exp.getByRole("button", { name: "Approve and publish" }).click();
    await exp.locator("[data-strip='confirm']").waitFor({ timeout: 5000 });
    await exp.getByRole("button", { name: "Cancel" }).focus();
    await page.setViewportSize({ width: 700, height: size.height });
    await page.waitForFunction(() => !document.querySelector("[data-strip='confirm']"), null, { timeout: 5000 });
    const focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
    // Enter held down (round 10): it may reopen the question, and its repeats must not confirm it.
    await page.keyboard.down("Enter");
    for (let i = 0; i < 6; i++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await page.setViewportSize(size);
    // Back past 700 px: a press in the next 400 ms does nothing (`WebApp.tsx pageGate`), so look first.
    await new Promise((r) => setTimeout(r, 450));
    await page.keyboard.press("Escape");
    if (await exp.locator("[data-strip='confirm']").count()) await exp.getByRole("button", { name: "Cancel" }).click();
    await exp.locator("[data-strip='waiting']").waitFor({ timeout: 5000 });
    check("a resize across 700 px closes the publish question; Enter held down then publishes nothing", focused !== "Publish" && (await approvals()) === approvedBefore, `focus on "${focused}", ${approvedBefore} → ${await approvals()} approvals`);
    // The same on the Inbox alone (/review), where the list is still on screen at 700 px.
    const alone = await page.context().newPage();
    await alone.setViewportSize({ width: 701, height: size.height });
    await alone.goto(page.url().replace(/\/v\/([^/]+)\/.*$/, "/v/$1/review"), { waitUntil: "load" });
    const aloneRow = alone.locator(".web-inbox-row", { hasText: "Expense reimbursement" });
    await aloneRow.waitFor({ timeout: 15000 });
    await aloneRow.hover();
    await aloneRow.getByRole("button", { name: "Approve and publish" }).click();
    await aloneRow.locator("[data-strip='confirm']").waitFor({ timeout: 5000 });
    await aloneRow.getByRole("button", { name: "Cancel" }).focus();
    await alone.setViewportSize({ width: 700, height: size.height });
    await alone.waitForFunction(() => !document.querySelector("[data-strip='confirm']"), null, { timeout: 5000 });
    // Publishing marks its row busy at once (before any request), then reads the page's approval (a GET)
    // and posts the new one. So the proof that nothing started is the row not being busy right after the
    // keys, with Publish still enabled: that does not depend on how slow either request is (round 12: with
    // the GET delayed six seconds, counting only the POST passed while a publish was on its way). Both
    // requests are counted too, and the wait gives a quick one time to land in Postgres.
    let aloneSent = 0;
    alone.on("request", (r) => {
      if (/\/approvals?(\?|$)/.test(r.url())) aloneSent += 1;
    });
    await alone.keyboard.down("Enter");
    for (let i = 0; i < 6; i++) await alone.keyboard.down("Enter");
    await alone.keyboard.up("Enter");
    const aloneState = await alone.evaluate(() => ({
      focus: document.activeElement?.textContent?.trim().slice(0, 40) ?? "",
      busy: document.querySelectorAll(".web-inbox-row.is-busy").length,
      publishOff: [...document.querySelectorAll("[data-strip='confirm'] button")].some((b) => b.disabled),
    }));
    await alone.waitForResponse((r) => r.request().method() === "POST" && /\/approvals(\?|$)/.test(r.url()), { timeout: 2500 }).catch(() => {});
    check(
      "…and on the Inbox alone: after the crossing, Enter held down publishes nothing",
      aloneState.busy === 0 && !aloneState.publishOff && aloneSent === 0 && (await approvals()) === approvedBefore,
      `focus on "${aloneState.focus}", ${aloneState.busy} busy rows, buttons off: ${aloneState.publishOff}, ${aloneSent} approval requests, ${approvedBefore} → ${await approvals()} approvals`,
    );
    // Tab held down still walks on from Publish (only a held Enter is ignored there). At 700 px the Inbox is the
    // phone Inbox (its question is `.web-inbox-ask`), whose row the crossing drew anew, so the held Enter above had
    // no button to reopen it on: the question is opened here.
    const ask = aloneRow.locator("[data-strip='confirm'], .web-inbox-ask");
    if (!(await ask.count())) await aloneRow.getByRole("button", { name: "Approve and publish" }).click();
    await ask.first().waitFor({ timeout: 5000 });
    await aloneRow.getByRole("button", { name: "Cancel" }).focus();
    await alone.keyboard.down("Tab");
    for (let i = 0; i < 3; i++) await alone.keyboard.down("Tab");
    await alone.keyboard.up("Tab");
    const after = await alone.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 40) ?? "");
    check("…Tab held down walks on past Publish", after !== "Publish" && after !== "Cancel" && (await approvals()) === approvedBefore, `focus on "${after}"`);
    await alone.close();
    await park(page);
  }
  check("at 1280 nothing scrolls sideways", await noOverflowX(page));

  // Every action still does what it did, from the words the hovered row shows. The checks after this
  // leave Call notes, Expense reimbursement and Call prep in the Inbox; Acceptable use of AI tools is
  // published last.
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
  // On the desktop a row's menu is not modal, as before: Tab closes it and nothing is made inert.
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

  // ── The 700 px line ───────────────────────────────────────────────────────
  // The quiet column is wider than a phone only: 701 px and up. At 700 and under the Inbox is the phone Inbox
  // (the app's phone width, where main's own Inbox and lists change layout; web-e2e-inbox-phone-serenity.mjs
  // proves it). Every width draws the right one with nothing past the right edge; resizing across the line both
  // ways, with a page open, a row hovered, a row's menu or a phone row's choices open, leaves nothing stuck: no
  // stray menu, no row open or showing actions it should not, nothing inert.
  const look = () =>
    page.evaluate(() => {
      const col = document.querySelector(".web-inbox-col");
      const menus = [...document.querySelectorAll('[role="menu"]')];
      return {
        quiet: !!col && !col.classList.contains("is-phone") && !!col.querySelector('[role="tablist"]') && col.querySelectorAll(".web-inbox-reason").length > 0,
        phone: !!col?.classList.contains("is-phone"),
        open: document.querySelectorAll(".web-inbox-row.is-open").length,
        mains: !!col?.querySelector(".web-inbox-chips") && !col.querySelector(".web-inbox-reason"),
        width: Math.round(col?.getBoundingClientRect().width ?? 0),
        menus: menus.length,
        menuShown: menus.every((m) => m.getBoundingClientRect().height > 0),
        expanded: document.querySelectorAll('[aria-haspopup="menu"][aria-expanded="true"]').length,
        inert: document.querySelectorAll("[inert]").length,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        // Nothing in the Inbox column wider than the column, nothing of it past the window's edge.
        fits: !col || col.getBoundingClientRect().width === 0 || (col.scrollWidth <= col.clientWidth && col.getBoundingClientRect().right <= window.innerWidth),
      };
    });
  /** Rows (not the selected one) drawing their actions while no pointer or focus is on them. */
  const strayStrips = () =>
    rows(page).evaluateAll((els) => els.filter((el) => !el.classList.contains("is-selected") && el.querySelector(".web-inbox-strip")?.getBoundingClientRect().height > 0).length);
  const resize = async (width) => {
    await page.setViewportSize({ width, height: 800 });
    await frames(page);
    await frames(page);
    // Crossing 700 px swaps the phone Inbox and the quiet column under the pointer, and a press that begins in the
    // next 400 ms does nothing (`WebApp.tsx pageGate`, review round 3 of the phone Inbox): look before pressing.
    await new Promise((r) => setTimeout(r, 450));
  };
  /** A menu still open after a resize must be on screen and close with Escape; then none is left. */
  const settleMenu = async (where) => {
    const l = await look();
    check(`${where}: at most one menu, on screen and on its button`, l.menus <= 1 && l.menuShown && l.expanded === l.menus, JSON.stringify(l));
    if (l.menus === 1) {
      await page.getByRole("menu").locator('[role^="menuitem"]').first().focus();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached", timeout: 5000 });
    }
    const after = await look();
    check(`${where}: …and none is left open, nothing inert`, after.menus === 0 && after.expanded === 0 && after.inert === 0, JSON.stringify(after));
  };
  await page.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
  await inboxReady(page);
  await openFromInbox(page, "Expense reimbursement");
  for (const width of [1280, 1024, 701, 700, 699, 701, 1280]) {
    await resize(width);
    await park(page);
    const l = await look();
    const quiet = width >= 701;
    // (Not the whole screen's layout check here: from 900 px down, the open page's top bar runs past the right
    // edge beside the Inbox, on main as on this branch, a known gap the README lists.)
    check(
      `at ${width} px with a page open, the Inbox is ${quiet ? "the quiet column, 380 px" : "the phone Inbox"}, and it fits`,
      (quiet ? l.quiet && l.width === 380 : l.phone) && l.fits && !l.overflow && l.inert === 0 && l.menus === 0,
      JSON.stringify(l),
    );
    if (quiet) check(`…at ${width} px only the open row shows its actions`, (await strayStrips()) === 0);
  }
  // With no page open, the whole screen's layout check at the line (on each screenshot): 701 quiet, 700 the phone's.
  await page.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
  await inboxReady(page);
  for (const width of [701, 700]) {
    await resize(width);
    await park(page);
    const l = await look();
    check(`at ${width} px on /review, the Inbox is ${width === 701 ? "the quiet column" : "the phone Inbox"}, and it fits`, (width === 701 ? l.quiet : l.phone) && l.fits && !l.overflow, JSON.stringify(l));
    await page.screenshot({ path: join(SHOTS, `list-inbox-${width}-light.png`) });
  }
  // A hovered row, across the line and back.
  await resize(1280);
  const crossing = row(page, "Call notes - Northwind renewal");
  await crossing.hover();
  await frames(page);
  check("at 1280 a hovered row draws its actions over its line", (await crossing.locator(".web-inbox-strip").evaluate((el) => getComputedStyle(el).position)) === "absolute");
  await resize(699);
  let l = await look();
  check("hovered, then 699 px: the phone Inbox, nothing past the right edge", l.phone && !l.overflow && l.inert === 0, JSON.stringify(l));
  await resize(1280);
  await park(page);
  await frames(page);
  l = await look();
  check("…and back at 1280 with the pointer gone: the quiet column, no row left showing its actions", l.quiet && (await strayStrips()) === 0 && !l.overflow, JSON.stringify(l));
  // A row's menu open, across the line each way.
  await crossing.hover();
  await crossing.locator(".web-inbox-more").click();
  await page.getByRole("menu").waitFor({ timeout: 5000 });
  await resize(699);
  await settleMenu("a menu opened at 1280, then 699 px");
  // At 699 a row's choices open in the row (the phone Inbox has no row menus); widened, the quiet column has none open.
  await page.locator(".web-inbox-row", { hasText: "Looks like" }).first().getByRole("button", { name: "Change", exact: true }).click();
  await page.locator(".web-inbox-row.is-open .web-inbox-choices").waitFor({ timeout: 5000 });
  await resize(1280);
  await park(page);
  l = await look();
  check("a phone row's choices opened at 699 px, then 1280: the quiet column, no row open, no menu, nothing inert", l.quiet && l.open === 0 && l.menus === 0 && l.inert === 0, JSON.stringify(l));
  check("…and no row is left showing its actions", (await strayStrips()) === 0);
  await resize(1280);

  // Publish, last.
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
  const sxs390 = existsSync(join(SHOTS, "serenity-inbox-390-light-main.png"));
  if (sxs390) {
    data = await compose({
      title: ["main, Serenity at 390", "This PR, Serenity at 390"],
      left: [{ url: png(join(SHOTS, "serenity-inbox-390-light-main.png")), label: "/review (main's build)" }],
      right: [{ url: png(join(SHOTS, "serenity-inbox-390-light-branch.png")), label: "/review (this branch): the same" }],
    });
    writeFileSync(join(SHOTS, "sxs-serenity-390-main-light.png"), Buffer.from(data.split(",")[1], "base64"));
  }
  await board.close();
  check("the side by sides are written", existsSync(join(SHOTS, "sxs-list-pr3b-1280-light.png")) && (!sxs390 || existsSync(join(SHOTS, "sxs-serenity-390-main-light.png"))));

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
