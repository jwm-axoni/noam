// Browser end-to-end for the server-hosted web app (W2 + W3).
//
//   pnpm --filter desktop e2e:web      (builds dist-web first, then runs this)
//
// 1. Seeds a scratch database (WIPES it): the owner, a writer and a viewer of
//    the "Team Handbook" vault and two notes whose text lives in Yjs updates
//    (server `scripts/web-e2e-seed.ts`).
// 2. Starts the real server (`src/index.ts`) with WEB_APP_DIR = ./dist-web.
// 3. Drives headless Chromium: `/` → /sign-in; sign in by email/password →
//    vault's Home page, and the first note opens from the tree; the tree lists both notes; clicking the second opens it with
//    its text; `/` reopens the last note; reload keeps session + note;
//    clicking the `[[Onboarding checklist]]` wikilink opens that note.
//    W3, live editing: the writer opens the same note in a second context;
//    owner's typing reaches the writer and the server's stored updates grow;
//    the writer's caret + name show for the owner; reload keeps the text; the
//    note paints from the IndexedDB cache with /sync blocked; edits typed
//    while offline reach the writer on reconnect; the viewer (view-only) sees
//    a read-only note, typing changes nothing and the server receives no doc
//    update; downgrading the writer mid-session (a lock, which kicks the doc
//    in-band) turns their open editor read-only; two offline tabs of one
//    person both keep their edits in the cache (merge on write, pagehide
//    flush); revoking the writer shows no access and drops that note's cache
//    entry; signing out clears the cache.
//    Plus two checks against the live server: a cross-origin cookie POST is
//    refused, and the landing step refuses an external redirect.
//    W5, attachments and the panel calls: a note embedding a seeded blob shows
//    the image through GET /api/blobs/:id; a guest the note is hidden from has
//    no such note, makes no blob request, and gets 403 and no listing for the
//    blob from the server; pasting an image uploads it and it renders live for
//    a second user; the version history, Access and invite calls succeed with
//    the browser's own session cookie.
//    W5b, the note panel: the right icon rail opens one slim panel on
//    History / Access / People (toggle, switch, close, Esc, keyboard, rail
//    arrows); Access leads with the open note and keeps the vault-wide mode and
//    list behind its "Vault default" line, and a plain member sees their own
//    readable notes with the open one selected; People shows
//    vault presence, the join code and members; History lists, previews and
//    reverts; an access change made there reaches the guest; a no-vault user
//    sees Sign out under the message and joins from there with a code (empty
//    can't be sent, typing reads upper-case, an unknown code is refused in
//    place, a real one opens the vault without a page load); an empty vault still opens the drawer
//    (History disabled) and signs out; at 390 px the ⋯ menu opens the drawer full screen and
//    it traps Tab; Sign out in the vault menu ends the session and empties the cache.
//    S2b, the page editor (web-e2e-s2b.mjs): hidden ^id anchors, hover
//    handles, drag and keyboard block moves (one undo), the "/" insert menu,
//    a pasted image, the PDF card, the related records view for two users, a
//    restricted embed placeholder, and the phone handle + Insert below sheet.
// Fails on any uncaught page error or console error.
//
// Needs the `playwright` devDependency (pinned to 1.63.0) and its Chromium:
// on a fresh machine run `pnpm exec playwright install chromium` once.
//
// Env: DATABASE_URL (default the W5 scratch db), WEB_E2E_PORT (4310),
// WEB_E2E_SHOTS (screenshot dir, default <os tmpdir>/noam-web-e2e-shots),
// WEB_E2E_S2B_SHOTS (the S2b screenshots, same default).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runS2b } from "./web-e2e-s2b.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const serverDir = join(desktopDir, "..", "server");
const serverRequire = createRequire(join(serverDir, "package.json"));
const pg = serverRequire("pg");

