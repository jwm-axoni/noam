// Browser run for the verified lock (picked option A "Byline badge + Edit button
// with a confirm", mockup + parity list in docs/design/verified-lock/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-verified-lock.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase makes
//    HR "Your first week" (by Priya Nair) a verified page under the workspace's
//    recurring check. Skip the seed with WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner, at 1280 and 390 px, light and
//    dark: the byline (avatar, "By Priya Nair", the blue Verified) and its
//    tooltip; the page is read-only (typing changes nothing); Edit opens the
//    confirm naming the reviewer; Cancel and Edit-then-Done leave the page
//    Verified with nothing recorded but the unlock; Edit page + typing sends it
//    back to review server-side (note_lifecycle in_review, origin
//    edited_after_verified, set by the owner), the byline says "Changed since
//    verified · waiting on Priya Nair" and Priya's To approve lists it. Priya's
//    "Still accurate" ends it and the page is locked again for the next pass.
//    A plain member who can only read gets no Edit button.
// Every screenshot runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-verified-lock).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4410).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_verified_lock";
const PORT = Number(process.env.WEB_E2E_PORT || 4410);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-verified-lock");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const PRIYA = { email: "priya@testorg.demo", password: "demopass1234" };
const PAGE = "HR/Onboarding/Your first week.md";
const TYPED = " Bring your ID on day one.";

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

async function until(fn, what, ms = 15000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function signIn(who, { width = 1280, height = 860, theme = "light" } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: theme });
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem("cbk-theme", t);
    } catch {
      /* ignore */
    }
  }, theme);
  const page = await ctx.newPage();
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // A refused write is an expected 4xx in this run; anything else is a failure.
    if (msg.type() === "error" && !/40[349]/.test(msg.text())) problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return { ctx, page };
}

