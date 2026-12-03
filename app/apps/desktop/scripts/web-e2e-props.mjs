// Browser run for the expandable Properties (picked properties-expanded mockup).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-props.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. As the owner: types frontmatter into "Parental leave". Properties start
//    as one row with Expand; Expand draws the table with its header, Show as
//    YAML and a date picker; the choice survives a reload; the picker shows
//    the month, writes +1 week, a picked day in the next month and Clear into
//    the note's text, and Escape closes it; Collapse goes back to the row;
//    Show as YAML shows the YAML. 390 px: table and picker fit.
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4385).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_info";
const PORT = Number(process.env.WEB_E2E_PORT || 4385);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-props");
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });
  const byTitle = Object.fromEntries(seed.notes.map((n) => [n.title, n]));
  const leave = byTitle["Parental leave"];

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });

  const editor = page.locator(".cm-content[contenteditable='true']");
  const fmt = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const yamlLines = () => page.locator(".cm-line").allTextContents();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const addDays = (n) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return d;
  };
  const due = addDays(10);
  const dueIso = iso(due);

  await page.goto(`${ORIGIN}/v/sample-org/n/${leave.docId}`, { waitUntil: "load" });
  await editor.waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("Every employee"), null, { timeout: 15000 });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.type(`---\ntype: Policy\nstatus: Needs review\nowner: Sam Lee\nreview_by: ${dueIso}\n---\n`);
  await page.keyboard.press("ControlOrMeta+End");
  const props = page.locator(".prop-panel.is-expandable");
  await props.waitFor({ timeout: 10000 });

  // ── Collapsed by default ──────────────────────────────────────────────────
  check("properties start as one row", await props.evaluate((el) => el.classList.contains("is-row") && !el.classList.contains("is-expanded")));
  const expand = props.locator(".prop-expand");
  check("the row ends in Expand", (await expand.innerText()).startsWith("Expand"));
  const tops = await props.evaluate((el) => [el.querySelector(".prop-row").getBoundingClientRect().top, el.querySelector(".prop-expand").getBoundingClientRect().top]);
  check("…on the same line as the properties", Math.abs(tops[0] - tops[1]) < 8, tops.join(" vs "));
  await page.screenshot({ path: join(SHOTS, "props-collapsed.png") });

  // ── Expanded ──────────────────────────────────────────────────────────────
  await expand.click();
  await page.locator(".prop-panel.is-expanded").waitFor({ timeout: 5000 });
  check("Expand draws the table, one row per property", (await props.locator(".prop-row").count()) === 4);
  check("its header counts them and offers Collapse", /Properties\s*4\s*· Collapse/.test(await props.locator(".prop-panel-toggle").innerText()), await props.locator(".prop-panel-toggle").innerText());
  check("…and Show as YAML", await props.locator(".prop-panel-yaml").isVisible());
  check("…and + Add property", (await props.locator(".prop-add").innerText()).includes("Add property"));
  const dateButton = props.locator(".prop-date-button");
  const shown = fmt(due);
  check("the date reads as a date", (await dateButton.innerText()).trim() === shown, await dateButton.innerText());
  check("…with how far away it is", (await props.locator(".prop-date-rel").innerText()) === "in 10 days");
  await page.reload({ waitUntil: "load" });
  await page.locator(".prop-panel.is-expanded").waitFor({ timeout: 15000 });
  check("an expanded note stays expanded on this device", true);

  // ── The date picker ───────────────────────────────────────────────────────
  await dateButton.click();
  const pop = page.locator(".prop-date-pop");
  await pop.waitFor({ timeout: 5000 });
  const month = due.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  check("the picker opens on the date's month", (await pop.locator(".prop-date-head strong").innerText()) === month);
  check("…with the date picked", (await pop.locator(".prop-date-day.is-picked").innerText()) === String(due.getDate()));
  check("…Monday first", (await pop.locator(".prop-date-wd").first().innerText()) === "Mo");
  await page.screenshot({ path: join(SHOTS, "props-expanded-picker.png") });
  // Near the bottom of a short window the picker opens above its button, inside the window.
  await page.setViewportSize({ width: 1440, height: 520 });
  await page.keyboard.press("Escape");
  await dateButton.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await dateButton.click();
  await pop.waitFor({ timeout: 5000 });
  await page.waitForTimeout(100);
  const vb = await pop.boundingBox();
  const bb = await dateButton.boundingBox();
  check("near the bottom, the picker stays inside the window", vb.y >= 0 && vb.y + vb.height <= 520 + 1, JSON.stringify({ vb, bb }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached", timeout: 5000 });
  check("Escape closes the picker", true);

  await dateButton.click();
  await pop.locator("button", { hasText: "+1 week" }).click();
  await page.waitForFunction((v) => document.querySelector(".prop-date-button")?.textContent?.trim() === v, fmt(addDays(7)), { timeout: 5000 });
  check("+1 week writes that date", true);

  await dateButton.click();
  await pop.locator('button[aria-label="Next month"]').click();
  const nextMonth = new Date(addDays(7).getFullYear(), addDays(7).getMonth() + 1, 12);
  await pop.locator(".prop-date-day:not(.is-out)", { hasText: /^12$/ }).click();
  await page.waitForFunction((v) => document.querySelector(".prop-date-button")?.textContent?.trim() === v, fmt(nextMonth), { timeout: 5000 });
  check("a day picked in the next month is written", true);

  // ── Collapse and Show as YAML ─────────────────────────────────────────────
  await props.locator(".prop-panel-toggle").click();
  await page.locator(".prop-panel.is-expandable.is-row").waitFor({ timeout: 5000 });
  check("Collapse goes back to the row", true);
  await props.locator(".prop-expand").click();
  await props.locator(".prop-panel-yaml").click();
  await page.waitForFunction(() => [...document.querySelectorAll(".cm-line")].some((l) => l.textContent === "type: Policy"), null, { timeout: 5000 });
  check("Show as YAML shows the YAML itself", (await page.locator(".prop-panel").count()) === 0);
  const lines = await yamlLines();
  check("the picked day is in the note's text as YYYY-MM-DD", lines.includes(`review_by: ${iso(nextMonth)}`), lines.slice(0, 7).join(" / "));
  check("the other properties are untouched", ["---", "type: Policy", "status: Needs review", "owner: Sam Lee"].every((l, i) => lines[i] === l), lines.slice(0, 7).join(" / "));
  // Back to the panel for the phone run.
  await page.evaluate(() => localStorage.removeItem("context.propertiesMode"));

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org/n/${leave.docId}`, { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 15000 });
  const phoneProps = p2.locator(".prop-panel.is-expandable");
  // The panel is drawn a moment after the editor mounts.
  await phoneProps.first().waitFor({ timeout: 5000 }).catch(() => {});
  if ((await phoneProps.count()) === 0) {
    check("phone: properties panel shows", false, "still in YAML mode; check the properties-mode storage key");
  }
  if (await phoneProps.evaluate((el) => el.classList.contains("is-row"))) await phoneProps.locator(".prop-expand").click();
  await p2.locator(".prop-panel.is-expanded").waitFor({ timeout: 5000 });
  check("phone: the table fits", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  const fit = await p2.evaluate(() => {
    const panel = document.querySelector(".prop-panel.is-expanded");
    const rows = [...panel.querySelectorAll(".prop-row, .prop-panel-head")];
    return { overflow: panel.scrollWidth - panel.clientWidth, worst: Math.max(...rows.map((r) => r.scrollWidth - r.clientWidth)) };
  });
  check("phone: nothing in the table runs past its edge", fit.overflow <= 1 && fit.worst <= 1, JSON.stringify(fit));
  await p2.locator(".prop-date-button").click();
  const pp = p2.locator(".prop-date-pop");
  await pp.waitFor({ timeout: 5000 });
  const box = await pp.boundingBox();
  check("phone: the picker fits the screen", box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  await p2.screenshot({ path: join(SHOTS, "props-phone-390.png") });
  await phone.close();

  // Clear, last: the value is gone afterwards.
  await page.reload({ waitUntil: "load" });
  await page.locator(".prop-panel.is-expanded").waitFor({ timeout: 15000 });
  await dateButton.click();
  await pop.locator("button", { hasText: "Clear" }).click();
  await pop.waitFor({ state: "detached", timeout: 5000 });
  await page.waitForFunction(() => !document.querySelector(".prop-date-rel"), null, { timeout: 5000 });
  check("Clear empties the date", true);
  check("no page or console errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
console.log(exitCode === 0 ? `ALL PASS (shots in ${SHOTS})` : "FAILED");
process.exit(exitCode);
