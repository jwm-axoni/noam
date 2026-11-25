// Browser end-to-end for the server-hosted web app (W2).
//
//   pnpm --filter desktop e2e:web      (builds dist-web first, then runs this)
//
// 1. Seeds a scratch database (WIPES it): one user, the "Team Handbook" vault
//    and two notes whose text lives in Yjs updates (server `scripts/web-e2e-seed.ts`).
// 2. Starts the real server (`src/index.ts`) with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium: `/` → /sign-in; sign in by email/password →
//    first note; the tree lists both notes; clicking the second opens it
//    read-only with its text; typing changes nothing (and the server receives
//    no doc update); `/` reopens the last note; reload keeps session + note;
//    clicking the `[[Onboarding checklist]]` wikilink opens that note.
//    Plus two checks against the live server: a cross-origin cookie POST is
//    refused, and the landing step refuses an external redirect.
// Fails on any uncaught page error or console error.
//
// Needs the `playwright` devDependency (pinned to 1.63.0) and its Chromium:
// on a fresh machine run `pnpm exec playwright install chromium` once.
//
// Env: DATABASE_URL (default the W2 scratch db), WEB_E2E_PORT (4310),
// WEB_E2E_SHOTS (screenshot dir, default /mnt/project-files/noam/mockups).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_w2";
const PORT = Number(process.env.WEB_E2E_PORT || 4310);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || "/mnt/project-files/noam/mockups";
const WEB_APP_DIR = join(desktopDir, "dist-web");

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}

// ---- 1. seed -------------------------------------------------------------
const seedRun = spawnSync("pnpm", ["exec", "tsx", "scripts/web-e2e-seed.ts"], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_URL },
  encoding: "utf8",
});
if (seedRun.status !== 0) {
  console.error(seedRun.stdout, seedRun.stderr);
  process.exit(1);
}
const seed = JSON.parse(seedRun.stdout.trim().split("\n").pop());
const [first, second] = seed.notes;
console.log(`seeded vault ${seed.vaultId} (${seed.orgSlug}) with ${seed.notes.length} notes`);

const db = new pg.Pool({ connectionString: DATABASE_URL });
async function updateCount(docIds) {
  const { rows } = await db.query(
    "SELECT (SELECT count(*) FROM doc_updates WHERE doc_id = ANY($1::text[]))::int AS u, (SELECT count(*) FROM doc_snapshots WHERE doc_id = ANY($1::text[]))::int AS s",
    [docIds],
  );
  return rows[0].u + rows[0].s;
}

