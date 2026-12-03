// Browser run for the floating "Ask about this page" pill and its card
// (picked option B1: a floating Ask button on every page, like Notion).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-page-ask.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed
//    (server `scripts/demo/seed-demo-org.ts --reset`). Skip the seed with
//    WEB_E2E_SKIP_SEED=1 on a db that has it.
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model
//    key, so the browser answers the two Ask routes itself (status: on; each
//    ask: a scripted answer, suggestions planned against the note's real live
//    revision). The note, its sync, the read tracking and the Apply are real.
// 3. As the demo owner on HR "Remote work":
//    - on a note (never Home) the button is the mascot alone (56 px; 48 px
//      below 700 px), at least 16 px from the corner's edges, and a page
//      scrolled to its end keeps its last line clear of it;
//      floating: no circle, background, border or ring, a hit area of at least
//      44 px, named "Ask about this page"; hovering it shows a speech bubble
//      "Ask Peekaboo anything" (the helper's default name) + the shortcut beside it (and wakes the front card),
//      so does keyboard focus, and the bubble is gone while the card is open;
//    - the first visit records a read (POST /api/notes/:id/reads) with no
//      count; the run then makes that read two hours old with an older text
//      and two saved versions since, and the next visit's card says "3 edits";
//    - Ctrl+J toggles the card from the editor, Esc and a click outside close
//      it; the card has the greeting, the five actions and "Ask Peekaboo anything…";
//    - each action sends its prompt with the open docId (and since: last_read
//      for the changes one); the mascot thinks while answering and cheers after;
//      an answer draws links and the other pages it read as chips;
//    - the checklist's suggestions Apply as one undoable edit;
//    - "Open in panel" continues the SAME conversation in the rail, the pill
//      hides while the rail's Ask is open and Ctrl+J then focuses the panel;
//    - dark mode; reduced motion holds the mascot still and shows the bubble
//      with no animation;
//    - without the Ask routes answered, the card says Ask isn't set up;
//    - at 390 px the button is the same floating mascot and the card a bottom
//      sheet, with no horizontal scroll;
//    - answers arrive as an event stream (the browser's stand-in,
//      web-e2e-ask-stream.mjs): the card's Claude line reads "reading N pages",
//      then "writing" with Stop, and the finished turn is today's; Stop keeps
//      the text marked "Stopped"; under reduced motion the caret does not blink.
//      The three states are shot at 1280 and 390 px, light and dark.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Fails on any uncaught page error or console error.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-page-ask).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4410).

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

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_page_ask";
const PORT = Number(process.env.WEB_E2E_PORT || 4410);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-page-ask");
// The hint the product shows for this platform (pageAskModel.ts pageAskShortcutHint).
const ASK_KEY_HINT = process.platform === "darwin" ? "⌘J" : "Ctrl J";
const WEB_APP_DIR = join(desktopDir, "dist-web");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MODEL = "claude-sonnet-5-5";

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
    // The real server has no model key: "not set up" below is its own answer.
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
/** A turn whose answer is done (not one still being written). */
const DONE_ANSWER = ".web-ask-reply:not(:has(.is-streaming)) .web-ask-answer";
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    // The real server's "not set up" answers are 503s the browser logs on its own.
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
  const self = { docId: body.docId, title: "Remote work", relPath: "HR/Policies/Remote work.md", revision: ctx.live, approved: false };
  if (/^Tell me everything/.test(q)) {
    return { answer: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long answer about remote work.`).join("\n\n"), citations: [self, cite("Working hours")] };
  }
  if (/related to/.test(q)) {
    return {
      answer:
        "Three pages sit close to this one:\n\n[[Working hours]]: the core hours here are its rule for remote days.\n[[Expense reimbursement]]: how the home-office stipend is claimed.\n[[Get a laptop]]: the equipment section points at it.",
      citations: [self, cite("Working hours"), cite("Expense reimbursement"), cite("Get a laptop")],
    };
  }
  if (/since I last read it/.test(q)) {
    return {
      answer:
        "Since you last read it, two hours ago:\n\n**Core hours** moved from 10:00–16:00 to 11:00–15:00 in your own time zone.\n**Home-office stipend** went from a one-time $500 to $600 a year.",
      citations: [self],
    };
  }
  if (/checklist/.test(q)) {
    return {
      answer: "A checklist for someone starting to work remotely: core hours, the stipend and the equipment.",
      citations: [self],
      suggestions: [
        {
          id: "c1",
          docId: body.docId,
          revision: ctx.live,
          description: "Core hours as a task",
          edit: { type: "replace", find: "Core hours are 11:00 to 15:00 in your own time zone.", replace: "- [ ] Keep 11:00 to 15:00 free in your own time zone." },
        },
        {
          id: "c2",
          docId: body.docId,
          revision: ctx.live,
          description: "Receipts as a task",
          edit: { type: "replace", find: "Submit receipts within 30 days through the expense tool.", replace: "\n- [ ] Submit receipts within 30 days through the expense tool." },
        },
        {
          id: "c3",
          docId: body.docId,
          revision: ctx.live,
          description: "Equipment as tasks",
          edit: {
            type: "replace",
            find: "IT ships a laptop within five working days of your start date. Monitors and chairs are bought with the stipend.",
            replace: "- [ ] Check your laptop arrived within five working days of your start date.\n- [ ] Buy a monitor and chair with the stipend.",
          },
        },
      ],
    };
  }
  if (/against the approved pages/.test(q)) {
    return {
      answer: "One statement conflicts with an approved page: this page says the stipend is **$600 a year**, while [[Expense reimbursement]] still caps home-office purchases at $500.",
      citations: [self, cite("Expense reimbursement")],
    };
  }
  if (/^Summarize/.test(q)) {
    return { answer: "Who can work remotely, core hours of 11:00 to 15:00, a $600 yearly stipend, and a laptop within five working days.", citations: [self] };
  }
  return { answer: "Core hours are **11:00 to 15:00** in your own time zone; see [[Working hours]].", citations: [self, cite("Working hours")] };
}

/** Answer the two Ask routes in the browser (the real server has no key). */
async function answerAskRoutes(page, ctx, asks, opts = {}) {
  await page.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: MODEL, allowed: true } }));
  await page.route("**/api/orgs/*/ask", async (route) => {
    const body = route.request().postDataJSON();
    asks.push(body);
    const live = await page.evaluate((id) => fetch(`/api/notes/${id}/approval`, { credentials: "include" }).then((r) => r.json()), body.docId);
    ctx.live = live.liveRevision;
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    return route.fulfill({ json: { model: MODEL, ...scriptedAnswer(body, ctx) } });
  });
}

/** Scroll the open note to its end; then is its last line clear of the mascot? */
async function lastLineClear(page) {
  await page.evaluate(() => {
    const line = [...document.querySelectorAll(".editor-host .cm-line")].pop();
    for (let el = line; el; el = el.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
    }
  });
  await page.waitForTimeout(400);
  return page.evaluate(() => {
    // The last line with text (CodeMirror may keep an empty trailing line).
    const lines = [...document.querySelectorAll(".editor-host .cm-line")].filter((l) => l.textContent.trim());
    const l = lines.pop().getBoundingClientRect();
    const m = document.querySelector(".web-page-ask-pill svg.ask-mascot").getBoundingClientRect();
    const overlap = l.left < m.right && m.left < l.right && l.top < m.bottom && m.top < l.bottom;
    return { clear: !overlap && l.bottom <= m.top, line: { top: l.top, bottom: l.bottom }, mascot: { top: m.top, left: m.left, right: m.right, bottom: m.bottom }, vw: innerWidth, vh: innerHeight };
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

const readResponse = (page, docId, phase) =>
  page.waitForResponse((r) => r.url().endsWith(`/api/notes/${docId}/reads`) && (r.request().postData() || "").includes(`"${phase}"`), { timeout: 15000 });

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const owner = await one(`SELECT id FROM "user" WHERE email = $1`, [OWNER.email]);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const paths = {
    "Remote work": "HR/Policies/Remote work.md",
    "Working hours": "HR/Policies/Working hours.md",
    "Expense reimbursement": "HR/Policies/Expense reimbursement.md",
    "Get a laptop": "IT/Get a laptop.md",
  };
  const ids = {};
  for (const [title, p] of Object.entries(paths)) ids[title] = (await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2`, [vault.id, p])).id;
  const remote = ids["Remote work"];
  const ctx = { ids, paths, live: "" };
  const noteUrl = `${ORIGIN}/v/demo-vault/n/${remote}`;

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, "owner");
  const asks = [];
  await answerAskRoutes(page, ctx, asks, { delayMs: 1200 });

  // ── First visit: the read is recorded, with no count yet ──────────────────
  check("no pill on Home", (await page.locator(".web-page-ask-pill").count()) === 0);
  const firstOpen = readResponse(page, remote, "open");
  await page.goto(noteUrl, { waitUntil: "load" });
  await page.locator(".cm-content").waitFor({ timeout: 20000 });
  const first = await (await firstOpen).json();
  check("the first visit records a read, with no earlier one", first.lastReadAt === null && first.edits === null, JSON.stringify(first));
  const stored = await one(`SELECT seen_sha256 FROM note_reads WHERE user_id = $1 AND doc_id = $2`, [owner.id, remote]);
  const seenText = (await one(`SELECT content FROM note_read_texts WHERE doc_id = $1 AND sha256 = $2`, [remote, stored.seen_sha256])).content;
  check("…with the text the server holds", seenText.includes("Core hours are 11:00 to 15:00") && sha(seenText) === stored.seen_sha256);
  const leave = readResponse(page, remote, "leave");
  await page.locator(".web-side-nav-row", { hasText: "Home" }).first().click();
  await leave;
  check("leaving the note records the view again", true);

  // Two hours later, the page had moved on: the reader last saw an older text,
  // and two saved versions came after it (the live text is a third change).
  const older = seenText
    .replace("Core hours are 11:00 to 15:00", "Core hours are 10:00 to 16:00")
    .replace("The home-office stipend is $600 a year for a desk, chair or monitor.", "Every full-time employee gets a one-time stipend of $500 for a desk, chair or monitor.");
  const v1 = seenText.replace("Core hours are 11:00 to 15:00", "Core hours are 10:00 to 16:00");
  const v2 = seenText.replace("Core hours are 11:00 to 15:00", "Core hours are 10:30 to 15:30");
  check("the older texts differ from the live one", new Set([older, v1, v2, seenText]).size === 4);
  await db.query(`INSERT INTO note_read_texts (doc_id, sha256, content) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [remote, sha(older), older]);
  await db.query(`UPDATE note_reads SET seen_at = now() - interval '2 hours', seen_sha256 = $3 WHERE user_id = $1 AND doc_id = $2`, [owner.id, remote, sha(older)]);
  for (const [text, ago] of [[v1, "90 minutes"], [v2, "60 minutes"]]) {
    await db.query(
      `INSERT INTO note_versions (doc_id, vault_id, content, sha256, cause, author_id, created_at) VALUES ($1, $2, $3, $4, 'idle', $5, now() - $6::interval)`,
      [remote, vault.id, text, sha(text), owner.id, ago],
    );
  }

  // ── Second visit: the pill, and the card's "3 edits" ──────────────────────
  const secondOpen = readResponse(page, remote, "open");
  await page.goto(noteUrl, { waitUntil: "load" });
  // The demo's "Remote work" is verified, so it opens locked: unlock it the way a person does.
  const editBtn = page.getByRole("button", { name: "Edit", exact: true });
  await editBtn.waitFor({ timeout: 20000 });
  check("the verified page opens read-only, with Edit in the top bar", (await page.locator(".cm-content[contenteditable='true']").count()) === 0);
  await editBtn.click();
  await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
  await page.getByRole("button", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
  const editor = page.locator(".cm-content[contenteditable='true']");
  await editor.waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("Core hours are 11:00"), null, { timeout: 15000 });
  const second = await (await secondOpen).json();
  check("the next visit counts 3 edits since the last read", second.edits === 3 && !!second.lastReadAt, JSON.stringify(second));
  const pill = page.locator(".web-page-ask-pill");
  await pill.waitFor();
  const pillShape = await pill.evaluate((el) => {
    const b = el.getBoundingClientRect();
    const m = el.querySelector("svg.ask-mascot").getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      w: b.width,
      h: b.height,
      mw: m.width,
      mh: m.height,
      text: el.innerText.trim(),
      kbd: el.querySelectorAll("kbd").length,
      label: el.getAttribute("aria-label"),
      keys: el.getAttribute("aria-keyshortcuts"),
      title: el.getAttribute("title"),
      bg: cs.backgroundColor,
      bgImage: cs.backgroundImage,
      border: cs.borderTopWidth,
      shadow: cs.boxShadow,
      outline: cs.outlineStyle,
    };
  });
  check("the button: the mascot alone, no label text and no visible shortcut", (await pill.locator("svg.ask-mascot").count()) === 1 && pillShape.text === "" && pillShape.kbd === 0, JSON.stringify(pillShape));
  check(
    "the button: no circle — no background, border or shadow ring, only the mascot",
    pillShape.bg === "rgba(0, 0, 0, 0)" && pillShape.bgImage === "none" && pillShape.border === "0px" && pillShape.shadow === "none" && pillShape.outline === "none",
    JSON.stringify(pillShape),
  );
  check("the button: a 56 px mascot in a hit area of at least 44 px", Math.abs(pillShape.mw - 56) <= 1 && pillShape.w >= 44 && pillShape.h >= 44, JSON.stringify(pillShape));
  check("the button: named, with its shortcuts, and no native tooltip on top of the bubble", pillShape.label === "Ask about this page" && pillShape.keys === "Control+J Meta+J" && pillShape.title === null, JSON.stringify(pillShape));
  const bubble = page.locator(".web-page-ask-bubble");
  const bubbleState = () =>
    bubble.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { opacity: Number(cs.opacity), text: el.textContent, kbd: el.querySelector("kbd")?.textContent, hidden: el.getAttribute("aria-hidden"), x: b.x, right: b.right, y: b.y, bottom: b.bottom, transition: cs.transitionDuration };
    });
  const idleBubble = await bubbleState();
  check("the bubble is not shown at rest, and is hidden from screen readers", idleBubble.opacity === 0 && idleBubble.hidden === "true", JSON.stringify(idleBubble));
  check("the default mascot is Peekaboo (design 2)", (await pill.locator("svg.ask-mascot").getAttribute("data-mascot")) === "2");
  const pillBox = await pill.boundingBox();
  check("the pill sits at the bottom right of the note", pillBox.y + pillBox.height > 860 - 40 && pillBox.x + pillBox.width > 1280 - 120, JSON.stringify(pillBox));
  check("the mascot sits at least 16 px from the bottom and right edges", pillBox.x + pillBox.width <= 1280 - 16 && pillBox.y + pillBox.height <= 860 - 16, JSON.stringify(pillBox));
  await page.mouse.move(400, 400);
  await page.screenshot({ path: join(SHOTS, "pill-idle-1280.png") });
  const endClear = await lastLineClear(page);
  check("scrolled to the end, the note's last line is clear of the mascot", endClear.clear, JSON.stringify(endClear));
  await page.screenshot({ path: join(SHOTS, "pill-end-1280.png") });

  // Hovering the mascot shows the bubble and wakes the front card; it dozes off again on its own.
  await pill.hover();
  await page.waitForFunction(() => document.querySelector(".web-page-ask-pill svg.ask-mascot")?.hasAttribute("data-awake"), null, { timeout: 3000 });
  check("hovering the mascot wakes its front card", true);
  await page.waitForTimeout(250);
  const hoverBubble = await bubbleState();
  check("hovering shows the bubble: Ask Peekaboo anything, with the shortcut", hoverBubble.opacity === 1 && hoverBubble.text === `Ask Peekaboo anything${ASK_KEY_HINT}` && hoverBubble.kbd === ASK_KEY_HINT, JSON.stringify(hoverBubble));
  check("…beside the mascot, on screen", hoverBubble.right <= pillBox.x + 1 && hoverBubble.x >= 0 && hoverBubble.bottom <= pillBox.y + pillBox.height && hoverBubble.y >= pillBox.y - 20, JSON.stringify({ hoverBubble, pillBox }));
  // It grows on hover so it reads as clickable: the mascot, not its hit area,
  // and up and to the left, still clear of the bubble and the screen edge.
  const mascotBox = () => pill.locator("svg.ask-mascot").boundingBox();
  const grown = await mascotBox();
  const pillHovered = await pill.boundingBox();
  check("hovering grows the mascot (about 1.18×)", grown.width > 56 * 1.12 && grown.width < 56 * 1.25, JSON.stringify(grown));
  check("…its hit area stays put", Math.abs(pillHovered.x - pillBox.x) < 0.5 && Math.abs(pillHovered.width - pillBox.width) < 0.5, JSON.stringify({ pillHovered, pillBox }));
  check("…it stays on screen, clear of the bubble", grown.x + grown.width <= 1280 - 8 && grown.y + grown.height <= 860 - 8 && hoverBubble.right <= grown.x + 1, JSON.stringify({ grown, hoverBubble }));
  await page.screenshot({ path: join(SHOTS, "pill-hover-1280.png") });
  await page.mouse.move(400, 400);
  await page.waitForTimeout(350);
  const rested = await mascotBox();
  check("…and shrinks back when the pointer leaves", Math.abs(rested.width - 56) < 0.5, JSON.stringify(rested));
  await page.waitForFunction(() => !document.querySelector(".web-page-ask-pill svg.ask-mascot")?.hasAttribute("data-awake"), null, { timeout: 6000 });
  check("…and it dozes off again", true);

  // ── Ctrl+J, Esc, click outside ────────────────────────────────────────────
  await editor.click();
  await page.keyboard.press("Control+j");
  const card = page.locator(".web-page-ask-card");
  await card.waitFor({ timeout: 5000 });
  check("Ctrl+J in the editor opens the card", (await card.getAttribute("role")) === "dialog");
  check("the greeting", (await card.locator(".web-page-ask-greet").innerText()) === "Hi, I'm Peekaboo. What can I help with on this page?");
  await pill.hover();
  await page.waitForTimeout(300);
  const openHover = await pill.locator("svg.ask-mascot").boundingBox();
  check("with the card open, hovering the mascot does not grow it", Math.abs(openHover.width - 56) < 0.5, JSON.stringify(openHover));
  await page.mouse.move(400, 400);
  const labels = await card.locator(".web-page-ask-action-label").allInnerTexts();
  check(
    "the five page actions, in order",
    JSON.stringify(labels) === JSON.stringify(["Summarize this page", "What changed since I last read it", "Find related pages", "Turn it into a checklist", "Check it against approved pages"]),
    labels.join(" | "),
  );
  check("…with 3 edits beside the changes", (await card.locator('[data-action="changes"] .web-page-ask-action-meta').innerText()) === "3 edits");
  const box = card.getByRole("textbox", { name: "Ask anything about this page" });
  check("the box says Ask Peekaboo anything… and has focus", (await box.getAttribute("placeholder")) === "Ask Peekaboo anything…" && (await box.evaluate((el) => el === document.activeElement)));
  check("Open in panel", (await card.locator(".web-page-ask-link", { hasText: "Open in panel" }).count()) === 1);
  const cardBox = await card.boundingBox();
  check("the card is about 350 px wide, above the pill", Math.abs(cardBox.width - 350) <= 2 && cardBox.y + cardBox.height <= pillBox.y + 1, JSON.stringify(cardBox));
  await page.mouse.move(400, 400);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "card-actions-1280.png") });
  await page.keyboard.press("Control+j");
  await card.waitFor({ state: "detached", timeout: 3000 });
  check("Ctrl+J again closes it", true);
  await page.keyboard.press("Control+j");
  await card.waitFor();
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "detached", timeout: 3000 });
  check("Esc closes it and gives focus back to the pill", await pill.evaluate((el) => el === document.activeElement));
  await page.mouse.move(400, 400);
  await page.waitForTimeout(250);
  const focusBubble = await bubbleState();
  const ring = await pill.evaluate((el) => ({ visible: el.matches(":focus-visible"), outline: getComputedStyle(el).outlineStyle, radius: getComputedStyle(el).borderRadius }));
  check("keyboard focus shows the bubble too", focusBubble.opacity === 1, JSON.stringify(focusBubble));
  check("…and a rounded focus ring, only for keyboard focus", ring.visible && ring.outline === "solid" && ring.radius !== "0px" && ring.radius !== "999px", JSON.stringify(ring));
  await page.screenshot({ path: join(SHOTS, "pill-focus-1280.png") });
  await pill.click();
  await card.waitFor();
  check("no bubble while the card is open", (await page.locator(".web-page-ask-bubble").count()) === 0);
  await page.mouse.click(500, 300);
  await card.waitFor({ state: "detached", timeout: 3000 });
  check("a click outside closes it", true);

  // ── Find related pages: think, then happy, then chips ────────────────────
  await pill.click();
  await card.waitFor();
  await card.locator('[data-action="related"]').click();
  await page.waitForFunction(() => document.querySelector(".web-page-ask-card svg.ask-mascot")?.getAttribute("data-state") === "think", null, { timeout: 3000 });
  check("the mascot thinks while it answers", (await card.locator(".web-ask-reply .muted", { hasText: "Thinking" }).count()) === 1);
  await card.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
  check("…cheers when the answer lands", (await card.locator("svg.ask-mascot").getAttribute("data-state")) === "happy");
  check("the action sent its prompt with the open page", asks[0]?.docId === remote && asks[0]?.vaultId === vault.id && asks[0]?.question.includes('related to "Remote work"') && !asks[0]?.since);
  check("the bubble shows the action's label", (await card.locator(".web-ask-question").innerText()) === "Find related pages");
  check("the related pages are links in the answer", (await card.locator(".web-ask-answer .web-ask-link").allInnerTexts()).join("|") === "Working hours|Expense reimbursement|Get a laptop");
  // Serenity (the default) folds the pages it read into one "N sources" line (PR 3a).
  check("…and one folded line for the pages it read", (await sourceNames(card)).join("|") === "Remote work · this page|Working hours|Expense reimbursement|Get a laptop");
  await page.waitForFunction(() => document.querySelector(".web-page-ask-card svg.ask-mascot")?.getAttribute("data-state") === "idle", null, { timeout: 4000 });
  check("…and settles back to idle", true);
  await page.mouse.move(400, 400);
  await page.screenshot({ path: join(SHOTS, "card-answered-1280.png") });

  // ── What changed since I last read it ─────────────────────────────────────
  await card.getByRole("button", { name: "Start over" }).click();
  await card.locator('[data-action="changes"]').click();
  await card.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
  check("the changes action asks since the last read", asks[1]?.since === "last_read" && asks[1]?.question.startsWith('What changed on the page "Remote work"'));
  await page.screenshot({ path: join(SHOTS, "card-changes-1280.png") });

  // ── Turn it into a checklist: suggestions, Apply, one undo ───────────────
  await card.getByRole("button", { name: "Start over" }).click();
  await card.locator('[data-action="checklist"]').click();
  await card.locator(".web-ask-changes").waitFor({ timeout: 10000 });
  check("the checklist comes back as three numbered changes", (await card.locator(".web-ask-change").count()) === 3 && (await card.locator(".web-ask-pill").innerText()) === "Not applied yet");
  check("nothing in the page changed before Apply", (await editor.innerText()).includes("Core hours are 11:00 to 15:00"));
  await page.screenshot({ path: join(SHOTS, "card-checklist-1280.png") });
  await card.getByRole("button", { name: "Apply changes" }).click();
  await card.locator(".web-ask-pill", { hasText: "Applied" }).waitFor({ timeout: 10000 });
  const applied = await page.evaluate(() => document.querySelector(".cm-content")?.textContent ?? "");
  check("Apply writes the checklist into the page", applied.includes("Keep 11:00 to 15:00 free") && applied.includes("Buy a monitor and chair with the stipend"), applied.slice(0, 200));
  await page.screenshot({ path: join(SHOTS, "card-checklist-applied-1280.png") });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+z");
  await page.waitForTimeout(300);
  const undone = await page.evaluate(() => document.querySelector(".cm-content")?.textContent ?? "");
  check("one undo takes the whole Apply back", undone.includes("Core hours are 11:00 to 15:00") && !undone.includes("Buy a monitor"));

  // ── Open in panel continues the same conversation ─────────────────────────
  if (!(await card.count())) await pill.click();
  const cardTurns = await card.locator(".web-ask-question").allInnerTexts();
  await card.locator(".web-page-ask-link", { hasText: "Open in panel" }).click();
  const panel = page.locator('.web-drawer[data-tab="ask"]');
  await panel.waitFor({ timeout: 5000 });
  check("Open in panel opens the rail's Ask", (await card.count()) === 0);
  check("…with the same conversation", JSON.stringify(await panel.locator(".web-ask-question").allInnerTexts()) === JSON.stringify(cardTurns) && (await panel.locator(".web-ask-pill", { hasText: "Applied" }).count()) === 1, cardTurns.join("|"));
  check("the pill hides while the rail's Ask is open", (await page.locator(".web-page-ask-pill").count()) === 0);
  await editor.click();
  await page.keyboard.press("Control+j");
  check("Ctrl+J then focuses the panel's box", await panel.locator(".web-ask-input").evaluate((el) => el === document.activeElement));
  const panelInput = panel.getByRole("textbox", { name: "Ask about this page" });
  await panelInput.fill("When are core hours?");
  await panelInput.press("Enter");
  await panel.locator(DONE_ANSWER).nth(1).waitFor({ timeout: 10000 });
  check("a follow-up in the panel carries the card's turn as history", asks[3]?.history?.length === 2 && asks[3].history[0].content.includes("checklist"));
  await page.mouse.move(400, 400);
  await page.screenshot({ path: join(SHOTS, "open-in-panel-1280.png") });
  await page.locator('[data-drawer-toggle="ask"]').click();
  await pill.waitFor({ timeout: 5000 });
  await pill.click();
  await card.waitFor();
  check("…and back in the card, the panel's follow-up is there", (await card.locator(".web-ask-question").allInnerTexts()).at(-1) === "When are core hours?");

  // ── The other two actions, and a typed question ──────────────────────────
  for (const [id, needle] of [["check", 'against the approved pages'], ["summarize", "Summarize the page"]]) {
    await card.getByRole("button", { name: "Start over" }).click();
    await card.locator(`[data-action="${id}"]`).click();
    await card.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
    check(`the ${id} action sends its prompt`, asks.at(-1).question.includes(needle) && asks.at(-1).docId === remote);
    if (id === "check") check("the check's answer cites the approved page", (await sourceNames(card)).join("|") === "Remote work · this page|Expense reimbursement");
  }
  await card.getByRole("button", { name: "Start over" }).click();
  await box.fill("Who can work remotely?");
  await box.press("Enter");
  await card.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
  check("a typed question is sent as typed", asks.at(-1).question === "Who can work remotely?" && !asks.at(-1).label);

  // ── Dark mode ─────────────────────────────────────────────────────────────
  await card.getByRole("button", { name: "Start over" }).click();
  await card.locator('[data-action="related"]').click();
  await card.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(2200);
  const darkBg = await card.evaluate((el) => getComputedStyle(el).backgroundColor);
  check("dark mode: the card is dark", /rgb\((\d+), (\d+), (\d+)\)/.test(darkBg) && Number(darkBg.match(/\d+/)[0]) < 60, darkBg);
  const ink = await card.locator("svg.ask-mascot").evaluate((el) => getComputedStyle(el).getPropertyValue("--mascot-front").trim());
  check("dark mode: the mascot takes its dark tokens", ink.length > 0, ink);
  await page.mouse.move(400, 400);
  await page.screenshot({ path: join(SHOTS, "dark-card-answered-1280.png") });
  await card.getByRole("button", { name: "Start over" }).click();
  await page.screenshot({ path: join(SHOTS, "dark-card-actions-1280.png") });
  await page.keyboard.press("Escape");
  await page.screenshot({ path: join(SHOTS, "dark-pill-1280.png") });
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

  // ── The mascot across the theme presets, light and dark ──────────────────
  // Woken (both faces showing), then drawn once per preset and mode with the
  // colours that preset gives it, into one strip.
  await pill.hover();
  await page.waitForFunction(() => document.querySelector(".web-page-ask-pill svg.ask-mascot")?.hasAttribute("data-awake"), null, { timeout: 3000 });
  await page.waitForTimeout(250);
  const presets = await page.evaluate(() => {
    const root = document.documentElement;
    const saved = { preset: root.getAttribute("data-theme-preset"), theme: root.getAttribute("data-theme") };
    const live = document.querySelector(".web-page-ask-pill svg.ask-mascot");
    const art = live.cloneNode(true);
    const names = ["serenity", "graphite", "noam", "paper-ink", "sea", "terracotta", "moss", "minimal", "black"];
    const keys = ["--mascot-front", "--mascot-back", "--mascot-gap", "--mascot-eye", "--mascot-pupil"];
    const probe = document.createElement("span");
    document.body.append(probe);
    const rgb = (value) => {
      probe.style.color = "";
      probe.style.color = value;
      const c = getComputedStyle(probe).color;
      const n = c.match(/[\d.]+/g).map(Number);
      return c.startsWith("color(") ? n.slice(0, 3).map((x) => x * 255) : n.slice(0, 3);
    };
    const lum = ([r, g, b]) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const contrast = (a, b) => {
      const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((p, q) => q - p);
      return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
    };
    const rows = [];
    for (const theme of ["light", "dark"]) {
      for (const preset of names) {
        root.setAttribute("data-theme-preset", preset);
        root.setAttribute("data-theme", theme);
        const cs = getComputedStyle(live);
        const vars = Object.fromEntries(keys.map((k) => [k, cs.getPropertyValue(k).trim()]));
        rows.push({
          theme,
          preset,
          vars,
          pupilOnEye: contrast(vars["--mascot-pupil"], vars["--mascot-eye"]),
          faceOnFront: contrast(vars["--mascot-gap"], vars["--mascot-front"]),
          backOnSurface: contrast(vars["--mascot-back"], vars["--mascot-gap"]),
        });
      }
    }
    probe.remove();
    if (saved.preset) root.setAttribute("data-theme-preset", saved.preset);
    else root.removeAttribute("data-theme-preset");
    if (saved.theme) root.setAttribute("data-theme", saved.theme);
    else root.removeAttribute("data-theme");
    const strip = document.createElement("div");
    strip.id = "mascot-strip";
    strip.style.cssText = "position:fixed;left:0;top:0;z-index:99999;display:grid;grid-template-columns:repeat(8,128px);gap:0;background:#888;font:12px system-ui,sans-serif";
    for (const r of rows) {
      const tile = document.createElement("div");
      tile.style.cssText = `display:flex;flex-direction:column;align-items:center;gap:6px;padding:14px 6px 10px;background:${r.vars["--mascot-gap"]};color:${r.theme === "dark" ? "#bbb" : "#555"}`;
      const svg = art.cloneNode(true);
      svg.setAttribute("width", "84");
      svg.setAttribute("height", "84");
      for (const [k, v] of Object.entries(r.vars)) svg.style.setProperty(k, v);
      const label = document.createElement("span");
      label.textContent = `${r.preset} · ${r.theme}`;
      tile.append(svg, label);
      strip.append(tile);
    }
    document.body.append(strip);
    return rows;
  });
  await page.locator("#mascot-strip").screenshot({ path: join(SHOTS, "mascot-presets.png") });
  await page.evaluate(() => document.getElementById("mascot-strip")?.remove());
  for (const r of presets) console.log(`      ${r.preset}/${r.theme}: front ${r.vars["--mascot-front"]}, pupil on eye ${r.pupilOnEye}, face on front ${r.faceOnFront}, back on surface ${r.backOnSurface}`);
  check("presets: the front card is the accent, ink on Paper & Ink and the grey palettes", presets.every((r) => r.vars["--mascot-front"].length > 0) && new Set(presets.map((r) => r.vars["--mascot-front"])).size >= 10);
  check("presets: the pupils read on the eyes everywhere (≥ 3:1)", presets.every((r) => r.pupilOnEye >= 3), presets.filter((r) => r.pupilOnEye < 3).map((r) => `${r.preset}/${r.theme}`).join(","));
  check("presets: the face and dots read on the front card everywhere (≥ 3:1)", presets.every((r) => r.faceOnFront >= 3));
  check("presets: the back card stands off the surface", presets.every((r) => r.backOnSurface >= 1.4), presets.map((r) => r.backOnSurface).join(","));
  await page.mouse.move(400, 400);

  // ── Not set up (the real server's answer) ─────────────────────────────────
  for (const [w, h, name] of [[1280, 860, "not-set-up-1280.png"], [390, 844, "not-set-up-390.png"]]) {
    const off = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, storageState: await context.storageState() });
    const p = watch(await off.newPage(), `off-${w}`);
    await p.goto(noteUrl, { waitUntil: "load" });
    await p.locator(".cm-content").waitFor({ timeout: 20000 });
    await p.locator(".web-page-ask-pill").click();
    await p.locator(".web-page-ask-card [data-ask-blocked]").waitFor({ timeout: 10000 });
    check(`${w}px: with no model key, the card says Ask isn't set up`, (await p.locator("[data-ask-blocked]").innerText()).includes("isn't set up"));
    check(`${w}px: …the box is disabled and no actions are offered`, (await p.getByRole("textbox", { name: "Ask anything about this page" }).isDisabled()) && (await p.locator(".web-page-ask-action").count()) === 0);
    await p.mouse.move(10, 10);
    await p.screenshot({ path: join(SHOTS, name) });
    check(`${w}px: no horizontal scroll`, await noOverflow(p));
    await off.close();
  }

  // ── Reduced motion holds the mascot still ─────────────────────────────────
  const still = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce", storageState: await context.storageState() });
  const ps = watch(await still.newPage(), "still");
  await ps.goto(noteUrl, { waitUntil: "load" });
  await ps.locator(".web-page-ask-pill").waitFor({ timeout: 20000 });
  await ps.locator(".web-page-ask-pill").hover();
  await ps.waitForTimeout(1200);
  const pose = await ps.locator(".web-page-ask-pill svg.ask-mascot").evaluate((el) => ({
    awake: el.hasAttribute("data-awake"),
    pupils: [...el.querySelectorAll(".ask-mascot-pupil")].map((c) => c.style.transform),
  }));
  check("reduced motion: hover does not wake it and the eyes stay put", !pose.awake && pose.pupils.every((t) => t === "translate(0px, 0px)"), JSON.stringify(pose));
  const stillBubble = await ps.locator(".web-page-ask-bubble").evaluate((el) => ({ opacity: getComputedStyle(el).opacity, transition: getComputedStyle(el).transitionDuration, transform: getComputedStyle(el).transform }));
  // It stands 8 px further out to clear the grown mascot, without sliding there.
  check("reduced motion: the bubble still shows on hover, with no animation", stillBubble.opacity === "1" && stillBubble.transition.split(",").every((t) => parseFloat(t) < 0.01) && stillBubble.transform === "matrix(1, 0, 0, 1, -8, 0)", JSON.stringify(stillBubble));
  const stillMascot = await ps.locator(".web-page-ask-pill svg.ask-mascot").evaluate((el) => ({ width: el.getBoundingClientRect().width, transition: getComputedStyle(el).transitionDuration }));
  check("reduced motion: the mascot still grows on hover, with no bounce", stillMascot.width > 56 * 1.12 && stillMascot.transition.split(",").every((t) => parseFloat(t) < 0.01), JSON.stringify(stillMascot));
  await still.close();

  // ── Streamed answers (option B, a quiet status line) ──────────────────────
  const release = (pg, next = null) =>
    pg.evaluate((g) => {
      const r = window.__askStream.release;
      window.__askStream.release = null;
      window.__askStream.gate = g;
      r?.();
    }, next);
  for (const [width, height] of [[1280, 860], [390, 844]]) {
    for (const scheme of ["light", "dark"]) {
      const sctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: scheme, hasTouch: width < 700, storageState: await context.storageState() });
      const sp = watch(await sctx.newPage(), `stream-${width}-${scheme}`);
      await streamAskAnswers(sp);
      await answerAskRoutes(sp, ctx, []);
      await sp.goto(noteUrl, { waitUntil: "load" });
      await sp.locator(".cm-content").waitFor({ timeout: 20000 });
      if (scheme === "dark") await sp.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await sp.locator(".web-page-ask-pill").click();
      const sc = sp.locator(".web-page-ask-card");
      await sc.waitFor();
      await sp.evaluate(() => (window.__askStream.gate = "reading"));
      const sbox = sc.getByRole("textbox", { name: "Ask anything about this page" });
      await sbox.fill("Can I work from another country?");
      await sbox.press("Enter");
      await sc.locator('[data-ask-status="reading"]').waitFor({ timeout: 10000 });
      const tag = `${width}${scheme === "dark" ? "-dark" : ""}`;
      const line = (await sc.locator(".web-ask-who").innerText()).replace(/\s+/g, " ");
      check(`${tag}: the card's line reads "Peekaboo · reading 1 page" before the first word`, line.includes("Peekaboo · reading 1 page") && (await sc.locator(".web-ask-stop").count()) === 1, line);
      await sp.mouse.move(10, 10);
      await sp.screenshot({ path: join(SHOTS, `built-card-${tag}-reading.png`) });
      await release(sp, "writing");
      await sc.locator('[data-ask-status="writing"]').waitFor({ timeout: 10000 });
      await sc.locator(".web-ask-answer", { hasText: "11:00" }).waitFor({ timeout: 5000 });
      check(`${tag}: then "writing" with Stop, the text so far and no chips`, (await sc.locator(".web-ask-stop").count()) === 1 && (await sc.locator(".web-ask-chip, .web-ask-sources-toggle").count()) === 0);
      await sp.screenshot({ path: join(SHOTS, `built-card-${tag}-writing.png`) });
      await release(sp);
      await sc.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
      // Serenity's quiet card (PR 3a): the helper's line steps aside once it has answered, and the pages fold.
      await sc.locator(".web-ask-sources-toggle").click();
      check(`${tag}: done is today's turn: the helper's line steps aside, the pages it read under the answer`, (await sc.locator(".web-ask-who").count()) === 0 && (await sc.locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Working hours");
      await sp.screenshot({ path: join(SHOTS, `built-card-${tag}-done.png`) });
      check(`${tag}: no horizontal scroll`, await noOverflow(sp));
      await sctx.close();
    }
  }
  // Stop in the card, and reduced motion.
  const rm = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce", storageState: await context.storageState() });
  const rp1 = watch(await rm.newPage(), "stream-still");
  await streamAskAnswers(rp1);
  await answerAskRoutes(rp1, ctx, []);
  await rp1.goto(noteUrl, { waitUntil: "load" });
  await rp1.locator(".cm-content").waitFor({ timeout: 20000 });
  await rp1.locator(".web-page-ask-pill").click();
  const rc = rp1.locator(".web-page-ask-card");
  // Always the turn being answered now, never an earlier one (#263 review E).
  const rLast = () => rc.locator(".web-ask-turn").last();
  await rc.waitFor();
  await rp1.evaluate(() => (window.__askStream.gate = "writing"));
  await rc.getByRole("textbox", { name: "Ask anything about this page" }).fill("Can I work from another country?");
  await rc.getByRole("textbox", { name: "Ask anything about this page" }).press("Enter");
  await rLast().locator(".web-ask-answer", { hasText: "11:00" }).waitFor({ timeout: 10000 });
  const caret = await rLast().locator(".web-ask-caret").evaluate((el) => getComputedStyle(el).animationName);
  check("reduced motion: the caret does not blink", caret === "none", caret);
  const kept = (await rLast().locator(".web-ask-answer").innerText()).trim();
  await rc.getByRole("button", { name: "Stop the answer" }).click();
  await rLast().locator(".web-ask-note", { hasText: "Stopped" }).waitFor({ timeout: 5000 });
  check("Stop in the card keeps the text, marked Stopped, with no chips", (await rLast().locator(".web-ask-answer").innerText()).trim() === kept && (await rc.locator(".web-ask-sources-toggle, .web-ask-stop").count()) === 0, kept);
  check("…and ended the request", (await rp1.evaluate(() => window.__askStream.aborted)) === 1);
  check("…and Start over is offered again", await rc.getByRole("button", { name: "Start over" }).isEnabled());

  // Start over while an answer is written stops it and clears the conversation (#263 review).
  const rbox = rc.getByRole("textbox", { name: "Ask anything about this page" });
  await rp1.evaluate(() => (window.__askStream.gate = "writing"));
  await rbox.fill("Can I work from another country?");
  await rbox.press("Enter");
  // The new turn's own text, never the stopped turn's above it.
  await rc.locator(".web-ask-turn").nth(1).locator(".web-ask-answer", { hasText: "11:00" }).waitFor({ timeout: 10000 });
  check("Start over can be pressed while the answer is written", await rc.getByRole("button", { name: "Start over" }).isEnabled());
  await rc.getByRole("button", { name: "Start over" }).click();
  await rp1.waitForFunction(() => !document.querySelector(".web-page-ask-card .web-ask-turn"), null, { timeout: 5000 });
  check("…it clears the conversation and ends the request", (await rp1.evaluate(() => window.__askStream.aborted)) === 2);
  await rp1.evaluate(() => window.__askStreamRelease());

  // Closing the card does not stop the answer: it is there when the card opens again.
  await rp1.evaluate(() => (window.__askStream.gate = "writing"));
  await rbox.fill("Can I work from another country?");
  await rbox.press("Enter");
  await rLast().locator(".web-ask-answer", { hasText: "11:00" }).waitFor({ timeout: 10000 });
  await rp1.keyboard.press("Escape");
  await rc.waitFor({ state: "detached", timeout: 5000 });
  await rp1.evaluate(() => window.__askStreamRelease());
  await rp1.waitForTimeout(1500);
  await rp1.locator(".web-page-ask-pill").click();
  await rc.waitFor();
  await rc.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
  check(
    "closing the card mid-answer does not stop it: reopened, the whole answer is there, as on the JSON path",
    (await rc.locator(DONE_ANSWER).innerText()).includes("Working hours") && (await rp1.evaluate(() => window.__askStream.aborted)) === 2 && (await rc.locator(".web-ask-sources-toggle").count()) === 1,
  );

  // A long answer keeps its newest text in view in the card's list.
  await rc.getByRole("button", { name: "Start over" }).click();
  await rp1.evaluate(() => Object.assign(window.__askStream, { chunkMs: 20, chunkChars: 30 }));
  await rbox.fill("Tell me everything about remote work");
  await rbox.press("Enter");
  await rLast().locator(".web-ask-answer", { hasText: "Line 25" }).waitFor({ timeout: 20000 });
  const cardFollow = await rp1.evaluate(() => {
    const l = document.querySelector(".web-page-ask-log");
    const c = document.querySelector(".web-page-ask-log .web-ask-caret")?.getBoundingClientRect();
    const b = l.getBoundingClientRect();
    return { overflow: l.scrollHeight - l.clientHeight, inView: c ? c.bottom <= b.bottom + 1 : null };
  });
  check("the card's list follows a long answer's newest text", cardFollow.overflow > 200 && cardFollow.inView === true, JSON.stringify(cardFollow));
  // At the end when it settles: the chips come into view (#263 review B).
  await rLast().locator(".web-ask-sources-toggle").waitFor({ timeout: 20000 });
  const chipInView = async () =>
    rp1.evaluate(() => {
      const l = document.querySelector(".web-page-ask-log").getBoundingClientRect();
      const c = [...document.querySelectorAll(".web-page-ask-log .web-ask-turn")].pop().querySelector(".web-ask-sources-toggle").getBoundingClientRect();
      return c.bottom <= l.bottom + 1 && c.top >= l.top - 1;
    });
  await rp1.waitForTimeout(150);
  check("a reader at the end sees the chips come into view when the answer is done", await chipInView());
  // Scrolled up to read: done leaves them where they were.
  await rc.getByRole("button", { name: "Start over" }).click();
  await rbox.fill("Tell me everything about remote work, again");
  await rbox.press("Enter");
  await rLast().locator(".web-ask-answer", { hasText: "Line 18" }).waitFor({ timeout: 20000 });
  const cardLog = rc.locator(".web-page-ask-log");
  const cardParked = await cardLog.evaluate((el) => (el.scrollTop = Math.max(0, el.scrollTop - 400)));
  await rLast().locator(".web-ask-sources-toggle").waitFor({ timeout: 20000 });
  await rp1.waitForTimeout(150);
  const cardAfter = await cardLog.evaluate((el) => el.scrollTop);
  check("a reader who scrolled up stays where they were when the answer is done", Math.abs(cardAfter - cardParked) < 2 && !(await chipInView()), JSON.stringify({ cardParked, cardAfter }));
  // Before the first word (#263 review B, third pass): an error or Stop while it still says "reading".
  const cardReading = async (q) => {
    await rbox.fill(q);
    await rbox.press("Enter");
    await rLast().locator(".web-ask-who", { hasText: "reading" }).waitFor({ timeout: 10000 });
    await rp1.waitForTimeout(100);
    await cardLog.evaluate((el) => (el.scrollTop = 0));
    await rp1.waitForTimeout(100);
  };
  await rp1.evaluate(() => Object.assign(window.__askStream, { gate: "reading", errorAfter: 0 }));
  await cardReading("Once more, then fail before a word");
  await rp1.evaluate(() => window.__askStreamRelease());
  await rLast().locator(".web-ask-error").waitFor({ timeout: 10000 });
  await rp1.waitForTimeout(150);
  const cardAfterError = await cardLog.evaluate((el) => el.scrollTop);
  check("the card: a reader who scrolled up while it reads stays there when it fails before its first word", cardAfterError < 2, String(cardAfterError));
  await rp1.evaluate(() => Object.assign(window.__askStream, { gate: "reading", errorAfter: null }));
  await cardReading("Once more, then stop before a word");
  await rLast().getByRole("button", { name: "Stop the answer" }).dispatchEvent("click"); // not .click(): that scrolls the button into view first
  await rLast().locator(".web-ask-note", { hasText: "Stopped" }).waitFor({ timeout: 5000 });
  await rp1.waitForTimeout(150);
  const cardAfterStop = await cardLog.evaluate((el) => el.scrollTop);
  check("…and when they press Stop before its first word", cardAfterStop < 2, String(cardAfterStop));
  await rp1.evaluate(() => window.__askStreamRelease());
  await rm.close();

  // ── Phone ─────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, storageState: await context.storageState() });
  const p2 = watch(await phone.newPage(), "phone");
  const phoneAsks = [];
  await streamAskAnswers(p2);
  await answerAskRoutes(p2, ctx, phoneAsks);
  const phoneRead = readResponse(p2, remote, "open");
  await p2.goto(noteUrl, { waitUntil: "load" });
  await p2.locator(".cm-content").waitFor({ timeout: 20000 });
  const phoneEdits = (await (await phoneRead).json()).edits;
  const roundPill = p2.locator(".web-page-ask-pill");
  await roundPill.waitFor();
  const rp = await roundPill.boundingBox();
  const phoneBg = await roundPill.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, border: getComputedStyle(el).borderTopWidth, shadow: getComputedStyle(el).boxShadow }));
  check("phone: the same floating mascot, no circle", rp.width >= 44 && rp.height >= 44 && (await roundPill.innerText()).trim() === "" && phoneBg.bg === "rgba(0, 0, 0, 0)" && phoneBg.border === "0px" && phoneBg.shadow === "none", JSON.stringify({ rp, phoneBg }));
  check("phone: 16 px or more from the screen's right and bottom edges", rp.x + rp.width <= 390 - 16 && rp.y + rp.height <= 844 - 16, JSON.stringify(rp));
  const phoneMascot = await roundPill.locator("svg.ask-mascot").boundingBox();
  check("phone: a 48 px mascot", Math.abs(phoneMascot.width - 48) <= 1, JSON.stringify(phoneMascot));
  check("phone: no bubble at rest (no hover on touch)", (await p2.locator(".web-page-ask-bubble").evaluate((el) => getComputedStyle(el).opacity)) === "0");
  check("phone: …that keeps its name for screen readers", (await roundPill.getAttribute("aria-label")) === "Ask about this page");
  await p2.screenshot({ path: join(SHOTS, "phone-pill-390.png") });
  check("phone: no horizontal scroll", await noOverflow(p2));
  const phoneEnd = await lastLineClear(p2);
  check("phone: scrolled to the end, the note's last line is clear of the mascot", phoneEnd.clear, JSON.stringify(phoneEnd));
  await p2.screenshot({ path: join(SHOTS, "phone-pill-end-390.png") });
  await roundPill.tap();
  const sheet = p2.locator(".web-page-ask-card");
  await sheet.waitFor();
  const sb = await sheet.boundingBox();
  check("phone: the card is a bottom sheet across the screen", Math.round(sb.x) === 0 && Math.round(sb.width) === 390 && Math.round(sb.y + sb.height) === 844, JSON.stringify(sb));
  check("phone: the sheet has its grip and the five actions", (await p2.locator(".web-page-ask-grip").isVisible()) && (await sheet.locator(".web-page-ask-action").count()) === 5);
  check(
    "phone: the sheet takes focus, not its box (a keyboard would cover the actions)",
    (await sheet.evaluate((el) => el === document.activeElement)) && !(await p2.locator(".web-page-ask-card textarea").evaluate((el) => el === document.activeElement)),
  );
  check("phone: the same visit keeps its count", (await sheet.locator('[data-action="changes"] .web-page-ask-action-meta').innerText()) === `${phoneEdits} edits` && phoneEdits === 3, String(phoneEdits));
  await p2.screenshot({ path: join(SHOTS, "phone-sheet-390.png") });
  check("phone: no horizontal scroll with the sheet open", await noOverflow(p2));
  await sheet.locator('[data-action="related"]').tap();
  await sheet.locator(DONE_ANSWER).waitFor({ timeout: 10000 });
  await p2.screenshot({ path: join(SHOTS, "phone-answered-390.png") });
  check("phone: no horizontal scroll with an answer", await noOverflow(p2));
  await p2.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await sheet.getByRole("button", { name: "Start over" }).tap();
  await p2.waitForTimeout(400);
  await p2.screenshot({ path: join(SHOTS, "phone-sheet-dark-390.png") });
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
