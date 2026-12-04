// Browser proof for the phone Inbox in the Serenity refresh (700 px and under): the Inbox as a bottom sheet
// over an open page (board option 3, "Peek sheet") and row actions that open inside the row (option A). The
// picked boards, the parity list and the write-count table are in docs/design/serenity-refresh/README.md
// ("Phone Inbox").
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-inbox-phone-serenity.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed (skip with WEB_E2E_SKIP_SEED=1). The owner's
//    Inbox has pages to sort (some with a suggested type, some with none), pages sent for their approval and
//    pages due a check.
// 2. Starts the real server on ./dist-web. With WEB_E2E_MAIN_WEB set to a web build of main, starts a second
//    server on the same database serving it.
// 3. Against main's build: Serenity at 701 and 1280 px (light and dark) and Graphite and Paper & Ink at 390 and
//    1280 are element for element what main draws (the Inbox on /review, beside a page, the whole screen).
// 4. At 390 x 844 with touch, in Serenity: the rows (name, time, one reason line, the action words, every target
//    44 px tall); the sheet over a page from the sidebar's Inbox (the page dimmed and inert, the handle, Tab kept
//    inside, Escape, picking a row opens it); /review stays the full-screen list; a row's trigger opens its
//    choices in the row, a chip only selects, its confirm writes; contrast read off the screenshot's pixels.
// 5. The stray-tap probe: in the full-screen list and the sheet, light and dark, double and triple taps on every
//    trigger at 50 to 450 ms, quick taps on the rows above and below after opening one, taps on gaps, hairlines
//    and padding, held Enter and Tab, Back, Forward, a resize and Ctrl/Cmd K with a row open, double taps on the
//    dim and on the sidebar's Inbox, and the 400 ms rule: a press on File it, or on the page's Helpful once the
//    sheet closed, beginning 60 to 350 ms after the layout moved (or at 350 and released at 500) writes nothing, and
//    at 450 ms, 1.5 s and 5 s writes on its first activation, with touch and with a mouse. Every write the page
//    sends is counted as it is sent (the browser answers them, so the data stays put) and compared with the same
//    gestures on main's build. The bar: this branch never writes where main does not, and a single stray tap never
//    writes. A gesture whose target is not there fails. Then a write held until the tab is switched draws no done
//    row in the new tab, and (against main's build) Serenity's phone Inbox sends and says what main's row menus do.
// 6. The real writes, last: File it, a chip and its confirm, Leave without a type, Snooze, Still accurate and
//    Publish do what they say (the request and the database), toasts show over the sheet and their Dismiss works,
//    a row filed elsewhere while open goes away cleanly.
// Every screenshot runs the shared layout check (web-e2e-layout.mjs). Fails on any page or console error.
// Screenshots go to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-inbox-phone); WEB_E2E_COPY_PROOF=1 also copies
// the README's proof pictures into docs/design/serenity-refresh/proof/.
//
// Env: DATABASE_URL (a scratch db, made if missing; it is WIPED), WEB_E2E_PORT (4465; main's server takes the port
// two above), WEB_E2E_MAIN_WEB. While iterating only: WEB_E2E_SKIP_SAME=1 skips step 3, WEB_E2E_QUICK=1 runs one
// gesture of each kind in light. Postgres is shared: the run waits up to 90 s for enough free connections and, on
// every way out, waits for its servers to exit.

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const designDir = join(repoDir, "docs", "design", "serenity-refresh");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_inbox_phone";
const PORT = Number(process.env.WEB_E2E_PORT || 4465);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const MAIN_PORT = PORT + 2;
const MAIN_ORIGIN = `http://127.0.0.1:${MAIN_PORT}`;
const MAIN_WEB = process.env.WEB_E2E_MAIN_WEB || "";
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-inbox-phone");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
/** The page the sheet opens over: no cover and waiting for approval, as the board draws it. */
const SHEET_PAGE = "Acceptable use of AI tools";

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

