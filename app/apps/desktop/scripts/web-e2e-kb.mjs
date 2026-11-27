// Browser run for the knowledge base page (picked mockups, docs/design/kb-page/:
// the reader, option A "Published / Draft" for the editor, the reviewer, and
// the shared "Changes since published" view).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-kb.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase
//    (server `scripts/demo/kbShowcase.ts`) gives the Sales team a knowledge base:
//    verified pages in folders, "Pricing approval rules" with a draft two people
//    changed since it was published, and "Partner pricing" never verified.
//    Skip the seed with WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium:
//    - the READER (Zoe, outside Sales): the knowledge base's page list
//      without "Partner pricing", the published text only (the draft's sentence is
//      not on screen, the removed one is), "Verified" by the author's name, no
//      switch and no buttons, the outline following the scroll;
//    - the EDITOR (the demo owner): Published side by default with "3" on the switch,
//      the byline's change count, the step strip, the change marks with initials,
//      Published side showing the published text; Changes since published lists
//      the changes by person; Submit for review moves it to In review;
//    - the REVIEWER (Marcus, an admin): Send back and Verify and publish;
//      Verify and publish makes the draft the version the reader now sees.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-kb).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4399).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_kb";
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-kb");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const REVIEWER = { email: "marcus@testorg.demo", password: "demopass1234" };
const READER = { email: "zoe@testorg.demo", password: "demopass1234" };
const KB = "Sales/Knowledge base";
const RULES = `${KB}/Pricing/Pricing approval rules.md`;
// An ordinary Sales page, outside the knowledge base, that the run publishes into it.
const GUIDE = "Sales/Playbook/Q1 pricing guide.md";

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

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(context, who, space) {
  // Open the Sales team's space, as a person picks it in the top switcher.
  await context.addInitScript(([key, value]) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* ignore */
    }
  }, space);
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/40[34]/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

