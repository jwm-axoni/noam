// Seed for the browser end-to-end run (`app/apps/desktop/scripts/web-e2e.mjs`).
//
// WIPES the database it points at (the same TRUNCATE the test suite uses), then
// creates one user with a password, one vault ("Team Handbook") and two notes
// whose content is stored as Yjs updates, exactly as synced notes are. Generic
// sample data only. Prints one JSON line with what it made.
//
// W3 adds two more members of the same vault: a writer (edit, through the
// team's vault-wide grant) and a viewer (the same grant, capped at view on both
// notes by a per-user lock, the way the Access panel locks a note for one
// person).
//
// W5 adds a note with an image whose bytes are a seeded blob (as an attachment
// synced from a desktop is), a guest member from whom that note is hidden by
// name (a per-user deny, in the team-shared vault), and two stored versions of
// the second note for the version-history calls.
//
// W5b adds a newcomer who owns a vault of their own with no notes in it, for
// the drawer (and Sign out) with no note open.
//
// S2b adds a vault of its own ("Sample Team", owned by a Sample Owner with a
// Sample Member) for the page editor: a playbook with a heading section, an
// image, a PDF file card and a related-records view over three SOPs it
// `governs` (typed relationships), one of which is hidden from the member.
//
//   DATABASE_URL=postgres://…/<scratch db> pnpm exec tsx scripts/web-e2e-seed.ts

