// Browser run for "Your helper" (picked option A, the Personalize window, plus
// option B, the Your helper page; mockups + parity list in
// docs/design/ask-helper/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-helper.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`). Skip the seed with
//    WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model
//    key, so the browser answers the two Ask routes itself; `GET/PUT
//    /api/me/helper` are the real server's.
// 3. As the demo owner on HR "Remote work":
//    - hovering the mascot in the Ask card shows a "Personalize" chip, which
//      opens the window (portalled, the card closes);
//    - ‹ › flip the accessory on the live preview (and the tiles follow);
//      colour, name and tone change the draft only;
//    - Esc with changes asks first, and Discard saves nothing; Esc with no
//      changes just closes; a click outside asks too;
//    - Done saves with ONE PUT and closes; the floating mascot, its bubble and
//      the card's greeting and box show the new name, colour and accessory at
//      once, and again after a reload;
//    - "Your own": typed text, then "Use a page instead…" picks a page, and
//      both are saved;
//    - the Ask request goes out unchanged in shape (no helper fields: the
//      server reads the prefs itself);
//    - the Your helper page (Your settings › Your helper) edits the same
//      prefs: a failed save shows the server's words and keeps the draft, a
//      Save lands on the mascot and in the window;
//    - before the saved copy loads, the page and the window show a loading
//      line and cannot save, then take the saved values (not the defaults);
//      a failed load (503) says so with Retry, Done/Save stay off and the row
//      is unchanged; Esc in the page picker closes the picker only;
//    - Reset puts the defaults back (saved with Done);
//    - the live preview moves; under reduced motion it holds still;
//    - dark mode; at 390 px the window is a bottom sheet with no sideways
//      scroll;
//    - strips: every accessory, every colour, and every colour on every theme
//      preset in light and dark; side-by-sides with the picked mockups.
// Every page screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Fails on any uncaught page error or console error.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-helper).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4430),
// WEB_E2E_MOCKUPS (the folder holding personalize-A.png / -A0.png / -B.png,
// for the side-by-sides; skipped when unset or missing).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_helper";
const PORT = Number(process.env.WEB_E2E_PORT || 4430);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-helper");
const MOCKUPS = process.env.WEB_E2E_MOCKUPS || "";
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MODEL = "claude-sonnet-5-5";
const PRESETS = ["serenity", "noam", "paper-ink", "sea", "terracotta", "moss", "minimal", "graphite", "black"];
const COLORS = ["theme", "violet", "sea", "terracotta", "moss", "sunny", "graphite"];
const ACCESSORIES = ["none", "beanie", "headphones", "glasses", "party", "sprout", "crown", "bow"];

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
    ASK_ANTHROPIC_API_KEY: "",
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

/** Failed saves this run provokes on purpose show up as console errors; they are expected. */
let expectedErrors = 0;
function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error" || /status of (403|503)/.test(msg.text())) return;
    if (expectedErrors > 0 && /status of 400/.test(msg.text())) {
      expectedErrors -= 1;
      return;
    }
    problems.push(`console.error(${label}): ${msg.text()}`);
  });
  checkLayoutOnScreenshots(page, problems, `${label} `);
  return page;
}

async function answerAskRoutes(page, asks) {
  await page.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: MODEL, allowed: true } }));
  await page.route("**/api/orgs/*/ask", async (route) => {
    const body = route.request().postDataJSON();
    asks.push(body);
    return route.fulfill({ json: { model: MODEL, answer: "Core hours are **11:00 to 15:00** in your own time zone.", citations: [] } });
  });
}

async function signIn(context, label) {
  const page = watch(await context.newPage(), label);
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** Every PUT /api/me/helper the page sends. */
function countPuts(page) {
  const puts = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && r.url().endsWith("/api/me/helper")) puts.push(r.postDataJSON());
  });
  return puts;
}

const storedPrefs = async (userId) => (await one(`SELECT prefs FROM user_helper_prefs WHERE user_id = $1`, [userId]))?.prefs ?? null;
const mascotOf = (loc) =>
  loc.locator("svg.ask-mascot").first().evaluate((el) => ({
    color: el.getAttribute("data-color"),
    accessory: el.getAttribute("data-accessory"),
    front: el.style.getPropertyValue("--mascot-front"),
    part: el.querySelector("[data-accessory-part]")?.getAttribute("data-accessory-part") ?? null,
  }));

