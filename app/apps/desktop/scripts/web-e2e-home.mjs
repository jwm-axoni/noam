// Browser run for the Home page (the Serenity refresh's layout, PR 2: option A
// on the desktop, option B below 700 px; edited in the Edit home panel, picked
// option B, whose Featured and News tabs came with homepage option A).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-home.mjs
//
// 1. Seeds a scratch database (WIPES it) with server
//    `scripts/web-e2e-review-seed.ts` (one owner, notes in team folders).
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium: sign-in lands on /v/<vault> with Home greeting
//    the reader by the time of day, "Home · Company space" and Set up Home in
//    the top bar, empty Featured and News sections for an admin, and no change
//    list (only the quiet Recent changes link); the owner sets up
//    banner, link tiles, two Featured pages (picked by name, reordered) and a
//    News post in the Edit home panel (Cancel asks before discarding, the icon
//    picker, an http:// link refused on its tab), one PUT saves them and Home
//    shows them without a reload; a save over a Home changed meanwhile (as an
//    agent posting news would) is refused in plain words; Recent changes,
//    All news and See all are their own pages, titled as filename stems, with
//    the Verified tab; a card, a tile and a change open their notes; a deleted
//    featured page is marked; the Verified pill is only on the verified card;
//    two columns at 1280, one at 768; dark mode; at 390 px the plain greeting,
//    Featured as a list and News by date, without horizontal scroll.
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
    if (expectedRefusals > 0 && /status of 40[049]/.test(msg.text())) {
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
  const crumbText = (await page.locator(".web-crumb-page").innerText()).replace(/\s+/g, " ");
  check("…as 'Home · Company space'", crumbText === "Home · Company space", crumbText);
  const greeting = await page.locator(".web-home-greet").innerText();
  check("the welcome card greets the reader by the time of day and first name", /^Good (morning|afternoon|evening), Sample\.$/.test(greeting), greeting);
  // The greeting is drawn before Home's settings arrive: wait for the button they decide.
  await page.locator(".web-topbar .web-home-edit-btn").waitFor({ timeout: 15000 });
  check(
    "an admin's Home nobody set up says Set up Home in the top bar, not in the card",
    (await page.locator(".web-topbar .web-home-edit-btn", { hasText: "Set up Home" }).count()) === 1 &&
      (await page.locator(".web-home-welcome .web-home-edit-btn").count()) === 0,
  );
  check("…and tells the admin what to put there", (await page.locator(".web-home-lede").innerText()).startsWith("Greet everyone"));
  check("the sidebar's Home row is current", (await page.locator(".web-side-nav-row.is-active", { hasText: "Home" }).count()) === 1);
  check("no note rail on Home", (await page.locator(".web-rail").count()) === 0);
  await page.locator(".web-home-featured").waitFor({ timeout: 15000 });
  check(
    "an admin's empty Home offers Feature a page and Post news",
    (await page.getByRole("button", { name: "Feature a page" }).count()) === 1 && (await page.getByRole("button", { name: "Post news" }).count()) === 1,
  );
  check("Home lists no page changes, only the quiet Recent changes link", (await page.locator(".web-home-main .web-home-item").count()) === 0 &&
    (await page.locator(".web-home-recent.is-wide a", { hasText: "Recent changes" }).count()) === 1);

  // The owner sets the page up in the Edit home side panel.
  const welcome = byTitle["Welcome"];
  const vpn = byTitle["VPN setup on a new laptop"];
  const panel = page.locator(".web-home-edit");
  await page.getByRole("button", { name: "Set up Home" }).click();
  await panel.waitFor({ timeout: 10000 });
  check("an admin with an empty Home sees Set up Home, which opens the Edit home panel", (await panel.locator("h2").innerText()) === "Edit home");
  const tabNames = await panel.locator("[role=tab]").allInnerTexts();
  check("…with Banner / Links / Featured / News tabs", JSON.stringify(tabNames) === JSON.stringify(["Banner", "Links", "Featured", "News"]), JSON.stringify(tabNames));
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

  // Featured: pick two pages by name, then put the second first.
  await panel.getByRole("tab", { name: "Featured" }).click();
  const search = panel.getByLabel("Add a page");
  await search.fill("vpn");
  await panel.getByRole("option", { name: /VPN setup on a new laptop/ }).click();
  await search.fill("welc");
  await panel.locator(".web-home-edit-suggest").waitFor();
  await search.press("Enter");
  check("picked pages are listed with a count of six", (await panel.locator(".web-home-edit-count").innerText()).includes("2 of 6"));
  await panel.getByRole("button", { name: "Move Welcome up" }).click();
  const featNames = await panel.locator(".web-home-edit-feat strong").allInnerTexts();
  check("the arrows reorder Featured", JSON.stringify(featNames) === JSON.stringify(["Welcome", "VPN setup on a new laptop"]), JSON.stringify(featNames));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "home-edit-featured.png") });

  // News: one post that opens a page.
  await panel.getByRole("tab", { name: "News" }).click();
  check("Add post refuses a post with no title", await (async () => {
    await panel.getByLabel("Short text").fill("No title yet");
    await panel.getByRole("button", { name: "Add post" }).click();
    return (await panel.locator(".web-home-edit-post .web-home-edit-error").innerText()).includes("title");
  })());
  await panel.locator(".web-home-edit-post").getByLabel("Title", { exact: true }).fill("Office closed Friday");
  await panel.getByLabel("Short text").fill("The office is closed this Friday for maintenance.");
  await panel.getByLabel("Opens (optional)").fill("VPN setup on a new laptop");
  await panel.getByRole("button", { name: "Add post" }).click();
  check("Add post lists it, not saved yet", (await panel.locator(".web-home-edit-posts li", { hasText: "Office closed Friday" }).innerText()).includes("Not saved yet"));
  // A half-written post is not thrown away by pressing Edit on another one.
  const titleBox = panel.locator(".web-home-edit-post").getByLabel("Title", { exact: true });
  await titleBox.fill("Half written");
  await panel.getByRole("button", { name: "Edit Office closed Friday" }).click();
  check(
    "Edit on another post keeps a half-written one and says why",
    (await titleBox.inputValue()) === "Half written" &&
      (await panel.locator(".web-home-edit-post .web-home-edit-error").innerText()).includes("first"),
  );
  await panel.locator(".web-home-edit-post").getByRole("button", { name: "Discard" }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "home-edit-news.png") });

  // An http:// link is refused in plain words, on the Links tab.
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.locator(".web-home-edit-foot .web-home-edit-error").waitFor();
  check(
    "an http:// link is refused before saving, on the Links tab",
    (await panel.locator(".web-home-edit-foot .web-home-edit-error").innerText()).includes("https://") &&
      (await panel.locator("[role=tab][aria-selected=true]").innerText()) === "Links",
  );
  await rows.nth(2).locator("input").nth(1).fill("https://example.com/help");
  const putDone = page.waitForResponse((r) => r.url().endsWith(`/api/orgs/${seed.orgId}/home`) && r.request().method() === "PUT");
  await panel.getByRole("button", { name: "Save" }).click();
  const put = await putDone;
  check("Save sends one PUT /home, with ifUpdatedAt, and it is accepted", put.status() === 200 && "ifUpdatedAt" in JSON.parse(put.request().postData() ?? "{}"), String(put.status()));
  await panel.waitFor({ state: "detached", timeout: 10000 });
  await page.locator(".web-home-lede", { hasText: "Start with the links below" }).waitFor({ timeout: 15000 });
  check("the panel closes and Home shows the banner's message without a reload", (await page.locator(".web-home-lede").innerText()).includes("Everything you need to do your job"));
  check(
    "…under the greeting; the banner's title is not drawn on Home (it stays in the panel)",
    (await page.locator(".web-home-welcome").innerText()).includes("Welcome to Sample Org") === false && /^Good /.test(await page.locator(".web-home-greet").innerText()),
  );
  check("…and the top bar's button now reads Edit home", (await page.locator(".web-topbar .web-home-edit-btn", { hasText: "Edit home" }).count()) === 1);
  const stored = (await db.query("SELECT link_groups, featured, news FROM org_home WHERE org_id = $1", [seed.orgId])).rows[0];
  const targets = stored.link_groups[0].links.map((l) => l.target);
  check(
    "the server stored note links by doc id and the web link as typed",
    targets[0].docId === welcome.docId && targets[1].docId === vpn.docId && targets[2].href === "https://example.com/help",
    JSON.stringify(targets),
  );
  check("…Featured in the order set", JSON.stringify(stored.featured.map((f) => f.docId)) === JSON.stringify([welcome.docId, vpn.docId]));
  check("…and the post with an id and its page", stored.news.length === 1 && !!stored.news[0].id && stored.news[0].target.docId === vpn.docId, JSON.stringify(stored.news));

  // Home shows them.
  await page.locator(".web-home-card").first().waitFor({ timeout: 15000 });
  const cardTitles = await page.locator(".web-home-card-title").allInnerTexts();
  check("Featured cards in the order set, by filename stem", JSON.stringify(cardTitles) === JSON.stringify(["Welcome", "VPN setup on a new laptop"]), JSON.stringify(cardTitles));
  const newsRowText = await page.locator(".web-home-news .web-home-item").first().innerText();
  const newsMeta = await page.locator(".web-home-news-meta").first().innerText();
  check("the News post shows under News, its meta the date (no team, no 'News' word)", newsRowText.includes("Office closed Friday") && /^[A-Z][a-z]{2} \d+$/.test(newsMeta), newsMeta);
  check("…as a row of one grouped card, with a chevron since it opens a page", (await page.locator(".web-home-news.is-grouped .web-home-item").count()) === 1 &&
    (await page.locator(".web-home-news-chevron").count()) === 1);
  check("no 'Featured' chip on the covers and no owner avatar on the cards", (await page.locator(".web-home-card-pill, .web-home-card-avatar").count()) === 0);
  check("Find your way has no separate edit button once links exist", (await page.getByRole("button", { name: "Edit links" }).count()) === 0);
  const tiles = await page.locator(".web-home-tile-label").allInnerTexts();
  check("the link tiles render under their group", JSON.stringify(tiles) === JSON.stringify(["Start here", "VPN setup", "Help center"]), JSON.stringify(tiles));
  const ext = page.locator(".web-home-tile", { hasText: "Help center" });
  check(
    "a web link opens in a new tab, without an opener",
    (await ext.getAttribute("target")) === "_blank" && (await ext.getAttribute("rel"))?.includes("noopener"),
  );
  const foot = await page.locator(".web-home-banner-foot").innerText();
  check("the banner credits who edited it", foot.includes("Sample Owner"), foot);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "home-desktop.png") });

  // Reopening shows what was saved; a save over a Home that changed meanwhile
  // (an agent posting news over MCP does exactly this) is refused, not merged blind.
  await page.getByRole("button", { name: "Edit home" }).click();
  await panel.waitFor();
  await panel.getByRole("tab", { name: "Links" }).click();
  const opens = await panel.locator(".web-home-edit-link").evaluateAll((els) => els.map((e) => e.querySelectorAll("input")[1].value));
  check("reopening shows each link's note by name", JSON.stringify(opens) === JSON.stringify(["Welcome", "VPN setup on a new laptop", "https://example.com/help"]), JSON.stringify(opens));
  await panel.getByRole("tab", { name: "News" }).click();
  check("…and the post with its date and who posted it", (await panel.locator(".web-home-edit-posts li").first().innerText()).includes("Sample Owner"));
  await db.query("UPDATE org_home SET updated_at = now() + interval '1 second' WHERE org_id = $1", [seed.orgId]);
  await panel.getByRole("tab", { name: "Banner" }).click();
  await panel.getByLabel("Message").fill("Everything you need, again.");
  expectedRefusals = 1;
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.locator(".web-home-edit-foot .web-home-edit-error").waitFor({ timeout: 10000 });
  check("a save over a Home changed since it opened is refused in plain words", (await panel.locator(".web-home-edit-foot .web-home-edit-error").innerText()).includes("Someone changed Home"));
  expectedRefusals = 0;
  await panel.getByRole("button", { name: "Cancel" }).click();
  await panel.getByRole("button", { name: "Discard" }).click();
  await panel.waitFor({ state: "detached", timeout: 5000 });
  // As the message says: closing reads Home again, so the next save goes through.
  await page.getByRole("button", { name: "Edit home" }).click();
  await panel.waitFor();
  await panel.getByLabel("Message").fill("Everything you need, again.");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.waitFor({ state: "detached", timeout: 10000 });
  await page.locator(".web-home-lede", { hasText: "Everything you need, again." }).waitFor({ timeout: 10000 });
  check("…and after closing, reopening and saving again it goes through", (await page.locator(".web-home-lede").innerText()).includes("again"));

  // See all, All news and Recent changes are Home's own pages.
  await page.locator(".web-home-more", { hasText: "See all" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/featured`, { timeout: 15000 });
  await page.locator(".web-home-page .web-home-card").first().waitFor({ timeout: 15000 });
  check("See all opens every featured page as a card", (await page.locator(".web-home-page .web-home-card").count()) === 2);
  check("…under a 'Home › Featured' trail", JSON.stringify(await page.locator(".web-crumb-trail li").allInnerTexts()) === JSON.stringify(["Home", "Featured"]));
  await page.locator(".web-crumb-trail a", { hasText: "Home" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home-more", { hasText: "All news" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/news`, { timeout: 15000 });
  await page.locator(".web-home-page .web-home-item").first().waitFor({ timeout: 15000 });
  check("All news lists the post", (await page.locator(".web-home-page").innerText()).includes("Office closed Friday"));
  await page.screenshot({ path: join(SHOTS, "home-all-news.png") });
  await page.goto(`${ORIGIN}/v/sample-org`, { waitUntil: "load" });
  await page.locator(".web-home-recent.is-wide a").click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/recent`, { timeout: 15000 });
  await page.locator(".web-home-page .web-home-item").first().waitFor({ timeout: 15000 });
  const feedTitles = await page.locator(".web-home-item-title strong").allInnerTexts();
  check(
    "Recent changes lists the notes by filename stem, never a path",
    feedTitles.includes("Welcome") && feedTitles.includes("On-call rota") && feedTitles.every((t) => !t.includes("/") && !t.endsWith(".md")),
    JSON.stringify(feedTitles),
  );
  const tabs = await page.locator(".web-home-tabs [role=tab]").allInnerTexts();
  check("Recent changes tabs are Everything / Verified / My teams", JSON.stringify(tabs) === JSON.stringify(["Everything", "Verified", "My teams"]), JSON.stringify(tabs));
  await page.screenshot({ path: join(SHOTS, "home-recent.png") });
  await page.getByRole("tab", { name: "Verified" }).click();
  const settled = await page
    .waitForFunction(
      () => {
        const t = document.querySelector(".web-home-page")?.textContent ?? "";
        return !t.includes("Loading…") && document.querySelectorAll(".web-home-page .web-home-item").length === 1;
      },
      null,
      { timeout: 15000 },
    )
    .then(() => true, () => false);
  const approvedText = await page.locator(".web-home-page").innerText();
  check("the Verified tab lists only the verified note", settled && approvedText.includes("On-call rota was verified"), approvedText.slice(0, 300));
  check("…excerpted from the approved text, badged Draft", approvedText.includes("The on-call rota runs weekly.") && approvedText.includes("Draft"));
  await page.getByRole("tab", { name: "Everything" }).click();
  await page.locator(".web-home-item-title a", { hasText: "Parental leave" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${byTitle["Parental leave"].docId}`, { timeout: 15000 });
  check("a Recent changes row opens its note", true);

  // A note tile and a Featured card open their notes; the Home row brings Home back.
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home-tile", { hasText: "VPN setup" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${vpn.docId}`, { timeout: 15000 });
  const opened = await page
    .waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("self-service portal"), null, { timeout: 15000 })
    .then(() => true, () => false);
  check("a note tile opens the note", opened);
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.locator(".web-home-card", { hasText: "Welcome" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${welcome.docId}`, { timeout: 15000 });
  check("a Featured card opens its page", true);

  // A note a teammate creates after this tab loaded its tree: Recent changes
  // lists it, and clicking it opens it (the tree is re-read once).
  const lateId = crypto.randomUUID();
  await db.query(
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by) VALUES ($1, $2, NULL, $3, $3, $1, NULL)`,
    [lateId, seed.vaultId, "Q4 plan.md"],
  );
  await page.locator(".web-side-nav-row", { hasText: "Home" }).click();
  await page.locator(".web-home-recent.is-wide a").click();
  await page.locator(".web-home-item-title a", { hasText: "Q4 plan" }).click({ timeout: 15000 });
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${lateId}`, { timeout: 15000 });
  await page.waitForTimeout(1500);
  check("a note created after the tree loaded opens from Recent changes", new URL(page.url()).pathname === `/v/sample-org/n/${lateId}`, new URL(page.url()).pathname);
  // A note that does not exist still falls back to Home. The knowledge base read of that id
  // answers 404 before the redirect, which the browser logs; that one is expected.
  expectedRefusals = 1;
  await page.goto(`${ORIGIN}/v/sample-org/n/${crypto.randomUUID()}`, { waitUntil: "load" });
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });
  await page.waitForTimeout(500);
  expectedRefusals = 0;
  check("a missing note lands on Home", true);
  await page.locator(".web-home-banner").waitFor({ timeout: 15000 });

  // A linked and featured page is deleted: readers no longer see its card,
  // and saving names what points at it instead of failing blind.
  await db.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [welcome.docId]);
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-card").first().waitFor({ timeout: 15000 });
  check("a deleted featured page's card is not drawn", JSON.stringify(await page.locator(".web-home-card-title").allInnerTexts()) === JSON.stringify(["VPN setup on a new laptop"]));
  await page.getByRole("button", { name: "Edit home" }).click();
  await panel.waitFor();
  await panel.getByLabel("Message").fill("Everything you need, in one place!");
  expectedRefusals = 1;
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.locator(".web-home-edit-foot .web-home-edit-error").waitFor({ timeout: 10000 });
  const deadText = await panel.locator(".web-home-edit-foot .web-home-edit-error").innerText();
  check(
    "a link to a deleted page is named on the Links tab, its row marked",
    deadText.includes('"Start here"') && deadText.includes("deleted") &&
      (await panel.locator("[role=tab][aria-selected=true]").innerText()) === "Links" &&
      (await panel.locator(".web-home-edit-link.is-dead").count()) === 1,
    deadText,
  );
  check("…and the browser logged only that one refusal", expectedRefusals === 0);
  await panel.getByRole("button", { name: "Remove Start here" }).click();
  await panel.getByRole("tab", { name: "Featured" }).click();
  check("…the featured page is marked too", (await panel.locator(".web-home-edit-feat.is-dead").count()) === 1);
  await panel.locator(".web-home-edit-feat.is-dead").getByRole("button", { name: /Take .* off Home/ }).click();
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.waitFor({ state: "detached", timeout: 10000 });
  await page.waitForFunction(() => document.querySelector(".web-home-lede")?.textContent?.includes("in one place!"), null, { timeout: 10000 });
  const tilesAfter = await page.locator(".web-home-tile-label").allInnerTexts();
  check("…removing them lets the save through", JSON.stringify(tilesAfter) === JSON.stringify(["VPN setup", "Help center"]), JSON.stringify(tilesAfter));
  check("…and focus goes back to the button that opened the panel", await page.waitForFunction(() => document.activeElement?.getAttribute("data-home-edit") === "banner", null, { timeout: 4000 }).then(() => true, () => false));

  // The Verified pill is only on a verified card: verify the VPN page (its live text, over HTTP).
  const verify = await page.evaluate(async (docId) => {
    const a = await fetch(`/api/notes/${docId}/approval`, { credentials: "include" }).then((r) => r.json());
    const r = await fetch(`/api/notes/${docId}/approvals`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: a.liveRevision }),
    });
    return r.status;
  }, vpn.docId);
  check("the VPN page is verified over HTTP", verify === 200 || verify === 201, String(verify));
  await page.reload({ waitUntil: "load" });
  await page.locator(".web-home-card .web-home-verified").first().waitFor({ timeout: 15000 });
  const pillCards = await page.locator(".web-home-card").evaluateAll((els) =>
    els.map((e) => [e.querySelector(".web-home-card-title")?.textContent, !!e.querySelector(".web-home-verified")]),
  );
  check("the Verified pill is on the verified card only", JSON.stringify(pillCards) === JSON.stringify([["VPN setup on a new laptop", true]]), JSON.stringify(pillCards));

  // Two columns at 1280; at 768 Find your way drops under Featured and News.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(250);
  let mainBox = await page.locator(".web-home-main").boundingBox();
  let linksBox = await page.locator(".web-home-links").boundingBox();
  check("at 1280: Find your way is a column on the right", linksBox.x > mainBox.x + mainBox.width && Math.abs(linksBox.y - mainBox.y) < 2, JSON.stringify({ mainBox, linksBox }));
  await page.screenshot({ path: join(SHOTS, "home-desktop-1280.png") });
  await page.setViewportSize({ width: 768, height: 900 });
  await page.waitForTimeout(250);
  mainBox = await page.locator(".web-home-main").boundingBox();
  linksBox = await page.locator(".web-home-links").boundingBox();
  check("at 768: it drops under Featured and News", linksBox.y >= mainBox.y + mainBox.height - 1 && Math.abs(linksBox.x - mainBox.x) < 2, JSON.stringify({ mainBox, linksBox }));
  check("…without horizontal scroll", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(SHOTS, "home-768.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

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
  await p2.locator(".web-home-card").first().waitFor({ timeout: 15000 });
  await p2.waitForTimeout(200);
  await p2.screenshot({ path: join(SHOTS, "home-phone-390.png"), fullPage: true });
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  check("phone: no horizontal scroll", !overflow);
  check("phone: a plain greeting, then the workspace and the day", /^Sample Org · [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}$/.test(await p2.locator(".web-home-date").innerText()));
  const pc = await p2.locator(".web-home-card").first().locator(".web-home-card-cover").boundingBox();
  const pb = await p2.locator(".web-home-card").first().locator(".web-home-card-body").boundingBox();
  check("phone: Featured is a list with a small thumbnail beside the title", pc.width <= 72 && pb.x > pc.x + pc.width, JSON.stringify({ pc, pb }));
  check("…its row reads 'team · owner'", (await p2.locator(".web-home-card-meta").first().innerText()).includes("Sample Owner"));
  check("phone: News by date, in a short date column", /^[A-Z][a-z]{2} \d{1,2}$/.test(await p2.locator(".web-home-news-date").first().innerText()) &&
    !(await p2.locator(".web-home-news.is-grouped .web-home-item-icon").first().isVisible()));
  await p2.getByRole("button", { name: "Edit home" }).click();
  await p2.locator(".web-home-edit").waitFor();
  const panelBox = await p2.locator(".web-home-edit").boundingBox();
  check("phone: Edit home fills the screen width", Math.round(panelBox.x) === 0 && Math.round(panelBox.width) === 390, JSON.stringify(panelBox));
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