const DATABASE_URL = process.env.DATABASE_URL || "postgres://context:context@localhost:5439/context_w5";
const PORT = Number(process.env.WEB_E2E_PORT || 4310);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.WEB_E2E_SHOTS || join(tmpdir(), "noam-web-e2e-shots");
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
  const A_context = () => context;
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

  // Sign in with email + password → the Home page of the (only, first) vault.
  await page.getByLabel("Email").fill(seed.email);
  await page.getByLabel("Password").fill(seed.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ORIGIN}/v/${seed.orgSlug}`, { timeout: 15000 });
  await page.locator(".web-home").waitFor({ timeout: 15000 });
  check("sign-in lands on the Home page of the first vault", true, new URL(page.url()).pathname);
  const cookies = await context.cookies(ORIGIN);
  const sessionCookie = cookies.find((c) => c.name.endsWith("session_token"));
  check("session is an HttpOnly cookie", !!sessionCookie && sessionCookie.httpOnly === true, sessionCookie?.name ?? "none");
  const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => /token|session/i.test(k)));
  check("no session token in localStorage", stored.length === 0, JSON.stringify(stored));

  await page.locator(".web-tree .tree-row", { hasText: "Onboarding checklist" }).click();
  await page.waitForURL(`${ORIGIN}/v/${seed.orgSlug}/n/${first.docId}`, { timeout: 15000 });
  await waitForText("Your first week");
  const rows = await page.locator(".web-tree .tree-row").allInnerTexts();
  check("tree shows both notes", rows.includes("Onboarding checklist") && rows.includes("Welcome"), JSON.stringify(rows));
  check("vault name in sidebar", (await page.locator(".web-sidebar .web-vault-label").innerText()) === "Team Handbook");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "w2-built-note.png") });

  // The second note opens with its text (editable for the owner since W3; the
  // read-only checks run as the viewer below).
  await page.locator(".web-tree .tree-row", { hasText: "Welcome" }).click();
  await page.waitForURL(`${ORIGIN}/v/${seed.orgSlug}/n/${second.docId}`, { timeout: 15000 });
  await waitForText("Welcome to the team handbook.");
  check("clicking the second note opens it with its text", (await cmText()).includes("browse the rest at your own pace"));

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

  // ---- W3: live editing ------------------------------------------------
  const watch = (pg, who) => {
    pg.on("pageerror", (err) => problems.push(`[${who}] pageerror: ${err.stack || err.message}`));
    pg.on("console", (msg) => {
      if (msg.type() === "error") problems.push(`[${who}] console.error: ${msg.text()}`);
    });
  };
  const contentOf = (pg) => pg.locator(".web-note .cm-content");
  const textOf = async (pg) => (await contentOf(pg).textContent()) ?? "";
  const waitIn = (pg, fragment, timeout = 15000) =>
    pg.waitForFunction(
      (f) => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes(f),
      fragment,
      { timeout },
    );
  const waitEditable = (pg, value, timeout = 15000) =>
    pg.waitForFunction(
      (v) => document.querySelector(".web-note .cm-content")?.getAttribute("contenteditable") === v,
      value,
      { timeout },
    );
  const typeAtEnd = async (pg, text) => {
    await contentOf(pg).click();
    await pg.keyboard.press("Control+End");
    await pg.keyboard.type(text);
  };
  async function signedInContext(who, email, password) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const pg = await ctx.newPage();
    watch(pg, who);
    await pg.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
    await pg.getByLabel("Email").fill(email);
    await pg.getByLabel("Password").fill(password);
    await pg.getByRole("button", { name: "Sign in" }).click();
    await pg.waitForURL(/\/v\//, { timeout: 15000 });
    return { ctx, pg };
  }
  const noteUrl = `${ORIGIN}/v/${seed.orgSlug}/n/${first.docId}`;
  const cacheKeys = (pg) =>
    pg.evaluate(
      () =>
        new Promise((resolve) => {
          const r = indexedDB.open("noam-web-cache", 1);
          r.onupgradeneeded = () => {
            if (!r.result.objectStoreNames.contains("docs")) r.result.createObjectStore("docs");
          };
          r.onsuccess = () => {
            const q = r.result.transaction("docs", "readonly").objectStore("docs").getAllKeys();
            q.onsuccess = () => {
              r.result.close();
              resolve([...new Set(q.result.map((k) => String(k).split("\u0000")[0]))]);
            };
          };
        }),
    );

  // The owner (context A) is on the first note already; it is editable.
  const pageA = page;
  await waitEditable(pageA, "true");
  check("owner's note is editable (contenteditable=true)", true);

  // Context B: the writer, a different user with edit access, on the same note.
  const B = await signedInContext("B", seed.writer.email, seed.writer.password);
  const pageB = B.pg;
  if (new URL(pageB.url()).pathname !== `/v/${seed.orgSlug}/n/${first.docId}`) await pageB.goto(noteUrl);
  await waitIn(pageB, "Your first week");
  await waitEditable(pageB, "true");
  check("writer opens the same note, editable, in a second browser context", true);

  // A types; B sees it within a few seconds; the server stores more updates.
  const storedBefore = await updateCount([first.docId]);
  await typeAtEnd(pageA, "Typed in context A.");
  const t0 = Date.now();
  await waitIn(pageB, "Typed in context A.", 5000);
  check("A's typing appears in B within 5 s", true, `${Date.now() - t0} ms`);
  await pageA.waitForTimeout(800);
  const storedAfter = await updateCount([first.docId]);
  check("the server's stored updates grew", storedAfter > storedBefore, `rows ${storedBefore} → ${storedAfter}`);

  // B's caret + name label show in A, in the registry colour.
  await contentOf(pageB).click();
  await pageB.keyboard.press("Control+End");
  await pageB.keyboard.press("Shift+ArrowLeft");
  const label = pageA.locator(".web-note .cm-remoteCaret-label", { hasText: seed.writer.name });
  await label.waitFor({ timeout: 10000 });
  check("B's caret and name label show in A", (await label.count()) === 1, await label.innerText());
  const participants = await db.query(
    `SELECT color FROM participants WHERE organization_id = $1 AND user_id = $2`,
    [seed.orgId, seed.writer.userId],
  );
  const labelColor = await label.evaluate((el) => getComputedStyle(el).backgroundColor);
  const hex = participants.rows[0]?.color ?? "";
  const rgb = hex ? `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})` : "";
  check("…tinted with B's registry colour", labelColor === rgb, `${labelColor} vs ${hex}`);
  const labelOnB = pageB.locator(".web-note .cm-remoteCaret-label", { hasText: "Sample Reader" });
  await contentOf(pageA).click();
  await pageA.keyboard.press("Control+Home");
  await pageA.keyboard.press("End");
  await labelOnB.waitFor({ timeout: 10000 });
  check("A's caret and name label show in B", (await labelOnB.count()) === 1);
  await pageA.waitForTimeout(500);
  await pageA.screenshot({ path: join(SHOTS, "w3-built-collab.png") });
  await pageB.screenshot({ path: join(SHOTS, "w3-built-collab-b.png") });

  // Reload A: the text persists.
  await pageA.reload({ waitUntil: "load" });
  await waitIn(pageA, "Typed in context A.");
  check("reload A: the typed text persists", true);

  // Reopen with /sync unreachable: the note paints from the IndexedDB cache.
  const cached = await A_context().newPage();
  watch(cached, "A-cache");
  await cached.routeWebSocket(/\/sync/, () => {
    /* never connect to the server */
  });
  await cached.goto(noteUrl, { waitUntil: "load" });
  await waitIn(cached, "Typed in context A.", 10000);
  check("with /sync blocked, the note still paints its latest text (from the cache)", true);
  await cached.close();

  // Offline in A: type, B must not see it; back online: it reaches B.
  await waitEditable(pageA, "true");
  await A_context().setOffline(true);
  await pageA.waitForTimeout(1500);
  await typeAtEnd(pageA, " Typed while offline.");
  await pageA.waitForTimeout(2500);
  check("while A is offline, B does not get the edit", !(await textOf(pageB)).includes("Typed while offline."));
  await A_context().setOffline(false);
  const t1 = Date.now();
  await waitIn(pageB, "Typed while offline.", 30000);
  check("back online, A's offline edit reaches B", true, `${Date.now() - t1} ms after reconnect`);

  // Two tabs of the same person, both offline, each typing something the other
  // never sees, then both closed: one tab leaves within the cache's write
  // debounce (only the pagehide flush saves it), and the two writes go to the
  // same IndexedDB key (only merge-on-write keeps both). Reopened, both edits
  // are there, and they reach the writer once a tab is back online.
  const tab1 = await A_context().newPage();
  const tab2 = await A_context().newPage();
  watch(tab1, "A-tab1");
  watch(tab2, "A-tab2");
  for (const t of [tab1, tab2]) {
    await t.goto(noteUrl, { waitUntil: "load" });
    await waitIn(t, "Typed while offline.");
    await waitEditable(t, "true");
  }
  await A_context().setOffline(true);
  await pageA.waitForTimeout(1500);
  await typeAtEnd(tab1, " Tab one offline.");
  await tab1.waitForTimeout(800); // past the 300 ms debounce
  await typeAtEnd(tab2, " Tab two offline.");
  await tab2.goto("about:blank"); // leaves at once, inside the debounce
  await tab1.goto("about:blank");
  await tab1.close();
  await tab2.close();
  await A_context().setOffline(false);
  const tab3 = await A_context().newPage();
  watch(tab3, "A-tab3");
  await tab3.routeWebSocket(/\/sync/, () => {
    /* never connect: what shows comes from the cache alone */
  });
  await tab3.goto(noteUrl, { waitUntil: "load" });
  await waitIn(tab3, "Tab one offline.", 10000);
  const tab3Text = await textOf(tab3);
  check(
    "two offline tabs on one note: the cache keeps both tabs' edits (merge on write + pagehide flush)",
    tab3Text.includes("Tab one offline.") && tab3Text.includes("Tab two offline."),
  );
  await tab3.close();
  await pageA.reload({ waitUntil: "load" });
  await waitIn(pageA, "Tab two offline.");
  await waitIn(pageB, "Tab one offline.", 15000);
  await waitIn(pageB, "Tab two offline.", 15000);
  check("…and once online, both tabs' offline edits reach B", true);

  // Context C: the viewer (view-only) — W2's read-only checks, as that user.
  const C = await signedInContext("C", seed.viewer.email, seed.viewer.password);
  const pageC = C.pg;
  if (new URL(pageC.url()).pathname !== `/v/${seed.orgSlug}/n/${first.docId}`) await pageC.goto(noteUrl);
  await waitIn(pageC, "Typed while offline.");
  await pageC.waitForTimeout(1000);
  const viewEditable = await contentOf(pageC).getAttribute("contenteditable");
  check("the viewer's note is read-only (contenteditable=false)", viewEditable === "false", `contenteditable=${viewEditable}`);
  const viewBefore = await updateCount([first.docId, second.docId]);
  await contentOf(pageC).click();
  await pageC.keyboard.type("SHOULD-NOT-APPEAR");
  await pageC.keyboard.press("Enter");
  await pageC.waitForTimeout(1500);
  check("viewer typing does not change the note", !(await textOf(pageC)).includes("SHOULD-NOT-APPEAR"));
  check("…nor anyone else's copy", !(await textOf(pageA)).includes("SHOULD-NOT-APPEAR"));
  const viewAfter = await updateCount([first.docId, second.docId]);
  check("the server received no doc update from the viewer", viewAfter === viewBefore, `stored rows before=${viewBefore} after=${viewAfter}`);

  // Downgrade B mid-session: the owner locks the note for B, which kicks the
  // doc in-band (`disconnectDoc`); B's editor must re-mint and go read-only.
  const ownerCookie = (await A_context().cookies(ORIGIN)).map((c) => `${c.name}=${c.value}`).join("; ");
  const lock = await fetch(`${ORIGIN}/api/shares`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      resourceType: "file",
      resourceId: first.docId,
      principalType: "user",
      principalId: seed.writer.userId,
      permission: "locked",
    }),
  });
  check("owner locks the note for the writer", lock.status === 200 || lock.status === 201, `status ${lock.status}`);
  const t2 = Date.now();
  await waitEditable(pageB, "false", 15000);
  check("the writer's open editor goes read-only after the downgrade", true, `${Date.now() - t2} ms`);
  const downBefore = await updateCount([first.docId]);
  await contentOf(pageB).click();
  await pageB.keyboard.type("DOWNGRADED-TYPING");
  await pageB.waitForTimeout(1500);
  check("…and typing there changes nothing", !(await textOf(pageB)).includes("DOWNGRADED-TYPING"));
  check("…and the server received no doc update", (await updateCount([first.docId])) === downBefore);
  await typeAtEnd(pageA, " After the lock.");
  await waitIn(pageB, "After the lock.", 10000);
  check("…while the downgraded writer still receives live edits", true);

  // Revoke the writer entirely: their open note says so and the browser drops
  // its cached copy of that note.
  const writerKey = `u:${encodeURIComponent(seed.writer.userId)}/v:${encodeURIComponent(seed.vaultId)}/d:${encodeURIComponent(first.docId)}`;
  check("the writer's browser holds a cached copy of the note", (await cacheKeys(pageB)).includes(writerKey));
  // Chromium logs every non-2xx fetch as a console error ("Failed to load
  // resource … 403"). The re-mint after a revocation SHOULD get a 403; that one
  // browser log line is the expected outcome, not an app error. It is let
  // through only inside this window, only for page B, and only when the 403
  // came from POST /api/sync-token; anything else still fails the run.
  const revokeWindowStart = problems.length;
  const forbidden = [];
  const on403 = (res) => {
    if (res.status() === 403) forbidden.push(new URL(res.url()).pathname);
  };
  pageB.on("response", on403);
  const revoke = await fetch(`${ORIGIN}/api/shares`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      resourceType: "file",
      resourceId: first.docId,
      principalType: "user",
      principalId: seed.writer.userId,
      permission: "denied",
    }),
  });
  check("owner revokes the writer's access to the note", revoke.status === 200 || revoke.status === 201, `status ${revoke.status}`);
  await pageB
    .getByText("You don't have access to this note.")
    .waitFor({ timeout: 15000 });
  check("the writer's open note shows no access", (await pageB.locator(".web-note .cm-content").count()) === 0);
  await pageB.waitForFunction(
    async (k) =>
      !(await new Promise((resolve) => {
        const r = indexedDB.open("noam-web-cache", 1);
        r.onsuccess = () => {
          const q = r.result.transaction("docs", "readonly").objectStore("docs").getAllKeys();
          q.onsuccess = () => {
            r.result.close();
            resolve([...new Set(q.result.map((k) => String(k).split("\u0000")[0]))]);
          };
        };
      })).includes(k),
    writerKey,
    { timeout: 10000 },
  );
  check("…and that note's cache entry is gone", !(await cacheKeys(pageB)).includes(writerKey));
  pageB.off("response", on403);
  const inWindow = problems.splice(revokeWindowStart);
  const expected403 = inWindow.filter((p) => /^\[B\] console\.error: Failed to load resource: the server responded with a status of 403/.test(p));
  problems.push(...inWindow.filter((p) => !expected403.includes(p)));
  check(
    "the only console errors in the revoke window are the browser's logs of the sync-token 403s",
    expected403.length === forbidden.length && forbidden.length > 0 && forbidden.every((p) => p === "/api/sync-token"),
    `403s: ${JSON.stringify(forbidden)}, logged: ${expected403.length}`,
  );

  // Signing out clears the browser's cache.
  const keysBefore = await cacheKeys(pageC);
  check("the viewer's browser holds a cached copy", keysBefore.length > 0, JSON.stringify(keysBefore));
  const signOut = await pageC.evaluate(async () => {
    const r = await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    return r.status;
  });
  await pageC.goto(`${ORIGIN}/`, { waitUntil: "load" });
  await pageC.waitForURL(/\/sign-in/, { timeout: 15000 });
  await pageC.waitForTimeout(500);
  const keysAfter = await cacheKeys(pageC);
  check("after sign-out the cache is empty", signOut === 200 && keysAfter.length === 0, `sign-out ${signOut}, keys ${JSON.stringify(keysAfter)}`);

  // ---- W5: images and attachments ---------------------------------------
  const imageUrl = `${ORIGIN}/v/${seed.orgSlug}/n/${seed.imageNote.docId}`;
  const blobResponses = (pg) => {
    const seen = [];
    pg.on("response", (res) => {
      const path = new URL(res.url()).pathname;
      if (path.startsWith("/api/blobs/")) seen.push({ path, status: res.status(), type: res.headers()["content-type"] ?? "" });
    });
    return seen;
  };
  const loadedImage = (pg, src, timeout = 15000) =>
    pg.waitForFunction(
      (s) => {
        const img = [...document.querySelectorAll(".web-note img")].find((i) => i.getAttribute("src") === s);
        return !!img && img.complete && img.naturalWidth > 0;
      },
      src,
      { timeout },
    );
  const seededSrc = `/api/blobs/${seed.blob.id}`;

  // 1. The owner opens the note: the image renders from the blob route.
  const aBlobs = blobResponses(pageA);
  await pageA.goto(imageUrl, { waitUntil: "load" });
  await waitIn(pageA, "Notes from the planning session.");
  await loadedImage(pageA, seededSrc);
  const naturalSize = await pageA.evaluate(
    (s) => {
      const img = [...document.querySelectorAll(".web-note img")].find((i) => i.getAttribute("src") === s);
      return `${img.naturalWidth}x${img.naturalHeight}`;
    },
    seededSrc,
  );
  check("a note's seeded image attachment renders on web (decoded 240x120)", naturalSize === "240x120", naturalSize);
  // The same attachment as an HTML embed: its widget compares the resolver, so
  // the blob list arriving redraws it from data:, to the blob route too.
  // Reload with the blob LIST held back 2.5 s, so the editor mounts first and
  // the ids arrive afterwards — the order that left HTML embeds on data:, (on a
  // warm load the list often wins the race and hides the bug).
  const slowList = async (route) => {
    if (route.request().method() === "GET") await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  };
  await pageA.route("**/api/vaults/*/blobs", slowList);
  await pageA.goto(imageUrl, { waitUntil: "load" });
  await waitIn(pageA, "Notes from the planning session.");
  const htmlImg = await pageA
    .waitForFunction(
      (s) => {
        const img = [...document.querySelectorAll(".web-note .cm-md-html img")].find((i) => i.getAttribute("src") === s);
        return img && img.complete && img.naturalWidth > 0 ? `${img.naturalWidth}x${img.naturalHeight}` : false;
      },
      seededSrc,
      { timeout: 15000 },
    )
    .then((h) => h.jsonValue())
    .catch(() => null);
  check("…and the same attachment as an HTML <img> embed renders too, even when the blob list lands after the editor (decoded 240x120)", htmlImg === "240x120", String(htmlImg));
  await pageA.unroute("**/api/vaults/*/blobs", slowList);
  const seededHit = aBlobs.find((r) => r.path === seededSrc);
  check("…fetched through GET /api/blobs/:id with the cookie session (200 image/png)", seededHit?.status === 200 && seededHit.type.startsWith("image/png"), JSON.stringify(seededHit));
  await contentOf(pageA).click();
  await pageA.keyboard.press("Control+End");
  await pageA.waitForTimeout(400);
  await pageA.screenshot({ path: join(SHOTS, "w5-built-image.png") });

  // 2. A guest the note is hidden from (a per-user deny in the shared vault).
  const G = await signedInContext("G", seed.guest.email, seed.guest.password);
  const pageG = G.pg;
  const gBlobs = blobResponses(pageG);
  await pageG.waitForSelector(".web-tree .tree-row");
  const guestRows = await pageG.locator(".web-tree .tree-row").allInnerTexts();
  check("the guest's tree does not list the hidden note", !guestRows.includes("Whiteboard") && guestRows.includes("Welcome"), JSON.stringify(guestRows));
  await pageG.goto(imageUrl, { waitUntil: "load" });
  await pageG.waitForFunction((d) => !window.location.pathname.endsWith(d), seed.imageNote.docId, { timeout: 15000 });
  await pageG.waitForTimeout(1500);
  check("the guest's link to the hidden note does not open it", !(await pageG.locator("body").innerText()).includes("planning session"), new URL(pageG.url()).pathname);
  const guestImgs = await pageG.evaluate(() => [...document.querySelectorAll(".web-note img")].map((i) => i.getAttribute("src")));
  check(
    "…no attachment image renders and the page requests no blob",
    !guestImgs.some((src) => src?.startsWith("/api/blobs/")) && gBlobs.length === 0,
    `imgs ${JSON.stringify(guestImgs)}, blob requests ${JSON.stringify(gBlobs)}`,
  );
  const guestCookie = (await G.ctx.cookies(ORIGIN)).map((c) => `${c.name}=${c.value}`).join("; ");
  const guestGet = await fetch(`${ORIGIN}${seededSrc}`, { headers: { cookie: guestCookie } });
  const guestBody = Buffer.from(await guestGet.arrayBuffer());
  check(
    "the guest's GET /api/blobs/:id is refused (403) with no bytes and no name",
    guestGet.status === 403 && !guestBody.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47])) && !guestBody.toString().includes("planning-board") && !guestBody.toString().includes(String(seed.blob.size)),
    `status ${guestGet.status}, ${guestBody.byteLength} bytes`,
  );
  const guestList = await (await fetch(`${ORIGIN}/api/vaults/${seed.vaultId}/blobs`, { headers: { cookie: guestCookie } })).json();
  check(
    "…and the guest's blob listing leaves it out (no id, name or size)",
    Array.isArray(guestList.blobs) && !JSON.stringify(guestList).includes(seed.blob.id) && !JSON.stringify(guestList).includes("planning-board"),
    JSON.stringify(guestList),
  );
  await G.ctx.close();

  // 3. Paste an image in A; it uploads and renders live for the writer in B.
  const bBlobs = blobResponses(pageB);
  await pageB.goto(imageUrl, { waitUntil: "load" });
  await waitIn(pageB, "Notes from the planning session.");
  await loadedImage(pageB, seededSrc);
  check("the writer sees the seeded image too", true);
  const blobsBefore = Number((await db.query("SELECT count(*) FROM blobs WHERE vault_id = $1", [seed.vaultId])).rows[0].count);
  await waitEditable(pageA, "true");
  await contentOf(pageA).click();
  await pageA.keyboard.press("Control+End");
  await pageA.keyboard.press("Enter");
  await pageA.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#2f9e8f";
    ctx.fillRect(0, 0, 160, 90);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(20, 20, 120, 50);
    const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], "pasted sketch.png", { type: "image/png" }));
    document
      .querySelector(".web-note .cm-content")
      .dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  const uploaded = await (async () => {
    for (let i = 0; i < 50; i++) {
      const { rows } = await db.query(
        "SELECT id, rel_path, size FROM blobs WHERE vault_id = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 1",
        [seed.vaultId, seed.blob.id],
      );
      if (rows[0]) return rows[0];
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  })();
  check(
    "pasting an image in the browser uploads it to the vault's blob store",
    !!uploaded && /^attachments\/[0-9a-f]{16}\.png$/.test(uploaded.rel_path),
    uploaded ? `${uploaded.rel_path} (${uploaded.size} bytes), blobs ${blobsBefore} → ${blobsBefore + 1}` : "no new blob",
  );
  const pastedSrc = `/api/blobs/${uploaded.id}`;
  await pageA.keyboard.press("Control+Home"); // move the caret off the embed so it renders
  await loadedImage(pageA, pastedSrc, 30000);
  check("…and renders in the paster's note", true);
  const t3 = Date.now();
  await loadedImage(pageB, pastedSrc, 30000);
  check("…and renders live for the second user", true, `${Date.now() - t3} ms after it rendered for A`);
  const pastedHit = bBlobs.find((r) => r.path === pastedSrc);
  check("…through the blob route with their own session (200)", pastedHit?.status === 200, JSON.stringify(pastedHit));
  const storedText = await pageB.evaluate(() => document.querySelector(".web-note .cm-content")?.textContent ?? "");
  check("the note's text embeds the attachment path, not a blob id", !storedText.includes(uploaded.id));

  // ---- W5: version history, Access and invite calls (cookie session) -----
  const call = (pg, method, path, body) =>
    pg.evaluate(
      async ([m, p, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: b === undefined ? {} : { "content-type": "application/json" },
          body: b === undefined ? undefined : JSON.stringify(b),
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not json */
        }
        return { status: res.status, json };
      },
      [method, path, body],
    );
  const welcomeUrl = `${ORIGIN}/v/${seed.orgSlug}/n/${seed.versions.docId}`;
  await pageA.goto(welcomeUrl, { waitUntil: "load" });
  await waitIn(pageA, "Welcome to the team handbook.");
  const versions = await call(pageA, "GET", `/api/notes/${seed.versions.docId}/versions`);
  check("versions: list (GET /api/notes/:id/versions)", versions.status === 200 && versions.json.versions.length === 2, `status ${versions.status}, ${versions.json?.versions?.length} versions`);
  const olderId = seed.versions.ids[0];
  const one = await call(pageA, "GET", `/api/notes/${seed.versions.docId}/versions/${olderId}`);
  check("versions: preview one with its text", one.status === 200 && one.json.content === seed.versions.olderText, `status ${one.status}`);
  const revert = await call(pageA, "POST", `/api/notes/${seed.versions.docId}/versions/${olderId}/revert`);
  check("versions: restore (POST …/revert)", revert.status === 200 && revert.json.ok === true, `status ${revert.status}, preRevert ${revert.json?.preRevertVersionId}`);
  await waitIn(pageA, "Welcome to the handbook (draft).", 15000);
  check("…and the restored text arrives in the open note", !(await textOf(pageA)).includes("browse the rest at your own pace"));
  const after = await call(pageA, "GET", `/api/notes/${seed.versions.docId}/versions`);
  // The live text still matched the newest stored version, so the server keeps
  // no extra pre-restore copy (`preRevertVersionId` null); otherwise it adds one.
  const expectedAfter = 2 + (revert.json.preRevertVersionId == null ? 0 : 1);
  check("…and the re-read list answers as the restore said", after.status === 200 && after.json.versions.length === expectedAfter, `${after.json?.versions?.length} versions, expected ${expectedAfter}`);

  const ta = await call(pageA, "GET", `/api/orgs/${seed.orgId}/team-access`);
  check("access: read team access", ta.status === 200 && ta.json.mode === "open", `status ${ta.status}, mode ${ta.json?.mode}`);
  const tree = await call(pageA, "GET", `/api/vaults/${seed.vaultId}/access-tree`);
  check("access: read the vault's access tree", tree.status === 200 && JSON.stringify(tree.json).includes("Whiteboard.md"), `status ${tree.status}`);
  const itemShares = await call(pageA, "GET", `/api/shares?resourceType=file&resourceId=${seed.imageNote.docId}`);
  check(
    "access: read an item's shares (the guest's deny is there)",
    itemShares.status === 200 && itemShares.json.shares.some((sh) => sh.permission === "denied"),
    `status ${itemShares.status}`,
  );
  const who = await call(pageA, "GET", `/api/resolve-access?resourceType=file&resourceId=${seed.imageNote.docId}`);
  check("access: resolve who can access an item", who.status === 200 && Array.isArray(who.json.members) && who.json.members.length >= 4, `status ${who.status}, ${who.json?.members?.length} members`);
  const made = await call(pageA, "POST", "/api/shares", {
    resourceType: "file",
    resourceId: seed.imageNote.docId,
    principalType: "user",
    principalId: seed.viewer.userId,
    permission: "locked",
  });
  check("access: change a share (lock an item for one person)", (made.status === 200 || made.status === 201) && !!made.json.id, `status ${made.status}`);
  const removed = await call(pageA, "DELETE", `/api/shares/${encodeURIComponent(made.json.id)}`);
  check("access: remove that share", removed.status === 200, `status ${removed.status}`);
  const setTa = await call(pageA, "PUT", `/api/orgs/${seed.orgId}/team-access`, { mode: "open" });
  check("access: set team access (re-apply Shared, a no-op)", setTa.status === 200 && setTa.json.mode === "open" && setTa.json.cleared === 0, `status ${setTa.status}, cleared ${setTa.json?.cleared}`);
  const locks = await call(pageA, "GET", `/api/vaults/${seed.vaultId}/locks`);
  check("access: read the vault's lock overlay", locks.status === 200 && Array.isArray(locks.json.locks), `status ${locks.status}`);

  const inv = await call(pageA, "POST", "/api/auth/organization/invite-member", {
    email: "invitee@example.com",
    role: "member",
    organizationId: seed.orgId,
  });
  check("invites: create an invitation", inv.status === 200 && !!inv.json.id, `status ${inv.status}`);
  const pending = await call(pageA, "GET", `/api/auth/organization/list-invitations?organizationId=${seed.orgId}`);
  const pendingList = Array.isArray(pending.json) ? pending.json : (pending.json?.invitations ?? []);
  check("invites: list pending invitations", pending.status === 200 && pendingList.some((i) => i.id === inv.json.id), `status ${pending.status}`);
  const cancel = await call(pageA, "POST", "/api/auth/organization/cancel-invitation", { invitationId: inv.json.id });
  check("invites: cancel it", cancel.status === 200, `status ${cancel.status}`);
  const active = await call(pageA, "POST", "/api/auth/organization/set-active", { organizationId: seed.orgId });
  const code = await call(pageA, "GET", "/api/orgs/join-code");
  check("invites: get the vault's join code (after making it active)", active.status === 200 && code.status === 200 && typeof code.json.code === "string" && code.json.code.length > 0, `set-active ${active.status}, join-code ${code.status}`);


  // ---- W5b: the note drawer (Option B) ------------------------------------
  const drawer = (pg) => pg.locator(".web-drawer");
  const toggle = (pg, tab) => pg.locator(`.web-rail [data-drawer-toggle="${tab}"]`);
  const activeTab = (pg) => pg.locator(".web-drawer .web-drawer-title").innerText();
  // Access leads with the open note; the vault-wide mode and list sit behind its footer button.
  const showVault = async (pg) => {
    const foot = pg.locator(".web-drawer .access-vault-foot button");
    await foot.waitFor({ timeout: 15000 });
    if ((await foot.getAttribute("aria-expanded")) !== "true") await foot.click();
  };
  const signOutFromMenu = async (pg) => {
    await pg.locator(".web-vault-switch").click();
    const account = await pg.locator(".web-menu-account").innerText();
    await pg.locator('[role="menuitem"]', { hasText: "Sign out" }).click();
    return account;
  };
  const settle = (pg) => pg.waitForTimeout(600);

  // Both people on the image note: the owner (A) and the writer (B, still open there).
  await pageA.goto(imageUrl, { waitUntil: "load" });
  await waitIn(pageA, "Notes from the planning session.");
  if (new URL(pageB.url()).pathname !== new URL(imageUrl).pathname) {
    await pageB.goto(imageUrl, { waitUntil: "load" });
    await waitIn(pageB, "Notes from the planning session.");
  }
  const toolLabels = await pageA.locator(".web-rail button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
  check(
    "the right rail shows the three panel icons",
    JSON.stringify(toolLabels) === JSON.stringify(["Version history", "Access", "People"]) && (await drawer(pageA).count()) === 0,
    JSON.stringify(toolLabels),
  );

  // Access: the vault's mode and the open note, from the server.
  await toggle(pageA, "access").click();
  await drawer(pageA).waitFor({ timeout: 10000 });
  await showVault(pageA);
  await pageA.locator(".web-drawer .access-seg button.active, .web-drawer .access-seg button[aria-pressed='true']").first().waitFor({ timeout: 15000 });
  const vaultMode = await pageA.locator(".web-drawer .access-seg button.active, .web-drawer .access-seg button[aria-pressed='true']").first().innerText();
  const accessRows = await pageA.locator(".web-drawer .access-list .access-row").allInnerTexts();
  check(
    "Access icon opens the drawer on Access: Entire vault reads Shared, the vault's notes are listed",
    (await activeTab(pageA)) === "Access" && /Shared/.test(vaultMode) && ["Onboarding checklist", "Welcome", "Whiteboard"].every((n) => accessRows.some((r) => r.includes(n))),
    `mode ${JSON.stringify(vaultMode)}, rows ${JSON.stringify(accessRows)}`,
  );
  const guestRow = pageA.locator(".web-drawer .access-prow", { hasText: seed.guest.name });
  await guestRow.waitFor({ timeout: 15000 });
  const selectedRow = await pageA.locator(".web-drawer .access-list .access-row.sel").allInnerTexts();
  check(
    "…with the open note selected and its people listed (the guest's per-person Private shown)",
    selectedRow.some((r) => r.includes("Whiteboard")) && (await guestRow.innerText()).includes("Private"),
    `selected ${JSON.stringify(selectedRow)}, guest ${JSON.stringify(await guestRow.innerText())}`,
  );
  await settle(pageA); // the selection's own scroll first, then back to the top for the shot
  await pageA.locator(".web-drawer-body").evaluate((el) => el.scrollTo({ top: 0 }));
  await settle(pageA);
  await pageA.screenshot({ path: join(SHOTS, "w5b-built-access.png") });

  // The same icon closes it; the close button and Esc close it too.
  await toggle(pageA, "access").click();
  await drawer(pageA).waitFor({ state: "detached", timeout: 5000 });
  check("clicking the Access icon again closes the drawer", (await drawer(pageA).count()) === 0);
  await toggle(pageA, "people").click();
  await drawer(pageA).waitFor({ timeout: 5000 });
  await toggle(pageA, "history").click();
  check(
    "a second icon switches the one drawer to its tab (still one drawer)",
    (await drawer(pageA).count()) === 1 && (await activeTab(pageA)) === "Version history",
  );
  await pageA.locator(".web-drawer .web-drawer-close").click();
  await drawer(pageA).waitFor({ state: "detached", timeout: 5000 });
  check("the close button closes it", (await drawer(pageA).count()) === 0);

  // Keyboard: focus an icon, Enter opens with focus on the panel's title,
  // Esc closes and gives focus back to the icon.
  await toggle(pageA, "access").focus();
  await pageA.keyboard.press("Enter");
  await drawer(pageA).waitFor({ timeout: 5000 });
  const focused = await pageA.evaluate(() => document.activeElement?.id ?? "");
  await pageA.keyboard.press("Escape");
  await drawer(pageA).waitFor({ state: "detached", timeout: 5000 });
  const focusBack = await pageA.evaluate(() => document.activeElement?.getAttribute("data-drawer-toggle") ?? "");
  check(
    "keyboard: Enter on an icon opens it with focus on the panel's title, Esc closes and refocuses the icon",
    focused === "web-drawer-title-access" && focusBack === "access",
    `focus ${focused}, back on ${focusBack}`,
  );

  // The rail is a vertical toolbar: the arrow keys move focus between its icons.
  await toggle(pageA, "history").focus();
  await pageA.keyboard.press("ArrowDown");
  const toolRight = await pageA.evaluate(() => document.activeElement?.getAttribute("data-drawer-toggle") ?? "");
  await pageA.keyboard.press("ArrowUp");
  await pageA.keyboard.press("ArrowUp");
  const toolWrap = await pageA.evaluate(() => document.activeElement?.getAttribute("data-drawer-toggle") ?? "");
  check(
    "keyboard: in the rail ArrowDown moves History → Access, ArrowUp wraps History → People (panel stays closed)",
    toolRight === "access" && toolWrap === "people" && (await drawer(pageA).count()) === 0,
    `right ${toolRight}, wrap ${toolWrap}`,
  );

  // People: the writer (online in this vault, on this note) and the join code.
  await toggle(pageA, "people").click();
  await drawer(pageA).waitFor({ timeout: 5000 });
  const writerOnline = pageA.locator(`.web-drawer .presence-section[data-section="online"] .presence-peer[data-user-id="${seed.writer.userId}"]`);
  await writerOnline.waitFor({ timeout: 20000 });
  const writerInNote = pageA.locator(`.web-drawer .presence-section[data-section="note"] .presence-peer[data-user-id="${seed.writer.userId}"]`);
  await writerInNote.waitFor({ timeout: 20000 });
  check(
    "People: the writer shows under Online now and In this note (vault presence over /vault-sync, presence only)",
    (await writerOnline.innerText()).includes(seed.writer.name) && (await writerInNote.count()) === 1,
  );
  const joinCodeEl = pageA.locator(".web-drawer .join-code");
  await joinCodeEl.waitFor({ timeout: 15000 });
  const joinCode = (await joinCodeEl.innerText()).trim();
  const memberNames = await pageA.locator(".web-drawer .member-list .member-name").allInnerTexts();
  check(
    "People: the Members section shows the vault's join code and its members",
    joinCode.length > 0 && [seed.writer.name, seed.viewer.name, seed.guest.name].every((n) => memberNames.some((m) => m.includes(n))),
    `code ${joinCode}, members ${JSON.stringify(memberNames)}`,
  );
  await pageA.locator(".web-drawer-body").evaluate((el) => el.scrollTo({ top: 0 }));
  await settle(pageA);
  await pageA.screenshot({ path: join(SHOTS, "w5b-built-people.png") });

  // History, on the note with stored versions: listed, previewed over the
  // note on hover, and restored with the component's own Revert.
  await pageA.goto(welcomeUrl, { waitUntil: "load" });
  await waitIn(pageA, "Welcome to the handbook (draft).");
  await toggle(pageA, "history").click();
  await drawer(pageA).waitFor({ timeout: 5000 });
  const apiVersions = (await call(pageA, "GET", `/api/notes/${seed.versions.docId}/versions`)).json.versions;
  const versionRows = pageA.locator(".web-drawer .version-list .version-row:not(.current-row)");
  await pageA.waitForFunction((n) => document.querySelectorAll(".web-drawer .version-list .version-row:not(.current-row)").length === n, apiVersions.length, { timeout: 15000 });
  check("History icon opens History: every stored version is listed", (await versionRows.count()) === apiVersions.length && apiVersions.length >= 2, `${await versionRows.count()} rows, ${apiVersions.length} versions`);
  const fullIdx = apiVersions.findIndex((v) => v.id === seed.versions.ids[1]);
  await versionRows.nth(fullIdx).hover();
  await pageA.locator(".web-note .version-preview .cm-content").waitFor({ timeout: 10000 });
  await pageA.waitForFunction(() => (document.querySelector(".web-note .version-preview .cm-content")?.textContent ?? "").includes("browse the rest at your own pace"), null, { timeout: 10000 });
  const pill = await pageA.locator(".web-note .version-preview-pill").innerText();
  check(
    "hovering a version previews its text over the note, read-only, with the desktop's pill",
    /Viewing version from .* read-only/.test(pill) &&
      !((await pageA.locator(".web-note .editor-host .cm-content").textContent()) ?? "").includes("browse the rest at your own pace"),
    pill,
  );
  await settle(pageA);
  await pageA.screenshot({ path: join(SHOTS, "w5b-built-history.png") });
  await versionRows.nth(fullIdx).locator(".version-revert").click();
  await waitIn(pageA, "browse the rest at your own pace", 15000);
  check("Revert in History restores that version into the live note", (await pageA.locator(".web-note .version-preview").count()) === 0);
  await pageA.keyboard.press("Escape");
  await drawer(pageA).waitFor({ state: "detached", timeout: 5000 });
  check("Esc closes the drawer", (await drawer(pageA).count()) === 0);

  // Change one access setting in the drawer: the guest (Private on the image
  // note, by name) is set back to Inherited, and gains the note.
  const G2 = await signedInContext("G2", seed.guest.email, seed.guest.password);
  await G2.pg.waitForSelector(".web-tree .tree-row");
  check("before: the guest's tree has no Whiteboard", !(await G2.pg.locator(".web-tree .tree-row").allInnerTexts()).includes("Whiteboard"));
  // The guest is a plain member: Access lists what they can read (not the
  // server's full structure, which only managers fetch), on the open note.
  // Sign-in lands on Home, so open their first note from the tree.
  await G2.pg.locator(".web-tree .tree-row").first().click();
  await G2.pg.locator(".web-note .cm-content").first().waitFor({ timeout: 15000 });
  const guestNote = (await G2.pg.locator(".web-note-title").innerText()).trim();
  await toggle(G2.pg, "access").click();
  await drawer(G2.pg).waitFor({ timeout: 10000 });
  await showVault(G2.pg);
  await G2.pg.locator(".web-drawer .access-list .access-row.sel").waitFor({ timeout: 15000 });
  const guestAccessRows = await G2.pg.locator(".web-drawer .access-list .access-row").allInnerTexts();
  const guestSelected = await G2.pg.locator(".web-drawer .access-list .access-row.sel").allInnerTexts();
  const guestDrawerText = await drawer(G2.pg).innerText();
  check(
    "a member (not a manager) opens Access on a note they can read: it is selected, their readable notes are listed, the note hidden from them is not",
    guestNote.length > 0 &&
      guestSelected.length === 1 &&
      guestSelected[0].includes(guestNote) &&
      ["Onboarding checklist", "Welcome"].every((n) => guestAccessRows.some((r) => r.includes(n))) &&
      !guestAccessRows.some((r) => r.includes("Whiteboard")) &&
      !guestDrawerText.includes("Nothing synced yet"),
    `note ${JSON.stringify(guestNote)}, selected ${JSON.stringify(guestSelected)}, rows ${JSON.stringify(guestAccessRows)}`,
  );
  await toggle(G2.pg, "access").click();
  await drawer(G2.pg).waitFor({ state: "detached", timeout: 5000 });
  await pageA.goto(imageUrl, { waitUntil: "load" });
  await waitIn(pageA, "Notes from the planning session.");
  await toggle(pageA, "access").click();
  const guestRow2 = pageA.locator(".web-drawer .access-prow", { hasText: seed.guest.name });
  await guestRow2.waitFor({ timeout: 15000 });
  // Selecting the open note scrolls its controls into view, and a scroll
  // dismisses an open menu (as on the desktop). Scroll events land a frame
  // late, so the trigger is brought into view and left to settle first.
  const guestTrigger = guestRow2.getByRole("button", { name: `Access for ${seed.guest.name}` });
  await pageA.waitForTimeout(800);
  await guestTrigger.scrollIntoViewIfNeeded();
  await pageA.waitForTimeout(400);
  await guestTrigger.click();
  await pageA.getByRole("menuitemradio", { name: /Inherited/ }).click();
  await pageA.waitForFunction(
    (name) => [...document.querySelectorAll(".web-drawer .access-prow")].some((r) => r.textContent.includes(name) && r.textContent.includes("Inherited")),
    seed.guest.name,
    { timeout: 15000 },
  );
  const guestShares = await db.query(
    "SELECT permission FROM shares WHERE resource_id = $1 AND principal_type = 'user' AND principal_id = $2",
    [seed.imageNote.docId, seed.guest.userId],
  );
  check("in the drawer, the guest's access to the note is set to Inherited (their deny row is gone)", guestShares.rows.length === 0, JSON.stringify(guestShares.rows));
  await G2.pg.reload({ waitUntil: "load" });
  await G2.pg.waitForFunction(() => [...document.querySelectorAll(".web-tree .tree-row")].some((r) => r.textContent === "Whiteboard"), null, { timeout: 15000 });
  await G2.pg.locator(".web-tree .tree-row", { hasText: "Whiteboard" }).click();
  await waitIn(G2.pg, "Notes from the planning session.");
  check("…and the guest now has the note: it is in their tree and opens with its text", true);
  await G2.ctx.close();

  // Join code from People: a brand-new user joins with it and lands in the vault.
  const J = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const pageJ = await J.newPage();
  watch(pageJ, "J");
  await pageJ.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  const signUp = await call(pageJ, "POST", "/api/auth/sign-up/email", { email: "joiner@example.com", password: seed.password, name: "Sample Joiner" });
  await pageJ.goto(`${ORIGIN}/`, { waitUntil: "load" });
  await pageJ.locator(".web-message").waitFor({ timeout: 15000 });
  const noVaultText = await pageJ.locator(".web-message").innerText();
  check(
    "a signed-in user in no vault sees the message with the drawer footer's account row and Sign out under it",
    noVaultText.includes("not a member of any workspace") &&
      (await pageJ.locator(".web-message .web-message-account", { hasText: "Sample Joiner" }).getByRole("button", { name: "Sign out" }).count()) === 1,
    JSON.stringify(noVaultText),
  );
  check("a new user signs up", signUp.status === 200, `sign-up ${signUp.status}`);
  // The join form on that screen: empty can't be sent, typing reads upper-case,
  // an unknown code shows the server's message and stays, the real one lands.
  const joinForm = pageJ.locator(".web-message .web-join");
  const joinField = joinForm.getByLabel("Have a join code?");
  const joinButton = joinForm.getByRole("button", { name: "Join workspace" });
  check("…sees a join-code field and a disabled Join vault button while it is empty", (await joinField.count()) === 1 && (await joinButton.isDisabled()));
  await pageJ.evaluate(() => {
    window.__noReload = true;
  });
  await joinField.pressSequentially("zzzz9999");
  check("…the field upper-cases what is typed", (await joinField.inputValue()) === "ZZZZ9999", await joinField.inputValue());
  // The unknown code's 404 is the expected answer; Chromium logs it as a
  // console error. As in the revoke window: let through only that one log line,
  // only for page J, only when the 404 came from POST /api/orgs/join.
  const joinWindowStart = problems.length;
  const notFound = [];
  const on404 = (res) => {
    if (res.status() === 404) notFound.push(`${res.request().method()} ${new URL(res.url()).pathname}`);
  };
  pageJ.on("response", on404);
  await joinButton.click();
  await joinForm.locator(".web-join-error").waitFor({ timeout: 15000 });
  pageJ.off("response", on404);
  const joinWindow = problems.splice(joinWindowStart);
  const expected404 = joinWindow.filter((p) => /^\[J\] console\.error: Failed to load resource: the server responded with a status of 404/.test(p));
  problems.push(...joinWindow.filter((p) => !expected404.includes(p)));
  check(
    "…the only console error for the unknown code is the browser's log of its 404 from POST /api/orgs/join",
    expected404.length === notFound.length && notFound.length === 1 && notFound[0] === "POST /api/orgs/join",
    `404s: ${JSON.stringify(notFound)}, logged: ${expected404.length}`,
  );
  check(
    "…an unknown code shows the server's message under the field and stays on the screen",
    (await joinForm.locator(".web-join-error").innerText()) === "Unknown join code" && !/\/v\//.test(pageJ.url()),
    await joinForm.locator(".web-join-error").innerText(),
  );
  await joinField.fill(joinCode.toLowerCase());
  check("…a pasted lower-case code reads upper-case", (await joinField.inputValue()) === joinCode.toUpperCase(), await joinField.inputValue());
  await pageJ.screenshot({ path: join(SHOTS, "w6-built-join.png") });
  await joinButton.click();
  await pageJ.waitForURL(/\/v\//, { timeout: 15000 });
  check("…Join vault lands in the joined vault without a page load", await pageJ.evaluate(() => window.__noReload === true));
  await pageJ.waitForSelector(".web-tree .tree-row");
  const joinerRows = await pageJ.locator(".web-tree .tree-row").allInnerTexts();
  check(
    "…and opens the vault on web with its notes",
    (await pageJ.locator(".web-sidebar .web-vault-label").innerText()) === "Team Handbook" && joinerRows.includes("Welcome"),
    JSON.stringify(joinerRows),
  );
  await J.close();

  // Phone width: the drawer covers the note, full width.
  const P = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, storageState: await A_context().storageState() });
  const pageP = await P.newPage();
  watch(pageP, "P");
  await pageP.goto(imageUrl, { waitUntil: "load" });
  await waitIn(pageP, "Notes from the planning session.");
  // At phone width the rail is hidden; the tools live in the bar's ⋯ menu.
  await pageP.getByRole("button", { name: "More" }).click();
  await pageP.locator('[role^="menuitem"]', { hasText: "Access" }).click();
  await pageP.locator(".web-drawer .access-seg").first().waitFor({ timeout: 15000 });
  const box = await drawer(pageP).boundingBox();
  check("at 390 px the drawer covers the whole viewport", !!box && Math.round(box.x) === 0 && Math.round(box.width) === 390 && Math.round(box.height) === 844, JSON.stringify(box));
  // …and traps Tab: forwards and backwards, focus never leaves it, and wraps.
  await pageP.locator(".web-drawer .web-drawer-close").focus();
  const trapStops = await pageP.locator(".web-drawer").evaluate(
    (el) =>
      [...el.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')].filter(
        (n) => n.tabIndex >= 0 && n.getClientRects().length > 0,
      ).length,
  );
  const inDrawer = () => pageP.evaluate(() => !!document.activeElement?.closest(".web-drawer"));
  let trapped = true;
  for (let i = 0; i < trapStops + 3; i++) {
    await pageP.keyboard.press("Tab");
    if (!(await inDrawer())) trapped = false;
  }
  for (let i = 0; i < trapStops + 3; i++) {
    await pageP.keyboard.press("Shift+Tab");
    if (!(await inDrawer())) trapped = false;
  }
  check(`at 390 px Tab and Shift+Tab stay inside the open drawer (${trapStops} stops, each way past the end)`, trapped && trapStops > 2, `${trapStops} stops`);
  await settle(pageP);
  await pageP.locator(".web-drawer-body").evaluate((el) => el.scrollTo({ top: 0 }));
  await pageP.mouse.move(0, 0);
  await settle(pageP);
  await pageP.screenshot({ path: join(SHOTS, "w5b-built-phone.png") });
  await P.close();

  // A vault with no notes: the empty state, the same rail (History disabled),
  // People still opens, and Sign out works.
  const N = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const pageN = await N.newPage();
  watch(pageN, "N");
  await pageN.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
  await pageN.getByLabel("Email").fill(seed.newcomer.email);
  await pageN.getByLabel("Password").fill(seed.newcomer.password);
  await pageN.getByRole("button", { name: "Sign in" }).click();
  await pageN.locator(".web-home-empty").waitFor({ timeout: 15000 });
  const emptyText = await pageN.locator(".web-home-empty").innerText();
  const emptyTools = await pageN.locator(".web-rail button").count();
  check(
    "a vault with no notes lands on Home showing \"No notes yet\" with New note and Invite people, and no note rail",
    emptyText.includes("No notes yet") && emptyText.includes("New note") && emptyText.includes("Invite people") && emptyTools === 0,
    `${JSON.stringify(emptyText)} rail buttons ${emptyTools}`,
  );
  await pageN.locator(".web-home-empty").getByRole("button", { name: "Invite people" }).click();
  await drawer(pageN).waitFor({ timeout: 10000 });
  await pageN.locator(".web-drawer .join-code").waitFor({ timeout: 15000 });
  check("…the People panel opens there", (await activeTab(pageN)) === "People");
  await pageN.locator(".web-drawer-body").evaluate((el) => el.scrollTo({ top: 0 }));
  await pageN.mouse.move(0, 0);
  await settle(pageN);
  await pageN.screenshot({ path: join(SHOTS, "w5b-built-empty.png") });
  const newcomerCookie = (await N.cookies(ORIGIN)).map((c) => `${c.name}=${c.value}`).join("; ");
  const emptyAccount = await signOutFromMenu(pageN);
  check(
    "…the vault menu names the account and holds Sign out",
    emptyAccount.includes(seed.newcomer.name) && emptyAccount.includes(seed.newcomer.email),
    JSON.stringify(emptyAccount),
  );
  await pageN.waitForURL(`${ORIGIN}/sign-in`, { timeout: 15000 });
  await pageN.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 15000 });
  const newcomerAfter = await fetch(`${ORIGIN}/api/vaults`, { headers: { cookie: newcomerCookie } });
  check("…and a user with no readable notes signs out from it: sign-in card, old cookie 401", newcomerAfter.status === 401, `status ${newcomerAfter.status}`);
  await N.close();

  // Sign out from the vault menu: back to the sign-in card, and the old
  // session cookie no longer works.
  const oldCookie = (await A_context().cookies(ORIGIN)).map((c) => `${c.name}=${c.value}`).join("; ");
  check("before sign-out the session cookie works (GET /api/vaults 200)", (await fetch(`${ORIGIN}/api/vaults`, { headers: { cookie: oldCookie } })).status === 200);
  const footer = await signOutFromMenu(pageA);
  await pageA.waitForURL(`${ORIGIN}/sign-in`, { timeout: 15000 });
  await pageA.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 15000 });
  check("Sign out in the vault menu (which names the account) returns to the sign-in card", footer.includes("Sample Reader") && footer.includes(seed.email), JSON.stringify(footer));
  const afterOut = await fetch(`${ORIGIN}/api/vaults`, { headers: { cookie: oldCookie } });
  check("…and the old session cookie now gets 401 from the API", afterOut.status === 401, `status ${afterOut.status}`);
  const keysAfterOut = await cacheKeys(pageA);
  check("…and the browser's offline cache is empty", keysAfterOut.length === 0, JSON.stringify(keysAfterOut));

  await B.ctx.close();
  await C.ctx.close();

  // ---- S2b: the page editor ----------------------------------------------
  const s2bShots = await runS2b({ browser, ORIGIN, seed, db, check, watch, serverDir });

  if (problems.length) {
    console.error(`FAIL: ${problems.length} page/console problem(s)`);
    for (const p of problems) console.error(`  ${p}`);
    exitCode = 1;
  } else {
    console.log("PASS: no uncaught page errors, no console errors");
  }
  console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
  console.log(`S2b screenshots: ${s2bShots.join(" ")}`);
  console.log(
    `screenshots: ${["w2-built-signin.png", "w2-built-note.png", "w3-built-collab.png", "w3-built-collab-b.png", "w5-built-image.png", "w5b-built-access.png", "w5b-built-history.png", "w5b-built-people.png", "w5b-built-phone.png", "w5b-built-empty.png", "w6-built-join.png"].map((f) => join(SHOTS, f)).join(" ")}`,
  );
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
