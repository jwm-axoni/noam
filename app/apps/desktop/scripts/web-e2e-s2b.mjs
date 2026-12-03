// S2b in the browser: the page editor on the real built web app, against the
// real server. Called from web-e2e.mjs with its browser, seed and helpers.
//
// Owner at 1280×800: `^id` anchors are hidden (and shown on the caret's line);
// hovering a block shows the grip and "+"; dragging a paragraph above the
// heading reorders the blocks in the server's Yjs text with its ids intact,
// and ONE undo puts it back; the keyboard move does the same; "/" at the start
// of a line opens the grouped insert menu (Basic first) and Heading 2 inserts `## `;
// a pasted image uploads and shows; the seeded attachment link is a PDF card
// (name, type, size); the related view lists the three governed records.
// Member: the same view lists two (the handoff, which they may not read, is
// absent from the DOM and the response), and a `![[Handoff to Delivery]]`
// embed shows a neutral placeholder. Phone at 390×844: a tap shows the block
// handle and outline, "+" opens the Insert below sheet, Heading inserts.
//
// Screenshots (deviceScaleFactor 2) go to WEB_E2E_S2B_SHOTS, default
// <os tmpdir>/noam-web-e2e-shots, as s2b-built-*.png.

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";

export const S2B_SHOTS = [
  "s2b-built-hover.png",
  "s2b-built-menu.png",
  "s2b-built-image.png",
  "s2b-built-card.png",
  "s2b-built-related.png",
  "s2b-built-related-member.png",
  "s2b-built-embed-member.png",
  "s2b-built-phone.png",
  "s2b-built-phone-sheet.png",
];