// ---- 2. server -----------------------------------------------------------
const server = spawn("pnpm", ["exec", "tsx", "src/index.ts"], {
  cwd: serverDir,
  env: {
    ...process.env,
    DATABASE_URL,
    PORT: String(PORT),
    HOCUSPOCUS_PORT: String(PORT + 1),
    BETTER_AUTH_URL: ORIGIN,
    WEB_APP_DIR,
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
      const res = await fetch(`${ORIGIN}/health`);
      if (res.ok) return;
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
  const methods = await (await fetch(`${ORIGIN}/api/auth-methods`)).json();
  console.log(`auth-methods: ${JSON.stringify(methods)}`);

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console.error: ${msg.text()}`);
  });

  const cmText = () => page.locator(".web-note .cm-content").innerText();
  const waitForText = async (fragment) =>
    page.waitForFunction(
      (f) => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes(f),
      fragment,
      { timeout: 15000 },
    );

  // `/` while signed out → /sign-in
  await page.goto(`${ORIGIN}/`, { waitUntil: "load" });
  await page.waitForURL(`${ORIGIN}/sign-in`, { timeout: 15000 });
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  check("signed-out / lands on /sign-in", new URL(page.url()).pathname === "/sign-in");
  const heading = await page.locator(".auth-title").innerText();
  check("sign-in card says 'Sign in to Noam' / 'Use your work account.'", heading.includes("Sign in to Noam") && heading.includes("Use your work account."));
  const googleButtons = await page.locator(".oauth-btn.google").count();
  check("Google button matches /api/auth-methods", googleButtons === (methods.google ? 1 : 0), `google=${methods.google}, buttons=${googleButtons}`);
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, "w2-built-signin.png") });

  // A deep link while signed out remembers where it was going.
  await page.goto(`${ORIGIN}/v/${seed.orgSlug}/n/${second.docId}`, { waitUntil: "load" });
  await page.waitForURL(/\/sign-in\?next=/, { timeout: 15000 });
  check("signed-out deep link → /sign-in?next=<that note>", new URL(page.url()).searchParams.get("next") === `/v/${seed.orgSlug}/n/${second.docId}`);
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });

  // Sign in with email + password → the first note of the (only, first) vault.
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/${seed.orgSlug}/n/${first.docId}`, { timeout: 15000 });
  check("sign-in lands on the first note of the first vault", true, new URL(page.url()).pathname);
  const cookies = await context.cookies(ORIGIN);
  const sessionCookie = cookies.find((c) => c.name.endsWith("session_token"));
  check("session is an HttpOnly cookie", !!sessionCookie && sessionCookie.httpOnly === true, sessionCookie?.name ?? "none");
  const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => /token|session/i.test(k)));
  check("no session token in localStorage", stored.length === 0, JSON.stringify(stored));

  await waitForText("Your first week");
  const rows = await page.locator(".web-tree .tree-row").allInnerTexts();
  check("tree shows both notes", rows.includes("Onboarding checklist") && rows.includes("Welcome"), JSON.stringify(rows));
  check("vault name in sidebar", (await page.locator(".web-sidebar .vault-name").innerText()) === "Team Handbook");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "w2-built-note.png") });

  // The second note opens read-only with its text.
  const before = await updateCount([first.docId, second.docId]);
  await page.locator(".web-tree .tree-row", { hasText: "Welcome" }).click();
  await page.waitForURL(`${ORIGIN}/v/${seed.orgSlug}/n/${second.docId}`, { timeout: 15000 });
  await waitForText("Welcome to the team handbook.");
  check("clicking the second note opens it with its text", (await cmText()).includes("browse the rest at your own pace"));
  const editable = await page.locator(".web-note .cm-content").getAttribute("contenteditable");
  check("the note is read-only (contenteditable=false)", editable === "false", `contenteditable=${editable}`);
  await page.locator(".web-note .cm-content").click();
  await page.keyboard.type("SHOULD-NOT-APPEAR");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  check("typing does not change the note", !(await cmText()).includes("SHOULD-NOT-APPEAR"));
  const after = await updateCount([first.docId, second.docId]);
  check("the server received no doc update from the browser", after === before, `stored rows before=${before} after=${after}`);

  // `/` goes back to the LAST note (localStorage, per user), not the first.
  await page.goto(`${ORIGIN}/`, { waitUntil: "load" });
  await page
    .waitForFunction((p) => window.location.pathname === p, `/v/${seed.orgSlug}/n/${second.docId}`, { timeout: 15000 })
    .catch(() => {});
  check("/ reopens the last note", new URL(page.url()).pathname === `/v/${seed.orgSlug}/n/${second.docId}`, new URL(page.url()).pathname);

  // Reload keeps the session and the note.
  await page.reload({ waitUntil: "load" });
  await waitForText("Welcome to the team handbook.");
  check("reload keeps the session and the note", new URL(page.url()).pathname === `/v/${seed.orgSlug}/n/${second.docId}`);

  // A `[[wikilink]]` in the read-only note resolves against the tree and opens
  // the other note through the web router.
  const wikilink = page.locator(".web-note .cm-wikilink", { hasText: "Onboarding checklist" });
  check("the wikilink renders as a link", (await wikilink.count()) === 1, `count ${await wikilink.count()}`);
  await wikilink.click();
  await page.waitForURL(`${ORIGIN}/v/${seed.orgSlug}/n/${first.docId}`, { timeout: 15000 }).catch(() => {});
  check("clicking [[Onboarding checklist]] opens that note's URL", new URL(page.url()).pathname === `/v/${seed.orgSlug}/n/${first.docId}`, new URL(page.url()).pathname);
  await waitForText("Your first week");
  check("…with that note's text", (await cmText()).includes("Meet your onboarding buddy"));
  check("…and selects it in the tree", (await page.locator(".web-tree .tree-row.selected").innerText()) === "Onboarding checklist");

  // Live-server checks with the browser's own cookie.
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const evil = await fetch(`${ORIGIN}/api/auth/sign-out`, {
    method: "POST",
    headers: { cookie: cookieHeader, origin: "https://evil.example", "content-type": "application/json" },
    body: "{}",
  });
  check("cross-origin cookie POST is refused by the real server", evil.status === 403, `status ${evil.status}`);
  const landing = await fetch(`${ORIGIN}/app/after-sign-in?next=${encodeURIComponent("https://evil.example/")}`, {
    headers: { cookie: cookieHeader },
    redirect: "manual",
  });
  check("landing step refuses an external redirect", landing.status === 302 && landing.headers.get("location") === "/", `${landing.status} → ${landing.headers.get("location")}`);
  const stillIn = await fetch(`${ORIGIN}/api/vaults`, { headers: { cookie: cookieHeader } });
  check("session still valid after the refused POST", stillIn.status === 200);

  if (problems.length) {
    console.error(`FAIL: ${problems.length} page/console problem(s)`);
    for (const p of problems) console.error(`  ${p}`);
    exitCode = 1;
  } else {
    console.log("PASS: no uncaught page errors, no console errors");
  }
  console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
  console.log(`screenshots: ${join(SHOTS, "w2-built-signin.png")} ${join(SHOTS, "w2-built-note.png")}`);
} catch (err) {
  console.error(err);
  if (problems.length) for (const p of problems) console.error(`  ${p}`);
  exitCode = 1;
} finally {
  await browser?.close();
  await db.end();
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    server.kill("SIGTERM");
  }
}
process.exit(exitCode);
