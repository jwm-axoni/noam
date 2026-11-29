// Browser run for page and usage analytics (picked "B page + A admin",
// mockups docs/design/analytics/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-analytics.mjs
//
// 1. Seeds the demo org (WIPES the scratch db; WEB_E2E_SKIP_SEED=1 keeps it),
//    whose showcase writes 30 days of page views and helpful votes.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. As the owner on HR "Remote work": the rail's Activity tool shows views,
//    people, helpful, the bars, Who viewed (owner and admins), recent activity
//    and feedback; the top bar thumbs vote, the same thumb takes it back, and
//    a "no" opens the What was missing box whose note reaches the panel.
//    Settings › Usage shows the four tiles, the chart, spaces, most viewed and
//    needs attention, switches period, and offers a CSV. As a member: the
//    Activity tool has no Who viewed or Feedback, and Settings › Usage is not
//    a row for them. 390 px: no horizontal scroll. Fails on any uncaught page
//    error, console error or layout problem.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4411).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_analytics";
const PORT = Number(process.env.WEB_E2E_PORT || 4411);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-analytics");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MEMBER = { email: "lena@testorg.demo", password: "demopass1234" };

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

function run(args, extraEnv = {}) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], {
    cwd: serverDir,
    env: { ...process.env, DATABASE_URL, ...extraEnv },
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

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/403/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** Select `text` in the open editor the way a person would, by dragging across it. */
async function selectText(page, text) {
  const box = await page.evaluate((needle) => {
    const root = document.querySelector(".editor-host .cm-content");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.data.indexOf(needle);
      if (i === -1) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + needle.length);
      const rects = [...r.getClientRects()];
      const a = rects[0];
      const b = rects[rects.length - 1];
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
    }
    return null;
  }, text);
  if (!box) throw new Error(`text not on screen: ${text}`);
  await page.mouse.move(box.x1, box.y1);
  await page.mouse.down();
  await page.mouse.move((box.x1 + box.x2) / 2, box.y2, { steps: 4 });
  await page.mouse.move(box.x2, box.y2, { steps: 4 });
  await page.mouse.up();
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const remote = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'HR/Policies/Remote work.md'`, [vault.id])).id;
  const seeded = await one(`SELECT count(*)::int AS n FROM page_view_days WHERE doc_id = $1`, [remote]);
  check("seed: Remote work has page views", seeded.n > 10, String(seeded.n));

  // Start the owner with no vote of their own on the page (the showcase may have cast one).
  await db.query(`DELETE FROM page_feedback f USING "user" u WHERE u.id = f.user_id AND f.doc_id = $1 AND u.email = $2`, [remote, OWNER.email]);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const noteUrl = `${ORIGIN}/v/demo-vault/n/${remote}`;
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });

  // ── Activity in the rail ────────────────────────────────────────────────────
  const tool = page.locator('[data-drawer-toggle="activity"]');
  check("the rail has an Activity tool, after Page info", await page.evaluate(() => {
    const ids = [...document.querySelectorAll(".web-rail > button")].map((b) => b.dataset.drawerToggle);
    return ids.indexOf("activity") === ids.indexOf("info") + 1;
  }));
  await tool.click();
  const panel = page.locator('.web-drawer[data-tab="activity"]');
  await panel.locator(".web-activity-kv").waitFor({ timeout: 15000 });
  const kv = await panel.locator(".web-activity-kv").innerText();
  check("…it shows views, people and helpful", /Views\s*[\d,]+/.test(kv) && /People\s*\d+/.test(kv) && /Helpful\s*\d+% · \d+ of \d+/.test(kv), kv.replace(/\n/g, " "));
  check("…30 bars, one per day", (await panel.locator(".web-activity-bars i").count()) === 30);
  check("…Who viewed, for the owner", (await panel.locator(".web-activity-avatars li").count()) > 0);
  await panel.getByText("Feedback").waitFor();
  check("…and the note someone left with a no", (await panel.innerText()).includes("standing desk"));
  await page.screenshot({ path: join(SHOTS, "built-optB-1-activity-1280.png") });

  // ── Thumbs in the top bar ───────────────────────────────────────────────────
  const up = page.getByRole("button", { name: "Helpful", exact: true });
  const down = page.getByRole("button", { name: "Not helpful", exact: true });
  await up.waitFor();
  await page.waitForFunction(() => !document.querySelector(".web-thumb[disabled]"));
  const before = await panel.locator(".web-activity-kv").innerText();
  await up.click();
  await page.waitForFunction(() => document.querySelector('.web-thumb[aria-label="Helpful"]')?.getAttribute("aria-pressed") === "true");
  await page.waitForFunction((b) => document.querySelector(".web-activity-kv")?.textContent !== b, before.replace(/\n/g, ""), { timeout: 10000 }).catch(() => {});
  const mine = await one(`SELECT helpful FROM page_feedback f JOIN "user" u ON u.id = f.user_id WHERE f.doc_id = $1 AND u.email = $2`, [remote, OWNER.email]);
  check("a thumbs up is saved as the owner's vote", mine?.helpful === true);
  await up.click();
  await page.waitForFunction(() => document.querySelector('.web-thumb[aria-label="Helpful"]')?.getAttribute("aria-pressed") === "false");
  const gone = await one(`SELECT count(*)::int AS n FROM page_feedback f JOIN "user" u ON u.id = f.user_id WHERE f.doc_id = $1 AND u.email = $2`, [remote, OWNER.email]);
  check("…the same thumb again takes it back", gone.n === 0);
  await down.click();
  const box = page.getByRole("dialog", { name: "What was missing?" });
  await box.waitFor();
  await box.locator("textarea").fill("Add a line for teams more than 8 hours apart.");
  await page.screenshot({ path: join(SHOTS, "built-optB-2-not-helpful-1280.png") });
  await box.getByRole("button", { name: "Send" }).click();
  await box.waitFor({ state: "detached" });
  await panel.getByText("Add a line for teams more than 8 hours apart.").waitFor({ timeout: 10000 });
  check("a no with a note reaches the owner's Feedback", true);

  // ── Settings › Usage ────────────────────────────────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault/settings/usage`, { waitUntil: "load" });
  await page.locator(".web-usage-tile").first().waitFor({ timeout: 20000 });
  const tiles = await page.locator(".web-usage-tile").allInnerTexts();
  check("Usage has the four tiles", tiles.length === 4 && /Active people/.test(tiles[0]) && /Agent reads/.test(tiles[3]), tiles.join(" | ").replace(/\n/g, " "));
  check("…the per-day chart", (await page.locator(".web-usage-bars i").count()) === 30);
  check("…spaces, most viewed and needs attention", (await page.locator(".web-usage-card h2").allInnerTexts()).join("|") === "Active people per day|Spaces|Most viewed pages|Needs attention");
  check("…Remote work among the most viewed", (await page.locator(".web-usage-card", { hasText: "Most viewed pages" }).innerText()).includes("Remote work"));
  check("…names nobody", !(await page.locator(".web-usage").innerText()).includes("Marcus"));
  check("…sits in the settings list", (await page.locator("aside").first().innerText()).includes("Usage"));
  await page.screenshot({ path: join(SHOTS, "built-optA-3-usage-1280.png") });
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download CSV" }).click()]);
  check("Download CSV saves a file", /usage-last-30-days\.csv/.test(dl.suggestedFilename()), dl.suggestedFilename());
  await page.getByLabel("Period").selectOption("7");
  await page.waitForFunction(() => document.querySelectorAll(".web-usage-bars i").length === 7, null, { timeout: 15000 });
  check("the period switch re-reads the report", true);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check("390 px: Usage has no horizontal scroll", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "built-optA-3-usage-390.png"), fullPage: false });
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });
  check("390 px: the note has no horizontal scroll with the thumbs", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "built-optB-1-topbar-390.png") });

  // ── A member: counts, no names ──────────────────────────────────────────────
  const mctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const mpage = await signIn(mctx, MEMBER);
  await mpage.goto(noteUrl, { waitUntil: "load" });
  await mpage.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });
  await mpage.locator('[data-drawer-toggle="activity"]').click();
  const mpanel = mpage.locator('.web-drawer[data-tab="activity"]');
  await mpanel.locator(".web-activity-kv").waitFor({ timeout: 15000 });
  const mtext = await mpanel.innerText();
  check("a member sees the counts", /Views/.test(mtext) && /Helpful/.test(mtext));
  check("…but not who viewed nor the feedback notes", !/Who viewed/i.test(mtext) && !mtext.includes("standing desk"));
  await mpage.screenshot({ path: join(SHOTS, "built-optB-1-activity-member-1280.png") });
  const usage = await mpage.request.get(`${ORIGIN}/api/orgs/${org.id}/usage`);
  check("…and the Usage report is refused to them", usage.status() === 403);

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  for (const p of browser?.contexts().flatMap((c) => c.pages()) ?? []) {
    await p.screenshot({ path: join(SHOTS, `failure-${Date.now()}.png`) }).catch(() => {});
  }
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
