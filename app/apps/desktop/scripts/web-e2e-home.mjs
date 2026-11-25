// Browser run for the Home page (picked option B, "Portal").
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-home.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts` (one owner, notes in team folders).
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium: sign-in lands on /v/<vault> with Home showing
//    the default welcome and the What's new feed (titles are filename stems);
//    the owner sets up banner, link tiles (a note by name, a web link) and an
//    announcement in the Edit Home side panel (Cancel asks before discarding,
//    the icon picker, an http:// link refused on its tab), one PUT saves them
//    and Home shows them without a reload; reopening shows the notes by name; a note tile opens its
//    note in the app; the Home row in the sidebar comes back; the Approved
//    tab filters; dark mode and 390 px render without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-home).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4330).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_home";
const PORT = Number(process.env.WEB_E2E_PORT || 4330);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-home");
const WEB_APP_DIR = join(desktopDir, "dist-web");

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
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
const byTitle = Object.fromEntries(seed.notes.map((n) => [n.title, n]));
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
try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  // The one refused PUT the run provokes on purpose (a link to a deleted note)
  // is logged by the browser itself; nothing else may be.
  let expectedRefusals = 0;
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    if (expectedRefusals > 0 && msg.text().includes("status of 400")) {
      expectedRefusals--;
      return;
    }
    problems.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home").waitFor({ timeout: 15000 });
  check("sign-in lands on the vault's Home", true, new URL(page.url()).pathname);
  check("top bar names the page", (await page.locator(".web-crumb-page").innerText()).includes("Home"));
  check("the sidebar's Home row is current", (await page.locator(".web-side-nav-row.is-active", { hasText: "Home" }).count()) === 1);
  check("no note rail on Home", (await page.locator(".web-rail").count()) === 0);

  await page.locator(".web-home-item").first().waitFor({ timeout: 15000 });
  const feedTitles = await page.locator(".web-home-item-title strong").allInnerTexts();
  check(
    "What's new lists the notes by filename stem, never a path",
    feedTitles.includes("Welcome") && feedTitles.includes("On-call rota") && feedTitles.every((t) => !t.includes("/") && !t.endsWith(".md")),
    JSON.stringify(feedTitles),
  );
  const tabs = await page.locator(".web-home-tabs [role=tab]").allInnerTexts();
  check("feed tabs are Everything / Approved / My teams", JSON.stringify(tabs) === JSON.stringify(["Everything", "Approved", "My teams"]), JSON.stringify(tabs));

  // The owner sets the page up in the Edit Home side panel (picked option B).
  const welcome = byTitle["Welcome"];
  const vpn = byTitle["VPN setup on a new laptop"];
  const panel = page.locator(".web-home-edit");
  await page.getByRole("button", { name: "Set up Home" }).click();
  await panel.waitFor({ timeout: 10000 });
  check("an admin with an empty Home sees Set up Home, which opens the Edit Home panel", (await panel.locator("h2").innerText()) === "Edit Home");
  check("…on the Banner tab", (await panel.locator("[role=tab][aria-selected=true]").innerText()) === "Banner");
  check("Save is disabled until something changes", await panel.getByRole("button", { name: "Save" }).isDisabled());
  await panel.getByLabel("Title").fill("Welcome to Sample Org");
  await panel.getByLabel("Message").fill("Everything you need to do your job, in one place. Start with the links below.");

  // Cancel with changes asks first; Keep editing keeps them.
  await panel.getByRole("button", { name: "Cancel" }).click();
  await panel.getByText("Discard your changes?").waitFor();
  await panel.getByRole("button", { name: "Keep editing" }).click();
  check("Cancel with changes asks before discarding, and Keep editing keeps them", (await panel.getByLabel("Title").inputValue()) === "Welcome to Sample Org");

  await panel.getByRole("tab", { name: "Links" }).click();
  await panel.getByRole("button", { name: "+ Add group" }).click();
  await panel.getByLabel("Group name").fill("Getting started");
  const rows = panel.locator(".web-home-edit-link");
  await rows.nth(0).locator("input").nth(0).fill("Start here");
  await rows.nth(0).locator("input").nth(1).fill("welcome");
  await panel.getByRole("button", { name: "+ Add link" }).click();
  await rows.nth(1).locator("input").nth(0).fill("VPN setup");
  await rows.nth(1).locator("input").nth(1).fill("VPN setup on a new laptop");
  await rows.nth(1).getByRole("button", { name: "Icon and colour for VPN setup" }).click();
  await panel.getByRole("button", { name: "Wi-Fi" }).click();
  await panel.getByRole("button", { name: "Colour 2" }).click();
  check("the icon picker marks the chosen icon and colour", (await panel.getByRole("button", { name: "Wi-Fi" }).getAttribute("aria-pressed")) === "true");
  await page.keyboard.press("Escape");
  check("Escape closes the picker, not the panel", (await panel.locator(".web-home-edit-picker").count()) === 0 && (await panel.count()) === 1);
  await panel.getByRole("button", { name: "+ Add link" }).click();
  await rows.nth(2).locator("input").nth(0).fill("Help center");
  await rows.nth(2).locator("input").nth(1).fill("http://example.com/help");
  await panel.getByRole("tab", { name: "Announcement" }).click();
  await panel.getByLabel("Title").fill("Office closed Friday");
  await panel.getByLabel("Message").fill("The office is closed this Friday for maintenance.");
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "home-edit-announcement.png") });

  // An http:// link is refused in plain words, on the Links tab.
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.locator(".web-home-edit-error").waitFor();
  check(
    "an http:// link is refused before saving, on the Links tab",
    (await panel.locator(".web-home-edit-error").innerText()).includes("https://") &&
      (await panel.locator("[role=tab][aria-selected=true]").innerText()) === "Links",
  );
  await rows.nth(2).locator("input").nth(1).fill("https://example.com/help");
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "home-edit-links.png") });
  const putDone = page.waitForResponse((r) => r.url().endsWith(`/api/orgs/${seed.orgId}/home`) && r.request().method() === "PUT");
  await panel.getByRole("button", { name: "Save" }).click();
  const put = await putDone;
  check("Save sends one PUT /home and it is accepted", put.status() === 200, String(put.status()));
  await panel.waitFor({ state: "detached", timeout: 10000 });
  await page.locator(".web-home-banner h1").waitFor({ timeout: 15000 });
  check("the panel closes and Home shows the new banner without a reload", (await page.locator(".web-home-banner h1").innerText()).includes("Welcome to Sample Org"));
  const stored = (await db.query("SELECT link_groups FROM org_home WHERE org_id = $1", [seed.orgId])).rows[0];
  const targets = stored.link_groups[0].links.map((l) => l.target);
  check(
    "the server stored note links by doc id and the web link as typed",
    targets[0].docId === welcome.docId && targets[1].docId === vpn.docId && targets[2].href === "https://example.com/help",
    JSON.stringify(targets),
  );

  // Reopening shows what was saved, note links by name; an untouched save keeps them.
  await page.getByRole("button", { name: "Edit links" }).click();
  await panel.waitFor();
  const opens = await panel.locator(".web-home-edit-link").evaluateAll((els) => els.map((e) => e.querySelectorAll("input")[1].value));
  check("reopening shows each link's note by name", JSON.stringify(opens) === JSON.stringify(["Welcome", "VPN setup on a new laptop", "https://example.com/help"]), JSON.stringify(opens));
  await panel.getByRole("button", { name: "Cancel" }).click();
  await panel.waitFor({ state: "detached", timeout: 5000 });
  check("Cancel with no changes closes at once", true);

  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-banner h1").waitFor({ timeout: 15000 });
  check("the banner shows the saved title", (await page.locator(".web-home-banner h1").innerText()).includes("Welcome to Sample Org"));
  const foot = await page.locator(".web-home-banner-foot").innerText();
  check("…with who edited it", foot.includes("Sample Owner"), foot);
  const tiles = await page.locator(".web-home-tile-label").allInnerTexts();
  check("the link tiles render under their group", JSON.stringify(tiles) === JSON.stringify(["Start here", "VPN setup", "Help center"]), JSON.stringify(tiles));
  const ext = page.locator(".web-home-tile", { hasText: "Help center" });
  check(
    "a web link opens in a new tab, without an opener",
    (await ext.getAttribute("target")) === "_blank" && (await ext.getAttribute("rel"))?.includes("noopener"),
  );
  await page.locator(".web-home-item").first().waitFor();
  const first = await page.locator(".web-home-item-title").first().innerText();
  check("the announcement sits in What's new", (await page.locator(".web-home-item", { hasText: "Office closed Friday" }).count()) === 1, first);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "home-desktop.png") });
  check("an admin sees Edit banner and Edit links", (await page.getByRole("button", { name: "Edit banner" }).count()) === 1 && (await page.getByRole("button", { name: "Edit links" }).count()) === 1);

  // Approved filter: only the approved note, excerpted from the APPROVED text,
  // badged Draft because its live text has moved on since; no announcement.
  await page.getByRole("tab", { name: "Approved" }).click();
  const settled = await page
    .waitForFunction(
      () => {
        const t = document.querySelector(".web-home-feed")?.textContent ?? "";
        return !t.includes("Loading…") && document.querySelectorAll(".web-home-item").length === 1;
      },
      null,
      { timeout: 15000 },
    )
    .then(() => true, () => false);
  const approvedText = await page.locator(".web-home-feed").innerText();
  check("the Approved tab lists only the approved note", settled && approvedText.includes("On-call rota was approved"), approvedText.slice(0, 300));
  check("…excerpted from the approved text, badged Draft", approvedText.includes("The on-call rota runs weekly.") && approvedText.includes("Draft"));
  check("…and without the announcement", !approvedText.includes("Office closed Friday"));
  await page.getByRole("tab", { name: "Everything" }).click();

  // A note tile opens its note in the app; the Home row brings Home back.
  await page.locator(".web-home-tile", { hasText: "VPN setup" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${vpn.docId}`, { timeout: 15000 });
  const opened = await page
    .waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("self-service portal"), null, { timeout: 15000 })
    .then(() => true, () => false);
  check("a note tile opens the note", opened);
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });
  check("the sidebar's Home row goes back to Home", true);

  // A feed row opens its note too.
  await page.locator(".web-home-item-title a", { hasText: "Parental leave" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Parental leave"].docId}`, { timeout: 15000 });
  check("a What's new row opens its note", true);
  await page.goBack();
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });

  // A note a teammate creates after this tab loaded its tree: Home's feed lists
  // it, and clicking it opens it (the tree is re-read once) instead of
  // bouncing back to Home.
  const lateId = crypto.randomUUID();
  await db.query(
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by) VALUES ($1, $2, NULL, $3, $3, $1, NULL)`,
    [lateId, seed.vaultId, "Q4 plan.md"],
  );
  await page.locator(".web-side-nav-row", { hasText: "Inbox" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/review`, { timeout: 15000 });
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.locator(".web-home-item-title a", { hasText: "Q4 plan" }).click({ timeout: 15000 });
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${lateId}`, { timeout: 15000 });
  await page.waitForTimeout(1500);
  check("a note created after the tree loaded opens from the feed", new URL(page.url()).pathname === `/v/sample-org/n/${lateId}`, new URL(page.url()).pathname);
  const foldersHead = page.locator(".web-sec-head", { hasText: "Folders" });
  if ((await foldersHead.getAttribute("aria-expanded")) !== "true") await foldersHead.click();
  check("…and now shows in the tree", (await page.locator(".web-tree .tree-row", { hasText: "Q4 plan" }).count()) === 1);
  // A note that does not exist still falls back to Home.
  await page.goto(`${ORIGIN}/v/sample-org/n/${crypto.randomUUID()}`, { waitUntil: "load" });
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  check("a missing note lands on Home", true);
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });

  // A linked note is deleted: saving names that link and marks its row
  // instead of failing blind; removing it lets the save through.
  await db.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [welcome.docId]);
  await page.reload({ waitUntil: "load" });
  await page.getByRole("button", { name: "Edit banner" }).click();
  await panel.waitFor();
  await panel.getByLabel("Title").fill("Welcome to Sample Org!");
  expectedRefusals = 1;
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.locator(".web-home-edit-error").waitFor({ timeout: 10000 });
  const deadText = await panel.locator(".web-home-edit-error").innerText();
  check(
    "a link to a deleted note is named on the Links tab, its row marked",
    deadText.includes('"Start here"') && deadText.includes("deleted") &&
      (await panel.locator("[role=tab][aria-selected=true]").innerText()) === "Links" &&
      (await panel.locator(".web-home-edit-link.is-dead").count()) === 1,
    deadText,
  );
  check("…and the browser logged only that one refusal", expectedRefusals === 0);
  await panel.getByRole("button", { name: "Remove Start here" }).click();
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.waitFor({ state: "detached", timeout: 10000 });
  await page.waitForFunction(() => document.querySelector(".web-home-banner h1")?.textContent?.includes("Sample Org!"), null, { timeout: 10000 });
  const tilesAfter = await page.locator(".web-home-tile-label").allInnerTexts();
  check("…removing it lets the save through", JSON.stringify(tilesAfter) === JSON.stringify(["VPN setup", "Help center"]), JSON.stringify(tilesAfter));
  check("…and focus goes back to the button that opened the panel", await page.waitForFunction(() => document.activeElement?.getAttribute("data-home-edit") === "banner", null, { timeout: 4000 }).then(() => true, () => false));

  // Dark mode.
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "home-dark.png") });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Phone.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org`, { waitUntil: "load" });
  await p2.locator(".web-home-banner").waitFor({ timeout: 15000 });
  await p2.locator(".web-home-item").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "home-phone-390.png"), fullPage: true });
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  check("phone: no horizontal scroll", !overflow);
  await p2.getByRole("button", { name: "Edit banner" }).click();
  await p2.locator(".web-home-edit").waitFor();
  const panelBox = await p2.locator(".web-home-edit").boundingBox();
  check("phone: Edit Home fills the screen width", Math.round(panelBox.x) === 0 && Math.round(panelBox.width) === 390, JSON.stringify(panelBox));
  await p2.waitForTimeout(150);
  await p2.screenshot({ path: join(SHOTS, "home-edit-phone-390.png") });
  await p2.getByRole("button", { name: "Cancel" }).click();

  check("no page or console errors", problems.length === 0, problems.join(" | "));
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