import * as Y from "yjs";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { recordVersion } from "../src/versions/capture.js";
import { closePool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { authPool } from "../src/auth/auth.js";
import { resetDb } from "../tests/helpers/db.js";
import { createOrg, signUp } from "../tests/helpers/auth.js";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { seedDeny, seedFolder, seedMember, seedNote, seedVault, seedVaultGrant } from "../tests/helpers/seed.js";
import { indexDoc } from "../src/index/indexer.js";
import { recordApproval } from "../src/approvals/store.js";

const EMAIL = "reader@example.com";
const PASSWORD = "sample-password-123";
const WRITER_EMAIL = "writer@example.com";
const VIEWER_EMAIL = "viewer@example.com";
const GUEST_EMAIL = "guest@example.com";
const NEWCOMER_EMAIL = "newcomer@example.com";

const IMAGE_NOTE = {
  relPath: "Whiteboard.md",
  body: "Notes from the planning session.\n\n![Planning board](/attachments/planning-board.png)\n\n<img src=\"/attachments/planning-board.png\" alt=\"Board thumbnail\" width=\"120\">\n\nAdd anything we missed below.\n",
};
const IMAGE_REL_PATH = "attachments/planning-board.png";

/** A small RGB PNG (a sample "board": a light card with three coloured columns). */
function samplePng(width = 240, height = 120): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const cols = [
    [92, 124, 250],
    [56, 178, 172],
    [237, 170, 60],
  ];
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const col = Math.floor((x / width) * 3);
      const inCard = y > 16 && y < height - 12 && x % (width / 3) > 8 && x % (width / 3) < width / 3 - 8;
      const [r, g, b] = inCard ? cols[col] : [246, 246, 250];
      const o = y * (width * 3 + 1) + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const NOTES = [
  {
    relPath: "Onboarding checklist.md",
    body: "Your first week, in order. Tick items as you go.\n\n- [ ] Set up your laptop and accounts\n- [ ] Meet your onboarding buddy\n- [ ] Read the team handbook welcome page\n",
  },
  {
    relPath: "Welcome.md",
    body: "Welcome to the team handbook.\n\nStart with the [[Onboarding checklist]], then browse the rest at your own pace.\n",
  },
];

async function main() {
  await resetDb();
  const user = await signUp(EMAIL, PASSWORD, "Sample Reader");
  const org = await createOrg(user, "Team Handbook", "team-handbook");
  const vaultId = await seedVault(org.id, "Team Handbook");
  // The posture `POST /api/vaults` gives a new vault: shared with the team.
  await seedVaultGrant(org.id, "edit");

  const notes: Array<{ docId: string; relPath: string; body: string }> = [];
  for (const n of NOTES) {
    const docId = await seedNote(vaultId, null, n.relPath, user.userId);
    const doc = new Y.Doc();
    doc.getText("content").insert(0, n.body);
    await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
    doc.destroy();
    notes.push({ docId, relPath: n.relPath, body: n.body });
  }

  const writer = await signUp(WRITER_EMAIL, PASSWORD, "Sample Writer");
  await seedMember(org.id, writer.userId, "member");
  const viewer = await signUp(VIEWER_EMAIL, PASSWORD, "Sample Viewer");
  await seedMember(org.id, viewer.userId, "member");
  for (const n of notes) {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'file', $3, 'user', $4, 'locked')`,
      [randomUUID(), org.id, n.docId, viewer.userId],
    );
  }

  // W5: the image note, its blob and its index row (what the server derives
  // from the doc; the blob ACL reads it), hidden from the guest by name.
  const imageDocId = await seedNote(vaultId, null, IMAGE_NOTE.relPath, user.userId);
  {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, IMAGE_NOTE.body);
    await appendUpdate(imageDocId, Y.encodeStateAsUpdate(doc));
    doc.destroy();
  }
  await pool.query(
    `INSERT INTO note_index (doc_id, vault_id, title, content, vector, updated_at)
     VALUES ($1, $2, $3, $4, '[]'::jsonb, now())`,
    [imageDocId, vaultId, "Whiteboard", IMAGE_NOTE.body],
  );
  const png = samplePng();
  const blobId = randomUUID();
  await pool.query(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
     VALUES ($1, $2, $3, $4, $5, 'image/png', $6, $7, $8)`,
    [blobId, vaultId, org.id, createHash("sha256").update(png).digest("hex"), png.byteLength, png, IMAGE_REL_PATH, "planning-board.png"],
  );
  const guest = await signUp(GUEST_EMAIL, PASSWORD, "Sample Guest");
  await seedMember(org.id, guest.userId, "member");
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'file', $3, 'user', $4, 'denied')`,
    [randomUUID(), org.id, imageDocId, guest.userId],
  );

  // Two stored versions of the second note: an older draft, then today's text.
  const welcome = notes[1];
  const olderWelcome = "Welcome to the handbook (draft).\n";
  const versionIds = [
    await recordVersion({ vaultId, docId: welcome.docId, content: olderWelcome, cause: "idle", authorId: user.userId }),
    await recordVersion({ vaultId, docId: welcome.docId, content: welcome.body, cause: "idle", authorId: user.userId }),
  ];

  // A vault with no notes, owned by someone who is in no other vault.
  const newcomer = await signUp(NEWCOMER_EMAIL, PASSWORD, "Sample Newcomer");
  const emptyOrg = await createOrg(newcomer, "Empty Vault", "empty-vault");
  const emptyVaultId = await seedVault(emptyOrg.id, "Empty Vault");

  const s2b = await seedS2b();

  console.log(
    JSON.stringify({
      s2b,
      email: EMAIL,
      password: PASSWORD,
      userId: user.userId,
      orgId: org.id,
      orgSlug: "team-handbook",
      vaultId,
      notes,
      writer: { email: WRITER_EMAIL, password: PASSWORD, userId: writer.userId, name: "Sample Writer" },
      viewer: { email: VIEWER_EMAIL, password: PASSWORD, userId: viewer.userId, name: "Sample Viewer" },
      guest: { email: GUEST_EMAIL, password: PASSWORD, userId: guest.userId, name: "Sample Guest" },
      imageNote: { docId: imageDocId, relPath: IMAGE_NOTE.relPath, body: IMAGE_NOTE.body },
      blob: { id: blobId, relPath: IMAGE_REL_PATH, size: png.byteLength, sha256: createHash("sha256").update(png).digest("hex") },
      versions: { docId: welcome.docId, olderText: olderWelcome, ids: versionIds },
      newcomer: { email: NEWCOMER_EMAIL, password: PASSWORD, userId: newcomer.userId, name: "Sample Newcomer", orgSlug: "empty-vault", vaultId: emptyVaultId },
    }),
  );
}

/** A one-page PDF ("Sample pricing sheet"), built by hand with a valid xref. */
function samplePdf(): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = "BT /F1 24 Tf 72 720 Td (Sample pricing sheet) Tj ET";
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** The playbook's sample board: four deal-stage columns of sample accounts. */
function sampleBoardSvg(): Buffer {
  const cols = [
    { name: "Qualify", n: 4, ink: "#4c6ef5", fill: "#e7ecff" },
    { name: "Discover", n: 3, ink: "#12a594", fill: "#e2f6f2" },
    { name: "Propose", n: 2, ink: "#e8913a", fill: "#fdf0e1" },
    { name: "Close", n: 1, ink: "#7c5cdb", fill: "#efeafd" },
  ];
  const cards = cols
    .map((c, i) => {
      const x = 20 + i * 182;
      const items = Array.from({ length: c.n }, (_, k) =>
        `<rect x="${x + 10}" y="${70 + k * 38}" width="150" height="30" rx="4" fill="${c.fill}"/>` +
        `<rect x="${x + 10}" y="${70 + k * 38}" width="3" height="30" fill="${c.ink}"/>` +
        `<text x="${x + 20}" y="${89 + k * 38}" font-size="11" fill="#333">Sample account ${"ABCD"[k]}</text>`,
      ).join("");
      return `<rect x="${x}" y="40" width="170" height="200" rx="8" fill="#fff"/>` +
        `<text x="${x + 10}" y="60" font-size="12" font-weight="600" fill="${c.ink}">${c.name} · ${c.n}</text>${items}`;
    })
    .join("");
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="768" height="256" viewBox="0 0 768 256" font-family="Helvetica, Arial, sans-serif">` +
      `<rect width="768" height="256" rx="10" fill="#f4f5fa"/>` +
      `<text x="20" y="26" font-size="14" font-weight="700" fill="#222">Deal stages · Q4 sample pipeline</text>${cards}</svg>`,
    "utf8",
  );
}

