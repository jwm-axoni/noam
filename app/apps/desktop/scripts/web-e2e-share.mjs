// Browser run for the note's Share popover and star (picked option B).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-share.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`), whose showcase gives the
//    managed HR policy "Remote work" a group and a department grant from the
//    folder, an owner, a person shared by name, and the demo owner three
//    starred notes. Skip the seed with WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the sidebar's Starred section starts folded and lists the three starred notes once opened;
//    - on Remote work the star is on; the bar shows avatars and the summary
//      label; the popover's People tab shows the managed notice, the HR-only
//      field, the count and the rows (group, department, owner, vault owner,
//      the person shared by name, each worded by the server's answer);
//    - removing the department's FOLDER row asks first, and a "no" keeps it;
//    - adding someone from HR writes a share the server stores; changing and
//      removing it reach the server; the footer says publishing is off;
//    - the Publish tab of the managed note has no button; on a note outside a
//      managed space Publish to web mints a link (masked in the screenshot)
//      and Stop publishing revokes it;
//    - unstarring and starring write the server's pins, keeping a pin another
//      tab added in between;
//    - a My notes note reads "Only you", draws no team row and says Private;
//    - a plain member sees "Share" and the plain explanation, never the list,
//      and a Publish tab only when features/me enables public_links;
//    - at 390 px the popover is a bottom sheet with no horizontal scroll.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-share).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4397).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_share";
const PORT = Number(process.env.WEB_E2E_PORT || 4397);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-share");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MEMBER = { email: "zoe@testorg.demo", password: "demopass1234" };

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
// The public link's token is a capability: never let it reach a screenshot.
const maskLinks = (page) =>
  page.evaluate(() => {
    for (const el of document.querySelectorAll(".web-share-link")) el.value = el.value.replace(/\/p\/.+$/, "/p/••••••••");
  });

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

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER.email]);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const noteId = async (path) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, path])).id;
  const remote = await noteId("HR/Policies/Remote work.md");
  const pricing = await noteId("Sales/Playbook/Q1 pricing guide.md");
  const pins = async () =>
    (await one(`SELECT prefs FROM sidebar_prefs WHERE org_id = $1 AND user_id = $2`, [org.id, owner.id])).prefs.pinned;
  check("seed: the owner has three starred notes", (await pins()).length === 3);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const noteUrl = (id) => `${ORIGIN}/v/demo-vault/n/${id}`;

  // ── The managed note ──────────────────────────────────────────────────────
  await page.goto(noteUrl(remote), { waitUntil: "load" });
  await page.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });
  // Starred starts folded (the picked sidebar): its head is there, its rows one click away.
  const starredHead = page.locator(".web-sec-head", { hasText: "Starred" });
  await starredHead.waitFor({ timeout: 15000 });
  check("Starred starts folded", (await starredHead.getAttribute("aria-expanded")) !== "true");
  await starredHead.click();
  await page.locator("#web-sec-starred .web-sec-label").first().waitFor({ timeout: 10000 });
  const starredRows = await page.locator("#web-sec-starred .web-sec-label").allInnerTexts();
  check("Starred lists the three starred notes", JSON.stringify(starredRows) === JSON.stringify(["Remote work", "Q1 pricing guide", "Get a laptop"]), starredRows.join(" | "));
  const star = page.locator(".web-topbar .web-star");
  check("the star after the path is on", (await star.getAttribute("aria-pressed")) === "true");
  const share = page.locator(".web-share-btn");
  await page.waitForFunction(() => document.querySelector(".web-share-btn span")?.textContent !== "Share", null, { timeout: 15000 });
  const label = (await share.innerText()).trim();
  check("the share button carries the access summary", label === "Everyone in the workspace", label);
  const faces = await page.locator(".web-share-faces .web-share-face").allInnerTexts();
  check("three avatars, owner and the person shared by name first", JSON.stringify(faces) === JSON.stringify(["PN", "AO", "DO"]), faces.join(","));
  check("…then +N", (await page.locator(".web-share-more").innerText()) === "+12");

  await share.click();
  const pop = page.locator(".web-share");
  await pop.waitFor();
  check("the popover is portalled to <body>", await page.evaluate(() => document.querySelector(".web-share-layer")?.parentElement === document.body));
  check(
    "the managed notice names the space and its department",
    (await pop.locator(".web-share-notice").innerText()).replace(/\s+/g, " ").trim() === "In HR, a managed space. Only HR can be added, and it can't be published.",
  );
  check("the field only offers HR", (await pop.locator(".web-share-add input").getAttribute("placeholder")) === "Add someone from HR…");
  check("the count heading", (await pop.locator(".web-share-count").innerText()).toLowerCase() === "15 people can open this");
  const titles = await pop.locator(".web-share-row .web-share-name").allInnerTexts();
  check(
    "rows: everyone, the group, the department, the owner, admins, the person by name",
    JSON.stringify(titles) === JSON.stringify(["Everyone in the workspace", "HR", "People", "Priya Nair", "Demo Owner (you)", "Marcus Reed", "Amara Okafor"]),
    titles.join(" | "),
  );
  const subs = await pop.locator(".web-share-row .web-share-sub").allInnerTexts();
  check("the group is from the folder", subs[1] === "Group · 4 people · from the folder HR", subs[1]);
  check("the department is from the folder", subs[2] === "Department · 3 people · from the folder HR", subs[2]);
  check("the owner row", subs[3] === "Owner of this note", subs[3]);
  check("the vault owner row", subs[4] === "Workspace owner", subs[4]);
  check("the person shared by name", subs[6] === "Shared by Priya Nair · edit via another grant", subs[6]);
  check("the vault posture is not changed from a note", (await pop.locator(".web-share-row").nth(0).locator("select").count()) === 0);
  check("an owner may change the department's row", (await pop.locator(".web-share-row").nth(2).locator("select").inputValue()) === "edit");
  check("the footer says publishing is off", await pop.getByText("Publish to web is off for managed spaces").isVisible());
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "share-managed-1280.png") });

  // A folder's row speaks for every note in it: Remove asks first, and a "no" writes nothing.
  const deptRow = pop.locator(".web-share-row").nth(2);
  const deptShare = await one(
    `SELECT s.id FROM shares s JOIN folders f ON f.id = s.resource_id
      WHERE s.resource_type = 'folder' AND f.name = 'HR' AND f.parent_id IS NULL AND f.vault_id = $2 AND s.principal_type = 'group'
        AND s.principal_id = (SELECT id FROM groups WHERE org_id = $1 AND name = 'People' AND deleted_at IS NULL)`,
    [org.id, vault.id],
  );
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await deptRow.locator("select").selectOption("remove");
  await page.waitForFunction(() => document.querySelectorAll(".web-share-row")[2]?.querySelector("select")?.value === "edit", null, { timeout: 10000 });
  check("removing a folder's row asks first", /every note in the folder HR/.test(asked), asked);
  check("…and a no keeps the folder's grant", !!deptShare && !!(await one(`SELECT 1 AS x FROM shares WHERE id = $1`, [deptShare.id])));

  // Add someone from HR, change them, remove them.
  await pop.locator(".web-share-add input").fill("diego");
  const options = await pop.locator(".web-share-options li .web-share-name").allInnerTexts();
  check("the field finds HR's members only", JSON.stringify(options) === JSON.stringify(["Diego Santos"]), options.join(","));
  await pop.locator(".web-share-add input").fill("zoe");
  check("…and not someone outside HR", (await pop.locator(".web-share-options li").count()) === 0);
  await pop.locator(".web-share-add input").fill("diego");
  await pop.locator(".web-share-options li").first().click();
  const diegoRow = pop.locator(".web-share-row", { hasText: "Diego Santos" });
  await diegoRow.waitFor({ timeout: 10000 });
  const stored = async () =>
    one(
      `SELECT s.id, s.permission FROM shares s JOIN "user" u ON u.id = s.principal_id
        WHERE s.resource_type = 'file' AND s.resource_id = $1 AND u.email = 'diego@testorg.demo'`,
      [remote],
    );
  check("adding writes a view share the server stores", (await stored())?.permission === "view");
  check("…shared by the caller", (await diegoRow.locator(".web-share-sub").innerText()).startsWith("Shared by Demo Owner"));
  await diegoRow.locator("select").selectOption("edit");
  await page.waitForFunction(() => [...document.querySelectorAll(".web-share-row")].some((r) => r.textContent.includes("Diego") && r.querySelector("select")?.value === "edit"));
  check("Can edit reaches the server", (await stored())?.permission === "edit");
  await diegoRow.locator("select").selectOption("remove");
  await diegoRow.waitFor({ state: "detached", timeout: 10000 });
  check("Remove deletes the share", (await stored()) === undefined);

  // Publish: off in a managed space, no button.
  await pop.getByRole("tab", { name: "Publish" }).click();
  check("Publish of a managed note says why", await pop.getByText("Publish to web is off for managed spaces. This note is in HR.").isVisible());
  check("…and has no publish button", (await pop.getByRole("button", { name: "Publish to web" }).count()) === 0);
  await page.screenshot({ path: join(SHOTS, "share-managed-publish-1280.png") });
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached" });

  // ── Stars ─────────────────────────────────────────────────────────────────
  await star.click();
  await page.waitForFunction(() => document.querySelector(".web-topbar .web-star")?.getAttribute("aria-pressed") === "false");
  check("unstarring removes the pin on the server", !(await pins()).some((p) => p.id === remote));
  check("…and the row from Starred", !(await page.locator("#web-sec-starred .web-sec-label").allInnerTexts()).includes("Remote work"));
  // Another tab pins a folder meanwhile; starring again must keep it.
  const fresh = await one(`SELECT prefs FROM sidebar_prefs WHERE org_id = $1 AND user_id = $2`, [org.id, owner.id]);
  fresh.prefs.pinned.push({ kind: "folder", id: "another-tab" });
  await db.query(`UPDATE sidebar_prefs SET prefs = $3 WHERE org_id = $1 AND user_id = $2`, [org.id, owner.id, JSON.stringify(fresh.prefs)]);
  await star.click();
  await page.waitForFunction(() => document.querySelector(".web-topbar .web-star")?.getAttribute("aria-pressed") === "true");
  const after = await pins();
  check("starring adds the pin back", after.some((p) => p.kind === "note" && p.id === remote));
  check("…keeping the other tab's pin", after.some((p) => p.id === "another-tab"));

  // ── A note outside a managed space: Publish ─────────────────────────────────
  await page.goto(noteUrl(pricing), { waitUntil: "load" });
  await page.locator(".web-crumb").getByText("Q1 pricing guide").waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".web-share-btn span")?.textContent !== "Share", null, { timeout: 15000 });
  await share.click();
  await pop.waitFor();
  check("no managed notice outside a managed space", (await pop.locator(".web-share-notice").count()) === 0);
  check("…and the field offers anyone", (await pop.locator(".web-share-add input").getAttribute("placeholder")) === "Add someone…");
  await pop.getByRole("tab", { name: "Publish" }).click();
  await pop.getByRole("button", { name: "Publish to web" }).click();
  await pop.locator(".web-share-link").waitFor({ timeout: 10000 });
  const link = await one(`SELECT token FROM public_links WHERE doc_id = $1`, [pricing]);
  check("Publish to web mints the server's link", !!link && (await pop.locator(".web-share-link").inputValue()).endsWith(`/p/${link.token}`));
  await maskLinks(page);
  check("the screenshot's link is masked", (await pop.locator(".web-share-link").inputValue()).endsWith("/p/••••••••"));
  await page.screenshot({ path: join(SHOTS, "share-publish-1280.png") });
  await pop.getByRole("button", { name: "Stop publishing" }).click();
  await pop.getByRole("button", { name: "Publish to web" }).waitFor({ timeout: 10000 });
  check("Stop publishing revokes it", !(await one(`SELECT 1 AS x FROM public_links WHERE doc_id = $1`, [pricing])));
  await page.keyboard.press("Escape");

  // ── A My notes note: Private to the team ───────────────────────────────────
  const mine = await one(
    `SELECT n.id FROM notes n JOIN personal_spaces p ON p.folder_id = n.folder_id
      WHERE n.vault_id = $1 AND p.user_id = $2 AND n.deleted_at IS NULL ORDER BY n.rel_path LIMIT 1`,
    [vault.id, owner.id],
  );
  await page.goto(noteUrl(mine.id), { waitUntil: "load" });
  // The button is there, and its access read has landed (a missing button is not an answer).
  await page.waitForFunction(() => { const t = document.querySelector(".web-share-btn span")?.textContent; return !!t && t !== "Share"; }, null, { timeout: 20000 });
  const mineLabel = (await share.innerText()).trim();
  check("a My notes note is not shared with the vault", mineLabel === "Only you", mineLabel);
  await share.click();
  await pop.waitFor();
  const mineTitles = await pop.locator(".web-share-row .web-share-name").allInnerTexts();
  check("…its People tab draws no team row", !mineTitles.some((t) => t === "Everyone in the workspace"), mineTitles.join(" | "));
  check("…and says it is Private", await pop.locator(".web-share-private").isVisible());
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "share-private-1280.png") });
  await page.keyboard.press("Escape");

  // ── 390 px ────────────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(noteUrl(remote), { waitUntil: "load" });
  await page.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".web-share-btn span")?.textContent !== "Share", null, { timeout: 15000 });
  check("at 390 px the bar has no horizontal scroll", await noOverflow(page));
  await share.click();
  await pop.waitFor();
  await page.waitForTimeout(300);
  const box = await pop.boundingBox();
  check("…the popover is a bottom sheet", box && Math.abs(box.x) < 1 && Math.abs(box.x + box.width - 390) < 1 && Math.abs(box.y + box.height - 844) < 2, JSON.stringify(box));
  check("…with no horizontal scroll", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "share-managed-390.png") });
  await page.keyboard.press("Escape");
  await page.screenshot({ path: join(SHOTS, "note-bar-390.png") });

  // ── A plain member ─────────────────────────────────────────────────────────
  const memberCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light" });
  const mpage = await signIn(memberCtx, MEMBER);
  checkLayoutOnScreenshots(mpage, problems, "member ");
  let memberFeatures = null;
  mpage.on("response", (r) => {
    if (r.url().includes("/features/me") && r.ok()) void r.json().then((b) => (memberFeatures = b.enabled), () => {});
  });
  await mpage.goto(noteUrl(remote), { waitUntil: "load" });
  await mpage.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });
  await mpage.waitForResponse((r) => r.url().includes("/api/resolve-access"), { timeout: 15000 }).catch(() => null);
  await mpage.waitForTimeout(500);
  check("a plain member's button just says Share", (await mpage.locator(".web-share-btn").innerText()).trim() === "Share");
  check("…with no avatars", (await mpage.locator(".web-share-faces").count()) === 0);
  await mpage.locator(".web-share-btn").click();
  check("…and the popover explains who can see access", await mpage.getByText(/Only this note's owner, workspace owners and admins/).isVisible());
  check("…with no list of people", (await mpage.locator(".web-share-row").count()) === 0);
  const tabs = await mpage.locator(".web-share-tabs [role=tab]").allInnerTexts();
  check(
    "…and Publish shows only when public links are among their features",
    Array.isArray(memberFeatures) && JSON.stringify(tabs) === JSON.stringify(memberFeatures.includes("public_links") ? ["People", "Publish"] : ["People"]),
    `${tabs.join(",")} / ${JSON.stringify(memberFeatures)}`,
  );
  await mpage.screenshot({ path: join(SHOTS, "share-member-1280.png") });

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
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
