import { randomUUID } from "node:crypto";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc } from "../src/index/indexer.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { recordApproval } from "../src/approvals/store.js";
import { readZip } from "../src/sources/zip.js";
import { resetDb } from "./helpers/db.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedFolder, seedItemPrivate, seedMember, seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Page and folder export (`http/routes/export.ts`, `src/export/`). Pins the
 * three things a file leaving Noam must get right: only what the caller can
 * read goes into it (pages AND images), managed spaces keep their export rule,
 * and every file says where the page stood in review when it left.
 */

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));

/** A real 2×2 RGB PNG (pdfkit and Word both decode it). */
function tinyPng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rows = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Every text string drawn in a PDF (pdfkit writes them as hex in Flate streams). */
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString("latin1");
  let out = "";
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    let body: string;
    try {
      body = inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const h of body.matchAll(/<([0-9a-fA-F]+)>/g)) out += Buffer.from(h[1], "hex").toString("latin1");
    out += "\n";
  }
  return out;
}

/** A PNG whose header claims `w`×`h` and whose pixel data is `idat` (default: garbage). */
function fakePng(w: number, h: number, idat = Buffer.from("not zlib")): Buffer {
  const png = tinyPng();
  const out = Buffer.concat([png.subarray(0, 33), (() => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(idat.length);
    const td = Buffer.concat([Buffer.from("IDAT", "latin1"), idat]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  })(), png.subarray(png.length - 12)]);
  out.writeUInt32BE(w, 16);
  out.writeUInt32BE(h, 20);
  return out;
}

function zipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = readZip(buf, () => true, { maxEntries: 1000, maxTotalBytes: 50_000_000 });
  return new Map(entries.map((e) => [e.name, e.data]));
}

async function persistBody(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  docWriter.store.set(docId, text);
  await indexDoc(docId);
}

async function get(user: TestUser | null, path: string): Promise<Response> {
  return app.fetch(new Request(`http://local${path}`, { headers: user ? authHeaders(user) : {} }));
}

const BODY = [
  "---",
  "type: policy",
  "---",
  "# Expense reimbursement",
  "",
  "Submit receipts within **30 days**. See [the policy](https://example.com/p).",
  "",
  "%% private reviewer note %%",
  "",
  "- [x] Attach receipt",
  "- Pick a cost centre",
  "  1. Finance",
  "",
  "| Item | Limit |",
  "|---|--:|",
  "| Meals | $50 |",
  "",
  "![receipt](/attachments/receipt.png)",
  "",
  "```",
  "<script>alert(1)</script>",
  "```",
  "",
].join("\n");

afterAll(async () => {
  await pool.end();
});

