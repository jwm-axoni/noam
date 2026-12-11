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
//    writes. A gesture whose target is not there fails. Then (4b) each write is held at the browser while its row
//    and a neighbour are tried, and presses land 50 to 450 ms after the answer on the rows around it (the answer
//    moves no row); a re-read takes out or adds a page above the finger and a press 60 to 450 ms later writes only
//    from 400 ms; a write answered after a tab switch draws no done row in the new tab, whether or not that tab lists
//    the page. And (against main's build) Serenity's phone Inbox sends and says what main's row menus do.
// 6. The real writes, last: File it, a chip and its confirm, Leave without a type, Snooze, Still accurate and
//    Publish do what they say (the request and the database), toasts show over the sheet and their Dismiss works,
//    a row filed elsewhere while open goes away cleanly.
// Every screenshot runs the shared layout check (web-e2e-layout.mjs). Fails on any page or console error.
// Screenshots go to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-inbox-phone); WEB_E2E_COPY_PROOF=1 also copies
// the README's proof pictures into docs/design/serenity-refresh/proof/.
//
// Env: DATABASE_URL (a scratch db, made if missing; it is WIPED), WEB_E2E_PORT (4465; main's server takes the port
// two above), WEB_E2E_MAIN_WEB. While iterating only: WEB_E2E_SKIP_SAME=1 skips step 3, WEB_E2E_QUICK=1 runs one
// gesture of each kind in light, WEB_E2E_ONLY=class,reread,slow runs only those parts of 4b, WEB_E2E_KEEP_GOING=1
// counts a failed check and goes on (for a mutated build). Postgres is shared: the run waits up to 90 s for enough free connections and, on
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
let fails = 0;
/** WEB_E2E_KEEP_GOING=1: a failed check is counted and the run goes on (to see every case a mutated build fails). */
const KEEP_GOING = process.env.WEB_E2E_KEEP_GOING === "1";
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) {
    fails++;
    if (!KEEP_GOING) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
    return;
  }
  passes++;
}
/**
 * WEB_E2E_ONLY (while iterating, and for the mutation runs): the rows are read, then only these, comma separated:
 * `class` (slow writes), `reread`, `slow` (another tab), `under` (what is under the finger), `busy` (a busy row's
 * contrast), `life` (the watcher only while the Inbox is on the screen), `focus` (Tab round the sheet), `drawers` (the
 * other drawers' Tab, against main), `clicks` (a press lasts until its own click: review round 6); `1` runs the first
 * three. Inside `under`: WEB_E2E_UNDER names the sources to run
 * (`search,toast,…`), WEB_E2E_UNDER_AT the press times in ms for all of them (`380,395`) and WEB_E2E_UNDER_REPEAT how
 * many times each time is replayed (round 5's 60 Search-close replays).
 */
const ONLY = process.env.WEB_E2E_ONLY ? new Set(process.env.WEB_E2E_ONLY === "1" ? ["class", "reread", "slow"] : process.env.WEB_E2E_ONLY.split(",")) : null;
class OnlyDone extends Error {}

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
/**
 * A tap with touch, a click with a mouse. A tap is the same finger `press` puts down (one CDP session for every
 * touch): Playwright's own tap, mixed with it, once hung for 30 s waiting on its touch.
 */
