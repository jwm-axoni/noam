// Seed for the browser run of the Needs review inbox
// (`app/apps/desktop/scripts/web-e2e-review.mjs`).
//
// WIPES the database it points at, then creates one owner ("Sample Owner")
// of a vault ("Sample Org") with notes in a few team folders, a freshness
// policy, and a `note_freshness` row per flagged note (written directly, as
// the sweep would have, so every state shows at once). One note is approved
// by a second member, for the preview's "approved … by …" line. Generic
// sample data only. Prints one JSON line with what it made.
//
// Run the server with FRESHNESS_SWEEP_MINUTES=0 so the interval sweep does not
// recompute these rows before the browser looks at them.
//
//   DATABASE_URL=postgres://…/<scratch db> pnpm exec tsx scripts/web-e2e-review-seed.ts

import * as Y from "yjs";
import { closePool, pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { authPool } from "../src/auth/auth.js";
import { recordApproval } from "../src/approvals/store.js";
import { resetDb } from "../tests/helpers/db.js";
import { createOrg, signUp } from "../tests/helpers/auth.js";
import { seedFolder, seedMember, seedNote, seedVault, seedVaultGrant } from "../tests/helpers/seed.js";

const EMAIL = "owner@example.com";
const PASSWORD = "sample-password-123";
const DAY = 86_400_000;

interface Planned {
  folder: string | null;
  name: string;
  body: string;
  state: "overdue" | "stale" | "unapproved" | "due" | null;
  reasons: string[];
  sinceDays: number | null;
  dueInDays: number | null;
  lastCheckedDays: number | null;
}

const PLAN: Planned[] = [
  {
    folder: "HR",
    name: "Expense reimbursement",
    body: "Submit receipts within 30 days of purchase. Managers approve claims under the limit.\n",
    state: "overdue",
    reasons: ["review_overdue"],
    sinceDays: 13,
    dueInDays: -13,
    lastCheckedDays: 105,
  },
  {
    folder: "Finance",
    name: "Travel booking policy",
    body: "Book flights through the travel desk at least two weeks ahead.\n",
    state: "overdue",
    reasons: ["review_overdue"],
    sinceDays: 5,
    dueInDays: -5,
    lastCheckedDays: 97,
  },
  {
    folder: "Engineering/Runbooks",
    name: "On-call rota",
    body:
      "The on-call rota now runs on a two-week cycle. Each engineer covers one week as primary and one week as secondary. Swaps go through the team channel at least 48 hours ahead.\n",
    state: "stale",
    reasons: ["approval_drift", "review_due"],
    sinceDays: 23,
    dueInDays: 26,
    lastCheckedDays: null,
  },
  {
    folder: "IT",
    name: "VPN setup on a new laptop",
    body: "Install the VPN client from the self-service portal, then sign in with your work account.\n",
    state: "stale",
    reasons: ["no_edit"],
    sinceDays: 10,
    dueInDays: null,
    lastCheckedDays: null,
  },
  {
    folder: "Legal",
    name: "Acceptable use of AI tools",
    body: "Only approved assistants may read company documents. Never paste customer data into a public tool.\n",
    state: "unapproved",
    reasons: ["unapproved"],
    sinceDays: 16,
    dueInDays: null,
    lastCheckedDays: null,
  },
  {
    folder: "HR",
    name: "Parental leave",
    body: "Every employee gets paid parental leave after a birth, adoption or foster placement.\n",
    state: "due",
    reasons: ["review_due"],
    sinceDays: 2,
    dueInDays: 10,
    lastCheckedDays: 81,
  },
  {
    folder: null,
    name: "Welcome",
    body: "Start here. This page is fresh and never shows in Needs review.\n",
    state: null,
    reasons: [],
    sinceDays: null,
    dueInDays: null,
    lastCheckedDays: null,
  },
];

async function main() {
  await resetDb();
  const owner = await signUp(EMAIL, PASSWORD, "Sample Owner");
  const org = await createOrg(owner, "Sample Org", "sample-org");
  const vaultId = await seedVault(org.id, "Sample Org");
  await seedVaultGrant(org.id, "edit");
  const approver = await signUp("approver@example.com", PASSWORD, "Maya Chen");
  await seedMember(org.id, approver.userId, "admin");

  await pool.query(
    `INSERT INTO governance_policies (org_id, review_interval_days, stale_after_no_edit_days, approval_drift_days)
     VALUES ($1, 90, 180, 14)`,
    [org.id],
  );

  const folders = new Map<string, string>();
  const folderId = async (path: string): Promise<string> => {
    const known = folders.get(path);
    if (known) return known;
    const slash = path.lastIndexOf("/");
    const parent = slash < 0 ? null : await folderId(path.slice(0, slash));
    const id = await seedFolder(vaultId, parent, path.slice(slash + 1), path, owner.userId);
    folders.set(path, id);
    return id;
  };

  const now = Date.now();
  const at = (days: number | null) => (days === null ? null : new Date(now + days * DAY).toISOString());
  const notes: Array<{ docId: string; title: string; state: string | null }> = [];
  for (const n of PLAN) {
    const relPath = n.folder ? `${n.folder}/${n.name}.md` : `${n.name}.md`;
    const docId = await seedNote(vaultId, n.folder ? await folderId(n.folder) : null, relPath, owner.userId);
    const doc = new Y.Doc();
    doc.getText("content").insert(0, n.body);
    await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
    doc.destroy();
    if (n.name === "On-call rota") {
      await recordApproval({ docId, vaultId, content: "The on-call rota runs weekly.\n", approvedBy: approver.userId });
    }
    if (n.state) {
      await pool.query(
        `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reasons, since, last_reviewed_at, review_due_at, reviewer_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'owner')`,
        [docId, org.id, vaultId, n.state, n.reasons, at(n.sinceDays === null ? null : -n.sinceDays), at(n.lastCheckedDays === null ? null : -n.lastCheckedDays), at(n.dueInDays)],
      );
    }
    notes.push({ docId, title: n.name, state: n.state });
  }
  // These pages are here to be checked, not filed: the owner has left each one
  // without a type, which keeps them out of the Inbox's "To sort" (and leaves
  // their ages alone for the runs that sweep this seed).
  await pool.query(
    "INSERT INTO inbox_dismissals (user_id, doc_id) SELECT $1, id FROM notes WHERE vault_id = $2 ON CONFLICT DO NOTHING",
    [owner.userId, vaultId],
  );

  console.log(JSON.stringify({ email: EMAIL, password: PASSWORD, orgId: org.id, orgSlug: "sample-org", vaultId, notes }));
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
