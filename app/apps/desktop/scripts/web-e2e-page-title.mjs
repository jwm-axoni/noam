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
//      refused in plain words (the app's toast) with nothing renamed;
//    - while a rename is out the heading takes no typing (a held PATCH);
//    - an ordinary page outside the knowledge base renames the same way;
//    - a verified (locked) page's heading is plain until Edit, then renames
//      like any other (the verified lock, #173: the page opens read-only);
//    - a published knowledge base page opens on its Published side, whose
//      heading is plain (read-only);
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
// A refusal is said in the app's ordinary toast (the heading gains no new look).
const toastWith = async (page, text) => {
  try {
    await page.locator(".toast-text", { hasText: text }).first().waitFor({ timeout: 8000 });
    return true;
  } catch {
    return false;
  }
};
const noTitleAlert = async (page) => (await page.locator(".web-note-head [role='alert']").count()) === 0;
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
  const kb = await one(
    `SELECT k.folder_id, f.path FROM knowledge_bases k JOIN folders f ON f.id = k.folder_id
      WHERE k.org_id = $1 AND k.group_id IS NULL`,
    [org.id],
  );
  check("the demo seed gives the company a knowledge base", !!kb, kb?.path);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── A new knowledge base page (the reported bug) ──────────────────────────
  const id = await newKbPage(page);
  const made = await noteRow(id);
  check("New page makes an Untitled draft in the knowledge base", !!made && made.rel_path.startsWith(`${kb.path}/Untitled`), made?.rel_path);
  await page.screenshot({ path: join(SHOTS, "title-1-new-untitled-1280.png") });
  check("its title is an editable Page title box", (await titleBox(page).count()) === 1);
  check("…inside the page's one level-1 heading", (await page.locator(".web-note-head").getByRole("heading", { level: 1 }).count()) === 1);
  await titleBox(page).click();
  check("a click on Untitled selects the whole name", (await selectedText(page)) === (await titleBox(page).innerText()).trim(), await selectedText(page));
  await page.keyboard.type("Expense policy");
  await page.screenshot({ path: join(SHOTS, "title-2-typing-1280.png") });
  await page.keyboard.press("Enter");
  const renamed = await waitPath(id, (p) => p === `${kb.path}/Expense policy.md`);
  check("Enter renames the file in place", renamed.rel_path === `${kb.path}/Expense policy.md`, renamed.rel_path);
  check("…in the same folder", renamed.folder_id === made.folder_id);
  await page.waitForFunction(() => document.querySelector(".web-topbar")?.textContent?.includes("Expense policy"), null, { timeout: 10000 });
  check("…the heading shows the new name", (await heading(page).innerText()).trim() === "Expense policy");
  check("…the trail follows", (await page.locator(".web-topbar").innerText()).includes("Expense policy"));
  check("…and the same page stays open", docIdFromUrl(page) === id);
  check("…the editor no longer has focus in the title", !(await titleBox(page).evaluate((el) => el === document.activeElement)));
  await page.screenshot({ path: join(SHOTS, "title-3-renamed-1280.png") });

  // Esc puts it back.
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Not this");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(600);
  check("Esc puts the name back", (await heading(page).innerText()).trim() === "Expense policy");
  check("…and renames nothing", (await noteRow(id)).rel_path === `${kb.path}/Expense policy.md`);

  // Refusals, in plain words, with nothing renamed.
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Travel/abroad");
  await page.keyboard.press("Enter");
  check("a slash is refused in plain words, in a toast", await toastWith(page, "A name can't contain /"));
  check("…the heading itself gains no error line", await noTitleAlert(page));
  check("…and the box keeps what was typed", (await titleBox(page).innerText()).trim() === "Travel/abroad");
  check("…with nothing renamed", (await noteRow(id)).rel_path === `${kb.path}/Expense policy.md`);
  await page.screenshot({ path: join(SHOTS, "title-4-refused-1280.png") });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check("…Esc puts the name back", (await heading(page).innerText()).trim() === "Expense policy");

  // A slow rename: the heading takes no typing until it is saved, so nothing typed meanwhile is lost.
  let release;
  const held = new Promise((r) => (release = r));
  await page.route(/\/api\/notes\/[^/]+$/, async (route) => {
    if (route.request().method() === "PATCH") await held;
    await route.fallback();
  });
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Expense rules");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  check("while a rename is out the heading takes no typing", (await page.locator(".web-note-head .web-note-title-text").getAttribute("contenteditable")) === "false");
  check("…and says it is busy", (await page.locator(".web-note-head .web-note-title-text").getAttribute("aria-busy")) === "true");
  release();
  const slow = await waitPath(id, (p) => p === `${kb.path}/Expense rules.md`);
  await page.unroute(/\/api\/notes\/[^/]+$/);
  check("…then the rename lands", slow.rel_path === `${kb.path}/Expense rules.md`, slow.rel_path);
  await page.waitForFunction(() => document.querySelector(".web-note-head .web-note-title-text")?.getAttribute("contenteditable") === "plaintext-only", null, { timeout: 10000 });
  check("…and the heading is editable again", true);
  await page.waitForFunction(() => document.querySelector(".web-note-head .web-note-title")?.textContent === "Expense rules", null, { timeout: 10000 });
  // Back to the name the rest of the run uses.
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Expense policy");
  await page.keyboard.press("Enter");
  check("…and renames back", (await waitPath(id, (p) => p === `${kb.path}/Expense policy.md`)).rel_path === `${kb.path}/Expense policy.md`);

  // A second new page, named like the first: the folder already has one.
  const id2 = await newKbPage(page);
  await titleBox(page).click();
  await page.keyboard.type("Expense policy");
  await page.keyboard.press("Enter");
  check("a taken name is refused in plain words", await toastWith(page, "A page with that name is already in this folder."));
  check("…and nothing is renamed", (await noteRow(id2)).rel_path.startsWith(`${kb.path}/Untitled`), (await noteRow(id2)).rel_path);
  await page.waitForTimeout(300);
  check("…and the heading shows the page's real name again", (await heading(page).innerText()).trim().startsWith("Untitled"), await heading(page).innerText());
  await page.keyboard.press("Escape");
  // Empty: refused, the old name stays.
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  check("an empty name is refused in plain words", await toastWith(page, "A page needs a name."));
  await page.keyboard.press("Escape");
  // Clicking away saves, like Enter.
  await titleBox(page).click();
  await page.keyboard.type("Expense FAQ");
  await page.locator(".web-note .cm-content").click();
  const blurred = await waitPath(id2, (p) => p.endsWith("/Expense FAQ.md"));
  check("clicking away saves the name too", blurred.rel_path === `${kb.path}/Expense FAQ.md`, blurred.rel_path);

  // ── An ordinary page, outside every knowledge base ────────────────────────
  // Not a verified one: those open locked (read-only) until Edit, which the
  // next section covers. The verification GET is the lock's one authority.
  const isLocked = async (docId) => {
    const r = await page.request.get(`${ORIGIN}/api/notes/${encodeURIComponent(docId)}/verification`);
    if (!r.ok()) throw new Error(`verification GET ${r.status()} for ${docId}`);
    return (await r.json()).locked === true;
  };
  const hrPages = (
    await db.query(
      `SELECT id, rel_path FROM notes WHERE deleted_at IS NULL AND rel_path ILIKE 'HR/%.md' AND rel_path NOT ILIKE '%knowledge base%'
         AND rel_path NOT LIKE '%/\\_%' ORDER BY rel_path`,
    )
  ).rows;
  let plain = null;
  let verified = null;
  for (const row of hrPages) {
    if (await isLocked(row.id)) verified ??= row;
    else plain ??= row;
    if (plain && verified) break;
  }
  check("the demo seed has an ordinary HR page", !!plain, plain?.rel_path);
  await page.goto(`${ORIGIN}/v/demo-vault/n/${plain.id}`, { waitUntil: "load" });
  await page.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
  await titleBox(page).waitFor({ timeout: 10000 });
  const dir = plain.rel_path.slice(0, plain.rel_path.lastIndexOf("/"));
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Renamed from its title");
  await page.keyboard.press("Enter");
  const plainAfter = await waitPath(plain.id, (p) => p === `${dir}/Renamed from its title.md`);
  check("an ordinary page renames from its title too", plainAfter.rel_path === `${dir}/Renamed from its title.md`, plainAfter.rel_path);

  // ── A verified page: locked until Edit, then its title renames too ───────
  check("the demo seed has a verified (locked) HR page", !!verified, verified?.rel_path);
  await page.goto(`${ORIGIN}/v/demo-vault/n/${verified.id}`, { waitUntil: "load" });
  await page.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
  const editBtn = page.getByRole("button", { name: "Edit", exact: true });
  await editBtn.waitFor({ timeout: 10000 });
  check("a locked page's heading is plain, not a box", (await titleBox(page).count()) === 0);
  check("…and not editable", (await page.locator(".web-note-head [contenteditable]").count()) === 0);
  await editBtn.click();
  await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
  await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
  await titleBox(page).waitFor({ timeout: 10000 });
  check("after Edit the heading is the Page title box", (await titleBox(page).count()) === 1);
  const vDir = verified.rel_path.slice(0, verified.rel_path.lastIndexOf("/"));
  const vStem = verified.rel_path.slice(vDir.length + 1, -3);
  await titleBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(`${vStem} (renamed)`);
  await page.keyboard.press("Enter");
  const vAfter = await waitPath(verified.id, (p) => p === `${vDir}/${vStem} (renamed).md`);
  check("…and renames the page", vAfter.rel_path === `${vDir}/${vStem} (renamed).md`, vAfter.rel_path);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.waitForTimeout(300);
  check("Done locks the heading again", (await titleBox(page).count()) === 0 && (await editBtn.count()) === 1);

  // ── Read-only: a published knowledge base page opens on its Published side ──
  const RULES = "Sales/Knowledge base/Pricing/Pricing approval rules.md";
  const rules = await one(`SELECT id FROM notes WHERE rel_path = $1 AND deleted_at IS NULL`, [RULES]);
  check("the demo seed has a published knowledge base page", !!rules, RULES);
  await page.goto(`${ORIGIN}/v/demo-vault/n/${rules.id}`, { waitUntil: "load" });
  await page.locator(".web-kb-published .cm-content").waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  check("…it opens on the Published side", (await page.locator(".web-kb-published").count()) === 1);
  check("…whose heading is plain, not a box", (await page.getByRole("textbox", { name: "Page title" }).count()) === 0);
  check("…and not editable", (await page.locator(".web-note-head [contenteditable]").count()) === 0);
  await page.screenshot({ path: join(SHOTS, "title-6-published-1280.png") });

  // ── 390 px ───────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const pp = await signIn(phone, OWNER);
  checkLayoutOnScreenshots(pp, problems, "phone ");
  await pp.goto(`${ORIGIN}/v/demo-vault/n/${id}`, { waitUntil: "load" });
  await pp.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
  await titleBox(pp).waitFor({ timeout: 10000 });
  await titleBox(pp).click();
  await pp.keyboard.press("ControlOrMeta+a");
  await pp.keyboard.type("Expense policy for everyone");
  await pp.keyboard.press("Enter");
  const phoneAfter = await waitPath(id, (p) => p.endsWith("/Expense policy for everyone.md"));
  check("390 px: the title renames too", phoneAfter.rel_path === `${kb.path}/Expense policy for everyone.md`, phoneAfter.rel_path);
  await pp.waitForTimeout(400);
  await pp.screenshot({ path: join(SHOTS, "title-5-phone-390.png") });
  await phone.close();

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