async function hit(loc) {
  const page = loc.page();
  if (!(await isTouch(page))) return loc.click();
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  if (!b) throw new Error(`nothing to tap at ${loc}`);
  await press(page, b.x + b.width / 2, b.y + b.height / 2, 0, true);
}
const cdpOf = new WeakMap();
/** The page's one CDP session for touches. */
async function fingerOf(page) {
  if (!cdpOf.has(page)) cdpOf.set(page, await page.context().newCDPSession(page));
  return cdpOf.get(page);
}
/** A finger (or the mouse) put down at x, y and lifted `hold` ms later. */
async function press(page, x, y, hold, touch) {
  if (touch) {
    const cdp = await fingerOf(page);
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
  const t = { pending: 0, writes: [], docs: [] };
  page.on("request", (r) => {
    t.pending++;
    const u = new URL(r.url());
    if (r.method() !== "GET" && u.pathname.startsWith("/api/") && !NOT_A_WRITE.test(u.pathname)) {
      t.writes.push(`${r.method()} ${u.pathname.replace(/[0-9a-f-]{36}/g, "<id>")} ${r.postData() ?? ""}`);
      t.docs.push(/\/api\/notes\/([^/]+)\//.exec(u.pathname)?.[1] ?? null);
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
/** The page a write request goes to (`/api/notes/<id>/…`), or null. */
const docOfRequest = (req) => /\/api\/notes\/([^/]+)\//.exec(new URL(req.url()).pathname)?.[1] ?? null;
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

/**
 * What is under a spot: the row (its key) and whether it is a write word, read just before a press lands. A write
 * word of the desktop column (main's strip: File it, Still accurate) counts too, for a rotation past 700 px.
 */
const under = (p, at) =>
  p.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    const li = el?.closest(".web-inbox-row");
    const word = el?.closest(".web-inbox-act");
    const strip = el?.closest(".web-inbox-strip-actions .primary-soft");
    const name = li?.querySelector(".web-inbox-name")?.textContent ?? null;
    if (strip) return { key: li?.dataset.key ?? null, name, word: strip.textContent.trim(), writes: !strip.disabled && /^(File it|Still accurate)$/.test(strip.textContent.trim()), desktop: true };
    return { key: li?.dataset.key ?? null, name, word: word ? word.textContent.trim() : null, writes: !!word?.matches(".is-main:not(.is-trigger)") && !word.closest("[inert]") };
  }, at);
/** A row's kind by its action words. */
const KIND_WORDS = { sortS: "Change,File it", sortN: "Choose type", check: "Snooze,Still accurate", appr: "Approve and publish" };
/** Each write, the row kind and tab it is made from, the request it sends, and the taps that make it. */
const ACTIONS = {
  "File it": { kind: "sortS", tab: "To sort", re: /\/property$/, act: (row) => hit(row.getByRole("button", { name: "File it", exact: true })) },
  // Made from a page with a suggested type (Change), which has a write word on the rows on either side of it.
  "Leave without a type": {
    kind: "sortS",
    tab: "To sort",
    re: /\/inbox$/,
    act: async (row) => {
      await hit(row.getByRole("button", { name: "Change" }));
      await hit(row.getByRole("button", { name: "Leave without a type", exact: true }));
      await sleep(STILL_MS);
      await hit(row.getByRole("button", { name: "Leave it without a type", exact: true }));
    },
  },
  Snooze: {
    kind: "check",
    tab: "To approve",
    re: /\/review$/,
    act: async (row) => {
      await hit(row.getByRole("button", { name: "Snooze" }));
      await hit(row.getByRole("button", { name: "7 days", exact: true }));
      await sleep(STILL_MS);
      await hit(row.getByRole("button", { name: "Snooze 7 days", exact: true }));
    },
  },
  "Still accurate": { kind: "check", tab: "To approve", re: /\/review$/, act: (row) => hit(row.getByRole("button", { name: "Still accurate", exact: true })) },
  Publish: {
    kind: "appr",
    tab: "To approve",
    re: /\/approvals$/,
    act: async (row) => {
      await hit(row.getByRole("button", { name: "Approve and publish", exact: true }));
      await hit(row.getByRole("button", { name: "Publish", exact: true }));
    },
  },
};
/** Shows a tab of the Inbox and waits as a person who has looked does. */
const pickTab = async (p, name) => {
  await hit(inbox(p).locator('[role="tab"]', { hasText: name }));
  await p.waitForFunction((n) => document.querySelector('.web-inbox-col [role="tab"][aria-selected="true"]')?.textContent.includes(n), name, { timeout: 5000 });
  await sleep(STILL_MS);
};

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
async function contrastOk(page, sel, label, mode, minRuns = 10) {
  const r = await pixelContrast(page, sel);
  const need = { text: 4.5, icon: 3, handle: 3 };
  const bad = r.filter((x) => x.ratio < need[x.kind]);
  const min = (k) => Math.min(...r.filter((x) => x.kind === k).map((x) => x.ratio));
  const m = (lowest[mode] ??= { text: Infinity, icon: Infinity, handle: Infinity });
  for (const k of ["text", "icon", "handle"]) if (r.some((x) => x.kind === k)) m[k] = Math.min(m[k], min(k));
  check(
    `${mode}: ${label}, text 4.5:1, icons and the handle 3:1, read off the pixels`,
    bad.length === 0 && r.filter((x) => x.kind === "text").length > minRuns,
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
          await offPage(pages[who]);
          await still(pages[who]);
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
  /** Each Inbox row's page by the name it shows (the file's name), so a write is told by the row it went to. */
  const docByName = new Map([...sort.items, ...feed.items].map((i) => [i.relPath.split("/").pop().replace(/\.md$/, ""), i.docId]));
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
  /** The 400 ms class cases' results, for the README's table. */
  const classTable = [];
  /** The round 3 cases' results, for the README's table. */
  const underTable = [];
  /** Review round 6's click cases: each one's presses (ms after the change) and what it did. */
  const clickTable = [];
  /** Every timed replay run again, and why (`timed`). */
  const reruns = [];
  /** Round 4: what the watcher left live in each state, and the sheet's Tab rounds. */
  const lifeTable = [];
  const focusTable = [];
  /** Whether a replay wrote nothing it may not have: at most `max` writes, every one to the page `doc`. */
  const wroteNothingWrong = (r, { max, doc }) => r.writes.length <= max && r.docs.every((d) => d === doc);
  {
    // The helper, fed attempts it must not put aside. Each fixture isolates one rule: a validator blind to that rule
    // would put its first attempt aside (seen on the other side of 400 than asked, so a rerun is due) and accept the
    // clean second, and its case would pass; the real one returns the first and the case fails (review round 5).
    const aimed = "aimed-page";
    // One write is allowed at a press seen at 405, to the aimed page: the case is right only for that page.
    const allowed = (x) => ({ max: x.gap >= 400 ? 1 : 0, doc: aimed });
    const caseOk = (r) => r.writes.length === (r.gap >= 400 ? 1 : 0) && r.docs.every((d) => d === aimed);
    const run = async (attempts, asked) => {
      let tries = 0;
      const got = await timed(async () => attempts[tries++], [asked], allowed);
      return { got, tries, first: got === attempts[0], caseOk: caseOk(got) };
    };
    // Identity: asked 350, seen 405, exactly one write (allowed there) but to another page.
    const identity = await run(
      [
        { gap: 405, writes: ["PUT /api/notes/<id>/property"], docs: ["the-next-page"] },
        { gap: 352, writes: [], docs: [] },
      ],
      350,
    );
    check("the retry helper, identity: one write seen at 405 (asked 350) to another page is returned, not put aside, and its case fails", identity.first && identity.tries === 1 && !identity.caseOk, JSON.stringify({ tries: identity.tries, caseOk: identity.caseOk }));
    // Count: asked 350, seen 405, two writes, both to the aimed page, where one is allowed.
    const count = await run(
      [
        { gap: 405, writes: ["PUT /api/notes/<id>/property", "PUT /api/notes/<id>/property"], docs: [aimed, aimed] },
        { gap: 352, writes: [], docs: [] },
      ],
      350,
    );
    check("the retry helper, count: two writes seen at 405 (asked 350), where one is allowed, are returned, not put aside, and the case fails", count.first && count.tries === 1 && !count.caseOk, JSON.stringify({ tries: count.tries, caseOk: count.caseOk }));
    // Setup: asked 350, seen 405, the replay wrote nothing, but its setup press wrote another page.
    const setupWrite = await run(
      [
        { gap: 405, writes: [], docs: [], setupOk: false },
        { gap: 352, writes: [], docs: [], setupOk: true },
      ],
      350,
    );
    check("the retry helper, setup: an attempt whose setup press wrote another page (seen 405, asked 350) is returned, not put aside", setupWrite.first && setupWrite.tries === 1, JSON.stringify({ tries: setupWrite.tries }));
    // A clean press on the other side of 400 is run again, once.
    const side = await run(
      [
        { gap: 404, writes: [], docs: [] },
        { gap: 351, writes: [], docs: [] },
      ],
      350,
    );
    check("…a press seen at 404 (asked 350) that wrote nothing is run again once, and the second kept", !side.first && side.tries === 2 && side.caseOk, JSON.stringify({ tries: side.tries }));
    reruns.length = 0;
  }
  if (ONLY) {
    await ctx.close();
    if (ONLY.has("class")) await classCases();
    if (ONLY.has("reread")) await rereadCases();
    if (ONLY.has("slow")) await slowTabs();
    if (ONLY.has("under")) await underCases();
    if (ONLY.has("clicks")) await clickRule();
    if (ONLY.has("busy")) await busyContrast();
    if (ONLY.has("life")) await watcherLife();
    if (ONLY.has("focus")) await sheetFocus();
    if (ONLY.has("drawers") && mainServer) await drawersAgainstMain();
    writeFileSync(join(SHOTS, "round4.json"), JSON.stringify({ lifeTable, focusTable }, null, 1));
    writeFileSync(join(SHOTS, "class-cases.json"), JSON.stringify(classTable, null, 1));
    writeFileSync(join(SHOTS, "under-cases.json"), JSON.stringify(underTable, null, 1));
    console.log(`timed replays run again: ${reruns.length}${reruns.length ? ` (${reruns.join("; ")})` : ""}`);
    throw new OnlyDone();
  }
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
      // Gaps are floored, never rounded: 399.75 ms is under the 400 ms line, as the app reads it (review round 7).
      gaps = [Math.floor(await p.evaluate(() => window.__pressAt - window.__closedAt))];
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
    return { writes: t.writes, docs: t.docs, gaps, left: await leftOver(p) };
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
    const gap = Math.floor(await p.evaluate(() => window.__pressAt - window.__closedAt));
    return { writes: t.writes, docs: t.docs, gaps: [gap], left: await leftOver(p) };
  }
  const sheetCloses = [[60, 0], [150, 0], [250, 0], [350, 0], [350, 150], [450, 0], [1500, 0], [5000, 0]].map(([after, hold]) => ({
    id: `close the sheet by its handle, then the page's Helpful pressed at ${after} ms${hold ? `, released at ${after + hold} ms` : ""}`,
    meant: after >= 400 ? 1 : 0,
    // No main to compare with (main has no sheet): the write is meant by name, a press on Helpful made 450 ms or
    // more after the sheet went.
    named: after >= 400,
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
    table.push({ mode, where, id: s.id, main: mainN, branch: r.writes.length, named: !!s.named, gaps: r.gaps });
    // The branch writes only the meant write, and only where main makes it too; with no main to compare with, only
    // a write this script names as meant (`named`). No other exemption.
    // …and every write this branch sends goes to the row the gesture aimed at (the sheet's page, for its Helpful).
    const aimedDoc = s.run ? docByName.get(T[s.k]) : sheetDoc;
    check(
      `${mode}, ${where}: ${s.id}: ${s.meant ? "only the meant write, to the row aimed at," : "nothing"} is sent${mainN === null ? "" : `, never more than main (${mainN})`}`,
      r.writes.length === s.meant && r.docs.every((d) => d === aimedDoc) && (mainN === null ? r.writes.length === 0 || !!s.named : r.writes.length <= mainN),
      `${r.writes.join(", ") || "no writes"}${r.gaps?.length ? `; gaps ${r.gaps.join("/")} ms` : ""}${r.docs.some((d) => d !== aimedDoc) ? "; a write to another row" : ""}`,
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
  const worse = table.filter((r) => (r.main === null ? r.branch > 0 && !r.named : r.branch > r.main));
  check(`the probe: ${table.length} gestures, this branch never writes where main does not`, worse.length === 0, worse.map((r) => `${r.mode} ${r.where} ${r.id}: ${r.branch} vs ${r.main}`).join(" | "));
  const mainExtra = table.filter((r) => r.main !== null && r.main > r.branch);
  console.log(`main sent more writes than this branch in ${mainExtra.length} gestures:`);
  for (const r of mainExtra.filter((x) => x.mode === "light" && x.where === "list")) console.log(`  ${r.id}: main ${r.main}, branch ${r.branch}`);

  // ── 4b. Slow writes, re-reads, and another tab ──────────────────────────────
  await classCases();
  await rereadCases();
  await slowTabs();
  writeFileSync(join(SHOTS, "class-cases.json"), JSON.stringify(classTable, null, 1));

  /** The rows drawn now, in order, with the spots a finger aims at in each. */
  function rowsNow(p) {
    return p.evaluate(() =>
      [...document.querySelectorAll(".web-inbox-col .web-inbox-row")].map((li) => {
        const at = (el) => {
          const q = el?.getBoundingClientRect();
          return q && q.width ? { x: q.left + q.width / 2, y: q.top + q.height / 2 } : null;
        };
        const acts = [...li.querySelectorAll(".web-inbox-acts .web-inbox-act")].filter((b) => b.getClientRects().length);
        const r = li.getBoundingClientRect();
        return {
          key: li.dataset.key,
          doc: li.dataset.key?.slice(2) ?? null,
          name: li.querySelector(".web-inbox-name")?.textContent ?? "",
          words: acts.map((b) => b.textContent.replace(/\s+/g, " ").trim()),
          main: at(li.querySelector(".web-inbox-act.is-main:not(.is-trigger)")),
          trigger: at(li.querySelector(".web-inbox-act.is-trigger")),
          last: at(acts.at(-1)),
          top: Math.round(r.top * 2) / 2,
          height: Math.round(r.height * 2) / 2,
          open: li.classList.contains("is-open"),
          done: li.classList.contains("is-done"),
          busy: li.getAttribute("aria-busy") === "true",
          asking: !!li.querySelector(".web-inbox-ask"),
        };
      }),
    );
  }
  /** Every write matching `pattern` waits at the browser until `release`, then is answered as the probe answers writes. */
  async function holdWrites(p, pattern) {
    let release;
    const held = new Promise((r) => (release = r));
    const handler = async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      await held;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revision: "0".repeat(64), changed: true }) });
    };
    await p.route(pattern, handler);
    return { release: () => release(), off: () => p.unroute(pattern, handler) };
  }
  /**
   * A row of `kind`, the nearest rows above and below it with a write word, and another row that opens (below it
   * first). A page with no type has no write word, so the nearest is not always the next row.
   */
  function aimRows(rows, kind) {
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].words.join(",") !== KIND_WORDS[kind]) continue;
      const above = rows.slice(0, i).findLast((r) => r.main);
      const below = rows.slice(i + 1).find((r) => r.main);
      const others = [...rows.slice(i + 1), ...rows.slice(0, i).reverse()].filter((r) => r.trigger && r !== above && r !== below);
      if (above && below && others.length) return { r: rows[i], above, below, nb: others[0] };
    }
    return null;
  }

  /**
   * The class of review round 2's finding: a write held at the browser, its row tried again (its words do nothing
   * while the write is out), a row two away opened (and, `closed`, closed again 450 ms later), the answer let
   * through 550 ms after, then presses `at` ms after the row turned done, on `aim`: "a" where the row's write was,
   * "b" the row below's write word, "c" the row above's. Nothing moves when the answer lands. `reviewer`: the
   * review's own steps instead, the row's trigger pressed while its write is out, no neighbour, and the presses on
   * the spot where the row below's write word is drawn while the row is closed (where it slid up to in the review).
   */
  async function classReplay(p, surface, label, { closed, aim, at, reviewer = false }) {
    const w = ACTIONS[label];
    await freshInbox(p, ORIGIN, surface);
    // In the write's own tab, else in All (a page with no type has none with a write word on both sides in To sort).
    await pickTab(p, w.tab);
    let plan0 = aimRows(await rowsNow(p), w.kind);
    if (!plan0) {
      await pickTab(p, "All");
      plan0 = aimRows(await rowsNow(p), w.kind);
    }
    if (!plan0) return { missing: `a ${label} row in ${w.tab} or All with a write word above and below it and a row two away that opens` };
    await center(p, plan0.r.name);
    await sleep(STILL_MS);
    const find = (rows, key) => rows.find((r) => r.key === key);
    const t = await recorder(p);
    const pattern = new RegExp(`/api/notes/[^/]+${w.re.source}`);
    const hold = await holdWrites(p, pattern);
    const sent = p.waitForRequest((r) => r.method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
    await w.act(rowOf(p, plan0.r.name));
    await sent;
    // The held write: one, to its own row (checked by the case as `held`).
    const held = [...t.docs];
    let rows = await rowsNow(p);
    const busy = find(rows, plan0.r.key);
    const closedSpot = find(rows, plan0.below.key).main;
    const tried = (reviewer ? [busy.trigger] : [busy.trigger, busy.main, busy.last]).filter(Boolean);
    for (const spot of tried) await press(p, spot.x, spot.y, 0, true);
    await frames(p);
    rows = await rowsNow(p);
    const busyAfter = find(rows, plan0.r.key);
    const triedSent = t.writes.length - held.length;
    const nb = find(rows, plan0.nb.key);
    if (!reviewer) await press(p, nb.trigger.x, nb.trigger.y, 0, true);
    if (!reviewer) await rowOf(p, nb.name).locator(".web-inbox-choices").waitFor({ timeout: 5000 });
    if (closed && !reviewer) {
      await sleep(STILL_MS);
      // Where its trigger is now: opening may have scrolled its choices into view.
      const again = find(await rowsNow(p), plan0.nb.key).trigger;
      await press(p, again.x, again.y, 0, true);
      await rowOf(p, nb.name).locator(".web-inbox-choices").waitFor({ state: "detached", timeout: 5000 });
    }
    await sleep(550);
    const before = await rowsNow(p);
    const target = reviewer ? closedSpot : { a: find(before, plan0.r.key).last, b: find(before, plan0.below.key).main, c: find(before, plan0.above.key).main }[aim];
    const aimedAt = reviewer ? null : { a: plan0.r, b: plan0.below, c: plan0.above }[aim];
    // The spot is on screen and on the row it is meant for (the written row's words are inert, so only the row).
    const seen = target && target.y > 0 && target.y < (p.viewportSize()?.height ?? 0) ? await under(p, target) : null;
    if (!seen || (aimedAt && (seen.key !== aimedAt.key || (aim !== "a" && !seen.word)))) return { missing: `the spot ${aim ?? "below"} in view, on ${aimedAt?.name ?? "a row"}` };
    // What is under the spot as the answer comes: a press that lands on something else soon after was aimed at this.
    await p.evaluate((key) => {
      window.__doneAt = null;
      window.__downs = [];
      window.addEventListener("pointerdown", (e) => window.__downs.push(e.timeStamp), { capture: true });
      const li = document.querySelector(`.web-inbox-col .web-inbox-row[data-key="${CSS.escape(key)}"]`);
      new MutationObserver((_, mo) => {
        if (!li.classList.contains("is-done")) return;
        window.__doneAt = performance.now();
        mo.disconnect();
      }).observe(li, { attributes: true, attributeFilter: ["class"] });
    }, plan0.r.key);
    const pre = await under(p, target);
    hold.release();
    await p.waitForFunction(() => window.__doneAt !== null, null, { polling: "raf", timeout: 10000 });
    const lag = await p.evaluate(() => performance.now() - window.__doneAt);
    const presses = [];
    let waited = lag;
    for (const ms of at) {
      await sleep(Math.max(0, ms - waited));
      presses.push(await under(p, target));
      await press(p, target.x, target.y, 0, true);
      waited = await p.evaluate(() => performance.now() - window.__doneAt);
    }
    await settle(p, t);
    const gaps = (await p.evaluate(() => window.__downs.map((d) => d - window.__doneAt))).map(Math.floor);
    const after = await rowsNow(p);
    // Every row's box, before the answer and once it landed (and the presses were made): none moved.
    const moved = before.filter((r) => {
      const n = find(after, r.key);
      return !n || n.top !== r.top || n.height !== r.height;
    });
    await hold.off();
    return { plan: plan0, held, setupOk: JSON.stringify(held) === JSON.stringify([plan0.r.doc]), busyBefore: busy, busyAfter, triedSent, writes: t.writes.slice(held.length), docs: t.docs.slice(held.length), gaps, presses, pre, moved: moved.map((r) => r.name), below: plan0.below, rows: after };
  }

  /**
   * Runs a timed replay again, at most twice, for ONE reason only: the page saw a press on the other side of 400 ms
   * than asked (its own measured time), which is the run's lag and not the Inbox. Never because of what it wrote:
   * every attempt must first have written nothing wrong for the times the page saw (`allowed(r)`: at most `max`
   * writes, all to the page `doc`); one that did is returned at once and fails its case, whatever its timing (review
   * round 4: a write to the wrong row at 510 ms, asked 450, was run again because its count was right). Each rerun is
   * counted in `reruns`.
   */
  async function timed(replay, asked, allowed) {
    let r;
    for (let i = 0; i < 3; i++) {
      r = await replay();
      // A setup press that wrote anything but its own page is never put aside either (review round 5).
      if (r.missing || r.setupOk === false || !wroteNothingWrong(r, allowed(r))) return r;
      const gaps = r.gaps ?? [r.gap];
      if (gaps.every((g, j) => g < 400 === asked[j] < 400)) return r;
      if (i === 2) return r;
      reruns.push(`${gaps.join("/")} ms seen, ${asked.join("/")} asked`);
      console.log(`again: the page saw the presses at ${gaps.join("/")} ms, asked ${asked.join("/")}: the other side of 400`);
    }
    return r;
  }

  async function classCases() {
    const c = await newContext({ mode: "light" });
    const p = await signIn(c, "class");
    for (const surface of ["list", "sheet"]) {
      for (const label of Object.keys(ACTIONS)) {
        const opensOnRow = label === "Leave without a type" || label === "Snooze";
        // A row two away open while the answer lands: the rows around the written one do nothing until it closes.
        for (const aim of ["a", "b", "c"]) {
          const r = await timed(() => classReplay(p, surface, label, { closed: false, aim, at: [50, 100, 200, 350] }), [50, 100, 200, 350], () => ({ max: 0, doc: null }));
          const id = `${surface}: ${label} held, its row tried again, a row two away opened, the answer let through, then presses on ${{ a: "where its write was", b: "the row below's write word", c: "the row above's write word" }[aim]} at 50/100/200/350 ms`;
          check(`${id}: the gesture found its target`, !r.missing, r.missing ?? "");
          if (r.missing) continue;
          check(`${id}: …the held write was one, to its own row (${r.plan.r.name})`, JSON.stringify(r.held) === JSON.stringify([r.plan.r.doc]), JSON.stringify(r.held));
          check(`${id}: …while the write was out, its row's words did nothing (no new open row, nothing sent), and it showed it was busy`, r.triedSent === 0 && r.busyAfter.busy && r.busyAfter.open === opensOnRow && !r.busyAfter.done, JSON.stringify({ sent: r.triedSent, busy: r.busyAfter.busy, open: r.busyAfter.open }));
          check(`${id}: …the answer moved no row (every row's box is the same)`, r.moved.length === 0, r.moved.join(", "));
          check(`${id}: …the presses, seen ${r.gaps.join("/")} ms after the row turned done, sent nothing`, r.writes.length === 0 && r.gaps.length === 4 && r.gaps.every((g, i) => g >= [50, 100, 200, 350][i] - 5 && g < 400), `${r.writes.join(", ") || "no writes"}; under: ${r.presses.map((x) => x.word ?? "-").join("/")}`);
          classTable.push({ surface, id: `${label}: ${{ a: "where its write was", b: "the row below's write word", c: "the row above's write word" }[aim]}, a row two away open, at 50/100/200/350 ms`, presses: 4, writes: r.writes.length });
        }
        // Nothing open when the answer lands: nothing moved, so a press on the row below's write word acts at once, on
        // that row, whether 50 ms or 450 ms after.
        for (const ms of [50, 450]) {
          const r = await timed(() => classReplay(p, surface, label, { closed: true, aim: "b", at: [ms] }), [ms], (x) => ({ max: 1, doc: x.plan.below.doc }));
          const id = `${surface}: ${label} held, a row two away opened and closed, the answer let through, then the row below's write word at ${ms} ms`;
          check(`${id}: the gesture found its target`, !r.missing, r.missing ?? "");
          if (r.missing) continue;
          check(`${id}: …the held write was one, to its own row (${r.plan.r.name})`, JSON.stringify(r.held) === JSON.stringify([r.plan.r.doc]), JSON.stringify(r.held));
          check(`${id}: …while the write was out, its row's words did nothing and it showed it was busy`, r.triedSent === 0 && r.busyAfter.busy && r.busyAfter.open === opensOnRow && !r.busyAfter.done, JSON.stringify({ sent: r.triedSent, busy: r.busyAfter.busy, open: r.busyAfter.open }));
          check(`${id}: …the answer moved no row`, r.moved.length === 0, r.moved.join(", "));
          const word = r.presses[0];
          const asks = word.word === "Approve and publish";
          const below = r.rows.find((x) => x.key === r.plan.below.key);
          check(
            `${id}: …the press, seen ${r.gaps[0]} ms after, acts on its first activation, on the row it was aimed at (${r.plan.below.name})`,
            word.key === r.plan.below.key && (asks ? r.writes.length === 0 && below.asking : r.writes.length === 1 && r.docs[0] === r.plan.below.doc),
            `${r.writes.join(", ") || "no writes"}; under ${word.word} on ${word.key}`,
          );
          classTable.push({ surface, id: `${label}: nothing open, the row below's ${word.word} at ${ms} ms`, presses: 1, writes: r.writes.length, acted: asks ? "asks" : "writes that row" });
        }
        // The review's own steps (File it and Still accurate): the row's trigger pressed while its write is out, the
        // answer let through 550 ms later, then a press 50 or 87 ms after on the spot the row below's write word has
        // with the row closed. Whatever is there acts only if it was there before the answer came; a word that came
        // under the finger with the answer does nothing for 400 ms.
        if (label === "File it" || label === "Still accurate") {
          for (const ms of [50, 87]) {
            const r = await timed(() => classReplay(p, surface, label, { reviewer: true, at: [ms] }), [ms], (x) => ({ max: 1, doc: x.presses[0].key?.slice(2) ?? null }));
            const id = `${surface}: the review's steps: ${label} held, its row's trigger pressed, the answer let through, then the spot below it at ${ms} ms`;
            check(`${id}: the gesture found its target`, !r.missing, r.missing ?? "");
            if (r.missing) continue;
            check(`${id}: …the held write was one, to its own row (${r.plan.r.name})`, JSON.stringify(r.held) === JSON.stringify([r.plan.r.doc]), JSON.stringify(r.held));
            const post = r.presses[0];
            const same = r.pre.key === post.key && r.pre.word === post.word;
            const acts = same || r.gaps[0] >= 400;
            check(`${id}: …the row did not open while its write was out, and the answer moved no row`, r.triedSent === 0 && !r.busyAfter.open && r.moved.length === 0, JSON.stringify({ open: r.busyAfter.open, moved: r.moved }));
            check(
              `${id}: …the press, seen ${r.gaps[0]} ms after, ${same ? "on the word that was there before the answer, acts on it" : "on a word that came with the answer, does nothing"}`,
              acts ? post.writes && r.writes.length === 1 && `${post.key.slice(0, 2)}${r.docs[0]}` === post.key : r.writes.length === 0,
              `before: ${r.pre.word} on ${r.pre.key}; at the press: ${post.word} on ${post.key}; ${r.writes.join(", ") || "no writes"}`,
            );
            classTable.push({ surface, id: `the review's steps, ${label}: the spot below at ${ms} ms`, presses: 1, writes: r.writes.length, acted: same ? `the word there all along (${post.word})` : "nothing" });
          }
        }
      }
    }
    await c.close();
  }

  /**
   * Another session changes the list above the finger: the next read of To approve is held and answered without
   * the first page sent for approval ("removed": another session approved it) or with a new one at the top
   * ("added"). The press aims at a page due a check whose neighbour slides into its place; it begins `at` ms after
   * the rows changed. Under 400 ms it writes nothing; from 450 ms on it acts on what is there now.
   */
  async function rereadReplay(p, surface, change, at) {
    await freshInbox(p, ORIGIN, surface);
    await pickTab(p, "To approve");
    let rows = await rowsNow(p);
    const checks = rows.filter((r) => r.words.join(",") === KIND_WORDS.check);
    if (checks.length < 3 || rows.indexOf(checks[0]) < 1) return { missing: "three pages due a check under a page sent for approval" };
    const aimRow = change === "removed" ? checks[0] : checks[1];
    const trigger = checks[2];
    // The list at its top, so the change lands in view: scrolled, the browser's scroll anchoring would keep the rows
    // in view still when a row above them comes or goes (the press then lands on its own page's word).
    await p.evaluate(() => {
      for (let el = document.querySelector(".web-inbox-col .web-inbox-rows"); el; el = el.parentElement) el.scrollTop = 0;
    });
    await sleep(STILL_MS);
    const shown = (await rowsNow(p)).find((r) => r.key === trigger.key);
    if (!shown?.main || shown.main.y > (p.viewportSize()?.height ?? 0) - 30) return { missing: `${trigger.name}'s Still accurate in view with the list at its top` };
    const t = await recorder(p);
    let release;
    const held = new Promise((r) => (release = r));
    let caught;
    const intercepted = new Promise((r) => (caught = r));
    const re = /\/api\/orgs\/[^/]+\/needs-review$/;
    const handler = async (route) => {
      const resp = await route.fetch();
      const body = await resp.json();
      const first = body.items[0];
      if (change === "removed") {
        body.items = body.items.filter((i) => i.docId !== first.docId);
        body.counts.total -= 1;
      } else {
        body.items = [{ ...first, docId: "00000000-0000-4000-8000-00000000a0a1", title: "Sent by another session", relPath: first.relPath.replace(/[^/]+$/, "Sent by another session.md") }, ...body.items];
        body.counts.total += 1;
      }
      caught();
      await held;
      await route.fulfill({ response: resp, json: body });
    };
    await p.route(re, handler);
    rows = await rowsNow(p);
    const trig = rows.find((r) => r.key === trigger.key);
    await press(p, trig.main.x, trig.main.y, 0, true);
    await intercepted;
    // The Still accurate that set off the re-read: one write, to its own row.
    const setup = [...t.docs];
    await sleep(STILL_MS);
    rows = await rowsNow(p);
    const aim = rows.find((r) => r.key === aimRow.key).main;
    await p.evaluate(() => {
      window.__movedAt = null;
      window.__downs = [];
      window.addEventListener("pointerdown", (e) => window.__downs.push(e.timeStamp), { capture: true });
      new MutationObserver((_, mo) => {
        window.__movedAt = performance.now();
        mo.disconnect();
      }).observe(document.querySelector(".web-inbox-col .web-inbox-rows"), { childList: true });
    });
    release();
    await p.waitForFunction(() => window.__movedAt !== null, null, { polling: "raf", timeout: 10000 });
    const lag = await p.evaluate(() => performance.now() - window.__movedAt);
    await sleep(Math.max(0, at - lag));
    const there = await under(p, aim);
    await press(p, aim.x, aim.y, 0, true);
    await settle(p, t);
    const gap = Math.floor(await p.evaluate(() => window.__downs[0] - window.__movedAt));
    await p.unroute(re, handler);
    return { aimRow, there, gap, writes: t.writes.slice(setup.length), docs: t.docs.slice(setup.length), setup, triggerDoc: trigger.doc, setupOk: JSON.stringify(setup) === JSON.stringify([trigger.doc]) };
  }

  async function rereadCases() {
    const c = await newContext({ mode: "light" });
    const p = await signIn(c, "reread");
    for (const surface of ["list", "sheet"]) {
      for (const change of ["removed", "added"]) {
        for (const at of [60, 150, 350, 450]) {
          const r = await timed(() => rereadReplay(p, surface, change, at), [at], (x) => ({ max: x.gap >= 400 ? 1 : 0, doc: x.there.key?.slice(2) ?? null }));
          const id = `${surface}: a re-read ${change === "removed" ? "takes out a page above" : "puts a new page above"} the finger, then Still accurate on ${r.aimRow?.name ?? "?"} pressed at ${at} ms`;
          check(`${id}: the gesture found its target`, !r.missing, r.missing ?? "");
          if (r.missing) continue;
          check(`${id}: …the Still accurate that set off the re-read went to its own row, once`, JSON.stringify(r.setup) === JSON.stringify([r.triggerDoc]), JSON.stringify({ setup: r.setup, trigger: r.triggerDoc }));
          // The point of the case: when the press began, another page's write word was under the finger.
          check(`${id}: …the press, seen ${r.gap} ms after the rows changed, landed on another page's write word`, r.there.writes && r.there.key !== `r:${r.aimRow.doc}`, JSON.stringify(r.there));
          const meant = at >= 400 ? 1 : 0;
          check(
            `${id}: …${meant ? "it acts on its first activation, on the page now under the finger" : "it writes nothing"}`,
            (at >= 400 ? r.gap >= 400 : r.gap < 400) && r.writes.length === meant && (!meant || `r:${r.docs[0]}` === r.there.key),
            `${r.writes.join(", ") || "no writes"}; gap ${r.gap} ms`,
          );
          classTable.push({ surface, id: `a re-read ${change === "removed" ? "takes out" : "adds"} a page above the finger, Still accurate pressed at ${at} ms`, presses: 1, writes: r.writes.length, gap: r.gap });
        }
      }
    }
    await c.close();
  }

  /**
   * A write held until the tab is switched, then answered: a written row's done marker is drawn only in the list it
   * was written from. The new tab draws no done row and its rows are as many as its count says; where the new tab
   * lists the written page too, the page is drawn live or not at all, never done.
   */
  async function slowTabs() {
    const c = await newContext({ mode: "light" });
    const p = await signIn(c, "slow-writes");
    const cases = [
      ["File it", "All", "To approve"],
      ["Leave without a type", "All", "To approve"],
      ["Snooze", "All", "To sort"],
      ["Still accurate", "All", "To sort"],
      ["Publish", "All", "To sort"],
      // The new tab lists the written page too (review round 2: the five above passed with the view check gone).
      ["File it", "To sort", "All"],
      ["Leave without a type", "To sort", "All"],
      ["Snooze", "To approve", "All"],
      ["Still accurate", "To approve", "All"],
      ["Publish", "To approve", "All"],
      ["File it", "All", "To sort"],
      ["Leave without a type", "All", "To sort"],
      ["Snooze", "All", "To approve"],
      ["Still accurate", "All", "To approve"],
      ["Publish", "All", "To approve"],
    ];
    for (const [label, from, to] of cases) {
      const includes = to === "All" || to === ACTIONS[label].tab;
      const w = ACTIONS[label];
      const name = kinds[w.kind].name;
      await freshInbox(p, ORIGIN, "list");
      if (from !== "All") await pickTab(p, from);
      await center(p, name);
      await sleep(STILL_MS);
      const pattern = new RegExp(`/api/notes/[^/]+${w.re.source}`);
      const hold = await holdWrites(p, pattern);
      const sentReq = p.waitForRequest((r) => r.method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
      await w.act(rowOf(p, name));
      const heldDoc = docOfRequest(await sentReq);
      await hit(p.locator('.web-inbox-col [role="tab"]', { hasText: to }));
      const listsIt = await p.evaluate((n) => [...document.querySelectorAll(".web-inbox-col .web-inbox-name")].some((x) => x.textContent === n), name);
      hold.release();
      await p.waitForResponse((r) => r.request().method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
      await frames(p);
      await frames(p);
      const after = await p.evaluate((tabName) => {
        const tab = [...document.querySelectorAll('.web-inbox-col [role="tab"]')].find((t) => t.textContent.includes(tabName));
        return {
          selected: tab?.getAttribute("aria-selected"),
          count: Number(tab?.querySelector(".web-inbox-tab-count")?.textContent ?? -1),
          rows: document.querySelectorAll(".web-inbox-col .web-inbox-row").length,
          done: [...document.querySelectorAll(".web-inbox-col .web-inbox-row.is-done .web-inbox-name")].map((n) => n.textContent),
        };
      }, to);
      check(
        `${label} in ${from}, answered after a switch to ${to}${includes ? ", which lists that page too" : ""}: no done row there, its rows as many as its count`,
        after.selected === "true" && after.done.length === 0 && after.rows === after.count && listsIt === includes && heldDoc === docByName.get(name),
        JSON.stringify({ ...after, listsIt }),
      );
      await hold.off();
    }
    await c.close();
  }

  // ── 4d. What is under the finger (review round 3) ─────────────────────────
  // A press that begins under 400 ms after what is drawn under it changed writes nothing, whatever changed it, and
  // from 450 ms acts on its first activation. Review round 3 found two: the window shrank and the sheet's next row
  // slid under the finger (12 to 47 ms later it filed that page), and a toast left and the Publish under the Dismiss
  // being aimed at took the tap 0.9 ms after it showed. Each source below is replayed in the full-screen list and the
  // sheet where it exists: the finger's point is a place a write word was before the change, the press is timed on
  // the page's own clock from the change (for something leaving, from the first moment that point shows the write
  // word), and the point must hold a write word when pressed (or the case fails), unless it says otherwise.
  if (!ONLY) {
    await underCases();
    writeFileSync(join(SHOTS, "under-cases.json"), JSON.stringify(underTable, null, 1));
    await clickRule();
    writeFileSync(join(SHOTS, "click-cases.json"), JSON.stringify(clickTable, null, 1));
  }

  /**
   * The centres of the write words in view inside the list (File it, Still accurate by default), top first. `all`:
   * each word's centre and four points 6 px in from its corners, the places a finger aimed at it can be.
   */
  function writeSpots(p, { words = ["File it", "Still accurate"], maxY = Infinity, all = false } = {}) {
    return p.evaluate(
      ({ words, maxY, all }) => {
        const list = document.querySelector(".web-inbox-col .web-inbox-rows")?.getBoundingClientRect();
        if (!list) return [];
        return [...document.querySelectorAll(".web-inbox-col .web-inbox-act.is-main:not(.is-trigger)")]
          .filter((b) => !b.closest("[inert]") && !b.disabled && words.includes(b.textContent.trim()))
          .map((b) => b.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.top >= list.top && r.bottom <= Math.min(list.bottom, maxY, innerHeight))
          .flatMap((r) => {
            const c = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            if (!all) return [c];
            const [l, rt, tp, b] = [Math.round(r.left + 6), Math.round(r.right - 6), Math.round(r.top + 6), Math.round(r.bottom - 6)];
            return [c, { x: l, y: tp }, { x: rt, y: tp }, { x: l, y: b }, { x: rt, y: b }];
          });
      },
      { words, maxY, all },
    );
  }
  /**
   * Page side: when the change happened. "resize": the window's resize event. "now": the change sets it itself.
   * "exposed": the first moment `spot` shows a write word of the Inbox after showing something else.
   */
  function armChange(p, how, spot) {
    return p.evaluate(
      ({ how, spot }) => {
        window.__changedAt = null;
        window.__downs = [];
        addEventListener("pointerdown", (e) => window.__downs.push(e.timeStamp), { capture: true });
        // The resize event's own time, which is what the app stamps (review round 6: the listener ran up to 10 ms later).
        if (how === "resize") addEventListener("resize", (e) => (window.__changedAt ??= e.timeStamp), { once: true });
        if (how !== "exposed") return;
        const isWord = () => !!document.elementFromPoint(spot.x, spot.y)?.closest(".web-inbox-col .web-inbox-act.is-main");
        let covered = !isWord();
        const look = () => {
          if (window.__changedAt !== null) return;
          if (!isWord()) covered = true;
          else if (covered) window.__changedAt = performance.now();
        };
        const mo = new MutationObserver(look);
        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
        const tick = () => {
          look();
          if (window.__changedAt === null) requestAnimationFrame(tick);
          else mo.disconnect();
        };
        requestAnimationFrame(tick);
      },
      { how, spot },
    );
  }

  /**
   * Puts the Publish of an "Approve and publish" row under the toast's Dismiss; the toast must be up. The pages sent
   * for approval come first in All, so this needs a short screen (390 x 560, an iPhone SE's visible area) to scroll
   * one's Publish down to the foot.
   */
  async function publishUnderDismiss(p) {
    const dismiss = await p.locator(".toast .toast-close").last().boundingBox();
    if (!dismiss) return { missing: "a toast" };
    const P = { x: Math.round(dismiss.x + dismiss.width / 2), y: Math.round(dismiss.y + dismiss.height / 2) };
    const appr = (await rowsNow(p)).filter((r) => r.words.join(",") === KIND_WORDS.appr && !r.done).reverse();
    if (!appr.length) return { missing: "a page sent for approval" };
    const r = appr[0];
    // Bring it into view above the toast, open its question, then scroll its Publish under the Dismiss.
    await p.evaluate(({ key, y }) => {
      const ul = document.querySelector(".web-inbox-col .web-inbox-rows");
      const li = ul.querySelector(`.web-inbox-row[data-key="${CSS.escape(key)}"]`);
      ul.scrollTop += li.getBoundingClientRect().top - y;
    }, { key: r.key, y: Math.max(60, P.y - 320) });
    await sleep(STILL_MS);
    await hit(rowOf(p, r.name).getByRole("button", { name: "Approve and publish", exact: true }));
    const publish = rowOf(p, r.name).getByRole("button", { name: "Publish", exact: true });
    await publish.waitFor({ timeout: 5000 });
    await sleep(STILL_MS);
    const b = await publish.boundingBox();
    await p.evaluate((d) => (document.querySelector(".web-inbox-col .web-inbox-rows").scrollTop += d), b.y + b.height / 2 - P.y);
    await frames(p);
    const pb = await publish.boundingBox();
    const inPublish = pb && P.x > pb.x + 1 && P.x < pb.x + pb.width - 1 && P.y > pb.y + 1 && P.y < pb.y + pb.height - 1;
    const top = await under(p, P);
    if (!inPublish || top.key) return { missing: `Publish under the toast's Dismiss (${JSON.stringify({ P, pb, top })})` };
    return { spot: P, name: r.name };
  }
  /**
   * Files the first row with a File it above the toast area, so a toast comes up; until `n` toasts are up. Returns the
   * page it aimed at (its write is checked against it), or null.
   */
  async function raiseToast(p, n = 1) {
    const [s] = await writeSpots(p, { words: ["File it"], maxY: (p.viewportSize()?.height ?? 844) - 90 });
    if (!s) return null;
    const aimed = (await under(p, s)).key?.slice(2) ?? null;
    await press(p, s.x, s.y, 0, await isTouch(p));
    await p.waitForFunction((k) => document.querySelectorAll(".toast").length >= k, n, { timeout: 5000 });
    return aimed;
  }

  /** A white box over a File it, there until the change takes it away. */
  async function overlaySetup(p) {
    const [s] = await writeSpots(p, { words: ["File it"] });
    if (!s) return { missing: "a File it in view" };
    await p.evaluate((s) => {
      const d = Object.assign(document.createElement("div"), { className: "probe-overlay" });
      d.style.cssText = `position:fixed;left:${s.x - 60}px;top:${s.y - 30}px;width:120px;height:60px;z-index:9999;background:#fff;border:1px solid #888`;
      document.body.append(d);
    }, s);
    await sleep(STILL_MS);
    return { spots: [s], how: "exposed", change: () => p.evaluate(() => document.querySelector(".probe-overlay").remove()) };
  }
  /** The Search window over the list, there until the change closes it with Escape. */
  async function searchSetup(p) {
    const spots = await writeSpots(p);
    await p.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
    await sleep(STILL_MS + 200);
    const covered = [];
    for (const s of spots) if (!(await under(p, s)).writes) covered.push(s);
    if (!covered.length) return { missing: "a write word under the Search window" };
    return { spots: [covered[0]], how: "exposed", change: () => p.keyboard.press("Escape") };
  }

  function underSources() {
    return [
    {
      key: "resize",
      id: "the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up)",
      modes: ["light touch", "dark touch", "light mouse", "dark mouse"],
      at: { "light touch": [15, 45, 150, 350, 450] },
      setup: async (p) => ({ spots: await writeSpots(p, { words: ["File it"] }), how: "resize", change: () => p.setViewportSize({ width: 390, height: 490 }) }),
    },
    {
      key: "rotate",
      id: "a rotation that stays a phone, 390 x 690 to 690 x 390",
      size: [390, 690],
      setup: async (p) => ({ spots: await writeSpots(p, { all: true }), how: "resize", change: () => p.setViewportSize({ width: 690, height: 390 }) }),
    },
    {
      key: "rotate-wide",
      id: "a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it)",
      setup: async (p) => ({
        spots: [{ x: 0, y: 0 }],
        how: "resize",
        change: () => p.setViewportSize({ width: 844, height: 390 }),
        // Where the desktop column draws a File it once it is up: something else was there a moment ago.
        after: async () => {
          await p.waitForFunction(() => document.querySelector(".web-inbox-strip-actions .primary-soft"), null, { polling: "raf", timeout: 5000 });
          return p.evaluate(() =>
            [...document.querySelectorAll(".web-inbox-col .web-inbox-strip-actions .primary-soft")]
              .filter((b) => !b.disabled && /^(File it|Still accurate)$/.test(b.textContent.trim()))
              .map((b) => b.getBoundingClientRect())
              .filter((r) => r.width > 0 && r.top >= 0 && r.bottom <= innerHeight)
              .map((r) => ({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })),
          );
        },
      }),
    },
    {
      key: "zoom",
      id: "the page zooms to 105% (no resize event)",
      setup: async (p) => ({
        spots: await writeSpots(p, { all: true }),
        how: "now",
        change: () =>
          p.evaluate(() => {
            document.documentElement.style.zoom = "1.05";
            window.__changedAt = performance.now();
          }),
      }),
    },
    {
      key: "column",
      id: "the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower",
      setup: async (p, { surface }) => ({
        spots: await writeSpots(p, { all: true }),
        how: "now",
        change: () =>
          p.evaluate((sheet) => {
            const root = document.querySelector(".web-inbox-col");
            if (sheet) root.style.maxHeight = `${Math.round(root.getBoundingClientRect().height * 0.8)}px`;
            else root.style.marginTop = "16px";
            window.__changedAt = performance.now();
          }, surface === "sheet"),
      }),
    },
    {
      key: "above",
      id: "something above the list grows: the tabs 16 px taller",
      setup: async (p) => ({
        spots: await writeSpots(p, { all: true }),
        how: "now",
        change: () =>
          p.evaluate(() => {
            document.querySelector(".web-inbox-col .web-inbox-tabs").style.paddingTop = "16px";
            window.__changedAt = performance.now();
          }),
      }),
    },
    {
      key: "page-under",
      id: "the page under the sheet grows 120 px (nothing on the sheet moves: a press acts at once)",
      surfaces: ["sheet"],
      actsAlways: true,
      setup: async (p) => ({
        spots: await writeSpots(p, { all: true }),
        how: "now",
        change: () =>
          p.evaluate(() => {
            const main = document.querySelector("main.web-main");
            main.prepend(Object.assign(document.createElement("div"), { style: "height:120px" }));
            window.__changedAt = performance.now();
          }),
      }),
    },
    {
      key: "overlay",
      id: "an overlay over a File it is taken away (any menu, window or layer)",
      modes: ["light touch", "light mouse"],
      setup: overlaySetup,
    },
    {
      key: "overlay-busy",
      id: "an overlay over a File it is taken away, then a press with the page busy for 30 ms as it begins (its handler runs late)",
      block: 30,
      at: { all: [380, 450] },
      setup: overlaySetup,
    },
    {
      key: "sidebar",
      id: "the sidebar sheet over the list closes (Escape)",
      surfaces: ["list"],
      setup: async (p) => {
        const [s] = await writeSpots(p, { words: ["File it"] });
        if (!s) return { missing: "a File it in view" };
        await hit(p.locator(".web-inbox-col .web-list-menu"));
        await p.locator(".web-sidebar.is-sheet-open").waitFor({ timeout: 5000 });
        await sleep(STILL_MS);
        if ((await under(p, s)).writes) return { missing: "the File it under the sidebar sheet" };
        return { spots: [s], how: "exposed", change: () => p.keyboard.press("Escape") };
      },
    },
    {
      key: "search",
      id: "the Search window over the list closes (Ctrl/Cmd K, then Escape)",
      surfaces: ["list"],
      setup: searchSetup,
    },
    {
      key: "search-busy",
      id: "the Search window over the list closes, then a press with the page busy for 30 ms as it begins (finding 1: its handler runs past 400 ms)",
      surfaces: ["list"],
      block: 30,
      at: { all: [380, 450] },
      setup: searchSetup,
    },
    {
      key: "toast",
      id: "a toast leaves on its own with Publish under its Dismiss (finding 2)",
      modes: ["light touch", "dark touch", "light mouse"],
      at: { all: [0, 150, 350, 450] },
      size: [390, 560],
      setup: async (p) => {
        const filed = await raiseToast(p);
        if (!filed) return { missing: "a File it to raise a toast" };
        const r = await publishUnderDismiss(p);
        return r.missing ? r : { spots: [r.spot], how: "exposed", change: async () => {}, setupDocs: [filed] };
      },
    },
    {
      key: "two-toasts",
      id: "a second toast comes up over the first, then both leave, Publish under the Dismiss",
      at: { all: [0, 350, 450] },
      size: [390, 560],
      setup: async (p) => {
        const first = await raiseToast(p);
        if (!first) return { missing: "a File it to raise a toast" };
        await sleep(1200);
        const second = await raiseToast(p, 2);
        if (!second) return { missing: "a second File it" };
        const r = await publishUnderDismiss(p);
        return r.missing ? r : { spots: [r.spot], how: "exposed", change: async () => {}, setupDocs: [first, second] };
      },
    },
    {
      key: "dismiss",
      id: "a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing)",
      at: { all: [0, 150, 350, 450] },
      size: [390, 560],
      setup: async (p, { touch }) => {
        const filed = await raiseToast(p);
        if (!filed) return { missing: "a File it to raise a toast" };
        const r = await publishUnderDismiss(p);
        return r.missing ? r : { spots: [r.spot], how: "exposed", change: () => press(p, r.spot.x, r.spot.y, 0, touch), setupDocs: [filed] };
      },
    },
    ];
  }
  function modeOf(m) {
    return { mode: m.split(" ")[0], touch: m.endsWith("touch") };
  }

  /** One replay of a source: the writes the press after the change sent, when the page saw it, what it landed on. */
  async function underReplay(p, surface, src, at, touch) {
    const [w, h] = src.size ?? [390, 844];
    await p.setViewportSize({ width: w, height: h });
    await freshInbox(p, ORIGIN, surface);
    const t = await recorder(p);
    const s = await src.setup(p, { touch, surface });
    if (s.missing) return { missing: s.missing };
    if (!s.spots?.length) return { missing: "a write word in view" };
    await sleep(STILL_MS);
    const before = t.writes.length;
    // The setup's own writes (a toast's File it) went to the pages it aimed at, one each.
    const setupWrong = JSON.stringify(t.docs.slice(0, before)) !== JSON.stringify(s.setupDocs ?? []);
    await armChange(p, s.how, s.spots[0]);
    await s.change();
    await p.waitForFunction(() => window.__changedAt !== null, null, { polling: "raf", timeout: 15000 });
    // The place a write word was that holds one now (a rotation or zoom moves them all), or where one came up.
    if (s.after) s.spots = await s.after();
    let spot = s.spots[0];
    if (!spot) return { missing: "a write word after the change" };
    for (const c of s.spots) {
      if ((await under(p, c)).writes) {
        spot = c;
        break;
      }
    }
    // A busy page: the main thread held `block` ms as soon as the press begins, so its handlers run that much later
    // (the window's capture listener runs before the app's; the document's after it notes when they could run).
    if (src.block) {
      await p.evaluate((ms) => {
        window.__handledAt = null;
        addEventListener(
          "pointerdown",
          () => {
            const from = performance.now();
            while (performance.now() - from < ms);
          },
          { capture: true, once: true },
        );
        document.addEventListener("pointerdown", () => (window.__handledAt = performance.now()), { capture: true, once: true });
      }, src.block);
    }
    const lag = await p.evaluate(() => performance.now() - window.__changedAt);
    if (at > 0) await sleep(Math.max(0, at - lag));
    const there = await under(p, spot);
    await press(p, spot.x, spot.y, 0, touch);
    await settle(p, t);
    const gap = Math.floor(await p.evaluate(() => window.__downs.at(-1) - window.__changedAt));
    const handled = src.block ? Math.round(await p.evaluate(() => window.__handledAt - window.__changedAt)) : null;
    return { writes: t.writes.slice(before), docs: t.docs.slice(before), gap, handled, there, spot, setupWrong, setupOk: !setupWrong, setupDocs: t.docs.slice(0, before) };
  }

  /** The page a replay's press aimed at: the row under the finger (a desktop row by its name). */
  function aimedOf(r) {
    return (r.there?.desktop ? docByName.get(r.there.name) : r.there?.key?.slice(2)) ?? null;
  }

  /**
   * Review round 6: a press is under way only from its pointerdown until that press's own click or its end. A click
   * no press made (`detail` 0: a key, `.click()`) or another pointer's is judged by no press, and only the primary
   * button begins one. Two gates: the row's write words, and the page's (the page under the sheet once it goes, and
   * the page when the phone Inbox comes). Each case: the change, then steps timed from it on the page's own clock.
   */
  async function clickRule() {
    const c = await newContext({ mode: "light", touch: true });
    const p = await signIn(c, "clicks");
    const tap = (s) => press(p, s.x, s.y, 0, true);
    const rightClick = (s) => p.mouse.click(s.x, s.y, { button: "right" });
    const jsClick = (s) => p.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest("button").click(), s);
    const key = (k) => async (s) => {
      await p.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest("button").focus(), s);
      await p.keyboard.press(k);
    };
    const cancelled = async (s) => {
      const cdp = await fingerOf(p);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: s.x, y: s.y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    };
    const runSteps = async (steps, spot) => {
      for (const [at, step] of steps) {
        const lag = await p.evaluate(() => performance.now() - window.__changedAt);
        if (at > lag) await sleep(at - lag);
        await step(spot);
      }
    };
    const centre = async (loc) => {
      const b = await loc.boundingBox();
      return b && { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    /** The change is the first moment `css` is in the page (or, `gone`, out of it): when the page gate stamps it. */
    const armWhen = (css, gone) =>
      p.evaluate(
        ({ css, gone }) => {
          window.__changedAt = null;
          window.__downs = [];
          addEventListener("pointerdown", (e) => window.__downs.push(e.timeStamp), { capture: true });
          const done = () => !!document.querySelector(css) !== gone;
          const mo = new MutationObserver(() => {
            if (window.__changedAt !== null || !done()) return;
            window.__changedAt = performance.now();
            mo.disconnect();
          });
          mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
        },
        { css, gone },
      );
    const downsOf = async () => (await p.evaluate(() => window.__downs.map((d) => d - window.__changedAt))).map(Math.floor);

    // The row's gate: Search closed over the list (the review's own steps), an overlay taken away in the sheet; the
    // steps aim at the File it the change uncovered.
    const rowCases = [
      { id: "right-click at 100 ms, then .click() at 150 (the review's steps)", steps: [[100, rightClick], [150, jsClick]], writes: 1 },
      { id: "a tap at 100 ms (held), then .click() at 150", steps: [[100, tap], [150, jsClick]], writes: 1 },
      { id: "a tap at 100 ms (held), then Enter at 150", steps: [[100, tap], [150, key("Enter")]], writes: 1 },
      { id: "a tap at 100 ms (held), then Space at 150", steps: [[100, tap], [150, key("Space")]], writes: 1 },
      { id: "a tap at 100 ms (held), then a second tap at 450", steps: [[100, tap], [450, tap]], writes: 1, last: ">=" },
      { id: "a tap at 100 ms (held), then a second tap at 250", steps: [[100, tap], [250, tap]], writes: 0, last: "<" },
      { id: "right-click at 100 ms, then a tap at 450", steps: [[100, rightClick], [450, tap]], writes: 1, last: ">=" },
      { id: "right-click at 100 ms, then a tap at 250", steps: [[100, rightClick], [250, tap]], writes: 0, last: "<" },
      { id: "a touch cancelled at 100 ms, then a tap at 450", steps: [[100, cancelled], [450, tap]], writes: 1, last: ">=" },
      { id: "a touch cancelled at 100 ms, then a tap at 250", steps: [[100, cancelled], [250, tap]], writes: 0, last: "<" },
    ];
    for (const surface of ["list", "sheet"]) {
      for (const cs of rowCases) {
        const id = `${surface}: ${surface === "list" ? "the Search window closed" : "an overlay taken away"}, ${cs.id}`;
        await freshInbox(p, ORIGIN, surface);
        const t = await recorder(p);
        const s = surface === "list" ? await searchSetup(p) : await overlaySetup(p);
        check(`${id}: the gesture found its target`, !s.missing, s.missing ?? "");
        if (s.missing) continue;
        const spot = s.spots[0];
        await armChange(p, s.how, spot);
        await s.change();
        await p.waitForFunction(() => window.__changedAt !== null, null, { polling: "raf", timeout: 15000 });
        const there = await under(p, spot);
        await runSteps(cs.steps, spot);
        await settle(p, t);
        const downs = await downsOf();
        const aimed = there.key?.slice(2) ?? null;
        const timing = cs.last === ">=" ? downs.at(-1) >= 400 : cs.last === "<" ? downs.at(-1) < 400 : downs[0] < 400;
        check(
          `${id}: ${cs.writes ? "one write, to the page under it" : "nothing written"} (presses began ${downs.join("/")} ms after the change)`,
          there.writes && timing && t.writes.length === cs.writes && t.docs.every((d) => d === aimed),
          `${t.writes.join(", ") || "no writes"}; under ${there.word ?? "-"}`,
        );
        clickTable.push({ gate: "row", surface, id: cs.id, downs, writes: t.writes.length });
      }
    }

    // The page's gate. List: /review crosses from 701 to 390 px (the phone Inbox comes). Sheet: the sheet over a page
    // closes. A held tap holds only its own events: a later .click() or key on Open sidebar opens it the first time,
    // and a second tap is judged by its own pointerdown.
    const opensSidebar = async () => {
      const open = await p.locator(".web-sidebar.is-sheet-open").waitFor({ timeout: 1500 }).then(() => true, () => false);
      if (open) {
        await p.keyboard.press("Escape");
        await p.locator(".web-sidebar.is-sheet-open").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
      }
      return open;
    };
    const pageCases = [
      { id: "a held tap at 100 ms, then .click() on Open sidebar at 550 (the review's steps)", steps: (h, o) => [[100, () => tap(h)], [550, () => jsClick(o)]], opens: true },
      { id: "a held tap at 100 ms, then .click() on Open sidebar at 150", steps: (h, o) => [[100, () => tap(h)], [150, () => jsClick(o)]], opens: true },
      { id: "a held tap at 100 ms, then Enter on Open sidebar at 150", steps: (h, o) => [[100, () => tap(h)], [150, () => key("Enter")(o)]], opens: true },
      { id: "a held tap at 100 ms, then a tap on Open sidebar at 450", steps: (h, o) => [[100, () => tap(h)], [450, () => tap(o)]], opens: true, last: ">=" },
      { id: "a held tap at 100 ms, then a tap on Open sidebar at 250", steps: (h, o) => [[100, () => tap(h)], [250, () => tap(o)]], opens: false, last: "<" },
    ];
    for (const surface of ["list", "sheet"]) {
      for (const cs of pageCases) {
        const id = `page, ${surface}: ${surface === "list" ? "/review from 701 to 390 px" : "the sheet closed"}, ${cs.id}`;
        let opener;
        let harmless;
        if (surface === "list") {
          await p.setViewportSize({ width: 701, height: 844 });
          await freshInbox(p, ORIGIN, "list");
          await armWhen(".web-inbox-col.is-phone", false);
          await p.setViewportSize({ width: 390, height: 844 });
          await p.locator(".web-inbox-col.is-phone").waitFor({ timeout: 5000 });
          opener = await centre(p.locator(".web-list-col .web-list-menu").first());
          harmless = await centre(p.locator(".web-inbox-col .web-list-head h2").first());
        } else {
          await p.setViewportSize({ width: 390, height: 844 });
          await freshInbox(p, ORIGIN, "sheet");
          const close = await centre(p.locator(".web-inbox-handle").first());
          await armWhen(".web-inbox-col.is-sheet", true);
          await tap(close);
          await p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
          opener = await centre(p.locator(".web-topbar .web-sheet-open").first());
          harmless = await centre(p.locator(".cm-content").first());
        }
        await p.waitForFunction(() => window.__changedAt !== null, null, { polling: "raf", timeout: 15000 });
        await p.evaluate(() => {
          window.__heldDowns = [];
          addEventListener("pointerdown", (e) => window.__heldDowns.push(e.defaultPrevented), { capture: true });
        });
        await runSteps(cs.steps(harmless, opener), null);
        const opened = await opensSidebar();
        // The presses after the change (the sheet's own Close tap began just before it).
        const downs = (await downsOf()).filter((d) => d >= 0);
        const held = await p.evaluate(() => window.__heldDowns);
        const timing = cs.last === ">=" ? downs.at(-1) >= 400 : cs.last === "<" ? downs.at(-1) < 400 : true;
        check(
          `${id}: ${cs.opens ? "the sidebar opens" : "the sidebar stays shut"} (the first tap held: ${held[0]}; presses began ${downs.join("/")} ms after the change)`,
          held[0] === true && downs[0] < 400 && timing && opened === cs.opens,
          JSON.stringify({ opened, held, downs }),
        );
        clickTable.push({ gate: "page", surface, id: cs.id, downs, opened });
      }
    }
    await p.setViewportSize({ width: 390, height: 844 });
    await c.close();
  }

  async function underCases() {
    const SIZE = [390, 844];
    const ctxs = new Map();
    const pageFor = async (m, surface) => {
      const k = `${m} ${surface}`;
      if (!ctxs.has(k)) {
        const { mode, touch } = modeOf(m);
        const c = await newContext({ mode, touch });
        ctxs.set(k, { c, p: await signIn(c, `under-${k}`) });
      }
      return ctxs.get(k).p;
    };
    const only = process.env.WEB_E2E_UNDER ? process.env.WEB_E2E_UNDER.split(",") : null;
    for (const src of underSources().filter((x) => !only || only.includes(x.key))) {
      for (const m of src.modes ?? ["light touch"]) {
        const { touch } = modeOf(m);
        for (const surface of src.surfaces ?? ["list", "sheet"]) {
          const p = await pageFor(m, surface);
          const ats = process.env.WEB_E2E_UNDER_AT ? process.env.WEB_E2E_UNDER_AT.split(",").map(Number) : (src.at?.[m] ?? src.at?.all ?? [45, 350, 450]);
          for (const at of ats.flatMap((a) => Array(Number(process.env.WEB_E2E_UNDER_REPEAT || 1)).fill(a))) {
            const asked = at === 0 ? "as soon as it showed" : `at ${at} ms`;
            const id = `${m}, ${surface}: ${src.id}, then a press ${asked}`;
            const expect = (r) => (src.actsAlways ? 1 : r.gap >= 400 && r.there?.writes ? 1 : 0);
            const r = await timed(() => underReplay(p, surface, src, at, touch), [at === 0 ? 1 : at], (x) => ({ max: expect(x), doc: aimedOf(x) }));
            check(`${id}: the gesture found its target`, !r.missing, r.missing ?? "");
            if (r.missing) continue;
            if (!src.actsAlways) check(`${id}: …a write word was under the finger when it pressed`, r.there.writes, JSON.stringify(r.there));
            check(`${id}: …the setup's own writes went to the pages they aimed at`, !r.setupWrong, JSON.stringify(r.setupDocs));
            if (src.block && at < 400) check(`${id}: …the press began ${r.gap} ms after the change and its handler ran at ${r.handled} ms, past 400`, r.gap < 400 && r.handled >= 400, `${r.gap} / ${r.handled} ms`);
            if (src.block && at >= 400) check(`${id}: …the press began ${r.gap} ms after the change and its handler ran at ${r.handled} ms`, r.handled > r.gap + 20, `${r.gap} / ${r.handled} ms`);
            const want = expect(r);
            const ok = r.writes.length === want && r.docs.every((d) => d === aimedOf(r));
            check(
              `${id}: …seen ${r.gap} ms after the change, ${src.actsAlways ? "it acts at once" : r.gap >= 400 ? "it acts on its first activation, on the word under it" : "it writes nothing"}`,
              ok && (at === 0 || at >= 400 ? true : r.gap < 400) && (at >= 400 ? r.gap >= 400 : true),
              `${r.writes.join(", ") || "no writes"}; under ${r.there.word ?? "-"} on ${r.there.key ?? "-"}`,
            );
            underTable.push({ mode: m, surface, id: src.id, asked: at, gap: r.gap, handled: r.handled, writes: r.writes.length, under: r.there.word ?? null });
          }
        }
      }
    }
    // The Ask button and card: on a note the floating Ask sits under the sheet and Ctrl/Cmd J opens nothing over it.
    {
      const p = await pageFor("light touch", "sheet");
      await p.setViewportSize({ width: SIZE[0], height: SIZE[1] });
      await freshInbox(p, ORIGIN, "sheet");
      const pill = await p.evaluate(() => {
        const b = document.querySelector("[aria-label='Ask about this page']");
        const r = b?.getBoundingClientRect();
        const top = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
        return { there: !!b, underSheet: !!top?.closest(".web-inbox-col.is-sheet") };
      });
      await p.keyboard.press(process.platform === "darwin" ? "Meta+J" : "Control+J");
      await sleep(STILL_MS);
      const card = await p.locator(".web-page-ask-card").count();
      check("light touch, sheet: the floating Ask is under the sheet and Ctrl/Cmd J opens no Ask card over it (nothing of the Ask comes or goes over the Inbox)", pill.there && pill.underSheet && card === 0, JSON.stringify({ ...pill, card }));
    }
    // Normal use restarts nothing: an idle minute (the page's own motion under the sheet included), then presses, and
    // a press right after the person's own scroll.
    for (const surface of ["list", "sheet"]) {
      const p = await pageFor("light touch", surface);
      await p.setViewportSize({ width: SIZE[0], height: SIZE[1] });
      await freshInbox(p, ORIGIN, surface);
      const t = await recorder(p);
      const acted = [];
      for (let k = 0; k < 4; k++) {
        // Rows with a write word in view (a scroll by the page, not the person; nothing is stamped by it), then 15 s
        // untouched.
        for (let y = 0; y < 3000 && !(await writeSpots(p, { maxY: SIZE[1] - 160 })).length; y += 120) {
          await p.evaluate((d) => (document.querySelector(".web-inbox-col .web-inbox-rows").scrollTop += d), 120);
        }
        await sleep(15000);
        const [s] = await writeSpots(p, { maxY: SIZE[1] - 160 });
        if (!s) {
          acted.push("no word");
          continue;
        }
        const n = t.writes.length;
        const aimed = (await under(p, s)).key?.slice(2);
        await press(p, s.x, s.y, 0, true);
        await settle(p, t);
        // One write, to the row pressed.
        acted.push(t.docs.slice(n).every((d) => d === aimed) ? t.writes.length - n : "another row");
      }
      check(`light touch, ${surface}: a minute left alone, a press every 15 s on a write word acts each time`, acted.join(",") === "1,1,1,1", acted.join(","));
      underTable.push({ mode: "light touch", surface, id: "a minute left alone, a press every 15 s", writes: acted.filter((x) => x === 1).length, presses: 4 });
    }
    for (const m of ["light touch", "light mouse"]) {
      const { touch } = modeOf(m);
      for (const surface of ["list", "sheet"]) {
        const p = await pageFor(m, surface);
        await p.setViewportSize({ width: SIZE[0], height: SIZE[1] });
        await freshInbox(p, ORIGIN, surface);
        const t = await recorder(p);
        await p.evaluate(() => {
          window.__scrolledAt = 0;
          window.__downs = [];
          document.querySelector(".web-inbox-col .web-inbox-rows").addEventListener("scroll", () => (window.__scrolledAt = performance.now()), { passive: true });
          addEventListener("pointerdown", (e) => window.__downs.push(e.timeStamp), { capture: true });
        });
        const ul = await p.locator(".web-inbox-col .web-inbox-rows").boundingBox();
        const x = ul.x + ul.width / 2;
        const y = ul.y + ul.height * 0.7;
        if (touch) {
          if (!cdpOf.has(p)) cdpOf.set(p, await p.context().newCDPSession(p));
          const cdp = cdpOf.get(p);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          for (let i = 1; i <= 10; i++) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - i * 16 }] });
            await sleep(16);
          }
          await sleep(120);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } else {
          await p.mouse.move(x, y);
          await p.mouse.wheel(0, 160);
        }
        // Until the list has not scrolled for 3 frames, then 100 ms after its last scroll.
        await p.waitForFunction(
          () => window.__scrolledAt > 0 && performance.now() - window.__scrolledAt > 50,
          null,
          { polling: "raf", timeout: 5000 },
        );
        const lag = await p.evaluate(() => performance.now() - window.__scrolledAt);
        await sleep(Math.max(0, 100 - lag));
        const [s] = await writeSpots(p, { maxY: SIZE[1] - 160 });
        const n = t.writes.length;
        const aimed = s ? (await under(p, s)).key?.slice(2) : null;
        if (s) await press(p, s.x, s.y, 0, touch);
        await settle(p, t);
        const gap = Math.floor(await p.evaluate(() => window.__downs.at(-1) - window.__scrolledAt));
        check(`${m}, ${surface}: the person scrolls the list, then a press ${gap} ms after the scroll acts on its first activation, on the row pressed`, !!s && t.writes.length - n === 1 && t.docs[n] === aimed && gap < 400, `${t.writes.slice(n).join(", ") || "no writes"}; ${gap} ms`);
        underTable.push({ mode: m, surface, id: "the person's own scroll, then a press", gap, writes: t.writes.length - n });
      }
    }
    for (const { c } of ctxs.values()) await c.close();
  }

  // ── 4e. A row whose write is out: its name, reason and time stay 4.5:1 (review round 3) ──
  if (!ONLY) await busyContrast();
  async function busyContrast() {
    for (const mode of ["light", "dark"]) {
      const c = await newContext({ mode });
      const p = await signIn(c, `busy-${mode}`);
      for (const surface of ["list", "sheet"]) {
        await freshInbox(p, ORIGIN, surface);
        const pattern = /\/api\/notes\/[^/]+\/property$/;
        const hold = await holdWrites(p, pattern);
        const sent = p.waitForRequest((r) => r.method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
        await hit(rowOf(p, kinds.sortS.name).getByRole("button", { name: "File it", exact: true }));
        check(`${mode}, ${surface}: the held File it is ${kinds.sortS.name}'s`, docOfRequest(await sent) === docByName.get(kinds.sortS.name));
        await p.locator(".web-inbox-row.is-busy").waitFor({ timeout: 5000 });
        await p.mouse.move(-5, -5);
        await sleep(300);
        const words = await p.evaluate(() => {
          const li = document.querySelector(".web-inbox-row.is-busy");
          return { busy: li?.getAttribute("aria-busy"), hand: getComputedStyle(li.querySelector(".web-inbox-hand")).opacity, row: getComputedStyle(li).opacity, pageButton: !li.querySelector(".web-inbox-open").disabled };
        });
        await contrastOk(p, ".web-inbox-row.is-busy", `${surface}: a row whose write is out (its name, reason and time; its words are inert)`, mode, 2);
        check(`${mode}, ${surface}: the busy row says so (aria-busy), still opens its page, and only its inert words are drawn quiet`, words.busy === "true" && words.pageButton && words.row === "1" && Number(words.hand) < 1, JSON.stringify(words));
        const answered = p.waitForResponse((r) => r.request().method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
        hold.release();
        await answered;
        await hold.off();
      }
      await c.close();
    }
  }

  // ── 4f. The watcher runs only while the phone Inbox is on the screen (review round 4) ──
  if (!ONLY) await watcherLife();
  /**
   * Counts, in the page, what the watcher of `inboxUnderFinger.ts` leaves running: frame callbacks run per second
   * (anything that asks for every frame), ResizeObservers with a target in the Inbox, MutationObservers with a target in
   * the Inbox, and MutationObservers on the whole document (the watcher's look outside the Inbox). Installed before the
   * app's own scripts.
   */
  function countLive() {
    const ro = new Set();
    const mo = new Set();
    const R = window.ResizeObserver;
    window.ResizeObserver = class extends R {
      constructor(cb) {
        super(cb);
        this.__targets = new Set();
      }
      observe(t, o) {
        this.__targets.add(t);
        ro.add(this);
        return super.observe(t, o);
      }
      unobserve(t) {
        this.__targets.delete(t);
        return super.unobserve(t);
      }
      disconnect() {
        this.__targets.clear();
        ro.delete(this);
        return super.disconnect();
      }
    };
    const M = window.MutationObserver;
    window.MutationObserver = class extends M {
      constructor(cb) {
        super(cb);
        this.__targets = [];
      }
      observe(t, o) {
        this.__targets.push([t, o]);
        mo.add(this);
        return super.observe(t, o);
      }
      disconnect() {
        this.__targets = [];
        mo.delete(this);
        return super.disconnect();
      }
    };
    let frames = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((time) => {
      frames += 1;
      cb(time);
    });
    window.__live = () => {
      const col = document.querySelector(".web-inbox-col");
      const inCol = (n) => !!col && n.isConnected && col.contains(n);
      return {
        frames,
        inboxRO: [...ro].filter((o) => [...o.__targets].some(inCol)).length,
        inboxMO: [...mo].filter((o) => o.__targets.some(([n]) => inCol(n))).length,
        pageMO: [...mo].filter((o) => o.__targets.some(([n, opts]) => n === document.documentElement && opts?.subtree)).length,
        shown: !!col && col.getClientRects().length > 0,
      };
    };
  }
  /** What is live now, with the frame callbacks run over the next second. */
  async function liveNow(p) {
    const a = await p.evaluate(() => window.__live());
    await sleep(1000);
    const b = await p.evaluate(() => window.__live());
    return { ...b, perSecond: b.frames - a.frames };
  }
  async function watcherLife() {
    const c = await newContext({ mode: "light" });
    await c.addInitScript(countLive);
    const p = await signIn(c, "watcher-life");
    const noteUrl = `${ORIGIN}/v/demo-vault/n/${sheetDoc}`;
    const on = (l) => l.inboxRO >= 1 && l.inboxMO >= 1 && l.pageMO >= 1 && l.perSecond >= 40;
    const off = (l, base) => l.inboxRO === 0 && l.inboxMO === 0 && l.pageMO === base.pageMO && Math.abs(l.perSecond - base.perSecond) <= 15;
    const baseOf = async (url, width = 390) => {
      await p.setViewportSize({ width, height: 844 });
      await p.goto(url, { waitUntil: "load" });
      await sleep(5000);
      return liveNow(p);
    };
    const seen = {};
    // The pages as they are with no watcher ever started on them.
    const baseNote = await baseOf(noteUrl);
    const baseHome = await baseOf(`${ORIGIN}/v/demo-vault`);
    const baseWide = await baseOf(`${ORIGIN}/v/demo-vault/review`, 1280);
    await p.setViewportSize({ width: 390, height: 844 });
    // Visible: /review.
    await p.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
    await inboxReady(p);
    await sleep(STILL_MS);
    seen.visible = await liveNow(p);
    check("watcher: the Inbox on the screen (/review): one frame loop and its observers", seen.visible.shown && on(seen.visible), JSON.stringify(seen.visible));
    // Hidden behind a note opened from it, five seconds on.
    await hit(rowOf(p, SHEET_PAGE).locator(".web-inbox-name"));
    await p.waitForURL(/\/n\//, { timeout: 15000 });
    await sleep(5000);
    seen.hidden = await liveNow(p);
    check("watcher: hidden behind a note it opened, 5 s on: no frame loop, no observer (as the note loaded fresh)", !seen.hidden.shown && off(seen.hidden, baseNote), JSON.stringify({ hidden: seen.hidden, fresh: baseNote }));
    // The sheet over that note, then closed by its handle.
    const openSheet = async () => {
      await openSidebar(p);
      await sleep(STILL_MS);
      await hit(sideRow(p, "Inbox"));
      await p.locator(".web-inbox-col.is-sheet").waitFor({ timeout: 10000 });
      await inboxReady(p);
      await sleep(STILL_MS);
    };
    const closeSheet = async () => {
      await hit(p.locator(".web-inbox-handle"));
      await p.locator(".web-inbox-col.is-sheet").waitFor({ state: "detached", timeout: 5000 });
      await sleep(STILL_MS);
    };
    await openSheet();
    seen.sheet = await liveNow(p);
    check("watcher: the sheet open over a note: one frame loop and its observers", seen.sheet.shown && on(seen.sheet), JSON.stringify(seen.sheet));
    await closeSheet();
    await sleep(1000);
    seen.closed = await liveNow(p);
    check("watcher: the sheet closed: no frame loop, no observer left", !seen.closed.shown && off(seen.closed, baseNote), JSON.stringify({ closed: seen.closed, fresh: baseNote }));
    for (let i = 0; i < 20; i++) {
      await openSheet();
      await closeSheet();
    }
    await sleep(1000);
    seen.cycled = await liveNow(p);
    check("watcher: after 20 opens and closes of the sheet: none left", off(seen.cycled, baseNote), JSON.stringify({ cycled: seen.cycled, fresh: baseNote }));
    // Across 700 px, and on Home.
    await p.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
    await inboxReady(p);
    await sleep(STILL_MS);
    await p.setViewportSize({ width: 1280, height: 844 });
    await sleep(2000);
    seen.wide = await liveNow(p);
    check("watcher: /review widened to 1280 px (the desktop column): none left", off(seen.wide, baseWide), JSON.stringify({ wide: seen.wide, fresh: baseWide }));
    await p.setViewportSize({ width: 390, height: 844 });
    await sleep(STILL_MS + 500);
    seen.back = await liveNow(p);
    check("watcher: back to 390 px: one frame loop and its observers again", on(seen.back), JSON.stringify(seen.back));
    await openSidebar(p);
    await sleep(STILL_MS);
    await hit(sideRow(p, "Home"));
    await p.waitForURL(/\/v\/demo-vault\/?$/, { timeout: 15000 });
    await sleep(2000);
    seen.home = await liveNow(p);
    check("watcher: on Home: none left", off(seen.home, baseHome), JSON.stringify({ home: seen.home, fresh: baseHome }));
    lifeTable.push({ baseNote, baseHome, baseWide, ...seen });
    await c.close();
  }

  // ── 4g. Tab round the sheet: written, busy and toasts (review round 4) ──
  if (!ONLY) await sheetFocus();
  /**
   * The stops Tab must visit in the sheet, worked out by the browser itself: every focusable-looking element of the
   * sheet, then of the toasts, that takes focus when asked and is in the Tab order. Kept in the page as `__stops`.
   */
  function stopsNow(p) {
    return p.evaluate(() => {
      const sel = "button, [href], input, select, textarea, [tabindex]";
      const back = document.activeElement;
      const take = (root) =>
        root
          ? [...root.querySelectorAll(sel)].filter((el) => {
              if (el.tabIndex < 0) return false;
              el.focus({ preventScroll: true });
              return document.activeElement === el;
            })
          : [];
      window.__stops = [...take(document.querySelector(".web-inbox-col.is-sheet")), ...take(document.querySelector(".toast-viewport"))];
      back?.focus?.({ preventScroll: true });
      return window.__stops.map((el) => (el.closest(".toast") ? "toast:" : "") + (el.getAttribute("aria-label") || el.textContent.trim().slice(0, 24)));
    });
  }
  /** Tab (or Shift+Tab) `n` times from the first stop: where focus was after each, as indexes into `__stops` (-1: elsewhere). */
  async function walk(p, n, shift) {
    await p.evaluate(() => window.__stops[0].focus({ preventScroll: true }));
    const out = [];
    for (let i = 0; i < n; i++) {
      await p.keyboard.press(shift ? "Shift+Tab" : "Tab");
      out.push(await p.evaluate(() => window.__stops.indexOf(document.activeElement)));
    }
    return out;
  }
  async function sheetFocus() {
    // A mouse at 390 px: the sheet as on a phone, and a toast that stays while the pointer rests on it.
    const c = await newContext({ mode: "light", touch: false });
    const p = await signIn(c, "sheet-focus");
    const round = async (label, { toast }) => {
      if (toast) {
        const tb = await p.locator(".toast").last().boundingBox();
        await p.mouse.move(tb.x + 20, tb.y + tb.height / 2);
      } else {
        await p.mouse.move(195, 30);
        await p.waitForFunction(() => !document.querySelector(".toast"), null, { timeout: 15000 });
      }
      const names = await stopsNow(p);
      const n = names.length;
      const fwd = await walk(p, n, false);
      const back = await walk(p, n, true);
      const wantFwd = names.map((_, i) => (i + 1) % n);
      const wantBack = names.map((_, i) => (n - 1 - i + n) % n);
      const toastAt = names.findIndex((x) => x.startsWith("toast:"));
      check(
        `sheet focus, ${label}: Tab visits all ${n} stops in order and comes back to the first; Shift+Tab the same backwards; never outside, never an inert word${toast ? "; the toast's Dismiss right after the sheet's last stop" : ""}`,
        JSON.stringify(fwd) === JSON.stringify(wantFwd) && JSON.stringify(back) === JSON.stringify(wantBack) && (toast ? toastAt === n - 1 : toastAt === -1),
        `${n} stops (${names[n - 2]} | ${names[n - 1]}); Tab ${fwd.join(",")}; Shift+Tab ${back.join(",")}`,
      );
      focusTable.push({ label, stops: n, toast });
    };
    let rec = null;
    const fresh = async () => {
      await freshInbox(p, ORIGIN, "sheet");
      rec = await recorder(p);
      return rec;
    };
    const writeRow = async (which) => {
      const rows = await rowsNow(p);
      const writable = rows.filter((r) => r.main && !r.done && /^(File it|Still accurate)$/.test(r.words.at(-1)));
      const r = which === "first" ? writable[0] : which === "last" ? writable.at(-1) : writable[Math.floor(writable.length / 2)];
      await p.evaluate((key) => document.querySelector(`.web-inbox-row[data-key="${CSS.escape(key)}"]`).scrollIntoView({ block: "center" }), r.key);
      await sleep(STILL_MS);
      const n = rec.docs.length;
      await hit(rowOf(p, r.name).getByRole("button", { name: r.words.at(-1), exact: true }));
      await p.locator(`.web-inbox-row.is-done[data-key="${r.key}"]`).waitFor({ timeout: 5000 });
      await p.locator(".toast").first().waitFor({ timeout: 5000 });
      await settle(p, rec);
      check(`sheet focus: the ${which} row's ${r.words.at(-1)} went to ${r.name}, once`, JSON.stringify(rec.docs.slice(n)) === JSON.stringify([r.doc]), JSON.stringify(rec.docs.slice(n)));
      return r;
    };
    for (const which of ["first", "last", "middle"]) {
      await fresh();
      const r = await writeRow(which);
      await round(`a written row ${which} (${r.name}), a toast showing`, { toast: true });
      await round(`a written row ${which} (${r.name}), the toast gone`, { toast: false });
    }
    // A row whose write is out: its words are inert until the answer lands.
    {
      await freshInbox(p, ORIGIN, "sheet");
      const pattern = /\/api\/notes\/[^/]+\/property$/;
      const hold = await holdWrites(p, pattern);
      const sent = p.waitForRequest((r) => r.method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
      await hit(rowOf(p, kinds.sortS.name).getByRole("button", { name: "File it", exact: true }));
      check(`sheet focus: the held File it is ${kinds.sortS.name}'s`, docOfRequest(await sent) === docByName.get(kinds.sortS.name));
      await p.locator(".web-inbox-row.is-busy").waitFor({ timeout: 5000 });
      await round(`a row whose write is out (${kinds.sortS.name})`, { toast: false });
      const answered = p.waitForResponse((r) => r.request().method() !== "GET" && pattern.test(new URL(r.url()).pathname), { timeout: 10000 });
      hold.release();
      await answered;
      await hold.off();
    }
    // The review's own steps: the last row marked Still accurate, then Tab from its name and Shift+Tab from Close Inbox.
    {
      await fresh();
      const r = await writeRow("last");
      const tb = await p.locator(".toast").last().boundingBox();
      await p.mouse.move(tb.x + 20, tb.y + tb.height / 2);
      await stopsNow(p);
      const fromTitle = await p.evaluate((key) => {
        document.querySelector(`.web-inbox-row[data-key="${CSS.escape(key)}"] .web-inbox-open`).focus();
        return true;
      }, r.key);
      await p.keyboard.press("Tab");
      const afterTitle = await p.evaluate(() => (document.activeElement?.closest(".toast") ? "the toast's Dismiss" : document.activeElement?.closest(".web-inbox-col.is-sheet") ? "the sheet" : "outside"));
      await p.keyboard.press("Tab");
      const afterDismiss = await p.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);
      await p.locator(".web-inbox-handle").focus();
      await p.keyboard.press("Shift+Tab");
      const fromClose = await p.evaluate(() => (document.activeElement?.closest(".toast") ? "the toast's Dismiss" : document.activeElement?.getAttribute("aria-label") ?? "outside"));
      check(
        "sheet focus, the review's steps: Tab from the written last row's name reaches the toast's Dismiss, Tab again Close Inbox; Shift+Tab from Close Inbox the toast's Dismiss",
        fromTitle && afterTitle === "the toast's Dismiss" && afterDismiss === "Close Inbox" && fromClose === "the toast's Dismiss",
        JSON.stringify({ afterTitle, afterDismiss, fromClose }),
      );
      await p.mouse.move(195, 30);
    }
    await c.close();
  }

  // ── 4h. The other drawers' focus, against main (review round 4: the shared trap helper changed) ──
  if (!ONLY && mainServer) await drawersAgainstMain();
  async function drawersAgainstMain() {
    const frozen = Date.now();
    for (const preset of ["serenity", "graphite"]) {
      const pages = {};
      const ctxs = {};
      for (const [who, origin] of [
        ["branch", ORIGIN],
        ["main", MAIN_ORIGIN],
      ]) {
        ctxs[who] = await newContext({ preset, frozen });
        pages[who] = await signIn(ctxs[who], `${preset}-${who}-drawers`, origin, who === "branch");
      }
      for (const drawer of ["Properties", "Comments", "the sidebar sheet"]) {
        const got = {};
        for (const who of ["branch", "main"]) {
          const p = pages[who];
          const seq = [];
          for (const shift of [false, true]) {
            await p.goto(`${who === "branch" ? ORIGIN : MAIN_ORIGIN}/v/demo-vault/n/${sheetDoc}`, { waitUntil: "load" });
            await p.locator(".web-topbar .web-sheet-open").first().waitFor({ timeout: 15000 });
            // The note drawn out (its properties and text): Tab out of the sidebar sheet walks into it.
            await p.locator(".cm-content").first().waitFor({ timeout: 15000 });
            await p.evaluate(
              () =>
                new Promise((done) => {
                  let timer = setTimeout(finish, 800);
                  const mo = new MutationObserver(() => {
                    clearTimeout(timer);
                    timer = setTimeout(finish, 800);
                  });
                  function finish() {
                    mo.disconnect();
                    done();
                  }
                  mo.observe(document.body, { subtree: true, childList: true, characterData: true });
                  setTimeout(finish, 10000);
                }),
            );
            if (drawer === "the sidebar sheet") await openSidebar(p);
            else {
              await hit(p.getByRole("button", { name: "More", exact: true }));
              await hit(p.locator('[role="menu"] [role^="menuitem"]', { hasText: new RegExp(`^\\s*${drawer}\\s*$`) }).first());
              await p.locator(".web-drawer").waitFor({ timeout: 10000 });
            }
            await sleep(800);
            for (let i = 0; i < 37; i++) {
              await p.keyboard.press(shift ? "Shift+Tab" : "Tab");
              seq.push(
                await p.evaluate(() => {
                  const a = document.activeElement;
                  if (!a || a === document.body) return "body";
                  const where = a.closest(".web-drawer") ? "drawer" : a.closest(".web-sidebar") ? "sidebar" : a.closest(".web-topbar") ? "topbar" : "page";
                  // An editable area by its class: its text is CodeMirror's of the moment (the frontmatter drawn as
                  // the Properties row, or as its source once focus moves into it), a race in either build.
                  if (a.isContentEditable) return `${where}:${a.tagName}.${a.classList[0] ?? ""}`;
                  return `${where}:${a.tagName}:${(a.getAttribute("aria-label") || a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28)}`;
                }),
              );
            }
          }
          got[who] = seq;
        }
        const diff = got.branch.findIndex((x, i) => x !== got.main[i]);
        check(`${preset} at 390: ${drawer}, 37 Tabs and 37 Shift+Tabs land where main's do`, diff === -1 && got.branch.length === 74, diff === -1 ? `${new Set(got.branch).size} distinct stops` : `#${diff}: branch ${got.branch[diff]} | main ${got.main[diff]}`);
      }
      await ctxs.branch.close();
      await ctxs.main.close();
    }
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
        check(`${tag}: ${label} sends what main's menu pick or File it sends, to that row's page, and says what it says`, said.branch === said.main && /^PUT \/api\/notes\/[^/]+\/property \{"key":"type"/.test(said.branch) && said.branch.startsWith(`PUT /api/notes/${docByName.get(label === "File it" ? sortName : bareName)}/`), `${said.branch} | main: ${said.main}`);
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
  /** The page of each write in `sent`, so every real write is checked against the row it was made on. */
  const sentDocs = [];
  const onlyTo = (name) => sentDocs.length === 1 && sentDocs[0] === docByName.get(name);
  lp.on("request", (r) => {
    const u = new URL(r.url());
    if (r.method() !== "GET" && /\/api\/notes\/[^/]+\/(property|inbox|review|approvals)$/.test(u.pathname)) {
      sent.push(`${r.method()} ${u.pathname.replace(/[0-9a-f-]{36}/g, "<id>")} ${r.postData() ?? ""}`);
      sentDocs.push(docOfRequest(r));
    }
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
  check("…it sent one PUT of the type, to that row's page", sent.length === 1 && onlyTo(fileName) && sent[0].includes(`"key":"type"`) && sent[0].includes(JSON.stringify(suggested)), sent.join(", "));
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
  sentDocs.length = 0;
  await sleep(STILL_MS);
  await rowOf(lp, chooseName).getByRole("button", { name: `File as ${pickType}` }).tap();
  check("Choose type, a chip, then its confirm: one PUT of that type", await toastOk(lp, /^Filed “/), "");
  check("…the request, to that row's page", sent.length === 1 && onlyTo(chooseName) && sent[0].includes(`"key":"type"`), sent.join(", "));
  check("…the row stays open and done, at the height it had, so nothing under the finger moved", Math.abs((await rowOf(lp, chooseName).boundingBox()).height - tallOpen) < 1);
  check("…and the database has it", await untilType(chooseName, pickType.toLowerCase()) || (await untilType(chooseName, pickType)));
  // Leave without a type.
  const leaveName = sort.items.map((i) => i.relPath.split("/").pop().replace(/\.md$/, "")).find((n) => n !== fileName && n !== chooseName && !sort.items.find((i) => i.relPath.endsWith(`/${n}.md`))?.suggestion);
  check("there is another page with no type to leave without one", !!leaveName);
  await center(lp, leaveName);
  await rowOf(lp, leaveName).getByRole("button", { name: /^(Choose type|Change)$/ }).tap();
  await rowOf(lp, leaveName).getByRole("button", { name: "Leave without a type" }).tap();
  sent.length = 0;
  sentDocs.length = 0;
  await sleep(STILL_MS);
  await rowOf(lp, leaveName).getByRole("button", { name: "Leave it without a type" }).tap();
  check("Leave without a type, then its confirm: one PUT to this person's Inbox", (await toastOk(lp, /^Left “/)) && sent.length === 1 && onlyTo(leaveName) && /\/inbox \{"dismissed":true\}/.test(sent[0]), sent.join(", "));
  // Snooze 14 days, Still accurate.
  const checks = feed.items.filter((i) => !i.request && i.state !== "in_review").map((i) => i.relPath.split("/").pop().replace(/\.md$/, ""));
  await lp.locator('.web-inbox-col [role="tab"]', { hasText: "To approve" }).tap();
  await rowOf(lp, checks[0]).waitFor();
  await center(lp, checks[0]);
  await rowOf(lp, checks[0]).getByRole("button", { name: "Snooze" }).tap();
  await rowOf(lp, checks[0]).getByRole("button", { name: "14 days" }).tap();
  sent.length = 0;
  sentDocs.length = 0;
  await sleep(STILL_MS);
  await rowOf(lp, checks[0]).getByRole("button", { name: "Snooze 14 days" }).tap();
  check("Snooze, 14 days, then its confirm: one POST of a 14 day snooze", (await toastOk(lp, /^Snoozed “/)) && sent.length === 1 && onlyTo(checks[0]) && /\/review \{"action":"snooze","days":14\}/.test(sent[0]), sent.join(", "));
  await center(lp, checks[1]);
  sent.length = 0;
  sentDocs.length = 0;
  // Right after another row's write (it settled in place, so nothing moved), a write acts on the first tap.
  await rowOf(lp, checks[1]).getByRole("button", { name: "Still accurate", exact: true }).tap();
  check("Still accurate: one POST", (await toastOk(lp, /still accurate/)) && sent.length === 1 && onlyTo(checks[1]) && /\/review \{"action":"still_accurate"\}/.test(sent[0]), sent.join(", "));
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
  sentDocs.length = 0;
  await rowOf(lp, apprName).getByRole("button", { name: "Publish", exact: true }).tap();
  check("…Publish approves it", (await toastOk(lp, /^Approved and published/)) && sent.length === 1 && onlyTo(apprName) && /\/approvals /.test(sent[0]), sent.join(", "));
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
  console.log(`timed replays run again: ${reruns.length}${reruns.length ? ` (${reruns.join("; ")})` : ""}`);
  writeFileSync(join(SHOTS, "round4.json"), JSON.stringify({ lifeTable, focusTable }, null, 1));
  check("no page or console errors, no layout problems", problems.length === 0, problems.join(" | "));
  if (fails) exitCode = 1;
} catch (e) {
  if (e instanceof OnlyDone) {
    console.log(`${problems.length ? "FAIL" : "PASS"}  no page or console errors, no layout problems${problems.length ? `  (${problems.join(" | ")})` : ""}`);
    if (fails || problems.length) exitCode = 1;
  } else {
    console.error(e);
    if (problems.length) console.error(problems.join("\n"));
    for (const s of servers) console.error(`--- server ${s.origin}, last lines:\n${s.log.split("\n").slice(-30).join("\n")}`);
    exitCode = 1;
  }
} finally {
  await browser?.close().catch(() => undefined);
  await cleanup();
}
console.log(exitCode === 0 ? `ALL PASS: ${passes} checks (shots in ${SHOTS})` : `FAILED: ${fails || 1} failing, ${passes} passing checks`);
process.exit(exitCode);