const S2B_OWNER_EMAIL = "sample-owner@example.com";
const S2B_MEMBER_EMAIL = "sample-member@example.com";
const PLAYBOOK = [
  "---",
  "noam_relationships:",
  "  - governs:sample-opportunity-sop",
  "  - governs:sample-proposal-template",
  "  - governs:sample-handoff",
  "---",
  "Use this playbook when a new opportunity comes in. It says who owns each step, what to check before the first call, and where the shared files live. ^intro",
  "",
  "## Qualify the opportunity ^qualify",
  "",
  "Confirm budget, timeline and a named sponsor before the first call.",
  "",
  "![Deal stages](/attachments/deal-stages.svg)",
  "",
  "[Sample pricing sheet](/attachments/sample-pricing-sheet.pdf)",
  "",
  "```noam-related",
  "relation: governs",
  "columns: owner",
  "```",
  "",
].join("\n");

async function seedS2b() {
  const owner = await signUp(S2B_OWNER_EMAIL, PASSWORD, "Sample Owner");
  const member = await signUp(S2B_MEMBER_EMAIL, PASSWORD, "Sample Member");
  const org = await createOrg(owner, "Sample Team", "sample-team");
  await seedMember(org.id, member.userId, "member");
  const vaultId = await seedVault(org.id, "Sample Team");
  await seedVaultGrant(org.id, "edit");
  const playbooks = await seedFolder(vaultId, null, "Playbooks", "Playbooks", owner.userId);
  const sops = await seedFolder(vaultId, null, "SOPs", "SOPs", owner.userId);
  const write = async (folder: string | null, relPath: string, body: string) => {
    const docId = await seedNote(vaultId, folder, relPath, owner.userId);
    const doc = new Y.Doc();
    doc.getText("content").insert(0, body);
    await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
    doc.destroy();
    return docId;
  };
  const playbook = await write(playbooks, "Playbooks/Sample Playbook.md", PLAYBOOK);
  const renewal = await write(playbooks, "Playbooks/Renewal Playbook.md", "How we run a renewal.\n");
  const sopBody = "---\nnoam_document_id: sample-opportunity-sop\nowner: Sample Owner\n---\nHow an opportunity moves from first call to close.\n";
  const sop = await write(sops, "SOPs/Opportunity Management SOP.md", sopBody);
  const template = await write(sops, "SOPs/Proposal Template.md", "---\nnoam_document_id: sample-proposal-template\nowner: Sample Writer\n---\nThe proposal outline.\n");
  const handoffBody = "---\nnoam_document_id: sample-handoff\nowner: Sample Owner\n---\nWhat delivery needs from sales.\n";
  const handoff = await write(sops, "SOPs/Handoff to Delivery.md", handoffBody);
  // The handoff is embedded here: the member, who may not read it, sees a
  // neutral placeholder instead of its text.
  const welcome = await write(null, "Welcome.md", "Welcome to the sample team.\n\n![[Handoff to Delivery]]\n");
  for (const id of [playbook, renewal, sop, template, handoff, welcome]) await indexDoc(id);
  // The SOP and the handoff are approved as they stand; the template is a draft.
  await recordApproval({ docId: sop, vaultId, content: sopBody, approvedBy: owner.userId });
  await recordApproval({ docId: handoff, vaultId, content: handoffBody, approvedBy: owner.userId });
  await recordApproval({ docId: template, vaultId, content: "An older outline.\n", approvedBy: owner.userId });
  await pool.query("UPDATE notes SET last_edited_at = now() - interval '2 days' WHERE id = $1", [sop]);
  await pool.query("UPDATE notes SET last_edited_at = now() - interval '8 days' WHERE id = $1", [handoff]);
  await pool.query("UPDATE notes SET last_edited_at = now() WHERE id = $1", [template]);

  const board = sampleBoardSvg();
  const pdf = samplePdf();
  const blobs: Record<string, { id: string; size: number }> = {};
  for (const [rel, bytes, mime] of [
    ["attachments/deal-stages.svg", board, "image/svg+xml"],
    ["attachments/sample-pricing-sheet.pdf", pdf, "application/pdf"],
  ] as const) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, vaultId, org.id, createHash("sha256").update(bytes).digest("hex"), bytes.byteLength, mime, bytes, rel, rel.split("/").pop()],
    );
    blobs[rel] = { id, size: bytes.byteLength };
  }
  // The member may not read the handoff: in the playbook's related view it is absent.
  await seedDeny(org.id, "file", handoff, member.userId);
  return {
    orgSlug: "sample-team",
    vaultId,
    owner: { email: S2B_OWNER_EMAIL, password: PASSWORD, userId: owner.userId },
    member: { email: S2B_MEMBER_EMAIL, password: PASSWORD, userId: member.userId },
    notes: { playbook, renewal, sop, template, handoff, welcome },
    blobs,
  };
}

main()
  .then(async () => {
    await closePool();
    await authPool.end();
  })
  .catch(async (err) => {
    console.error(err);
    process.exit(1);
  });
