// Seed for the browser end-to-end run (`app/apps/desktop/scripts/web-e2e.mjs`).
//
// WIPES the database it points at (the same TRUNCATE the test suite uses), then
// creates one user with a password, one vault ("Team Handbook") and two notes
// whose content is stored as Yjs updates, exactly as synced notes are. Generic
// sample data only. Prints one JSON line with what it made.
//
//   DATABASE_URL=postgres://…/<scratch db> pnpm exec tsx scripts/web-e2e-seed.ts

import * as Y from "yjs";
import { closePool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { authPool } from "../src/auth/auth.js";
import { resetDb } from "../tests/helpers/db.js";
import { createOrg, signUp } from "../tests/helpers/auth.js";
import { seedNote, seedVault, seedVaultGrant } from "../tests/helpers/seed.js";

const EMAIL = "reader@example.com";
const PASSWORD = "sample-password-123";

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

  console.log(
    JSON.stringify({ email: EMAIL, password: PASSWORD, userId: user.userId, orgSlug: "team-handbook", vaultId, notes }),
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
