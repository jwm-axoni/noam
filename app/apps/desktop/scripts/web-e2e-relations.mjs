// Browser run for a page's relationships (picked option A "Properties side
// panel"; mockup and parity list in docs/design/relationships/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-relations.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    gives three HR policies an Area, a Belongs to and Related to pages.
//    Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the rail's Properties tool opens the panel: the page's properties, then
//      Area, Belongs to and Related to as cards of the pages they name (each
//      with that page's icon), an "Add" box under each, "+ Add relationship",
//      then Linked from; the row under the title leaves relationships out;
//    - Add finds a page by name and writes one link into that property; Remove
//      takes one out; the last one takes the property with it; nothing else
//      in the page's text changes;
//    - a card opens its page, with the panel still open;
//    - "+ Add relationship" refuses a taken name and makes a new one;
//    - "+ Add property" in the panel adds a row there, focused;
//    - "Show related pages" in a list row's right-click menu opens the page
//      with this panel;
//    - an agent's tools do the same: list_relationships, add_relationship
//      (the open panel follows, live) and remove_relationship;
//    - dark mode, 1280 px and 390 px (the panel takes the screen).
//    Then as a member on a page they can only read: cards, no Add or Remove.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-relations).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4447).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_relations";
const PORT = Number(process.env.WEB_E2E_PORT || 4447);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-relations");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const PASSWORD = "demopass1234";
const OWNER = "demo-owner@example.invalid";
const EXPENSE = "HR/Policies/Expense reimbursement.md";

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
let expectRefusal = false;
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, email) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  // A failed request's console line names no address, so the last few are kept to say which one it was.
  const refused = [];
  page.on("response", (res) => {
    if (res.status() >= 400) refused.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
  });
  page.on("console", (msg) => {
    // And a member who may not manage a page's sharing is told so (403), which the top bar draws as "Share".
    if (msg.type() === "error" && /status of 403/.test(msg.text()) && refused.at(-1) === "403 GET /api/resolve-access") return;
    if (msg.type() === "error" && !(expectRefusal && /status of 4\d\d/.test(msg.text()))) problems.push(`console.error: ${msg.text()} [${refused.slice(-3).join(", ")}]`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const api = (page, path, init) =>
  page.evaluate(
    async ([p, i]) => {
      const res = await fetch(p, { credentials: "include", ...(i ?? {}) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [path, init ?? null],
  );
const json = (body, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
/** The text the server's index holds for a page. */
const textOf = async (docId) => (await one(`SELECT content FROM note_index WHERE doc_id = $1`, [docId]))?.content ?? "";
/** Wait until the server's copy of a page satisfies `test` (the index trails a write by about 2 s). */
async function waitText(docId, test, what) {
  const start = Date.now();
  let text = "";
  while (Date.now() - start < 20000) {
    text = await textOf(docId);
    if (test(text)) return text;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`the server never showed ${what}: ${text.slice(0, 400).replace(/\n/g, "⏎")}`);
}
const panel = (page) => page.locator(".web-drawer[data-tab='properties']");
const group = (page, label) => panel(page).locator(`.web-rel-group[aria-label="${label}"]`);
const cardNames = async (page, label) => (await group(page, label).locator(".web-rel-name").allInnerTexts()).map((t) => t.trim());
const groupLabels = async (page) => (await panel(page).locator(".web-rel-head").allInnerTexts()).map((t) => t.trim());
const propNames = (scope) => scope.locator(".prop-row .prop-name").evaluateAll((els) => els.map((el) => (el.value ?? el.textContent ?? "").trim()));
async function openPage(page, docId) {
  await page.goto(`${ORIGIN}/v/demo-vault/n/${docId}`, { waitUntil: "load" });
  await page.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
}
async function openPanel(page) {
  if ((await panel(page).count()) === 0) await page.locator('[data-drawer-toggle="properties"]').click();
  await panel(page).locator(".web-rel").waitFor({ timeout: 15000 });
}
async function addPage(page, label, typed, pick) {
  await group(page, label).locator(".web-rel-add").click();
  const input = group(page, label).locator(".web-rel-input");
  await input.waitFor({ timeout: 5000 });
  await input.fill(typed);
  await group(page, label).locator(".web-rel-result", { hasText: pick }).first().waitFor({ timeout: 5000 });
  return input;
}
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row").filter({ has: page.locator(".web-sec-label", { hasText: new RegExp(`^${name}$`) }) });
const col = (page) => page.locator(".web-list-col");

let shotPage = null;
try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1 ORDER BY created_at LIMIT 1`, [org.id]);
  const idOf = async (relPath) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2 AND deleted_at IS NULL`, [vault.id, relPath]))?.id;
  const idNamed = async (name) =>
    (await one(`SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND rel_path ~ $2 ORDER BY rel_path LIMIT 1`, [vault.id, `(^|/)${name}\\.md$`]))?.id;
  const expense = await idOf(EXPENSE);
  check("the demo seed has the Expense reimbursement policy", !!expense);
  const seeded = await textOf(expense);
  check(
    "…with its relationships written as ordinary properties that hold links",
    seeded.includes('area: ["[[Benefits overview]]"]') && seeded.includes('belongs_to: ["[[Budget owners]]"]') && seeded.includes('related_to: ["[[Booking travel]]", "[[Company cards]]"]'),
    seeded.slice(0, 400).replace(/\n/g, "⏎"),
  );

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  shotPage = page;
  checkLayoutOnScreenshots(page, problems, "owner ");

  // ── The panel ─────────────────────────────────────────────────────────────
  await openPage(page, expense);
  const inline = page.locator(".web-note .cm-note-properties");
  await inline.locator(".prop-row").first().waitFor({ timeout: 15000 });
  const inlineNames = await propNames(inline);
  check("the row under the title keeps the page's plain properties", inlineNames.includes("type") && inlineNames.includes("owner"), inlineNames.join(" | "));
  check("…and leaves its relationships to the panel", !inlineNames.some((n) => ["area", "belongs_to", "related_to"].includes(n)), inlineNames.join(" | "));
  const railTools = await page.locator(".web-rail button").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  check("the rail has a Properties tool", railTools.includes("Properties"), railTools.join(" | "));
  await openPanel(page);
  check("the panel is called Properties", (await panel(page).locator(".web-drawer-title").innerText()).trim() === "Properties");
  const sideNames = await propNames(panel(page));
  check("it starts with the page's properties", sideNames.includes("type") && sideNames.includes("owner") && sideNames.includes("tags"), sideNames.join(" | "));
  check("…without the relationships, which are drawn below", !sideNames.some((n) => ["area", "belongs_to", "related_to"].includes(n)), sideNames.join(" | "));
  check("…and + Add property", (await panel(page).locator(".prop-add").innerText()).trim() === "+ Add property");
  check("then Area, Belongs to and Related to", (await groupLabels(page)).join(" | ") === "Area | Belongs to | Related to", (await groupLabels(page)).join(" | "));
  check("Area names its page", (await cardNames(page, "Area")).join(" | ") === "Benefits overview");
  check("Belongs to names its page", (await cardNames(page, "Belongs to")).join(" | ") === "Budget owners");
  check("Related to names both of its pages, in order", (await cardNames(page, "Related to")).join(" | ") === "Booking travel | Company cards");
  await panel(page).locator(".web-rel-card .lucide-plane").waitFor({ timeout: 10000 });
  check("each card draws its page's own icon", (await panel(page).locator(".web-rel-card .web-page-icon svg").count()) === 4);
  check("every group has an Add box", (await panel(page).locator(".web-rel-add").count()) === 3 && (await panel(page).locator(".web-rel-add").first().innerText()).trim() === "Add");
  const newRel = panel(page).locator(".web-rel-new");
  check("then + Add relationship", (await newRel.innerText()).trim() === "+ Add relationship");
  const newStyle = await newRel.evaluate((el) => getComputedStyle(el).backgroundColor);
  check("…a quiet button, never solid black", !/^rgb\((0|1\d|2\d), (0|1\d|2\d), (0|1\d|2\d)\)$/.test(newStyle), newStyle);
  await panel(page).locator(".web-info-link").first().waitFor({ timeout: 10000 });
  const linkedFrom = (await panel(page).locator(".web-info-link-title").allInnerTexts()).map((t) => t.trim());
  check("then the pages that link here", (await panel(page).locator("#web-info-links").innerText()).includes("Linked from") && linkedFrom.length >= 1, linkedFrom.join(" | "));
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "relations-01-panel-1440.png") });

  // ── Add a page ────────────────────────────────────────────────────────────
  const input = await addPage(page, "Related to", "working hours", "Working hours");
  check("Add opens a page search with the caret in it", await input.evaluate((el) => document.activeElement === el));
  const offered = (await group(page, "Related to").locator(".web-rel-result-name").allInnerTexts()).map((t) => t.trim());
  check("…that finds pages by name", offered.includes("Working hours"), offered.join(" | "));
  await page.screenshot({ path: join(SHOTS, "relations-02-add-search-1440.png") });
  await input.press("Enter");
  await group(page, "Related to").locator(".web-rel-name", { hasText: "Working hours" }).waitFor({ timeout: 5000 });
  check("Enter adds the page as a card, last", (await cardNames(page, "Related to")).join(" | ") === "Booking travel | Company cards | Working hours");
  const afterAdd = await waitText(expense, (t) => t.includes("[[Working hours]]"), "the added link");
  check(
    "the page's text gains that one link and nothing else changes",
    afterAdd === seeded.replace('related_to: ["[[Booking travel]]", "[[Company cards]]"]', 'related_to: ["[[Booking travel]]", "[[Company cards]]", "[[Working hours]]"]'),
    afterAdd.slice(0, 400).replace(/\n/g, "⏎"),
  );
  await group(page, "Related to").locator(".web-rel-add").click();
  const again = group(page, "Related to").locator(".web-rel-input");
  await again.fill("working hours");
  await page.waitForTimeout(200);
  const offeredAgain = (await group(page, "Related to").locator(".web-rel-result-name").allInnerTexts()).map((t) => t.trim());
  check("a page already in the list is not offered again, nor the page itself", !offeredAgain.includes("Working hours"), offeredAgain.join(" | "));
  await again.press("Escape");
  check("Esc closes the search and keeps the panel", (await group(page, "Related to").locator(".web-rel-input").count()) === 0 && (await panel(page).count()) === 1);

  // ── Remove a page ─────────────────────────────────────────────────────────
  const wh = group(page, "Related to").locator(".web-rel-card", { hasText: "Working hours" });
  await wh.hover();
  await wh.getByRole("button", { name: "Remove Working hours from Related to" }).click();
  await wh.waitFor({ state: "detached", timeout: 5000 });
  const afterRemove = await waitText(expense, (t) => !t.includes("[[Working hours]]"), "the link gone");
  check("Remove takes that one link out, and the page is as it was", afterRemove === seeded, afterRemove.slice(0, 300).replace(/\n/g, "⏎"));

  // ── A card opens its page ─────────────────────────────────────────────────
  const travel = await idNamed("Booking travel");
  await group(page, "Related to").locator(".web-rel-open", { hasText: "Booking travel" }).click();
  await page.waitForURL((u) => u.pathname.endsWith(travel), { timeout: 10000 });
  await panel(page).locator(".web-rel").waitFor({ timeout: 15000 });
  check("a card opens its page, with the panel still open", (await page.locator(".web-note-title").innerText()).trim() === "Booking travel");
  // Booking travel is a knowledge base page, which opens on its Published side: nothing to change there.
  check(
    "…whose published side shows its relationships and offers no change",
    (await panel(page).locator(".web-rel-add, .web-rel-new, .prop-add").count()) === 0 && (await panel(page).locator(".web-rel").innerText()).includes("no relationships yet"),
    (await panel(page).locator(".web-rel").innerText()).trim(),
  );
  await panel(page).locator(".web-info-link-title", { hasText: "Expense reimbursement" }).waitFor({ timeout: 10000 });
  check("…and Linked from names the page that relates to it", true);
  await page.locator(".web-kb-switch").getByRole("button", { name: /Draft/ }).click();
  await panel(page).locator(".web-rel-add").first().waitFor({ timeout: 15000 });
  check("its draft, with no relationships yet, still offers the three", (await groupLabels(page)).join(" | ") === "Area | Belongs to | Related to" && (await panel(page).locator(".web-rel-card").count()) === 0);
  await openPage(page, expense);
  await openPanel(page);

  // ── + Add relationship ────────────────────────────────────────────────────
  await newRel.click();
  const nameBox = panel(page).getByLabel("Name the relationship");
  await nameBox.fill("Related To");
  await nameBox.press("Enter");
  check("a name the page already has is refused in plain words", (await panel(page).locator(".web-rel-naming [role='alert']").innerText()).trim() === "This page already has that one.");
  await nameBox.fill("Tags");
  await nameBox.press("Enter");
  check("…and so is a name that means something else", (await panel(page).locator(".web-rel-naming [role='alert']").innerText()).trim() === "That name is used for something else.");
  await page.screenshot({ path: join(SHOTS, "relations-03-name-refused-1440.png") });
  await nameBox.fill("Depends on");
  await nameBox.press("Enter");
  await group(page, "Depends on").locator(".web-rel-input").waitFor({ timeout: 5000 });
  check("a new name adds its group with the page search open", (await groupLabels(page)).join(" | ") === "Area | Belongs to | Related to | Depends on");
  check("…and writes nothing until a page is picked", (await textOf(expense)) === seeded);
  const dep = group(page, "Depends on").locator(".web-rel-input");
  await dep.fill("get a lap");
  await group(page, "Depends on").locator(".web-rel-result", { hasText: "Get a laptop" }).first().click();
  await group(page, "Depends on").locator(".web-rel-name", { hasText: "Get a laptop" }).waitFor({ timeout: 5000 });
  const afterDep = await waitText(expense, (t) => t.includes("depends_on"), "the new relationship");
  check("picking a page writes the new property as one line", afterDep.includes('\ndepends_on: ["[[Get a laptop]]"]\n---\n'), afterDep.slice(0, 500).replace(/\n/g, "⏎"));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "relations-04-own-relationship-1440.png") });
  const inlineAfter = await propNames(inline);
  check("the new relationship stays out of the row under the title too", !inlineAfter.includes("depends_on"), inlineAfter.join(" | "));
  const lap = group(page, "Depends on").locator(".web-rel-card", { hasText: "Get a laptop" });
  await lap.hover();
  await lap.getByRole("button", { name: "Remove Get a laptop from Depends on" }).click();
  await group(page, "Depends on").waitFor({ state: "detached", timeout: 5000 });
  const afterLast = await waitText(expense, (t) => !t.includes("depends_on"), "the property gone");
  check("removing its last page removes the property, and the page is as it was", afterLast === seeded);

  // ── + Add property, from the panel ────────────────────────────────────────
  const leave = await idOf("HR/Policies/Parental leave.md");
  await openPage(page, leave);
  await openPanel(page);
  const before = (await propNames(panel(page))).length;
  await panel(page).locator(".prop-add").click();
  await page.waitForFunction((n) => document.querySelectorAll(".web-drawer .prop-row").length === n + 1, before, { timeout: 5000 });
  await page.waitForFunction(() => !!document.activeElement?.closest(".web-drawer .prop-row"), null, { timeout: 5000 });
  check("+ Add property adds a row in the panel, with the caret in it", true);
  check("…and the row under the title stays folded", (await page.locator(".web-note .prop-panel.is-expanded:not(.is-side)").count()) === 0);
  await page.keyboard.type("audience");
  await page.keyboard.press("Enter");
  await waitText(leave, (t) => /^audience:/m.test(t), "the new property");
  check("the new property is in the page", true);

  // ── Show related pages, from a list row ───────────────────────────────────
  const remote = await idOf("HR/Policies/Remote work.md");
  const types = page.locator(".web-sections .web-sec-head", { hasText: "Types" }).first();
  if ((await types.getAttribute("aria-expanded")) !== "true") await types.click();
  await sideRow(page, "Policies").click();
  await col(page).locator("h2", { hasText: "Policies" }).waitFor({ timeout: 15000 });
  await page.locator(".web-drawer-close").click();
  await panel(page).waitFor({ state: "detached", timeout: 5000 });
  const remoteRow = col(page).locator(".web-list-item", { has: page.locator(".web-list-name", { hasText: /^Remote work$/ }) });
  await remoteRow.first().click({ button: "right" });
  const menu = page.getByRole("menu", { name: /^Actions for / });
  await menu.waitFor({ timeout: 5000 });
  const menuRows = (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim());
  check("a row's right-click menu offers Show related pages", menuRows[1] === "Show related pages", menuRows.join(" | "));
  await page.screenshot({ path: join(SHOTS, "relations-05-row-menu-1440.png") });
  await menu.getByRole("menuitem", { name: "Show related pages", exact: true }).click();
  await page.waitForURL((u) => u.pathname.endsWith(remote), { timeout: 10000 });
  await panel(page).locator(".web-rel-card").first().waitFor({ timeout: 15000 });
  check("…which opens the page with its Properties panel", (await cardNames(page, "Related to")).join(" | ") === "Working hours | Get a laptop" && (await cardNames(page, "Area")).join(" | ") === "Benefits overview");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "relations-06-from-row-menu-1440.png") });

  // ── An agent's tools make the same changes ────────────────────────────────
  const agent = await one(`SELECT id FROM participants WHERE organization_id = $1 AND kind = 'agent' AND deactivated_at IS NULL ORDER BY created_at LIMIT 1`, [org.id]);
  const minted = await api(page, "/api/mcp/tokens", json({ kind: "agent", participantId: agent.id, name: "Browser run", preset: "editor" }));
  check("an agent token is minted for the run", minted.status === 201 && typeof minted.body.token === "string", String(minted.status));
  let rpc = 0;
  const tool = async (name, args) => {
    const res = await api(page, "/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.body.token}` },
      credentials: "omit",
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = res.body?.result?.content?.[0]?.text ?? "";
    let data = res.body?.result?.structuredContent;
    if (data === undefined) {
      try {
        data = JSON.parse(text);
      } catch {
        /* an error's text is not JSON */
      }
    }
    return { isError: res.body?.result?.isError ?? !res.body?.result, data, text };
  };
  const working = await idOf("HR/Policies/Working hours.md");
  const listed = await tool("list_relationships", { docId: working });
  check("list_relationships reads a page with none, and says which are standard", !listed.isError && listed.data?.relationships?.length === 0 && listed.data.standard.map((s) => s.relation).join() === "area,belongs_to,related_to", listed.text.slice(0, 200));
  await openPage(page, working);
  await openPanel(page);
  check("the open page shows no cards yet", (await panel(page).locator(".web-rel-card").count()) === 0);
  const linked = await tool("add_relationship", { docId: working, relation: "Related to", target: "Get a laptop" });
  check("add_relationship links a page by name", !linked.isError && linked.data?.changed === true && linked.data.relation === "related_to" && linked.data.page?.link === "Get a laptop", linked.text.slice(0, 200));
  await group(page, "Related to").locator(".web-rel-name", { hasText: "Get a laptop" }).waitFor({ timeout: 15000 });
  check("…and the open panel shows the card without a reload", true);
  const relisted = await tool("list_relationships", { docId: working });
  check("…and list_relationships now names it", relisted.data?.relationships?.[0]?.relation === "related_to" && relisted.data.relationships[0].pages[0]?.found === true, relisted.text.slice(0, 200));
  const unlinked = await tool("remove_relationship", { docId: working, relation: "related_to", target: "Get a laptop" });
  check("remove_relationship takes it out", !unlinked.isError && unlinked.data?.changed === true, unlinked.text.slice(0, 200));
  await group(page, "Related to").locator(".web-rel-card").first().waitFor({ state: "detached", timeout: 15000 });
  check("…and the card goes from the open panel", true);

  // ── Dark mode and 1280 px ─────────────────────────────────────────────────
  const mid = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const mp = await signIn(mid, OWNER);
  checkLayoutOnScreenshots(mp, problems, "1280 ");
  await openPage(mp, expense);
  await openPanel(mp);
  await panel(mp).locator(".web-rel-card .lucide-plane").waitFor({ timeout: 10000 });
  await panel(mp).locator(".web-info-link").first().waitFor({ timeout: 10000 });
  await mp.waitForTimeout(400);
  check("at 1280 px the page does not scroll sideways", await noOverflow(mp));
  await mp.screenshot({ path: join(SHOTS, "relations-07-panel-1280.png") });
  await mp.evaluate(() => {
    localStorage.setItem("noam.theme", "dark");
    document.documentElement.dataset.theme = "dark";
  });
  await mp.waitForTimeout(300);
  await mp.screenshot({ path: join(SHOTS, "relations-08-panel-dark-1280.png") });
  await mid.close();

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "390 ");
  await openPage(phone, expense);
  await phone.getByRole("button", { name: "More", exact: true }).click();
  await phone.locator('[role="menu"] [role^="menuitem"]', { hasText: /^\s*Properties\s*$/ }).first().click();
  await panel(phone).locator(".web-rel-card").first().waitFor({ timeout: 15000 });
  await panel(phone).locator(".web-info-link").first().waitFor({ timeout: 10000 });
  await phone.waitForTimeout(400);
  const box = await panel(phone).boundingBox();
  check("at 390 px the ⋯ menu's Properties opens the panel over the whole screen", !!box && box.x === 0 && Math.abs(box.width - 390) < 1 && (await noOverflow(phone)), JSON.stringify(box));
  check("…with Remove on every card (there is nothing to hover with)", (await panel(phone).locator(".web-rel-card .web-rel-remove").evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().width > 0).length)) === 4);
  await phone.screenshot({ path: join(SHOTS, "relations-09-panel-390.png") });
  await group(phone, "Area").locator(".web-rel-add").click();
  const phoneInput = group(phone, "Area").locator(".web-rel-input");
  await phoneInput.fill("bud");
  await group(phone, "Area").locator(".web-rel-result").first().waitFor({ timeout: 5000 });
  check("…and a search field big enough that the phone does not zoom", (await phoneInput.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))) >= 16);
  await phone.screenshot({ path: join(SHOTS, "relations-10-add-search-390.png") });
  await phoneCtx.close();

  // ── A member on a page they can only read ─────────────────────────────────
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES (gen_random_uuid()::text, $1, 'file', $2, 'org', $1, 'locked')`,
    [org.id, expense],
  );
  const member = await one(
    `SELECT u.email FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 AND m.role = 'member' ORDER BY u.email LIMIT 1`,
    [org.id],
  );
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const p2 = await signIn(ctx2, member.email);
  checkLayoutOnScreenshots(p2, problems, "member ");
  await openPage(p2, expense);
  await openPanel(p2);
  await panel(p2).locator(".web-rel-card").first().waitFor({ timeout: 15000 });
  check("someone who can only read the page sees its relationships", (await cardNames(p2, "Related to")).join(" | ") === "Booking travel | Company cards");
  check(
    "…with nothing to add, remove or name",
    (await panel(p2).locator(".web-rel-add").count()) === 0 && (await panel(p2).locator(".web-rel-remove").count()) === 0 && (await panel(p2).locator(".web-rel-new").count()) === 0 && (await panel(p2).locator(".prop-add").count()) === 0,
  );
  await p2.screenshot({ path: join(SHOTS, "relations-11-reader-1280.png") });
  await ctx2.close();

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  await shotPage?.screenshot({ path: join(SHOTS, "zz-failure.png") }).catch(() => {});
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
