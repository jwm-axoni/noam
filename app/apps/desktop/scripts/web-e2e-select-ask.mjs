// Browser run for Ask on a selection (picked option B2: highlight text, then
// edit in place).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-select-ask.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`). Skip the seed with
//    WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model
//    key, so the browser answers the two Ask routes itself (status: on; each
//    ask: a scripted answer, suggestions planned against the note's real live
//    revision). The note, its sync, the tracked changes and Keep are real.
// 3. As the demo owner on HR "Remote work":
//    - selecting text adds Ask after Bold, Link and Comment;
//    - Ask opens a box right under the selection with the quick edits and
//      "Ask about the selection…"; the selection stays marked;
//    - "Rewrite clearer" sends the selection with the open docId; the change
//      is drawn in the page (old struck through, new underlined) and the
//      note is unchanged, in the editor and on the server, before Keep;
//    - Keep writes it as one transaction (one undo takes it all back) and
//      it reaches the server; Discard and Esc leave the note untouched;
//      Try again re-asks the same request;
//    - after a teammate's edit INSIDE the selection, Try again asks about the
//      text as it is now (never the old text the server no longer finds),
//      and with the selected text deleted it asks for a new selection;
//    - a stale revision is refused (nothing drawn), and Keep after a
//      teammate's edit is refused in plain words with nothing written;
//    - a plain question is answered in the box, and the rail shows the turn
//      with its quote; the rail's Apply on a pending change writes it (the
//      click is not an outside click that discards it first);
//    - a view-only note offers Ask with answers only, and never Keep, nor
//      Apply in the rail;
//    - dark mode;
//    - at 390 px the bar is Copy | Comment | Ask, 16 px in from the edges, and Ask opens the bottom
//      sheet with the selection pinned as a quote; its edits are the shared
//      diff with Apply / Reject; no horizontal scroll;
//    - answers arrive as an event stream (web-e2e-ask-stream.mjs), and while
//      one is read and written the box shows option C (#266): "Peekaboo ·
//      reading 3 pages" with Stop and the pages on one line, then "Peekaboo ·
//      writing" with the newest words on that same line, the box's height
//      unchanged while they arrive; tracked changes come only from the
//      finished answer. Stop in the box ends the same request the rail's Stop
//      ends; an error mid-answer shows the failure with the helper's current
//      name; a server that answers plain JSON still works; and the five states
//      are shot light and dark (built-<state>[-dark].png), plus the classic
//      bar (the "noam" preset) that the mockup draws.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Fails on any uncaught page error or console error.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-select-ask).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4420).

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayoutOnScreenshots } from "./web-e2e-layout.mjs";
import { streamAskAnswers } from "./web-e2e-ask-stream.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_select_ask";
const PORT = Number(process.env.WEB_E2E_PORT || 4420);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-select-ask");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MODEL = "claude-sonnet-5-5";

const SEL = "Submit receipts within 30 days through the expense tool.";
const CLEARER = "Upload your receipts to the expense tool within 30 days of buying the item. Late receipts aren't paid.";
const CLEARER_2 = "Send your receipts through the expense tool within 30 days of the purchase.";
const SHORTER = "Submit receipts within 30 days.";
const CLEARER_WHY = "Here's a clearer version. It says who uploads the receipts, where they go and the 30-day limit, and adds that late receipts aren't paid.";
// A right-to-left answer long enough to overflow the preview line (#271 review).
const HEBREW =
  "כן, אפשר לעבוד מחוץ לארץ עד ארבעה שבועות בשנה, אם המנהל מאשר זאת מראש ואם אתם זמינים בשעות הליבה של הצוות. כדאי לבדוק גם את מדיניות הנסיעות ואת כללי הביטוח לפני היציאה, ולעדכן את הצוות בלוח השנה המשותף";
// The pages the stream says it reads beyond the cited one (the mockup's three).
const MORE_PAGES = [
  { docId: "stream-travel", title: "Travel policy", relPath: "HR/Policies/Travel policy.md", revision: "r", approved: true },
  { docId: "stream-equipment", title: "Equipment", relPath: "HR/Policies/Equipment.md", revision: "r", approved: true },
];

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
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const problems = [];
let browser;
let exitCode = 0;
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/status of (403|503)/.test(msg.text())) problems.push(`console.error(${label}): ${msg.text()}`);
  });
  checkLayoutOnScreenshots(page, problems, `${label} `);
  return page;
}

/** The pages the last answer in `scope` read, by name: Serenity's quiet Ask folds them into one "N sources" line. */
async function sourceNames(scope) {
  const sources = scope.locator(".web-ask-sources").last();
  const toggle = sources.locator(".web-ask-sources-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  return (await sources.locator(".web-ask-sources-list > li").allInnerTexts()).map((s) => s.trim());
}

/** The scripted answers, keyed by what was asked. */
function scriptedAnswer(body, ctx) {
  const q = body.question;
  const cite = (title) => ({ docId: ctx.ids[title], title, relPath: ctx.paths[title], revision: "r", approved: true });
  const self = { docId: body.docId, title: ctx.titleOf[body.docId] ?? "Remote work", relPath: "", revision: ctx.live, approved: false };
  const edit = (find, replace, revision = ctx.live) => ({ id: `s${ctx.n}`, docId: body.docId, revision, description: "Clearer", edit: { type: "replace", find, replace } });
  if (/so it reads clearer/.test(q)) {
    ctx.clearer = (ctx.clearer ?? 0) + 1;
    return { answer: CLEARER_WHY, citations: [self, cite("Expense reimbursement")], suggestions: [edit(body.selection, ctx.clearer % 2 === 1 ? CLEARER : CLEARER_2)] };
  }
  if (/shorter/.test(q)) return { answer: "", citations: [self], suggestions: [edit(body.selection, SHORTER)] };
  if (/spelling and grammar/.test(q)) {
    // Planned against a revision the page is not at: refused, never drawn.
    return { answer: "", citations: [self], suggestions: [edit(body.selection, "Submit receipts within thirty days through the expense tool.", "0".repeat(64))] };
  }
  if (/^In Hebrew/.test(q)) return { answer: HEBREW, citations: [self] };
  if (/^Explain/.test(q)) {
    // Suggestions too, to prove a view-only note never offers Keep.
    return {
      answer: "This is the window for claiming the stipend: the receipt has to be in within **30 days**. See [[Expense reimbursement]].",
      citations: [self, cite("Expense reimbursement")],
      suggestions: [edit(body.selection, "Something else entirely.")],
    };
  }
  return {
    answer: "Your manager approves the claim, and finance pays it with the next payroll run. See [[Expense reimbursement]].",
    citations: [self, cite("Expense reimbursement")],
  };
}

/** Answer the two Ask routes in the browser (the real server has no key). */
async function answerAskRoutes(page, ctx, asks) {
  await page.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: MODEL, allowed: true } }));
  await page.route("**/api/orgs/*/ask", async (route) => {
    const body = route.request().postDataJSON();
    asks.push(body);
    ctx.n = (ctx.n ?? 0) + 1;
    const live = await page.evaluate((id) => fetch(`/api/notes/${id}/approval`, { credentials: "include" }).then((r) => r.json()), body.docId);
    ctx.live = live.liveRevision;
    await new Promise((r) => setTimeout(r, 500));
    return route.fulfill({ json: { model: MODEL, ...scriptedAnswer(body, ctx) } });
  });
}