async function newContext(width = 1440, height = 900) {
  return browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: "light" });
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const rules = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, RULES])).id;
  const sales = await one(`SELECT id FROM groups WHERE org_id = $1 AND name = 'Sales' AND deleted_at IS NULL`, [org.id]);
  const space = [`noam.web.space.${vault.id}`, JSON.stringify(`team:${sales.id}`)];
  const url = `${ORIGIN}/v/demo-vault/n/${rules}`;
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();

  // ---- The reader -----------------------------------------------------------
  {
    const ctx = await newContext();
    const page = await signIn(ctx, READER, space);
    checkLayoutOnScreenshots(page, problems, "reader ");
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-kb-published .cm-content").waitFor({ timeout: 20000 });
    const text = await page.locator(".web-kb-published").innerText();
    check("reader: the published text", text.includes("Finance reviews anything over $250k."));
    check("reader: never the draft", !text.includes("partner manager"));
    check("reader: Verified by the author's name", (await page.locator(".web-kb-byline").innerText()).includes("Verified"));
    check("reader: no switch and no buttons", (await page.locator(".web-kb-switch, .web-kb-actions").count()) === 0);
    // The sidebar has ONE Knowledge base row and no tree; what a reader may list is the tree read.
    check("reader: one Knowledge base row, no tree", (await page.locator(".web-sections .web-side-nav-row", { hasText: "Knowledge base" }).count()) === 1 && (await page.locator(".web-sec-kb, .web-kb-tree").count()) === 0);
    const kbRow = await one("SELECT kb.folder_id, kb.vault_id FROM knowledge_bases kb JOIN folders f ON f.id = kb.folder_id WHERE f.path = $1", [KB]);
    const listed = await page.evaluate(async ([v, f]) => (await fetch(`/api/vaults/${v}/knowledge-base/${f}/tree`)).json(), [kbRow.vault_id, kbRow.folder_id]);
    const listedPaths = (listed.pages ?? []).map((p) => p.relPath).join(" | ");
    check("reader: the knowledge base lists verified pages", listedPaths.includes("Pricing approval rules"), listedPaths);
    check("reader: never a page nobody verified", !listedPaths.includes("Partner pricing"), listedPaths);
    check("reader: the outline is there", (await page.locator(".web-kb-outline button").count()) >= 5);
    await page.screenshot({ path: join(SHOTS, "kb-reader-1440.png") });
    // Scroll: the outline follows. The page fits a 900 px window, so shorten it first.
    await page.setViewportSize({ width: 1440, height: 480 });
    await page.waitForTimeout(200);
    await page.locator(".web-kb-published .cm-scroller").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await page.waitForTimeout(400);
    const active = await page.locator(".web-kb-outline button.is-active").innerText();
    check("reader: the outline follows the scroll", active !== "Who approves what", active);
    // The draft is not reachable over the API either.
    const kb = await page.evaluate(async (id) => (await fetch(`/api/notes/${id}/kb`)).json(), rules);
    check("reader: the API sends the published text only", kb.access === "published" && kb.changes === null && !JSON.stringify(kb).includes("partner manager"));
    await ctx.close();
  }

  // ---- The editor -------------------------------------------------------------
  {
    const ctx = await newContext();
    const page = await signIn(ctx, OWNER, space);
    checkLayoutOnScreenshots(page, problems, "editor ");
    // Landing on Published must not flash the draft first: watch for the live editor before it.
    await page.addInitScript(() => {
      const w = window;
      w.__kbSawDraftFirst = false;
      const obs = new MutationObserver(() => {
        if (document.querySelector(".web-kb-published")) return obs.disconnect();
        // The live editor's content, mounted before the published view: the draft flashing.
        for (const c of document.querySelectorAll(".cm-content")) if (!c.closest(".web-kb-published")) w.__kbSawDraftFirst = true;
      });
      document.addEventListener("DOMContentLoaded", () => obs.observe(document.body, { childList: true, subtree: true }));
    });
    // A slow answer is when a flash would show: hold the page's first /kb answer for 3 s.
    let heldKb = false;
    await page.route(/\/api\/notes\/[^/]+\/kb$/, async (route) => {
      if (!heldKb && route.request().method() === "GET") {
        heldKb = true;
        await new Promise((r) => setTimeout(r, 3000));
      }
      await route.continue();
    });
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-kb-switch").waitFor({ timeout: 20000 });
    await page.locator(".web-kb-published .cm-content").waitFor({ timeout: 20000 });
    check("editor: lands on Published", (await page.locator(".web-kb-switch button.is-on").innerText()).includes("Published"));
    check("editor: no flash of the draft first", (await page.evaluate(() => window.__kbSawDraftFirst)) === false);
    // The Published side is not a look at the draft: no read of it is recorded, even past the
    // 1.5 s a visible page waits before it counts as read (and with the answer held 3 s above).
    await page.waitForTimeout(2500);
    const readRows = await one(
      `SELECT count(*)::int AS n FROM note_reads r JOIN "user" u ON u.id = r.user_id WHERE r.doc_id = $1 AND u.email = $2`,
      [rules, OWNER.email],
    );
    check("editor: Published records no read of the draft", readRows.n === 0, String(readRows.n));
    check("editor: Published shows the published text", (await page.locator(".web-kb-published").innerText()).includes("Finance reviews"));
    await page.screenshot({ path: join(SHOTS, "kb-editor-published-1440.png") });
    await page.locator(".web-kb-switch").getByRole("button", { name: /Draft/ }).click();
    await page.locator(".cm-kb-added").first().waitFor({ timeout: 20000 });
    const count = await page.locator(".web-kb-switch-count").innerText();
    check("editor: the switch counts the changes", count === "3", count);
    check("editor: byline says the changes", (await page.locator(".web-kb-byline").innerText()).includes("3 changes since"));
    check("editor: the step strip", (await page.locator(".web-kb-steps").innerText()).includes("Readers still see the"));
    check("editor: who changed it", (await page.locator(".cm-kb-who").count()) >= 2);
    check("editor: Submit for review", await page.getByRole("button", { name: "Submit for review" }).isVisible());
    await page.screenshot({ path: join(SHOTS, "kb-editor-draft-1440.png") });

    await page.locator(".web-kb-byline .web-kb-link").click();
    await page.locator(".web-kb-changes").waitFor();
    check("editor: changes since published, by person", (await page.locator(".web-kb-change").count()) >= 2);
    await page.screenshot({ path: join(SHOTS, "kb-changes-1440.png") });
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Submit for review" }).click();
    await page.locator(".web-kb-state.is-review").waitFor({ timeout: 10000 });
    check("editor: submitted, now In review", (await page.locator(".web-kb-steps .is-current").innerText()).includes("In review"));
    const lc = await one(`SELECT state FROM note_lifecycle WHERE doc_id = $1`, [rules]);
    check("editor: the server holds the request", lc?.state === "in_review");
    await ctx.close();
  }

  // ---- The reviewer -------------------------------------------------------------
  {
    const ctx = await newContext();
    const page = await signIn(ctx, REVIEWER, space);
    checkLayoutOnScreenshots(page, problems, "reviewer ");
    await page.goto(url, { waitUntil: "load" });
    await page.getByRole("button", { name: "Verify and publish" }).waitFor({ timeout: 20000 });
    await page.locator(".web-kb-published .cm-content").waitFor({ timeout: 20000 });
    check("reviewer: lands on Published", (await page.locator(".web-kb-switch button.is-on").innerText()).includes("Published"));
    // Verify and publish on the Published side opens the draft first; nothing is approved yet.
    await page.getByRole("button", { name: "Verify and publish" }).click();
    await page.locator(".cm-kb-added").first().waitFor({ timeout: 20000 });
    check("reviewer: Verify opens the draft first", (await page.locator(".web-kb-switch button.is-on").innerText()).includes("Draft"));
    const early = await one(`SELECT count(*)::int AS n FROM note_approvals WHERE doc_id = $1 AND content LIKE '%partner manager%'`, [rules]);
    check("reviewer: nothing published before they see the draft", early.n === 0, String(early.n));
    check("reviewer: Send back too", await page.getByRole("button", { name: "Send back" }).isVisible());
    check("reviewer: byline says who asked", (await page.locator(".web-kb-byline").innerText()).includes("asked today"));
    await page.screenshot({ path: join(SHOTS, "kb-reviewer-1440.png") });
    await page.getByRole("button", { name: "Verify and publish" }).click();
    await page.locator(".web-kb-step.is-current").filter({ hasText: "Verified" }).waitFor({ timeout: 10000 });
    const ap = await one(`SELECT content FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1`, [rules]);
    check("reviewer: published the draft", ap.content.includes("partner manager"));
    await ctx.close();
  }

  // ---- The reader again, and the phone --------------------------------------------
  {
    const ctx = await newContext();
    const page = await signIn(ctx, READER, space);
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-kb-published .cm-content").waitFor({ timeout: 20000 });
    check("reader: now reads the new version", (await page.locator(".web-kb-published").innerText()).includes("partner manager"));
    await ctx.close();
    const phone = await newContext(390, 844);
    const p2 = await signIn(phone, OWNER, space);
    checkLayoutOnScreenshots(p2, problems, "phone ");
    await p2.goto(url, { waitUntil: "load" });
    await p2.locator(".web-kb-byline").waitFor({ timeout: 20000 });
    check("phone: no horizontal scroll", await noOverflow(p2));
    await p2.screenshot({ path: join(SHOTS, "kb-editor-390.png") });
    await phone.close();
  }

  // ---- Publish to knowledge base: an ordinary Sales page moves in ------------------
  {
    const guide = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, GUIDE])).id;
    const ctx = await newContext();
    const page = await signIn(ctx, OWNER, space);
    checkLayoutOnScreenshots(page, problems, "publish ");
    await page.goto(`${ORIGIN}/v/demo-vault/n/${guide}`, { waitUntil: "load" });
    await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Publish to knowledge base…" }).click();
    const dialog = page.getByRole("dialog", { name: "Publish to knowledge base" });
    await dialog.waitFor({ timeout: 5000 });
    const body = await dialog.innerText();
    check("publish: goes to the space's knowledge base", body.includes("Sales / Knowledge base"), body);
    await dialog.getByText(/Workspace owners and admins · \d+ people/).waitFor({ timeout: 5000 });
    check("publish: says who verifies it", true);
    await dialog.getByText(/approved version until then/).waitFor({ timeout: 5000 });
    check("publish: says what readers get meanwhile", true);
    await page.screenshot({ path: join(SHOTS, "kb-publish-1440.png") });
    await dialog.getByRole("button", { name: "Submit for review" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10000 });
    const moved = await one(`SELECT rel_path FROM notes WHERE id = $1`, [guide]);
    check("publish: the same page moved in", moved.rel_path === `${KB}/Q1 pricing guide.md`, moved.rel_path);
    const lc = await one(`SELECT state FROM note_lifecycle WHERE doc_id = $1`, [guide]);
    check("publish: and waits for review", lc?.state === "in_review");
    // The author was writing in it, so they stay on the draft; the steps say where it is.
    await page.locator(".web-kb-step.is-current").filter({ hasText: "In review" }).waitFor({ timeout: 15000 });
    check("publish: the page now shows In review", true);
    check("publish: and the author stays on Draft", (await page.locator(".web-kb-switch button.is-on").innerText()).includes("Draft"));
    await page.getByRole("button", { name: "More" }).click();
    check("publish: no second offer once it's in", (await page.getByRole("menuitem", { name: "Publish to knowledge base…" }).count()) === 0);
    await page.keyboard.press("Escape");
    await ctx.close();
    // The guide was approved before it moved in: readers get that approved version, never the draft.
    const rctx = await newContext();
    const reader = await signIn(rctx, READER, space);
    const res = await reader.evaluate(async (id) => (await fetch(`/api/notes/${id}/kb`)).json(), guide);
    check("publish: readers get the last approved version only", res.access === "published" && res.changes === null, JSON.stringify(res).slice(0, 200));
    await rctx.close();
  }

  check("no page errors", problems.length === 0, problems.join(" | "));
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
    /* gone */
  }
  console.log(`screenshots: ${SHOTS}`);
  process.exit(exitCode);
}
