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
//   DATABASE_URL=postgres://…/<scratch db> pnpm exec tsx scripts/web-e2e-seed.ts

import * as Y from "yjs";
import { closePool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { authPool } from "../src/auth/auth.js";
import { resetDb } from "../tests/helpers/db.js";
import { createOrg, signUp } from "../tests/helpers/auth.js";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { seedMember, seedNote, seedVault, seedVaultGrant } from "../tests/helpers/seed.js";

const EMAIL = "reader@example.com";
const PASSWORD = "sample-password-123";
const WRITER_EMAIL = "writer@example.com";
const VIEWER_EMAIL = "viewer@example.com";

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

  console.log(
    JSON.stringify({
      email: EMAIL,
      password: PASSWORD,
      userId: user.userId,
      orgId: org.id,
      orgSlug: "team-handbook",
      vaultId,
      notes,
      writer: { email: WRITER_EMAIL, password: PASSWORD, userId: writer.userId, name: "Sample Writer" },
      viewer: { email: VIEWER_EMAIL, password: PASSWORD, userId: viewer.userId, name: "Sample Viewer" },
    }),
  );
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