async function signIn(context, label) {
  const page = watch(await context.newPage(), label);
  await streamAskAnswers(page);
  await page.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/v\/demo-vault/, { timeout: 20000 });
  return page;
}

/** Select `text` in the open editor the way a person would, by dragging across it. */
// A verified page opens locked (read-only until Edit). Unlock it the way a person does.
async function unlockIfVerified(page) {
  const editBtn = page.getByRole("button", { name: "Edit", exact: true });
  await page.locator(".editor-host .cm-content").waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  if (!(await editBtn.isVisible().catch(() => false))) return;
  await editBtn.click();
  await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
  await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
  await page.waitForFunction(() => !document.querySelector(".web-note[data-readonly='true']"), null, { timeout: 10000 });
}

async function selectText(page, text) {
  // Bring the text on screen first: a mouse selection needs it in the viewport. The note's text scrolls in
  // its nearest scroller (on the web that is the editor's own `.cm-scroller`, under the title), exactly as a
  // wheel over the text would scroll it.
  await page.evaluate((needle) => {
    const root = document.querySelector(".editor-host .cm-content");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement?.closest(".cm-ask-ins, .cm-ask-box-host")) continue;
      if (!n.data.includes(needle)) continue;
      const r = n.parentElement.getBoundingClientRect();
      if (r.top >= 60 && r.bottom <= window.innerHeight - 120) return;
      let el = n.parentElement.parentElement;
      while (el && !(/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight)) el = el.parentElement;
      const sc = el || document.scrollingElement;
      const top = sc === document.scrollingElement ? 0 : sc.getBoundingClientRect().top;
      sc.scrollTop += r.top - top - sc.clientHeight / 3;
      return;
    }
  }, text);
  await page.waitForTimeout(150);
  const box = await page.evaluate((needle) => {
    const root = document.querySelector(".editor-host .cm-content");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement?.closest(".cm-ask-ins, .cm-ask-box-host")) continue;
      const i = n.data.indexOf(needle);
      if (i === -1) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + needle.length);
      const rects = [...r.getClientRects()];
      const a = rects[0];
      const b = rects[rects.length - 1];
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2, bottom: b.bottom };
    }
    return null;
  }, text);
  if (!box) throw new Error(`text not on screen: ${text}`);
  await page.mouse.move(box.x1, box.y1);
  await page.mouse.down();
  await page.mouse.move((box.x1 + box.x2) / 2, box.y2, { steps: 4 });
  await page.mouse.move(box.x2, box.y2, { steps: 4 });
  await page.mouse.up();
  return box;
}

/** The editor's own text (its state, not the DOM, so drawn widgets never count). */
const docText = (page) => page.evaluate(() => document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view?.state.doc.toString() ?? null);
const serverRevision = (page, docId) =>
  page.evaluate((id) => fetch(`/api/notes/${id}/approval`, { credentials: "include" }).then((r) => r.json()).then((j) => j.liveRevision), docId);
async function waitServerRevision(page, docId, want, ms = 10000) {
  const start = Date.now();
  let got;
  while (Date.now() - start < ms) {
    got = await serverRevision(page, docId);
    if (got === want) return true;
    await page.waitForTimeout(250);
  }
  return got;
}

/** A teammate's edit, made in their own editor (so it syncs like typing): `find` becomes `replace`, as a minimal change. */
async function mateEdit(mate, find, replace) {
  await mate.evaluate(
    ([f, r]) => {
      const view = document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view;
      const i = view.state.doc.toString().indexOf(f);
      if (i === -1) throw new Error(`not in the teammate's note: ${f}`);
      // Only the span that differs, as typing over it would change it.
      let head = 0;
      while (head < f.length && head < r.length && f[head] === r[head]) head++;
      let tail = 0;
      while (tail < f.length - head && tail < r.length - head && f[f.length - 1 - tail] === r[r.length - 1 - tail]) tail++;
      view.dispatch({ changes: { from: i + head, to: i + f.length - tail, insert: r.slice(head, r.length - tail) } });
    },
    [find, replace],
  );
}

/**
 * Option C (#266): ask with `start` while the stream is held at "reading", then
 * mid-writing (most of the answer in), and shoot both. Returns what was read.
 */
async function holdStream(page, start, shot) {
  await page.evaluate((more) => Object.assign(window.__askStream, { gate: "reading", writingAfter: 7, extraSources: more }), MORE_PAGES);
  await start();
  await page.waitForFunction(() => window.__askStream.release !== null, null, { timeout: 10000 });
  const box = page.locator(".sel-ask");
  const read = async () =>
    page.evaluate(() => {
      const b = document.querySelector(".sel-ask");
      const p = b?.querySelector(".sel-ask-preview");
      return {
        state: b?.dataset.state,
        height: b?.getBoundingClientRect().height,
        status: b?.querySelector(".sel-ask-status")?.textContent,
        dots: !!b?.querySelector(".sel-ask-status .web-ask-dots"),
        stop: b?.querySelectorAll(".sel-ask-btn.is-stop").length,
        compose: b?.querySelectorAll(".sel-ask-compose").length,
        preview: p?.dataset.preview,
        text: p?.textContent,
        caret: !!p?.querySelector(".web-ask-caret"),
        overflow: p?.dataset.overflow ?? null,
        html: p?.querySelector("span")?.children.length ?? null,
        drawn: document.querySelectorAll(".cm-ask-del, .cm-ask-ins").length,
      };
    });
  await page.mouse.move(900, 700);
  const reading = await read();
  await page.screenshot({ path: join(SHOTS, `${shot}-reading.png`) });
  await page.evaluate(() => {
    window.__askStreamRelease();
    window.__askStream.gate = "writing";
  });
  await page.waitForFunction(() => window.__askStream.release !== null, null, { timeout: 10000 });
  await box.locator('.sel-ask-status[data-ask-status="writing"]').waitFor({ timeout: 5000 });
  const writing = await read();
  await page.screenshot({ path: join(SHOTS, `${shot}-writing.png`) });
  return { reading, writing, read };
}

/**
 * The preview line as it is drawn: its direction, whether it overflows (and on which side it fades), and whether
 * the newest word's box lies inside the line's box, read with a Range over the text (#271 review).
 */
function previewGeometry() {
  const p = document.querySelector(".sel-ask .sel-ask-preview");
  const node = p ? [...(p.querySelector(":scope > span")?.childNodes ?? [])].find((n) => n.nodeType === Node.TEXT_NODE) : null;
  if (!p || !node) return null;
  const text = node.data.trimEnd();
  const range = document.createRange();
  range.setStart(node, text.lastIndexOf(" ") + 1);
  range.setEnd(node, text.length);
  const w = range.getBoundingClientRect();
  const line = p.getBoundingClientRect();
  return {
    dir: getComputedStyle(p).direction,
    overflow: p.dataset.overflow ?? null,
    lastWord: text.slice(text.lastIndexOf(" ") + 1),
    lastInside: w.width > 0 && w.left >= line.left - 0.5 && w.right <= line.right + 0.5,
  };
}

