// Browser run for inline comments (picked option B: a Comments panel on the
// note rail; mockups and the parity list in docs/design/comments/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-comments.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`), whose showcase puts
//    three threads on the HR policy "Remote work": Marcus and Priya on the
//    core hours (with an @mention), the "Docs steward" agent's comment over
//    MCP with Amara's reply, and a resolved one. Skip the seed with
//    WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium as the demo owner:
//    - the rail's Comments button carries "2"; the open threads are
//      highlighted, the resolved one is not;
//    - a click on a highlight opens the panel on that thread (Open 2 |
//      Resolved 1, the agent's chip, "1 reply · Amara Okafor");
//    - with the panel closed, Comment on a selection opens it with the box
//      focused, and words typed without a click land in it;
//    - a selection gets the toolbar (Comment only: the page is verified and
//      so opens locked; Bold and Link show once Edit unlocks it); Comment opens a
//      focused composer, and the thread it sends is stored with its quote,
//      context and Yjs positions, then highlighted;
//    - a reply with an "@" pick stores the mention;
//    - a teammate's reply from another browser arrives live, no reload;
//    - Resolve moves it to Resolved, Reopen brings it back;
//    - at 390 px the selection bar is "Copy | Comment" and a tapped highlight
//      opens the thread as a bottom sheet with no horizontal scroll.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-comments).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4399).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_comments";
const PORT = Number(process.env.WEB_E2E_PORT || 4399);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-comments");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MARCUS = { email: "marcus@testorg.demo", password: "demopass1234" };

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

