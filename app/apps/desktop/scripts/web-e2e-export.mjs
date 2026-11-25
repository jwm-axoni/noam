// Browser run for page export (picked option B: one small Export window).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-export.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner: ⋯ → Export… opens the window;
//    Word, PDF and Markdown each download under the page's name; stamp off
//    leaves the Markdown untouched; the whole HR folder comes down as one zip
//    holding both readable pages; a root page offers no folder choice; Escape
//    closes. Light, dark and 390 px screenshots pass the layout check.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-export).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4380).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_export";
const PORT = Number(process.env.WEB_E2E_PORT || 4380);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-export");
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

async function openExport(page, docId) {
  await page.goto(`${ORIGIN}/v/sample-org/n/${docId}`, { waitUntil: "load" });
  await page.locator(".cm-content").first().waitFor({ timeout: 20000 });
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Export…" }).click();
  await page.getByRole("dialog", { name: "Export page" }).waitFor({ timeout: 10000 });
}

async function downloaded(page, click) {
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 20000 }), click()]);
  const path = await dl.path();
  const { readFileSync } = await import("node:fs");
  return { name: dl.suggestedFilename(), bytes: readFileSync(path) };
}

try {
  await waitForHealth();
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light", acceptDownloads: true });
  const page = await context.newPage();
  checkLayoutOnScreenshots(page, problems, "page ");
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });

  const expense = seed.notes.find((n) => n.title === "Expense reimbursement");
  const welcome = seed.notes.find((n) => n.title === "Welcome");

  // ── The window ────────────────────────────────────────────────────────────
  await openExport(page, expense.docId);
  const dialog = page.getByRole("dialog", { name: "Export page" });
  check("Word is picked by default", (await dialog.getByRole("radio", { name: /^Word/ }).getAttribute("aria-checked")) === "true");
  await dialog.getByRole("radio", { name: /Whole HR folder \(zip, 2 pages\)/ }).waitFor({ timeout: 10000 });
  check("the folder choice counts the readable pages", true);
  check("both include boxes start on", (await dialog.getByRole("checkbox", { name: /Images/ }).isChecked()) && (await dialog.getByRole("checkbox", { name: /Verification stamp/ }).isChecked()));
  check("the button names the file type", (await dialog.getByRole("button", { name: "Download .docx" }).count()) === 1);
  await page.screenshot({ path: join(SHOTS, "export-desktop-1440.png") });

  // ── Word ─────────────────────────────────────────────────────────────────
  const docx = await downloaded(page, () => dialog.getByRole("button", { name: "Download .docx" }).click());
  check("Word downloads as the page's name", docx.name === "Expense reimbursement.docx", docx.name);
  check("it is a Word package", docx.bytes.subarray(0, 2).toString("latin1") === "PK");
  await page.getByText("Exported Expense reimbursement.docx").waitFor({ timeout: 5000 });
  check("the window closes and says what it saved", (await page.getByRole("dialog", { name: "Export page" }).count()) === 0);

  // ── PDF ──────────────────────────────────────────────────────────────────
  await openExport(page, expense.docId);
  await dialog.getByRole("radio", { name: /^PDF/ }).click();
  check("picking PDF renames the button", (await dialog.getByRole("button", { name: "Download .pdf" }).count()) === 1);
  const pdf = await downloaded(page, () => dialog.getByRole("button", { name: "Download .pdf" }).click());
  check("a PDF comes down", pdf.name === "Expense reimbursement.pdf" && pdf.bytes.subarray(0, 5).toString("latin1") === "%PDF-", pdf.name);

  // ── Markdown, no stamp ───────────────────────────────────────────────────
  await openExport(page, expense.docId);
  await dialog.getByRole("radio", { name: /^Markdown/ }).click();
  await dialog.getByRole("checkbox", { name: /Verification stamp/ }).uncheck();
  const md = await downloaded(page, () => dialog.getByRole("button", { name: "Download" , exact: true }).click());
  check("Markdown without images is the .md itself", md.name === "Expense reimbursement.md", md.name);
  check("stamp off leaves the text alone", !md.bytes.toString("utf8").includes("Exported from Noam"));

  // ── Whole folder ─────────────────────────────────────────────────────────
  await openExport(page, expense.docId);
  await dialog.getByRole("radio", { name: /Whole HR folder/ }).click();
  check("folder scope downloads a zip", (await dialog.getByRole("button", { name: "Download .zip" }).count()) === 1);
  const zip = await downloaded(page, () => dialog.getByRole("button", { name: "Download .zip" }).click());
  check("the folder comes down as HR.zip", zip.name === "HR.zip" && zip.bytes.subarray(0, 2).toString("latin1") === "PK", zip.name);
  check("it holds both HR pages", zip.bytes.includes(Buffer.from("HR/Expense reimbursement.docx")) && zip.bytes.includes(Buffer.from("HR/Parental leave.docx")));

  // ── A page at the root has no folder choice ──────────────────────────────
  await openExport(page, welcome.docId);
  check("a root page offers no folder export", (await dialog.getByRole("radio", { name: /Whole/ }).count()) === 0);
  await page.screenshot({ path: join(SHOTS, "export-root-page-1440.png") });
  await page.keyboard.press("Escape");
  check("Escape closes the window", (await page.getByRole("dialog", { name: "Export page" }).count()) === 0);

  // ── Dark ─────────────────────────────────────────────────────────────────
  await page.emulateMedia({ colorScheme: "dark" });
  await openExport(page, expense.docId);
  await dialog.getByRole("radio", { name: /Whole HR folder \(zip, 2 pages\)/ }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: join(SHOTS, "export-dark-1440.png") });
  await page.keyboard.press("Escape");
  await page.emulateMedia({ colorScheme: "light" });

  // ── Phone ────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState(), acceptDownloads: true });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await openExport(p2, expense.docId);
  await p2.getByRole("dialog", { name: "Export page" }).getByRole("radio", { name: /Whole HR folder \(zip, 2 pages\)/ }).waitFor({ timeout: 10000 });
  await p2.screenshot({ path: join(SHOTS, "export-phone-390.png") });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  check("phone: the window fits the screen", await p2.evaluate(() => {
    const r = document.querySelector(".web-export").getBoundingClientRect();
    return r.left >= 0 && r.right <= window.innerWidth;
  }));
  await phone.close();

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
