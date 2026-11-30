// Browser run for renaming a verified page (picked option A "Space settings ›
// Verified pages", mockups + parity list in docs/design/rename-review/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-rename-review.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose showcase makes
//    HR "Your first week" (by Priya Nair) a verified page. Skip the seed with
//    WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium at 1280 and 390 px, light and dark: Space settings ›
//    Verified pages (the tab beside Knowledge base, "Send it back to review" by
//    default); the open page's ⋯ › Rename window says the new name goes to Priya
//    Nair; renaming sends the page back to review on the server (note_lifecycle
//    in_review, edited_after_verified, renamed_from = the old path) and the byline
//    says "Changed since verified" with "Renamed from Your first week"; Priya's
//    Inbox row says "Demo Owner renamed it from Your first week". Then the owner
//    switches the space to "Keep it verified": the window says nothing and a
//    rename leaves the page Verified.
// Every screenshot runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-rename-review).
// Fails on any uncaught page error or console error.
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4430).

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

const DATABASE_URL =
  process.env.DATABASE_URL ||
  "postgres://context:context@localhost:5439/context_rename_review";
const PORT = Number(process.env.WEB_E2E_PORT || 4430);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS =
  process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-rename-review");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const PRIYA = { email: "priya@testorg.demo", password: "demopass1234" };
const PAGE = "HR/Onboarding/Your first week.md";
const NEW_NAME = "Your first week at work";

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

