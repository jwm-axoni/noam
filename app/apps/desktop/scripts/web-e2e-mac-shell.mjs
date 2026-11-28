// Browser run for the Mac app hosting the browser shell's screens
// (`web/DesktopWebApp.tsx`, opted in with `noam.desktop.shell = "web"`).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-mac-shell.mjs
//
// The Mac app's page is NOT served by the server: in Tauri it lives at
// `tauri://localhost`. To prove the screens work from there, this run serves
// the same build from a SECOND origin (a static server on its own port) and
// stands in for Tauri with a small `__TAURI_INTERNALS__` that answers the
// handful of commands the shell uses (the saved server address, the keychain,
// "open in the default browser") from localStorage, so a reload keeps them.
//
// 1. Seeds a scratch database (WIPES it) with the demo seed. Skip the seed with
//    WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server.
// 3. Drives headless Chromium with a macOS user agent:
//    - no server saved: ONE card holds the server address, email and password
//      (picked option B "One screen", docs/design/mac-signin/); a bad address
//      is refused in place under its field, the server's is accepted;
//    - signs in: the token goes to the keychain, never a cookie, and every API
//      call carries it as a bearer header;
//    - routes live in the hash (`#/v/…`), back works, a reload lands on the
//      same screen still signed in;
//    - Home's Featured covers load through the token as blob: URLs;
//    - a row's Copy link names the SERVER's address;
//    - the traffic-light strip: a drag strip and the screens one strip lower;
//    - Sign out clears the keychain and comes back to sign-in, where the saved
//      server is one line with Change (which opens the field, and Keep closes it).
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-mac-shell).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4431),
// WEB_E2E_APP_PORT (1420, the static origin; stop `tauri dev` first).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_macshell";
const PORT = Number(process.env.WEB_E2E_PORT || 4431);
const SERVER = `http://127.0.0.1:${PORT}`;
// `tauri dev`'s own origin, which the server already trusts for the Mac app
// (Better Auth `trustedOrigins`, CORS), standing in for `tauri://localhost`.
const APP_PORT = Number(process.env.WEB_E2E_APP_PORT || 1420);
const APP = `http://localhost:${APP_PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-mac-shell");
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
      apiCalls.push({ url, auth: req.headers()["authorization"] ?? null });
    }
  });
  const shots = [];

  // ---- No server saved: one card, the address first --------------------------
  await page.goto(`${APP}/`, { waitUntil: "load" });
  const address = page.getByLabel("Server address", { exact: true });
  await address.waitFor({ timeout: 20000 });
  check("the Mac shell boots instead of the classic app", (await page.locator(".web-sign-in").count()) === 1);
  check("the page is marked as the Mac host", (await page.evaluate(() => document.documentElement.dataset.host)) === "desktop");
  check(
    "one card holds the server, email and password",
    (await page.getByLabel("Email").count()) === 1 && (await page.getByLabel("Password").count()) === 1,
  );
  check("there is no separate Connect step", (await page.getByRole("button", { name: "Connect" }).count()) === 0);
  check("the server field comes first", (await page.evaluate(() => document.activeElement?.getAttribute("placeholder"))) === "https://notes.example.com");
  shots.push(await shot(page, "1-one-screen"));
  await address.fill("not a server ::");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.locator(".auth-field .auth-error").waitFor();
  check("a bad address is refused in place", (await address.count()) === 1 && (await address.getAttribute("aria-invalid")) === "true");
  check("a bad address signs nobody in", !(await page.evaluate(() => location.hash.startsWith("#/v/"))));
  await address.fill(SERVER);
  // ---- Sign in: keychain token, bearer header, hash routes -----------------
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/v/"), null, { timeout: 20000 });
  check("the address is saved through the Mac app", (await standIn(page)).server === SERVER);
  await page.locator(".web-sections").waitFor({ timeout: 20000 });
  const kc = (await standIn(page)).keychain;
  check("the session token went to the keychain", typeof kc[`session-v2:${SERVER}`] === "string" && kc[`session-v2:${SERVER}`].length > 10);
  const cookies = await context.cookies(SERVER);
  check("no session cookie is used", !cookies.some((c) => /session/i.test(c.name)), cookies.map((c) => c.name).join(","));
  check("the route is in the hash, not the page path", new URL(page.url()).pathname === "/", page.url());
  for (const name of ["Home", "Inbox", "Knowledge base", "All notes", "My notes"]) {
    const ok = await page
      .locator(".web-side-nav-row", { hasText: name })
      .first()
      .waitFor({ timeout: 15000 })
      .then(() => true, () => false);
    check(`sidebar row "${name}"`, ok);
  }
  check("no Folders section (that comes with folders on this Mac)", (await page.locator(".web-sec-label", { hasText: /^Folders$/ }).count()) === 0);

  // ---- Home: covers through the token ---------------------------------------
  await page.locator(".web-side-nav-row", { hasText: "Home" }).first().click();
  await page.waitForFunction(() => /^#\/v\/[^/]+$/.test(location.hash), null, { timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll("img")].some((i) => i.src.startsWith("blob:") && i.complete && i.naturalWidth > 0), null, { timeout: 20000 });
  const blobImgs = await page.evaluate(() => [...document.querySelectorAll("img")].filter((i) => i.src.startsWith("blob:")).length);
  check("Featured covers load through the token as blob: URLs", blobImgs >= 1, `${blobImgs}`);
  const relativeBlob = await page.evaluate(() => [...document.querySelectorAll("img")].some((i) => i.getAttribute("src")?.startsWith("/api/blobs/")));
  check("no image points at /api/blobs on the app's own origin", !relativeBlob);
  shots.push(await shot(page, "3-home"));

  // ---- A note from All notes -------------------------------------------------
  await page.locator(".web-side-nav-row", { hasText: "All notes" }).first().click();
  const firstRow = page.locator(".web-list-col .web-list-item").first();
  await firstRow.waitFor({ timeout: 20000 });
  await firstRow.click();
  await page.waitForFunction(() => /^#\/v\/[^/]+\/n\//.test(location.hash), null, { timeout: 20000 });
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  const noteHash = await page.evaluate(() => location.hash);
  check("a note opens on a hash route", /\/n\//.test(noteHash), noteHash);
  await page.waitForFunction(() => (document.querySelector(".cm-content")?.textContent ?? "").trim().length > 0, null, { timeout: 20000 });
  check("its text arrived over the sync socket", true);
  // An edit reaches the server over that same socket, carried by the token.
  const docId = noteHash.split("/n/")[1];
  const before = Number((await db.query("select coalesce(max(id), 0)::bigint::text as n from doc_updates where doc_id = $1", [docId])).rows[0].n);
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Typed in the Mac app.");
  let updatesAfter = before;
  for (let i = 0; i < 40 && updatesAfter <= before; i++) {
    await page.waitForTimeout(250);
    updatesAfter = Number((await db.query("select coalesce(max(id), 0)::bigint::text as n from doc_updates where doc_id = $1", [docId])).rows[0].n);
  }
  check("an edit in the Mac app reaches the server", updatesAfter > before, `${before} -> ${updatesAfter}`);
  shots.push(await shot(page, "4-note"));

  // Copy link names the server.
  await firstRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy link" }).click();
  await page.waitForTimeout(300);
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check("Copy link names the server's address", copied.startsWith(`${SERVER}/v/`), copied);

  // An outside link the shell draws as a plain `<a target="_blank">` (a Home
  // tile, a News post) goes to the default browser, not nowhere.
  await page.evaluate(() => {
    const a = document.createElement("a");
    a.href = "https://example.org/handbook";
    a.target = "_blank";
    a.id = "e2e-outside-link";
    a.textContent = "Handbook";
    document.body.append(a);
  });
  await page.locator("#e2e-outside-link").click();
  await page.waitForTimeout(200);
  const openedNow = (await standIn(page)).opened;
  check("an outside link opens in the default browser", openedNow.includes("https://example.org/handbook"), openedNow.join(", "));
  check("and the app stays where it was", (await page.evaluate(() => location.href)).startsWith(APP));
  await page.evaluate(() => document.getElementById("e2e-outside-link")?.remove());

  // Back goes to the previous screen.
  await page.goBack();
  await page.waitForFunction((h) => location.hash !== h, noteHash, { timeout: 10000 });
  check("back leaves the note", (await page.evaluate(() => location.hash)) !== noteHash);
  await page.goForward();
  await page.waitForFunction((h) => location.hash === h, noteHash, { timeout: 10000 });

  // A reload lands on the same note, still signed in.
  await page.reload({ waitUntil: "load" });
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  check("a reload keeps the screen and the session", (await page.evaluate(() => location.hash)) === noteHash);

  // ---- The traffic-light strip ----------------------------------------------
  const strip = await page.evaluate(() => {
    const drag = document.querySelector(".web-titlebar-drag");
    const ws = document.querySelector(".web-workspace");
    return {
      drag: drag ? getComputedStyle(drag).display : null,
      dragRegion: drag?.hasAttribute("data-tauri-drag-region") ?? false,
      height: drag ? drag.getBoundingClientRect().height : 0,
      pad: ws ? getComputedStyle(ws).paddingTop : null,
    };
  });
  check("a drag strip sits over the traffic lights", strip.drag === "block" && strip.dragRegion && strip.height === 28, JSON.stringify(strip));
  check("the screens start one strip lower", strip.pad === "28px", JSON.stringify(strip));

  // ---- Every API call carried the bearer token -----------------------------
  const signedInCalls = apiCalls.filter((c) => !/\/api\/(auth\/sign-in|auth-methods)/.test(c.url));
  const missing = signedInCalls.filter((c) => !c.auth?.startsWith("Bearer "));
  check("every signed-in API call carries the bearer token", signedInCalls.length > 10 && missing.length === 0, missing.slice(0, 3).map((c) => c.url).join(" "));

  // ---- Sign out ----------------------------------------------------------------
  await page.locator(".web-side-top .web-vault-switch").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByLabel("Email").waitFor({ timeout: 20000 });
  const after = await standIn(page);
  check("sign-out clears the keychain", !after.keychain[`session-v2:${SERVER}`]);
  const serverLine = page.locator(".web-sign-in-server");
  check("sign-out lands on sign-in, server kept as one line", (await serverLine.innerText()).includes(`127.0.0.1:${PORT}`));
  check("a saved server folds the field away", (await page.getByLabel("Server address", { exact: true }).count()) === 0);
  shots.push(await shot(page, "2-returning"));
  await serverLine.getByRole("button", { name: /Change server/ }).click();
  const reopened = page.getByLabel("Server address", { exact: true });
  await reopened.waitFor();
  check("Change opens the field with the saved address", (await reopened.inputValue()) === SERVER);
  await page.getByRole("button", { name: `Keep 127.0.0.1:${PORT}` }).click();
  await serverLine.waitFor();
  check("Keep folds it back without changing the server", (await standIn(page)).server === SERVER && (await page.getByLabel("Server address", { exact: true }).count()) === 0);
  // Leaving the field connects the typed server; Keep must still go back.
  const OTHER = `http://localhost:${PORT}`;
  await serverLine.getByRole("button", { name: /Change server/ }).click();
  await reopened.waitFor();
  await reopened.fill(OTHER);
  await reopened.press("Tab");
  await page.waitForFunction((o) => JSON.parse(localStorage.getItem("__tauri_stand_in") || "{}").server === o, OTHER, { timeout: 15000 }).catch(() => {});
  const switched = (await standIn(page)).server === OTHER;
  const keep = page.getByRole("button", { name: `Keep 127.0.0.1:${PORT}` });
  check("leaving the field connects the typed server, Keep still names the old one", switched && (await keep.count()) === 1);
  await keep.click();
  await page.waitForFunction((s) => JSON.parse(localStorage.getItem("__tauri_stand_in") || "{}").server === s, SERVER, { timeout: 15000 }).catch(() => {});
  check("Keep goes back to the server saved before Change", (await standIn(page)).server === SERVER);

  check("no page errors", problems.length === 0, problems.slice(0, 5).join(" | "));
  console.log(`screenshots: ${SHOTS}`);
} catch (e) {
  exitCode = 1;
  console.error(e);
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