/** Let a held stream finish slowly, reading the box between pieces: its height, and what its line shows. */
async function streamToEnd(page, read) {
  await page.evaluate(() => {
    window.__askStream.chunkMs = 140;
    window.__askStreamRelease();
  });
  const seen = [];
  for (let i = 0; i < 80; i++) {
    const r = await read();
    if (r.state !== "asking") break;
    seen.push(r);
    await page.waitForTimeout(50);
  }
  await page.evaluate(() => Object.assign(window.__askStream, { chunkMs: 30, writingAfter: 1, extraSources: [] }));
  return seen;
}

async function openBox(page, text = SEL) {
  await selectText(page, text);
  const toolbar = page.locator(".cm-comment-toolbar");
  await toolbar.waitFor({ timeout: 5000 });
  await toolbar.getByRole("button", { name: "Ask" }).click();
  const box = page.locator(".sel-ask");
  await box.waitFor({ timeout: 5000 });
  return box;
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const paths = {
    "Remote work": "HR/Policies/Remote work.md",
    "Working hours": "HR/Policies/Working hours.md",
    "Expense reimbursement": "HR/Policies/Expense reimbursement.md",
  };
  const ids = {};
  for (const [title, p] of Object.entries(paths)) ids[title] = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, p])).id;
  const remote = ids["Remote work"];
  const titleOf = Object.fromEntries(Object.entries(ids).map(([t, id]) => [id, t]));
  const ctx = { ids, paths, titleOf, live: "" };
  const noteUrl = (id) => `${ORIGIN}/v/demo-vault/n/${id}`;

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, "owner");
  const asks = [];
  await answerAskRoutes(page, ctx, asks);

  await page.goto(noteUrl(remote), { waitUntil: "load" });
  await unlockIfVerified(page);
  const editor = page.locator(".cm-content[contenteditable='true']");
  await editor.waitFor({ timeout: 20000 });
  await page.waitForFunction((s) => document.querySelector(".cm-content")?.textContent?.includes(s), SEL, { timeout: 15000 });
  const original = await docText(page);
  check("the editor's text is readable from its state", typeof original === "string" && original.includes(SEL));
  check("the selected sentence is in the note exactly once", original.split(SEL).length === 2);
  const originalRev = sha(original);
  check("…and the server holds the same text", (await waitServerRevision(page, remote, originalRev)) === true);

  // ── The toolbar ───────────────────────────────────────────────────────────
  const selBox = await selectText(page, SEL);
  const toolbar = page.locator(".cm-comment-toolbar");
  await toolbar.waitFor({ timeout: 5000 });
  const tools = await toolbar.locator("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
  check("a selection gets Bold, Link, Comment and Ask", JSON.stringify(tools) === JSON.stringify(["Bold", "Link", "Comment", "Ask"]), tools.join(","));
  check("Ask carries the sparkle and its word", (await toolbar.locator(".is-ask svg").count()) === 1 && (await toolbar.locator(".is-ask").innerText()).trim() === "Ask");
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "01-toolbar-ask-1280.png") });

  // ── The box under the selection ───────────────────────────────────────────
  await toolbar.getByRole("button", { name: "Ask" }).click();
  const box = page.locator(".sel-ask");
  await box.waitFor({ timeout: 5000 });
  const bb = await box.boundingBox();
  check("the box opens right under the selected text", bb.y >= selBox.bottom - 1 && bb.y - selBox.bottom < 60, `${bb.y} vs ${selBox.bottom}`);
  check("…inside the page, not over it (a block in the note)", (await page.locator(".cm-content > .cm-ask-box-host .sel-ask").count()) === 1);
  check("the toolbar steps aside", (await page.locator(".cm-comment-toolbar").count()) === 0);
  check("the selected text stays marked", (await page.locator(".cm-ask-sel").allInnerTexts()).join("") === SEL);
  const chips = await box.locator(".sel-ask-chip").allInnerTexts();
  check(
    "the quick edits are chips",
    ["Rewrite clearer", "Make shorter", "Fix spelling and grammar", "Turn into a list"].every((c) => chips.includes(c)),
    chips.join(" | "),
  );
  const input = box.getByRole("textbox", { name: "Ask about the selection" });
  check("…with Ask about the selection… (focused)", (await input.getAttribute("placeholder")) === "Ask about the selection…" && (await input.evaluate((el) => el === document.activeElement)));
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "02-box-chips-1280.png") });

  // ── Rewrite clearer: while it is read and written (option C, #266) ─────────
  const held = await holdStream(page, () => box.locator('[data-chip="clearer"]').click(), "built");
  const { reading: rd, writing: wr } = held;
  check("reading: the status names the helper and the pages it reads, with Stop", rd.state === "asking" && rd.status === "Peekaboo · reading 3 pages" && rd.dots && rd.stop === 1, JSON.stringify(rd));
  check("…and the line under it names them", rd.preview === "pages" && rd.text === "Expense reimbursement · Travel policy · Equipment", rd.text);
  check("…no box to type in, nothing drawn in the page", rd.compose === 0 && rd.drawn === 0);
  check("…and the open page is unchanged", (await docText(page)) === original);
  check("writing: the status says writing, still with Stop", wr.status === "Peekaboo · writing" && !wr.dots && wr.stop === 1, JSON.stringify(wr));
  check("…the line holds the newest words, plain, with the caret", wr.preview === "words" && CLEARER_WHY.startsWith(wr.text) && wr.text.length > 80 && wr.caret && wr.html === 1, wr.text);
  check("…past the line's width, the start fades out on the left", wr.overflow === "ltr");
  const enGeo = await page.evaluate(previewGeometry);
  check("…and the newest word is inside the line (English)", enGeo?.dir === "ltr" && enGeo.lastInside === true && CLEARER_WHY.includes(enGeo.lastWord), JSON.stringify(enGeo));
  check("…one line: the box is as tall as it was while reading", Math.abs(wr.height - rd.height) < 0.5, `${rd.height} vs ${wr.height}`);
  check("…and still nothing is drawn or written", wr.drawn === 0 && wr.compose === 0 && (await docText(page)) === original);
  const during = await streamToEnd(page, held.read);
  const texts = new Set(during.map((r) => r.text));
  const heights = during.map((r) => r.height);
  check("as the words arrive the line changes and the box never grows", during.length >= 3 && texts.size >= 2 && Math.max(...heights) - Math.min(...heights) < 0.5 && Math.abs(heights[0] - wr.height) < 0.5, `${during.length} reads, ${texts.size} texts, ${Math.min(...heights)}–${Math.max(...heights)}`);
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  check("done: the line goes and the tracked changes come", (await box.locator(".sel-ask-preview, .sel-ask-status").count()) === 0 && (await page.locator(".cm-ask-ins").count()) === 1);
  check("…and the finished answer came as a stream", (await page.evaluate(() => window.__askStream.streamed)) >= 1);
  const a0 = asks.at(-1);
  check("the chip sends the selection with the open page", a0.selection === SEL && a0.docId === remote && a0.vaultId === vault.id && a0.question.includes("so it reads clearer"));
  check("the old text is struck through in the page", (await page.locator(".cm-ask-del").allInnerTexts()).join("") === SEL);
  check("the new text is drawn after it", (await page.locator(".cm-ask-ins").allInnerTexts()).join("") === CLEARER);
  const strike = await page.locator(".cm-ask-del").first().evaluate((el) => getComputedStyle(el).textDecorationLine);
  check("…struck through, and the new text underlined", strike.includes("line-through") && (await page.locator(".cm-ask-ins").evaluate((el) => getComputedStyle(el).textDecorationLine)).includes("underline"));
  check("the note is unchanged in the editor before Keep", (await docText(page)) === original);
  await page.waitForTimeout(800);
  check("…and on the server", (await serverRevision(page, remote)) === originalRev);
  // Serenity (the default) draws the request as the drawer's bubble, the actions after it (PR 3a).
  check("the bar: the request, Keep, Discard and Try again", (await box.locator(".sel-ask-question").innerText()) === "Rewrite clearer" && (await box.getByRole("button", { name: "Keep" }).count()) === 1 && (await box.getByRole("button", { name: "Discard" }).count()) === 1 && (await box.getByRole("button", { name: "Try again" }).count()) === 1);
  // Serenity (the default) folds the Used row into one "N sources" line that opens to the names (PR 3a).
  check("…and its sources, the approved one a link", (await box.locator(".web-ask-sources-toggle").innerText()).trim() === "2 sources" && (await sourceNames(box)).join("|") === "Remote work · this page|Expense reimbursement" && (await box.locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Expense reimbursement");
  const boxNow = await box.boundingBox();
  const insBox = await page.locator(".cm-ask-ins").last().boundingBox();
  check("the bar sits under the change", boxNow.y >= insBox.y + insBox.height - 1, `${boxNow.y} vs ${insBox.y + insBox.height}`);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "03-tracked-keep-bar-1280.png") });
  await page.screenshot({ path: join(SHOTS, "built-tracked.png") });

  // ── Keep: one transaction, one undo ───────────────────────────────────────
  await box.getByRole("button", { name: "Keep" }).click();
  await box.waitFor({ state: "detached", timeout: 5000 });
  const kept = await docText(page);
  check("Keep writes the change", kept === original.replace(SEL, CLEARER), kept?.slice(0, 120));
  check("…and draws nothing any more", (await page.locator(".cm-ask-del, .cm-ask-ins, .cm-ask-sel").count()) === 0);
  check("…and it reaches the server", (await waitServerRevision(page, remote, sha(kept))) === true);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "04-after-keep-1280.png") });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+z");
  await page.waitForTimeout(300);
  check("one undo takes the whole Keep back", (await docText(page)) === original);
  check("…on the server too", (await waitServerRevision(page, remote, originalRev)) === true);

  // ── Discard leaves the note untouched ─────────────────────────────────────
  let b2 = await openBox(page);
  await b2.locator('[data-chip="shorter"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  check("Make shorter draws its change", (await page.locator(".cm-ask-ins").innerText()) === SHORTER);
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached", timeout: 5000 });
  check("Discard removes the drawing", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0);
  await page.waitForTimeout(500);
  check("…and leaves the note untouched", (await docText(page)) === original && (await serverRevision(page, remote)) === originalRev);

  // Esc with a change pending is a Discard too.
  b2 = await openBox(page);
  await b2.locator('[data-chip="shorter"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  await page.keyboard.press("Escape");
  await b2.waitFor({ state: "detached", timeout: 5000 });
  check("Esc with a change pending discards it", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0 && (await docText(page)) === original);
  // A click outside closes it the same way.
  b2 = await openBox(page);
  await b2.locator('[data-chip="shorter"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  await page.mouse.click(640, 200);
  await b2.waitFor({ state: "detached", timeout: 5000 });
  check("a click outside discards it", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0 && (await docText(page)) === original);

  // ── Try again re-asks the same request ────────────────────────────────────
  b2 = await openBox(page);
  await b2.locator('[data-chip="clearer"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  const before = asks.length;
  const first = await page.locator(".cm-ask-ins").innerText();
  await b2.getByRole("button", { name: "Try again" }).click();
  await page.waitForFunction((t) => document.querySelector(".cm-ask-ins")?.textContent && document.querySelector(".cm-ask-ins").textContent !== t, first, { timeout: 10000 });
  check("Try again re-asks the same request", asks.length === before + 1 && asks.at(-1).question === asks.at(-2).question && asks.at(-1).selection === SEL);
  check("…and draws the new answer in place of the old", (await page.locator(".cm-ask-ins").count()) === 1 && (await page.locator(".cm-ask-ins").innerText()) !== first);
  check("…the note still untouched", (await docText(page)) === original);
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached" });

  // ── Stale: a revision the page is not at is refused, never drawn ─────────
  b2 = await openBox(page);
  await b2.locator('[data-chip="grammar"]').click();
  await page.locator('.sel-ask[data-state="stale"]').waitFor({ timeout: 10000 });
  check("edits for another revision are refused in plain words", (await b2.locator(".sel-ask-error").innerText()).includes("This page changed after Peekaboo read it"));
  check("…with no spans drawn and no Keep", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0 && (await b2.getByRole("button", { name: "Keep" }).count()) === 0);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "stale-refused-1280.png") });
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached" });

  // ── Keep after a teammate's edit is refused, nothing written ──────────────
  b2 = await openBox(page);
  await b2.locator('[data-chip="clearer"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  const mate = watch(await context.newPage(), "teammate");
  await mate.goto(noteUrl(remote), { waitUntil: "load" });
  await unlockIfVerified(mate);
  await mate.locator(".cm-content[contenteditable='true']").waitFor({ timeout: 20000 });
  await mate.waitForFunction((s) => document.querySelector(".cm-content")?.textContent?.includes(s), "Core hours", { timeout: 15000 });
  await mate.getByText("Core hours are", { exact: false }).first().click();
  await mate.keyboard.press("End");
  await mate.keyboard.type(" (teammate)");
  await page.waitForFunction(() => document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view?.state.doc.toString().includes("(teammate)"), null, { timeout: 15000 });
  const withMate = await docText(page);
  check("the teammate's edit arrives while the change is pending", withMate.includes("(teammate)") && withMate.includes(SEL));
  check("…and the change is still drawn where it was", (await page.locator(".cm-ask-del").allInnerTexts()).join("") === SEL);
  await b2.getByRole("button", { name: "Keep" }).click();
  await b2.locator(".sel-ask-error").waitFor({ timeout: 5000 });
  check("Keep is refused in plain words", (await b2.locator(".sel-ask-error").innerText()).includes("This page changed after Peekaboo read it"));
  check("…and nothing was written", (await docText(page)) === withMate && (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0);
  await mate.close();
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached" });

  // ── Try again after a teammate edits INSIDE the selection ─────────────────
  const SEL_45 = SEL.replace("30 days", "45 days");
  const mate2 = watch(await context.newPage(), "teammate-2");
  await mate2.goto(noteUrl(remote), { waitUntil: "load" });
  await unlockIfVerified(mate2);
  await mate2.locator(".cm-content[contenteditable='true']").waitFor({ timeout: 20000 });
  await mate2.waitForFunction((s) => document.querySelector(".cm-content")?.textContent?.includes(s), SEL, { timeout: 15000 });
  b2 = await openBox(page);
  await b2.locator('[data-chip="clearer"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  await mateEdit(mate2, SEL, SEL_45);
  await page.waitForFunction((s) => document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view?.state.doc.toString().includes(s), SEL_45, { timeout: 15000 });
  await b2.locator(".sel-ask-error").waitFor({ timeout: 5000 });
  check("a teammate's edit inside the selection stops the drawn change", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0 && (await b2.getByRole("button", { name: "Keep" }).count()) === 0);
  const beforeRetry = asks.length;
  await b2.getByRole("button", { name: "Try again" }).click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  check("Try again asks about the selected text as it is now", asks.length === beforeRetry + 1 && asks.at(-1).selection === SEL_45, asks.at(-1).selection);
  check("…with the chip's prompt rebuilt around it", asks.at(-1).question.includes("45 days") && !asks.at(-1).question.includes("30 days"));
  check("…and its change is drawn over the edited text", (await page.locator(".cm-ask-del").allInnerTexts()).join("") === SEL_45);
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached" });
  // The selected text deleted outright: Try again asks for a new selection, and sends nothing.
  b2 = await openBox(page, SEL_45);
  await b2.locator('[data-chip="clearer"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  await mateEdit(mate2, SEL_45, "");
  await page.waitForFunction((s) => !document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view?.state.doc.toString().includes(s), SEL_45, { timeout: 15000 });
  await b2.locator(".sel-ask-error").waitFor({ timeout: 5000 });
  const beforeGone = asks.length;
  await b2.getByRole("button", { name: "Try again" }).click();
  await page.locator('.sel-ask[data-state="gone"]').waitFor({ timeout: 5000 });
  check("with the selected text deleted, Try again asks for a new selection", (await b2.locator(".sel-ask-error").innerText()).includes("Select the text again") && asks.length === beforeGone);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "retry-gone-1280.png") });
  await b2.getByRole("button", { name: "Done" }).click();
  await b2.waitFor({ state: "detached" });
  // Put the sentence back where it was, as the teammate.
  await mate2.evaluate(
    ([orig, sel]) => {
      const view = document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view;
      const text = view.state.doc.toString();
      const at = orig.indexOf(sel);
      const head = orig.slice(Math.max(0, at - 40), at);
      const i = text.indexOf(head);
      if (i === -1) throw new Error("the sentence's neighbour is gone");
      view.dispatch({ changes: { from: i + head.length, insert: sel } });
    },
    [withMate, SEL],
  );
  await page.waitForFunction((s) => document.querySelector(".editor-host .cm-content")?.cmTile?.root?.view?.state.doc.toString().includes(s), SEL, { timeout: 15000 });
  await mate2.close();
  // The teammate's words stay; later checks compare against this baseline.
  await page.waitForTimeout(400);
  const baseline = await docText(page);
  check("the sentence is back where it was", baseline === withMate, baseline?.slice(0, 120));

  // ── Stop in the box (option C, #266): the same request the rail's Stop ends ──
  b2 = await openBox(page);
  await page.evaluate(() => (window.__askStream.gate = "writing"));
  await b2.locator('[data-chip="clearer"]').click();
  await b2.locator('.sel-ask-status[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  const abortedBefore = await page.evaluate(() => window.__askStream.aborted);
  await b2.getByRole("button", { name: "Stop the answer" }).click();
  await page.locator('.sel-ask[data-state="stopped"]').waitFor({ timeout: 5000 });
  check("Stop in the box ends the request", (await page.evaluate(() => window.__askStream.aborted)) === abortedBefore + 1);
  check(
    "…and the box says so quietly, with Try again and Done",
    (await b2.locator(".sel-ask-note.muted").innerText()) === "Stopped before Peekaboo finished. Nothing was changed." &&
      (await b2.locator(".sel-ask-error").count()) === 0 &&
      (await b2.getByRole("button", { name: "Try again" }).count()) === 1 &&
      (await b2.getByRole("button", { name: "Done", exact: true }).count()) === 1,
  );
  check("…the line and Stop are gone, the box to type in is back", (await b2.locator(".sel-ask-preview, .sel-ask-status, .sel-ask-btn.is-stop").count()) === 0 && (await b2.locator(".sel-ask-compose").count()) === 1);
  check("…and nothing was drawn or written", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0 && (await docText(page)) === baseline);
  await page.evaluate(() => window.__askStreamRelease());
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "built-stopped.png") });
  await b2.getByRole("button", { name: "Done", exact: true }).click();
  await b2.waitFor({ state: "detached", timeout: 5000 });

  // ── A right-to-left answer: its newest words stay in view (#271 review) ────
  b2 = await openBox(page);
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "writing", writingAfter: 11 }));
  await b2.getByRole("textbox", { name: "Ask about the selection" }).fill("In Hebrew please");
  await b2.getByRole("textbox", { name: "Ask about the selection" }).press("Enter");
  await page.waitForFunction(() => window.__askStream.release !== null, null, { timeout: 10000 });
  await b2.locator('.sel-ask-status[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  const heGeo = await page.evaluate(previewGeometry);
  check(
    "a Hebrew answer: the line runs right to left, overflows, fades on the right and keeps the newest word inside it",
    heGeo?.dir === "rtl" && heGeo.overflow === "rtl" && heGeo.lastInside === true && HEBREW.includes(heGeo.lastWord),
    JSON.stringify(heGeo),
  );
  await page.mouse.move(900, 700);
  await b2.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: join(SHOTS, "built-writing-rtl.png") });
  await page.evaluate(() => {
    window.__askStream.writingAfter = 1;
    window.__askStreamRelease();
  });
  await page.locator('.sel-ask[data-state="answer"]').waitFor({ timeout: 10000 });
  await b2.getByRole("button", { name: "Done", exact: true }).click();
  await b2.waitFor({ state: "detached", timeout: 5000 });

  // ── A plain question: the answer in the box, the quote in the rail ────────
  // From a server that answers plain JSON (no stream): the box waits with the helper's name and Stop, as before the first page.
  b2 = await openBox(page);
  const q = b2.getByRole("textbox", { name: "Ask about the selection" });
  await page.evaluate(() => (window.__askStream.plain = true));
  const streamedBefore = await page.evaluate(() => window.__askStream.streamed);
  await q.fill("Who approves this?");
  await q.press("Enter");
  await b2.locator('.sel-ask-preview[data-preview="waiting"]').waitFor({ timeout: 5000 });
  check(
    "a plain JSON answer: the box waits with the helper's name, Stop and Thinking…",
    (await b2.locator(".sel-ask-status").innerText()) === "Peekaboo" && (await b2.locator(".sel-ask-btn.is-stop").count()) === 1 && (await b2.locator(".sel-ask-preview").innerText()) === "Thinking…",
  );
  await page.locator('.sel-ask[data-state="answer"]').waitFor({ timeout: 10000 });
  check("…and its answer lands as before, with no stream", (await page.evaluate(() => window.__askStream.streamed)) === streamedBefore && (await b2.locator(".sel-ask-preview").count()) === 0);
  await page.evaluate(() => (window.__askStream.plain = false));
  check("a typed question is sent as typed, with the selection", asks.at(-1).question === "Who approves this?" && asks.at(-1).selection === SEL);
  check("the answer shows in the box", (await b2.locator(".sel-ask-answer").innerText()).includes("Your manager approves the claim") && (await b2.locator(".web-ask-link").innerText()) === "Expense reimbursement");
  check("…with its sources and no Keep", (await b2.locator(".web-ask-sources-toggle").innerText()).trim() === "2 sources" && (await b2.getByRole("button", { name: "Keep" }).count()) === 0);
  check("…which open to the pages by name, the open page first", (await sourceNames(b2)).join("|") === "Remote work · this page|Expense reimbursement" && (await b2.locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Expense reimbursement");
  check("…and the note is untouched", (await docText(page)) === baseline);
  await page.mouse.move(900, 700);
  // The whole box in frame: its answer, Try again and Done, and the box to type in (#271 review).
  await b2.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const inFrame = await b2.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  });
  check("…and the whole box is in frame for the screenshot", inFrame);
  await page.screenshot({ path: join(SHOTS, "05-plain-answer-1280.png") });
  await page.screenshot({ path: join(SHOTS, "built-answer.png") });
  await page.keyboard.press("Escape");
  await b2.waitFor({ state: "detached" });
  await page.locator('[data-drawer-toggle="ask"]').click();
  const panel = page.locator('.web-drawer[data-tab="ask"]');
  await panel.waitFor({ timeout: 5000 });
  const quotes = await panel.locator(".web-ask-quote").allInnerTexts();
  check("the rail shows the selection turns, each with its quote", quotes.length >= 5 && quotes.every((t) => t.includes("Submit receipts within")), String(quotes.length));
  check("…the kept one Applied, the discarded ones Rejected", (await panel.locator(".web-ask-pill", { hasText: "Applied" }).count()) === 1 && (await panel.locator(".web-ask-pill", { hasText: "Rejected" }).count()) >= 3);
  check("…and the one stopped in the box reads Stopped (one conversation)", (await panel.locator(".web-ask-turn .web-ask-note", { hasText: "Stopped" }).count()) === 1);
  await page.screenshot({ path: join(SHOTS, "rail-quotes-1280.png") });

  // ── Stop in the rail while the box waits: the box stays and says so (#263 review) ──
  b2 = await openBox(page);
  await page.evaluate(() => (window.__askStream.gate = "reading"));
  await b2.locator('[data-chip="clearer"]').click();
  const railStop = panel.locator(".web-ask-turn").last().locator(".web-ask-stop");
  await railStop.waitFor({ timeout: 10000 });
  await railStop.click();
  await b2.locator(".sel-ask-note", { hasText: "Stopped before Peekaboo finished. Nothing was changed." }).waitFor({ timeout: 5000 });
  check(
    "Stop in the rail is not an outside click: the box stays, says it stopped and offers Try again",
    (await b2.count()) === 1 && (await b2.getByRole("button", { name: "Try again" }).count()) === 1 && (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0,
  );
  await page.evaluate(() => window.__askStreamRelease());
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "rail-stop-box-1280.png") });
  await b2.getByRole("button", { name: "Done", exact: true }).click();
  await b2.waitFor({ state: "detached", timeout: 5000 });

  // ── Apply in the rail while the change is pending in the page ─────────────
  b2 = await openBox(page);
  await b2.locator('[data-chip="clearer"]').click();
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  const railIns = await page.locator(".cm-ask-ins").innerText();
  const railApply = panel.locator(".web-ask-turn").last().locator(".web-ask-apply");
  check("the rail offers Apply on the pending turn", (await railApply.count()) === 1);
  await railApply.click();
  await b2.waitFor({ state: "detached", timeout: 5000 });
  const railKept = await docText(page);
  // With the rail open the note column is narrower, so the drag may stop a character short: expect what was asked about.
  const railSel = asks.at(-1).selection;
  check("Apply in the rail writes the pending change (the click is not a Discard)", SEL.startsWith(railSel) && railKept === baseline.replace(railSel, railIns), railKept?.slice(0, 120));
  check("…the box closes and nothing is drawn", (await page.locator(".cm-ask-del, .cm-ask-ins, .cm-ask-sel").count()) === 0);
  check("…the turn reads Applied", (await panel.locator(".web-ask-turn").last().locator(".web-ask-pill").innerText()).includes("Applied"));
  check("…and it reaches the server", (await waitServerRevision(page, remote, sha(railKept))) === true);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "rail-apply-1280.png") });
  // Back into the editor for the undo (a click at its centre lands on the drawer's focus instead).
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await page.waitForTimeout(300);
  check("…and one undo takes it back", (await docText(page)) === baseline);
  await page.locator('[data-drawer-toggle="ask"]').click();

  // ── Dark mode ─────────────────────────────────────────────────────────────
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(300);
  await selectText(page, SEL);
  await page.locator(".cm-comment-toolbar").waitFor();
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "dark-toolbar-1280.png") });
  await page.locator(".cm-comment-toolbar").getByRole("button", { name: "Ask" }).click();
  b2 = page.locator(".sel-ask");
  await b2.waitFor();
  const heldDark = await holdStream(page, () => b2.locator('[data-chip="clearer"]').click(), "built-dark");
  check("dark: reading and writing as in light", heldDark.reading.status === "Peekaboo · reading 3 pages" && heldDark.writing.preview === "words" && heldDark.writing.overflow === "ltr");
  await streamToEnd(page, heldDark.read);
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  const dark = await page.evaluate(() => {
    const c = (sel, p) => getComputedStyle(document.querySelector(sel))[p];
    return { box: c(".sel-ask", "backgroundColor"), del: c(".cm-ask-del", "color"), ins: c(".cm-ask-ins", "color"), keep: c(".sel-ask-btn.is-keep", "backgroundColor") };
  });
  const lum = (rgb) => rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).reduce((a, b) => a + b, 0) / 3;
  check("dark mode: the box is dark, the change colours light, Keep inverts", lum(dark.box) < 60 && lum(dark.del) > 140 && lum(dark.ins) > 140 && lum(dark.keep) > 180, JSON.stringify(dark));
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "08-dark-tracked-1280.png") });
  await page.screenshot({ path: join(SHOTS, "built-tracked-dark.png") });
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached" });
  b2 = await openBox(page);
  await b2.getByRole("textbox", { name: "Ask about the selection" }).fill("Who approves this?");
  await b2.getByRole("textbox", { name: "Ask about the selection" }).press("Enter");
  await page.locator('.sel-ask[data-state="answer"]').waitFor({ timeout: 10000 });
  await page.mouse.move(900, 700);
  await b2.evaluate((el) => el.scrollIntoView({ block: "center" }));
  check("dark: the whole answer box is in frame", await b2.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight && el.getBoundingClientRect().top >= 0));
  await page.screenshot({ path: join(SHOTS, "built-answer-dark.png") });
  await page.keyboard.press("Escape");
  await b2.waitFor({ state: "detached" });
  b2 = await openBox(page);
  await page.evaluate(() => (window.__askStream.gate = "writing"));
  await b2.locator('[data-chip="clearer"]').click();
  await b2.locator('.sel-ask-status[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  await b2.getByRole("button", { name: "Stop the answer" }).click();
  await page.locator('.sel-ask[data-state="stopped"]').waitFor({ timeout: 5000 });
  await page.evaluate(() => window.__askStreamRelease());
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "built-stopped-dark.png") });
  await b2.getByRole("button", { name: "Done", exact: true }).click();
  await b2.waitFor({ state: "detached" });
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

  // ── An error mid-answer, with the helper renamed (option C, #266) ──────────
  const helperNow = await page.evaluate(() => fetch("/api/me/helper", { credentials: "include" }).then((r) => r.json()));
  const putHelper = (prefs) =>
    page.evaluate(
      (p) => fetch("/api/me/helper", { method: "PUT", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(p) }).then((r) => r.status),
      prefs,
    );
  const helperBody = ({ name, color, accessory, tone, customInstructions, instructionsDocId }) => ({ name, color, accessory, tone, customInstructions, ...(instructionsDocId ? { instructionsDocId } : {}) });
  check("the helper can be renamed for the run", (await putHelper({ ...helperBody(helperNow), name: "Ziggy" })) === 200);
  await page.reload({ waitUntil: "load" });
  await unlockIfVerified(page);
  await page.waitForFunction((s) => document.querySelector(".cm-content")?.textContent?.includes(s), SEL, { timeout: 15000 });
  b2 = await openBox(page);
  await page.evaluate(() => Object.assign(window.__askStream, { gate: "writing", errorAfter: 3 }));
  await b2.getByRole("textbox", { name: "Ask about the selection" }).fill("Who approves this?");
  await b2.getByRole("textbox", { name: "Ask about the selection" }).press("Enter");
  await b2.locator('.sel-ask-status[data-ask-status="writing"]').waitFor({ timeout: 10000 });
  check("the status follows the helper's name", (await b2.locator(".sel-ask-status").innerText()) === "Ziggy · writing");
  await page.evaluate(() => window.__askStreamRelease());
  await page.locator('.sel-ask[data-state="failed"]').waitFor({ timeout: 10000 });
  check(
    "an error mid-answer drops the line and says what failed, with the helper's name",
    (await b2.locator(".sel-ask-error").innerText()) === "Ziggy couldn't be reached. Try again in a moment." && (await b2.locator(".sel-ask-preview, .sel-ask-status").count()) === 0,
  );
  check("…and nothing was drawn or written", (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0 && (await docText(page)) === baseline);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "built-error.png") });
  await page.evaluate(() => (window.__askStream.errorAfter = null));
  await b2.getByRole("button", { name: "Done", exact: true }).click();
  await b2.waitFor({ state: "detached" });
  check("…and the helper's name is put back", (await putHelper(helperBody(helperNow))) === 200);

  // ── The classic bar the mockup draws (any preset but Serenity): the request, then the status and Stop ──
  await page.evaluate(() => localStorage.setItem("noam-theme-preset", "noam"));
  await page.reload({ waitUntil: "load" });
  await unlockIfVerified(page);
  await page.waitForFunction((s) => document.querySelector(".cm-content")?.textContent?.includes(s), SEL, { timeout: 15000 });
  b2 = await openBox(page);
  const heldClassic = await holdStream(page, () => b2.locator('[data-chip="clearer"]').click(), "classic");
  check(
    "classic bar: the request on the left, the status and Stop on the right, the line under it",
    (await b2.locator(".sel-ask-bar .sel-ask-label-text").innerText()) === "Rewrite clearer" &&
      heldClassic.writing.status === "Peekaboo · writing" &&
      Math.abs(heldClassic.writing.height - heldClassic.reading.height) < 0.5,
  );
  await streamToEnd(page, heldClassic.read);
  await page.locator('.sel-ask[data-state="tracked"]').waitFor({ timeout: 10000 });
  await b2.getByRole("button", { name: "Discard" }).click();
  await b2.waitFor({ state: "detached" });
  await page.evaluate(() => localStorage.removeItem("noam-theme-preset"));

  // ── Read-only: Ask offers answers only, never Keep ────────────────────────
  const hours = ids["Working hours"];
  await db.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES (gen_random_uuid()::text, $1, 'file', $2, 'org', $1, 'locked')`,
    [org.id, hours],
  );
  await page.goto(noteUrl(hours), { waitUntil: "load" });
  await page.locator(".editor-host .cm-content").waitFor({ timeout: 20000 });
  await page.waitForTimeout(1500);
  check("the locked note opens read-only", (await page.locator(".editor-host .cm-content[contenteditable='true']").count()) === 0);
  const hoursText = await docText(page);
  const roSel = hoursText.split("\n").map((l) => l.trim()).find((l) => l.length > 40 && !l.startsWith("#") && !l.includes(":") && !l.startsWith("-") && !l.startsWith(">"));
  check("…with a sentence to select", !!roSel, roSel);
  const roPick = roSel.slice(0, 40).trim();
  await selectText(page, roPick);
  const roBar = page.locator(".cm-comment-toolbar");
  await roBar.waitFor({ timeout: 5000 });
  const roTools = await roBar.locator("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
  check("a view-only note offers Comment and Ask (no Bold or Link)", JSON.stringify(roTools) === JSON.stringify(["Comment", "Ask"]), roTools.join(","));
  await roBar.getByRole("button", { name: "Ask" }).click();
  const roBox = page.locator(".sel-ask");
  await roBox.waitFor();
  const roChips = await roBox.locator(".sel-ask-chip").allInnerTexts();
  check("…with answers only as chips", JSON.stringify(roChips) === JSON.stringify(["Explain this", "Summarize this"]), roChips.join("|"));
  await roBox.locator('[data-chip="explain"]').click();
  await page.locator('.sel-ask[data-state="answer"]').waitFor({ timeout: 10000 });
  check("the answer shows, and never Keep, even with edits in the reply", (await roBox.getByRole("button", { name: "Keep" }).count()) === 0 && (await page.locator(".cm-ask-del, .cm-ask-ins").count()) === 0);
  check("…it says why in plain words", (await roBox.locator(".sel-ask-note").innerText()).includes("You can read this page but not edit it"));
  check("…and the note is untouched", (await docText(page)) === hoursText);
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "06-read-only-1280.png") });
  await page.keyboard.press("Escape");
  await roBox.waitFor({ state: "detached" });
  await page.locator('[data-drawer-toggle="ask"]').click();
  const roPanel = page.locator('.web-drawer[data-tab="ask"]');
  await roPanel.waitFor({ timeout: 5000 });
  const roTurn = roPanel.locator(".web-ask-turn").last();
  await roTurn.locator(".web-ask-changes").waitFor({ timeout: 5000 });
  check("the rail never offers Apply on a view-only note", (await roPanel.locator(".web-ask-apply").count()) === 0 && (await roPanel.locator(".web-ask-reject").count()) === 0);
  check("…and says why in plain words", (await roTurn.locator(".web-ask-changes-note").innerText()).includes("You can read this page but not edit it"));
  await page.mouse.move(900, 700);
  await page.screenshot({ path: join(SHOTS, "readonly-rail-1280.png") });
  await page.locator('[data-drawer-toggle="ask"]').click();

  // ── Phone: Copy | Comment | Ask, then the sheet with the pinned quote ────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, storageState: await context.storageState() });
  const p2 = watch(await phone.newPage(), "phone");
  const phoneAsks = [];
  await answerAskRoutes(p2, ctx, phoneAsks);
  await p2.goto(noteUrl(remote), { waitUntil: "load" });
  await p2.locator(".editor-host .cm-content").waitFor({ timeout: 20000 });
  await p2.waitForFunction((s) => document.querySelector(".cm-content")?.textContent?.includes(s), "Submit receipts within 30 days", { timeout: 15000 });
  const phoneSel = "Submit receipts within 30 days";
  await selectText(p2, phoneSel);
  const pbar = p2.locator(".cm-comment-toolbar");
  await pbar.waitFor({ timeout: 5000 });
  const ptools = await pbar.locator("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
  check("phone: the bar is Copy | Comment | Ask", JSON.stringify(ptools) === JSON.stringify(["Copy", "Comment", "Ask"]), ptools.join(","));
  const pbb = await pbar.boundingBox();
  check("phone: the bar keeps the 16 px gutter at both edges", pbb.x >= 15.5 && pbb.x + pbb.width <= 390 - 15.5, JSON.stringify(pbb));
  await p2.screenshot({ path: join(SHOTS, "phone-bar-390.png") });
  check("phone: no horizontal scroll with the bar", await noOverflow(p2));
  await pbar.getByRole("button", { name: "Ask" }).click();
  const sheet = p2.locator(".web-page-ask-card");
  await sheet.waitFor({ timeout: 5000 });
  check("phone: Ask opens the bottom sheet, not the in-page box", (await p2.locator(".sel-ask").count()) === 0);
  check("phone: the selection toolbar steps aside for the sheet", (await p2.locator(".cm-comment-toolbar").count()) === 0);
  check("phone: the selection is pinned as a quote above the box", (await sheet.locator(".web-page-ask-pinned .web-ask-quote").innerText()).includes(phoneSel));
  check("phone: …with the quick edits and Ask about the selection…", (await sheet.locator(".sel-ask-chip").count()) === 5 && (await sheet.locator("textarea").getAttribute("placeholder")) === "Ask about the selection…");
  const sb = await sheet.boundingBox();
  check("phone: a bottom sheet across the screen", Math.round(sb.x) === 0 && Math.round(sb.width) === 390, JSON.stringify(sb));
  check("phone: no horizontal scroll with the sheet", await noOverflow(p2));
  await p2.screenshot({ path: join(SHOTS, "07-phone-sheet-quote-390.png") });
  await sheet.locator('[data-chip="clearer"]').tap();
  await sheet.locator(".web-ask-changes").waitFor({ timeout: 10000 });
  check("phone: the ask sends the pinned selection", phoneAsks.at(-1).selection === phoneSel && phoneAsks.at(-1).docId === remote);
  check("phone: edits are the shared diff with Apply / Reject, not tracked in the page", (await sheet.locator(".web-ask-apply").count()) === 1 && (await sheet.locator(".web-ask-reject").count()) === 1 && (await p2.locator(".cm-ask-del").count()) === 0);
  check("phone: …and the turn shows its quote", (await sheet.locator(".web-ask-turn .web-ask-quote").innerText()).includes(phoneSel));
  check("phone: no horizontal scroll with the diff", await noOverflow(p2));
  await p2.screenshot({ path: join(SHOTS, "phone-sheet-diff-390.png") });
  await sheet.getByRole("button", { name: "Reject" }).tap();
  await sheet.getByRole("button", { name: "Remove the selection" }).tap();
  check("phone: × unpins the quote, and the page actions come back", (await sheet.locator(".web-page-ask-pinned").count()) === 0 && (await sheet.locator("textarea").getAttribute("placeholder")) === "Ask Peekaboo anything…");
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await sheet.getByRole("button", { name: "Start over" }).tap();
  await p2.keyboard.press("Escape");
  await selectText(p2, phoneSel);
  await p2.locator(".cm-comment-toolbar").getByRole("button", { name: "Ask" }).click();
  await sheet.waitFor();
  await p2.waitForTimeout(300);
  await p2.screenshot({ path: join(SHOTS, "phone-sheet-quote-dark-390.png") });

  // A selection that spans Markdown (a heading's "## " and the line under it) is quoted as plain text,
  // while the ask still sends the exact selected text.
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await p2.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached", timeout: 5000 });
  await selectText(p2, "Equipment");
  await p2.keyboard.press("Home");
  await p2.keyboard.press("Shift+ArrowDown");
  await p2.keyboard.press("Shift+ArrowDown");
  await p2.keyboard.press("Shift+End");
  await p2.locator(".cm-comment-toolbar").getByRole("button", { name: "Ask" }).click();
  await sheet.waitFor();
  const mdQuote = await sheet.locator(".web-page-ask-pinned .web-ask-quote").innerText();
  check("phone: a quote over a heading reads as plain text", mdQuote.includes("Equipment IT ships a laptop") && !mdQuote.includes("#"), mdQuote);
  await sheet.locator('[data-chip="clearer"]').tap();
  await sheet.locator(".web-ask-changes").waitFor({ timeout: 10000 });
  check("phone: …and the ask still sends the selection as written", phoneAsks.at(-1).selection.startsWith("## Equipment\n\nIT ships a laptop"), JSON.stringify(phoneAsks.at(-1).selection));
  const turnQuote = await sheet.locator(".web-ask-turn .web-ask-quote").last().innerText();
  check("phone: …and the turn's quote is plain text too", turnQuote.includes("Equipment IT ships a laptop") && !turnQuote.includes("#"), turnQuote);
  await p2.screenshot({ path: join(SHOTS, "phone-sheet-quote-plain-390.png") });
  await phone.close();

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
