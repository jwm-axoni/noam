// Browser run for "Your settings" (picked option B) and My notes.
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-settings.mjs
//
// 1. Seeds a scratch database (WIPES it) with server `scripts/web-e2e-review-seed.ts`.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the owner: the name at the foot of the
//    sidebar opens Your settings; a new name saves and shows everywhere; Light,
//    Dark and Match my system repaint and survive a reload; My notes opens the
//    person's private folder as a list, counts what is in it, and "Move to a
//    team…" takes a note out of it into a team folder; a wrong current
//    password is refused in plain words and a right one changes it (checked
//    by signing in with the new one). 390 px renders without horizontal scroll.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-settings).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4370).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_settings";
const PORT = Number(process.env.WEB_E2E_PORT || 4370);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-settings");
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
const sideRow = (page, name) => page.locator(".web-sections .web-side-nav-row", { hasText: name });
const theme = (page) => page.evaluate(() => document.documentElement.getAttribute("data-theme"));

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

  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 15000 });

  // ── Getting there ─────────────────────────────────────────────────────────
  const foot = page.locator(".web-side-me");
  await foot.waitFor({ timeout: 15000 });
  check("the sidebar foot names who is signed in", (await foot.innerText()).includes("Sample Owner"));
  await foot.click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/settings/me`, { timeout: 10000 });
  await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
  check("an owner also gets the Vault settings group", (await page.locator(".web-settings-nav").getByText("Workspace settings").count()) === 1);
  check("email is shown read-only", (await page.getByLabel("Email").inputValue()) === seed.email && (await page.getByLabel("Email").getAttribute("readonly")) !== null);
  await page.screenshot({ path: join(SHOTS, "settings-light.png"), fullPage: true });

  // ── Profile ───────────────────────────────────────────────────────────────
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("");
  await name.press("Enter");
  check("an empty name is refused in place", await page.getByText("Your name can't be empty.").isVisible());
  await name.fill("  Sample   Renamed ");
  await name.press("Enter");
  await page.getByText("Saved.").waitFor({ timeout: 10000 });
  check("the new name shows at the foot at once", (await foot.innerText()).includes("Sample Renamed"));
  await page.reload({ waitUntil: "load" });
  await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
  check("the name is saved on the server", (await page.getByLabel("Name", { exact: true }).inputValue()) === "Sample Renamed");

  // Overlapping saves: hold each update-user response for 800 ms.
  {
    const sent = [];
    await page.route("**/api/auth/update-user", async (route) => {
      sent.push(JSON.parse(route.request().postData() ?? "{}").name);
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    const field = page.getByLabel("Name", { exact: true });
    await field.fill("Sample First");
    await field.press("Enter");
    await field.fill("Sample Second");
    await field.press("Enter");
    await field.blur();
    await page.waitForTimeout(2500);
    check("a name typed while a save is in flight is saved after it, once", sent.join("|") === "Sample First|Sample Second", sent.join("|"));
    await field.fill("Sample Renamed");
    await field.press("Enter");
    await field.blur();
    await page.getByText("Saved.").waitFor({ timeout: 10000 });
    await page.waitForTimeout(1200);
    check("Enter then blur sends one request and keeps Saved.", sent.length === 3 && (await page.getByText("Saved.").isVisible()), `${sent.length} requests`);
    await page.unroute("**/api/auth/update-user");
    await page.reload();
    await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
    check("the last name typed is the one saved", (await page.getByLabel("Name", { exact: true }).inputValue()) === "Sample Renamed");
  }

  // ── Appearance ────────────────────────────────────────────────────────────
  check("Match my system is the default", (await page.getByRole("radio", { name: "Match my system" }).getAttribute("aria-checked")) === "true");
  await page.getByRole("radio", { name: "Dark" }).click();
  check("Dark repaints the page", (await theme(page)) === "dark");
  await page.screenshot({ path: join(SHOTS, "settings-dark.png"), fullPage: true });
  await page.reload({ waitUntil: "load" });
  await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
  check("Dark survives a reload", (await theme(page)) === "dark" && (await page.getByRole("radio", { name: "Dark" }).getAttribute("aria-checked")) === "true");
  await page.getByRole("radio", { name: "Light" }).click();
  check("Light repaints the page", (await theme(page)) === "light");
  await page.getByRole("radio", { name: "Match my system" }).click();
  check("Match my system follows the browser (light here)", (await theme(page)) === "light");

  // ── Colour themes: every palette paints the page and Home in both modes ─
  const palettes = await page.locator(".web-me-palette").allInnerTexts();
  check("every colour theme is offered", palettes.length === 8, palettes.join(", "));
  for (const label of palettes) {
    await page.getByRole("radio", { name: label, exact: true }).click();
    for (const m of ["Light", "Dark"]) {
      await page.getByRole("radio", { name: m, exact: true }).click();
      const slug = `${label.toLowerCase().replace(/[^a-z]+/g, "-")}-${m.toLowerCase()}`;
      await page.screenshot({ path: join(SHOTS, `theme-${slug}.png`) });
    }
  }
  check("the chosen colour theme survives a reload", await (async () => {
    await page.getByRole("radio", { name: "Sea", exact: true }).click();
    await page.reload({ waitUntil: "load" });
    await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
    return (await page.evaluate(() => document.documentElement.getAttribute("data-theme-preset"))) === "sea";
  })());
  await page.getByRole("radio", { name: "Graphite", exact: true }).click();
  await page.getByRole("radio", { name: "Match my system" }).click();

  // ── My notes ──────────────────────────────────────────────────────────────
  const space = await page.evaluate(async (vaultId) => {
    const r = await fetch(`/api/vaults/${vaultId}/personal-space`, { method: "POST", credentials: "include" });
    return r.json();
  }, seed.vaultId);
  check("the space is the person's own folder", /^My notes - /.test(space.path), space.path);
  const made = await page.evaluate(
    async ({ vaultId, folderId, relPath }) => {
      const r = await fetch(`/api/notes`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vaultId, folderId, relPath }),
      });
      return { status: r.status, body: await r.json() };
    },
    { vaultId: seed.vaultId, folderId: space.folderId, relPath: `${space.path}/Draft idea.md` },
  );
  check("seed: a note in My notes", made.status === 200 || made.status === 201, JSON.stringify(made));
  const draftId = made.body.id ?? made.body.docId;
  await page.reload({ waitUntil: "load" });
  await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Open My notes" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org`, { timeout: 10000 });
  await page.locator(".web-list-col h2", { hasText: "My notes" }).waitFor({ timeout: 10000 });
  await page.locator(".web-list-item", { hasText: "Draft idea" }).waitFor({ timeout: 10000 });
  check("Open My notes shows the private list", (await page.locator(".web-list-item").count()) === 1);
  check("the list's own header counts it", /\b1\b/.test(await page.locator(".web-list-col header").first().innerText()));
  check("…and the sidebar row carries no number", !/\d/.test(await sideRow(page, "My notes").innerText()));
  await page.screenshot({ path: join(SHOTS, "my-notes-list.png"), fullPage: true });
  await page.locator(".web-list-item", { hasText: "Draft idea" }).click();
  await page.waitForURL(`${ORIGIN}/v/sample-org/n/${draftId}`, { timeout: 10000 });
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Move to a team…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: 5000 });
  const targets = await dialog.locator(".web-move-row").allInnerTexts();
  check("the move offers team folders, never a personal space", targets.length > 0 && targets.every((t) => !/^My notes/.test(t)), targets.join(", "));
  await page.screenshot({ path: join(SHOTS, "move-to-team.png") });
  await dialog.locator(".web-move-row", { hasText: "Legal" }).click();
  await dialog.waitFor({ state: "detached", timeout: 10000 });
  const moved = await page.evaluate(async (vaultId) => {
    const r = await fetch(`/api/notes?vaultId=${encodeURIComponent(vaultId)}`, { credentials: "include" });
    return r.json();
  }, seed.vaultId);
  const row = (moved.notes ?? moved).find((n) => n.id === draftId);
  check("the note now lives in the team folder", row?.relPath === "Legal/Draft idea.md" || row?.rel_path === "Legal/Draft idea.md", JSON.stringify(row));
  await page.waitForTimeout(500);
  check(
    "…and has left My notes",
    !(moved.notes ?? moved).some((n) => (n.relPath ?? n.rel_path ?? "").startsWith(`${space.path}/`)),
  );
  check("…so the ⋯ menu no longer offers the move", await (async () => {
    await page.getByRole("button", { name: "More" }).click();
    const n = await page.getByRole("menuitem", { name: "Move to a team…" }).count();
    await page.keyboard.press("Escape");
    return n === 0;
  })());

  // ── Password ──────────────────────────────────────────────────────────────
  await foot.click();
  await page.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Change password…" }).click();
  await page.getByLabel("Current password").fill("not-the-password");
  await page.getByLabel("New password", { exact: true }).fill("another-password-456");
  await page.getByLabel("New password again").fill("another-password-456");
  const before = problems.length;
  const refused = page.waitForResponse((r) => r.url().endsWith("/api/auth/change-password"));
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  const refusal = await refused;
  await page.getByText("That current password isn't right.").waitFor({ timeout: 10000 });
  check("a wrong current password is refused in plain words", refusal.status() === 400, String(refusal.status()));
  // The browser logs that expected 400; it is the only console error allowed here.
  await page.waitForTimeout(200);
  const added = problems.splice(before);
  problems.push(...added.filter((m) => !/status of 400/.test(m)));
  check("…and it is the only error it logs", added.filter((m) => /status of 400/.test(m)).length <= 1, added.join(" | "));
  await page.screenshot({ path: join(SHOTS, "password-error.png"), fullPage: true });
  await page.getByLabel("Current password").fill(seed.password);
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  await page.getByText("Password changed.").waitFor({ timeout: 10000 });
  const signIn = await fetch(`${ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email: seed.email, password: "another-password-456" }),
  });
  check("the new password signs in", signIn.ok, String(signIn.status));

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await context.storageState() });
  const p2 = await phone.newPage();
  checkLayoutOnScreenshots(p2, problems, "p2 ");
  p2.on("pageerror", (err) => problems.push(`pageerror(phone): ${err.message}`));
  p2.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error(phone): ${msg.text()}`);
  });
  await p2.goto(`${ORIGIN}/v/sample-org/settings/me`, { waitUntil: "load" });
  await p2.getByRole("heading", { name: "Your settings" }).waitFor({ timeout: 15000 });
  await p2.screenshot({ path: join(SHOTS, "settings-phone-390.png"), fullPage: true });
  check("phone: no horizontal scroll", !(await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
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
