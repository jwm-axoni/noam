// Browser run for pasting blocks (lists, headings, tables…) into the middle of
// a line, plus a regression pass over the other kinds of paste, on the real
// built web app against the real server.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-paste-blocks.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner on the "Welcome" note at 1440 px.
//    Each case clears the note, types its starting text, puts the caret where
//    a person would, pastes (a real Ctrl+V from the system clipboard for the
//    first case, a paste event carrying the clipboard's flavors for the rest)
//    and checks the note's text as the SERVER holds it (its Yjs doc).
//    Block cases: a plain list after "Intro", a Google Docs list after
//    "Intro", a list mid-line, a list on an empty bullet, a table mid-line.
//    Regression cases: Google Docs blocks on an empty line, VS Code Markdown,
//    PDF text reflowed, inline bold, a URL over a selection, a list inside a
//    code block, Ctrl+Shift+V plain paste, a one-line "- " paste mid-line.
// Every screenshot runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-paste-blocks).
// Fails on any failed case, uncaught page error or console error; with
// WEB_E2E_KEEP_GOING=1 it runs every case and fails at the end (for a
// before/after run on an older build).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4392).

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
const Y = serverRequire("yjs");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_paste";
const PORT = Number(process.env.WEB_E2E_PORT || 4392);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-paste-blocks");
const WEB_APP_DIR = process.env.WEB_APP_DIR || join(desktopDir, "dist-web");
const KEEP_GOING = process.env.WEB_E2E_KEEP_GOING === "1";

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) {
    failures.push(name);
    if (!KEEP_GOING) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

// A scratch database of its own: create it when it is missing.
{
  const url = new URL(DATABASE_URL);
  const dbName = url.pathname.slice(1);
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
  await admin.end();
}

const migrate = spawnSync("pnpm", ["exec", "tsx", "src/db/migrate.ts"], { cwd: serverDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8" });
if (migrate.status !== 0) {
  console.error(migrate.stdout, migrate.stderr);
  process.exit(1);
}
const seedRun = spawnSync("pnpm", ["exec", "tsx", "scripts/web-e2e-review-seed.ts"], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL },
  encoding: "utf8",
});
if (seedRun.status !== 0) {
  console.error(seedRun.stdout, seedRun.stderr);
  process.exit(1);
}
const seed = JSON.parse(seedRun.stdout.trim().split("\n").pop());
const welcome = seed.notes.find((n) => n.title === "Welcome");
const noteUrl = `${ORIGIN}/v/${seed.orgSlug}/n/${welcome.docId}`;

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

const db = new pg.Client({ connectionString: DATABASE_URL });

/** The note's text as the server holds it: its Yjs snapshot + updates. */
async function serverText(docId) {
  const doc = new Y.Doc();
  const snap = await db.query("SELECT snapshot FROM doc_snapshots WHERE doc_id = $1", [docId]);
  if (snap.rows[0]) Y.applyUpdate(doc, new Uint8Array(snap.rows[0].snapshot));
  const ups = await db.query("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY id ASC", [docId]);
  for (const r of ups.rows) Y.applyUpdate(doc, new Uint8Array(r.update));
  const text = doc.getText("content").toString();
  doc.destroy();
  return text;
}
async function waitServer(docId, want, ms = 10000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < ms) {
    last = await serverText(docId);
    if (last === want) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  return last;
}

const problems = [];
let browser;
let exitCode = 0;

const GOOGLE_DOCS_LIST = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><ul><li dir="ltr" style="list-style-type:disc;"><p dir="ltr" role="presentation"><span>Book flights</span></p></li><li dir="ltr"><p dir="ltr" role="presentation"><span>Submit receipts</span></p></li></ul></b>`;
const GOOGLE_DOCS_BLOCKS = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-2"><h1 dir="ltr"><span>Q3 plan</span></h1><p dir="ltr"><span style="font-weight:700;">Bold lead</span><span> then normal.</span></p><ul><li dir="ltr"><p dir="ltr"><span>First</span></p></li><li dir="ltr"><p dir="ltr"><span>Second</span></p></li></ul></b>`;
const VSCODE_MD_PLAIN = "## Steps\n\n- First item\n- Second item";
const VSCODE_MD_HTML = `<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo;white-space: pre;"><div><span style="color: #569cd6;">## Steps</span></div><br><div><span>-</span><span> First item</span></div><div><span>-</span><span> Second item</span></div></div>`;
const PDF = `All employees must complete the annual security
training before the end of the first quarter. The
training covers phishing, password hygiene and infor-
mation handling.`;

/** Replace the whole note with `text`, then put the caret at `caret` (an
 *  offset, or { from, to } for a selection). Writes go through the editor. */
async function setNote(page, text, caret) {
  await page.evaluate(
    ({ text, caret }) => {
      const view = (() => { const c = document.querySelector(".web-note .cm-content"); return c.cmTile?.root?.view ?? c.cmView?.view; })();
      const sel = typeof caret === "number" ? { anchor: caret } : { anchor: caret.from, head: caret.to };
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: sel });
      view.focus();
    },
    { text, caret },
  );
  await waitServer(welcome.docId, text);
}

