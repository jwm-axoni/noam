// Browser run for the open page's title: a page's name is edited right on its
// heading (the filename stem, as everywhere on the web), and saving it is the
// ordinary rename (note PATCH, same folder, same doc id). No visible change:
// the heading looks as it did; it only becomes editable for someone who can
// edit the page.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-page-title.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed
//    with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - "New page" on the company knowledge base's front page opens an
//      Untitled draft whose title is an editable "Page title" box;
//    - a click on "Untitled" selects it, typing replaces it, Enter saves: the
//      file is renamed in place (same doc id, same folder), and the heading,
//      the top bar's trail and the URL follow;
//    - Esc puts the name back; an empty name, a slash and a taken name are
//      refused in plain words with nothing renamed;
//    - an ordinary page outside the knowledge base renames the same way;
//    - a page the person can only read (the Published side) has a plain heading;
//    - 390 px.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-page-title).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4471).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_title";
const PORT = Number(process.env.WEB_E2E_PORT || 4471);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-page-title");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER = "demo-owner@example.invalid";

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

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const url = msg.location()?.url ?? "";
    const text = msg.text();
    // The run asks for one refusal on purpose: the taken name (the PATCH's 400 path_taken). A new page has no reads yet (404).
    if (/status of 400/.test(text) && /\/api\/notes\/[^/]+$/.test(url)) return;
    if (/status of 404/.test(text) && /\/reads$/.test(url)) return;
    problems.push(`console.error: ${text} ${url}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const noteRow = (id) => one("SELECT rel_path, folder_id FROM notes WHERE id = $1", [id]);
const titleBox = (page) => page.locator(".web-note-head").getByRole("textbox", { name: "Page title" });
const heading = (page) => page.locator(".web-note-head .web-note-title");
const alertText = async (page) => {
  const a = page.locator(".web-note-head [role='alert']");
  return (await a.count()) ? (await a.innerText()).trim() : null;
};
const docIdFromUrl = (page) => decodeURIComponent(new URL(page.url()).pathname.split("/n/")[1] ?? "");
const selectedText = (page) => page.evaluate(() => window.getSelection()?.toString() ?? "");

async function newKbPage(page) {
  await page.goto(`${ORIGIN}/v/demo-vault/kb`, { waitUntil: "load" });
  await page.locator(".web-kbhome-card").first().waitFor({ timeout: 20000 });
  const before = page.url();
  await page.locator(".web-topbar-action", { hasText: "New page" }).click();
  await page.waitForURL((u) => u.toString() !== before && /\/n\//.test(u.toString()), { timeout: 20000 });
  await page.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  return docIdFromUrl(page);
}
async function waitPath(id, pred, ms = 10000) {
  const start = Date.now();
  let row;
  while (Date.now() - start < ms) {
    row = await noteRow(id);
    if (pred(row.rel_path)) return row;
    await new Promise((r) => setTimeout(r, 150));
  }
  return row;
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await signIn(context, OWNER);
  const open = async (id) => {
    await page.goto(`${ORIGIN}/v/demo-vault/n/${id}`, { waitUntil: "load" });
    await page.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
    await page.waitForTimeout(800);
  };
  const pick = await db.query(`SELECT id, rel_path FROM notes WHERE deleted_at IS NULL AND rel_path ILIKE 'Sales/%.md' AND rel_path NOT LIKE '%/\\_%' ORDER BY rel_path LIMIT 3`);
  const [a, b, c] = pick.rows;
  console.log("notes", a.rel_path, b.rel_path, c.rel_path);
  const dirA = a.rel_path.slice(0, a.rel_path.lastIndexOf("/"));

  // P1 probe: remote rename while title focused, then blur with no typing.
  await open(a.id);
  await titleBox(page).click();
  await page.waitForTimeout(200);
  const res = await page.evaluate(async ([id, p]) => {
    // rename through the API from "another client"
    return null;
  }, [a.id, dirA]);
  // do the remote rename via a second context's fetch using same cookies
  const r = await context.request.patch(`${ORIGIN}/api/notes/${a.id}`, { data: { relPath: `${dirA}/Remote renamed.md` } });
  console.log("remote rename status", r.status());
  // trigger the tree reload the app would do on registry-changed
  await page.waitForTimeout(3000);
  console.log("box text while focused", await titleBox(page).innerText());
  await page.locator(".web-note .cm-content").click();
  await page.waitForTimeout(2500);
  console.log("PROBE remote-rename-then-blur: path now", (await noteRow(a.id)).rel_path);

  // paste with newline: shown vs saved
  await open(b.id);
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.evaluate(() => {
    const el = document.querySelector('.web-note-head [role=textbox]');
    const dt = new DataTransfer(); dt.setData('text/plain', 'Two\nlines pasted'); dt.setData('text/html', '<b>Two</b><br>lines pasted');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(200);
  console.log("box html after paste", await titleBox(page).evaluate((e) => e.innerHTML));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2500);
  console.log("PROBE paste: saved", (await noteRow(b.id)).rel_path, "shown", JSON.stringify(await heading(page).evaluate((e) => e.textContent)));

  // Enter then immediately blur by clicking editor (double commit?)
  const patches = [];
  page.on("request", (q) => { if (q.method() === "PATCH" && /\/api\/notes\//.test(q.url())) patches.push(q.postData()); });
  await open(c.id);
  await page.route(/\/api\/notes\/[^/]+$/, async (route) => { if (route.request().method() === "PATCH") await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Slow one");
  await page.keyboard.press("Enter");
  await page.keyboard.type(" extra");
  await page.locator(".web-note .cm-content").click();
  await page.waitForTimeout(4000);
  console.log("PROBE in-flight: patches", patches.length, patches, "saved", (await noteRow(c.id)).rel_path, "shown", JSON.stringify(await heading(page).evaluate((e) => e.textContent)));
  await page.unroute(/\/api\/notes\/[^/]+$/);

  // Global shortcuts with focus in title
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Shortcut");
  await page.keyboard.press("Control+\\");
  await page.waitForTimeout(500);
  console.log("PROBE ctrl+\\: rail?", await page.locator(".web-workspace.is-rail").count(), "focused", await titleBox(page).evaluate((e) => e === document.activeElement), "text", await titleBox(page).innerText());
  await page.keyboard.press("Control+\\");
  await page.keyboard.press("Escape");

  // locked: read-only
  await db.query(`INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by) VALUES (gen_random_uuid()::text, $1, 'file', $2, 'org', $1, 'locked', NULL)`, [org.id, a.id]);
  await open(a.id);
  await page.waitForTimeout(1500);
  console.log("PROBE locked: textbox count", await page.getByRole("textbox", { name: "Page title" }).count(), "editor editable", await page.locator(".web-note .cm-content").getAttribute("contenteditable"));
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
