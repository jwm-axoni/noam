// Browser run for opening a folder on this Mac in the new screens (picked
// options A + C, docs/design/open-folder/), on the Mac shell
// (`web/DesktopWebApp.tsx`, `noam.desktop.shell = "web"`).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-open-folder.mjs
//
// Same set-up as web-e2e-mac-folders.mjs (the built bundle on localhost:1420, a
// stand-in for Tauri's bridge, the real server on a demo seed). The stand-in
// also plays Rust for ONE folder on "this Mac" (`/Users/user/Documents/Client
// notes`): Finder's folder picker, the recents list, `open_vault`, the tree,
// the hidden-file count, note reads and writes, and opening a file in its app.
//
// Checks: the Folders "+" is New folder / Open a folder on this Mac; the folder
// button by the name lists the recents (never the workspace's own folder) and
// Open a folder; picking a workspace's folder is refused in plain words; an
// opened folder shows its tree with type tags and the count of files Noam can't
// show; a PDF previews read only with Open in Preview; a Word file is a card
// with Open in Word; a Markdown page edits and its text reaches the file; a
// reload reopens the folder; Back returns to the workspace; a browser tab on
// the server shows none of it. Every screenshot runs the shared layout check.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-open-folder).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4433),
// WEB_E2E_APP_PORT (1420).

