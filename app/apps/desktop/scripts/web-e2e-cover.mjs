// Browser run for page covers (picked option A, full-width banner; mockups and
// the parity list in docs/design/cover/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-cover.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`), whose showcase gives
//    seven notes a cover: presets and three original drawings uploaded as
//    `attachments/cover-<hash>.jpg`. Skip the seed with WEB_E2E_SKIP_SEED=1.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium:
//    - "Your first week" draws its image cover edge to edge across the note
//      column, 220 px tall, at its stored position; the noam_* keys never show
//      as properties;
//    - hover shows Change cover / Reposition / Remove; the picker's Gallery
//      has 8 colors, 6 gradients, 4 patterns and "Used in this workspace";
//    - choosing a preset, then an uploaded image, rewrites only the cover
//      lines of the page's frontmatter (read back from the server's export);
//    - Reposition: a drag then Save position writes noam_cover_y;
//    - Upload stores a new image as attachments/cover-<hash>.png and uses it;
//      a non-image and a private-address link are refused in plain words;
//    - Remove leaves no cover key; Add cover above the title adds one, and
//      Ctrl+Z (Yjs undo) takes it back off;
//    - a reader the owner locked to view sees the banner but no buttons, and
//      no Add cover on a page without one;
//    - the public link of a page with a preset cover draws that preset;
//    - at 390 px: one "Cover" button, a bottom sheet with Reposition and
//      Remove, no horizontal scroll; plus a dark-mode shot.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-cover).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4395).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_cover";
const PORT = Number(process.env.WEB_E2E_PORT || 4395);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-cover");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const READER = { email: "zoe@testorg.demo", password: "demopass1234" };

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

