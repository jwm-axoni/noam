// Browser run for the Mac app's Folders section (picked option A "A Folders
// section in the sidebar", docs/design/mac-folders/), on the Mac shell
// (`web/DesktopWebApp.tsx`, `noam.desktop.shell = "web"`).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-mac-folders.mjs
//
// Same set-up as web-e2e-mac-shell.mjs: the built web bundle on a second origin
// (localhost:1420), a stand-in for Tauri's bridge that answers from
// localStorage, the real server on a demo seed. The stand-in also answers
// `folder_exists` and Finder's `reveal_item_in_dir`, and the run binds the demo
// workspace to `/Users/user/Noam/<name>` the way the classic app does
// (`context.orgVaults`).
//
// Checks: the band sits under Filters and before Starred, with the folder's
// place on this Mac; the tree opens and folds; a folder fills the list with its
// pages (the server's count); the right-click menu (New page, New folder,
// Rename, Reveal in Finder) and each of its writes reach the server; a rename
// keeps the list open under the new name; with no folder bound the line says
// so and Reveal is off; the slim bar's menu has a Folders group; and a browser
// tab on the server never draws the section. Every screenshot runs the shared
// layout check. Saves screenshots to WEB_E2E_SHOTS (default
// <tmpdir>/noam-web-e2e-mac-folders).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4433),
// WEB_E2E_APP_PORT (1420).

import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const pg = createRequire(join(serverDir, "package.json"))("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_macfolders";
const PORT = Number(process.env.WEB_E2E_PORT || 4433);
const SERVER = `http://127.0.0.1:${PORT}`;
// `tauri dev`'s own origin, which the server already trusts for the Mac app
// (Better Auth `trustedOrigins`, CORS), standing in for `tauri://localhost`.
const APP_PORT = Number(process.env.WEB_E2E_APP_PORT || 1420);
const APP = `http://localhost:${APP_PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-mac-folders");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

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
    BETTER_AUTH_URL: SERVER,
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

// The stand-in for `tauri://localhost`: the same build, from another origin.
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json", ".wasm": "application/wasm" };
const appServer = createServer((req, res) => {
  const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0])).replace(/^(\.\.[/\\])+/, "");
  let file = join(WEB_APP_DIR, path);
  if (!file.startsWith(WEB_APP_DIR) || !existsSync(file) || statSync(file).isDirectory()) file = join(WEB_APP_DIR, "index.html");
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => appServer.listen(APP_PORT, "localhost", r));

async function waitForHealth(ms = 30000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      if ((await fetch(`${SERVER}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${serverLog}`);
}

// Runs in the page before any of its scripts, as Tauri's own bridge would.
function tauriStandIn() {
  const KEY = "__tauri_stand_in";
  const read = () => JSON.parse(localStorage.getItem(KEY) || '{"server":null,"keychain":{},"opened":[],"calls":[]}');
  const write = (s) => localStorage.setItem(KEY, JSON.stringify(s));
  localStorage.setItem("noam.desktop.shell", "web");
  let next = 1;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback(cb) {
      const id = next++;
      window[`_${id}`] = cb;
      return id;
    },
    unregisterCallback() {},
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      const s = read();
      s.calls.push(cmd);
      let out = null;
      if (cmd === "get_server_url") out = s.server;
      else if (cmd === "set_server_url") s.server = args.url;
      else if (cmd === "keychain_get") out = s.keychain[args.serviceKey] ?? null;
      else if (cmd === "keychain_set") s.keychain[args.serviceKey] = args.value;
      else if (cmd === "keychain_delete") delete s.keychain[args.serviceKey];
      else if (cmd === "plugin:opener|open_url") s.opened.push(args.url);
      else if (cmd === "plugin:opener|reveal_item_in_dir") s.revealed = [...(s.revealed || []), ...(args.paths || [])];
      else if (cmd === "folder_exists") out = (s.folders || []).includes(args.path);
      write(s);
      return out;
    },
  };
}