function check(name, ok, detail = "") {
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`,
  );
  if (!ok)
    throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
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
if (process.env.WEB_E2E_SKIP_SEED !== "1")
  run(["scripts/demo/seed-demo-org.ts", "--reset"]);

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
    if (Date.now() - start > ms)
      throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );

async function signIn(
  who,
  { width = 1280, height = 860, theme = "light" } = {},
) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    colorScheme: theme,
  });
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem("cbk-theme", t);
    } catch {
      /* ignore */
    }
  }, theme);
  const page = await ctx.newPage();
  page.on("pageerror", (err) =>
    problems.push(`pageerror: ${err.stack || err.message}`),
  );
  page.on("console", (msg) => {
    // A refused write is an expected 4xx in this run; anything else is a failure.
    if (msg.type() === "error" && !/40[349]/.test(msg.text()))
      problems.push(`console.error: ${msg.text()}`);
  });
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return { ctx, page };
}

const moreBtn = (page) =>
  page
    .locator(".web-topbar")
    .getByRole("button", { name: "More", exact: true });

try {
  await waitForHealth();
  const org = await one(
    `SELECT id FROM organization WHERE slug = 'demo-vault'`,
  );
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [
    org.id,
  ]);
  const docId = (
    await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [
      vault.id,
      PAGE,
    ])
  ).id;
  const owner = await one(`SELECT id, name FROM "user" WHERE email = $1`, [
    OWNER.email,
  ]);
  const companyKb = await one(
    `SELECT folder_id FROM knowledge_bases WHERE vault_id = $1 AND group_id IS NULL`,
    [vault.id],
  );
  check("seed: the company space has a knowledge base", !!companyKb);
  const url = `${ORIGIN}/v/demo-vault/n/${docId}`;
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();

  const priya = await signIn(PRIYA);
  const asPriya = (path, init) =>
    priya.page.evaluate(
      async ([p, i]) => {
        const r = await fetch(p, {
          ...i,
          headers: { "content-type": "application/json" },
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      },
      [path, init],
    );
  const start = await asPriya(`/api/notes/${docId}/verification`, {
    method: "GET",
  });
  check("seed: the page is verified and locked", start.body?.locked === true);

  const renameTo = async (page, name) => {
    await moreBtn(page).click();
    await page
      .getByRole("menu", { name: "More", exact: true })
      .getByRole("menuitem", { name: "Rename", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Rename page" });
    await dialog.waitFor({ timeout: 5000 });
    return dialog;
  };
  const currentName = async () =>
    (await one(`SELECT rel_path FROM notes WHERE id = $1`, [docId])).rel_path;
  // Priya confirms the page and the name goes back, so every pass starts from the seed.
  const restore = async () => {
    const ok = await asPriya(`/api/notes/${docId}/review`, {
      method: "POST",
      body: JSON.stringify({ action: "still_accurate" }),
    });
    check(
      "Priya's Still accurate ends the rename's review",
      ok.status === 201,
      JSON.stringify(ok.body),
    );
    await db.query(`UPDATE notes SET rel_path = $2 WHERE id = $1`, [
      docId,
      PAGE,
    ]);
    const after = await asPriya(`/api/notes/${docId}/verification`, {
      method: "GET",
    });
    check(
      "verified and locked again",
      after.body?.locked === true && !after.body?.lifecycle,
    );
  };

  const variants = [
    { width: 1280, theme: "light" },
    { width: 1280, theme: "dark" },
    { width: 390, theme: "light" },
    { width: 390, theme: "dark" },
  ];
  for (const v of variants) {
    const tag = `${v.width}-${v.theme}`;
    const height = v.width < 700 ? 844 : 860;
    const { ctx, page } = await signIn(OWNER, {
      width: v.width,
      height,
      theme: v.theme,
    });
    checkLayoutOnScreenshots(page, problems, `${tag} `);

    // ── Space settings › Verified pages ──────────────────────────────────────
    await page.goto(
      `${ORIGIN}/v/demo-vault/kb/${companyKb.folder_id}/settings`,
      { waitUntil: "load" },
    );
    const tabs = page.getByRole("tablist", { name: "Space settings" });
    await tabs.waitFor({ timeout: 15000 });
    check(
      `${tag}: the tabs`,
      JSON.stringify(await tabs.getByRole("tab").allInnerTexts()) ===
        JSON.stringify(["Knowledge base", "Verified pages"]),
    );
    await tabs.getByRole("tab", { name: "Verified pages" }).click();
    await page.waitForURL(/\/settings\/verified$/, { timeout: 10000 });
    const select = page.getByLabel("When someone renames a verified page");
    await select.waitFor({ timeout: 10000 });
    check(`${tag}: on by default`, (await select.inputValue()) === "review");
    check(
      `${tag}: the two choices`,
      JSON.stringify(await select.locator("option").allInnerTexts()) ===
        JSON.stringify(["Send it back to review", "Keep it verified"]),
    );
    check(
      `${tag}: the Verified pages tab is selected`,
      (await tabs
        .getByRole("tab", { name: "Verified pages" })
        .getAttribute("aria-selected")) === "true",
    );
    await page.screenshot({
      path: join(SHOTS, `space-settings-verified-${tag}.png`),
    });
    check(`${tag}: settings has no sideways scroll`, await noOverflow(page));

    // ── The rename window ────────────────────────────────────────────────────
    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
    const dialog = await renameTo(page, NEW_NAME);
    const note = dialog.locator(".web-rename-note");
    await note.waitFor({ timeout: 10000 });
    const noteText = await note.innerText();
    check(
      `${tag}: the window names the reviewer`,
      noteText.includes("A new name goes to Priya Nair for review") &&
        noteText.includes("Links to the old name stop working."),
      noteText,
    );
    await dialog.getByLabel("Page name").fill(NEW_NAME);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(SHOTS, `rename-window-${tag}.png`) });
    await dialog.getByRole("button", { name: "Rename", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10000 });
    check(
      `${tag}: renamed`,
      (await currentName()) === `HR/Onboarding/${NEW_NAME}.md`,
      await currentName(),
    );
    await page
      .locator(".web-topbar", { hasText: NEW_NAME })
      .waitFor({ timeout: 10000 });
    check(`${tag}: the page shows its new name`, true);
    const lc = await one(
      "SELECT state, origin, set_by, renamed_from, message FROM note_lifecycle WHERE doc_id = $1",
      [docId],
    );
    check(
      `${tag}: back to review on the server, with the old name`,
      lc?.state === "in_review" &&
        lc.origin === "edited_after_verified" &&
        lc.set_by === owner.id &&
        lc.renamed_from === PAGE,
      JSON.stringify(lc),
    );
    const bar = page.locator(".web-verify-renamed");
    await bar.waitFor({ timeout: 10000 });
    check(
      `${tag}: Renamed from Your first week`,
      /^Renamed from Your first week on [A-Z][a-z]{2} \d{1,2}\.$/.test(
        (await bar.innerText()).trim(),
      ),
      await bar.innerText(),
    );
    const chip = await page.locator(".web-verify-badge.is-changed").innerText();
    check(
      `${tag}: Changed since verified · waiting on Priya Nair`,
      chip.includes("Changed since verified · waiting on Priya Nair"),
      chip,
    );
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(SHOTS, `renamed-page-${tag}.png`) });
    check(`${tag}: page has no sideways scroll`, await noOverflow(page));
    await ctx.close();

    // ── Priya's Inbox ───────────────────────────────────────────────────────
    {
      const { ctx: pctx, page: pp } = await signIn(PRIYA, {
        width: v.width,
        height,
        theme: v.theme,
      });
      checkLayoutOnScreenshots(pp, problems, `${tag} inbox `);
      await pp.goto(`${ORIGIN}/v/demo-vault/review`, { waitUntil: "load" });
      const row = pp.locator(".web-inbox-renamed").first();
      await row.waitFor({ timeout: 15000 });
      check(
        `${tag}: the Inbox row says who renamed it, from what`,
        (await row.innerText()).trim() ===
          `${owner.name} renamed it from Your first week`,
        await row.innerText(),
      );
      check(
        `${tag}: the old name is struck`,
        (await row.locator("s").innerText()) === "Your first week",
      );
      const card = pp
        .locator(".web-inbox-row", { has: pp.locator(".web-inbox-renamed") })
        .first();
      check(
        `${tag}: the reviewer confirms it with Still accurate`,
        (await card.getByRole("button", { name: "Still accurate" }).count()) ===
          1 &&
          (await card
            .getByRole("button", { name: "Approve and publish" })
            .count()) === 0,
      );
      await row.scrollIntoViewIfNeeded();
      await pp.mouse.move(0, 0);
      await pp.screenshot({ path: join(SHOTS, `inbox-renamed-${tag}.png`) });
      check(`${tag}: inbox has no sideways scroll`, await noOverflow(pp));
      await pctx.close();
    }
    await restore();
  }

  // ── Turned off: the window says nothing and the page stays Verified ────────
  {
    const { ctx, page } = await signIn(OWNER, {
      width: 1280,
      height: 860,
      theme: "light",
    });
    await page.goto(
      `${ORIGIN}/v/demo-vault/kb/${companyKb.folder_id}/settings/verified`,
      { waitUntil: "load" },
    );
    const select = page.getByLabel("When someone renames a verified page");
    await select.waitFor({ timeout: 15000 });
    await select.selectOption("keep");
    const status = page.locator(".web-svp-status.is-ok");
    await status.waitFor({ timeout: 10000 });
    check(
      "off: saved, and says who changed it",
      /Saved\. Changed by .+ on [A-Z][a-z]{2} \d{1,2}\./.test(
        await status.innerText(),
      ),
      await status.innerText(),
    );
    const row = await one(
      `SELECT renames_need_review FROM space_rename_review WHERE vault_id = $1 AND group_id IS NULL`,
      [vault.id],
    );
    check(
      "off: stored for the company space",
      row?.renames_need_review === false,
    );
    await page.screenshot({
      path: join(SHOTS, "space-settings-off-1280-light.png"),
    });

    await page.goto(url, { waitUntil: "load" });
    await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
    const dialog = await renameTo(page, NEW_NAME);
    await page.waitForTimeout(1200); // the verification read has answered by now
    check(
      "off: the window says nothing about review",
      (await dialog.locator(".web-rename-note").count()) === 0,
    );
    await dialog.getByLabel("Page name").fill(NEW_NAME);
    await dialog.getByRole("button", { name: "Rename", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10000 });
    check(
      "off: renamed",
      (await currentName()) === `HR/Onboarding/${NEW_NAME}.md`,
    );
    check(
      "off: not sent back to review",
      !(await one("SELECT 1 AS x FROM note_lifecycle WHERE doc_id = $1", [
        docId,
      ])),
    );
    await page.waitForTimeout(800);
    check(
      "off: still Verified",
      (await page.locator(".web-verify-mark").count()) === 1 &&
        (await page.locator(".web-verify-renamed").count()) === 0,
    );
    await db.query(`UPDATE notes SET rel_path = $2 WHERE id = $1`, [
      docId,
      PAGE,
    ]);
    await page.goto(
      `${ORIGIN}/v/demo-vault/kb/${companyKb.folder_id}/settings/verified`,
      { waitUntil: "load" },
    );
    await select.waitFor({ timeout: 15000 });
    await select.selectOption("review");
    await page.locator(".web-svp-status.is-ok").waitFor({ timeout: 10000 });
    await ctx.close();
  }

  // ── A member who can't change it sees why ─────────────────────────────────
  {
    const { ctx, page } = await signIn({
      email: "lena@testorg.demo",
      password: "demopass1234",
    });
    await page.goto(`${ORIGIN}/v/demo-vault/space/verified`, {
      waitUntil: "load",
    });
    const select = page.getByLabel("When someone renames a verified page");
    await select.waitFor({ timeout: 15000 });
    check("member: the choice is shown but off", await select.isDisabled());
    check(
      "member: says who can change it",
      (await page.locator(".web-svp-status").innerText()).includes(
        "Only workspace owners and admins can change this.",
      ),
    );
    await page.screenshot({
      path: join(SHOTS, "space-settings-member-1280-light.png"),
    });
    await ctx.close();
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