async function signIn(context, who) {
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // A refused link import answers 4xx on purpose; the page shows it in words.
    if (msg.type() === "error" && !/40[0-9]|422/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** The page's text as the server holds it (the owner's own Markdown export). */
async function serverText(page, docId) {
  return page.evaluate(async (id) => {
    const r = await fetch(`/api/notes/${encodeURIComponent(id)}/export?format=md`, { credentials: "include" });
    return r.ok ? r.text() : `status ${r.status}`;
  }, docId);
}
async function waitForText(page, docId, ok, what, ms = 15000) {
  const start = Date.now();
  let text = "";
  while (Date.now() - start < ms) {
    text = await serverText(page, docId);
    if (ok(text)) return text;
    await page.waitForTimeout(300);
  }
  check(what, false, text.slice(0, 300));
}
const frontmatter = (text) => (/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "").split("\n");
/** The demo's covered pages are verified, so they open locked (and the unlock holds for that page only):
 *  unlock one the way a person does, through Edit and the confirm's "Edit page". */
async function unlockVerified(p, name) {
  const editBtn = p.getByRole("button", { name: "Edit", exact: true });
  await editBtn.waitFor({ timeout: 20000 });
  check(`"${name}" is verified: it opens read-only, with Edit in the top bar`, (await p.locator(".cm-content[contenteditable='true']").count()) === 0);
  await editBtn.click();
  await p.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
  await p.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
  await p.locator(".cm-content[contenteditable='true']").waitFor({ timeout: 10000 });
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const reader = await one(`SELECT id FROM "user" WHERE email = $1`, [READER.email]);
  const noteId = async (path) => (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, path])).id;
  const week = await noteId("HR/Onboarding/Your first week.md");
  const hours = await noteId("HR/Policies/Working hours.md");
  const pricing = await noteId("Sales/Playbook/Q1 pricing guide.md");
  const website = await noteId("Engineering/Projects/Website redesign.md");
  const seededCovers = await db.query(`SELECT rel_path FROM blobs WHERE vault_id = $1 AND rel_path LIKE 'attachments/cover-%'`, [vault.id]);
  check("seed: the three cover images are in the vault", seededCovers.rowCount >= 3);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const noteUrl = (id) => `${ORIGIN}/v/demo-vault/n/${id}`;
  const banner = page.locator(".web-cover");

  // ── An image cover, as seeded ───────────────────────────────────────────────
  await page.goto(noteUrl(week), { waitUntil: "load" });
  await page.locator(".web-cover img").waitFor({ timeout: 20000 });
  await unlockVerified(page, "Your first week");
  await page.waitForFunction(() => document.querySelector(".web-cover img")?.complete && document.querySelector(".web-cover img").naturalWidth > 0, null, { timeout: 15000 });
  const geo = await page.evaluate(() => {
    const note = document.querySelector(".web-note").getBoundingClientRect();
    const cover = document.querySelector(".web-cover").getBoundingClientRect();
    const bar = document.querySelector(".web-topbar")?.getBoundingClientRect();
    const title = document.querySelector(".web-note-title").getBoundingClientRect();
    const inner = document.querySelector(".web-note").clientWidth;
    return { note, inner, cover, barBottom: bar?.bottom ?? 0, titleTop: title.top, src: document.querySelector(".web-cover img").getAttribute("src"), pos: document.querySelector(".web-cover img").style.objectPosition };
  });
  check("the banner runs edge to edge across the note column", Math.abs(geo.cover.left - geo.note.left) < 1 && Math.abs(geo.cover.width - geo.inner) < 1, JSON.stringify([geo.cover.left, geo.note.left, geo.cover.width, geo.inner]));
  check("…220 px tall", Math.round(geo.cover.height) === 220, String(geo.cover.height));
  check("…right under the top bar", Math.abs(geo.cover.top - geo.barBottom) <= 1, `${geo.cover.top} vs ${geo.barBottom}`);
  check("…with the title below it", geo.titleTop > geo.cover.bottom);
  check("…loading the vault's own blob", /^\/api\/blobs\//.test(geo.src), geo.src);
  check("…at its stored position (noam_cover_y: 60)", geo.pos === "50% 60%", geo.pos);
  // Keys and values of the Properties row, inputs included.
  const props = await page.locator(".prop-panel").first().evaluate((el) =>
    [el.innerText, ...[...el.querySelectorAll("input, textarea")].map((i) => i.value), ...[...el.querySelectorAll("[title]")].map((t) => t.title)].join(" "),
  );
  check("the noam_* keys never show as properties", !/noam_/.test(props) && /Priya/.test(props), JSON.stringify(props.slice(0, 300)));
  await banner.hover();
  await page.waitForTimeout(250);
  const buttons = await page.locator(".web-cover-actions button").allInnerTexts();
  check("hover shows Change cover, Reposition, Remove", JSON.stringify(buttons.map((b) => b.trim())) === JSON.stringify(["Change cover", "Reposition", "Remove"]), buttons.join(","));
  await page.screenshot({ path: join(SHOTS, "cover-image-1280.png") });

  // ── The picker ───────────────────────────────────────────────────────────
  await page.getByRole("button", { name: "Change cover" }).click();
  const picker = page.locator(".web-cover-picker");
  await picker.waitFor();
  check("the picker is portalled to <body>", await page.evaluate(() => document.querySelector(".web-cover-layer")?.parentElement === document.body));
  await picker.getByText("Used in this workspace").waitFor({ timeout: 10000 });
  const groups = await picker.locator(".web-cover-group").evaluateAll((els) => els.map((g) => [g.querySelector("h3").textContent, g.querySelectorAll("button").length]));
  check(
    `Gallery: 8 colors, 6 gradients, 4 patterns, then the vault's covers (at most 4 of its ${seededCovers.rowCount})`,
    JSON.stringify(groups) === JSON.stringify([["Colors", 8], ["Gradients", 6], ["Patterns", 4], ["Used in this workspace", Math.min(seededCovers.rowCount, 4)]]),
    JSON.stringify(groups),
  );
  check("the current cover is marked", (await picker.locator(".web-cover-group").nth(3).locator('[aria-pressed="true"]').count()) === 1);
  check("the footer says where it is saved", /noam_cover: attachments\/cover-[0-9a-f]+\.jpg/.test(await picker.locator(".web-cover-foot").innerText()));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "cover-gallery-1280.png") });

  const before = await serverText(page, week);
  await picker.getByRole("button", { name: "Sand" }).click();
  await page.waitForFunction(() => document.querySelector(".web-cover")?.dataset.kind === "preset");
  const sand = await waitForText(page, week, (t) => t.includes('noam_cover: "preset:sand"'), "choosing Sand reaches the server");
  check("…dropping the old position", !sand.includes("noam_cover_y"));
  // The export adds its stamp under the frontmatter, so compare the frontmatter and the body's own text.
  const otherLines = (t) => frontmatter(t).filter((l) => !/^noam_cover(_y)?:/.test(l));
  check("…and leaving every other property line alone", JSON.stringify(otherLines(sand)) === JSON.stringify(otherLines(before)), JSON.stringify([otherLines(sand), otherLines(before)]));
  check("…and the body", sand.includes("Welcome aboard. Day one is laptop setup"));
  check("the banner draws the preset", /gradient/.test(await banner.evaluate((el) => el.style.background)));

  const firstRecent = picker.locator(".web-cover-group").nth(3).locator("button").first();
  await firstRecent.click();
  await page.locator(".web-cover img").waitFor();
  await waitForText(page, week, (t) => /noam_cover: attachments\/cover-[0-9a-f]+\.jpg/.test(t), "choosing a vault cover writes its path");
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "detached" });

  // ── Reposition ───────────────────────────────────────────────────────────
  await banner.hover();
  await page.getByRole("button", { name: "Reposition" }).click();
  check("Reposition says what to do", await page.getByText("Drag the image to reposition").isVisible());
  const box = await banner.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 140, { steps: 6 });
  await page.mouse.up();
  const dragged = await page.locator(".web-cover img").evaluate((el) => el.style.objectPosition);
  check("dragging down moves the image (more of the top shows)", /^50% (\d+)%$/.test(dragged) && Number(dragged.split(" ")[1].slice(0, -1)) < 50, dragged);
  await page.screenshot({ path: join(SHOTS, "cover-reposition-1280.png") });
  await page.getByRole("button", { name: "Save position" }).click();
  const moved = await waitForText(page, week, (t) => /noam_cover_y: \d+/.test(t), "Save position writes noam_cover_y");
  check("…the position the drag showed", moved.includes(`noam_cover_y: ${dragged.split(" ")[1].slice(0, -1)}`));
  // Keyboard: a click on the image focuses it, the arrows move it, and Enter on
  // Cancel cancels (it must not reach the frame's Enter = save).
  await banner.hover();
  await page.getByRole("button", { name: "Reposition" }).click();
  await page.mouse.move(box.x + box.width / 2, box.y + 60);
  await page.mouse.down();
  await page.mouse.up();
  check("a click on the image while repositioning focuses it", await banner.evaluate((el) => document.activeElement === el));
  const keyFrom = await page.locator(".web-cover img").evaluate((el) => el.style.objectPosition);
  // The drag left it near the top (0%), so move it the other way.
  await page.keyboard.press("ArrowUp");
  const keyTo = await page.locator(".web-cover img").evaluate((el) => el.style.objectPosition);
  check("…and the arrow keys move it", keyFrom !== keyTo, `${keyFrom} -> ${keyTo}`);
  await page.getByRole("button", { name: "Cancel" }).focus();
  await page.keyboard.press("Enter");
  await page.getByText("Drag the image to reposition").waitFor({ state: "detached" });
  await page.waitForTimeout(700);
  check("Enter on Cancel cancels: the saved position is unchanged", (await serverText(page, week)).includes(`noam_cover_y: ${dragged.split(" ")[1].slice(0, -1)}`));

  // ── Upload and Link ─────────────────────────────────────────────────────────
  await banner.hover();
  await page.getByRole("button", { name: "Change cover" }).click();
  await picker.getByRole("tab", { name: "Upload" }).click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "cover-upload-1280.png") });
  await picker.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  check("a non-image is refused in plain words", (await picker.locator(".web-cover-error").innerText()) === "That file isn't a JPG, PNG, WebP or GIF image.");
  const png = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 600;
      c.height = 200;
      const g = c.getContext("2d");
      const grad = g.createLinearGradient(0, 0, 600, 200);
      grad.addColorStop(0, "#cfe3ea");
      grad.addColorStop(1, "#982f93");
      g.fillStyle = grad;
      g.fillRect(0, 0, 600, 200);
      return c.toDataURL("image/png").split(",")[1];
    }),
    "base64",
  );
  await picker.locator('input[type="file"]').setInputFiles({ name: "offsite.png", mimeType: "image/png", buffer: png });
  await picker.waitFor({ state: "detached", timeout: 15000 });
  const uploaded = await waitForText(page, week, (t) => /noam_cover: attachments\/cover-[0-9a-f]+\.png/.test(t), "an upload becomes the cover");
  const upPath = /noam_cover: (attachments\/cover-[0-9a-f]+\.png)/.exec(uploaded)[1];
  check("…stored in the vault under that name", !!(await one(`SELECT 1 AS x FROM blobs WHERE vault_id = $1 AND rel_path = $2`, [vault.id, upPath])));
  check("…and a new cover starts centred", !uploaded.includes("noam_cover_y"));
  await page.waitForFunction(() => document.querySelector(".web-cover img")?.naturalWidth === 600, null, { timeout: 15000 });

  await banner.hover();
  await page.getByRole("button", { name: "Change cover" }).click();
  await picker.getByRole("tab", { name: "Link" }).click();
  const linkInput = picker.getByLabel("Image link");
  await linkInput.fill("ftp://example.com/a.png");
  await picker.getByRole("button", { name: "Use image" }).click();
  check("a non-web link is refused before any request", (await picker.locator(".web-cover-error").innerText()) === "Use a link that starts with https://.");
  await linkInput.fill("http://127.0.0.1/private.png");
  await picker.getByRole("button", { name: "Use image" }).click();
  await picker.locator(".web-cover-error", { hasText: "couldn't use that link" }).waitFor({ timeout: 15000 });
  check("a link the server won't fetch is refused in plain words, cover unchanged", (await serverText(page, week)).includes(upPath));
  await page.screenshot({ path: join(SHOTS, "cover-link-refused-1280.png") });
  await page.keyboard.press("Escape");

  // ── Remove, Add cover, undo ────────────────────────────────────────────────
  await banner.hover();
  await page.locator(".web-cover-actions").getByRole("button", { name: "Remove" }).click();
  await banner.waitFor({ state: "detached" });
  const removed = await waitForText(page, week, (t) => !t.includes("noam_cover"), "Remove leaves no cover key");
  check("…and keeps the other properties", /type: doc/.test(removed) && /owner: /.test(removed));
  await page.locator(".web-note-head").hover();
  await page.waitForTimeout(250);
  check("a page without a cover offers Add cover above the title", await page.getByRole("button", { name: "Add cover" }).isVisible());
  await page.screenshot({ path: join(SHOTS, "cover-empty-1280.png") });
  await page.getByRole("button", { name: "Add cover" }).click();
  await picker.waitFor();
  check("Add cover opens the gallery", (await picker.getByRole("tab", { name: "Gallery" }).getAttribute("aria-selected")) === "true");
  await picker.getByRole("button", { name: "Sea" }).click();
  await banner.waitFor();
  await waitForText(page, week, (t) => t.includes('noam_cover: "preset:sea"'), "Add cover adds one");
  await page.keyboard.press("Escape");
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+z");
  await banner.waitFor({ state: "detached", timeout: 10000 });
  await waitForText(page, week, (t) => !t.includes("noam_cover"), "Ctrl+Z takes a cover change back (Yjs undo)");
  await page.waitForTimeout(300);
  check("…and the Add cover window does not reopen by itself", (await picker.count()) === 0);

  // ── A preset on the public page ───────────────────────────────────────────────
  const minted = await page.evaluate(async (id) => {
    const r = await fetch(`/api/notes/${encodeURIComponent(id)}/public-link`, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}" });
    return r.ok ? r.json() : { status: r.status };
  }, pricing);
  const link = await one(`SELECT token FROM public_links WHERE doc_id = $1`, [pricing]);
  check("a public link for the dots page", !!link, JSON.stringify(minted));
  const html = await (await fetch(`${ORIGIN}/p/${link.token}`)).text();
  check("the public page draws the same preset", /class="note-cover note-cover-dots"/.test(html));

  // ── Dark mode ────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(noteUrl(website), { waitUntil: "load" });
  await page.locator(".web-cover img").waitFor({ timeout: 20000 });
  await unlockVerified(page, "Website redesign");
  await banner.hover();
  await page.getByRole("button", { name: "Change cover" }).click();
  await picker.waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "cover-gallery-dark-1280.png") });
  await page.keyboard.press("Escape");
  await page.emulateMedia({ colorScheme: "light" });

  // ── 390 px ────────────────────────────────────────────────────────────────
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true });
  const phone = await signIn(phoneCtx, OWNER);
  checkLayoutOnScreenshots(phone, problems, "phone ");
  await phone.goto(noteUrl(website), { waitUntil: "load" });
  await phone.locator(".web-cover img").waitFor({ timeout: 20000 });
  await unlockVerified(phone, "Website redesign");
  await phone.waitForTimeout(600);
  const pgeo = await phone.evaluate(() => [document.querySelector(".web-cover").getBoundingClientRect().width, document.querySelector(".web-note").getBoundingClientRect().width]);
  check("at 390 px the banner spans the screen", Math.abs(pgeo[0] - pgeo[1]) < 1, JSON.stringify(pgeo));
  const phoneButtons = await phone.locator(".web-cover-actions button").allInnerTexts();
  check("…with one Cover button", JSON.stringify(phoneButtons.map((b) => b.trim())) === JSON.stringify(["Cover"]), phoneButtons.join(","));
  check("…and no horizontal scroll", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "cover-390.png") });
  await phone.getByRole("button", { name: "Cover", exact: true }).click();
  const sheet = phone.locator(".web-cover-picker");
  await sheet.waitFor();
  await phone.waitForTimeout(300);
  const sbox = await sheet.boundingBox();
  check("…the picker is a bottom sheet", sbox && Math.abs(sbox.x) < 1 && Math.abs(sbox.width - 390) < 1 && Math.abs(sbox.y + sbox.height - 844) < 2, JSON.stringify(sbox));
  check("…with Reposition and Remove cover", (await sheet.getByRole("button", { name: "Reposition" }).isVisible()) && (await sheet.getByRole("button", { name: "Remove cover" }).isVisible()));
  check("…and no horizontal scroll", await noOverflow(phone));
  await phone.screenshot({ path: join(SHOTS, "cover-sheet-390.png") });
  await sheet.getByRole("button", { name: "Reposition" }).click();
  await sheet.waitFor({ state: "detached" });
  check("Reposition from the sheet starts a drag on the banner", await phone.getByRole("button", { name: "Save position" }).isVisible());
  await phone.getByRole("button", { name: "Cancel" }).click();

  // ── A reader locked to view ──────────────────────────────────────────────────
  const lock = await page.evaluate(
    async ({ id, user }) => {
      const r = await fetch("/api/shares", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resourceType: "file", resourceId: id, principalType: "user", principalId: user, permission: "locked" }),
      });
      return r.status;
    },
    { id: website, user: reader.id },
  );
  check("the owner locks the image page for a reader", lock === 200 || lock === 201, String(lock));
  const readerCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light" });
  const rpage = await signIn(readerCtx, READER);
  checkLayoutOnScreenshots(rpage, problems, "reader ");
  await rpage.goto(noteUrl(website), { waitUntil: "load" });
  await rpage.locator(".web-cover img").waitFor({ timeout: 20000 });
  await rpage.waitForFunction(() => document.querySelector(".web-note")?.dataset.readonly === "true", null, { timeout: 15000 });
  await rpage.locator(".web-cover").hover();
  await rpage.waitForTimeout(250);
  check("a reader sees the banner but no cover buttons", (await rpage.locator(".web-cover-actions").count()) === 0);
  await rpage.screenshot({ path: join(SHOTS, "cover-reader-1280.png") });
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES (gen_random_uuid()::text, $1, 'file', $2, 'user', $3, 'locked')`,
    [org.id, hours, reader.id],
  );
  await rpage.goto(noteUrl(hours), { waitUntil: "load" });
  await rpage.waitForFunction(() => document.querySelector(".web-note")?.dataset.readonly === "true", null, { timeout: 20000 });
  await rpage.locator(".web-note-head").hover();
  check("…and no Add cover on a page without one", (await rpage.getByRole("button", { name: "Add cover" }).count()) === 0);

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
