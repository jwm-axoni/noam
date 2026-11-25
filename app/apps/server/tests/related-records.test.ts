import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc } from "../src/index/indexer.js";
import { recordApproval } from "../src/approvals/store.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedDeny, seedMember, seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * `GET /api/vaults/:vaultId/notes/:docId/related` — the page editor's related
 * records view (S2b). Two users read the same view: a record one of them may
 * not read is ABSENT for them (no row, and the count is the rows), while the
 * other still sees it.
 */

const app = createApp(testAppDeps());

async function writeBody(docId: string, body: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, body);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
}

function get(user: TestUser | null, path: string) {
  return app.fetch(
    new Request(`http://local/api${path}`, {
      headers: user ? { authorization: `Bearer ${user.token}` } : {},
    }),
  );
}

interface Fixture {
  owner: TestUser;
  member: TestUser;
  stranger: TestUser;
  vault: string;
  playbook: string;
  sop: string;
  template: string;
  handoff: string;
}

let n = 0;
async function fixture(): Promise<Fixture> {
  n++;
  const owner = await signUp(`owner${n}@related.test`);
  const member = await signUp(`member${n}@related.test`);
  const stranger = await signUp(`stranger${n}@related.test`);
  const org = await createOrg(owner, "Sample Team", `related-${n}`);
  await seedMember(org.id, member.userId, "member");
  const vault = await seedVault(org.id);
  await seedVaultGrant(org.id, "edit");

  const playbook = await seedNote(vault, null, "Playbooks/Sample Playbook.md");
  const sop = await seedNote(vault, null, "SOPs/Opportunity Management SOP.md");
  const template = await seedNote(vault, null, "SOPs/Proposal Template.md");
  const handoff = await seedNote(vault, null, "SOPs/Handoff to Delivery.md");
  await writeBody(
    playbook,
    "---\nnoam_relationships:\n  - governs:sample-sop\n  - governs:sample-template\n  - governs:sample-handoff\n  - mentions:sample-sop\n---\nUse this playbook.\n\n```noam-related\nrelation: governs\n```\n",
  );
  await writeBody(sop, "---\nnoam_document_id: sample-sop\nowner: Sample Owner\n---\nThe SOP.\n");
  await writeBody(template, "---\nnoam_document_id: sample-template\nowner: Sample Writer\n---\nThe template.\n");
  await writeBody(handoff, "---\nnoam_document_id: sample-handoff\nowner: Sample Owner\n---\nThe handoff.\n");
  for (const id of [playbook, sop, template, handoff]) await indexDoc(id);

  // The SOP is approved as it stands; the template was approved, then edited.
  await recordApproval({ docId: sop, vaultId: vault, content: "---\nnoam_document_id: sample-sop\nowner: Sample Owner\n---\nThe SOP.\n", approvedBy: owner.userId });
  await recordApproval({ docId: template, vaultId: vault, content: "an older text", approvedBy: owner.userId });

  // The member may not read the handoff.
  await seedDeny(org.id, "file", handoff, member.userId);
  return { owner, member, stranger, vault, playbook, sop, template, handoff };
}

const path = (f: Fixture, q = "relation=governs&columns=owner") =>
  `/vaults/${f.vault}/notes/${f.playbook}/related?${q}`;

describe("related records endpoint", () => {
  let f: Fixture;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });
  afterAll(async () => {
    await pool.end().catch(() => {});
  });

  it("lists every governed record, in order, with a property and approval status, for the owner", async () => {
    const res = await get(f.owner, path(f));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.relation).toBe("governs");
    expect(body.items.map((r: any) => r.title)).toEqual([
      "Opportunity Management SOP",
      "Proposal Template",
      "Handoff to Delivery",
    ]);
    expect(body.items.map((r: any) => r.properties.owner)).toEqual(["Sample Owner", "Sample Writer", "Sample Owner"]);
    expect(body.items.map((r: any) => r.approval)).toEqual(["approved", "draft", "none"]);
    expect(body.items[0]).toMatchObject({ docId: f.sop, path: "SOPs/Opportunity Management SOP.md" });
    expect(typeof body.items[0].updatedAt).toBe("string");
  });

  it("leaves a record the second user cannot read ABSENT: no row, no id, no title", async () => {
    const res = await get(f.member, path(f));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.items.map((r: any) => r.docId)).toEqual([f.sop, f.template]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(f.handoff);
    expect(raw).not.toContain("Handoff");
    // The owner still sees it: the difference is per viewer, not in the note.
    const owner = (await (await get(f.owner, path(f))).json()) as any;
    expect(owner.items).toHaveLength(3);
  });

  it("answers only the named relationship", async () => {
    const body = (await (await get(f.owner, path(f, "relation=mentions"))).json()) as any;
    expect(body.items.map((r: any) => r.docId)).toEqual([f.sop]);
  });

  it("404s a source note the caller cannot read, like one that does not exist", async () => {
    const org = (await pool.query("SELECT organization_id FROM vaults WHERE id = $1", [f.vault])).rows[0].organization_id;
    await seedDeny(org, "file", f.playbook, f.member.userId);
    expect((await get(f.member, path(f))).status).toBe(404);
    expect((await get(f.member, `/vaults/${f.vault}/notes/no-such-note/related?relation=governs`)).status).toBe(404);
  });

  it("refuses strangers, anonymous callers and bad input", async () => {
    expect((await get(null, path(f))).status).toBe(401);
    expect((await get(f.stranger, path(f))).status).toBe(403);
    expect((await get(f.owner, path(f, "relation=Not%20an%20id"))).status).toBe(400);
    expect((await get(f.owner, path(f, "relation=governs&columns=a,b,c"))).status).toBe(400);
  });
});
