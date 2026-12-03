// Browser proof for the verified page and the quiet Ask drawer in the Serenity
// refresh (PR 3a: the byline is option C, the Ask is option B's drawer; the
// picked board and the parity list are in docs/design/serenity-refresh/).
//
//   pnpm --filter desktop build:web && node scripts/web-e2e-verified-serenity.mjs
//
// 1. Seeds a scratch database (WIPES it) with the demo seed, whose HR "Remote
//    work" (by Priya Nair) is verified and locked, and whose sweep leaves a page
//    in review, one overdue and one that needs a check. Skip the seed with
//    WEB_E2E_SKIP_SEED=1 (the last step edits "Your first week", so a second
//    run needs the seed again).
// 2. Starts the real server with WEB_APP_DIR = ./dist-web. It has no model key,
//    so the browser answers the two Ask routes itself, with citations shaped
//    like the server's: the open page sent whole, and passages whose excerpts
//    are cut by the server's own `passageExcerpt` from the demo pages' text.
// 3. Drives headless Chromium as the demo owner, in Serenity:
//    - the byline reads "<initials> By Priya Nair · Verified" and nothing else,
//      at 13 px with a 22 px avatar; the date, verifier and next check are in
//      a light tooltip; no banner, no revision; the properties row steps aside
//      on the read-only verified page and comes back on Edit;
//    - In review, Overdue, Needs a check and "Changed since verified" chips in
//      the palette's own colours;
//    - the drawer at 280 px: the question a soft bubble on the right, the
//      answer plain text with its [[wikilinks]] as links, one folded "N
//      sources" line that opens to the page names (the open page plain, the
//      others links), each link's "Sections used" popover beside it, which
//      the keyboard opens and Escape closes, and a section that opens its
//      page; no number badges, no revision ids, no chips; a pill box with a
//      round send button; suggested changes still drawn and readable; a source
//      with eight sections low in the drawer keeps its popover above the box
//      and its foot clickable, shortened (scrolling) in a short window;
//    - the floating card, its phone sheet and the box under a selection share
//      the look (the selection box's request as the bubble, its actions after
//      the answer, the same pill);
//    - text and an empty box's placeholder at 4.5:1, and the send button at
//      3:1, against what is really drawn behind them (the frosted drawer's own
//      layer composited over the page), light and dark, at the default glass
//      and at Clear;
//    - 1280 and 390 px, light and dark, whole-screen 2x screenshots, and the
//      side by side with the picked board.
// Every screenshot also runs the shared layout check (web-e2e-layout.mjs).
// Fails on any uncaught page error or console error.
// Saves screenshots to WEB_E2E_SHOTS (default <tmpdir>/noam-web-e2e-verified-serenity).
//
// Env: DATABASE_URL (a scratch db; it is WIPED), WEB_E2E_PORT (4450).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chunkMarkdown } from "../../../packages/contracts/src/chunks.js";
import { passageExcerpt } from "../../../packages/contracts/src/excerpt.js";
import { checkLayoutOnScreenshots, layoutProblems } from "./web-e2e-layout.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const repoDir = join(desktopDir, "..", "..", "..");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_verified_serenity";
const PORT = Number(process.env.WEB_E2E_PORT || 4450);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-verified-serenity");
const WEB_APP_DIR = join(desktopDir, "dist-web");
const MOCKUP = join(repoDir, "docs", "design", "serenity-refresh", "pr3-r2-verified-light.png");
const OWNER = { email: "demo-owner@example.invalid", password: "demopass1234" };
const MODEL = "claude-sonnet-5-5";

if (!existsSync(join(WEB_APP_DIR, "index.html"))) {
  console.error("dist-web/index.html is missing; run `pnpm build:web` first");
  process.exit(1);
}

let passes = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
  passes++;
}

function run(args) {
  const r = spawnSync("pnpm", ["exec", "tsx", ...args], { cwd: serverDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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

/**
 * Every visible text run under `selector` whose colour falls under 4.5:1
 * against what is drawn behind it: each ancestor's background composited from
 * the page down, a frosted surface's own ::before layer included (the drawer
 * and the top bar carry their glass there). Behind the drawer there is only
 * the page's opaque paper (the note reflows beside it), so a blur of it is the
 * paper itself. Disabled controls are left out, as WCAG leaves them out; an
 * empty box's placeholder is measured, since it is all the box says. Also
 * returns the send button's contrast (3:1 for an icon).
 */
const contrastProblems = (page, selector) =>
  page.evaluate((sel) => {
    const parse = (c) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) {
        const srgb = c.match(/color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/);
        if (srgb) return [srgb[1] * 255, srgb[2] * 255, srgb[3] * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
        return null;
      }
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    };
    const over = (top, under) => {
      const a = top[3];
      return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
    };
    const lum = ([r, g, b]) => {
      const f = (v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    const bgOf = (el) => {
      const chain = [];
      for (let a = el; a; a = a.parentElement) chain.push(a);
      let bg = [255, 255, 255, 1];
      for (const a of chain.reverse()) {
        const c = parse(getComputedStyle(a).backgroundColor);
        if (c && c[3] > 0) bg = over(c, bg);
        const before = getComputedStyle(a, "::before");
        if (before.content !== "none" && before.position === "absolute") {
          const g = parse(before.backgroundColor);
          if (g && g[3] > 0) bg = over(g, bg);
        }
      }
      return bg;
    };
    const out = [];
    let checked = 0;
    let min = Infinity;
    let sends = null;
    const placeholders = [];
    for (const root of document.querySelectorAll(sel)) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent.trim()) continue;
        const el = n.parentElement;
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (el.closest("[disabled], [aria-disabled=true]")) continue;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || el.closest("[aria-hidden=true]")) continue;
        if (Number(cs.opacity) < 1) continue;
        const fg = parse(cs.color);
        if (!fg) continue;
        const bg = bgOf(el);
        const k = ratio(over(fg, bg), bg);
        checked++;
        min = Math.min(min, k);
        if (k < 4.5) out.push(`${k.toFixed(2)}:1 "${n.textContent.trim().slice(0, 40)}" (${el.className || el.tagName})`);
      }
      // An empty box's placeholder is the only words it shows, so it is measured too (on the box's own fill).
      for (const box of root.querySelectorAll("textarea[placeholder], input[placeholder]")) {
        if (box.value || box.disabled || box.getClientRects().length === 0) continue;
        const fg = parse(getComputedStyle(box, "::placeholder").color);
        if (!fg) continue;
        const bg = bgOf(box);
        const k = ratio(over(fg, bg), bg);
        checked++;
        min = Math.min(min, k);
        placeholders.push(k.toFixed(2));
        if (k < 4.5) out.push(`${k.toFixed(2)}:1 placeholder "${box.placeholder.slice(0, 40)}"`);
      }
    }
    // The round send button, when it is on: its arrow on its fill, and its fill on the pill.
    const sendButtons = sel.split(",").map((s) => `${s.trim()} .web-ask-send:not(:disabled)`).join(", ");
    for (const b of document.querySelectorAll(sendButtons)) {
      const fill = over(parse(getComputedStyle(b).backgroundColor), bgOf(b.parentElement));
      const arrow = ratio(over(parse(getComputedStyle(b).color), fill), fill);
      const edge = ratio(fill, bgOf(b.parentElement));
      sends = `send ${arrow.toFixed(2)}:1 arrow, ${edge.toFixed(2)}:1 edge`;
      if (arrow < 3 || edge < 3) out.push(`send button ${sends}`);
    }
    return { out, checked, min: Number.isFinite(min) ? min.toFixed(2) : null, sends, placeholders };
  }, selector);