export async function runS2b({ browser, ORIGIN, seed, db, check, watch, serverDir }) {
  const SHOTS = process.env.WEB_E2E_S2B_SHOTS || join(tmpdir(), "noam-web-e2e-shots");
  mkdirSync(SHOTS, { recursive: true });
  const Y = createRequire(join(serverDir, "package.json"))("yjs");
  const s2b = seed.s2b;
  const playbookUrl = `${ORIGIN}/v/${s2b.orgSlug}/n/${s2b.notes.playbook}`;
  const welcomeUrl = `${ORIGIN}/v/${s2b.orgSlug}/n/${s2b.notes.welcome}`;

  /** The note's text as the server holds it: its Yjs snapshot + updates. */
  async function serverText(docId) {
    const doc = new Y.Doc();
    const snap = await db.query("SELECT snapshot FROM doc_snapshots WHERE doc_id = $1", [docId]);
    if (snap.rows[0]) Y.applyUpdate(doc, new Uint8Array(snap.rows[0].snapshot));
    const ups = await db.query("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY id ASC", [docId]);
    for (const r of ups.rows) Y.applyUpdate(doc, new Uint8Array(r.update));
    const text = doc.getText("content").toString();
    doc.destroy();
    return text;
  }
  async function waitServer(docId, pred, ms = 15000) {
    const start = Date.now();
    let last = "";
    while (Date.now() - start < ms) {
      last = await serverText(docId);
      if (pred(last)) return last;
      await new Promise((r) => setTimeout(r, 200));
    }
    return last;
  }

  async function signIn(who, email, password, ctxOpts) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, ...ctxOpts });
    const pg = await ctx.newPage();
    watch(pg, who);
    await pg.goto(`${ORIGIN}/sign-in`, { waitUntil: "load" });
    await pg.getByLabel("Email").fill(email);
    await pg.getByLabel("Password").fill(password);
    await pg.getByRole("button", { name: "Sign in" }).click();
    await pg.waitForURL(/\/v\//, { timeout: 15000 });
    return { ctx, pg };
  }
  const content = (pg) => pg.locator(".web-note .cm-content");
  const lineWith = (pg, text) => pg.locator(".web-note .cm-line", { hasText: text }).first();
  const relatedRows = (pg) => pg.locator(".web-note .cm-related-table tbody tr");
  const openPlaybook = async (pg) => {
    await pg.goto(playbookUrl, { waitUntil: "load" });
    await pg.waitForFunction(() => document.querySelector(".web-note .cm-related[data-count]"), null, { timeout: 15000 });
    await pg.waitForFunction(() => document.querySelector(".web-note .cm-content")?.getAttribute("contenteditable") === "true", null, { timeout: 15000 });
  };
  /** Line tops in document order, for "which comes first". */
  const order = (pg, texts) =>
    pg.evaluate((ts) => {
      const lines = [...document.querySelectorAll(".web-note .cm-content > *")];
      return ts.map((t) => lines.findIndex((l) => (l.textContent ?? "").includes(t)));
    }, texts);

  const original = await serverText(s2b.notes.playbook);

  // ---- owner, desktop ----------------------------------------------------
  const O = await signIn("S2b owner", s2b.owner.email, s2b.owner.password);
  const po = O.pg;
  const relatedResp = po.waitForResponse((r) => r.url().includes(`/notes/${s2b.notes.playbook}/related`), { timeout: 15000 });
  await openPlaybook(po);
  const ownerRelated = await (await relatedResp).json();

  // Anchors: hidden off the caret's line, shown on it.
  const shown = (await content(po).textContent()) ?? "";
  check("S2b: ^id anchors are hidden in live preview", !shown.includes("^intro") && !shown.includes("^qualify") && shown.includes("Qualify the opportunity"));
  await lineWith(po, "Use this playbook").click();
  await po.keyboard.press("End");
  await po.waitForFunction(
    () => [...document.querySelectorAll(".web-note .cm-line")].some((l) => (l.textContent ?? "").includes("Use this playbook") && (l.textContent ?? "").includes("^intro")),
    null,
    { timeout: 5000 },
  );
  const others = (await content(po).textContent()) ?? "";
  check("S2b: …and revealed on the caret's line only", !others.includes("^qualify"));
  await content(po).evaluate((el) => el.blur());

  // Hover shows the handles beside the hovered block.
  const confirm = lineWith(po, "Confirm budget");
  await confirm.hover();
  const handles = po.locator(".web-note .cm-page-handles");
  await handles.waitFor({ state: "visible", timeout: 5000 });
  const hb = await handles.boundingBox();
  const lb = await confirm.boundingBox();
  check(
    "S2b: hovering a block shows a grip and + beside it",
    (await po.locator(".web-note .cm-page-grip").isVisible()) && (await po.locator(".web-note .cm-page-plus").isVisible()) && Math.abs(hb.y + hb.height / 2 - (lb.y + lb.height / 2)) < lb.height,
    `handles y ${Math.round(hb.y)}, line y ${Math.round(lb.y)}`,
  );
  await po.locator(".web-note .cm-page-grip").hover();
  await po.waitForTimeout(500);
  await po.screenshot({ path: join(SHOTS, "s2b-built-hover.png") });

  // Drag the paragraph above its heading.
  const grip = await po.locator(".web-note .cm-page-grip").boundingBox();
  const heading = await lineWith(po, "Qualify the opportunity").boundingBox();
  await po.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await po.mouse.down();
  for (let i = 1; i <= 8; i++) {
    await po.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + ((heading.y + 3 - (grip.y + grip.height / 2)) * i) / 8);
    await po.waitForTimeout(30);
  }
  await po.mouse.up();
  const [cAfter, qAfter] = await order(po, ["Confirm budget", "Qualify the opportunity"]);
  check("S2b: dragging the paragraph above the heading reorders the blocks", cAfter >= 0 && cAfter < qAfter, `lines ${cAfter} < ${qAfter}`);
  const moved = await waitServer(s2b.notes.playbook, (t) => t.indexOf("Confirm budget") < t.indexOf("## Qualify"));
  check(
    "S2b: …in the server's Yjs text, every ^id byte for byte, nothing else changed",
    moved.indexOf("Confirm budget") < moved.indexOf("## Qualify") &&
      moved.includes("comes in. It says who owns each step, what to check before the first call, and where the shared files live. ^intro") &&
      moved.includes("## Qualify the opportunity ^qualify") &&
      [...moved].sort().join("") === [...original].sort().join(""),
  );
  await content(po).focus();
  await po.keyboard.press("ControlOrMeta+z");
  const undone = await waitServer(s2b.notes.playbook, (t) => t === original);
  const [cUndo, qUndo] = await order(po, ["Confirm budget", "Qualify the opportunity"]);
  check("S2b: ONE undo puts the move back (editor and server)", undone === original && cUndo > qUndo);

  // Keyboard move: Mod-Shift-Alt-ArrowUp, then undo.
  await lineWith(po, "Confirm budget").click();
  await po.keyboard.press("ControlOrMeta+Shift+Alt+ArrowUp");
  const kb = await waitServer(s2b.notes.playbook, (t) => t.indexOf("Confirm budget") < t.indexOf("## Qualify"));
  check("S2b: Ctrl+Shift+Alt+ArrowUp moves the block up one", kb.indexOf("Confirm budget") < kb.indexOf("## Qualify"));
  await po.keyboard.press("ControlOrMeta+z");
  check("S2b: …and one undo restores it", (await waitServer(s2b.notes.playbook, (t) => t === original)) === original);

  // "/" at the start of a new line: the insert menu, then Heading.
  await lineWith(po, "Confirm budget").click();
  await po.keyboard.press("End");
  await po.keyboard.press("Enter");
  await po.keyboard.press("Enter");
  await po.keyboard.type("/");
  const menu = po.locator(".cm-tooltip-autocomplete");
  await menu.waitFor({ state: "visible", timeout: 5000 });
  await po.waitForTimeout(300);
  const labels = (await menu.locator("li .cm-completionLabel").allInnerTexts()).slice(0, 6);
  check(
    "S2b: '/' at the start of a line opens the grouped insert menu, Basic first",
    JSON.stringify(labels) === JSON.stringify(["Text", "Heading 1", "Heading 2", "Heading 3", "Bullet list", "Numbered list"]),
    JSON.stringify(labels),
  );
  await po.screenshot({ path: join(SHOTS, "s2b-built-menu.png") });
  await po.keyboard.press("Escape");
  check("S2b: Esc closes the menu", (await menu.count()) === 0 || !(await menu.isVisible()));
  await po.keyboard.type("h2");
  await menu.waitFor({ state: "visible", timeout: 5000 });
  await po.keyboard.press("Enter");
  await po.keyboard.type("Pricing notes");
  await po.waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("Pricing notes"), null, { timeout: 5000 });
  const withHeading = await waitServer(s2b.notes.playbook, (t) => t.includes("\n## Pricing notes"));
  check("S2b: choosing Heading inserts '## ' as plain Markdown", withHeading.includes("before the first call.\n\n## Pricing notes"), JSON.stringify(withHeading.slice(withHeading.lastIndexOf("before the first"), withHeading.lastIndexOf("before the first") + 45)));

  // A pasted image uploads and shows.
  const blobsBefore = (await db.query("SELECT count(*)::int AS n FROM blobs WHERE vault_id = $1", [s2b.vaultId])).rows[0].n;
  await po.keyboard.press("Enter");
  await po.keyboard.press("Enter");
  await po.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 120;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#eef2f7";
    ctx.fillRect(0, 0, 320, 120);
    ctx.fillStyle = "#4f6bed";
    ctx.fillRect(16, 16, 90, 88);
    ctx.fillStyle = "#2f9e8f";
    ctx.fillRect(116, 40, 90, 64);
    ctx.fillStyle = "#c9a227";
    ctx.fillRect(216, 64, 90, 40);
    const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], "pipeline.png", { type: "image/png" }));
    document
      .querySelector(".web-note .cm-content")
      .dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  let pasted = null;
  for (let i = 0; i < 75 && !pasted; i++) {
    const { rows } = await db.query("SELECT id FROM blobs WHERE vault_id = $1 AND rel_path NOT IN ('attachments/deal-stages.svg', 'attachments/sample-pricing-sheet.pdf') ORDER BY created_at DESC LIMIT 1", [s2b.vaultId]);
    pasted = rows[0] ?? null;
    if (!pasted) await new Promise((r) => setTimeout(r, 200));
  }
  check("S2b: a pasted image uploads to the vault's blobs", !!pasted, `blobs ${blobsBefore} → ${blobsBefore + (pasted ? 1 : 0)}`);
  await lineWith(po, "Pricing notes").click();
  const pastedSrc = `/api/blobs/${pasted.id}`;
  await po.waitForFunction(
    (s) => {
      const img = [...document.querySelectorAll(".web-note img")].find((i) => i.getAttribute("src") === s);
      return !!img && img.complete && img.naturalWidth > 0;
    },
    pastedSrc,
    { timeout: 30000 },
  );
  check("S2b: …and shows in the note", true, pastedSrc);
  const boardSrc = `/api/blobs/${s2b.blobs["attachments/deal-stages.svg"].id}`;
  const board = await po.evaluate((s) => {
    const img = [...document.querySelectorAll(".web-note img")].find((i) => i.getAttribute("src") === s);
    return !!img && img.complete && img.naturalWidth > 0;
  }, boardSrc);
  check("S2b: the seeded board image shows too", board);
  await po.locator(".web-note img").first().scrollIntoViewIfNeeded();
  await po.waitForTimeout(300);
  await po.screenshot({ path: join(SHOTS, "s2b-built-image.png") });

  // The PDF card.
  const card = po.locator(".web-note .cm-file-card");
  await card.scrollIntoViewIfNeeded();
  const cardText = (await card.innerText()).replace(/\s+/g, " ");
  const pdfSize = s2b.blobs["attachments/sample-pricing-sheet.pdf"].size;
  check(
    "S2b: the attachment link renders as a PDF card: name, type, size, Open",
    (await card.count()) === 1 &&
      cardText.includes("Sample pricing sheet") &&
      (await card.locator(".cm-file-card-type").innerText()) === "PDF" &&
      cardText.includes(`${pdfSize} B · PDF file`) &&
      (await card.locator(".cm-file-card-open").count()) === 1,
    cardText,
  );
  await po.mouse.move(5, 790);
  await content(po).evaluate((el) => el.blur());
  await po.waitForTimeout(300);
  await po.screenshot({ path: join(SHOTS, "s2b-built-card.png") });

  // The related view, as the owner: three rows.
  const rel = po.locator(".web-note .cm-related");
  await rel.scrollIntoViewIfNeeded();
  const ownerTitles = await relatedRows(po).locator(".cm-related-link").allInnerTexts();
  const ownerStatus = await relatedRows(po).locator(".cm-related-status").allInnerTexts();
  check(
    "S2b: the related view lists the three governed records for the owner",
    JSON.stringify(ownerTitles) === JSON.stringify(["Opportunity Management SOP", "Proposal Template", "Handoff to Delivery"]) &&
      (await rel.getAttribute("data-count")) === "3" &&
      (await rel.locator(".cm-related-count").innerText()).includes("3 related records"),
    JSON.stringify(ownerTitles),
  );
  check("S2b: …with owner and approval status", JSON.stringify(ownerStatus) === JSON.stringify(["Approved", "Draft", "Approved"]) && ownerRelated.items.length === 3, JSON.stringify(ownerStatus));
  const stored = await serverText(s2b.notes.playbook);
  check("S2b: …and nothing of it is written into the note", !stored.includes("Opportunity Management SOP") && !stored.includes("Sample Writer"));
  await po.screenshot({ path: join(SHOTS, "s2b-built-related.png") });

  // The owner can read the handoff: the embed on Welcome is not a placeholder.
  await po.goto(welcomeUrl, { waitUntil: "load" });
  await po.waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("Welcome to the sample team."), null, { timeout: 15000 });
  await po.waitForTimeout(500);
  check("S2b: the owner's ![[Handoff to Delivery]] is not the placeholder", (await po.locator(".web-note .cm-embed-unavailable").count()) === 0);
  await O.ctx.close();

  // ---- member: the handoff is absent -------------------------------------
  const M = await signIn("S2b member", s2b.member.email, s2b.member.password);
  const pm = M.pg;
  const memberResp = pm.waitForResponse((r) => r.url().includes(`/notes/${s2b.notes.playbook}/related`), { timeout: 15000 });
  await openPlaybook(pm);
  const memberRaw = await (await memberResp).text();
  const memberTitles = await relatedRows(pm).locator(".cm-related-link").allInnerTexts();
  const memberRel = pm.locator(".web-note .cm-related");
  check(
    "S2b: the member's related view lists only the two records they may read",
    JSON.stringify(memberTitles) === JSON.stringify(["Opportunity Management SOP", "Proposal Template"]) &&
      (await memberRel.getAttribute("data-count")) === "2" &&
      (await memberRel.locator(".cm-related-count").innerText()).includes("2 related records"),
    JSON.stringify(memberTitles),
  );
  check(
    "S2b: …the handoff is absent from the view and the response (no row, id or title)",
    !(await memberRel.innerText()).includes("Handoff") && !memberRaw.includes("Handoff") && !memberRaw.includes(s2b.notes.handoff),
  );
  await memberRel.scrollIntoViewIfNeeded();
  await pm.mouse.move(5, 790);
  await pm.waitForTimeout(300);
  await pm.screenshot({ path: join(SHOTS, "s2b-built-related-member.png") });

  await pm.goto(welcomeUrl, { waitUntil: "load" });
  await pm.waitForFunction(() => (document.querySelector(".web-note .cm-content")?.textContent ?? "").includes("Welcome to the sample team."), null, { timeout: 15000 });
  const placeholder = pm.locator(".web-note .cm-embed-unavailable");
  await placeholder.waitFor({ timeout: 5000 });
  check(
    "S2b: a ![[note]] embed the member cannot read shows a neutral placeholder",
    (await placeholder.innerText()) === "Embedded note unavailable" && !((await content(pm).textContent()) ?? "").includes("What delivery needs"),
  );
  await pm.screenshot({ path: join(SHOTS, "s2b-built-embed-member.png") });
  await M.ctx.close();

  // ---- phone ---------------------------------------------------------------
  const P = await signIn("S2b phone", s2b.owner.email, s2b.owner.password, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const pp = P.pg;
  await openPlaybook(pp);
  await pp.mouse.move(100, 400);
  check("S2b phone: no hover gutter", !(await pp.locator(".web-note .cm-page-handles").isVisible()));
  const tapLine = lineWith(pp, "Confirm budget");
  await tapLine.scrollIntoViewIfNeeded();
  await tapLine.tap();
  const phoneHandles = pp.locator(".web-note .cm-page-handles.cm-page-handles-phone");
  await phoneHandles.waitFor({ state: "visible", timeout: 5000 });
  check("S2b phone: tapping a block shows its handle and outline", await pp.locator(".web-note .cm-page-selected").isVisible());
  await pp.waitForTimeout(300);
  await pp.screenshot({ path: join(SHOTS, "s2b-built-phone.png") });
  await pp.locator(".web-note .cm-page-plus").tap();
  const sheet = pp.locator(".cm-page-sheet");
  await sheet.waitFor({ state: "visible", timeout: 5000 });
  const items = await sheet.locator(".cm-page-sheet-item").allInnerTexts();
  check(
    "S2b phone: + opens the Insert below sheet with the six kinds",
    (await sheet.innerText()).includes("Insert below") && items.length === 6 && items[1].includes("Heading"),
    JSON.stringify(items),
  );
  await pp.waitForTimeout(300);
  await pp.screenshot({ path: join(SHOTS, "s2b-built-phone-sheet.png") });
  await sheet.locator(".cm-page-sheet-item", { hasText: "Heading" }).tap();
  await pp.keyboard.type("Phone heading");
  const phoneText = await waitServer(s2b.notes.playbook, (t) => t.includes("## Phone heading"));
  check("S2b phone: Heading inserts a heading below the block", /before the first call\.\n\n## Phone heading/.test(phoneText));
  check("S2b phone: the sheet closes after choosing", (await sheet.count()) === 0 || !(await sheet.isVisible()));
  await P.ctx.close();

  return S2B_SHOTS.map((f) => join(SHOTS, f));
}
