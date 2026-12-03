// Browser run for "Ask on this Mac" (picked option B, the third card of Your
// settings › Connections, docs/design/connections/): in the Mac app a note's
// Ask can be answered by the person's own Claude Code or Codex instead of the
// company's Claude, unless the workspace uses company AI only.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-mac-ask.mjs
//
// Same harness as web-e2e-mac-shell.mjs: the build served from a second origin
// and a small `__TAURI_INTERNALS__` stand-in. Here the stand-in also answers
// the local agent commands: `detect_local_agents` finds Claude Code only, and
// `run_local_agent` answers like the CLI would (a reply plus a <noam_edits>
// block proposing one change to the open note), recording the prompt.
//
// 1. Seeds a scratch database (WIPES it) with the demo seed (skip with
//    WEB_E2E_SKIP_SEED=1) and starts the real server with no Ask key, so the
//    company's Claude is "not set up".
// 2. Drives headless Chromium with a macOS user agent:
//    - Your settings › Connections has the "Ask on this Mac" card; Codex is off
//      (not found); picking Claude Code is kept on this Mac;
//    - a note's Ask rail is usable although the server's Ask is not set up, its
//      footer says "runs on this Mac", the answer is labelled Claude Code, the
//      CLI got the note's text, NO request went to POST …/ask, and Apply
//      writes the suggested change into the editor;
//    - an admin switches the workspace to company AI only: the card locks with
//      the reason, and the note's Ask goes back to the company's Claude (here:
//      "not set up").
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-mac-ask).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4433),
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_macask";
const PORT = Number(process.env.WEB_E2E_PORT || 4433);
const SERVER = `http://127.0.0.1:${PORT}`;
// `tauri dev`'s own origin, which the server already trusts for the Mac app
// (Better Auth `trustedOrigins`, CORS), standing in for `tauri://localhost`.
const APP_PORT = Number(process.env.WEB_E2E_APP_PORT || 1420);
const APP = `http://localhost:${APP_PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-mac-ask");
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
    ASK_ANTHROPIC_API_KEY: "",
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
      else if (cmd === "detect_local_agents") out = [{ id: "claude", name: "Claude Code", path: "/usr/local/bin/claude", version: "2.0.0" }];
      else if (cmd === "run_local_agent") {
        s.prompts = [...(s.prompts ?? []), { agent: args.agent, system: args.system, prompt: args.prompt }];
        // Like the CLI: one change to the open note's first sentence-like line.
        const note = (args.prompt.match(/<open_note[^>]*>\n([\s\S]*?)\n<\/open_note>/) ?? [])[1] ?? "";
        const line = note.split("\n").find((l) => /^[A-Z][^#|>*-].{20,}/.test(l.trim()))?.trim() ?? "";
        const edits = line ? [{ title: "Say it shorter", anchor: line, replacement: `${line} (checked on this Mac)`, mode: "replace" }] : [];
        out = { code: 0, cancelled: false, stderr: "", lastMessage: `Here is a **shorter** version of that line.\n\n<noam_edits>\n${JSON.stringify(edits)}\n</noam_edits>` };
        // The run can be made to take a while, to look at the turn in flight.
        if (s.agentDelayMs) await new Promise((r) => setTimeout(r, s.agentDelayMs));
      }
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
  // A rerun with WEB_E2E_SKIP_SEED=1 starts from "own tools allowed" again.
  await db.query("delete from org_ai_settings");
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, userAgent: MAC_UA });
  await context.addInitScript(tauriStandIn);
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "mac-ask ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (/menu|plugin:|Failed to load resource/i.test(text)) return;
    problems.push(`console.error: ${text}`);
  });
  const askPosts = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/orgs\/[^/]+\/ask$/.test(req.url())) askPosts.push(req.url());
  });

  // ---- Sign in -----------------------------------------------------------------
  await page.goto(`${APP}/`, { waitUntil: "load" });
  await page.getByLabel("Server address", { exact: true }).waitFor({ timeout: 20000 });
  await page.getByLabel("Server address", { exact: true }).fill(SERVER);
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/v/"), null, { timeout: 20000 });
  await page.locator(".web-sections").waitFor({ timeout: 20000 });
  const vaultSeg = (await page.evaluate(() => location.hash)).split("/")[2];
  const orgId = (await db.query(`select id from organization where slug = $1 or id = $1 limit 1`, [vaultSeg])).rows[0]?.id
    ?? (await db.query(`select "organizationId" as id from member m join "user" u on u.id = m."userId" where u.email = $1 limit 1`, [OWNER.email])).rows[0].id;

  // ---- Your settings › Connections: the card -------------------------------------
  await page.evaluate((v) => (location.hash = `#/v/${v}/settings/me/connections`), vaultSeg);
  const card = page.locator("section[aria-labelledby=conn-mac]");
  await card.waitFor({ timeout: 20000 });
  check("Your settings › Connections has the Ask on this Mac card", (await card.locator("h2").innerText()).includes("Ask on this Mac"));
  check("it is marked Mac app only", (await card.locator(".web-conn-tag").innerText()) === "Mac app only");
  const radio = (name) => card.getByRole("radio", { name, exact: true });
  check("the company's Claude is the default", (await radio("The company's Claude").getAttribute("aria-checked")) === "true");
  await radio("Claude Code").waitFor();
  check("Codex is off: it isn't installed on this Mac", await radio("Codex").isDisabled());
  check("Claude Code can be picked", !(await radio("Claude Code").isDisabled()));
  check("Look again is there before any tool is picked", await card.getByRole("button", { name: "Look again" }).isVisible());
  await radio("Claude Code").click();
  check("picking Claude Code marks it", (await radio("Claude Code").getAttribute("aria-checked")) === "true");
  check("the choice is kept on this Mac", (await page.evaluate(() => localStorage.getItem("noam.mac.askWith"))) === "claude");
  await card.scrollIntoViewIfNeeded();
  await shot(page, "1-card-claude-code");

  // ---- A note's Ask, answered on this Mac ----------------------------------------------
  await page.evaluate((v) => (location.hash = `#/v/${v}`), vaultSeg);
  await page.locator(".web-side-nav-row", { hasText: "All notes" }).first().click();
  const firstRow = page.locator(".web-list-col .web-list-item").first();
  await firstRow.waitFor({ timeout: 20000 });
  await firstRow.click();
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  const noteHash = await page.evaluate(() => location.hash);
  await page.waitForFunction(() => (document.querySelector(".cm-content")?.textContent ?? "").trim().length > 40, null, { timeout: 20000 });
  await page.waitForTimeout(800);
  await page.locator('[data-drawer-toggle="ask"]').click();
  const panel = page.locator('.web-drawer[data-tab="ask"]');
  await panel.waitFor({ timeout: 10000 });
  await panel.locator(".web-ask-foot").waitFor({ timeout: 10000 });
  check("the footer says it runs on this Mac", (await panel.locator(".web-ask-foot").innerText()).includes("Claude Code · runs on this Mac"));
  const input = panel.getByRole("textbox", { name: "Ask about this page" });
  check("the box is usable although the server's Ask is not set up", !(await input.isDisabled()));
  await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem("__tauri_stand_in") || "{}");
    localStorage.setItem("__tauri_stand_in", JSON.stringify({ ...s, agentDelayMs: 1500 }));
  });
  await input.fill("Can you make the first line shorter?");
  await input.press("Enter");
  await panel.locator(".web-ask-turn").last().locator(".muted", { hasText: "Thinking" }).waitFor({ timeout: 10000 });
  const localLine = await panel.locator(".web-ask-turn").last().locator(".web-ask-who").innerText();
  check(
    "a turn on this Mac's tool shows no Stop and no streaming status, as before (#263 review)",
    (await panel.locator(".web-ask-turn").last().locator(".web-ask-stop, [data-ask-status], .web-ask-caret").count()) === 0 && localLine.trim() === "Claude Code",
    localLine,
  );
  await panel.locator(".web-ask-changes").waitFor({ timeout: 15000 });
  check("the answer is labelled Claude Code", (await panel.locator(".web-ask-who").last().innerText()).includes("Claude Code"));
  check("bold in its answer is drawn bold", (await panel.locator(".web-ask-answer strong").last().innerText()) === "shorter");
  const prompts = (await standIn(page)).prompts ?? [];
  const editorText = await page.evaluate(() => document.querySelector(".cm-content")?.textContent ?? "");
  check("the CLI on this Mac was asked once, as Claude Code", prompts.length === 1 && prompts[0].agent === "claude", JSON.stringify(prompts.map((p) => p.agent)));
  check("it read the open note's text", prompts[0].prompt.includes("<open_note") && prompts[0].prompt.includes("Can you make the first line shorter?"));
  check("its system prompt asks for <noam_edits>, not tools", prompts[0].system.includes("<noam_edits>"));
  check("nothing went to the company's Ask", askPosts.length === 0, askPosts.join(" "));
  await shot(page, "2-answered-on-this-mac");
  await panel.getByRole("button", { name: "Apply changes" }).click();
  await panel.locator(".web-ask-pill", { hasText: "Applied" }).waitFor({ timeout: 10000 });
  await page.waitForFunction(() => (document.querySelector(".cm-content")?.textContent ?? "").includes("(checked on this Mac)"), null, { timeout: 10000 });
  check("Apply writes the change into the editor", true);
  check("the editor had the note's text before", editorText.length > 40);
  await shot(page, "3-applied");

  // Start over waits for this Mac's tool, which cannot be stopped, as before streaming (#263 review A).
  await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.waitFor({ state: "detached", timeout: 10000 });
  await page.locator(".web-page-ask-pill").click();
  const macCard = page.locator(".web-page-ask-card");
  await macCard.waitFor({ timeout: 10000 });
  const cardBox = macCard.getByRole("textbox", { name: "Ask anything about this page" });
  await cardBox.fill("Is the first line short now?");
  await cardBox.press("Enter");
  await macCard.locator(".web-ask-turn").last().locator(".muted", { hasText: "Thinking" }).waitFor({ timeout: 10000 });
  check("while this Mac's tool answers, Start over is off", await macCard.getByRole("button", { name: "Start over" }).isDisabled());
  await macCard.locator(".web-ask-turn").last().locator(".web-ask-answer").waitFor({ timeout: 15000 });
  check("…and on again once it has answered", await macCard.getByRole("button", { name: "Start over" }).isEnabled());
  check("…and the tool was asked once for it", ((await standIn(page)).prompts ?? []).length === 2);
  await page.keyboard.press("Escape");
  await macCard.waitFor({ state: "detached", timeout: 5000 });
  await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.waitFor({ timeout: 10000 });

  // ---- Company AI only --------------------------------------------------------------------
  const token = (await standIn(page)).keychain[`session-v2:${SERVER}`];
  const put = await fetch(`${SERVER}/api/orgs/${orgId}/connections/ai`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin: APP },
    body: JSON.stringify({ personalTools: "company_only" }),
  });
  check("an admin switches the workspace to company AI only", put.ok, String(put.status));
  // The same session, no reload: the next question re-reads the policy before anything leaves.
  await input.fill("And the second line?");
  await input.press("Enter");
  await page.waitForFunction(() => /now uses company AI only/.test(document.querySelector('.web-drawer[data-tab="ask"]')?.textContent ?? ""), null, { timeout: 15000 }).catch(() => {});
  check("an open session asks nothing of the CLI once the policy changes", ((await standIn(page)).prompts ?? []).length === 2);
  check("and says so in plain words", (await panel.innerText()).includes("now uses company AI only"));
  await page.waitForFunction(() => !/runs on this Mac/.test(document.querySelector('.web-drawer[data-tab="ask"]')?.textContent ?? ""), null, { timeout: 10000 }).catch(() => {});
  check("the footer stops saying it runs on this Mac", !(await panel.innerText()).includes("runs on this Mac"));
  await page.evaluate((v) => (location.hash = `#/v/${v}/settings/me/connections`), vaultSeg);
  await page.reload({ waitUntil: "load" });
  await card.waitFor({ timeout: 20000 });
  await card.locator(".web-conn-mac-note").waitFor({ timeout: 10000 });
  check("the card says why in plain words", (await card.locator(".web-conn-mac-note").innerText()).includes("uses company AI only, so Ask uses the company's Claude"));
  check("Claude Code is switched off", await radio("Claude Code").isDisabled());
  check("the company's Claude is marked", (await radio("The company's Claude").getAttribute("aria-checked")) === "true");
  await card.scrollIntoViewIfNeeded();
  await shot(page, "4-company-only");
  await page.evaluate((h) => (location.hash = h), noteHash);
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  const panel2 = page.locator('.web-drawer[data-tab="ask"]');
  if (!(await panel2.count())) await page.locator('[data-drawer-toggle="ask"]').click();
  await panel2.waitFor({ timeout: 10000 });
  await page.waitForFunction(() => /isn't set up/.test(document.querySelector('.web-drawer[data-tab="ask"]')?.textContent ?? ""), null, { timeout: 15000 }).catch(() => {});
  const panelText = await panel2.innerText();
  check("the note's Ask goes back to the company's Claude (not set up here)", panelText.includes("isn't set up"), panelText.slice(0, 300));
  check("and no longer says it runs on this Mac", !panelText.includes("runs on this Mac"));
  check("still nothing sent to a CLI", ((await standIn(page)).prompts ?? []).length === 2);
  await shot(page, "5-note-company-only");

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