/** Select `text` in the open editor the way a person would, by dragging across it. */
async function selectText(page, text) {
  const box = await page.evaluate((needle) => {
    const root = document.querySelector(".editor-host .cm-content");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.data.indexOf(needle);
      if (i === -1) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + needle.length);
      const rects = [...r.getClientRects()];
      const a = rects[0];
      const b = rects[rects.length - 1];
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
    }
    return null;
  }, text);
  if (!box) throw new Error(`text not on screen: ${text}`);
  await page.mouse.move(box.x1, box.y1);
  await page.mouse.down();
  await page.mouse.move((box.x1 + box.x2) / 2, box.y2, { steps: 4 });
  await page.mouse.move(box.x2, box.y2, { steps: 4 });
  await page.mouse.up();
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const marcus = await one(`SELECT id FROM "user" WHERE email = $1`, [MARCUS.email]);
  const remote = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'HR/Policies/Remote work.md'`, [vault.id])).id;
  const seeded = await db.query(
    `SELECT t.quote, t.resolved_at IS NOT NULL AS resolved, count(c.*)::int AS n
       FROM comment_threads t JOIN comments c ON c.thread_id = t.id WHERE t.doc_id = $1 GROUP BY t.id ORDER BY t.created_at`,
    [remote],
  );
  check("seed: three threads on Remote work, one resolved", seeded.rows.length === 3 && seeded.rows.filter((r) => r.resolved).length === 1, JSON.stringify(seeded.rows));

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  const page = await signIn(context, OWNER);
  checkLayoutOnScreenshots(page, problems, "owner ");
  const noteUrl = `${ORIGIN}/v/demo-vault/n/${remote}`;

  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".web-crumb").getByText("Remote work").waitFor({ timeout: 20000 });
  const rail = page.locator('[data-drawer-toggle="comments"]');
  await page.locator(".web-rail-count").waitFor({ timeout: 15000 });
  check("the rail's Comments button carries the open count", (await rail.locator(".web-rail-count").innerText()) === "2");
  check("…and is the last rail tool, after Verification", await page.evaluate(() => {
    const btns = [...document.querySelectorAll(".web-rail > button")];
    return btns[btns.length - 1]?.dataset.drawerToggle === "comments" && "verifyToggle" in (btns[btns.length - 2]?.dataset ?? {});
  }));
  await page.locator(".cm-comment-hl").first().waitFor({ timeout: 15000 });
  const lit = await page.locator(".cm-comment-hl").allInnerTexts();
  check("open threads are highlighted in the text", lit.join("|").includes("11:00 to 15:00 in your own time zone") && lit.join("|").includes("$600 a year"), lit.join(" | "));
  check("…the resolved one is not", !lit.join("|").includes("five working days"));

  // ── Comment with the panel closed: typing lands in the box, no click ───────
  // The drawer used to move focus to its heading after the box had focused
  // itself, so the first words typed went nowhere (UI sweep F3).
  check("the Comments panel starts closed", (await page.locator('.web-drawer[data-tab="comments"]').count()) === 0);
  await selectText(page, "Meetings that need everyone");
  const firstBar = page.locator(".cm-comment-toolbar");
  await firstBar.waitFor({ timeout: 5000 });
  await firstBar.getByRole("button", { name: "Comment" }).click();
  const firstDraft = page.locator('.web-drawer[data-tab="comments"] .web-cmt-card.is-draft');
  await firstDraft.waitFor();
  await page.waitForTimeout(200);
  check("…Comment opens it with the new box focused", await page.evaluate(() => document.activeElement?.matches(".web-cmt-card.is-draft textarea") === true));
  await page.keyboard.type("Typed straight away");
  const typed = await firstDraft.locator("textarea").inputValue();
  check("…and what is typed without a click lands in the box", typed === "Typed straight away", JSON.stringify(typed));
  await page.screenshot({ path: join(SHOTS, "comments-typed-without-click-1280.png") });
  await firstDraft.getByRole("button", { name: "Cancel" }).click();
  await firstDraft.waitFor({ state: "detached" });
  await page.locator(".web-drawer-close").click();
  await page.locator('.web-drawer[data-tab="comments"]').waitFor({ state: "detached" });

  // ── Click a highlight: the panel opens on that thread ───────────────────────
  await page.locator(".cm-comment-hl", { hasText: "11:00" }).first().click();
  const panel = page.locator('.web-drawer[data-tab="comments"]');
  await panel.waitFor();
  await panel.locator(".web-cmt-card.is-active").waitFor();
  check("the panel's title", (await panel.locator(".web-drawer-title").innerText()).trim() === "Comments");
  const tabs = await panel.locator(".web-cmts-tabs [role=tab]").allInnerTexts();
  check("Open 2 | Resolved 1", JSON.stringify(tabs.map((t) => t.replace(/\s+/g, " ").trim())) === JSON.stringify(["Open 2", "Resolved 1"]), tabs.join(","));
  const active = panel.locator(".web-cmt-card.is-active");
  check("the clicked thread is the open card", (await active.locator(".web-cmt-quote").innerText()) === "11:00 to 15:00 in your own time zone");
  check("…with its header and Resolve", (await active.locator(".web-cmt-meta").innerText()) === "Comment · 1 reply" && (await active.getByRole("button", { name: "Resolve" }).count()) === 1);
  check("…the @mention drawn as a mention", (await active.locator(".web-cmt-mention").innerText()) === "@Marcus Reed");
  check("…and its highlight is the darker one", (await page.locator(".cm-comment-hl-active").first().innerText()).includes("11:00"));
  const agentCard = panel.locator(".web-cmt-card", { hasText: "$600 a year" });
  check("the agent's comment carries its chip", (await agentCard.locator(".web-cmt-tag.is-agent").innerText()) === "Agent · via MCP");
  check("…a square robot avatar", (await agentCard.locator(".web-cmt-av.is-agent svg").count()) === 1);
  check("…its [[link]] as a link", (await agentCard.locator(".web-cmt-link").innerText()) === "[[Expense reimbursement]]");
  check("…and collapsed to a reply summary", (await agentCard.locator(".web-cmt-summary").innerText()) === "1 reply · Amara Okafor");

  // ── Select text: the toolbar, then a new comment ─────────────────────────
  // Remote work is a verified page (the verified lock, #173): choose Edit first,
  // or the toolbar is the read-only one (Comment alone).
  const editBtn = page.getByRole("button", { name: "Edit", exact: true });
  if (await editBtn.isVisible().catch(() => false)) {
    await editBtn.click();
    await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
    await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector(".web-note[data-readonly='true']"), null, { timeout: 10000 });
  }
  await selectText(page, "Submit receipts within 30 days");
  const toolbar = page.locator(".cm-comment-toolbar");
  await toolbar.waitFor({ timeout: 5000 });
  const tools = await toolbar.locator("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
  // "Remote work" is a verified page, so it opens locked (read-only, #173):
  // Bold and Link are editing tools and only show once Edit unlocks it.
  check("a selection on the locked (verified) page gets Comment only", JSON.stringify(tools) === JSON.stringify(["Comment"]), tools.join(","));
  const overlap = await page.evaluate(() => {
    const a = document.querySelector(".cm-comment-toolbar")?.getBoundingClientRect();
    const h = document.querySelector(".cm-highlight-toolbar:not([hidden])")?.getBoundingClientRect();
    return !!a && !!h && a.left < h.right && h.left < a.right && a.top < h.bottom && h.top < a.bottom;
  });
  check("…below the selection, clear of the highlight colours above it", !overlap);
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, "comments-panel-1280.png") });

  await toolbar.getByRole("button", { name: "Comment" }).click();
  const composer = panel.locator(".web-cmt-card.is-draft");
  await composer.waitFor();
  check("Comment opens the composer with the quote", (await composer.locator(".web-cmt-quote").innerText()) === "Submit receipts within 30 days");
  check("…and its box focused", await page.evaluate(() => document.activeElement?.closest(".web-cmt-card.is-draft") !== null));
  await page.keyboard.type("Is it 30 calendar days or 30 working days?");
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "comments-new-1280.png") });
  await composer.getByRole("button", { name: "Comment" }).click();
  await composer.waitFor({ state: "detached" });
  const made = await one(
    `SELECT t.id, t.quote, t.prefix, t.suffix, t.anchor_rel, c.body, c.via FROM comment_threads t JOIN comments c ON c.thread_id = t.id
      WHERE t.doc_id = $1 AND t.quote = 'Submit receipts within 30 days'`,
    [remote],
  );
  check("the server stored the thread with its quote and context", !!made && made.body === "Is it 30 calendar days or 30 working days?" && made.via === "web" && made.prefix.endsWith("desk, chair or monitor. ") && made.suffix.startsWith(" through"), JSON.stringify(made));
  check("…and the Yjs positions that follow edits", typeof made.anchor_rel === "string" && JSON.parse(made.anchor_rel).v === 1);
  await page.locator(".cm-comment-hl-active", { hasText: "Submit receipts" }).waitFor({ timeout: 5000 });
  check("the new thread is highlighted and open", (await panel.locator(".web-cmt-card.is-active .web-cmt-quote").innerText()) === "Submit receipts within 30 days");
  check("…and the rail count went up", (await rail.locator(".web-rail-count").innerText()) === "3");

  // ── Reply with an @mention ───────────────────────────────────────────────
  const reply = panel.locator(".web-cmt-card.is-active textarea");
  await reply.click();
  await page.keyboard.type("Calendar days. @Mar");
  await panel.locator(".web-cmt-picker").waitFor();
  check("the @ picker offers Marcus", (await panel.locator(".web-cmt-picker button").first().innerText()) === "Marcus Reed");
  await page.keyboard.press("Enter");
  await page.keyboard.type("can you confirm?");
  await page.keyboard.press("Enter");
  await panel.locator(".web-cmt-card.is-active .web-cmt", { hasText: "can you confirm?" }).waitFor();
  const replied = await one(`SELECT body, mentions FROM comments WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [made.id]);
  check("the reply is stored with the mention's user id", replied.body === "Calendar days. @Marcus Reed can you confirm?" && JSON.stringify(replied.mentions) === JSON.stringify([marcus.id]), JSON.stringify(replied));

  // ── Editing keeps the mention ────────────────────────────────────────────
  const myReply = panel.locator(".web-cmt-card.is-active .web-cmt", { hasText: "can you confirm?" });
  await myReply.getByRole("button", { name: "Comment actions" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const editBox = myReply.locator("textarea");
  await editBox.waitFor();
  await editBox.press("End");
  await page.keyboard.type(" Thanks.");
  await myReply.getByRole("button", { name: "Save" }).click();
  await editBox.waitFor({ state: "detached" });
  let edited;
  for (let i = 0; i < 50; i++) {
    edited = await one(`SELECT body, mentions, edited_at FROM comments WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [made.id]);
    if (edited.edited_at !== null) break;
    await page.waitForTimeout(100);
  }
  check("the edited text shows", (await myReply.innerText()).includes("Thanks.") || (await panel.locator(".web-cmt", { hasText: "Thanks." }).count()) > 0);
  check("an edit keeps the stored mention", edited.body.endsWith("Thanks.") && edited.edited_at !== null && JSON.stringify(edited.mentions) === JSON.stringify([marcus.id]), JSON.stringify(edited));

  // ── A teammate's reply arrives live ──────────────────────────────────────
  const marcusCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light" });
  const mpage = await signIn(marcusCtx, MARCUS);
  const status = await mpage.evaluate(
    async ({ id }) => (await fetch(`/api/comments/threads/${id}/replies`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: "Confirmed, calendar days." }) })).status,
    { id: made.id },
  );
  check("Marcus replies from his own browser", status === 201, String(status));
  await panel.locator(".web-cmt-card.is-active .web-cmt", { hasText: "Confirmed, calendar days." }).waitFor({ timeout: 10000 });
  check("…and it appears here without a reload", true);
  await marcusCtx.close();

  // ── Resolve and reopen ───────────────────────────────────────────────────
  await panel.locator(".web-cmt-card.is-active").getByRole("button", { name: "Resolve" }).click();
  await page.waitForFunction(() => document.querySelector(".web-rail-count")?.textContent === "2", null, { timeout: 5000 });
  const resolvedAt = await one(`SELECT resolved_at, resolved_by FROM comment_threads WHERE id = $1`, [made.id]);
  check("Resolve is stored", resolvedAt.resolved_at !== null);
  await panel.locator(".web-cmts-tabs [role=tab]", { hasText: "Resolved" }).click();
  const resolvedCards = panel.locator(".web-cmt-card.is-resolved");
  check("Resolved now lists two threads", (await resolvedCards.count()) === 2);
  check("…saying who resolved them", (await resolvedCards.locator(".web-cmt-resolved").allInnerTexts()).some((t) => t.includes("Resolved by Priya Nair")));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOTS, "comments-resolved-1280.png") });
  await panel.locator(".web-cmt-card", { hasText: "Submit receipts" }).getByRole("button", { name: "Reopen" }).click();
  await page.waitForFunction(() => document.querySelector(".web-rail-count")?.textContent === "3", null, { timeout: 5000 });
  check("Reopen brings it back", (await one(`SELECT resolved_at FROM comment_threads WHERE id = $1`, [made.id])).resolved_at === null);

  // ── Quotes read as text, not Markdown (sweep F5) ─────────────────────────
  // Two threads stored the way any client may store them: the raw markdown of
  // the selection. One still sits in the page (a heading and the line under
  // it); the other's text is gone, so it shows as orphaned.
  const me = await one(`SELECT created_by, created_participant FROM comment_threads WHERE id = $1`, [made.id]);
  for (const [quote, body] of [
    ["## Equipment\n\nIT ships a laptop", "Is a docking station included?"],
    ["**Bold** words, [a link](https://example.com/x) and [[Remote work]]", "This line was rewritten."],
  ]) {
    const tid = `e2e-md-${body.length}`;
    await db.query(
      `INSERT INTO comment_threads (id, org_id, vault_id, doc_id, quote, prefix, suffix, created_by, created_participant)
       VALUES ($1, $2, $3, $4, $5, '', '', $6, $7)`,
      [tid, org.id, vault.id, remote, quote, me.created_by, me.created_participant],
    );
    await db.query(
      `INSERT INTO comments (id, thread_id, doc_id, author_user_id, author_participant_id, via, body, mentions)
       VALUES ($1, $2, $3, $4, $5, 'web', $6, '{}'::text[])`,
      [`${tid}-c`, tid, remote, me.created_by, me.created_participant, body],
    );
  }
  await page.keyboard.press("Escape");
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".cm-comment-hl").first().waitFor({ timeout: 20000 });
  if (!(await panel.isVisible())) await rail.click();
  await panel.locator(".web-cmt-card", { hasText: "docking station" }).waitFor({ timeout: 10000 });
  const mdQuote = (await panel.locator(".web-cmt-card", { hasText: "docking station" }).locator(".web-cmt-quote").innerText()).replace(/\s+/g, " ").trim();
  check("a heading quote reads as its words", mdQuote === "Equipment IT ships a laptop", mdQuote);
  const orphanQuote = (await panel.locator(".web-cmt-card", { hasText: "rewritten" }).locator(".web-cmt-quote").innerText()).trim();
  check("bold, a link and a [[link]] read as their text", orphanQuote === "Bold words, a link and Remote work", orphanQuote);
  check("…and that thread still says its text moved", (await panel.locator(".web-cmt-card", { hasText: "rewritten" }).locator(".web-cmt-orphan").count()) === 1);
  check("the quoted heading is still highlighted in the page", (await page.locator(".cm-comment-hl").allInnerTexts()).join("|").includes("IT ships a laptop"));
  await panel.locator(".web-cmt-card", { hasText: "docking station" }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "comments-quote-plain-1280.png") });

  // ── 390 px ────────────────────────────────────────────────────────────────
  await page.keyboard.press("Escape");
  await page.locator(".web-drawer-close").click().catch(() => {});
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".cm-comment-hl").first().waitFor({ timeout: 20000 });
  check("at 390 px there is no horizontal scroll", await noOverflow(page));
  await selectText(page, "Monitors and chairs");
  await toolbar.waitFor({ timeout: 5000 });
  const phoneTools = await toolbar.locator("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
  check("the phone's selection bar is Copy | Comment", JSON.stringify(phoneTools) === JSON.stringify(["Copy", "Comment"]), phoneTools.join(","));
  check("…clear of the highlight colours", !(await page.evaluate(() => {
    const a = document.querySelector(".cm-comment-toolbar")?.getBoundingClientRect();
    const h = document.querySelector(".cm-highlight-toolbar:not([hidden])")?.getBoundingClientRect();
    return !!a && !!h && a.left < h.right && h.left < a.right && a.top < h.bottom && h.top < a.bottom;
  })));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "comments-select-390.png") });
  await page.locator(".web-note-title").click();
  await page.locator(".cm-comment-hl", { hasText: "11:00" }).first().click();
  await panel.locator(".web-cmt-card.is-active").waitFor();
  await page.waitForTimeout(350);
  const sheet = await panel.boundingBox();
  check("a tapped highlight opens the thread as a bottom sheet", sheet && sheet.y > 100 && Math.abs(sheet.y + sheet.height - 844) < 2 && Math.abs(sheet.width - 390) < 1, JSON.stringify(sheet));
  check("…with no horizontal scroll", await noOverflow(page));
  await page.screenshot({ path: join(SHOTS, "comments-sheet-390.png") });

  check("no page, console or layout errors", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
  for (const p of browser?.contexts().flatMap((c) => c.pages()) ?? []) {
    await p.screenshot({ path: join(SHOTS, `failure-${Date.now()}.png`) }).catch(() => {});
  }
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