/** A paste event carrying these clipboard flavors, as the browser fires it. */
async function pasteFlavors(page, flavors) {
  await page.evaluate((flavors) => {
    const dt = new DataTransfer();
    for (const [type, value] of Object.entries(flavors)) dt.setData(type, value);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    document.querySelector(".web-note .cm-content").dispatchEvent(ev);
  }, flavors);
}

async function runCase(page, { name, start, caret, flavors, want, shot, before }) {
  await setNote(page, start, caret);
  if (before) await before(page);
  else await pasteFlavors(page, flavors);
  const got = await waitServer(welcome.docId, want);
  check(name, got === want, got === want ? "" : `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  if (shot) {
    // Move the caret off the paste so live preview draws it.
    await page.evaluate(() => {
      const view = (() => { const c = document.querySelector(".web-note .cm-content"); return c.cmTile?.root?.view ?? c.cmView?.view; })();
      view.contentDOM.blur();
    });
    await page.waitForTimeout(300);
    await page.locator(".web-note").screenshot({ path: join(SHOTS, `${shot}.png`) });
  }
}

try {
  await waitForHealth();
  await db.connect();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await ctx.newPage();
  checkLayoutOnScreenshots(page, problems, "desktop ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\//, { timeout: 15000 });
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".web-note .cm-content").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("Start here"), null, { timeout: 15000 });

  // ── The bug: blocks pasted mid-line ─────────────────────────────────────
  await runCase(page, {
    name: "real Ctrl+V of a plain list after 'Intro' starts the list on its own line",
    start: "Packing list for the trip",
    caret: "Packing list for the trip".length,
    before: async (p) => {
      await p.evaluate(() => navigator.clipboard.writeText("- Passport\n- Charger\n- Adapter"));
      await p.keyboard.press("ControlOrMeta+V");
    },
    want: "Packing list for the trip\n\n- Passport\n- Charger\n- Adapter",
    shot: "1-plain-list-after-text",
  });
  await runCase(page, {
    name: "a Google Docs list after 'Intro' starts on its own line",
    start: "Before you travel:",
    caret: "Before you travel:".length,
    flavors: { "text/plain": "Book flights\nSubmit receipts", "text/html": GOOGLE_DOCS_LIST },
    want: "Before you travel:\n\n- Book flights\n- Submit receipts",
    shot: "2-google-docs-list-after-text",
  });
  await runCase(page, {
    name: "a list pasted mid-line: the rest of the line moves below it",
    start: "Bring these and then check in.",
    caret: "Bring these ".length,
    flavors: { "text/plain": "- Passport\n- Charger" },
    want: "Bring these \n\n- Passport\n- Charger\n\nand then check in.",
    shot: "3-list-mid-line",
  });
  await runCase(page, {
    name: "a list on an empty bullet replaces it (no '- - Passport')",
    start: "- Tickets\n- ",
    caret: "- Tickets\n- ".length,
    flavors: { "text/plain": "- Passport\n- Charger" },
    want: "- Tickets\n- Passport\n- Charger",
    shot: "4-list-on-empty-bullet",
  });
  await runCase(page, {
    name: "a list after a list item joins that list",
    start: "- Tickets",
    caret: "- Tickets".length,
    flavors: { "text/plain": "- Passport\n- Charger" },
    want: "- Tickets\n- Passport\n- Charger",
  });
  await runCase(page, {
    name: "a Markdown table pasted after text starts on its own line",
    start: "Owners:",
    caret: "Owners:".length,
    flavors: { "text/plain": "| Owner | Task |\n| --- | --- |\n| Dana | Draft |" },
    want: "Owners:\n\n| Owner | Task |\n| --- | --- |\n| Dana | Draft |",
    shot: "5-table-after-text",
  });

  // ── Regression: every other kind of paste ───────────────────────────────
  await runCase(page, {
    name: "Google Docs blocks on an empty line convert as before",
    start: "",
    caret: 0,
    flavors: { "text/plain": "Q3 plan\nBold lead then normal.\nFirst\nSecond", "text/html": GOOGLE_DOCS_BLOCKS },
    want: "# Q3 plan\n\n**Bold lead** then normal.\n\n- First\n- Second",
    shot: "6-google-docs-blocks",
  });
  await runCase(page, {
    name: "VS Code Markdown keeps its source",
    start: "",
    caret: 0,
    flavors: { "text/plain": VSCODE_MD_PLAIN, "text/html": VSCODE_MD_HTML },
    want: VSCODE_MD_PLAIN,
  });
  await runCase(page, {
    name: "PDF text is re-joined into a paragraph",
    start: "",
    caret: 0,
    flavors: { "text/plain": PDF },
    want: "All employees must complete the annual security training before the end of the first quarter. The training covers phishing, password hygiene and information handling.",
  });
  await runCase(page, {
    name: "inline bold from a web page stays inline",
    start: "Say ",
    caret: 4,
    flavors: { "text/plain": "hello", "text/html": "<b>hello</b>" },
    want: "Say **hello**",
  });
  await runCase(page, {
    name: "a URL over a selection becomes a link",
    start: "See the docs now",
    caret: { from: 4, to: 12 },
    flavors: { "text/plain": "https://example.com/docs" },
    want: "See [the docs](https://example.com/docs) now",
  });
  await runCase(page, {
    name: "inside a code block a list pastes literally",
    start: "```\nlet x\n```",
    caret: "```\nlet x".length,
    flavors: { "text/plain": "- a\n- b" },
    want: "```\nlet x- a\n- b\n```",
  });
  await runCase(page, {
    name: "Ctrl+Shift+V pastes the plain text exactly",
    start: "Note:",
    caret: 5,
    before: async (p) => {
      await p.evaluate(() => navigator.clipboard.writeText("- raw\n- text"));
      await p.keyboard.press("ControlOrMeta+Shift+V");
    },
    want: "Note:- raw\n- text",
  });
  // A paste within 400 ms of Mod-Shift-V counts as that keypress's late echo (paste.ts PLAIN_PASTE_WINDOW_MS).
  await page.waitForTimeout(500);
  await runCase(page, {
    name: "a one-line '- ' paste mid-line stays inline",
    start: "Temperature ",
    caret: "Temperature ".length,
    flavors: { "text/plain": "- 5 degrees" },
    want: "Temperature - 5 degrees",
  });

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
  await ctx.close();
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end().catch(() => {});
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
if (failures.length) exitCode = 1;
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : `FAILED (${failures.length} checks)`);
process.exit(exitCode);