/** A contrast result in words, for the log: the lowest text ratio, how many runs, the placeholders' and the send button's. */
const says = (r) =>
  r.out.join(" | ") ||
  `lowest ${r.min}:1 over ${r.checked} runs${r.placeholders.length ? `; placeholder ${r.placeholders.join(", ")}:1` : ""}${r.sends ? `; ${r.sends}` : ""}`;

const setTheme = (page, mode) => page.evaluate((m) => document.documentElement.setAttribute("data-theme", m), mode);

/** A screenshot of the page's head (title and byline), with room for the tooltip under it. */
async function headShot(page, file) {
  const b = await page.locator(".web-note-head").boundingBox();
  await page.screenshot({ path: join(SHOTS, file), clip: { x: Math.max(0, b.x - 24), y: Math.max(0, b.y + b.height - 140), width: Math.min(700, b.width + 48), height: 220 } });
}

function watch(page, label) {
  page.on("pageerror", (err) => problems.push(`pageerror(${label}): ${err.stack || err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/status of (403|503)/.test(msg.text())) problems.push(`console.error(${label}): ${msg.text()}`);
  });
  checkLayoutOnScreenshots(page, problems, `${label} `);
  return page;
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

/** The first passage of `text` under `heading`, as the server's chunker sends it. */
function sectionText(text, heading) {
  return chunkMarkdown(text).chunks.find((c) => c.headingPath.at(-1) === heading).text;
}

try {
  await waitForHealth();
  const org = await one(`SELECT id FROM organization WHERE slug = 'demo-vault'`);
  const vault = await one(`SELECT id FROM vaults WHERE organization_id = $1`, [org.id]);
  const paths = {
    remote: "HR/Policies/Remote work.md",
    home: "Knowledge base/HR/Working from home.md",
    expense: "HR/Policies/Expense reimbursement.md",
    week: "HR/Onboarding/Your first week.md",
  };
  const ids = {};
  for (const [k, p] of Object.entries(paths)) {
    const row = await one(`SELECT id FROM notes WHERE vault_id = $1 AND rel_path = $2 AND deleted_at IS NULL`, [vault.id, p]);
    if (!row) throw new Error(`demo page missing: ${p}`);
    ids[k] = row.id;
  }
  // A page in each state the byline draws as a chip, as the demo's sweep leaves them.
  const inState = async (state) =>
    one(
      `SELECT n.id, n.rel_path FROM notes n JOIN note_freshness f ON f.doc_id = n.id
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND f.state = $2 AND n.rel_path NOT LIKE '%Knowledge base/%'
        ORDER BY n.rel_path LIMIT 1`,
      [vault.id, state],
    );
  const chipPages = { in_review: await inState("in_review"), overdue: await inState("overdue"), stale: await inState("stale") };
  check("the demo has a page in review, one overdue and one that needs a check", Object.values(chipPages).every(Boolean), JSON.stringify(chipPages));

  const published = (await one(`SELECT content FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1`, [ids.home])).content;
  const sec = (title, trail, text) => ({ headingPath: [title, ...trail].join(" › "), blockId: null, excerpt: passageExcerpt(text) });
  const citations = [
    { docId: ids.remote, title: "Remote work", relPath: paths.remote, revision: "a4f9c2e1d0", approved: true, headingPath: null, blockId: null, passages: [] },
    {
      docId: ids.home,
      title: "Working from home",
      relPath: paths.home,
      revision: "b71d03aa9c",
      approved: true,
      headingPath: "Working from home › Working from another country",
      blockId: null,
      passages: [sec("Working from home", ["Working from another country"], sectionText(published, "Working from another country")), sec("Working from home", ["Equipment"], sectionText(published, "Equipment"))],
    },
    { docId: ids.expense, title: "Expense reimbursement", relPath: paths.expense, revision: "c03e9b7f21", approved: false, headingPath: null, blockId: null, passages: [] },
  ];
  const REVISIONS = citations.map((c) => c.revision);
  // Eight sections of one page (the five it has and three that are gone): a popover taller than the room left.
  const eight = {
    ...citations[1],
    passages: [
      ...["The short version", "Agreeing your days", "Equipment", "Working from another country", "While you're at home"].map((h) =>
        sec("Working from home", [h], sectionText(published, h)),
      ),
      ...["Desk booking", "Internet allowance", "Travel to the office"].map((h) => ({ headingPath: `Working from home › ${h}`, blockId: null, excerpt: `${h} is described here in a few words.` })),
    ],
  };
  const asks = [];
  async function answerAskRoutes(page) {
    await page.route("**/api/orgs/*/ask/status", (route) => route.fulfill({ json: { configured: true, model: MODEL, allowed: true } }));
    await page.route("**/api/orgs/*/ask", async (route) => {
      const body = route.request().postDataJSON();
      asks.push(body);
      if (/clearer/.test(body.question)) {
        const live = await page.evaluate((id) => fetch(`/api/notes/${id}/approval`, { credentials: "include" }).then((r) => r.json()), body.docId);
        return route.fulfill({
          json: {
            answer: "Here is a clearer line for core hours.",
            model: MODEL,
            citations: [citations[0]],
            suggestions: [
              { id: "s1", docId: body.docId, revision: live.liveRevision, description: "Say whose time zone", edit: { type: "replace", find: "in your own time zone", replace: "in your own local time zone" } },
              { id: "s2", docId: body.docId, revision: live.liveRevision, description: "Name the channel", edit: { type: "replace", find: "the team channel", replace: "the team's channel" } },
            ],
          },
        });
      }
      return route.fulfill({
        json: {
          answer:
            "Yes, for up to **20 working days** a year. Tell the People team two weeks before you go, and see [[Working from home]] for the rest.",
          model: MODEL,
          citations: /every section/.test(body.question) ? [eight] : citations,
        },
      });
    });
  }
  /** Select `text` in the open note with the mouse (as web-e2e-select-ask.mjs does). */
  async function selectText(pg, text) {
    const r = await pg.evaluate((needle) => {
      const root = document.querySelector(".editor-host .cm-content");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.data.indexOf(needle);
        if (i === -1) continue;
        n.parentElement.scrollIntoView({ block: "center" });
        const range = document.createRange();
        range.setStart(n, i);
        range.setEnd(n, i + needle.length);
        const rects = [...range.getClientRects()];
        const a = rects[0];
        const b = rects[rects.length - 1];
        return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
      }
      return null;
    }, text);
    if (!r) throw new Error(`text not on screen: ${text}`);
    await pg.mouse.move(r.x1, r.y1);
    await pg.mouse.down();
    await pg.mouse.move((r.x1 + r.x2) / 2, r.y2, { steps: 4 });
    await pg.mouse.move(r.x2, r.y2, { steps: 4 });
    await pg.mouse.up();
  }
  const noteUrl = (id) => `${ORIGIN}/v/demo-vault/n/${id}`;
  async function openNote(page, id, needle) {
    await page.goto(noteUrl(id), { waitUntil: "load" });
    await page.locator(".cm-content").waitFor({ timeout: 20000 });
    if (needle) await page.waitForFunction((n) => document.querySelector(".cm-content")?.textContent?.includes(n), needle, { timeout: 15000 });
  }

  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await signIn(context, "desktop");
  await answerAskRoutes(page);
  check("the theme is Serenity, the default", (await page.evaluate(() => document.documentElement.getAttribute("data-theme-preset"))) === "serenity");

  // ── The byline (option C) ─────────────────────────────────────────────────
  await openNote(page, ids.remote, "IT ships a laptop");
  const mark = page.locator(".web-verify-mark");
  await mark.waitFor({ timeout: 15000 });
  await page.locator(".web-note[data-readonly='true']").waitFor({ timeout: 10000 });
  const byline = (await page.locator(".web-verify-byline").innerText()).replace(/\s+/g, " ").trim();
  check("the byline reads '<initials> By Priya Nair · Verified' and nothing else", byline === "PN By Priya Nair · Verified", byline);
  const size = await page.locator(".web-verify-byline").evaluate((el) => {
    const a = el.querySelector(".web-verify-avatar").getBoundingClientRect();
    const name = getComputedStyle(el.querySelector(".web-verify-name"));
    return { font: getComputedStyle(el).fontSize, mark: getComputedStyle(el.querySelector(".web-verify-mark")).fontSize, avatar: Math.round(a.width), nameWeight: name.fontWeight };
  });
  check("…at 13 px, a 22 px avatar, the owner's name in ink", size.font === "13px" && size.mark === "13px" && size.avatar === 22 && Number(size.nameWeight) >= 500, JSON.stringify(size));
  check("…the Verified mark in the verified blue, with no box at rest", await mark.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--verified-ink)";
    document.body.append(probe);
    const same = getComputedStyle(probe).color === getComputedStyle(el).color;
    probe.remove();
    return same && getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)";
  }));
  const head = await page.locator(".web-note-head").innerText();
  check("no lock banner and no revision under the title", (await page.locator(".web-verify-banner, .web-note-head .web-verify-lock").count()) === 0 && !/rev |[0-9a-f]{7,}/.test(head), head.replace(/\n/g, " / "));
  check("on the read-only verified page the properties row steps aside", !(await page.locator(".web-note .cm-note-properties").isVisible()));
  await mark.hover();
  const tip = page.locator(".web-verify-tip");
  await tip.waitFor({ state: "visible", timeout: 5000 });
  const tipText = (await tip.innerText()).split("\n").map((s) => s.trim()).filter(Boolean);
  check(
    // The demo's rule has no due date for this page, so the middle line is the verifier alone.
    "the tooltip has the date and who verified it (and the next check when there is one), then 'Click for details'",
    /^Verified [A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(tipText[0]) && /^by \S.+/.test(tipText[1] ?? "") && tipText.at(-1) === "Click for details" && tipText.length === 3,
    tipText.join(" | "),
  );
  check("…on a light card, like the board", await tip.evaluate((el) => {
    const m = getComputedStyle(el).backgroundColor.match(/\d+/g).map(Number);
    return m[0] > 230 && m[1] > 230 && m[2] > 230;
  }));
  check("…and the mark takes the soft blue on hover", await mark.evaluate((el) => getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)"));
  let c = await contrastProblems(page, ".web-note-head, .web-verify-tip");
  check("light: the title, byline and tooltip are 4.5:1", c.out.length === 0 && c.checked >= 6, says(c));
  await headShot(page, "verified-byline-tooltip-1280-light.png");
  await page.mouse.move(640, 700);

  // ── The drawer (option B) ─────────────────────────────────────────────────
  await page.locator('[data-drawer-toggle="ask"]').click();
  const panel = page.locator('.web-drawer[data-tab="ask"]');
  await panel.waitFor({ timeout: 10000 });
  const drawerBox = await panel.boundingBox();
  check("the Ask drawer is the narrow one, 280 px", Math.round(drawerBox.width) === 280, String(drawerBox.width));
  check("…headed 'Ask' alone", (await panel.locator(".web-drawer-title").innerText()).trim() === "Ask");
  const input = panel.getByRole("textbox", { name: "Ask about this page" });
  check("…with a one-line placeholder", (await input.getAttribute("placeholder")) === "Ask about this page…");
  const pill = await panel.locator(".web-ask-compose").evaluate((el) => {
    const r = el.getBoundingClientRect();
    const send = el.querySelector(".web-ask-send").getBoundingClientRect();
    return { h: Math.round(r.height), radius: parseFloat(getComputedStyle(el).borderTopLeftRadius), send: [Math.round(send.width), Math.round(send.height)], round: getComputedStyle(el.querySelector(".web-ask-send")).borderRadius };
  });
  check("the box is a one-line pill with a round send button", pill.h <= 42 && pill.radius >= 18 && pill.send[0] === pill.send[1] && pill.round === "50%", JSON.stringify(pill));
  await input.fill("Can I work from another country?");
  c = await contrastProblems(page, '.web-drawer[data-tab="ask"]');
  check("the send button, on, is 3:1 and its arrow too", c.out.length === 0, says(c));
  await input.press("Enter");
  await panel.locator(".web-ask-answer").waitFor({ timeout: 15000 });
  check("the ask sent the open page", asks.at(-1)?.docId === ids.remote);

  const turn = panel.locator(".web-ask-turn").first();
  const shape = await turn.evaluate((t) => {
    const q = t.querySelector(".web-ask-question").getBoundingClientRect();
    const a = t.querySelector(".web-ask-answer");
    const ar = a.getBoundingClientRect();
    const log = t.closest(".web-ask-log").getBoundingClientRect();
    const qs = getComputedStyle(t.querySelector(".web-ask-question"));
    const as = getComputedStyle(a);
    return {
      bubbleRight: Math.round(log.right - q.right),
      bubbleLeft: Math.round(q.left - log.left),
      bubbleFill: qs.backgroundColor,
      bubbleRadius: parseFloat(qs.borderTopLeftRadius),
      answerFill: as.backgroundColor,
      answerBorder: as.borderLeftWidth,
      answerLeft: Math.round(ar.left - log.left),
      who: t.querySelectorAll(".web-ask-who").length,
    };
  });
  check("the question is a soft bubble on the right", shape.bubbleRight <= 2 && shape.bubbleLeft > 20 && shape.bubbleFill !== "rgba(0, 0, 0, 0)" && shape.bubbleRadius >= 12, JSON.stringify(shape));
  check("the answer is plain text: no fill, no rule, no 'Claude' label", shape.answerFill === "rgba(0, 0, 0, 0)" && shape.answerBorder === "0px" && shape.answerLeft <= 1 && shape.who === 0, JSON.stringify(shape));
  check("…bold stays bold and a [[wikilink]] stays a link", (await turn.locator(".web-ask-answer strong").innerText()) === "20 working days" && (await turn.locator(".web-ask-link", { hasText: "Working from home" }).count()) === 1);
  const toggle = turn.locator(".web-ask-sources-toggle");
  check("one folded line under the answer: '3 sources'", (await toggle.innerText()).trim() === "3 sources" && (await toggle.getAttribute("aria-expanded")) === "false");
  check("…with no names, chips or numbers while folded", (await turn.locator(".web-ask-sources-list, .web-ask-cited, .web-ask-chip").count()) === 0);
  await toggle.click();
  check("…which opens", (await toggle.getAttribute("aria-expanded")) === "true");
  const names = (await turn.locator(".web-ask-sources-list > li").allInnerTexts()).map((s) => s.trim());
  check("…to the page names, the open page first and named 'this page'", JSON.stringify(names) === JSON.stringify(["Remote work · this page", "Working from home", "Expense reimbursement"]), JSON.stringify(names));
  check("…the open page is not a link, the others are", (await turn.locator(".web-ask-sources-list button").allInnerTexts()).join("|") === "Working from home|Expense reimbursement");
  const drawerText = await panel.innerText();
  check(
    "no number badges and no revision ids anywhere in the drawer",
    (await panel.locator("sup, .web-ask-chip, .web-ask-cited, .web-home-ask-card-n").count()) === 0 && !REVISIONS.some((r) => drawerText.includes(r)) && !/\brev\b/.test(drawerText),
    drawerText.slice(0, 200).replace(/\n/g, " / "),
  );

  // "Sections used", as Home's rows.
  const homeLink = turn.locator(".web-ask-source", { hasText: "Working from home" });
  check("a page with sections says so to assistive tech", (await homeLink.getAttribute("aria-haspopup")) === "menu");
  check("a page cited whole has no popover", (await turn.locator(".web-ask-source", { hasText: "Expense reimbursement" }).getAttribute("aria-haspopup")) === null);
  await homeLink.hover();
  const pop = page.locator(".web-ask-secs.is-pop");
  await pop.waitFor({ timeout: 5000 });
  await page.waitForTimeout(150);
  const popHead = (await pop.locator(".web-ask-secs-head").innerText()).replace(/\s+/g, " ").trim();
  check("hover shows 'Sections used' beside the page's name", popHead === "Sections used Working from home", popHead);
  check("…its two sections, quoted", (await pop.locator(".web-ask-sec-label").allInnerTexts()).join("|") === "Working from another country|Equipment");
  check("…and what a click does", (await pop.locator(".web-ask-secs-foot").innerText()) === "Approved version · click a section to jump there");
  const beside = await page.evaluate(() => {
    const p = document.querySelector(".web-ask-secs.is-pop").getBoundingClientRect();
    const n = [...document.querySelectorAll(".web-ask-source")].find((b) => b.textContent.includes("Working from home")).getBoundingClientRect();
    return { popRight: Math.round(p.right), nameLeft: Math.round(n.left), inView: p.left >= 0 && p.top >= 0 && p.bottom <= innerHeight };
  });
  check("…opened to the left of the name, so the list stays in view", beside.popRight <= beside.nameLeft && beside.inView, JSON.stringify(beside));
  c = await contrastProblems(page, ".web-ask-secs");
  check("light: the popover is 4.5:1", c.out.length === 0 && c.checked >= 4, says(c));
  await page.mouse.move(640, 700);
  await pop.waitFor({ state: "detached", timeout: 5000 });
  // The keyboard: Enter opens it with focus on the first section; Escape closes it and gives focus back.
  await homeLink.focus();
  await page.keyboard.press("ArrowDown");
  await pop.waitFor({ timeout: 5000 });
  await page.waitForFunction(() => document.activeElement?.classList.contains("web-ask-sec"), null, { timeout: 5000 });
  check("keyboard: ArrowDown opens the sections with the first one focused", true);
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached", timeout: 5000 });
  check("keyboard: Escape closes them and gives focus back to the name", await page.evaluate(() => document.activeElement?.classList.contains("web-ask-source") && document.activeElement.textContent === "Working from home"));
  check("…and leaves the drawer open", await panel.isVisible());

  // A second answer, so the drawer shows a folded line and an open one (as the board does).
  await input.fill("What do I tell the People team?");
  await input.press("Enter");
  await panel.locator(".web-ask-answer").nth(1).waitFor({ timeout: 15000 });
  check("turns are parted by a hairline", await panel.locator(".web-ask-turn").nth(1).evaluate((el) => getComputedStyle(el).borderTopWidth === "1px"));
  check("a new answer's sources start folded", (await panel.locator(".web-ask-sources-list").count()) === 1);
  // As the board draws it: the first answer folded, the second open.
  await panel.locator(".web-ask-turn").first().locator(".web-ask-sources-toggle").click();
  await panel.locator(".web-ask-turn").nth(1).locator(".web-ask-sources-toggle").click();
  check(
    "each answer folds on its own",
    (await panel.locator(".web-ask-sources-list").count()) === 1 && (await panel.locator(".web-ask-turn").nth(1).locator(".web-ask-sources-list").count()) === 1,
  );
  const homeLink2 = panel.locator(".web-ask-turn").nth(1).locator(".web-ask-source", { hasText: "Working from home" });
  await page.mouse.move(640, 700);
  c = await contrastProblems(page, '.web-drawer[data-tab="ask"]');
  check("light: every text run in the drawer is 4.5:1 on the frosted drawer", c.out.length === 0 && c.checked >= 10, says(c));
  await page.screenshot({ path: join(SHOTS, "verified-ask-1280-light.png") });
  await setTheme(page, "dark");
  await page.waitForTimeout(250);
  c = await contrastProblems(page, '.web-drawer[data-tab="ask"], .web-note-head');
  check("dark: the drawer and the byline are 4.5:1", c.out.length === 0, says(c));
  await page.screenshot({ path: join(SHOTS, "verified-ask-1280-dark.png") });
  await mark.hover();
  await tip.waitFor({ state: "visible", timeout: 5000 });
  c = await contrastProblems(page, ".web-verify-tip");
  check("dark: the tooltip is 4.5:1", c.out.length === 0 && c.checked >= 3, says(c));
  await homeLink2.hover();
  await pop.waitFor({ timeout: 5000 });
  c = await contrastProblems(page, ".web-ask-secs");
  check("dark: the popover is 4.5:1", c.out.length === 0, says(c));
  await page.mouse.move(640, 700);
  await setTheme(page, "light");

  // Suggested changes still draw, in the narrow drawer, readable and inside it.
  await input.fill("Make the core hours line clearer.");
  await input.press("Enter");
  const changes = panel.locator(".web-ask-changes");
  await changes.waitFor({ timeout: 15000 });
  check("suggested changes still draw: two numbered changes, struck and inserted", (await changes.locator(".web-ask-change").count()) === 2 && (await changes.locator("del").first().innerText()).length > 0 && (await changes.locator("ins").first().innerText()).includes("local"));
  check("…and on a page that opens read-only, say so instead of offering Apply", (await changes.getByRole("button", { name: "Apply changes" }).count()) === 0 && (await changes.innerText()).includes("not edit it"));
  const inside = await changes.evaluate((el) => {
    const d = el.closest(".web-drawer").getBoundingClientRect();
    return [...el.querySelectorAll("*")].every((n) => {
      const r = n.getBoundingClientRect();
      return r.width === 0 || (r.left >= d.left - 0.5 && r.right <= d.right + 0.5);
    });
  });
  check("…with nothing past the drawer's edge", inside);
  await changes.scrollIntoViewIfNeeded();
  c = await contrastProblems(page, '.web-drawer[data-tab="ask"]');
  check("light: the changes are 4.5:1", c.out.length === 0, says(c));
  await page.screenshot({ path: join(SHOTS, "verified-ask-changes-1280-light.png") });
  const lp = await layoutProblems(page, "changes");
  check("…and the layout check is clean", lp.length === 0, lp.join(" | "));

  // A source with eight sections, low in the drawer: its popover stays above the box you type in and its foot.
  await input.fill("Tell me about every section of working from home.");
  await input.press("Enter");
  await panel.locator(".web-ask-answer").nth(3).waitFor({ timeout: 15000 });
  const lowTurn = panel.locator(".web-ask-turn").last();
  await lowTurn.locator(".web-ask-sources-toggle").click();
  const placed = async () => {
    await lowTurn.locator(".web-ask-source", { hasText: "Working from home" }).hover();
    await pop.waitFor({ timeout: 5000 });
    await page.waitForTimeout(150);
    return page.evaluate(() => {
      const p = document.querySelector(".web-ask-secs.is-pop");
      const r = p.getBoundingClientRect();
      const list = p.querySelector(".web-ask-secs-list");
      const box = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-compose').getBoundingClientRect();
      const lock = document.querySelector('.web-drawer[data-tab="ask"] .web-ask-foot svg').getBoundingClientRect();
      const atLock = document.elementFromPoint(lock.left + lock.width / 2, lock.top + lock.height / 2);
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        boxTop: Math.round(box.top),
        lockFree: !!atLock?.closest(".web-ask-foot"),
        sections: p.querySelectorAll(".web-ask-sec").length,
        scrolls: list.scrollHeight > list.clientHeight + 1,
        maxHeight: p.style.maxHeight || null,
      };
    });
  };
  let low = await placed();
  check("eight sections low in the drawer: the popover ends above the box and leaves its foot clickable", low.sections === 8 && low.top >= 8 && low.bottom <= low.boxTop && low.lockFree, JSON.stringify(low));
  await page.screenshot({ path: join(SHOTS, "verified-ask-many-sections-1280-light.png") });
  await page.mouse.move(640, 700);
  await pop.waitFor({ state: "detached", timeout: 5000 });
  await page.setViewportSize({ width: 1280, height: 460 });
  await page.waitForTimeout(300);
  low = await placed();
  check("…and in a short window it is shortened above the box, its sections scrolling", !!low.maxHeight && low.top >= 8 && low.bottom <= low.boxTop && low.scrolls && low.lockFree, JSON.stringify(low));
  await page.mouse.move(640, 300);
  await pop.waitFor({ state: "detached", timeout: 5000 });
  await page.setViewportSize({ width: 1280, height: 800 });

  // Glass at Clear: the most see-through drawer still reads.
  await page.evaluate(() => localStorage.setItem("noam.glass", "100"));
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await page.reload({ waitUntil: "load" });
    await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
    await setTheme(page, mode);
    if (!(await panel.isVisible())) await page.locator('[data-drawer-toggle="ask"]').click();
    await panel.waitFor({ timeout: 10000 });
    await input.fill("Can I work from another country?");
    await input.press("Enter");
    await panel.locator(".web-ask-answer").waitFor({ timeout: 15000 });
    await panel.locator(".web-ask-sources-toggle").first().click();
    const alpha = await page.evaluate(() => getComputedStyle(document.querySelector(".web-drawer"), "::before").backgroundColor);
    c = await contrastProblems(page, '.web-drawer[data-tab="ask"]');
    check(`Clear glass, ${mode}: every text run in the drawer is 4.5:1`, c.out.length === 0 && c.checked >= 8, `${alpha}; ${says(c)}`);
  }
  await page.evaluate(() => localStorage.removeItem("noam.glass"));
  await page.emulateMedia({ colorScheme: "light" });

  // The other states' chips, in Serenity's colours, and the properties row stays on them.
  /** The palette's chip colours as the page resolves them now (light or dark). */
  const chipTokens = () =>
    page.evaluate(() => {
      const read = (v) => {
        const s = document.createElement("span");
        s.style.color = `var(${v})`;
        document.body.append(s);
        const out = getComputedStyle(s).color;
        s.remove();
        return out;
      };
      return {
        review: read("--state-review-bg"),
        reviewInk: read("--text-secondary"),
        waiting: read("--state-waiting-bg"),
        waitingInk: read("--state-waiting-ink"),
        overdue: read("--state-overdue-bg"),
        overdueInk: read("--state-overdue-ink"),
      };
    });
  for (const [state, row] of Object.entries(chipPages)) {
    for (const mode of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: mode });
      await openNote(page, row.id);
      const chip = page.locator(".web-verify-byline .web-verify-badge");
      await chip.waitFor({ timeout: 15000 });
      await setTheme(page, mode);
      await page.waitForTimeout(150);
      const t = await chipTokens();
      const [bg, ink] = { in_review: [t.review, t.reviewInk], overdue: [t.overdue, t.overdueInk], stale: [t.waiting, t.waitingInk] }[state];
      const drawn = await chip.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, ink: getComputedStyle(el).color, size: getComputedStyle(el).fontSize, text: el.innerText.trim() }));
      check(`${state}, ${mode}: the '${drawn.text}' chip is drawn in Serenity's colours`, drawn.bg === bg && drawn.ink === ink && drawn.size === "13px", JSON.stringify({ drawn, bg, ink }));
      if (mode === "light") {
        check(
          `${state}: …and its properties row stays (the page is not verified)`,
          (await page.locator(".web-note .cm-note-properties").count()) === 1 && (await page.locator(".web-note .cm-note-properties").isVisible()),
        );
      }
      c = await contrastProblems(page, ".web-note-head");
      check(`${state}, ${mode}: the chip is 4.5:1`, c.out.length === 0, says(c));
      await headShot(page, `verified-chip-${state.replace("_", "-")}-1280-${mode}.png`);
    }
  }
  await page.emulateMedia({ colorScheme: "light" });

  // ── The floating card shares the look ─────────────────────────────────────
  await openNote(page, ids.remote, "IT ships a laptop");
  if (await panel.isVisible()) await page.locator(".web-drawer-close").click();
  await page.locator(".web-page-ask-pill").click();
  const card = page.locator(".web-page-ask-card");
  await card.waitFor({ timeout: 10000 });
  await card.getByRole("textbox").fill("Can I work from another country?");
  await card.getByRole("textbox").press("Enter");
  await card.locator(".web-ask-answer").waitFor({ timeout: 15000 });
  await card.locator(".web-ask-sources-toggle").click();
  check("the floating card: bubble, plain answer, folded sources, pill", (await card.locator(".web-ask-sources-list > li").count()) === 3 && (await card.locator(".web-ask-who, .web-ask-chip").count()) === 0 &&
    (await card.locator(".web-ask-compose").evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) >= 18)));
  for (const mode of ["dark", "light"]) {
    await setTheme(page, mode);
    await page.waitForTimeout(150);
    c = await contrastProblems(page, ".web-page-ask-card");
    check(`the floating card, ${mode}: every text run and the empty box's placeholder are 4.5:1`, c.out.length === 0 && c.placeholders.length === 1, says(c));
  }
  await card.locator(".web-ask-source", { hasText: "Working from home" }).hover();
  await pop.waitFor({ timeout: 5000 });
  check("…and its names keep the sections popover", (await pop.locator(".web-ask-secs-head").innerText()).includes("Sections used"));
  await page.mouse.move(400, 500);
  await page.screenshot({ path: join(SHOTS, "verified-card-1280-light.png") });
  await page.keyboard.press("Escape");

  // ── The box under a selection: the same bubble and pill ──────────────────
  await openNote(page, ids.remote, "IT ships a laptop");
  if (await panel.isVisible()) await page.locator(".web-drawer-close").click();
  await selectText(page, "Submit receipts within 30 days through the expense tool.");
  const toolbar = page.locator(".cm-comment-toolbar");
  await toolbar.waitFor({ timeout: 5000 });
  await toolbar.getByRole("button", { name: "Ask" }).click();
  const sel = page.locator(".sel-ask");
  await sel.waitFor({ timeout: 5000 });
  const selPill = await sel.locator(".sel-ask-compose").evaluate((el) => ({
    h: Math.round(el.getBoundingClientRect().height),
    radius: parseFloat(getComputedStyle(el).borderTopLeftRadius),
    sparkle: getComputedStyle(el.querySelector(":scope > svg")).display,
    send: getComputedStyle(el.querySelector(".web-ask-send")).borderRadius,
  }));
  check("the selection box: the same 40 px pill with a round send button", selPill.h === 40 && selPill.radius >= 18 && selPill.sparkle === "none" && selPill.send === "50%", JSON.stringify(selPill));
  for (const mode of ["dark", "light"]) {
    await setTheme(page, mode);
    await page.waitForTimeout(150);
    c = await contrastProblems(page, ".sel-ask");
    check(`the selection box, ${mode}: its text and the empty box's placeholder are 4.5:1`, c.out.length === 0 && c.placeholders.length === 1, says(c));
  }
  await sel.getByRole("textbox", { name: "Ask about the selection" }).fill("Who approves this?");
  await sel.getByRole("textbox", { name: "Ask about the selection" }).press("Enter");
  await page.locator('.sel-ask[data-state="answer"]').waitFor({ timeout: 15000 });
  const selShape = await sel.evaluate((box) => {
    const b = box.getBoundingClientRect();
    const q = box.querySelector(".sel-ask-question");
    const qr = q?.getBoundingClientRect();
    const answer = box.querySelector(".sel-ask-answer").getBoundingClientRect();
    const actions = box.querySelector(".sel-ask-actions").getBoundingClientRect();
    return {
      question: q?.textContent ?? null,
      bubbleRight: qr ? Math.round(b.right - qr.right) : null,
      bubbleLeft: qr ? Math.round(qr.left - b.left) : null,
      fill: q ? getComputedStyle(q).backgroundColor : null,
      label: box.querySelectorAll(".sel-ask-label").length,
      actionsAfterAnswer: actions.top >= answer.bottom - 1,
      buttons: [...box.querySelectorAll(".sel-ask-actions button")].map((x) => x.textContent.trim()),
    };
  });
  check(
    "…the question is the drawer's bubble on the right, and Try again / Done follow the answer",
    selShape.question === "Who approves this?" && selShape.bubbleRight <= 12 && selShape.bubbleLeft > 20 && selShape.fill !== "rgba(0, 0, 0, 0)" && selShape.label === 0 && selShape.actionsAfterAnswer && selShape.buttons.join("|") === "Try again|Done",
    JSON.stringify(selShape),
  );
  await sel.locator(".web-ask-sources-toggle").click();
  check("…its sources the folded line, opened to the names", (await sel.locator(".web-ask-sources-list > li").count()) === 3);
  c = await contrastProblems(page, ".sel-ask");
  check("…at 4.5:1", c.out.length === 0, says(c));
  await sel.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await page.mouse.move(900, 250);
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "verified-selection-1280-light.png") });
  await setTheme(page, "dark");
  await page.waitForTimeout(150);
  c = await contrastProblems(page, ".sel-ask");
  check("…and in dark", c.out.length === 0, says(c));
  await page.screenshot({ path: join(SHOTS, "verified-selection-1280-dark.png") });
  await setTheme(page, "light");
  await page.keyboard.press("Escape");
  await sel.waitFor({ state: "detached", timeout: 5000 });

  // A section opens its page there.
  if (!(await panel.isVisible())) await page.locator('[data-drawer-toggle="ask"]').click();
  await panel.waitFor({ timeout: 10000 });
  const last = panel.locator(".web-ask-turn").last();
  if (!(await last.locator(".web-ask-sources-list").count())) await last.locator(".web-ask-sources-toggle").click();
  await last.locator(".web-ask-source", { hasText: "Working from home" }).hover();
  await pop.waitFor({ timeout: 5000 });
  await pop.locator(".web-ask-sec", { hasText: "Equipment" }).click();
  await page.waitForURL((u) => u.pathname.endsWith(ids.home), { timeout: 15000 });
  check("a section opens its page", true);

  // ── Edit brings the properties row back; an edit sends the page back with the "changed" chip ──
  await openNote(page, ids.week, "Welcome aboard");
  await page.locator(".web-verify-mark").waitFor({ timeout: 15000 });
  check("Your first week: verified, its properties row aside", !(await page.locator(".web-note .cm-note-properties").isVisible()));
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.locator(".web-verify-edit-pop").getByRole("button", { name: "Edit page" }).click();
  await page.locator(".web-note:not([data-readonly])").waitFor({ timeout: 10000 });
  check("…Edit brings the properties row back", await page.locator(".web-note .cm-note-properties").isVisible());
  await page.locator(".web-note .cm-line", { hasText: "Welcome aboard" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Ask your buddy anything.");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const changed = page.locator(".web-verify-badge.is-changed");
  await changed.waitFor({ timeout: 20000 });
  const changedColours = await changed.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, ink: getComputedStyle(el).color }));
  const tokens = await chipTokens();
  check(
    "…and a real edit draws 'Changed since verified' in Serenity's waiting colours",
    changedColours.bg === tokens.waiting && changedColours.ink === tokens.waitingInk && (await changed.innerText()).startsWith("Changed since verified"),
    JSON.stringify(changedColours),
  );
  c = await contrastProblems(page, ".web-note-head");
  check("…at 4.5:1", c.out.length === 0, says(c));
  await headShot(page, "verified-chip-changed-1280-light.png");

  // ── Phone ─────────────────────────────────────────────────────────────────
  for (const mode of ["light", "dark"]) {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: mode, storageState: await context.storageState() });
    const p2 = watch(await phone.newPage(), `phone-${mode}`);
    await answerAskRoutes(p2);
    await openNote(p2, ids.remote, "IT ships a laptop");
    await p2.locator(".web-verify-mark").waitFor({ timeout: 15000 });
    const pb = (await p2.locator(".web-verify-byline").innerText()).replace(/\s+/g, " ").trim();
    check(`phone ${mode}: the same byline`, pb === "PN By Priya Nair · Verified", pb);
    check(`phone ${mode}: no horizontal scroll`, await p2.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    c = await contrastProblems(p2, ".web-note-head");
    check(`phone ${mode}: the byline is 4.5:1`, c.out.length === 0, says(c));
    await p2.screenshot({ path: join(SHOTS, `verified-page-390-${mode}.png`) });
    // The rail's drawer covers the screen here.
    await p2.locator(".web-topbar-more, [aria-label='More']").first().click();
    await p2.getByRole("menuitemcheckbox", { name: /Ask/ }).first().click();
    const sheet = p2.locator('.web-drawer[data-tab="ask"]');
    await sheet.locator(".web-ask-compose").waitFor({ timeout: 10000 });
    await sheet.getByRole("textbox", { name: "Ask about this page" }).fill("Can I work from another country?");
    await sheet.getByRole("textbox", { name: "Ask about this page" }).press("Enter");
    await sheet.locator(".web-ask-answer").waitFor({ timeout: 15000 });
    await sheet.locator(".web-ask-sources-toggle").click();
    const rows = await sheet.locator(".web-ask-sources-toggle, .web-ask-source").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
    check(`phone ${mode}: the sources line and names are finger sized`, rows.every((h) => h >= 40), JSON.stringify(rows));
    // A tap shows the sections in place.
    await sheet.locator(".web-ask-source", { hasText: "Working from home" }).click();
    await sheet.locator(".web-ask-secs.is-inline").waitFor({ timeout: 5000 });
    check(`phone ${mode}: a tap shows the sections under the name`, (await sheet.locator(".web-ask-secs.is-inline .web-ask-sec").count()) === 2);
    c = await contrastProblems(p2, '.web-drawer[data-tab="ask"]');
    check(`phone ${mode}: the drawer is 4.5:1`, c.out.length === 0, says(c));
    check(`phone ${mode}: the drawer has no horizontal scroll`, await p2.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await p2.screenshot({ path: join(SHOTS, `verified-ask-390-${mode}.png`) });
    if (mode === "light") {
      // The floating card's phone sheet.
      await p2.locator(".web-drawer-close").click();
      await p2.locator(".web-page-ask-pill").click();
      const s2 = p2.locator(".web-page-ask-card");
      await s2.waitFor({ timeout: 10000 });
      // The sheet continues the drawer's conversation: wait for this ask's own answer.
      const before = await s2.locator(".web-ask-answer").count();
      await s2.getByRole("textbox").fill("Can I work from another country?");
      await s2.getByRole("textbox").press("Enter");
      await s2.locator(".web-ask-answer").nth(before).waitFor({ timeout: 15000 });
      await s2.locator(".web-ask-sources-toggle").nth(before).click();
      check("phone: the card's sheet shares the look", (await s2.locator(".web-ask-who, .web-ask-chip").count()) === 0 && (await s2.locator(".web-ask-sources-list").count()) >= 1);
      c = await contrastProblems(p2, ".web-page-ask-card");
      check("phone: the sheet is 4.5:1", c.out.length === 0, says(c));
      await p2.screenshot({ path: join(SHOTS, "verified-sheet-390-light.png") });
    }
    await phone.close();
  }

  // ── Side by side with the picked board ────────────────────────────────────
  const png = (f) => `data:image/png;base64,${readFileSync(f).toString("base64")}`;
  const board = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const data = await board.evaluate(
    async ({ mockUrl, builtUrl }) => {
      const load = (u) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = u; });
      const [m, b] = await Promise.all([load(mockUrl), load(builtUrl)]);
      // The board's two picked frames, in its own pixels: option C's byline row and option B's drawer row.
      const frames = [
        { label: "Byline: option C (picked)", box: [0, 2076, 1280, 851] },
        { label: "Ask: option B's drawer (picked)", box: [0, 1133, 1280, 817] },
      ];
      const pad = 40, head = 70, band = 34, gap = 30, H = 1240;
      const fh = Math.round((H - 2 * band - gap) / 2);
      const fw = Math.max(...frames.map((f) => Math.round((f.box[2] * fh) / f.box[3])));
      const bw = Math.round((b.width * H) / b.height);
      const c = document.createElement("canvas");
      c.width = pad * 3 + fw + bw;
      c.height = head + H + pad;
      const g = c.getContext("2d");
      g.fillStyle = "#ebe7e0";
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = "#19171c";
      g.font = "600 30px Inter, -apple-system, sans-serif";
      g.fillText("Picked mockup (byline C, Ask B, 1280)", pad, 48);
      g.fillText("Built (demo workspace)", pad * 2 + fw, 48);
      frames.forEach((f, i) => {
        const [sx, sy, sw, sh] = f.box;
        const y = head + i * (band + fh + gap) + band;
        const w = Math.round((sw * fh) / sh);
        g.font = "500 20px Inter, -apple-system, sans-serif";
        g.fillStyle = "#4e4954";
        g.fillText(f.label, pad, y - 10);
        g.drawImage(m, sx, sy, sw, sh, pad, y, w, fh);
      });
      g.drawImage(b, 0, 0, b.width, b.height, pad * 2 + fw, head, bw, H);
      return c.toDataURL("image/png");
    },
    { mockUrl: png(MOCKUP), builtUrl: png(join(SHOTS, "verified-ask-1280-light.png")) },
  );
  writeFileSync(join(SHOTS, "sxs-verified-pr3a-1280-light.png"), Buffer.from(data.split(",")[1], "base64"));
  await board.close();
  check("the side by side is written", existsSync(join(SHOTS, "sxs-verified-pr3a-1280-light.png")));

  check("no page or console errors, no layout problems", problems.length === 0, problems.join(" | "));
} catch (e) {
  console.error(e);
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
console.log(exitCode === 0 ? `ALL PASS: ${passes} checks (shots in ${SHOTS})` : `FAILED after ${passes} passing checks`);
process.exit(exitCode);
