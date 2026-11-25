// Extra seed for the browser run of the sectioned sidebar
// (`app/apps/desktop/scripts/web-e2e-sidebar.mjs`). Runs AFTER
// `web-e2e-review-seed.ts` on the same database and adds, to its vault:
//   - frontmatter `type`s on a few notes (re-written as CRDT state and
//     indexed, so `/types` and `/notes-list?type=` see them),
//   - a group the owner is in ("Legal team", edit on Legal) and a department
//     the owner is not in ("People Ops", view on HR),
//   - two factories (one paused).
// Generic sample data only. Prints one JSON line with what it made.
//
//   DATABASE_URL=… pnpm exec tsx scripts/web-e2e-sidebar-seed.ts '<review seed json>'

import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { authPool } from "../src/auth/auth.js";
import { closePool, pool } from "../src/db/pool.js";
import { indexDoc } from "../src/index/indexer.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { seedGroup, seedGroupMember, seedGroupShare, seedNote } from "../tests/helpers/seed.js";

const TYPES: Record<string, string> = {
  "Parental leave": "policy",
  "Acceptable use of AI tools": "policy",
  "Travel booking policy": "policy",
  "Expense reimbursement": "policy",
  "On-call rota": "runbook",
  "VPN setup on a new laptop": "runbook",
};

async function setBody(docId: string, text: string): Promise<void> {
  // Replace the whole text in one update so the stored state reads `text`.
  const { rows } = await pool.query("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY id", [docId]);
  const doc = new Y.Doc();
  for (const r of rows) Y.applyUpdate(doc, r.update);
  const before = Y.encodeStateVector(doc);
  const t = doc.getText("content");
  doc.transact(() => {
    t.delete(0, t.length);
    t.insert(0, text);
  });
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc, before));
  doc.destroy();
}

async function main() {
  const seed = JSON.parse(process.argv[2] ?? "{}");
  const { orgId, vaultId } = seed;
  const { rows: owners } = await pool.query(`SELECT "userId" AS id FROM member WHERE "organizationId" = $1 AND role = 'owner'`, [orgId]);
  const ownerId = owners[0].id;

  // A generated index page in HR: the web tree must leave it out (the server
  // flags it from `noam_kind`, never from the "_" in its name).
  const { rows: hrRows } = await pool.query("SELECT id FROM folders WHERE vault_id = $1 AND path = 'HR'", [vaultId]);
  const indexId = await seedNote(vaultId, hrRows[0].id, "HR/_Index.md", ownerId);
  await setBody(indexId, "---\nnoam_kind: index\n---\n# HR\n");

  const { rows: notes } = await pool.query("SELECT id, rel_path FROM notes WHERE vault_id = $1 AND deleted_at IS NULL", [vaultId]);
  for (const n of notes) {
    const stem = n.rel_path.split("/").pop().replace(/\.md$/, "");
    const { rows } = await pool.query("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY id", [n.id]);
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, r.update);
    const text = doc.getText("content").toString();
    doc.destroy();
    if (TYPES[stem]) await setBody(n.id, `---\ntype: ${TYPES[stem]}\n---\n${text}`);
    await indexDoc(n.id);
  }

  const { rows: folders } = await pool.query("SELECT id, path FROM folders WHERE vault_id = $1", [vaultId]);
  const folder = Object.fromEntries(folders.map((f) => [f.path, f.id]));
  const legal = await seedGroup(orgId, "Legal team", "group");
  await seedGroupMember(legal, ownerId);
  await seedGroupShare(orgId, "folder", folder["Legal"], legal, "edit");
  const people = await seedGroup(orgId, "People Ops", "department");
  await seedGroupShare(orgId, "folder", folder["HR"], people, "view");

  const factories = [
    { id: randomUUID(), name: "Weekly project update", status: "active" },
    { id: randomUUID(), name: "Policy digest", status: "paused" },
  ];
  for (const f of factories) {
    await pool.query(
      `INSERT INTO factories (id, organization_id, vault_id, name, owner_user_id, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $5)`,
      [f.id, orgId, vaultId, f.name, ownerId, f.status],
    );
  }

  console.log(JSON.stringify({ legalGroupId: legal, peopleGroupId: people, factories }));
}

main()
  .then(async () => {
    await closePool();
    await authPool.end();
  })
  .catch(async (e) => {
    console.error(e);
    await closePool().catch(() => {});
    await authPool.end().catch(() => {});
    process.exit(1);
  });