const problems = [];
let browser;
let exitCode = 0;
const shot = async (page, name) => {
  const file = join(SHOTS, `${name}.png`);
  await page.screenshot({ path: file });
  return file;
};
const standIn = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("__tauri_stand_in") || "{}"));

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 820 },
    userAgent: MAC_UA,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addInitScript(tauriStandIn);
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "mac ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // The native menu is the Mac app's own; the stand-in has no menu plugin.
    if (/menu|plugin:/i.test(text)) return;
    problems.push(`console.error: ${text} ${msg.location().url ?? ""}`);
  });
  const apiCalls = [];
  page.on("request", (req) => {
    const url = req.url();
    if (url.startsWith(`${SERVER}/api/`) && req.method() !== "OPTIONS") {
      apiCalls.push({ url, method: req.method(), auth: req.headers()["authorization"] ?? null });
    }
  });
  const shots = [];

  const owner = (
    await db.query(
      `select o.id, o.name from organization o join member m on m."organizationId" = o.id join "user" u on u.id = m."userId"
        where u.email = $1 and m.role = 'owner' order by o."createdAt" limit 1`,
      [OWNER.email],
    )
  ).rows[0];
  const vault = (await db.query("select id from vaults where organization_id = $1 order by created_at limit 1", [owner.id])).rows[0];
  const ROOT = `/Users/user/Noam/${owner.name}`;
  const folderRow = (name) => page.locator(".web-folder-row", { has: page.locator(".web-sec-label", { hasText: new RegExp(`^${name}$`) }) });
  const folderByPath = async (path) => (await db.query("select id, path from folders where vault_id = $1 and path = $2", [vault.id, path])).rows[0] ?? null;
  const bind = (on) =>
    page.evaluate(
      ([org, root, on]) => {
        localStorage.setItem("context.orgVaults", JSON.stringify(on ? { [org]: root } : {}));
        const s = JSON.parse(localStorage.getItem("__tauri_stand_in") || "{}");
        s.folders = on ? [root] : [];
        localStorage.setItem("__tauri_stand_in", JSON.stringify(s));
      },
      [owner.id, ROOT, on],
    );

  // ---- Sign in on the Mac shell, then bind the workspace to a folder on this Mac
  await page.goto(`${APP}/`, { waitUntil: "load" });
  await page.getByLabel("Server address", { exact: true }).waitFor({ timeout: 20000 });
  await page.getByLabel("Server address", { exact: true }).fill(SERVER);
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/v/"), null, { timeout: 20000 });
  await bind(true);
  await page.reload({ waitUntil: "load" });
  const band = page.locator(".web-sec-folders");
  await band.waitFor({ timeout: 20000 });
  await page.locator(".web-folders-loc").waitFor({ timeout: 10000 });

  // ---- Where it sits and what it says ------------------------------------------
  const heads = await page.$$eval(".web-sections .web-sec-head", (els) => els.map((e) => e.textContent.trim().toLowerCase()));
  const at = (h) => heads.indexOf(h);
  check("Folders sits under Filters", at("folders") > at("filters") && at("filters") > at("types"), heads.join(" | "));
  check("and before Starred", at("starred") === -1 || at("folders") < at("starred"), heads.join(" | "));
  const line = (await page.locator(".web-folders-loc").innerText()).trim();
  check("the line names where it lives on this Mac", line === `~/Noam/${owner.name} · On this Mac`, line);
  check("it never claims Synced before saving to disk is on", !/Synced/.test(line));
  // What the reader may see is the server's answer (`GET /api/folders`), not every row in the table.
  const bearer = (await standIn(page)).keychain[`session-v2:${SERVER}`];
  const seen = await (await fetch(`${SERVER}/api/folders?vaultId=${vault.id}`, { headers: { authorization: `Bearer ${bearer}` } })).json();
  const tops = seen.folders.map((f) => f.path).filter((p) => !p.includes("/"));
  const drawnTops = await page.$$eval('.web-folder-row[data-depth="1"] .web-sec-label', (els) => els.map((e) => e.textContent.trim()));
  check("the top of the tree is the workspace's top folders", tops.length > 0 && tops.every((t) => drawnTops.includes(t)) && drawnTops.length === tops.length, `${drawnTops.join(",")} vs ${tops.join(",")}`);
  check("in Finder's order", JSON.stringify(drawnTops) === JSON.stringify([...drawnTops].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))));

  // ---- The tree opens and folds ------------------------------------------------
  await page.getByRole("button", { name: "Open HR" }).click();
  await folderRow("Policies").waitFor({ timeout: 5000 });
  check("opening HR shows its folders one level in", (await folderRow("Policies").getAttribute("data-depth")) === "2");

  // ---- A folder fills the list -------------------------------------------------
  const policies = await folderByPath("HR/Policies");
  await folderRow("Policies").locator(".web-folder-open").click();
  await page.locator(".web-list-col .web-list-item").first().waitFor({ timeout: 20000 });
  const title = (await page.locator(".web-list-col").first().getAttribute("aria-label")) ?? "";
  check("the list is the folder, by name", title.startsWith("Policies"), title);
  check("its pages are read by folder id", apiCalls.some((c) => c.url.includes("/notes-list") && c.url.includes(`folderId=${policies.id}`)));
  const token = (await standIn(page)).keychain[`session-v2:${SERVER}`];
  const api = await (await fetch(`${SERVER}/api/vaults/${vault.id}/notes-list?folderId=${policies.id}&limit=200`, { headers: { authorization: `Bearer ${token}` } })).json();
  const drawn = await page.locator(".web-list-col .web-list-item").count();
  check("every page the server lists for the folder is drawn", drawn === api.total, `${drawn} vs ${api.total}`);
  check("the folder's row is the open one", (await folderRow("Policies").evaluate((el) => el.classList.contains("is-active"))));
  await page.locator(".web-list-col .web-list-item", { hasText: "Expense reimbursement" }).first().click();
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  shots.push(await shot(page, "1-policies-open"));

  // A reload keeps the folder open, and its parents unfolded.
  await page.reload({ waitUntil: "load" });
  await folderRow("Policies").waitFor({ timeout: 20000 });
  check("a reload keeps the folder's list and opens its parents", (await folderRow("Policies").evaluate((el) => el.classList.contains("is-active"))));

  // ---- The right-click menu ----------------------------------------------------
  await folderRow("Policies").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Actions for Policies" });
  await menu.waitFor();
  const items = await menu.getByRole("menuitem").allInnerTexts();
  check("the menu is New page, New folder, Rename, Reveal in Finder", JSON.stringify(items.map((s) => s.trim())) === JSON.stringify(["New page", "New folder", "Rename", "Reveal in Finder"]), items.join(","));
  shots.push(await shot(page, "2-folder-menu"));
  await menu.getByRole("menuitem", { name: "Reveal in Finder" }).click();
  await page.waitForTimeout(200);
  check("Reveal in Finder shows that folder on this Mac", ((await standIn(page)).revealed || []).includes(`${ROOT}/HR/Policies`), JSON.stringify((await standIn(page)).revealed));

  // The menu key opens it too.
  await folderRow("Engineering").locator(".web-folder-open").focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menu", { name: "Actions for Engineering" }).waitFor();
  check("Shift+F10 opens the menu on the focused folder", true);
  await page.keyboard.press("Escape");
  check("Esc closes it", (await page.getByRole("menu").count()) === 0);

  // New folder inside HR, a taken name refused in place.
  await folderRow("HR").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  check("the window says where it goes", (await dialog.getByRole("heading").innerText()).includes("New folder in HR"));
  await dialog.getByLabel("Folder name").fill("policies");
  await dialog.getByRole("button", { name: "Make folder" }).click();
  check("a sibling's name is refused in place", /already/.test(await dialog.getByRole("alert").innerText()));
  await dialog.getByLabel("Folder name").fill("Starters");
  await dialog.getByRole("button", { name: "Make folder" }).click();
  await folderRow("Starters").waitFor({ timeout: 10000 });
  await dialog.waitFor({ state: "detached", timeout: 10000 });
  const starters = await folderByPath("HR/Starters");
  check("New folder reaches the server", !!starters);

  // Open it as the list, then rename it: the list follows.
  await folderRow("Starters").locator(".web-folder-open").click();
  await page.waitForFunction(() => (document.querySelector(".web-list-col")?.getAttribute("aria-label") ?? "").startsWith("Starters"), null, { timeout: 10000 });
  await folderRow("Starters").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await dialog.getByLabel("Folder name").fill("Starters 2027");
  await dialog.getByRole("button", { name: "Rename" }).click();
  await folderRow("Starters 2027").waitFor({ timeout: 10000 });
  const renamed = await folderByPath("HR/Starters 2027");
  check("Rename reaches the server and keeps the folder's id", !!renamed && renamed.id === starters.id);
  await page.waitForFunction(() => (document.querySelector(".web-list-col")?.getAttribute("aria-label") ?? "").startsWith("Starters 2027"), null, { timeout: 10000 });
  check("the open list follows the rename", true);

  // New page lands in the folder.
  await folderRow("Starters 2027").click({ button: "right" });
  const hashBefore = await page.evaluate(() => location.hash);
  await page.getByRole("menuitem", { name: "New page" }).click();
  await page.waitForFunction((h) => /\/n\//.test(location.hash) && location.hash !== h, hashBefore, { timeout: 20000 });
  const made = (await db.query("select rel_path from notes where vault_id = $1 and rel_path like 'HR/Starters 2027/%' and deleted_at is null", [vault.id])).rows;
  check("New page makes a page in that folder", made.length === 1, made.map((r) => r.rel_path).join(","));

  // The head's "+" adds a folder at the top (the owner may). On the Mac it is a
  // small menu: New folder, or Open a folder on this Mac (web-e2e-open-folder.mjs).
  await band.getByRole("button", { name: "Add a folder" }).click();
  await page.getByRole("menuitem", { name: /^New folder/ }).click();
  await dialog.getByLabel("Folder name").fill("Operations");
  await dialog.getByRole("button", { name: "Make folder" }).click();
  await folderRow("Operations").waitFor({ timeout: 10000 });
  check("the head's + adds a top folder", !!(await folderByPath("Operations")));

  // ---- Folding is remembered ---------------------------------------------------
  await band.locator(".web-sec-head").click();
  check("the head folds the section", (await page.locator("#web-sec-folders").count()) === 0);
  await page.reload({ waitUntil: "load" });
  await band.waitFor({ timeout: 20000 });
  check("and stays folded after a reload", (await page.locator("#web-sec-folders").count()) === 0);
  await band.locator(".web-sec-head").click();
  await page.locator("#web-sec-folders").waitFor();

  // ---- Dark mode -----------------------------------------------------------------
  await page.emulateMedia({ colorScheme: "dark" });
  await folderRow("Policies").locator(".web-folder-open").click();
  await page.locator(".web-list-col .web-list-item").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(400);
  shots.push(await shot(page, "4-dark"));
  await page.emulateMedia({ colorScheme: "light" });

  // ---- The slim bar --------------------------------------------------------------
  await page.keyboard.press("ControlOrMeta+Backslash");
  await page.locator(".web-workspace.is-rail").waitFor({ timeout: 5000 });
  check("the slim bar draws no Folders band", (await page.locator(".web-sec-folders").count()) === 0);
  await page.locator(".web-rail-menu-btn, [aria-haspopup='menu'][aria-label*='and more']").first().click();
  await page.waitForTimeout(200);
  const railText = await page.locator(".web-rail-menu, [role='menu']").last().innerText();
  check("its one menu has a Folders group with the top folders", /folders/i.test(railText) && /\bHR\b/.test(railText), railText.replace(/\n/g, " | ").slice(0, 200));
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+Backslash");
  await band.waitFor({ timeout: 5000 });

  // ---- No folder on this Mac -------------------------------------------------------
  await bind(false);
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-folders-loc").waitFor({ timeout: 20000 });
  const none = (await page.locator(".web-folders-loc").innerText()).trim();
  // The Mac app makes the workspace a folder when none is bound (the classic
  // switch); the stand-in has no Rust to finish that, so it stays opening.
  check("with no folder bound the line says so", ["Not saved on this Mac yet", "Opening…"].includes(none), none);
  await folderRow("HR").click({ button: "right" });
  const reveal = page.getByRole("menuitem", { name: "Reveal in Finder" });
  check("and Reveal in Finder is off", await reveal.isDisabled());
  shots.push(await shot(page, "3-not-on-this-mac"));
  await page.keyboard.press("Escape");

  // ---- A browser tab never draws it --------------------------------------------------
  const tab = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const web = await tab.newPage();
  await web.goto(`${SERVER}/sign-in`, { waitUntil: "load" });
  await web.getByLabel("Email").fill(OWNER.email);
  await web.getByLabel("Password").fill(OWNER.password);
  await web.getByRole("button", { name: "Sign in" }).click();
  await web.locator(".web-sections").waitFor({ timeout: 20000 });
  await web.waitForTimeout(800);
  check("a browser tab has no Folders section", (await web.locator(".web-sec-folders").count()) === 0);
  await tab.close();

  check("no page errors", problems.length === 0, problems.slice(0, 5).join(" | "));
  console.log(`screenshots: ${SHOTS}`);
} catch (e) {
  exitCode = 1;
  console.error(e);
  try {
    const pages = browser?.contexts().flatMap((c) => c.pages()) ?? [];
    if (pages[0]) {
      await pages[0].screenshot({ path: join(SHOTS, "failure.png") });
      console.error(`failure shot: ${join(SHOTS, "failure.png")}`);
    }
  } catch {
    /* the browser is gone */
  }
  if (problems.length) console.error(problems.join("\n"));
} finally {
  await browser?.close();
  await db.end().catch(() => {});
  appServer.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  process.exit(exitCode);
}