import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_openfolder";
const PORT = Number(process.env.WEB_E2E_PORT || 4433);
const SERVER = `http://127.0.0.1:${PORT}`;
// `tauri dev`'s own origin, which the server already trusts for the Mac app
// (Better Auth `trustedOrigins`, CORS), standing in for `tauri://localhost`.
const APP_PORT = Number(process.env.WEB_E2E_APP_PORT || 1420);
const APP = `http://localhost:${APP_PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-open-folder");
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
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json", ".wasm": "application/wasm", ".mjs": "text/javascript" };
const appServer = createServer((req, res) => {
  // A stand-in for the asset protocol: a file in the opened folder, by its path on "this Mac".
  if ((req.url ?? "").startsWith("/__fs/")) {
    const abs = decodeURIComponent(req.url.slice("/__fs".length).split("?")[0]);
    const rel = abs.startsWith(LOCAL_ROOT + "/") ? abs.slice(LOCAL_ROOT.length + 1) : null;
    const file = rel ? join(FS_DIR, rel) : null;
    if (!file || !file.startsWith(FS_DIR) || !existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? (file.endsWith(".pdf") ? "application/pdf" : "application/octet-stream") });
    createReadStream(file).pipe(res);
    return;
  }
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


// The folder on "this Mac": real bytes for the previews, served by the app server.
const LOCAL_ROOT = "/Users/user/Documents/Client notes";
const FS_DIR = join(tmpdir(), `noam-open-folder-${process.pid}`);
const FILES = {
  "Acme/Kickoff notes.md": "# Kickoff notes\n\nWe agreed on a two-week pilot.\n",
  "Acme/Project plan.md": "# Project plan\n\nPhase one starts Monday.\n",
  "Acme/Q3 report.pdf": null,
  "Acme/Contract.docx": "",
  "Acme/Budget.gsheet": '{"url":"https://docs.google.com/spreadsheets/d/example"}',
  "Acme/Whiteboard.png": null,
  "Ideas.md": "# Ideas\n\nA shared glossary.\n",
  "archive.zip": "",
  "data.sqlite": "",
};
const DIRS = ["Acme", "Archive"];
mkdirSync(join(FS_DIR, "Acme"), { recursive: true });
mkdirSync(join(FS_DIR, "Archive"), { recursive: true });
// A one-page PDF and a 1×1 PNG, enough for the viewers to draw something.
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 60>>stream
BT /F1 28 Tf 72 700 Td (Q3 Report) Tj 0 -40 Td /F1 14 Tf (Acme Corp) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;
writeFileSync(join(FS_DIR, "Acme/Q3 report.pdf"), PDF);
writeFileSync(join(FS_DIR, "Acme/Whiteboard.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
for (const [rel, text] of Object.entries(FILES)) if (text !== null) writeFileSync(join(FS_DIR, rel), text);

// Runs in the page before any of its scripts, as Tauri's own bridge would.
function tauriStandIn(seed) {
  const KEY = "__tauri_stand_in";
  const fresh = () => ({ server: null, keychain: {}, opened: [], calls: [], fs: seed.files, recents: seed.recents, pick: null, unknown: [] });
  const read = () => JSON.parse(localStorage.getItem(KEY) || JSON.stringify(fresh()));
  const write = (s) => localStorage.setItem(KEY, JSON.stringify(s));
  localStorage.setItem("noam.desktop.shell", "web");
  const ALLOWED = /\.(md|txt|html|pdf|png|jpe?g|gif|webp|docx?|xlsx?|pptx?|gdoc|gsheet|gslides|canvas)$/i;
  const under = (s, dir) => {
    const pre = dir ? dir + "/" : "";
    const names = new Map();
    for (const rel of [...Object.keys(s.fs), ...seed.dirs.map((d) => d + "/")]) {
      if (!rel.startsWith(pre)) continue;
      const rest = rel.slice(pre.length);
      if (!rest) continue;
      const [head, ...tail] = rest.split("/");
      const isDir = tail.length > 0;
      names.set(head, names.get(head) || isDir);
    }
    return [...names.entries()].map(([name, isDir]) => ({ name, isDir, path: pre + name }));
  };
  const node = (e) =>
    e.isDir ? { id: e.path, name: e.name, path: e.path, isDir: true, children: [], childrenLoaded: false } : { id: e.path, name: e.name, path: e.path, isDir: false, childrenLoaded: true };
  const sort = (a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.isDir ? -1 : 1);
  let next = 1;
  let epoch = 1;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback(cb) {
      const id = next++;
      window[`_${id}`] = cb;
      return id;
    },
    unregisterCallback() {},
    convertFileSrc: (p) => `/__fs${p.split("/").map(encodeURIComponent).join("/")}`,
    async invoke(cmd, args) {
      const s = read();
      s.calls.push(cmd);
      let out = null;
      const inLocal = s.vault && s.vault.path === seed.root;
      if (cmd === "get_server_url") out = s.server;
      else if (cmd === "set_server_url") s.server = args.url;
      else if (cmd === "keychain_get") out = s.keychain[args.serviceKey] ?? null;
      else if (cmd === "keychain_set") s.keychain[args.serviceKey] = args.value;
      else if (cmd === "keychain_delete") delete s.keychain[args.serviceKey];
      else if (cmd === "plugin:opener|open_url") s.opened.push(args.url);
      else if (cmd === "plugin:opener|open_path") s.opened.push(args.path);
      else if (cmd === "plugin:opener|reveal_item_in_dir") s.revealed = [...(s.revealed || []), ...(args.paths || [args.path])];
      else if (cmd === "folder_exists") out = true;
      else if (cmd === "get_recent_vaults") out = s.recents;
      else if (cmd === "pick_folder") out = s.pick;
      else if (cmd === "open_vault") {
        const name = args.path.split("/").pop();
        s.vault = { path: args.path, name, epoch: ++epoch + Math.floor(Math.random() * 1000) };
        s.recents = [{ path: args.path, name, openedAt: Date.now() }, ...s.recents.filter((r) => r.path !== args.path)];
        out = s.vault;
      } else if (cmd === "get_last_vault") out = s.vault ?? null;
      // No CRDT history yet: the bridge seeds the page from its file.
      else if (cmd === "load_yjs_state") out = new Uint8Array(9).buffer;
      else if (/^(append_yjs_update|save_yjs_snapshot|save_yjs_state_vectors)$/.test(cmd)) out = null;
      else if (/^list_(note_titles|tags)$/.test(cmd) || cmd === "get_backlinks") out = [];
      else if (cmd === "list_tree") out = { id: "", name: s.vault?.name ?? "", path: "", isDir: true, childrenLoaded: true, children: inLocal ? under(s, "").filter((e) => e.isDir || ALLOWED.test(e.name)).map(node).sort(sort) : [] };
      else if (cmd === "list_children") out = inLocal ? under(s, args.path).filter((e) => e.isDir || ALLOWED.test(e.name)).map(node).sort(sort) : [];
      else if (cmd === "list_hidden_files") {
        const hid = inLocal ? under(s, args.path).filter((e) => !e.isDir && !ALLOWED.test(e.name)).map((e) => e.name).sort() : [];
        out = { count: hid.length, sample: hid.slice(0, 3) };
      } else if (cmd === "get_note_meta") out = inLocal && args.path in s.fs ? { id: `local:${args.path}`, path: args.path, title: args.path.split("/").pop().replace(/\.md$/, ""), mtime: 0, sha256: "", frontmatter: null, type: null, kind: null } : null;
      else if (cmd === "read_note") out = s.fs[args.path] ?? "";
      else if (cmd === "read_note_snapshot") out = { content: s.fs[args.path] ?? "", fileIdentity: null };
      else if (cmd === "write_note" || cmd === "write_note_if_missing") {
        s.fs[args.path] = args.content ?? args.text ?? "";
        s.writes = [...(s.writes || []), args.path];
        out = "";
      } else if (cmd.startsWith("plugin:event|")) out = next++;
      // The workspace's own folder is not modelled (as in web-e2e-mac-folders.mjs): its open answers null.
      else if (!/^(plugin:|keychain|get_server|open_vault_in_root)/.test(cmd)) s.unknown.push(cmd);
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
    deviceScaleFactor: 2,
    userAgent: MAC_UA,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addInitScript(tauriStandIn, {
    root: LOCAL_ROOT,
    dirs: DIRS,
    files: Object.fromEntries(Object.keys(FILES).map((k) => [k, FILES[k] ?? ""])),
    recents: [
      { path: "/Users/user/Desktop/Research", name: "Research", openedAt: 2 },
      { path: LOCAL_ROOT, name: "Client notes", openedAt: 3 },
    ],
  });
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
        s.recents = [...s.recents.filter((r) => r.path !== root), { path: root, name: "Workspace folder", openedAt: 99 }];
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

  const setPick = (path) =>
    page.evaluate((p) => {
      const s = JSON.parse(localStorage.getItem("__tauri_stand_in"));
      s.pick = p;
      localStorage.setItem("__tauri_stand_in", JSON.stringify(s));
    }, path);
  const localRow = (label) => page.locator(".web-localfolder-row", { has: page.locator(".web-localfolder-label", { hasText: new RegExp(`^${label}$`) }) });

  // ---- Option A: the Folders "+" ----------------------------------------------
  await page.locator(".web-folders-local").scrollIntoViewIfNeeded();
  shots.push(await shot(page, "A-on-this-mac-list"));
  await band.getByRole("button", { name: "Add a folder" }).click();
  const addMenu = page.getByRole("menu", { name: "Add a folder" });
  await addMenu.waitFor();
  const addItems = (await addMenu.getByRole("menuitem").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check(
    'the "+" offers New folder and Open a folder on this Mac',
    addItems.length === 2 && addItems[0].startsWith("New folder In this workspace, synced") && addItems[1].startsWith("Open a folder on this Mac… Stays on this Mac, nothing is uploaded"),
    addItems.join(" | "),
  );
  const onThisMac = await page.$$eval(".web-folders-local .web-sec-label", (els) => els.map((e) => e.textContent.trim()));
  check("the band lists the folders opened before, newest first, never the workspace's own", JSON.stringify(onThisMac) === JSON.stringify(["Client notes", "Research"]), onThisMac.join(","));
  shots.push(await shot(page, "A-folders-plus-menu"));
  await page.keyboard.press("Escape");

  // ---- Option C: the folder button by the name ---------------------------------
  const foot = page.getByRole("button", { name: "Open local folder" });
  await foot.click();
  const footMenu = page.getByRole("menu", { name: "Open local folder" });
  await footMenu.waitFor();
  const footItems = (await footMenu.getByRole("menuitem").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  check("the menu by the name lists the recents with where they are, then Open a folder", JSON.stringify(footItems) === JSON.stringify(["Client notes ~/Documents/Client notes", "Research ~/Desktop/Research", "Open a folder…"]), footItems.join(" | "));
  const box = await footMenu.boundingBox();
  const btn = await foot.boundingBox();
  check("it opens upward, above the button", box && btn && box.y + box.height <= btn.y + 1, JSON.stringify({ box, btn }));
  shots.push(await shot(page, "C-folder-button-menu"));

  // Picking the workspace's own folder is refused in plain words.
  await setPick(ROOT);
  await footMenu.getByRole("menuitem", { name: "Open a folder…" }).click();
  await page.getByText(/That's the folder for/).first().waitFor({ timeout: 5000 });
  check("a workspace's own folder is refused, and it stays in the workspace", (await page.locator(".web-sec-folders").count()) === 1);

  // ---- Open a folder from the "+" ------------------------------------------------
  await setPick(LOCAL_ROOT);
  // Every request to the server from here on, bar the session read and the update check: with
  // the workspace detached, the folder view has nothing to ask the server for.
  const serverCalls = [];
  const onRequest = (req) => {
    const url = req.url();
    if (!url.startsWith(SERVER)) return;
    const path = new URL(url).pathname;
    if (path === "/api/auth/get-session") return;
    serverCalls.push(`${req.method()} ${path}`);
  };
  await band.getByRole("button", { name: "Add a folder" }).click();
  await page.getByRole("menuitem", { name: /^Open a folder on this Mac/ }).click();
  await page.locator(".web-localfolder").waitFor({ timeout: 20000 });
  page.on("request", onRequest);
  await localRow("Acme").waitFor({ timeout: 10000 });
  check("the folder opens in place of the workspace", (await page.locator(".web-localfolder-title strong").innerText()) === "Client notes" && (await page.locator(".web-localfolder-title span").innerText()) === "On this Mac");
  const top = await page.$$eval(".web-localfolder-row .web-localfolder-label", (els) => els.map((e) => e.textContent.trim()));
  check("its top level is its folders, then the files Noam can show", JSON.stringify(top) === JSON.stringify(["Acme", "Archive", "Ideas"]), top.join(","));
  const hiddenText = (await page.locator(".web-localfolder-hidden").innerText()).trim();
  check("the files it can't show are counted, never listed", hiddenText === "2 files Noam can't show here (archive.zip, data.sqlite). They stay untouched in Finder.", hiddenText);

  await localRow("Acme").click();
  await localRow("Kickoff notes").waitFor();
  const rows = await page.$$eval(".web-localfolder-row", (els) =>
    els.map((e) => `${e.querySelector(".web-localfolder-label").textContent.trim()}:${e.querySelector(".web-localfolder-ext")?.textContent.trim() ?? ""}`),
  );
  check(
    "each row carries its type tag",
    JSON.stringify(rows) === JSON.stringify(["Acme:", "Budget:GOOGLE SHEET", "Contract:DOCX", "Kickoff notes:", "Project plan:", "Q3 report:PDF", "Whiteboard:PNG", "Archive:", "Ideas:"]),
    rows.join(","),
  );

  // A PDF previews read only.
  await localRow("Q3 report").click();
  await page.locator(".web-localfolder-chip", { hasText: "Read only" }).waitFor();
  check("a PDF previews read only", (await page.locator(".web-localfolder-bar strong").innerText()) === "Q3 report.pdf");
  await page.locator(".file-preview").waitFor({ timeout: 10000 });
  await page.waitForTimeout(1500);
  shots.push(await shot(page, "all-2-opened-folder-pdf"));
  await page.getByRole("button", { name: "Open in Preview" }).click();
  await page.waitForTimeout(200);
  check("Open in Preview hands the file to its app", (await standIn(page)).opened.includes(`${LOCAL_ROOT}/Acme/Q3 report.pdf`));

  // A Word file is a card.
  await localRow("Contract").click();
  const card = page.locator(".web-localfolder-card");
  await card.waitFor();
  check("a Word file says what happens to it", (await card.locator("p").innerText()).startsWith("Word document. Noam can't show this file here."));
  await card.getByRole("button", { name: "Open in Word" }).click();
  await page.waitForTimeout(200);
  check("Open in Word hands it to Word", (await standIn(page)).opened.includes(`${LOCAL_ROOT}/Acme/Contract.docx`));
  shots.push(await shot(page, "word-card"));
  await localRow("Budget").click();
  check("a Google shortcut opens in Google Sheets", (await card.getByRole("button").first().innerText()) === "Open in Google Sheets");

  // A Markdown page edits and its text reaches the file.
  await localRow("Kickoff notes").click();
  const cm = page.locator(".web-localfolder .cm-content").first();
  await cm.waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".web-localfolder .cm-content")?.textContent?.includes("two-week pilot"), null, { timeout: 10000 });
  check("the page opens with its file's text", (await cm.innerText()).includes("two-week pilot"));
  await cm.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\nBudget review on Friday.");
  await page.waitForFunction(
    () => (JSON.parse(localStorage.getItem("__tauri_stand_in")).fs["Acme/Kickoff notes.md"] || "").includes("Budget review on Friday."),
    null,
    { timeout: 10000 },
  );
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("__tauri_stand_in")).fs["Acme/Kickoff notes.md"] || "");
  check("typing saves into the .md file", saved.includes("Budget review on Friday."), saved.slice(-60));
  shots.push(await shot(page, "page-editing"));

  // ---- A reload reopens the folder ----------------------------------------------
  await page.reload({ waitUntil: "load" });
  await localRow("Acme").waitFor({ timeout: 20000 });
  check("a reload reopens the folder", (await page.locator(".web-localfolder-title strong").innerText()) === "Client notes");

  await page.waitForTimeout(1500);
  page.off("request", onRequest);
  check("no workspace screen calls the server while the folder is open", serverCalls.length === 0, serverCalls.slice(0, 5).join(", "));

  // ---- Back to the workspace -----------------------------------------------------
  await page.getByRole("button", { name: "Folders on this Mac" }).click();
  await page.getByRole("menuitem", { name: "Back to your workspace" }).click();
  await page.locator(".web-sec-folders").waitFor({ timeout: 20000 });
  check("Back returns to the workspace screens", (await page.locator(".web-localfolder").count()) === 0);
  const unknown = (await standIn(page)).unknown;
  console.log(`(stand-in: commands it does not model: ${[...new Set(unknown)].join(", ") || "none"})`);

  // ---- A browser tab on the server shows none of it -----------------------------
  const tab = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const web = await tab.newPage();
  await web.goto(`${SERVER}/sign-in`, { waitUntil: "load" });
  await web.getByLabel("Email").fill(OWNER.email);
  await web.getByLabel("Password").fill(OWNER.password);
  await web.getByRole("button", { name: "Sign in" }).click();
  await web.locator(".web-sections").waitFor({ timeout: 20000 });
  await web.waitForTimeout(800);
  check("a browser tab has no Open folder entry", (await web.getByRole("button", { name: "Open local folder" }).count()) === 0 && (await web.getByRole("button", { name: "Add a folder" }).count()) === 0);
  await tab.close();

  check("no page errors", problems.length === 0, problems.slice(0, 5).join(" | "));
  console.log(`screenshots: ${SHOTS}`);
} catch (e) {
  exitCode = 1;
  console.error(e);
  try {
    const pages = browser?.contexts().flatMap((c) => c.pages()) ?? [];
    const st = pages[0] ? await pages[0].evaluate(() => JSON.parse(localStorage.getItem("__tauri_stand_in") || "{}")) : {};
    console.error(`stand-in: unmodelled ${[...new Set(st.unknown || [])].join(", ")}`);
  } catch {
    /* the browser is gone */
  }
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
  rmSync(FS_DIR, { recursive: true, force: true });
  process.exit(exitCode);
}