const editorText = (page) => page.locator(".web-note .cm-content").innerText();
// Note: clicking a line of a read-only page still reveals its markdown (live preview), so
// the check is that the typed letters never land, not that the text is byte-identical.

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const docId = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, PAGE])).id;
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER.email]);
  const url = `${ORIGIN}/v/demo-vault/n/${docId}`;
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();

  // Priya (the page's owner, who gets the review) stays signed in to re-verify between passes.
  const priya = await signIn(PRIYA);
  const asPriya = (path, init) =>
    priya.page.evaluate(
      async ([p, i]) => {
        const r = await fetch(p, { ...i, headers: { "content-type": "application/json" } });
        return { status: r.status, body: await r.json().catch(() => null) };
      },
      [path, init],
    );
  const start = await asPriya(`/api/notes/${docId}/verification`, { method: "GET" });
  check("seed: the page is verified and locked", start.body?.locked === true, JSON.stringify(start.body?.effective?.state));
  // Priya owns it and the rule routes a change to the owner, so a change of HER OWN would go to the
  // workspace admins: nobody signs off their own edit (the Demo Owner's confirm names Priya below).
  check("seed: owner Priya Nair; her own change would go to the admins", start.body?.owner?.name === "Priya Nair" && start.body?.reviewer === "the workspace admins", JSON.stringify(start.body?.reviewer));

  const variants = [
    { width: 1280, theme: "light", full: true },
    { width: 1280, theme: "dark" },
    { width: 390, theme: "light" },
    { width: 390, theme: "dark" },
  ];
  for (const v of variants) {
    const tag = `${v.width}-${v.theme}`;
    const { ctx, page } = await signIn(OWNER, { width: v.width, height: v.width < 700 ? 844 : 860, theme: v.theme });
    checkLayoutOnScreenshots(page, problems, `${tag} `);
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-note .cm-content").waitFor({ timeout: 20000 });
    const mark = page.locator(".web-verify-mark");
    await mark.waitFor({ timeout: 15000 });
    check(`${tag}: theme`, (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === v.theme);
    const byline = await page.locator(".web-verify-byline").innerText();
    check(`${tag}: byline By Priya Nair · Verified`, /PN\s*By Priya Nair\s*·\s*Verified/.test(byline), byline);
    check(`${tag}: Verified is a mark, not a pill`, (await page.locator(".web-verify-byline .web-verify-badge").count()) === 0);
    await page.locator(".web-note[data-readonly='true']").waitFor({ timeout: 10000 });
    await page.locator(".web-note .cm-line", { hasText: "Welcome aboard" }).click();
    await page.keyboard.type("zqzq");
    await page.waitForTimeout(300);
    check(`${tag}: the locked page cannot be typed into`, !(await editorText(page)).includes("zqzq"));
    check(`${tag}: the editor is not editable`, (await page.locator(".web-note .cm-content").getAttribute("contenteditable")) === "false");

    await mark.hover();
    const tip = page.locator(".web-verify-tip");
    await tip.waitFor({ state: "visible", timeout: 5000 });
    const tipText = await tip.innerText();
    check(`${tag}: the tooltip`, /^Verified [A-Z][a-z]{2} \d{1,2}, \d{4}\nby Priya Nair · next check .+\nClick for details$/.test(tipText), tipText);
    await page.screenshot({ path: join(SHOTS, `locked-tooltip-${tag}.png`) });
    check(`${tag}: no sideways scroll`, await noOverflow(page));

    const edit = page.getByRole("button", { name: "Edit", exact: true });
    await edit.click();
    const pop = page.locator(".web-verify-edit-pop");
    await pop.waitFor({ timeout: 5000 });
    const popText = await pop.innerText();
    check(`${tag}: the confirm`, popText.includes("Edit a verified page?") && popText.includes("Your changes go to Priya Nair for review.") && popText.includes('"Changed since verified"'), popText);
    const box = await pop.boundingBox();
    check(`${tag}: the confirm fits the screen`, box && box.x >= 0 && box.x + box.width <= v.width + 0.5, JSON.stringify(box));
    if (v.width < 700) check(`${tag}: a bottom sheet`, box && Math.abs(box.y + box.height - 844) < 2 && box.width >= v.width - 1, JSON.stringify(box));
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(SHOTS, `edit-confirm-${tag}.png`) });

    if (v.full) {
      await pop.getByRole("button", { name: "Cancel" }).click();
      await pop.waitFor({ state: "detached" });
      check("cancel: still read-only", (await page.locator(".web-note[data-readonly='true']").count()) === 1);
      // Edit page, then Done without typing: still Verified, only the unlock recorded.
      await edit.click();
      await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
      await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
      await until(async () => (await page.locator(".web-note[data-readonly='true']").count()) === 0, "the editor to unlock");
      const unlocks = await one("SELECT count(*)::int AS n FROM verified_edit_unlocks WHERE doc_id = $1 AND user_id = $2 AND channel = 'web'", [docId, owner.id]);
      check("edit page: the knowing choice is recorded", unlocks.n === 1, String(unlocks.n));
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page.locator(".web-note[data-readonly='true']").waitFor({ timeout: 10000 });
      await page.waitForTimeout(1500);
      check("done without typing: still Verified", (await page.locator(".web-verify-mark").count()) === 1);
      check("done without typing: nothing sent for review", !(await one("SELECT 1 AS x FROM note_lifecycle WHERE doc_id = $1", [docId])));
      await edit.click();
      await page.locator(".web-verify-edit-pop").waitFor();
    }
    await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
    await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
    await until(async () => (await page.locator(".web-note[data-readonly='true']").count()) === 0, "the editor to unlock");
    const line = page.locator(".web-note .cm-line", { hasText: "Welcome aboard" });
    // End only reaches the end of the VISUAL line on a wrapped paragraph, so
    // click just inside the bottom-right of the line box: the caret lands at
    // the true end of the paragraph.
    const lineBox = await line.boundingBox();
    await page.mouse.click(lineBox.x + lineBox.width - 2, lineBox.y + lineBox.height - 4);
    await page.keyboard.type(TYPED);
    await page.locator(".web-verify-badge.is-changed").waitFor({ timeout: 15000 });
    const chip = await page.locator(".web-verify-badge.is-changed").innerText();
    check(`${tag}: Changed since verified · waiting on Priya Nair`, chip.includes("Changed since verified · waiting on Priya Nair"), chip);
    const lc = await one("SELECT state, origin, set_by, message FROM note_lifecycle WHERE doc_id = $1", [docId]);
    check(`${tag}: back to review on the server`, lc?.state === "in_review" && lc.origin === "edited_after_verified" && lc.set_by === owner.id, JSON.stringify(lc));
    check(`${tag}: still editable while editing`, (await page.locator(".web-note[data-readonly='true']").count()) === 0);
    await page.locator(".web-note .cm-content").evaluate((el) => el.blur());
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(SHOTS, `editing-changed-${tag}.png`) });
    check(`${tag}: no sideways scroll while editing`, await noOverflow(page));
    // Take the sentence out again, so the next pass (and its screenshots) starts from the seed text.
    // Measured again: on a phone the sentence wrapped onto a new row.
    const grown = await line.boundingBox();
    await page.mouse.click(grown.x + grown.width - 2, grown.y + grown.height - 4);
    for (let i = 0; i < TYPED.length; i++) await page.keyboard.press("Backspace");
    await until(async () => !(await editorText(page)).includes(TYPED.trim()), "the typed sentence to go");
    await page.waitForTimeout(1500); // let the removal reach the server before the next check
    await page.locator(".web-note .cm-content").evaluate((el) => el.blur());

    if (v.full) {
      const feed = await asPriya(`/api/orgs/${org.id}/needs-review`, { method: "GET" });
      check("Priya's To approve lists it", (feed.body?.items ?? []).some((i) => i.docId === docId && i.request));
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page.waitForTimeout(500);
      check("done after a change: no lock, no button", (await page.locator(".web-verify-edit, .web-verify-done").count()) === 0 && (await page.locator(".web-note[data-readonly='true']").count()) === 0);
    }
    // Priya confirms it: the review ends and the page is locked again.
    const ok = await asPriya(`/api/notes/${docId}/review`, { method: "POST", body: JSON.stringify({ action: "still_accurate" }) });
    check(`${tag}: Priya's Still accurate`, ok.status === 201, JSON.stringify(ok.body));
    const after = await asPriya(`/api/notes/${docId}/verification`, { method: "GET" });
    check(`${tag}: verified and locked again`, after.body?.locked === true && !after.body?.lifecycle);
    await ctx.close();
  }

  // Round 2 proofs on the 1280 light page: the unlock ends with the page, an icon saved on an
  // unlocked page is not refused, and Done right after typing still ends on "Changed since verified".
  {
    const { ctx, page } = await signIn(OWNER, { width: 1280, height: 860, theme: "light" });
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    const unlock = async () => {
      await edit.click();
      await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
      await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
      await until(async () => (await page.locator(".web-note[data-readonly='true']").count()) === 0, "the editor to unlock");
    };
    await unlock();
    // Another page, then back: locked again, and Edit asks again.
    await page.locator(".web-side-nav").getByRole("link", { name: "Home" }).first().click();
    await page.waitForURL((u) => !u.pathname.includes(docId), { timeout: 10000 });
    await page.goBack();
    await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
    await page.locator(".web-note[data-readonly='true']").waitFor({ timeout: 10000 });
    check("navigate away and back: locked again", (await edit.count()) === 1 && (await page.getByRole("button", { name: "Done", exact: true }).count()) === 0);

    await unlock();
    await page.locator(".web-note-icon.is-button").click();
    const picker = page.getByRole("dialog", { name: /^Icon for / });
    await picker.waitFor({ timeout: 5000 });
    await picker.getByRole("button", { name: "Star", exact: true }).click();
    await until(async () => {
      const row = await one("SELECT state, origin FROM note_lifecycle WHERE doc_id = $1", [docId]);
      return row?.state === "in_review";
    }, "the icon change to send the page back to review");
    check("icon on an unlocked page: saved, not refused", (await picker.locator(".web-iconpick-error").count()) === 0);
    const lc = await one("SELECT origin, set_by FROM note_lifecycle WHERE doc_id = $1", [docId]);
    check("icon on an unlocked page: back to review as the editor", lc.origin === "edited_after_verified" && lc.set_by === owner.id, JSON.stringify(lc));
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Done", exact: true }).click().catch(() => {});
    const ok = await asPriya(`/api/notes/${docId}/review`, { method: "POST", body: JSON.stringify({ action: "still_accurate" }) });
    check("Priya's Still accurate after the icon", ok.status === 201);
    await page.reload({ waitUntil: "load" });
    await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });

    // Done within a second of typing: the byline still turns to "Changed since verified".
    await unlock();
    const line = page.locator(".web-note .cm-line", { hasText: "Welcome aboard" });
    const lineBox = await line.boundingBox();
    await page.mouse.click(lineBox.x + lineBox.width - 2, lineBox.y + lineBox.height - 4);
    await page.keyboard.type("!");
    await page.waitForTimeout(250);
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.locator(".web-verify-badge.is-changed").waitFor({ timeout: 8000 });
    check("Done right after typing: Changed since verified", true);
    await ctx.close();
  }

  // A member who can only read the page gets no Edit button.
  {
    const viewer = await one(
      `SELECT u.email FROM "user" u JOIN member m ON m."userId" = u.id
        WHERE m."organizationId" = $1 AND m.role = 'member' AND u.email LIKE '%@testorg.demo' AND u.email <> $2
        ORDER BY u.email LIMIT 1`,
      [org.id, PRIYA.email],
    );
    if (viewer) {
      const { ctx, page } = await signIn({ email: viewer.email, password: "demopass1234" });
      const v = await page.evaluate(async (id) => (await fetch(`/api/notes/${id}/verification`)).json(), docId);
      if (v && v.locked !== undefined && v.canEdit === false) {
        await page.goto(url, { waitUntil: "load" });
        await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
        check(`reader ${viewer.email}: no Edit button`, (await page.locator(".web-verify-edit").count()) === 0);
      } else {
        console.log(`SKIP  reader check (${viewer.email} can ${v?.canEdit ? "edit" : "not open"} the page)`);
      }
      await ctx.close();
    }
  }

  check("no page errors", problems.length === 0, problems.join("\n"));
  console.log(`\nScreenshots in ${SHOTS}`);
} catch (err) {
  console.error(err);
  if (problems.length) console.error(problems.join("\n"));
  exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await db.end().catch(() => {});
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    /* gone */
  }
  process.exit(exitCode);
}