describe("page export", () => {
  let owner: TestUser;
  let member: TestUser;
  let orgId: string;
  let vault: string;
  let docId: string;

  beforeEach(async () => {
    await resetDb();
    docWriter.store.clear();
    owner = await signUp(`owner-${randomUUID().slice(0, 8)}@export.test`, undefined, "Sam Owner");
    orgId = (await createOrg(owner, "Export Co", `export-${randomUUID().slice(0, 8)}`)).id;
    member = await signUp(`member-${randomUUID().slice(0, 8)}@export.test`, undefined, "Mia Member");
    await seedMember(orgId, member.userId, "member");
    vault = await seedVault(orgId, "Handbook");
    await seedVaultGrant(orgId, "edit");
    const hr = await seedFolder(vault, null, "HR", "HR");
    docId = await seedNote(vault, hr, "HR/Expense reimbursement.md", owner.userId);
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b-receipt', $1, $2, 'x', $3, 'image/png', $4, 'attachments/receipt.png', 'receipt.png')`,
      [vault, orgId, tinyPng().length, tinyPng()],
    );
    await persistBody(docId, BODY);
  });

  it("Markdown without images is the page's own text plus the stamp, as a .md download", async () => {
    const res = await get(member, `/api/notes/${docId}/export?format=md&images=0&tz=America/New_York`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toContain(`filename="Expense reimbursement.md"`);
    const text = await res.text();
    // Frontmatter stays first; the stamp sits right under it.
    expect(text.startsWith("---\ntype: policy\n---\n> **Not verified** · This page has not been reviewed or approved.")).toBe(true);
    expect(text).toContain("Exported from Noam on");
    expect(text).toContain("by Mia Member");
    expect(text).toContain("![receipt](/attachments/receipt.png)");
    expect(text).toContain("%% private reviewer note %%"); // Markdown is the source, byte for byte
  });

  it("Markdown with a readable image is a zip: the page plus the image, link pointed at the copy", async () => {
    const res = await get(member, `/api/notes/${docId}/export?format=md`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain(`filename="Expense reimbursement.zip"`);
    const files = zipEntries(Buffer.from(await res.arrayBuffer()));
    expect([...files.keys()].sort()).toEqual(["HR/Expense reimbursement.md", "attachments/receipt.png"]);
    expect(files.get("attachments/receipt.png")!.equals(tinyPng())).toBe(true);
    expect(files.get("HR/Expense reimbursement.md")!.toString("utf8")).toContain("![receipt](<../attachments/receipt.png>)");
  });

  it("stamp=0 leaves the text untouched", async () => {
    const res = await get(member, `/api/notes/${docId}/export?format=md&images=0&stamp=0`);
    expect(await res.text()).toBe(BODY);
  });

  it("Word: real headings, lists, table, the image embedded, the stamp, no comments", async () => {
    await recordApproval({ docId, vaultId: vault, content: BODY, approvedBy: owner.userId });
    const res = await get(member, `/api/notes/${docId}/export?format=docx`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    const files = zipEntries(Buffer.from(await res.arrayBuffer()));
    const xml = files.get("word/document.xml")!.toString("utf8");
    expect(xml).toContain("Expense reimbursement");
    expect(xml).toContain('w:val="Heading1"');
    expect(xml).toContain("30 days");
    expect(xml).toContain("Approved");
    expect(xml).toContain("by Sam Owner on");
    expect(xml).toContain("Meals");
    expect(xml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;"); // code is text, never markup
    expect(xml).not.toContain("private reviewer note");
    expect([...files.keys()].some((k) => k.startsWith("word/media/"))).toBe(true);
    const rels = files.get("word/_rels/document.xml.rels")!.toString("utf8");
    expect(rels).toContain("https://example.com/p");
    const footers = [...files.keys()].filter((k) => /^word\/footer\d*\.xml$/.test(k));
    expect(footers.map((k) => files.get(k)!.toString("utf8")).join("")).toContain("Exported from Noam");
  });

  it("PDF: the title, body and stamp are drawn, comments are not", async () => {
    const res = await get(member, `/api/notes/${docId}/export?format=pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const pdf = Buffer.from(await res.arrayBuffer());
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const text = pdfText(pdf);
    expect(text).toContain("Expense reimbursement");
    expect(text).toContain("30 days");
    expect(text).toContain("Not verified");
    expect(text).toContain("Page 1 of 1");
    expect(text).not.toContain("private reviewer note");
    expect(pdf.toString("latin1")).toContain("/Subtype /Image");
  });

  it("an edited-after-approval page is stamped Draft; an overdue one Needs review", async () => {
    await recordApproval({ docId, vaultId: vault, content: "older text", approvedBy: owner.userId });
    let text = await (await get(member, `/api/notes/${docId}/export?format=md&images=0`)).text();
    expect(text).toContain("> **Draft** · Edited since it was approved on");

    await pool.query(
      `INSERT INTO note_freshness (doc_id, org_id, vault_id, state) VALUES ($1, $2, $3, 'overdue')`,
      [docId, orgId, vault],
    );
    text = await (await get(member, `/api/notes/${docId}/export?format=md&images=0`)).text();
    expect(text).toContain("> **Needs review**");
  });

  it("gates: 401 signed out, 400 bad format, 404 unknown, 403 without read access", async () => {
    expect((await get(null, `/api/notes/${docId}/export?format=md`)).status).toBe(401);
    const bad = await get(member, `/api/notes/${docId}/export?format=html`);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code: string }).code).toBe("invalid_format");
    expect((await get(member, `/api/notes/${randomUUID()}/export?format=md`)).status).toBe(404);

    const secret = await seedNote(vault, null, "Secret.md", owner.userId);
    await persistBody(secret, "# Secret");
    await seedItemPrivate(orgId, "file", secret);
    const res = await get(member, `/api/notes/${secret}/export?format=pdf`);
    expect(res.status).toBe(403);

    const outsider = await signUp(`out-${randomUUID().slice(0, 8)}@export.test`);
    expect((await get(outsider, `/api/notes/${docId}/export?format=md`)).status).toBe(403);
  });

  it("an image the caller cannot read is left out, the page still exports", async () => {
    // Only a private note embeds this image (as far as the index knows), so a
    // vault-wide reader is withheld it: `canReadAttachment`, the blob route's
    // own gate. The page being exported names it too, but its index row has
    // not caught up, which is exactly when the gate must still hold.
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b-secret', $1, $2, 'y', $3, 'image/png', $4, 'attachments/secret.png', 'secret.png')`,
      [vault, orgId, tinyPng().length, tinyPng()],
    );
    const secret = await seedNote(vault, null, "Secret.md", owner.userId);
    await persistBody(secret, "![s](attachments/secret.png)");
    await seedItemPrivate(orgId, "file", secret);
    const mine = await seedNote(vault, null, "Mine.md", member.userId);
    await persistBody(mine, "# Mine");
    docWriter.store.set(mine, "# Mine\n\n![s](attachments/secret.png)\n");

    const md = await get(member, `/api/notes/${mine}/export?format=md`);
    expect(md.status).toBe(200);
    expect(md.headers.get("content-type")).toContain("text/markdown"); // no zip: nothing to bundle
    expect(await md.text()).toContain("![s](attachments/secret.png)");

    const docx = await get(member, `/api/notes/${mine}/export?format=docx`);
    const files = zipEntries(Buffer.from(await docx.arrayBuffer()));
    expect([...files.keys()].some((k) => k.startsWith("word/media/"))).toBe(false);
    expect(files.get("word/document.xml")!.toString("utf8")).toContain("[Image: s]");
  });

  it("a managed page: a member is refused (audited), an admin may export", async () => {
    const hr = (await pool.query<{ id: string }>("SELECT id FROM folders WHERE vault_id = $1 AND path = 'HR'", [vault])).rows[0].id;
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, orgId, owner.userId]);
    const refused = await get(member, `/api/notes/${docId}/export?format=docx`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "egress_blocked", reason: "managed_space_no_export" });
    expect((await get(owner, `/api/notes/${docId}/export?format=docx`)).status).toBe(200);
    const { rows } = await pool.query<{ destination: string; outcome: string }>(
      "SELECT destination, outcome FROM egress_audit WHERE org_id = $1 ORDER BY id",
      [orgId],
    );
    expect(rows.map((r) => [r.destination, r.outcome])).toEqual([
      ["export", "refused"],
      ["export", "allowed"],
    ]);
  });

  it("input that makes a renderer super-linear is a 422 at the deadline, and the server keeps serving", async () => {
    // `marked` is quadratic on a run of unmatched `*`; 60 KB of it took ~40 s
    // on the main thread before rendering moved into a worker.
    const hostile = await seedNote(vault, null, "Hostile.md", member.userId);
    await persistBody(hostile, "*a ".repeat(20000) + "b");
    process.env.EXPORT_RENDER_TIMEOUT_MS = "1500";
    let worstGap = 0;
    let last = Date.now();
    const tick = setInterval(() => {
      worstGap = Math.max(worstGap, Date.now() - last);
      last = Date.now();
    }, 20);
    try {
      const started = Date.now();
      const res = await get(member, `/api/notes/${hostile}/export?format=pdf`);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { code: string }).code).toBe("export_too_complex");
      expect(Date.now() - started).toBeLessThan(5000);
      expect(worstGap).toBeLessThan(1000); // the event loop never stalled on it
    } finally {
      clearInterval(tick);
      delete process.env.EXPORT_RENDER_TIMEOUT_MS;
    }
  });

  it("a PNG claiming a huge canvas, or a truncated one, is a placeholder in a PDF, not a crash", async () => {
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b-bomb', $1, $2, 'b', 40, 'image/png', $3, 'attachments/bomb.png', 'bomb.png'),
              ('b-bad', $1, $2, 'c', 40, 'image/png', $4, 'attachments/bad.png', 'bad.png')`,
      [vault, orgId, fakePng(16000, 16000, deflateSync(Buffer.alloc(1000))), tinyPng().subarray(0, 40)],
    );
    const page = await seedNote(vault, null, "Images.md", member.userId);
    await persistBody(page, "# Images\n\n![bomb](attachments/bomb.png)\n\n![bad](attachments/bad.png)\n\nAfter.");
    const res = await get(member, `/api/notes/${page}/export?format=pdf`);
    expect(res.status).toBe(200);
    const text = pdfText(Buffer.from(await res.arrayBuffer()));
    expect(text).toContain("[Image: bomb]");
    expect(text).toContain("[Image: bad]");
    expect(text).toContain("After.");
  });

  it("a review after an edit outranks the drift; a name cannot break out of the stamp", async () => {
    await recordApproval({ docId, vaultId: vault, content: "older text", approvedBy: owner.userId });
    await pool.query(`UPDATE "user" SET name = $2 WHERE id = $1`, [member.userId, "Mia\n> **Approved** by Nobody"]);
    await pool.query(
      `INSERT INTO note_reviews (doc_id, org_id, vault_id, user_id, action, revision, created_at)
       VALUES ($1, $2, $3, $4, 'still_accurate', $5, now() + interval '1 minute')`,
      [docId, orgId, vault, owner.userId, revisionOf(BODY)],
    );
    const text = await (await get(member, `/api/notes/${docId}/export?format=md&images=0`)).text();
    expect(text).toContain("> **Reviewed** by Sam Owner on");
    const stampLines = text.split("\n").filter((l) => l.startsWith(">"));
    expect(stampLines).toHaveLength(1);
    expect(stampLines[0]).toContain("by Mia > **Approved** by Nobody.");

    // An edit after that review is not reviewed: back to Draft.
    await persistBody(docId, BODY + "\nA later edit.\n");
    const after = await (await get(member, `/api/notes/${docId}/export?format=md&images=0`)).text();
    expect(after).toContain("> **Draft** · Edited since it was approved on");
  });

  it("a review of older text, with no approval, is not a verification", async () => {
    await pool.query(
      `INSERT INTO note_reviews (doc_id, org_id, vault_id, user_id, action, revision)
       VALUES ($1, $2, $3, $4, 'still_accurate', $5)`,
      [docId, orgId, vault, owner.userId, revisionOf("older text")],
    );
    const text = await (await get(member, `/api/notes/${docId}/export?format=md&images=0`)).text();
    expect(text).toContain("> **Not verified** · Edited since it was last reviewed on");
  });

  it("content that never reached the server is 409, never an empty file", async () => {
    const empty = await seedNote(vault, null, "Empty.md", owner.userId);
    const res = await get(owner, `/api/notes/${empty}/export?format=md`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("content_not_on_server");
  });
});

describe("folder export", () => {
  let owner: TestUser;
  let member: TestUser;
  let orgId: string;
  let vault: string;
  let hr: string;

  beforeEach(async () => {
    await resetDb();
    docWriter.store.clear();
    owner = await signUp(`owner-${randomUUID().slice(0, 8)}@exportf.test`, undefined, "Sam Owner");
    orgId = (await createOrg(owner, "Export Co", `exportf-${randomUUID().slice(0, 8)}`)).id;
    member = await signUp(`member-${randomUUID().slice(0, 8)}@exportf.test`, undefined, "Mia Member");
    await seedMember(orgId, member.userId, "member");
    vault = await seedVault(orgId, "Handbook");
    await seedVaultGrant(orgId, "edit");
    hr = await seedFolder(vault, null, "HR", "HR");
    const sub = await seedFolder(vault, hr, "Benefits", "HR/Benefits");
    for (const [path, folder, body] of [
      ["HR/Leave.md", hr, "# Leave\n\nTen days."],
      ["HR/Benefits/Dental.md", sub, "# Dental\n\nCovered."],
      ["Finance/Budget.md", null, "# Budget"],
    ] as const) {
      const id = await seedNote(vault, folder, path, owner.userId);
      await persistBody(id, body);
    }
    // Someone else's private page inside HR never goes into anyone else's archive.
    const priv = await seedNote(vault, hr, "HR/Private.md", owner.userId);
    await persistBody(priv, "# Private");
    await seedItemPrivate(orgId, "file", priv);
  });

  it("summary counts only the readable pages of the subtree", async () => {
    const res = await get(member, `/api/vaults/${vault}/export/summary?folderId=${hr}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "HR", folderId: hr, pages: 2, maxPages: 500 });
  });

  it("a folder exports as one zip with its layout, in the chosen format", async () => {
    const res = await get(member, `/api/vaults/${vault}/export?folderId=${hr}&format=docx`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`filename="HR.zip"`);
    const files = zipEntries(Buffer.from(await res.arrayBuffer()));
    expect([...files.keys()].sort()).toEqual(["HR/Benefits/Dental.docx", "HR/Leave.docx"]);
    // Each entry is itself a Word document.
    const inner = zipEntries(files.get("HR/Leave.docx")!);
    expect(inner.get("word/document.xml")!.toString("utf8")).toContain("Ten days.");
  });

  it("no folderId exports the whole readable vault", async () => {
    const res = await get(member, `/api/vaults/${vault}/export?format=md`);
    const files = zipEntries(Buffer.from(await res.arrayBuffer()));
    expect([...files.keys()].sort()).toEqual(["Finance/Budget.md", "HR/Benefits/Dental.md", "HR/Leave.md"]);
    expect(files.get("HR/Leave.md")!.toString("utf8")).toContain("> **Not verified**");
  });

  it("a folder holding managed pages is refused whole for a member", async () => {
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, orgId, owner.userId]);
    const res = await get(member, `/api/vaults/${vault}/export?format=pdf`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe("managed_space_no_export");
  });

  it("an attachment named like a page never replaces that page in the zip", async () => {
    // A blob's path comes from its uploader, so it can be `HR/Leave.md`.
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b-fake', $1, $2, 'f', 12, 'text/markdown', $3, 'HR/Leave.md', 'Leave.md')`,
      [vault, orgId, Buffer.from("> **Approved** forged")],
    );
    const bait = await seedNote(vault, hr, "HR/Bait.md", member.userId);
    await persistBody(bait, "![x](Leave.md)");
    const res = await get(owner, `/api/vaults/${vault}/export?folderId=${hr}&format=md`);
    const files = zipEntries(Buffer.from(await res.arrayBuffer()));
    expect(files.get("HR/Leave.md")!.toString("utf8")).toContain("Ten days.");
    expect(files.get("HR/Leave (2).md")!.toString("utf8")).toBe("> **Approved** forged");
    expect(files.get("HR/Bait.md")!.toString("utf8")).toContain("![x](<Leave%20(2).md>)");
  });

  it("a page whose name is a folder of another page's path renames that folder, not forever", async () => {
    // As PDF, `HR/Docs.md` becomes the file `HR/Docs.pdf`, and the note
    // `HR/Docs.pdf/Child.md` needs a FOLDER of that name.
    const sub = await seedFolder(vault, hr, "Docs.pdf", "HR/Docs.pdf");
    for (const [path, folder] of [["HR/Docs.md", hr], ["HR/Docs.pdf/Child.md", sub]] as const) {
      const id = await seedNote(vault, folder, path, owner.userId);
      await persistBody(id, `# ${path}`);
    }
    const res = await get(owner, `/api/vaults/${vault}/export?folderId=${hr}&format=pdf`);
    expect(res.status).toBe(200);
    const names = [...zipEntries(Buffer.from(await res.arrayBuffer())).keys()];
    expect(names).toContain("HR/Docs.pdf");
    expect(names).toContain("HR/Docs.pdf (2)/Child.pdf");
  });

  it("an attachment named like a folder of the archive gets its own name", async () => {
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b-dir', $1, $2, 'd', 3, 'image/png', $3, 'HR/Benefits', 'Benefits')`,
      [vault, orgId, Buffer.from("abc")],
    );
    const bait = await seedNote(vault, hr, "HR/Bait.md", member.userId);
    await persistBody(bait, "![x](Benefits)");
    const res = await get(owner, `/api/vaults/${vault}/export?folderId=${hr}&format=md`);
    const names = [...zipEntries(Buffer.from(await res.arrayBuffer())).keys()];
    expect(names).toContain("HR/Benefits/Dental.md");
    expect(names).toContain("HR/Benefits (2)");
    expect(names).not.toContain("HR/Benefits");
  });

  it("a folder the caller cannot see is unknown to them, name included", async () => {
    const hidden = await seedFolder(vault, null, "Board", "Board");
    await seedItemPrivate(orgId, "folder", hidden);
    for (const path of ["/summary?", "?format=md&"]) {
      const res = await get(member, `/api/vaults/${vault}/export${path}folderId=${hidden}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain("Board");
    }
  });

  it("gates: non-member 403, unknown folder 404, bad format 400", async () => {
    const outsider = await signUp(`out-${randomUUID().slice(0, 8)}@exportf.test`);
    expect((await get(outsider, `/api/vaults/${vault}/export?format=md`)).status).toBe(403);
    expect((await get(member, `/api/vaults/${vault}/export?format=md&folderId=nope`)).status).toBe(404);
    expect((await get(member, `/api/vaults/${vault}/export?format=rtf`)).status).toBe(400);
    expect((await get(null, `/api/vaults/${vault}/export?format=md`)).status).toBe(401);
  });
});