// ── Postgres and the servers (as web-e2e-list-serenity.mjs) ─────────────────
const db = new pg.Pool({ connectionString: DATABASE_URL.replace(/\/[^/]+$/, "/postgres"), max: 1 });
const room = async () => {
  const { rows } = await db.query(
    `SELECT current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
              - (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')::int AS free`,
  );
  return rows[0].free;
};
const NEEDED = MAIN_WEB ? 60 : 35;
for (const deadline = Date.now() + 90000; ; ) {
  const free = await room();
  if (free >= NEEDED) {
    console.log(`Postgres has ${free} connections free (this run needs about ${NEEDED})`);
    break;
  }
  if (Date.now() > deadline) {
    console.error(`Postgres has only ${free} connections free after 90 s; this run needs about ${NEEDED}`);
    await db.end();
    process.exit(1);
  }
  await new Promise((res) => setTimeout(res, 1000));
}
// The scratch database, made if this machine has none yet (the seed wipes it either way).
const dbName = new URL(DATABASE_URL).pathname.slice(1);
if (!(await db.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName])).rowCount) await db.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
await db.end();
for (const port of MAIN_WEB ? [PORT, MAIN_PORT] : [PORT]) {
  const taken = await fetch(`http://127.0.0.1:${port}/health`).then(
    () => true,
    () => false,
  );
  if (taken) {
    console.error(`something already answers on port ${port}; stop it or pick another WEB_E2E_PORT`);
    process.exit(1);
  }
}
run(["src/db/migrate.ts"]);
if (process.env.WEB_E2E_SKIP_SEED !== "1") run(["scripts/demo/seed-demo-org.ts", "--reset"]);
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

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
  for (const start = Date.now(); Date.now() - start < ms; ) {
    try {
      if ((await fetch(`${s.origin}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${s.log}`);
}
const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function stopServers(list) {
  for (const s of list) {
    try {
      process.kill(-s.proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + 10000;
  while (list.some((s) => groupAlive(s.proc.pid)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  for (const s of list.filter((x) => groupAlive(x.proc.pid))) {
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
  await pool.end().catch(() => undefined);
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => cleanup().finally(() => process.exit(130)));

const branchServer = startServer(PORT, WEB_APP_DIR);
const mainServer = MAIN_WEB ? startServer(MAIN_PORT, MAIN_WEB) : null;

// ── Page helpers ─────────────────────────────────────────────────────────────
const problems = [];
let browser;
let pixelPage;
let exitCode = 0;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const frames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ").trim();
const inbox = (page) => page.locator(".web-inbox-col");
const rowsOf = (page) => inbox(page).locator(".web-inbox-row");
const rowOf = (page, name) => rowsOf(page).filter({ has: page.locator(".web-inbox-name", { hasText: new RegExp(`^${esc(name)}$`) }) });
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${esc(name)}$`) }) });

function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/status of (403|503)/.test(msg.text())) problems.push(`console.error(${label}): ${msg.text()}`);
  });
  checkLayoutOnScreenshots(page, problems, `${label} `);
  return page;
}
async function newContext({ width = 390, height = 844, mode = "light", preset = "serenity", touch = width < 450, frozen = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: mode, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  if (frozen) await ctx.clock.setFixedTime(frozen);
  await ctx.addInitScript(
    ([p, m]) => {
      localStorage.setItem("noam-theme-preset", p);
      localStorage.setItem("cbk-theme", m);
    },
    [preset, mode],
  );
  return ctx;
}
async function signIn(ctx, label, origin = ORIGIN, watchIt = true) {
  const page = await ctx.newPage();
  if (watchIt) watch(page, label);
  await page.goto(`${origin}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}
/** Both lists are in: rows drawn and the three tabs carry their counts (the tablist, or main's chips). */
const inboxReady = (page) =>
  page.waitForFunction(
    () =>
      document.querySelectorAll(".web-inbox-col .web-inbox-row").length > 0 &&
      document.querySelectorAll('.web-inbox-col [role="tab"] .web-inbox-tab-count, .web-inbox-col .web-review-chips .web-review-chip > span').length === 3,
    null,
    { timeout: 20000 },
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * How long a gesture waits once the layout moved (the list drawn, a row opened or closed) before it aims at what is
 * there now, as a person who has looked does: past the 400 ms in which a press that begins writes nothing
 * (`inboxPhoneModel.ts pressGate`).
 */
const STILL_MS = 450;
const touchOf = new WeakMap();
/** Whether a page was opened with touch (`hasTouch`). */
async function isTouch(page) {
  if (!touchOf.has(page)) touchOf.set(page, await page.evaluate(() => navigator.maxTouchPoints > 0));
  return touchOf.get(page);
}
/** A tap with touch, a click with a mouse. */
const hit = async (loc) => ((await isTouch(loc.page())) ? loc.tap() : loc.click());
const cdpOf = new WeakMap();
/** A finger (or the mouse) put down at x, y and lifted `hold` ms later. */
async function press(page, x, y, hold, touch) {
  if (touch) {
    if (!cdpOf.has(page)) cdpOf.set(page, await page.context().newCDPSession(page));
    const cdp = cdpOf.get(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    if (hold) await sleep(hold);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    if (hold) await sleep(hold);
    await page.mouse.up();
  }
}
async function openSidebar(page) {
  await hit(page.locator(".web-topbar .web-sheet-open, .web-list-col .web-list-menu").filter({ visible: true }).first());
  await page.locator(".web-sidebar.is-sheet-open").waitFor({ timeout: 5000 });
}
let sheetDoc = null;
/** The full-screen list (/review), or the sheet opened from the sidebar over SHEET_PAGE. */
async function freshInbox(page, origin, surface) {
  if (surface === "list") {
    await page.goto(`${origin}/v/demo-vault/review`, { waitUntil: "load" });
    await inboxReady(page);
    await sleep(STILL_MS);
    return;
  }
  await page.goto(`${origin}/v/demo-vault/n/${sheetDoc}`, { waitUntil: "load" });
  await page.locator(".web-topbar .web-sheet-open").first().waitFor({ timeout: 15000 });
  await openSidebar(page);
  await sleep(STILL_MS);
  await hit(sideRow(page, "Inbox"));
  await page.locator(".web-inbox-col.is-sheet").waitFor({ timeout: 10000 });
  await inboxReady(page);
  await sleep(STILL_MS);
}
/**
 * The same, reached inside the app (no page load on the way), so Back and Forward move between the app's own
 * pages: the list from Home through the sidebar, the sheet over a page opened from the list.
 */
async function freshInboxInApp(page, origin, surface) {
  if (surface === "list") {
    await page.goto(`${origin}/v/demo-vault`, { waitUntil: "load" });
    await page.locator(".web-topbar .web-sheet-open").first().waitFor({ timeout: 15000 });
    await openSidebar(page);
    await sleep(STILL_MS);
    await hit(sideRow(page, "Inbox"));
    await page.waitForURL(/\/review$/, { timeout: 15000 });
    await inboxReady(page);
    await sleep(STILL_MS);
    return;
  }
  await freshInbox(page, origin, "list");
  await hit(rowOf(page, SHEET_PAGE).locator(".web-inbox-name"));
  await page.waitForURL(/\/n\//, { timeout: 15000 });
  await page.locator(".web-topbar .web-sheet-open").first().waitFor({ timeout: 15000 });
  await sleep(STILL_MS);
  await openSidebar(page);
  await sleep(STILL_MS);
  await hit(sideRow(page, "Inbox"));
  await page.locator(".web-inbox-col.is-sheet").waitFor({ timeout: 10000 });
  await inboxReady(page);
  await sleep(STILL_MS);
}

/**
 * Every request a page sends that writes, as it is sent, and how many requests are still out. Not a write: a GET,
 * a page view (`reads`, `view`), a sync token, signing in, and the My notes folder a workspace ensures on every
 * load (`personal-space`, idempotent). The writes are answered by the browser so the data stays put.
 */
const NOT_A_WRITE = /\/(reads|view|sync-token|vault-sync-token|personal-space)$|^\/api\/auth\//;
async function recorder(page) {
  const t = { pending: 0, writes: [] };
  page.on("request", (r) => {
    t.pending++;
    const u = new URL(r.url());
    if (r.method() !== "GET" && u.pathname.startsWith("/api/") && !NOT_A_WRITE.test(u.pathname)) {
      t.writes.push(`${r.method()} ${u.pathname.replace(/[0-9a-f-]{36}/g, "<id>")} ${r.postData() ?? ""}`);
    }
  });
  const done = () => (t.pending = Math.max(0, t.pending - 1));
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  await page.route(/\/api\/(notes\/[^/]+\/(property|inbox|review|approvals|feedback|icon|lifecycle)|orgs\/[^/]+\/sidebar-prefs|shares)$/, (route) =>
    route.request().method() === "GET"
      ? route.continue()
      : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revision: "0".repeat(64), changed: true }) }),
  );
  return t;
}
/** Until nothing is out and three frame pairs pass with nothing new sent. */
async function settle(page, t) {
  for (let calm = 0, i = 0; calm < 3 && i < 150; i++) {
    const before = t.writes.length;
    await frames(page);
    calm = t.pending === 0 && t.writes.length === before ? calm + 1 : 0;
  }
}

/** The action words of a row, in the order drawn, with their boxes (this branch's phone row, or main's strip). */
const wordsOf = (page, name) =>
  page.evaluate((n) => {
    const li = [...document.querySelectorAll(".web-inbox-col .web-inbox-row")].find((r) => r.querySelector(".web-inbox-name")?.textContent === n);
    if (!li) return null;
    return [...li.querySelectorAll(".web-inbox-acts .web-inbox-act, .web-inbox-strip-actions button")]
      .filter((b) => b.getClientRects().length > 0)
      .map((b) => {
        const r = b.getBoundingClientRect();
        return { word: b.textContent.replace(/\s+/g, " ").trim(), x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      });
  }, name);
/** The rows in the order drawn. */
const rowNames = (page) => rowsOf(page).locator(".web-inbox-name").allTextContents();
const center = (page, name) =>
  page.evaluate((n) => {
    const li = [...document.querySelectorAll(".web-inbox-col .web-inbox-row")].find((r) => r.querySelector(".web-inbox-name")?.textContent === n);
    li?.scrollIntoView({ block: "center" });
  }, name);
/** Taps (or clicks) at one spot, `gap` ms apart; the actual gaps, read from the page's own clock. */
async function taps(page, x, y, n, gap, touch = true) {
  await page.evaluate(() => {
    window.__downs = [];
    window.addEventListener("pointerdown", (e) => window.__downs.push(e.timeStamp), { capture: true });
  });
  for (let i = 0; i < n; i++) {
    await press(page, x, y, 0, touch);
    if (i < n - 1) await sleep(gap);
  }
  const downs = await page.evaluate(() => window.__downs);
  return downs.slice(1).map((d, i) => Math.round(d - downs[i]));
}
/** What is left once a gesture is done: open rows, open menus, inert, focus on a write button, the sheet. */
const leftOver = (page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    const sheet = !!document.querySelector(".web-inbox-col.is-sheet");
    return {
      open: document.querySelectorAll(".web-inbox-row.is-open").length,
      menus: document.querySelectorAll('[role="menu"]').length,
      inert: [...document.querySelectorAll("[inert]")].filter((el) => !el.classList.contains("web-inbox-hand") && !(sheet && el.matches("main.web-main"))).length,
      focusOnWrite: !!a && a.matches(".web-inbox-act.is-main:not(.is-trigger), .web-inbox-strip-actions .primary-soft"),
      sheet,
      path: location.pathname,
    };
  });

// ── Contrast, read off the screenshot's pixels ──────────────────────────────
/**
 * Each visible text run (its own glyphs' box), icon and the sheet's handle under `sel`: the background is the
 * box's commonest pixel and the ink the pixel that differs from it most, from a 2x screenshot. Text must be 4.5:1,
 * icons and the handle 3:1. Controls the person cannot use (busy, a written row's) are left out, as WCAG does.
 */
async function pixelContrast(page, sel) {
  const boxes = await page.evaluate((s) => {
    const out = [];
    // Wholly on screen, and not under something else (a toast, the sheet's edge): what the pixels show is this.
    const vis = (r, el) => {
      if (!(r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth)) return false;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!top && (el.contains(top) || top.contains(el));
    };
    for (const root of document.querySelectorAll(s)) {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!n.textContent.trim()) continue;
        const el = n.parentElement;
        if (!el || el.closest("[disabled], [inert], .web-sr-only, [aria-hidden=true]") || getComputedStyle(el).visibility === "hidden") continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) if (vis(r, el)) out.push({ kind: "text", label: n.textContent.trim().slice(0, 30), x: r.left, y: r.top, w: r.width, h: r.height });
      }
      for (const svg of root.querySelectorAll("svg")) {
        const r = svg.getBoundingClientRect();
        if (!svg.closest("[disabled], [inert]") && vis(r, svg.parentElement)) out.push({ kind: "icon", label: svg.parentElement?.className || "svg", x: r.left, y: r.top, w: r.width, h: r.height });
      }
      for (const bar of root.querySelectorAll(".web-inbox-handle span")) {
        const r = bar.getBoundingClientRect();
        if (vis(r, bar.parentElement)) out.push({ kind: "handle", label: "handle", x: r.left - 8, y: r.top - 8, w: r.width + 16, h: r.height + 16 });
      }
    }
    return out;
  }, sel);
  const shot = await page.screenshot();
  return pixelPage.evaluate(
    async ({ b64, boxes: list }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      const lum = (r, gg, b) => {
        const f = (v) => {
          v /= 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b);
      };
      const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const results = [];
      for (const b of list) {
        const x = Math.max(0, Math.floor(b.x * 2));
        const y = Math.max(0, Math.floor(b.y * 2));
        const w = Math.min(c.width - x, Math.ceil(b.w * 2));
        const h = Math.min(c.height - y, Math.ceil(b.h * 2));
        if (w <= 0 || h <= 0) continue;
        const d = g.getImageData(x, y, w, h).data;
        const counts = new Map();
        for (let i = 0; i < d.length; i += 4) {
          const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        let bg = 0;
        let most = -1;
        for (const [k, v] of counts) if (v > most) [bg, most] = [k, v];
        const lb = lum(bg >> 16, (bg >> 8) & 255, bg & 255);
        let best = 1;
        for (const k of counts.keys()) best = Math.max(best, ratio(lum(k >> 16, (k >> 8) & 255, k & 255), lb));
        results.push({ ...b, ratio: best });
      }
      return results;
    },
    { b64: shot.toString("base64"), boxes },
  );
}
const lowest = {};
async function contrastOk(page, sel, label, mode) {
  const r = await pixelContrast(page, sel);
  const need = { text: 4.5, icon: 3, handle: 3 };
  const bad = r.filter((x) => x.ratio < need[x.kind]);
  const min = (k) => Math.min(...r.filter((x) => x.kind === k).map((x) => x.ratio));
  const m = (lowest[mode] ??= { text: Infinity, icon: Infinity, handle: Infinity });
  for (const k of ["text", "icon", "handle"]) if (r.some((x) => x.kind === k)) m[k] = Math.min(m[k], min(k));
  check(
    `${mode}: ${label}, text 4.5:1, icons and the handle 3:1, read off the pixels`,
    bad.length === 0 && r.filter((x) => x.kind === "text").length > 10,
    bad.length ? bad.map((x) => `${x.ratio.toFixed(2)}:1 ${x.kind} "${x.label}"`).join(" | ") : `text ${min("text").toFixed(2)}, icons ${r.some((x) => x.kind === "icon") ? min("icon").toFixed(2) : "-"}, handle ${r.some((x) => x.kind === "handle") ? min("handle").toFixed(2) : "-"} over ${r.length} runs`,
  );
}

// ── Element for element against main (as web-e2e-list-serenity.mjs) ───────
const drawn = (page, sel) =>
  page.evaluate((s) => {
    const root = document.querySelector(s);
    if (!root) return null;
    const props = ["display", "position", "color", "background-color", "border-top", "border-right", "border-bottom", "border-left", "border-radius", "font-family", "font-size", "font-weight", "line-height", "padding", "margin", "box-shadow", "opacity", "text-decoration-line", "white-space", "visibility", "gap"];
    const norm = (t) => t.replace(/\b\d+[mh] ago\b|just now|\b\d+ days ago\b|yesterday/g, "<ago>");
    const rr = root.getBoundingClientRect();
    const attrs = ["role", "aria-pressed", "aria-selected", "aria-current", "aria-label", "aria-expanded", "aria-controls", "tabindex", "title", "inert"];
    return [root, ...root.querySelectorAll("*")].map((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();
      const a = attrs.filter((x) => el.hasAttribute(x)).map((x) => `${x}=${norm(el.getAttribute(x))}`).join(",");
      return `${el.tagName}|${a}|${norm(own)}|${Math.round(r.left - rr.left)},${Math.round(r.top - rr.top)},${Math.round(r.width)},${Math.round(r.height)}|${props.map((p) => cs.getPropertyValue(p)).join(";")}`;
    });
  }, sel);
const firstDiff = (a, b) => {
  if (!a || !b) return a || b ? `missing (${!a ? "branch" : "main"})` : null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return `#${i}: branch ${a[i] ?? "—"} || main ${b[i] ?? "—"}`;
  return null;
};

try {
  await waitForHealth(branchServer);
  if (mainServer) await waitForHealth(mainServer);
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  const docOf = async (name) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND rel_path LIKE $2`, [vault.id, `%/${name}.md`]))?.id;
  sheetDoc = await docOf(SHEET_PAGE);
  check("the sheet's page is in the demo workspace", !!sheetDoc, SHEET_PAGE);
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  pixelPage = await browser.newPage();

  // ── 1. What main draws: Serenity wider than 700, Graphite and Paper & Ink at 390 and 1280 ──
  if (mainServer && process.env.WEB_E2E_SKIP_SAME !== "1") {
    const frozen = Date.now();
    let compared = 0;
    const cases = [
      ...[701, 1280].flatMap((width) => ["light", "dark"].map((mode) => ({ preset: "serenity", width, mode }))),
      ...["graphite", "paper-ink"].flatMap((preset) => [390, 1280].map((width) => ({ preset, width, mode: "light" }))),
    ];
    for (const c of cases) {
      const tag = `${c.preset} ${c.mode} at ${c.width}`;
      const pages = {};
      const ctxs = {};
      for (const [who, origin] of [
        ["branch", ORIGIN],
        ["main", MAIN_ORIGIN],
      ]) {
        ctxs[who] = await newContext({ width: c.width, height: c.width < 700 ? 844 : 800, mode: c.mode, preset: c.preset, frozen });
        pages[who] = await signIn(ctxs[who], `${tag}-${who}`, origin);
      }
      const same = async (label, sel) => {
        const got = {};
        for (const who of ["branch", "main"]) {
          await pages[who].mouse.move(c.width - 60, 700);
          await frames(pages[who]);
          got[who] = await drawn(pages[who], sel);
        }
        const diff = firstDiff(got.branch, got.main);
        compared += got.branch?.length ?? 0;
        check(`${tag}: ${label} is what main draws`, !diff && got.branch?.length > 20, diff ?? `${got.branch.length} elements`);
      };
      for (const who of ["branch", "main"]) {
        await pages[who].goto(`${who === "branch" ? ORIGIN : MAIN_ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
        await inboxReady(pages[who]);
        await pages[who].locator(".web-sections .web-side-nav-row .web-sec-count").first().waitFor({ state: "attached", timeout: 15000 });
      }
      await same("the Inbox on /review", ".web-inbox-col");
      await same("the whole screen on /review", ".web-workspace");
      const second = await text(rowsOf(pages.branch).nth(1).locator(".web-inbox-name"));
      for (const who of ["branch", "main"]) {
        const name = rowOf(pages[who], second).locator(".web-inbox-name");
        await (c.width < 700 ? name.tap() : name.click());
        await pages[who].waitForURL(/\/n\//, { timeout: 15000 });
      }
      if (c.width > 700) {
        for (const who of ["branch", "main"]) await pages[who].waitForFunction((n) => document.querySelector(".web-inbox-row.is-selected .web-inbox-name")?.textContent === n, second, { timeout: 15000 });
        await same("the Inbox beside an open page", ".web-inbox-col");
      } else {
        // At 390 under these themes the sidebar's Inbox over a page is the full-screen list, as on main (no sheet).
        for (const who of ["branch", "main"]) {
          await openSidebar(pages[who]);
          await sideRow(pages[who], "Inbox").tap();
          await pages[who].waitForURL(/\/review$/, { timeout: 15000 });
          await inboxReady(pages[who]);
        }
        check(`${tag}: the sidebar's Inbox over a page goes to the full-screen list`, (await pages.branch.locator(".web-inbox-col.is-sheet, .web-inbox-scrim").count()) === 0);
        await same("the Inbox from the sidebar", ".web-inbox-col");
      }
      await ctxs.branch.close();
      await ctxs.main.close();
    }
    console.log(`against main: ${compared} elements compared`);
  } else {
    console.log(`SKIP  the comparisons with main (${mainServer ? "WEB_E2E_SKIP_SAME=1" : "set WEB_E2E_MAIN_WEB to a web build of main"})`);
  }

  // ── 2. The phone Inbox: rows, actions, the sheet ──────────────────────────
  const ctx = await newContext({ mode: "light" });
  const page = await signIn(ctx, "phone");
  check("the theme is Serenity", (await page.evaluate(() => document.documentElement.getAttribute("data-theme-preset"))) === "serenity");
  const sort = await page.evaluate(async (v) => (await fetch(`/api/vaults/${v}/to-sort`)).json(), vault.id);
  const feed = await page.evaluate(async (o) => (await fetch(`/api/orgs/${o}/needs-review`)).json(), org.id);
  const ALL = sort.total + feed.counts.total - sort.items.filter((i) => feed.items.some((f) => f.docId === i.docId)).length;
  await freshInbox(page, ORIGIN, "list");
  check("on /review the Inbox is the full-screen list, drawn as the phone Inbox", await page.locator(".web-inbox-col.is-phone:not(.is-sheet)").isVisible());
  const tabs = await inbox(page).locator('[role="tab"]').evaluateAll((els) => els.map((e) => ({ t: e.textContent.replace(/\s+/g, " ").trim(), sel: e.getAttribute("aria-selected"), h: e.getBoundingClientRect().height })));
  check("three text tabs with their counts, a tablist", tabs.map((t) => t.t).join(" | ") === `All ${ALL} | To sort ${sort.total} | To approve ${feed.counts.total}` && tabs[0].sel === "true", tabs.map((t) => t.t).join(" | "));
  const shape = await rowsOf(page).evaluateAll((els) =>
    els.map((el) => {
      const reason = el.querySelector(".web-inbox-reason");
      return {
        name: el.querySelector(".web-inbox-name")?.textContent ?? "",
        when: !!el.querySelector(".web-inbox-when")?.textContent,
        reason: reason?.textContent ?? "",
        oneLine: !!reason && getComputedStyle(reason).whiteSpace === "nowrap" && reason.getBoundingClientRect().height <= 22,
        extra: el.querySelectorAll(".web-inbox-summary, .web-inbox-by, .web-inbox-agent, .web-review-pill, .web-inbox-strip, img, .web-avatar, [role='menu']").length,
        words: [...el.querySelectorAll(".web-inbox-act")].map((b) => b.textContent.trim()),
        line: getComputedStyle(el).borderBottomWidth,
      };
    }),
  );
  check("every row is its name, its time and one reason line, a hairline under it", shape.length === ALL && shape.every((r) => r.name && r.when && r.oneLine && r.line === "1px"), JSON.stringify(shape.find((r) => !(r.name && r.when && r.oneLine)) ?? {}));
  check("…no strips, pills, agent chips, avatars or menus", shape.every((r) => r.extra === 0));
  const kinds = {
    // Not the first row, so the probe has a row above it as well as below.
    sortS: shape.find((r, i) => i > 0 && r.words.join(",") === "Change,File it"),
    sortN: shape.find((r) => r.words.join(",") === "Choose type"),
    appr: shape.find((r) => r.words.join(",") === "Approve and publish"),
    check: shape.find((r) => r.words.join(",") === "Snooze,Still accurate"),
  };
  check(
    "the action words: the trigger first, then the write (Change · File it, Choose type, Approve and publish, Snooze · Still accurate)",
    Object.values(kinds).every(Boolean),
    JSON.stringify(Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, v?.name ?? null]))),
  );
  // Every button a finger lands on (action words, tabs, the header's menu button) is 44 px tall or more; a row's
  // own name button is as tall as its two lines.
  const tooSmall = await inbox(page).evaluate((root) =>
    [...root.querySelectorAll("button:not(.web-inbox-open)")]
      .filter((b) => b.getClientRects().length > 0)
      .map((b) => ({ t: b.textContent.trim() || b.getAttribute("aria-label"), h: b.getBoundingClientRect().height }))
      .filter((b) => b.h < 44),
  );
  check("every action word, tab and the header's button is a 44 px target", tooSmall.length === 0, JSON.stringify(tooSmall.slice(0, 4)));
  await page.screenshot({ path: join(SHOTS, "phone-inbox-review-390-light.png") });
  await contrastOk(page, ".web-inbox-col", "the full-screen list", "light");

  // A trigger opens the row's choices inside the row; a chip only selects; the confirm appears beside the trigger.
  const name1 = kinds.sortS.name;
  await center(page, name1);
  const before = await wordsOf(page, name1);
  const t0 = await recorder(page);
  await rowOf(page, name1).getByRole("button", { name: "Change" }).tap();
  await rowOf(page, name1).locator(".web-inbox-choices").waitFor({ timeout: 5000 });
  const opened = await rowOf(page, name1).evaluate((li) => ({
    reason: li.querySelector(".web-inbox-reason").textContent,
    words: [...li.querySelectorAll(".web-inbox-act")].map((b) => b.textContent.trim()),
    chips: [...li.querySelectorAll(".web-inbox-choice")].map((b) => ({ t: b.textContent.trim(), h: b.getBoundingClientRect().height, top: b.getBoundingClientRect().top, pressed: b.getAttribute("aria-pressed") })),
    expanded: li.querySelector(".is-trigger").getAttribute("aria-expanded"),
    acts: li.querySelector(".web-inbox-acts").getBoundingClientRect().bottom,
  }));
  check("Change opens the choices in its row, under its line, as chips", opened.chips.length >= 3 && opened.chips.every((c) => c.h >= 44 && c.top >= opened.acts - 1) && opened.expanded === "true", JSON.stringify(opened.chips.slice(0, 3)));
  check("…the reason line says “File under…”, and only Change is left on the line until a chip is picked", opened.reason === "File under…" && opened.words.join(",") === "Change", JSON.stringify(opened));
  check("…the last chip is Leave without a type", opened.chips.at(-1).t === "Leave without a type");
  const triggerAfter = (await wordsOf(page, name1))[0];
  check("…Change stays exactly where the finger was", Math.abs(triggerAfter.x - before[0].x) < 1 && Math.abs(triggerAfter.y - before[0].y) < 1, `${JSON.stringify(before[0])} → ${JSON.stringify(triggerAfter)}`);
  await page.screenshot({ path: join(SHOTS, "phone-inbox-open-390-light.png") });
  const chip = rowOf(page, name1).locator(".web-inbox-choice").nth(1);
  const chipName = (await chip.textContent()).trim();
  await chip.tap();
  await settle(page, t0);
  check("a chip only selects: nothing is sent", t0.writes.length === 0, t0.writes.join(", "));
  const picked = await wordsOf(page, name1);
  const chipBox = await chip.boundingBox();
  check(
    `…its confirm, “File as ${chipName}”, appears beside the trigger: not where the trigger or any chip is, above every chip`,
    picked.length === 2 && picked[1].word === `File as ${chipName}` && picked[1].x - picked[1].w / 2 >= picked[0].x + picked[0].w / 2 && picked[1].y + picked[1].h / 2 <= chipBox.y + 1,
    JSON.stringify(picked),
  );
  await page.screenshot({ path: join(SHOTS, "phone-inbox-picked-390-light.png") });
  await contrastOk(page, ".web-inbox-col", "a row open with a chip picked (the other rows grey)", "light");
  // While a row is open, the other rows' write buttons are grey and do nothing.
  const other = kinds.sortS.name === shape[0].name ? shape.find((r) => r.words.includes("File it") && r.name !== name1) : shape[0];
  const otherBtn = rowOf(page, other.name).getByRole("button", { name: other.words.at(-1), exact: true });
  check("…the other rows' write buttons are grey and say so (aria-disabled)", (await otherBtn.getAttribute("aria-disabled")) === "true");
  await otherBtn.scrollIntoViewIfNeeded();
  const ob = await otherBtn.boundingBox();
  await page.touchscreen.tap(ob.x + ob.width / 2, ob.y + ob.height / 2);
  await settle(page, t0);
  check("…and a tap on one sends nothing", t0.writes.length === 0, t0.writes.join(", "));
  // Escape closes the row and gives focus back to its trigger; the next tap is the one after a close.
  await rowOf(page, name1).getByRole("button", { name: "Change" }).focus();
  await page.keyboard.press("Escape");
  await frames(page);
  const afterEsc = await page.evaluate(() => ({ open: document.querySelectorAll(".web-inbox-row.is-open").length, focus: document.activeElement?.textContent?.trim() }));
  check("Escape closes the row's choices and gives focus back to its trigger", afterEsc.open === 0 && afterEsc.focus === "Change", JSON.stringify(afterEsc));

  // ── The sheet over a page ──
  await freshInbox(page, ORIGIN, "sheet");
  const sheet = await page.evaluate(() => {
    const col = document.querySelector(".web-inbox-col.is-sheet");
    const r = col.getBoundingClientRect();
    return {
      dialog: col.getAttribute("role") === "dialog" && col.getAttribute("aria-modal") === "true",
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      inert: !!document.querySelector("main.web-main[inert]"),
      scrim: !!document.querySelector(".web-inbox-scrim"),
      handle: document.querySelector(".web-inbox-handle")?.getAttribute("aria-label"),
      head: getComputedStyle(col.querySelector(".web-list-head")).display,
      focus: document.activeElement?.getAttribute("role"),
      selected: col.querySelector(".web-inbox-row.is-selected .web-inbox-name")?.textContent,
      path: location.pathname,
    };
  });
  check("the sidebar's Inbox over a page opens the sheet: a modal dialog at the bottom, the page above it dimmed and out of reach", sheet.dialog && sheet.bottom === 844 && sheet.top > 150 && sheet.top < 300 && sheet.inert && sheet.scrim && /\/n\//.test(sheet.path), JSON.stringify(sheet));
  check("…its handle is a button named Close Inbox, no header, focus on the chosen tab, the open page's row marked", sheet.handle === "Close Inbox" && sheet.head === "none" && sheet.focus === "tab" && sheet.selected === SHEET_PAGE, JSON.stringify(sheet));
  await page.screenshot({ path: join(SHOTS, "phone-inbox-sheet-390-light.png") });
  await contrastOk(page, ".web-inbox-col", "the sheet", "light");
  // Tab stays inside the sheet, Close included, both ways.
  const stops = [];
  for (let i = 0; i < 90; i++) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => (document.activeElement?.closest(".web-inbox-col.is-sheet") ? document.activeElement.getAttribute("aria-label") || document.activeElement.textContent.trim().slice(0, 20) : `OUT ${document.activeElement?.tagName}`)));
  }
  check("Tab goes round inside the sheet and reaches Close Inbox", stops.every((s) => !s.startsWith("OUT")) && stops.includes("Close Inbox"), stops.filter((s) => s.startsWith("OUT")).join(",") || `${stops.length} stops`);
  for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+Tab");
  check("…Shift+Tab too", await page.evaluate(() => !!document.activeElement?.closest(".web-inbox-col.is-sheet")));
  await page.keyboard.press("Escape");
  await page.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
  check("Escape closes the sheet, and the page is reachable again", (await page.locator("[inert]").count()) === 0 && /\/n\//.test(new URL(page.url()).pathname));
  await freshInbox(page, ORIGIN, "sheet");
  const pickName = kinds.sortN.name;
  await center(page, pickName);
  await rowOf(page, pickName).locator(".web-inbox-name").tap();
  await page.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
  const docPicked = await docOf(pickName);
  await page.waitForURL((u) => u.pathname.endsWith(docPicked), { timeout: 15000 });
  check("picking a row closes the sheet and opens that row's page, nothing left inert", (await page.locator(".web-inbox-col.is-sheet, [inert]").count()) === 0, page.url());
  await ctx.close();

  // ── 3. Dark: the list, an open row, the sheet ──
  {
    const c = await newContext({ mode: "dark" });
    const p = await signIn(c, "phone-dark");
    await freshInbox(p, ORIGIN, "list");
    await p.screenshot({ path: join(SHOTS, "phone-inbox-review-390-dark.png") });
    await contrastOk(p, ".web-inbox-col", "the full-screen list", "dark");
    await center(p, kinds.sortS.name);
    await rowOf(p, kinds.sortS.name).getByRole("button", { name: "Change" }).tap();
    await rowOf(p, kinds.sortS.name).locator(".web-inbox-choice").nth(1).tap();
    await p.screenshot({ path: join(SHOTS, "phone-inbox-picked-390-dark.png") });
    await contrastOk(p, ".web-inbox-col", "a row open with a chip picked", "dark");
    await freshInbox(p, ORIGIN, "sheet");
    await p.screenshot({ path: join(SHOTS, "phone-inbox-sheet-390-dark.png") });
    await contrastOk(p, ".web-inbox-col", "the sheet", "dark");
    await c.close();
  }

  // ── 4. The stray-tap probe ────────────────────────────────────────────────
  // Each gesture starts from a freshly drawn Inbox, still for 400 ms or more (as a person who has looked at it), and
  // is replayed on main's build (main has no sheet: its phone Inbox is the full-screen list, so the sheet's gestures
  // are compared with main's list). A target that is not there fails the gesture: nothing is skipped.
  const T = { sortS: kinds.sortS.name, sortN: kinds.sortN.name, appr: kinds.appr.name, check: kinds.check.name };
  const triggers = [
    ["sortS", "Change"],
    ["sortS", "File it"],
    ["sortN", "Choose type"],
    ["appr", "Approve and publish"],
    ["check", "Snooze"],
    ["check", "Still accurate"],
  ];
  /** Words that write on their own first tap (the first tap's write is meant; the rest are strays). */
  const WRITES = new Set(["File it", "Still accurate"]);
  const scenarios = [];
  for (const [k, word] of triggers) {
    for (const n of [2, 3]) for (const gap of [50, 150, 250, 350, 450]) scenarios.push({ id: `${n === 2 ? "double" : "triple"} tap on ${word} (${k}) at ${gap} ms`, meant: WRITES.has(word) ? 1 : 0, run: "taps", k, word, n, gap });
  }
  for (const [k, word] of triggers.filter(([, w]) => ["Change", "Choose type", "Snooze"].includes(w))) {
    for (const side of ["above", "below"]) for (const which of ["first", "last"]) for (const gap of [60, 100]) scenarios.push({ id: `open ${word} (${k}), then ${gap} ms later the ${side} row's ${which} word`, meant: 0, run: "neighbour", k, word, side, which, gap });
  }
  scenarios.push({ id: "open Change, close it, then 60 ms later where the row below's write was", meant: 0, run: "closeThenBelow", k: "sortS", word: "Change" });
  // The 400 ms rule: open Change and close it again, then press File it on the same row. A press that begins under
  // 400 ms after the close writes nothing (one that begins at 350 and is released at 500 neither); from 400 ms on it
  // writes on its first activation.
  for (const [after, hold] of [[60, 0], [150, 0], [250, 0], [350, 0], [350, 150], [450, 0], [1500, 0], [5000, 0]]) {
    scenarios.push({ id: `open Change, close it, then File it pressed at ${after} ms${hold ? `, released at ${after + hold} ms` : ""}`, meant: after >= 400 ? 1 : 0, run: "afterClose", k: "sortS", word: "Change", after, hold });
  }
  for (const spot of ["hairline", "gap", "padding", "chip-gap", "under-chips"]) scenarios.push({ id: `a tap on the ${spot}`, meant: 0, run: "spot", k: "sortS", spot });
  scenarios.push({ id: "Enter held on Change", meant: 0, run: "heldEnter", k: "sortS", word: "Change" });
  scenarios.push({ id: "Enter held on Approve and publish", meant: 0, run: "heldEnter", k: "appr", word: "Approve and publish" });
  scenarios.push({ id: "Enter held on File it", meant: 1, run: "heldEnter", k: "sortS", word: "File it" });
  scenarios.push({ id: "Tab held from a row", meant: 0, run: "heldTab", k: "sortS" });
  for (const act of ["Back", "Forward", "resize to 1280 and back", "Ctrl/Cmd K"]) scenarios.push({ id: `${act} with a row open`, meant: 0, run: "around", k: "sortS", word: "Change", act });
  scenarios.push({ id: "File it, then a double tap on its toast's Dismiss", meant: 1, run: "toast", k: "sortS", word: "File it" });
  // WEB_E2E_QUICK=1 (while iterating): one gesture of each kind, light only. The full run is the proof.
  const QUICK = process.env.WEB_E2E_QUICK === "1";
  if (QUICK) scenarios.splice(0, scenarios.length, ...scenarios.filter((s, i, all) => all.findIndex((x) => x.run === s.run) === i));

  /** One gesture on one build: the writes it sent, what it left behind, the gaps the page saw, or what was missing. */
  async function gesture(p, origin, surface, s, touch = true) {
    await (s.run === "around" ? freshInboxInApp : freshInbox)(p, origin, surface);
    const name = T[s.k];
    await center(p, name);
    await frames(p);
    await sleep(STILL_MS);
    const t = await recorder(p);
    const words = await wordsOf(p, name);
    if (!words?.length) return { missing: `the row ${name} or its words` };
    const target = s.word ? words.find((w) => w.word.startsWith(s.word)) : words[0];
    if (!target) return { missing: `${s.word} on ${name}` };
    const tap = (x, y, hold = 0) => press(p, x, y, hold, touch);
    let gaps = [];
    if (s.run === "taps") {
      gaps = await taps(p, target.x, target.y, s.n, s.gap, touch);
    } else if (s.run === "neighbour") {
      const names = await rowNames(p);
      const at = names.indexOf(name);
      const nb = names[s.side === "above" ? at - 1 : at + 1];
      const nbWords = nb ? await wordsOf(p, nb) : null;
      if (!nbWords?.length) return { missing: `a row ${s.side} ${name} with words` };
      const aim = s.which === "first" ? nbWords[0] : nbWords[nbWords.length - 1];
      await tap(target.x, target.y);
      await sleep(s.gap);
      await tap(aim.x, aim.y);
    } else if (s.run === "closeThenBelow") {
      await tap(target.x, target.y);
      await settle(p, t);
      const names = await rowNames(p);
      const below = names[names.indexOf(name) + 1];
      const belowWords = below ? await wordsOf(p, below) : null;
      if (!belowWords?.length) return { missing: `a row below ${name} with a write` };
      const aim = belowWords[belowWords.length - 1];
      // Close it again (main: the menu closes on its button), then aim where the row below's write is drawn now.
      await tap(target.x, target.y);
      await sleep(60);
      await tap(aim.x, aim.y);
    } else if (s.run === "afterClose") {
      const fileIt = words.find((w) => w.word === "File it");
      if (!fileIt) return { missing: `File it on ${name}` };
      await tap(target.x, target.y);
      await settle(p, t);
      await sleep(STILL_MS);
      await p.evaluate(() => {
        window.__closedAt = null;
        window.addEventListener("click", () => (window.__closedAt ??= performance.now()), { capture: true, once: true });
        window.addEventListener("pointerdown", () => (window.__pressAt = performance.now()), { capture: true });
      });
      await tap(target.x, target.y);
      const from = Date.now();
      await sleep(Math.max(0, s.after - (Date.now() - from)));
      await tap(fileIt.x, fileIt.y, s.hold);
      gaps = [Math.round(await p.evaluate(() => window.__pressAt - window.__closedAt))];
    } else if (s.run === "spot") {
      if (s.spot === "chip-gap" || s.spot === "under-chips") {
        await tap(words[0].x, words[0].y);
        await settle(p, t);
        const at = await p.evaluate((which) => {
          const li = document.querySelector(".web-inbox-row.is-open") ?? document.querySelector('[role="menu"]');
          if (!li) return null;
          const chips = [...li.querySelectorAll(".web-inbox-choice > span, [role^='menuitem']")].map((c) => c.getBoundingClientRect());
          if (chips.length < 2) return null;
          if (which === "chip-gap") return { x: (chips[0].right + chips[1].left) / 2, y: chips[0].top + chips[0].height / 2 };
          const r = li.getBoundingClientRect();
          return { x: r.left + r.width - 12, y: r.bottom - 3 };
        }, s.spot);
        if (!at) return { missing: "two chips (or menu items) to aim between" };
        await sleep(STILL_MS);
        gaps = await taps(p, at.x, at.y, 2, 100, touch);
      } else {
        const spot = await p.evaluate(
          ([n, which]) => {
            const li = [...document.querySelectorAll(".web-inbox-col .web-inbox-row")].find((r) => r.querySelector(".web-inbox-name")?.textContent === n);
            const r = li.getBoundingClientRect();
            const btns = [...li.querySelectorAll(".web-inbox-acts .web-inbox-act, .web-inbox-strip-actions button")].map((b) => b.getBoundingClientRect());
            if (which === "hairline") return { x: r.left + r.width / 2, y: r.bottom - 0.5 };
            if (which === "padding") return { x: r.left + 4, y: r.top + r.height / 2 };
            if (which === "gap" && btns.length > 1) return { x: (btns[0].right + btns[1].left) / 2, y: btns[0].top + btns[0].height / 2 };
            return null;
          },
          [name, s.spot],
        );
        if (!spot) return { missing: `the ${s.spot} on ${name}` };
        gaps = await taps(p, spot.x, spot.y, 2, 100, touch);
      }
    } else if (s.run === "toast") {
      await tap(target.x, target.y);
      const close = p.locator(".toast .toast-close").last();
      await close.waitFor({ timeout: 8000 });
      const b = await close.boundingBox();
      gaps = await taps(p, b.x + b.width / 2, b.y + b.height / 2, 2, 100, touch);
    } else if (s.run === "heldEnter") {
      const focused = await p.evaluate(([x, y]) => {
        const b = document.elementFromPoint(x, y)?.closest("button");
        b?.focus();
        return !!b && document.activeElement === b;
      }, [target.x, target.y]);
      if (!focused) return { missing: `a button to focus at ${s.word}` };
      await p.keyboard.down("Enter");
      for (let i = 0; i < 8; i++) await p.keyboard.down("Enter");
      await p.keyboard.up("Enter");
    } else if (s.run === "heldTab") {
      await rowOf(p, name).locator(".web-inbox-open").focus();
      await p.keyboard.down("Tab");
      for (let i = 0; i < 12; i++) await p.keyboard.down("Tab");
      await p.keyboard.up("Tab");
    } else if (s.run === "around") {
      await tap(target.x, target.y);
      await settle(p, t);
      if (s.act === "Back") await p.goBack();
      else if (s.act === "Forward") {
        await p.goBack();
        await p.goForward();
      } else if (s.act.startsWith("resize")) {
        const size = p.viewportSize();
        await p.setViewportSize({ width: 1280, height: size.height });
        await frames(p);
        await p.setViewportSize(size);
      } else await p.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
    }
    await settle(p, t);
    return { writes: t.writes, gaps, left: await leftOver(p) };
  }

  /** The sheet over a page, closed by its handle, then the page's Helpful thumb pressed `after` ms later (held `hold`). */
  async function afterSheetClose(p, s, touch) {
    await freshInbox(p, ORIGIN, "sheet");
    await sleep(STILL_MS);
    const t = await recorder(p);
    const handle = await p.locator(".web-inbox-handle").boundingBox();
    const thumb = p.locator(".web-topbar button[aria-label='Helpful']").first();
    const tb = await thumb.boundingBox();
    if (!handle || !tb) return { missing: "the sheet's handle or the page's Helpful thumb" };
    await p.evaluate(() => {
      window.__closedAt = null;
      window.addEventListener("click", () => (window.__closedAt ??= performance.now()), { capture: true, once: true });
      window.addEventListener("pointerdown", () => (window.__pressAt = performance.now()), { capture: true });
    });
    await press(p, handle.x + handle.width / 2, handle.y + handle.height - 10, 0, touch);
    const from = Date.now();
    await sleep(Math.max(0, s.after - (Date.now() - from)));
    await press(p, tb.x + tb.width / 2, tb.y + tb.height / 2, s.hold, touch);
    await settle(p, t);
    const gap = Math.round(await p.evaluate(() => window.__pressAt - window.__closedAt));
    return { writes: t.writes, gaps: [gap], left: await leftOver(p) };
  }
  const sheetCloses = [[60, 0], [150, 0], [250, 0], [350, 0], [350, 150], [450, 0], [1500, 0], [5000, 0]].map(([after, hold]) => ({
    id: `close the sheet by its handle, then the page's Helpful pressed at ${after} ms${hold ? `, released at ${after + hold} ms` : ""}`,
    meant: after >= 400 ? 1 : 0,
    after,
    hold,
  }));

  const table = [];
  /** Records one result and checks it: the meant writes only, never more than main, and whatever the gesture left. */
  const judge = (mode, where, s, r, main) => {
    check(`${mode}, ${where}: ${s.id}: the gesture found its target`, !r.missing, r.missing ?? "");
    if (main) check(`${mode}, ${where}: ${s.id}: …and so did main's replay`, !main.missing, main.missing ?? "");
    const mainN = main ? main.writes.length : null;
    // A timed press says which side of 400 ms the page saw it on: a run whose own lag moved it across fails.
    if (s.after !== undefined) check(`${mode}, ${where}: ${s.id}: …the page saw the press ${r.gaps[0]} ms after the move, on the asked side of 400`, s.after >= 400 ? r.gaps[0] >= 400 : r.gaps[0] < 400, `${r.gaps[0]} ms`);
    table.push({ mode, where, id: s.id, main: mainN, branch: r.writes.length, gaps: r.gaps });
    check(
      `${mode}, ${where}: ${s.id}: ${s.meant ? "only the meant write" : "nothing"} is sent${mainN === null ? "" : `, never more than main (${mainN})`}`,
      r.writes.length === s.meant && (mainN === null || r.writes.length <= Math.max(mainN, s.meant)),
      `${r.writes.join(", ") || "no writes"}${r.gaps?.length ? `; gaps ${r.gaps.join("/")} ms` : ""}`,
    );
    if (s.run === "around") check(`${mode}, ${where}: …after ${s.act}, nothing is left open, inert or focused on a write`, r.left.open === 0 && r.left.menus === 0 && r.left.inert === 0 && !r.left.focusOnWrite, JSON.stringify(r.left));
  };
  const probe = async (mode, touch) => {
    const ctxs = [];
    const width = touch ? 390 : 699;
    const open = async (origin, label, watchIt) => {
      const c = await newContext({ mode, width, touch });
      ctxs.push(c);
      return signIn(c, label, origin, watchIt);
    };
    const kind = touch ? mode : `${mode}, mouse at 699`;
    const pages = { list: await open(ORIGIN, `probe-list-${kind}`, true), sheet: await open(ORIGIN, `probe-sheet-${kind}`, true), main: mainServer ? await open(MAIN_ORIGIN, `probe-main-${kind}`, false) : null };
    // With a mouse: the 400 ms rule's gestures (the touch runs replay every gesture).
    const these = touch ? scenarios : scenarios.filter((s) => s.run === "afterClose" || s.run === "taps");
    for (const s of these) {
      const [list, sheetR, main] = await Promise.all([gesture(pages.list, ORIGIN, "list", s, touch), gesture(pages.sheet, ORIGIN, "sheet", s, touch), pages.main ? gesture(pages.main, MAIN_ORIGIN, "list", s, touch) : null]);
      judge(kind, "list", s, list, main);
      judge(kind, "sheet", s, sheetR, main);
    }
    for (const s of sheetCloses) judge(kind, "sheet", s, await afterSheetClose(pages.sheet, s, touch), null);
    // A double (and triple) tap on the dim above the sheet, over the page's helpful thumbs: the first tap closes the
    // sheet, the next begin under 400 ms later and do nothing, on the page or anywhere.
    for (const n of [2, 3]) {
      const p = pages.sheet;
      await freshInbox(p, ORIGIN, "sheet");
      await sleep(STILL_MS);
      const t = await recorder(p);
      const thumb = await p.locator(".web-topbar button[aria-label='Helpful']").first().boundingBox();
      check(`${kind}: the page's Helpful thumb is there, under the dim`, !!thumb);
      const gaps = await taps(p, thumb.x + thumb.width / 2, thumb.y + thumb.height / 2, n, 120, touch);
      await settle(p, t);
      const left = await leftOver(p);
      table.push({ mode: kind, where: "sheet", id: `${n === 2 ? "double" : "triple"} tap on the dim, over the page's thumbs`, main: null, branch: t.writes.length, gaps });
      check(`${kind}: a ${n === 2 ? "double" : "triple"} tap on the dim over the page's thumbs closes the sheet and sends nothing`, !left.sheet && t.writes.length === 0 && left.inert === 0, `${t.writes.join(", ") || "no writes"}; ${JSON.stringify(left)}`);
    }
    // A double tap on the sidebar's Inbox over a page: the sheet opens, and the second tap does nothing (it would
    // land on the dim and close it again).
    for (const gap of [60, 150, 350]) {
      const p = pages.sheet;
      await p.goto(`${ORIGIN}/v/demo-vault/n/${sheetDoc}`, { waitUntil: "load" });
      await p.locator(".web-topbar .web-sheet-open").first().waitFor({ timeout: 15000 });
      await openSidebar(p, touch);
      await sleep(STILL_MS);
      const t = await recorder(p);
      const b = await sideRow(p, "Inbox").boundingBox();
      check(`${kind}: the sidebar's Inbox row is there`, !!b);
      const gaps = await taps(p, b.x + b.width / 2, b.y + b.height / 2, 2, gap, touch);
      await settle(p, t);
      const left = await leftOver(p);
      table.push({ mode: kind, where: "sheet", id: `double tap on the sidebar's Inbox over a page at ${gap} ms`, main: null, branch: t.writes.length, gaps });
      check(`${kind}: a double tap on the sidebar's Inbox at ${gap} ms opens the sheet, which stays open, and sends nothing`, left.sheet && t.writes.length === 0, `${t.writes.join(", ") || "no writes"}; ${JSON.stringify(left)}`);
    }
    for (const c of ctxs) await c.close();
  };
  await probe("light", true);
  if (!QUICK) {
    await probe("dark", true);
    await probe("light", false);
  }
  writeFileSync(join(SHOTS, "write-counts.json"), JSON.stringify(table, null, 1));
  const worse = table.filter((r) => r.main !== null && r.branch > r.main && !(r.branch === 1 && /File it|Still accurate/.test(r.id)));
  check(`the probe: ${table.length} gestures, this branch never writes where main does not`, worse.length === 0, worse.map((r) => `${r.mode} ${r.where} ${r.id}: ${r.branch} vs ${r.main}`).join(" | "));
  const mainExtra = table.filter((r) => r.main !== null && r.main > r.branch);
  console.log(`main sent more writes than this branch in ${mainExtra.length} gestures:`);
  for (const r of mainExtra.filter((x) => x.mode === "light" && x.where === "list")) console.log(`  ${r.id}: main ${r.main}, branch ${r.branch}`);

  // ── 4b. Slow writes and another tab: a written row's done marker stays in the list it was written from ──
  // Each write is held at the browser until the tab is switched, then answered: the new tab draws no done row, and
  // its rows are as many as its count says.
  {
    const c = await newContext({ mode: "light" });
    const p = await signIn(c, "slow-writes");
    const slow = [
      { label: "File it", tab: "To approve", re: /\/property$/, act: async () => rowOf(p, T.sortS).getByRole("button", { name: "File it", exact: true }).tap() },
      {
        label: "Leave without a type",
        tab: "To approve",
        re: /\/inbox$/,
        act: async () => {
          await rowOf(p, T.sortN).getByRole("button", { name: "Choose type" }).tap();
          await rowOf(p, T.sortN).getByRole("button", { name: "Leave without a type" }).tap();
          await sleep(STILL_MS);
          await rowOf(p, T.sortN).getByRole("button", { name: "Leave it without a type" }).tap();
        },
      },
      {
        label: "Snooze",
        tab: "To sort",
        re: /\/review$/,
        act: async () => {
          await rowOf(p, T.check).getByRole("button", { name: "Snooze" }).tap();
          await rowOf(p, T.check).getByRole("button", { name: "7 days" }).tap();
          await sleep(STILL_MS);
          await rowOf(p, T.check).getByRole("button", { name: "Snooze 7 days" }).tap();
        },
      },
      { label: "Still accurate", tab: "To sort", re: /\/review$/, act: async () => rowOf(p, T.check).getByRole("button", { name: "Still accurate", exact: true }).tap() },
      {
        label: "Publish",
        tab: "To sort",
        re: /\/approvals$/,
        act: async () => {
          await rowOf(p, T.appr).getByRole("button", { name: "Approve and publish" }).tap();
          await rowOf(p, T.appr).getByRole("button", { name: "Publish", exact: true }).tap();
        },
      },
    ];
    for (const w of slow) {
      await freshInbox(p, ORIGIN, "list");
      const name = { "File it": T.sortS, "Leave without a type": T.sortN, Snooze: T.check, "Still accurate": T.check, Publish: T.appr }[w.label];
      await center(p, name);
      await sleep(STILL_MS);
      let release;
      const held = new Promise((r) => (release = r));
      const handler = async (route) => {
        if (route.request().method() === "GET") return route.continue();
        await held;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revision: "0".repeat(64), changed: true }) });
      };
      const pattern = new RegExp(`/api/notes/[^/]+${w.re.source}`);
      await p.route(pattern, handler);
      const sentReq = p.waitForRequest((r) => r.method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
      await w.act();
      await sentReq;
      await p.locator('.web-inbox-col [role="tab"]', { hasText: w.tab }).tap();
      release();
      await p.waitForResponse((r) => r.request().method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
      await frames(p);
      await frames(p);
      const after = await p.evaluate((tabName) => {
        const tab = [...document.querySelectorAll('.web-inbox-col [role="tab"]')].find((t) => t.textContent.includes(tabName));
        return {
          selected: tab?.getAttribute("aria-selected"),
          count: Number(tab?.querySelector(".web-inbox-tab-count")?.textContent ?? -1),
          rows: document.querySelectorAll(".web-inbox-col .web-inbox-row").length,
          done: document.querySelectorAll(".web-inbox-col .web-inbox-row.is-done").length,
          names: [...document.querySelectorAll(".web-inbox-col .web-inbox-name")].map((n) => n.textContent),
        };
      }, w.tab);
      check(
        `${w.label} answered after a switch to ${w.tab}: no done row there, its rows as many as its count, the written page not drawn there`,
        after.selected === "true" && after.done === 0 && after.rows === after.count && !after.names.includes(name),
        JSON.stringify({ ...after, names: after.names.length }),
      );
      await p.unroute(pattern, handler);
    }
    await c.close();
  }

  // ── 4c. What the phone Inbox sends and says, against main's row menus ─────
  // Serenity at 390 with touch and at 699 with a mouse: main's phone Inbox has row menus where this one opens choices
  // in the row, so the gestures differ, and what is compared is what they end in. Escape gives focus back to the
  // row's Change control (main: its menu button); Choose type's first choice and File it send the same request and
  // show the same toast as main's menu pick and File it. The writes are answered by the browser.
  if (mainServer) {
    for (const [width, touch] of [
      [390, true],
      [699, false],
    ]) {
      const tag = `Serenity at ${width} (${touch ? "touch" : "mouse"})`;
      const ctxs = {};
      const pages = {};
      const sent = { branch: [], main: [] };
      for (const [who, origin] of [
        ["branch", ORIGIN],
        ["main", MAIN_ORIGIN],
      ]) {
        ctxs[who] = await newContext({ width, touch });
        pages[who] = await signIn(ctxs[who], `${tag}-${who}-acts`, origin, who === "branch");
        const p = pages[who];
        await p.route(/\/api\/notes\/[^/]+\/property$/, (route) =>
          route.request().method() === "PUT" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revision: "0".repeat(64), changed: true }) }) : route.continue(),
        );
        p.on("request", (r) => {
          if (r.method() !== "GET" && /\/api\/notes\//.test(r.url()) && !/\/(reads|view)$/.test(new URL(r.url()).pathname)) sent[who].push(`${r.method()} ${new URL(r.url()).pathname} ${r.postData() ?? ""}`);
        });
        await freshInbox(p, origin, "list");
      }
      check(`${tag}: this branch draws the phone Inbox, main its own`, (await pages.branch.locator(".web-inbox-col.is-phone").count()) === 1 && (await pages.main.locator(".web-inbox-col.is-phone").count()) === 0);
      // The rows by name: an open phone row's reason line reads "File under…", so a row found by its words would
      // turn into the next one the moment it opens.
      const firstName = async (words) => text(inbox(pages.main).locator(".web-inbox-row", { hasText: words }).first().locator(".web-inbox-name"));
      const sortName = await firstName("Looks like");
      const bareName = await firstName("No type yet");
      const sortRow = (p) => rowOf(p, sortName);
      const bare = (p) => rowOf(p, bareName);
      // Escape.
      const backOn = {};
      {
        const p = pages.branch;
        await hit(sortRow(p).getByRole("button", { name: "Change", exact: true }));
        await sortRow(p).locator(".web-inbox-choice").first().focus();
        await p.keyboard.press("Escape");
        backOn.branch = await p.evaluate(() => {
          const a = document.activeElement;
          return a?.matches(".web-inbox-act.is-trigger") ? `${a.textContent.trim()} on ${a.closest(".web-inbox-row").querySelector(".web-inbox-name").textContent}` : (a?.tagName ?? "none");
        });
      }
      {
        const p = pages.main;
        await hit(sortRow(p).getByRole("button", { name: /^Change the type/ }));
        const menu = p.getByRole("menu");
        await menu.waitFor({ timeout: 5000 });
        await menu.locator('[role^="menuitem"]').first().focus();
        await p.keyboard.press("Escape");
        await menu.waitFor({ state: "detached", timeout: 5000 });
        backOn.main = await p.evaluate(() => (document.activeElement?.getAttribute("aria-label") ?? "").replace(/^Change the type for /, "Change on "));
      }
      check(`${tag}: Escape closes the row's choices and gives focus back to that row's Change, as main's menu gives it back to its button`, backOn.branch === backOn.main && /^Change on /.test(backOn.branch), `${backOn.branch} | main: ${backOn.main}`);
      // A pick, and File it: what each sends and says.
      const said = { branch: "", main: "" };
      for (const [label, act] of [
        [
          "Choose type's first choice",
          {
            branch: async (p) => {
              await freshInbox(p, ORIGIN, "list");
              await hit(bare(p).getByRole("button", { name: "Choose type" }));
              const first = bare(p).locator(".web-inbox-choice").first();
              const type = (await first.textContent()).trim();
              await hit(first);
              await sleep(STILL_MS);
              await hit(bare(p).getByRole("button", { name: `File as ${type}` }));
            },
            main: async (p) => {
              await freshInbox(p, MAIN_ORIGIN, "list");
              await hit(bare(p).getByRole("button", { name: /^Choose a type/ }));
              await hit(p.getByRole("menu").locator('[role="menuitem"]').first());
            },
          },
        ],
        [
          "File it",
          {
            branch: async (p) => {
              await freshInbox(p, ORIGIN, "list");
              await hit(sortRow(p).getByRole("button", { name: "File it", exact: true }));
            },
            main: async (p) => {
              await freshInbox(p, MAIN_ORIGIN, "list");
              await hit(sortRow(p).getByRole("button", { name: "File it", exact: true }));
            },
          },
        ],
      ]) {
        for (const who of ["branch", "main"]) {
          const p = pages[who];
          const before = sent[who].length;
          await act[who](p);
          const t = p.locator(".toast").first();
          await t.waitFor({ timeout: 5000 });
          said[who] = `${sent[who].slice(before).join(", ")} → "${await text(t)}"`;
          await hit(p.locator(".toast .toast-close").first());
          await t.waitFor({ state: "detached", timeout: 5000 });
        }
        check(`${tag}: ${label} sends what main's menu pick or File it sends, and says what it says`, said.branch === said.main && /^PUT \/api\/notes\/[^/]+\/property \{"key":"type"/.test(said.branch), `${said.branch} | main: ${said.main}`);
      }
      await ctxs.branch.close();
      await ctxs.main.close();
    }
  }

  // ── 5. Pictures, while the data is as seeded (the boards beside them are drawn at the end) ──
  // The picked mockup of the row actions (option A), drawn from its HTML.
  const mock = await browser.newPage({ viewport: { width: 760, height: 560 }, deviceScaleFactor: 2 });
  await mock.goto(`file://${join(designDir, "phone-row-actions-options.html")}`);
  // The mockup was drawn inside a host page that defines these; alone it would fall back to the browser's serif.
  await mock.addStyleTag({ content: ":root { --font-sans: -apple-system, system-ui, sans-serif; --foreground: #1d1c1a; --muted-foreground: #77746f; --border: #dedbd6; } body { margin: 16px; background: #fff; }" });
  await mock.locator(".opt").first().screenshot({ path: join(SHOTS, "mockup-row-actions-a.png") });
  await mock.close();
  const shotPage = await newContext({ mode: "light" });
  const sp = await signIn(shotPage, "pictures");
  await freshInbox(sp, ORIGIN, "sheet");
  await sp.screenshot({ path: join(SHOTS, "phone-inbox-sheet-board-390-light.png") });
  const openName = T.sortS;
  await sp.evaluate(() => document.querySelector(".web-inbox-col .web-list")?.scrollTo(0, 0));
  await rowOf(sp, openName).getByRole("button", { name: "Change" }).tap();
  await rowOf(sp, openName).locator(".web-inbox-choice").nth(1).tap();
  await sp.screenshot({ path: join(SHOTS, "phone-inbox-sheet-open-390-light.png") });
  await shotPage.close();

  // ── 6. The real writes ─────────────────────────────────────────────────────
  const live = await newContext({ mode: "light" });
  const lp = await signIn(live, "writes");
  const sent = [];
  lp.on("request", (r) => {
    const u = new URL(r.url());
    if (r.method() !== "GET" && /\/api\/notes\/[^/]+\/(property|inbox|review|approvals)$/.test(u.pathname)) sent.push(`${r.method()} ${u.pathname.replace(/[0-9a-f-]{36}/g, "<id>")} ${r.postData() ?? ""}`);
  });
  const typeOf = async (n) => (await one(`SELECT ni.content FROM notes n JOIN note_index ni ON ni.doc_id = n.id WHERE n.vault_id = $1 AND n.rel_path LIKE $2`, [vault.id, `%/${n}.md`]))?.content.match(/^type:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const untilType = async (n, want) => {
    for (const end = Date.now() + 15000; Date.now() < end; ) {
      if ((await typeOf(n)) === want) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };
  const toastOk = async (p, re) => {
    const tt = p.locator(".toast").last();
    await tt.waitFor({ timeout: 8000 });
    const words = await text(tt);
    const close = tt.locator(".toast-close");
    const box = await close.boundingBox();
    const onTop = await p.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest(".toast"), [box.x + box.width / 2, box.y + box.height / 2]);
    await close.tap();
    await tt.waitFor({ state: "detached", timeout: 5000 });
    return re.test(words) && onTop;
  };
  // File it, in the sheet.
  await freshInbox(lp, ORIGIN, "sheet");
  const fileName = T.sortS;
  const suggested = sort.items.find((i) => i.relPath.endsWith(`/${fileName}.md`) || i.relPath === `${fileName}.md`)?.suggestion?.type;
  const heightBefore = (await rowOf(lp, fileName).boundingBox()).height;
  await center(lp, fileName);
  await rowOf(lp, fileName).getByRole("button", { name: "File it", exact: true }).tap();
  check("File it, in the sheet: the toast shows over the sheet, and its Dismiss is what a tap there reaches", await toastOk(lp, /^Filed “/), "");
  check("…it sent one PUT of the type", sent.length === 1 && sent[0].includes(`"key":"type"`) && sent[0].includes(JSON.stringify(suggested)), sent.join(", "));
  const done = await rowOf(lp, fileName).evaluate((li) => ({ cls: li.className, reason: li.querySelector(".web-inbox-reason").textContent, inert: li.querySelector(".web-inbox-hand")?.inert, h: li.getBoundingClientRect().height }));
  check("…the row stays where it was, at its height, done: “Filed under …”, nothing on it to tap", /is-done/.test(done.cls) && /^Filed under /.test(done.reason) && done.inert === true && Math.abs(done.h - heightBefore) < 1, JSON.stringify(done));
  check("…and the page has its type in the database", await untilType(fileName, suggested));
  await lp.screenshot({ path: join(SHOTS, "phone-inbox-sheet-filed-390-light.png") });
  // A chip and its confirm (another type), in the full-screen list.
  await freshInbox(lp, ORIGIN, "list");
  const chooseName = T.sortN;
  await center(lp, chooseName);
  await rowOf(lp, chooseName).getByRole("button", { name: "Choose type" }).tap();
  const pickBtn = rowOf(lp, chooseName).locator(".web-inbox-choice").first();
  const pickType = (await pickBtn.textContent()).trim();
  await pickBtn.tap();
  const tallOpen = (await rowOf(lp, chooseName).boundingBox()).height;
  sent.length = 0;
  await sleep(STILL_MS);
  await rowOf(lp, chooseName).getByRole("button", { name: `File as ${pickType}` }).tap();
  check("Choose type, a chip, then its confirm: one PUT of that type", await toastOk(lp, /^Filed “/), "");
  check("…the request", sent.length === 1 && sent[0].includes(`"key":"type"`), sent.join(", "));
  check("…the row stays open and done, at the height it had, so nothing under the finger moved", Math.abs((await rowOf(lp, chooseName).boundingBox()).height - tallOpen) < 1);
  check("…and the database has it", await untilType(chooseName, pickType.toLowerCase()) || (await untilType(chooseName, pickType)));
  // Leave without a type.
  const leaveName = sort.items.map((i) => i.relPath.split("/").pop().replace(/\.md$/, "")).find((n) => n !== fileName && n !== chooseName && !sort.items.find((i) => i.relPath.endsWith(`/${n}.md`))?.suggestion);
  check("there is another page with no type to leave without one", !!leaveName);
  await center(lp, leaveName);
  await rowOf(lp, leaveName).getByRole("button", { name: /^(Choose type|Change)$/ }).tap();
  await rowOf(lp, leaveName).getByRole("button", { name: "Leave without a type" }).tap();
  sent.length = 0;
  await sleep(STILL_MS);
  await rowOf(lp, leaveName).getByRole("button", { name: "Leave it without a type" }).tap();
  check("Leave without a type, then its confirm: one PUT to this person's Inbox", (await toastOk(lp, /^Left “/)) && sent.length === 1 && /\/inbox \{"dismissed":true\}/.test(sent[0]), sent.join(", "));
  // Snooze 14 days, Still accurate.
  const checks = feed.items.filter((i) => !i.request && i.state !== "in_review").map((i) => i.relPath.split("/").pop().replace(/\.md$/, ""));
  await lp.locator('.web-inbox-col [role="tab"]', { hasText: "To approve" }).tap();
  await rowOf(lp, checks[0]).waitFor();
  await center(lp, checks[0]);
  await rowOf(lp, checks[0]).getByRole("button", { name: "Snooze" }).tap();
  await rowOf(lp, checks[0]).getByRole("button", { name: "14 days" }).tap();
  sent.length = 0;
  await sleep(STILL_MS);
  await rowOf(lp, checks[0]).getByRole("button", { name: "Snooze 14 days" }).tap();
  check("Snooze, 14 days, then its confirm: one POST of a 14 day snooze", (await toastOk(lp, /^Snoozed “/)) && sent.length === 1 && /\/review \{"action":"snooze","days":14\}/.test(sent[0]), sent.join(", "));
  await center(lp, checks[1]);
  sent.length = 0;
  // Right after another row's write (it settled in place, so nothing moved), a write acts on the first tap.
  await rowOf(lp, checks[1]).getByRole("button", { name: "Still accurate", exact: true }).tap();
  check("Still accurate: one POST", (await toastOk(lp, /still accurate/)) && sent.length === 1 && /\/review \{"action":"still_accurate"\}/.test(sent[0]), sent.join(", "));
  const reviewed = await one(`SELECT count(*)::int AS n FROM note_reviews r JOIN notes n ON n.id = r.doc_id WHERE n.vault_id = $1 AND n.rel_path LIKE $2`, [vault.id, `%/${checks[1]}.md`]);
  check("…recorded in the database", reviewed.n >= 1, JSON.stringify(reviewed));
  // Approve and publish asks first; Publish approves.
  const apprName = T.appr;
  await lp.locator('.web-inbox-col [role="tab"]', { hasText: "All" }).tap();
  await rowOf(lp, apprName).waitFor();
  await center(lp, apprName);
  await sleep(STILL_MS);
  const askAt = (await wordsOf(lp, apprName))[0];
  await rowOf(lp, apprName).getByRole("button", { name: "Approve and publish" }).tap();
  const ask = await rowOf(lp, apprName).evaluate((li) => ({ q: li.querySelector(".web-inbox-ask")?.textContent, btns: [...li.querySelectorAll(".web-inbox-act")].map((b) => ({ t: b.textContent.trim(), l: b.getBoundingClientRect().left })) }));
  check("Approve and publish asks first: “Publish this version?” where it was, Cancel and Publish at the line's end", ask.q === "Publish this version?" && ask.btns.map((b) => b.t).join(",") === "Cancel,Publish" && ask.btns[0].l > askAt.x + askAt.w / 2, JSON.stringify(ask));
  sent.length = 0;
  await rowOf(lp, apprName).getByRole("button", { name: "Publish", exact: true }).tap();
  check("…Publish approves it", (await toastOk(lp, /^Approved and published/)) && sent.length === 1 && /\/approvals /.test(sent[0]), sent.join(", "));
  const approved = await one(`SELECT count(*)::int AS n FROM note_approvals a JOIN notes n ON n.id = a.doc_id WHERE n.vault_id = $1 AND n.rel_path LIKE $2`, [vault.id, `%/${apprName}.md`]);
  check("…in the database", approved.n >= 1);

  // A row filed elsewhere while it is open goes away cleanly: its choices close, nothing is left open or focused on
  // a write.
  await freshInbox(lp, ORIGIN, "list");
  const goneName = (await rowNames(lp)).find((n) => n !== fileName && n !== chooseName && n !== leaveName && sort.items.some((i) => i.relPath.endsWith(`/${n}.md`)));
  check("there is another page to sort to file elsewhere", !!goneName);
  {
    await center(lp, goneName);
    await rowOf(lp, goneName).getByRole("button", { name: /^(Change|Choose type)$/ }).tap();
    await rowOf(lp, goneName).locator(".web-inbox-choice").first().focus();
    const goneDoc = await docOf(goneName);
    // Elsewhere (another tab, an agent): the page gets a type, and a new page makes the app read the list again.
    await live.request.put(`${ORIGIN}/api/notes/${goneDoc}/property`, { data: { key: "type", value: "doc" } });
    await live.request.post(`${ORIGIN}/api/notes`, { data: { vaultId: vault.id, relPath: `Probe ${Date.now()}.md` } });
    await rowOf(lp, goneName).waitFor({ state: "detached", timeout: 20000 });
    const left = await leftOver(lp);
    const focus = await lp.evaluate(() => document.activeElement?.getAttribute("role") ?? document.activeElement?.tagName);
    check("a row filed elsewhere while open leaves the list cleanly: nothing open, inert or focused on a write; focus on the tab", left.open === 0 && left.inert === 0 && !left.focusOnWrite && focus === "tab", `${JSON.stringify(left)} focus ${focus}`);
  }
  await live.close();

  // ── 7. The boards beside what was built ──
  const png = (f) => `data:image/png;base64,${readFileSync(f).toString("base64")}`;
  const board = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const compose = (spec) =>
    board.evaluate(async ({ left, right, title }) => {
      const load = (u) =>
        new Promise((r) => {
          const i = new Image();
          i.onload = () => r(i);
          i.src = u;
        });
      const pad = 40;
      const head = 70;
      const band = 34;
      const H = 1700;
      const L = await load(left.url);
      const R = await load(right.url);
      const [sx, sy, sw, sh] = left.box ?? [0, 0, L.width, L.height];
      const lw = Math.round((sw * H) / sh);
      const rw = Math.round((R.width * H) / R.height);
      const c = Object.assign(document.createElement("canvas"), { width: pad * 3 + lw + rw, height: head + band + H + pad });
      const g = c.getContext("2d");
      g.fillStyle = "#ebe7e0";
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = "#19171c";
      g.font = "600 30px Inter, -apple-system, sans-serif";
      g.fillText(title[0], pad, 48);
      g.fillText(title[1], pad * 2 + lw, 48);
      g.font = "500 20px Inter, -apple-system, sans-serif";
      g.fillStyle = "#4e4954";
      g.fillText(left.label, pad, head + band - 10);
      g.fillText(right.label, pad * 2 + lw, head + band - 10);
      g.drawImage(L, sx, sy, sw, sh, pad, head + band, lw, H);
      g.drawImage(R, 0, 0, R.width, R.height, pad * 2 + lw, head + band, rw, H);
      return c.toDataURL("image/png");
    }, spec);
  let data = await compose({
    title: ["Picked board (option 3, 390)", "Built (demo workspace)"],
    left: { url: png(join(designDir, "list-panel-phone-light.png")), label: "Peek sheet: the Inbox over the open page", box: [1729, 310, 782, 1563] },
    right: { url: png(join(SHOTS, "phone-inbox-sheet-board-390-light.png")), label: `The sheet over “${SHEET_PAGE}”` },
  });
  writeFileSync(join(SHOTS, "sxs-phone-inbox-sheet-390-light.png"), Buffer.from(data.split(",")[1], "base64"));
  data = await compose({
    title: ["Picked mockup (row actions, option A)", "Built (demo workspace)"],
    left: { url: png(join(SHOTS, "mockup-row-actions-a.png")), label: "Opens inside the row" },
    right: { url: png(join(SHOTS, "phone-inbox-sheet-open-390-light.png")), label: "Change open, a chip picked, its confirm beside Change" },
  });
  writeFileSync(join(SHOTS, "sxs-phone-inbox-row-390-light.png"), Buffer.from(data.split(",")[1], "base64"));
  await board.close();
  for (const f of ["sxs-phone-inbox-sheet-390-light.png", "sxs-phone-inbox-row-390-light.png"]) check(`${f} is written`, existsSync(join(SHOTS, f)));
  if (process.env.WEB_E2E_COPY_PROOF === "1") {
    const proof = join(designDir, "proof");
    for (const f of [
      "sxs-phone-inbox-sheet-390-light.png",
      "sxs-phone-inbox-row-390-light.png",
      "phone-inbox-review-390-light.png",
      "phone-inbox-review-390-dark.png",
      "phone-inbox-picked-390-light.png",
      "phone-inbox-picked-390-dark.png",
      "phone-inbox-sheet-390-light.png",
      "phone-inbox-sheet-390-dark.png",
      "phone-inbox-sheet-filed-390-light.png",
    ])
      copyFileSync(join(SHOTS, f), join(proof, f));
  }
  for (const m of Object.keys(lowest)) console.log(`lowest contrast, ${m}: text ${lowest[m].text.toFixed(2)}:1, icons ${lowest[m].icon.toFixed(2)}:1, handle ${lowest[m].handle.toFixed(2)}:1`);
  check("no page or console errors, no layout problems", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  for (const s of servers) console.error(`--- server ${s.origin}, last lines:\n${s.log.split("\n").slice(-30).join("\n")}`);
  exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  await cleanup();
}
console.log(exitCode === 0 ? `ALL PASS: ${passes} checks (shots in ${SHOTS})` : `FAILED after ${passes} passing checks`);
process.exit(exitCode);