/** One image from many: a labelled grid, drawn in a blank page and screenshotted. */
async function strip(browser, file, title, cells, columns) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 400 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  const html = `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:20px;font:13px system-ui,sans-serif;background:#fff;color:#2b2724}
    h1{font-size:16px;margin:0 0 12px} .g{display:grid;grid-template-columns:repeat(${columns},max-content);gap:10px 12px;align-items:start}
    figure{margin:0;display:flex;flex-direction:column;gap:4px;align-items:center} figcaption{font-size:11px;color:#6b665e;max-width:180px;text-align:center}
    img{display:block;border:1px solid #e4e1da;border-radius:8px}
    .row{grid-column:1/-1;font-weight:600;margin-top:6px}
  </style><h1>${title}</h1><div class="g">${cells
    .map((c) =>
      c.row
        ? `<div class="row">${c.row}</div>`
        : `<figure><img src="data:image/png;base64,${c.png.toString("base64")}" width="${c.w ?? ""}"><figcaption>${c.label}</figcaption></figure>`,
    )
    .join("")}</div>`;
  await p.setContent(html, { waitUntil: "load" });
  await p.screenshot({ path: join(SHOTS, file), fullPage: true });
  await ctx.close();
}

async function sideBySide(browser, file, mockup, ours, caption) {
  if (!MOCKUPS || !existsSync(join(MOCKUPS, mockup))) {
    console.log(`SKIP  side-by-side ${file} (no mockups folder)`);
    return;
  }
  const a = readFileSync(join(MOCKUPS, mockup));
  const b = readFileSync(join(SHOTS, ours));
  await strip(browser, file, caption, [
    { png: a, label: `Picked mockup (${mockup})`, w: 900 },
    { png: b, label: `Built (${ours})`, w: 900 },
  ], 2);
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER.email]);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const remote = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, "HR/Policies/Remote work.md"])).id;
  const hours = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, "HR/Policies/Working hours.md"])).id;
  const noteUrl = `${ORIGIN}/v/demo-vault/n/${remote}`;
  check("the demo owner starts with no saved helper", (await storedPrefs(owner.id)) === null);

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, "owner");
  const asks = [];
  await answerAskRoutes(page, asks);
  const puts = countPuts(page);

  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".cm-content").waitFor({ timeout: 20000 });
  const pill = page.locator(".web-page-ask-pill");
  await pill.waitFor();
  check("before personalizing: the default mascot, no accessory", JSON.stringify(await mascotOf(pill)) === JSON.stringify({ color: "theme", accessory: "none", front: "var(--text-primary)", part: null }), JSON.stringify(await mascotOf(pill)));

  // ── A0: the chip on the card's mascot ─────────────────────────────────────
  await pill.click();
  const card = page.locator(".web-page-ask-card");
  await card.waitFor();
  const chip = card.locator(".web-page-ask-personalize");
  await page.mouse.move(400, 400);
  await page.waitForTimeout(200);
  check("the Personalize chip is hidden until the mascot is hovered", Number(await chip.evaluate((el) => getComputedStyle(el).opacity)) === 0);
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await page.waitForTimeout(250);
  check("hovering the card's mascot shows the chip", Number(await chip.evaluate((el) => getComputedStyle(el).opacity)) === 1 && (await chip.innerText()).includes("Personalize"));
  await page.screenshot({ path: join(SHOTS, "01-hover-chip-1280.png") });
  await chip.click();
  const win = page.locator(".web-helper-window");
  await win.waitFor();
  check("the chip opens the window, portalled to <body>, and the card closes", (await win.evaluate((el) => el.closest(".web-helper-layer").parentElement === document.body)) && (await card.count()) === 0);
  check("…a modal dialog named Personalize your helper", (await win.getAttribute("role")) === "dialog" && (await win.getAttribute("aria-modal")) === "true" && (await win.locator("h2").innerText()) === "Personalize your helper");
  check(
    "…with the name, 7 colours, 8 accessories, 4 tones and the footer line",
    (await win.getByRole("textbox", { name: "Name" }).inputValue()) === "Peekaboo" &&
      (await win.locator(".web-helper-swatch").count()) === 7 &&
      (await win.locator(".web-helper-tile").count()) === 8 &&
      (await win.locator(".web-helper-tone").count()) === 4 &&
      (await win.locator(".web-helper-foot p").innerText()) === "Only changes how it looks and talks. It still answers only from pages you can read.",
  );
  check(
    "…the colours and tones read in the mockup's order",
    (await win.locator(".web-helper-swatch").allInnerTexts()).join("|") === "Match my theme|Noam violet|Sea|Terracotta|Moss|Sunny|Graphite" &&
      (await win.locator(".web-helper-tone strong").allInnerTexts()).join("|") === "Friendly|To the point|Analyst|Your own",
  );
  await page.mouse.move(10, 10);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "02-window-default-1280.png") });

  // The preview is alive: a pointer nearby makes its eyes follow.
  const preview = win.locator(".web-helper-preview-stage svg.ask-mascot");
  const poseOf = () => preview.evaluate((el) => el.innerHTML);
  const before = await poseOf();
  const pb = await preview.boundingBox();
  let moved = false;
  for (let i = 0; i < 20 && !moved; i++) {
    await page.mouse.move(pb.x + (i % 2 ? -60 : pb.width + 60), pb.y + (i % 3) * 40);
    await page.waitForTimeout(250);
    moved = (await poseOf()) !== before;
  }
  check("the live preview moves (its eyes follow the pointer)", moved);

  // ── ‹ › flip accessories ──────────────────────────────────────────────────
  const next = win.getByRole("button", { name: "Next accessory" });
  const prev = win.getByRole("button", { name: "Previous accessory" });
  await next.click();
  check("› puts on the next accessory (Beanie)", (await mascotOf(win.locator(".web-helper-preview-stage"))).part === "beanie");
  check("…and its tile is picked", (await win.locator(".web-helper-tile.is-on").getAttribute("data-accessory")) === "beanie");
  await prev.click();
  await prev.click();
  check("‹ wraps round to the last one (Bow)", (await mascotOf(win.locator(".web-helper-preview-stage"))).part === "bow");
  await next.click();
  await next.click();
  await next.click();
  check("› › › lands on Headphones", (await mascotOf(win.locator(".web-helper-preview-stage"))).accessory === "headphones");
  await win.locator('.web-helper-swatch[data-color="violet"]').click();
  check("a colour paints the preview at once", (await mascotOf(win.locator(".web-helper-preview-stage"))).front === "#6558f5");
  const nameBox = win.getByRole("textbox", { name: "Name" });
  await nameBox.fill("  Biscuit ");
  await win.locator('.web-helper-tone[data-tone="brief"]').click();
  check("nothing is saved while editing", puts.length === 0 && (await storedPrefs(owner.id)) === null);
  await page.mouse.move(10, 10);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "03-window-customized-1280.png") });

  // ── Esc / outside click: no save; asks first when there are changes ──────
  await page.keyboard.press("Escape");
  const confirm = win.locator(".web-helper-foot.is-confirm");
  await confirm.waitFor();
  check("Esc with changes asks first", (await confirm.innerText()).includes("Discard your changes?"));
  await confirm.getByRole("button", { name: "Keep editing" }).click();
  check("Keep editing keeps the draft", (await nameBox.inputValue()) === "  Biscuit " && (await win.count()) === 1);
  await page.mouse.click(30, 30);
  await confirm.waitFor();
  check("a click outside with changes asks too", (await win.count()) === 1);
  await confirm.getByRole("button", { name: "Discard" }).click();
  await win.waitFor({ state: "detached" });
  check("Discard closes without saving", puts.length === 0 && (await storedPrefs(owner.id)) === null && (await mascotOf(pill)).color === "theme");
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  check("reopened, the window shows what is saved (the defaults)", (await nameBox.inputValue()) === "Peekaboo" && (await mascotOf(win.locator(".web-helper-preview-stage"))).color === "theme");
  await page.keyboard.press("Escape");
  await win.waitFor({ state: "detached" });
  check("Esc with no changes just closes", puts.length === 0);

  // ── Done: ONE PUT, the mascot everywhere at once, and after a reload ─────
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  await win.locator('.web-helper-tile[data-accessory="headphones"]').click();
  await win.locator('.web-helper-swatch[data-color="violet"]').click();
  await nameBox.fill("  Biscuit ");
  await win.locator('.web-helper-tone[data-tone="brief"]').click();
  await win.getByRole("button", { name: "Done" }).click();
  await win.waitFor({ state: "detached" });
  check("Done saves with ONE PUT of the whole draft, and closes", puts.length === 1 && JSON.stringify(Object.keys(puts[0]).sort()) === JSON.stringify(["accessory", "color", "customInstructions", "instructionsDocId", "name", "tone"]), JSON.stringify(puts));
  const saved1 = await storedPrefs(owner.id);
  check("…stored per user, the name trimmed", saved1.name === "Biscuit" && saved1.color === "violet" && saved1.accessory === "headphones" && saved1.tone === "brief", JSON.stringify(saved1));
  check("the floating mascot wears it at once", JSON.stringify(await mascotOf(pill)) === JSON.stringify({ color: "violet", accessory: "headphones", front: "#6558f5", part: "headphones" }), JSON.stringify(await mascotOf(pill)));
  await pill.hover();
  await page.waitForTimeout(250);
  check("the bubble names it", (await page.locator(".web-page-ask-bubble").textContent()) === `Ask Biscuit anything${process.platform === "darwin" ? "⌘J" : "Ctrl J"}`);
  await page.screenshot({ path: join(SHOTS, "04-saved-pill-1280.png") });
  await pill.click();
  await card.waitFor();
  check(
    "the card greets and asks by the new name",
    (await card.locator(".web-page-ask-greet").innerText()) === "Hi, I'm Biscuit. What can I help with on this page?" &&
      (await card.locator("textarea").getAttribute("placeholder")) === "Ask Biscuit anything…",
  );
  // The Ask goes out exactly as before: the server reads the prefs itself.
  await card.locator("textarea").fill("What are the core hours?");
  await page.keyboard.press("Enter");
  await card.locator(".web-ask-answer").waitFor({ timeout: 10000 });
  const keys = Object.keys(asks[0] ?? {}).sort();
  check(
    "the Ask request is unchanged in shape (no name, colour, tone or style)",
    keys.every((k) => ["docId", "history", "question", "selection", "since", "vaultId"].includes(k)) && keys.includes("question") && asks[0].docId === remote,
    keys.join(","),
  );
  await card.getByRole("button", { name: "Start over" }).click();
  await page.reload({ waitUntil: "load" });
  await page.locator(".cm-content").waitFor({ timeout: 20000 });
  await pill.waitFor();
  check("after a reload the floating mascot keeps it", JSON.stringify(await mascotOf(pill)) === JSON.stringify({ color: "violet", accessory: "headphones", front: "#6558f5", part: "headphones" }));
  await pill.click();
  await card.waitFor();
  check("…and so does the greeting", (await card.locator(".web-page-ask-greet").innerText()) === "Hi, I'm Biscuit. What can I help with on this page?");
  await page.mouse.move(400, 400);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "05-card-named-1280.png") });

  // ── "Your own": typed text, then a page ───────────────────────────────────
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  check("reopened, the window shows the saved helper", (await nameBox.inputValue()) === "Biscuit" && (await win.locator(".web-helper-tone.is-on").getAttribute("data-tone")) === "brief");
  await win.locator('.web-helper-tone[data-tone="custom"]').click();
  const text = win.getByRole("textbox", { name: "Your own style" });
  await text.fill("Keep answers short. Use bullet points for steps.");
  check("the typed text counts up to 1000", (await win.locator(".web-helper-count").innerText()) === "48 / 1000");
  await page.mouse.move(10, 10);
  await page.screenshot({ path: join(SHOTS, "06-your-own-text-1280.png") });
  await win.getByRole("button", { name: "Use a page instead…" }).click();
  const find = win.getByRole("searchbox", { name: "Find a page" });
  await find.fill("Work");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check(
    "Esc in the page picker closes the picker, not the window (no discard question)",
    (await win.count()) === 1 &&
      (await win.locator("[data-helper-picker]").count()) === 0 &&
      (await win.locator(".web-helper-foot.is-confirm").count()) === 0 &&
      (await text.inputValue()) === "Keep answers short. Use bullet points for steps.",
  );
  await win.getByRole("button", { name: "Use a page instead…" }).click();
  await find.fill("Working");
  await win.locator(".web-helper-picker-row", { hasText: "Working hours" }).first().click();
  check("a picked page names itself", (await win.locator("[data-helper-page]").innerText()) === "Working hours");
  await page.screenshot({ path: join(SHOTS, "07-your-own-page-1280.png") });
  await win.getByRole("button", { name: "Done" }).click();
  await win.waitFor({ state: "detached" });
  const saved2 = await storedPrefs(owner.id);
  check("Your own saves the page, and keeps the typed text for later", saved2.tone === "custom" && saved2.instructionsDocId === hours && saved2.customInstructions === "Keep answers short. Use bullet points for steps.", JSON.stringify(saved2));

  // ── The Your helper page edits the same prefs ─────────────────────────────
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me`, { waitUntil: "load" });
  const row = page.locator(".web-side-nav-row", { hasText: "Your helper" });
  await row.waitFor();
  const rows = await page.locator(".web-side-nav .web-side-nav-row").allInnerTexts().catch(() => []);
  check("Your helper is the row after Profile and appearance", rows.findIndex((r) => r.includes("Your helper")) === rows.findIndex((r) => r.includes("Profile and appearance")) + 1, rows.join(" | "));
  await row.click();
  await page.waitForURL(/\/settings\/me\/helper$/);
  const pageView = page.locator(".web-helper-pageview");
  await pageView.waitFor();
  check("the page: title and subtitle", (await pageView.locator("h1").innerText()) === "Your helper" && (await pageView.locator(".web-features-lede").innerText()) === "Only you see these. They follow you to every workspace.");
  const pName = pageView.getByRole("textbox", { name: "Name" });
  check("…showing what the window saved", (await pName.inputValue()) === "Biscuit" && (await pageView.locator(".web-helper-tone.is-on").getAttribute("data-tone")) === "custom" && (await pageView.locator("[data-helper-page]").innerText()) === "Working hours");
  await page.screenshot({ path: join(SHOTS, "08-helper-page-saved-1280.png") });
  await pName.fill("Juniper");
  await pageView.locator('.web-helper-swatch[data-color="sea"]').click();
  await pageView.locator('.web-helper-tile[data-accessory="glasses"]').click();
  await pageView.locator('.web-helper-tone[data-tone="friendly"]').click();
  check("…changes wait for Save", (await pageView.locator(".web-helper-save .web-me-status").innerText()) === "You have unsaved changes." && (await storedPrefs(owner.id)).name === "Biscuit");
  await page.mouse.move(10, 10);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "09-helper-page-1280.png") });
  // A refused save shows the server's words and keeps the draft.
  await page.route("**/api/me/helper", (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 400, json: { error: "color must be one of theme, violet, sea", code: "invalid_color" } })
      : route.fallback(),
  );
  expectedErrors += 1;
  await pageView.getByRole("button", { name: "Save" }).click();
  await pageView.locator(".web-me-status.is-error").waitFor();
  check("a failed save shows the server's words", (await pageView.locator(".web-me-status.is-error").innerText()) === "color must be one of theme, violet, sea");
  check("…and keeps the draft", (await pName.inputValue()) === "Juniper" && (await storedPrefs(owner.id)).name === "Biscuit");
  await page.screenshot({ path: join(SHOTS, "10-helper-page-error-1280.png") });
  await page.unroute("**/api/me/helper");
  await pageView.getByRole("button", { name: "Save" }).click();
  await pageView.locator(".web-helper-save .web-me-status", { hasText: "Saved." }).waitFor();
  const saved3 = await storedPrefs(owner.id);
  check("Save stores it", saved3.name === "Juniper" && saved3.color === "sea" && saved3.accessory === "glasses" && saved3.tone === "friendly", JSON.stringify(saved3));
  await page.goto(noteUrl, { waitUntil: "load" });
  await pill.waitFor();
  check("the page's save shows on the floating mascot", JSON.stringify(await mascotOf(pill)) === JSON.stringify({ color: "sea", accessory: "glasses", front: "#0d747e", part: "glasses" }));
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  check("…and in the window", (await nameBox.inputValue()) === "Juniper" && (await win.locator(".web-helper-swatch.is-on").getAttribute("data-color")) === "sea");

  // ── Before the saved copy loads, nothing can overwrite it ─────────────────
  await page.keyboard.press("Escape");
  await win.waitFor({ state: "detached" });
  const putsBeforeLoad = puts.length;
  const juniper = JSON.stringify(await storedPrefs(owner.id));
  let releaseGet = () => {};
  const slowGet = async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await new Promise((r) => (releaseGet = r));
    return route.fallback();
  };
  // The page opened directly while the GET is still out.
  await page.route("**/api/me/helper", slowGet);
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me/helper`, { waitUntil: "load" });
  await pageView.waitFor();
  const loadNote = page.locator("[data-helper-load]");
  await loadNote.waitFor();
  check(
    "page, still loading: a quiet loading line and Save is off",
    (await loadNote.getAttribute("data-helper-load")) === "loading" &&
      (await loadNote.innerText()) === "Loading your helper…" &&
      (await pageView.getByRole("button", { name: "Save" }).isDisabled()),
  );
  await pageView.locator('.web-helper-swatch[data-color="moss"]').click();
  check("…even after a change", await pageView.getByRole("button", { name: "Save" }).isDisabled());
  await pageView.getByRole("button", { name: "Reset" }).click();
  await page.mouse.move(10, 10);
  await page.screenshot({ path: join(SHOTS, "22-helper-page-loading-1280.png") });
  releaseGet();
  await loadNote.waitFor({ state: "detached" });
  check(
    "…once it loads, the saved values appear, not the defaults, and nothing reads as changed",
    (await pName.inputValue()) === "Juniper" &&
      (await pageView.locator(".web-helper-swatch.is-on").getAttribute("data-color")) === "sea" &&
      (await pageView.locator(".web-helper-tile.is-on").getAttribute("data-accessory")) === "glasses" &&
      (await pageView.getByRole("button", { name: "Save" }).isDisabled()) &&
      (await pageView.locator(".web-helper-save .web-me-status").innerText()) === "",
  );
  // The window opened while the GET is still out.
  await page.goto(noteUrl, { waitUntil: "load" });
  await pill.waitFor();
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  check(
    "window, still loading: the loading line and Done is off",
    (await win.locator("[data-helper-load]").getAttribute("data-helper-load")) === "loading" && (await win.getByRole("button", { name: "Done" }).isDisabled()),
  );
  releaseGet();
  await win.locator("[data-helper-load]").waitFor({ state: "detached" });
  check(
    "…once it loads, the window shows the saved helper and Esc just closes",
    (await nameBox.inputValue()) === "Juniper" && (await win.locator(".web-helper-swatch.is-on").getAttribute("data-color")) === "sea" && !(await win.getByRole("button", { name: "Done" }).isDisabled()),
  );
  await page.keyboard.press("Escape");
  await win.waitFor({ state: "detached" });
  await page.unroute("**/api/me/helper", slowGet);

  // A failed GET: the window and the page refuse to save, and Retry loads it.
  const failGet = (route) => (route.request().method() === "GET" ? route.fulfill({ status: 503, json: { error: "down" } }) : route.fallback());
  await page.route("**/api/me/helper", failGet);
  await page.goto(noteUrl, { waitUntil: "load" });
  await pill.waitFor();
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  const failNote = win.locator('[data-helper-load="failed"]');
  await failNote.waitFor();
  await win.locator('.web-helper-swatch[data-color="moss"]').click();
  check(
    "window, failed load: says so, offers Retry and Close, and Done is off",
    (await failNote.innerText()).includes("Couldn't load your helper's settings, so nothing can be saved yet.") &&
      (await failNote.getByRole("button", { name: "Retry" }).count()) === 1 &&
      (await failNote.getByRole("button", { name: "Close" }).count()) === 1 &&
      (await win.getByRole("button", { name: "Done" }).isDisabled()),
  );
  await page.mouse.move(10, 10);
  await page.screenshot({ path: join(SHOTS, "23-window-load-failed-1280.png") });
  await failNote.getByRole("button", { name: "Close" }).click();
  await win.waitFor({ state: "detached" });
  check("…nothing was sent and the saved row is unchanged", puts.length === putsBeforeLoad && JSON.stringify(await storedPrefs(owner.id)) === juniper);
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me/helper`, { waitUntil: "load" });
  await pageView.waitFor();
  const pageFail = pageView.locator('[data-helper-load="failed"]');
  await pageFail.waitFor();
  await pageView.locator('.web-helper-swatch[data-color="moss"]').click();
  check("page, failed load: Save is off even with a change", await pageView.getByRole("button", { name: "Save" }).isDisabled());
  await page.screenshot({ path: join(SHOTS, "24-helper-page-load-failed-1280.png") });
  await page.unroute("**/api/me/helper", failGet);
  await pageFail.getByRole("button", { name: "Retry" }).click();
  await pageFail.waitFor({ state: "detached" });
  check(
    "…Retry loads it: the saved values, with the colour picked meanwhile on top, and Save works again",
    (await pName.inputValue()) === "Juniper" &&
      (await pageView.locator(".web-helper-tile.is-on").getAttribute("data-accessory")) === "glasses" &&
      (await pageView.locator(".web-helper-swatch.is-on").getAttribute("data-color")) === "moss" &&
      !(await pageView.getByRole("button", { name: "Save" }).isDisabled()) &&
      (await pageView.locator(".web-helper-save .web-me-status").innerText()) === "You have unsaved changes.",
  );
  check("…and still nothing was sent", puts.length === putsBeforeLoad && JSON.stringify(await storedPrefs(owner.id)) === juniper);
  await page.goto(noteUrl, { waitUntil: "load" });
  await pill.waitFor();
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  check("…and the window reopens on the saved helper", (await nameBox.inputValue()) === "Juniper");

  // ── Reset: the defaults, saved with Done ─────────────────────────────────
  await win.getByRole("button", { name: "Reset" }).click();
  check(
    "Reset puts the defaults in the window",
    (await nameBox.inputValue()) === "Peekaboo" &&
      (await win.locator(".web-helper-swatch.is-on").getAttribute("data-color")) === "theme" &&
      (await win.locator(".web-helper-tile.is-on").getAttribute("data-accessory")) === "none" &&
      (await win.locator(".web-helper-tone.is-on").getAttribute("data-tone")) === "friendly",
  );
  check("…without saving yet", (await storedPrefs(owner.id)).name === "Juniper");
  await win.getByRole("button", { name: "Done" }).click();
  await win.waitFor({ state: "detached" });
  const saved4 = await storedPrefs(owner.id);
  check("Done after Reset saves the defaults", saved4.name === "Peekaboo" && saved4.color === "theme" && saved4.accessory === "none" && saved4.tone === "friendly" && saved4.instructionsDocId === null, JSON.stringify(saved4));
  check("the mascot is back to the default", (await mascotOf(pill)).color === "theme" && (await mascotOf(pill)).part === null);

  // ── Strips: accessories, colours, every colour on every preset ────────────
  // Drawn from the Your helper page's preview (unsaved draft clicks only).
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me/helper`, { waitUntil: "load" });
  await pageView.waitFor();
  const stage = pageView.locator(".web-helper-preview-box");
  const accCells = [];
  for (const a of ACCESSORIES) {
    await pageView.locator(`.web-helper-tile[data-accessory="${a}"]`).click();
    await page.waitForTimeout(80);
    accCells.push({ png: await stage.screenshot(), label: a === "none" ? "None" : await pageView.locator(`.web-helper-tile[data-accessory="${a}"] .web-helper-tile-label`).innerText() });
  }
  await strip(browser, "11-accessories-strip.png", "Accessories (on the default card, light)", accCells, 8);
  await pageView.locator('.web-helper-tile[data-accessory="headphones"]').click();
  const colCells = [];
  for (const c of COLORS) {
    await pageView.locator(`.web-helper-swatch[data-color="${c}"]`).click();
    await page.waitForTimeout(80);
    colCells.push({ png: await stage.screenshot(), label: await pageView.locator(`.web-helper-swatch[data-color="${c}"]`).innerText() });
  }
  await strip(browser, "12-colours-strip.png", "Card colours (Noam preset, light)", colCells, 7);
  const allCells = [];
  const colourMisses = [];
  for (const mode of ["light", "dark"]) {
    for (const preset of PRESETS) {
      await page.evaluate(([m, p]) => {
        document.documentElement.setAttribute("data-theme", m);
        document.documentElement.setAttribute("data-theme-preset", p);
        document.documentElement.removeAttribute("data-theme-accent");
      }, [mode, preset]);
      allCells.push({ row: `${preset} · ${mode}` });
      for (const c of COLORS) {
        await pageView.locator(`.web-helper-swatch[data-color="${c}"]`).click();
        await page.waitForTimeout(40);
        const vars = await mascotOf(pageView.locator(".web-helper-preview-stage"));
        if (c !== "theme") {
          const want = { violet: ["#6558f5", "#958bff"], sea: ["#0d747e", "#3fb0ba"], terracotta: ["#b3432a", "#e3805f"], moss: ["#2e5b3c", "#6fb684"], sunny: ["#a87309", "#e8ae3e"], graphite: ["#3d5a80", "#8fa7c9"] }[c][mode === "dark" ? 1 : 0];
          if (vars.front !== want) colourMisses.push(`${preset}/${mode}/${c}: front ${vars.front}, wanted ${want}`);
        }
        allCells.push({ png: await stage.screenshot({ scale: "css" }), label: c, w: 120 });
      }
    }
  }
  check("every colour sets its own front on every preset, in light and dark", colourMisses.length === 0, colourMisses.join(" | "));
  await strip(browser, "13-swatches-all-presets.png", "Every card colour on every theme preset, light then dark", allCells, 7);
  await page.reload({ waitUntil: "load" });

  // ── Dark mode ─────────────────────────────────────────────────────────────
  await page.evaluate(() => localStorage.setItem("cbk-theme", "dark"));
  await page.goto(noteUrl, { waitUntil: "load" });
  await pill.waitFor();
  await pill.click();
  await card.locator(".web-page-ask-me svg.ask-mascot").hover();
  await chip.click();
  await win.waitFor();
  await win.locator('.web-helper-swatch[data-color="violet"]').click();
  await win.locator('.web-helper-tile[data-accessory="crown"]').click();
  check("dark: a colour uses its dark tint", (await mascotOf(win.locator(".web-helper-preview-stage"))).front === "#958bff");
  const darkBg = await win.evaluate((el) => getComputedStyle(el).backgroundColor);
  check("dark: the window is drawn on the dark surface", darkBg !== "rgb(255, 255, 255)", darkBg);
  await page.mouse.move(10, 10);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, "14-dark-window-1280.png") });
  await page.keyboard.press("Escape");
  await win.locator(".web-helper-foot.is-confirm").getByRole("button", { name: "Discard" }).click();
  await win.waitFor({ state: "detached" });
  await page.goto(`${ORIGIN}/v/demo-vault/settings/me/helper`, { waitUntil: "load" });
  await pageView.waitFor();
  await page.screenshot({ path: join(SHOTS, "15-dark-helper-page-1280.png") });
  await page.evaluate(() => localStorage.setItem("cbk-theme", "light"));

  // ── Reduced motion: the preview holds still ──────────────────────────────
  const still = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce", storageState: await context.storageState() });
  const sp = watch(await still.newPage(), "reduced");
  await answerAskRoutes(sp, []);
  await sp.goto(`${ORIGIN}/v/demo-vault/settings/me/helper`, { waitUntil: "load" });
  const sPreview = sp.locator(".web-helper-preview-stage svg.ask-mascot");
  await sPreview.waitFor();
  const sBefore = await sPreview.evaluate((el) => el.innerHTML);
  const sb = await sPreview.boundingBox();
  for (let i = 0; i < 12; i++) {
    await sp.mouse.move(sb.x + (i % 2 ? -60 : sb.width + 60), sb.y + (i % 3) * 40);
    await sp.waitForTimeout(250);
  }
  check("reduced motion: the preview does not move", (await sPreview.evaluate((el) => el.innerHTML)) === sBefore);
  await still.close();

  // ── Phone: the window is a bottom sheet ──────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, storageState: await context.storageState() });
  const p2 = watch(await phone.newPage(), "phone");
  await answerAskRoutes(p2, []);
  await p2.goto(noteUrl, { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 20000 });
  await p2.locator(".web-page-ask-pill").tap();
  const pCard = p2.locator(".web-page-ask-card");
  await pCard.waitFor();
  const pChip = pCard.locator(".web-page-ask-personalize");
  check("phone: the chip shows without hover", Number(await pChip.evaluate((el) => getComputedStyle(el).opacity)) === 1);
  await pChip.tap();
  const pWin = p2.locator(".web-helper-window");
  await pWin.waitFor();
  await p2.waitForTimeout(300);
  const wb = await pWin.boundingBox();
  check("phone: the window is a bottom sheet across the screen", Math.round(wb.x) === 0 && Math.round(wb.width) === 390 && Math.round(wb.y + wb.height) <= 844 && (await p2.locator(".web-helper-grab").isVisible()), JSON.stringify(wb));
  check("phone: no horizontal scroll", await noOverflow(p2));
  await p2.screenshot({ path: join(SHOTS, "16-phone-sheet-390.png") });
  await pWin.locator('.web-helper-tone[data-tone="custom"]').tap();
  await pWin.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await p2.waitForTimeout(200);
  check("phone: still no horizontal scroll with Your own open", await noOverflow(p2));
  await p2.screenshot({ path: join(SHOTS, "17-phone-sheet-end-390.png") });
  await p2.goto(`${ORIGIN}/v/demo-vault/settings/me/helper`, { waitUntil: "load" });
  await p2.locator(".web-helper-pageview").waitFor();
  check("phone: the Your helper page has no horizontal scroll", await noOverflow(p2));
  await p2.screenshot({ path: join(SHOTS, "18-phone-helper-page-390.png"), fullPage: true });
  await phone.close();

  // ── Side-by-sides with the picked mockups ────────────────────────────────
  await sideBySide(browser, "19-side-A.png", "personalize-A.png", "03-window-customized-1280.png", "Option A, the Personalize window: mockup | built");
  await sideBySide(browser, "20-side-A0.png", "personalize-A0.png", "01-hover-chip-1280.png", "Option A, how you get there: mockup | built");
  await sideBySide(browser, "21-side-B.png", "personalize-B.png", "09-helper-page-1280.png", "Option B, the Your helper page: mockup | built");

  check("no page or console errors", problems.length === 0, problems.join(" | "));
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
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
