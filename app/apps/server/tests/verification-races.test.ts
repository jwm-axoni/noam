import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { createDocWriter, revisionOf, type DocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Lifecycle races (migration 043 follow-up). Each test interleaves two
 * requests at a fixed point — a held `peekContent`, or a row lock held by a
 * second client — never with sleeps.
 */

const real = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);

/** The next `peekContent` reads the text, then waits here until released. */
let gate: { reached: () => void; release: Promise<void> } | null = null;
function holdNextPeek() {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => (reached = r));
  const releaseP = new Promise<void>((r) => (release = r));
  gate = { reached, release: releaseP };
  return { reached: reachedP, release };
}
const docWriter: DocWriter = {
  ...real,
  peekContent: async (vaultId, docId) => {
    const text = await real.peekContent(vaultId, docId);
    const g = gate;
    if (g) {
      gate = null;
      g.reached();
      await g.release;
    }
    return text;
  },
};
const app = createApp(testAppDeps({ docWriter }));

async function req(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${user.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

/** Replace the note's text (one Yjs update that deletes all and inserts `text`). */
async function setBody(docId: string, prev: string | null, text: string) {
  const doc = new Y.Doc();
  const t = doc.getText("content");
  if (prev !== null) {
    const { rows } = await pool.query<{ update: Buffer }>("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY id", [docId]);
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update));
  }
  const before = Y.encodeStateVector(doc);
  doc.transact(() => {
    t.delete(0, t.length);
    t.insert(0, text);
  });
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc, before));
  doc.destroy();
  await indexDoc(docId);
}

/** Wait until some backend is blocked on a lock (a condition, not a timer). */
async function untilSomeoneWaitsOnALock() {
  for (let i = 0; i < 2000; i++) {
    const { rows } = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (rows.length > 0) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("nobody ever waited on a lock");
}

async function fixture() {
  const admin = await signUp(`admin-${randomUUID()}@race.test`);
  const author = await signUp(`author-${randomUUID()}@race.test`);
  const org = await seedOrg("Races", `race-${randomUUID()}`);
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, author.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const doc = await seedNote(vault, null, "policy.md", author.userId);
  await setBody(doc, null, "# Policy\nA\n");
  const put = await req(admin, "PUT", `/orgs/${org}/governance`, {
    default: { reviewIntervalDays: null, reviewer: { kind: "owner" } },
    folders: [],
    stale: { afterNoEditDays: null, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
    feedRecipients: ["note_owner"],
    aiStaleMode: "normal",
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return { admin, author, org, vault, doc };
}

async function lifecycle(docId: string) {
  const { rows } = await pool.query("SELECT state, revision FROM note_lifecycle WHERE doc_id = $1", [docId]);
  return (rows[0] ?? null) as { state: string; revision: string | null } | null;
}

describe("lifecycle races", () => {
  beforeEach(async () => {
    gate = null;
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("a review request that read the text before an admin retired the note does not un-retire it", async () => {
    const f = await fixture();
    const held = holdNextPeek();
    const asking = req(f.author, "POST", `/notes/${f.doc}/lifecycle`, { action: "request_review" });
    await held.reached; // the request passed its obsolete check and read the text
    const retired = await req(f.admin, "POST", `/notes/${f.doc}/lifecycle`, { action: "obsolete" });
    expect(retired.status).toBe(200);
    held.release();
    const asked = await asking;
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe("note_obsolete");
    expect((await lifecycle(f.doc))?.state).toBe("obsolete");
  });

  it("a withdraw that read in_review cannot delete an obsolete that committed while it waited", async () => {
    const f = await fixture();
    expect((await req(f.author, "POST", `/notes/${f.doc}/lifecycle`, { action: "request_review" })).status).toBe(200);
    // A second client retires the note in an open transaction holding the
    // note's lock, the way the obsolete action does.
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM notes WHERE id = $1 FOR NO KEY UPDATE", [f.doc]);
      await other.query("UPDATE note_lifecycle SET state = 'obsolete', revision = NULL WHERE doc_id = $1", [f.doc]);
      const withdrawing = req(f.author, "POST", `/notes/${f.doc}/lifecycle`, { action: "withdraw" });
      await untilSomeoneWaitsOnALock();
      await other.query("COMMIT");
      const withdrawn = await withdrawing;
      expect(withdrawn.status).toBe(409);
      expect(withdrawn.body.code).toBe("not_in_review");
    } finally {
      other.release();
    }
    expect((await lifecycle(f.doc))?.state).toBe("obsolete");
  });

  it("an approval of an older revision leaves a review request for a newer one open", async () => {
    const f = await fixture();
    const A = "# Policy\nA\n";
    const B = "# Policy\nB\n";
    const held = holdNextPeek();
    const approving = req(f.admin, "POST", `/notes/${f.doc}/approvals`, { expectedRevision: revisionOf(A) });
    await held.reached; // the approver has read A
    await setBody(f.doc, A, B);
    const asked = await req(f.author, "POST", `/notes/${f.doc}/lifecycle`, { action: "request_review" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.lifecycle).toMatchObject({ state: "in_review", revision: revisionOf(B) });
    held.release();
    expect((await approving).status).toBe(201);
    expect(await lifecycle(f.doc)).toEqual({ state: "in_review", revision: revisionOf(B) });
    const view = await req(f.author, "GET", `/notes/${f.doc}/verification`);
    expect(view.body.effective.state).toBe("in_review");

    // Approving B, the text the request asked about, ends it.
    expect((await req(f.admin, "POST", `/notes/${f.doc}/approvals`, { expectedRevision: revisionOf(B) })).status).toBe(201);
    expect(await lifecycle(f.doc)).toBeNull();
  });

  it("an approval of a fix made after the request still ends the request", async () => {
    const f = await fixture();
    const A = "# Policy\nA\n";
    const B = "# Policy\nA, fixed\n";
    expect((await req(f.author, "POST", `/notes/${f.doc}/lifecycle`, { action: "request_review" })).status).toBe(200);
    await setBody(f.doc, A, B);
    expect((await req(f.admin, "POST", `/notes/${f.doc}/approvals`, { expectedRevision: revisionOf(B) })).status).toBe(201);
    expect(await lifecycle(f.doc)).toBeNull();
  });
});
