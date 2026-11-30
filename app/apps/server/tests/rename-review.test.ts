import { randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { isRename } from "../src/governance/rename-review.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Renaming a verified page (migration 059, `governance/rename-review.ts`): by
 * default it goes back to review like a text edit and remembers the old name;
 * a space's admins can turn that off; MCP `move_note` needs `editVerified`.
 */

const docWriter = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);
const app = createApp(testAppDeps({ docWriter }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: (body.result?.content?.[0]?.text ?? "") as string,
  };
}

async function writeBody(docId: string, text: string) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

const POLICY = {
  default: { reviewIntervalDays: 90, reviewer: { kind: "owner" } },
  folders: [],
  stale: { afterNoEditDays: null, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
  feedRecipients: ["note_owner"],
  aiStaleMode: "normal",
};

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@rename.test`);
  const author = await signUp(`author-${randomUUID()}@rename.test`, undefined, "Priya Nair");
  const editor = await signUp(`editor-${randomUUID()}@rename.test`, undefined, "Mark Kim");
  const lead = await signUp(`lead-${randomUUID()}@rename.test`, undefined, "Lee Lead");
  const org = await seedOrg("Renames", `rename-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  for (const u of [author, editor, lead]) await seedMember(org, u.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const hr = await seedFolder(vault, null, "HR", "HR");
  const sales = await seedFolder(vault, null, "Sales", "Sales");
  const team = await seedGroup(org, "Sales team", "department");
  await seedGroupMember(team, lead.userId);
  await pool.query("INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3)", [team, org, lead.userId]);
  await seedGroupShare(org, "folder", sales, team, "edit");
  const res = await req(owner, "PUT", `/orgs/${org}/governance`, POLICY);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { owner, author, editor, lead, org, vault, hr, sales, team };
}
type F = Awaited<ReturnType<typeof fixture>>;

async function verifiedPage(f: F, folderId = f.hr, relPath = "HR/Your first week.md") {
  const docId = await seedNote(f.vault, folderId, relPath, f.author.userId);
  await writeBody(docId, "Welcome aboard.\n");
  const ok = await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" });
  expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.locked).toBe(true);
  return docId;
}

async function lifecycle(docId: string) {
  const { rows } = await pool.query("SELECT * FROM note_lifecycle WHERE doc_id = $1", [docId]);
  return rows[0] as any;
}

beforeEach(async () => {
  await resetDb();
});

describe("rename review: what counts as a rename", () => {
  it("is a change of file name, not of folder", () => {
    expect(isRename("HR/A.md", "HR/B.md")).toBe(true);
    expect(isRename("HR/A.md", "HR/a.md")).toBe(true);
    expect(isRename("HR/A.md", "Old/A.md")).toBe(false);
    expect(isRename("A.md", "A.md")).toBe(false);
  });
});

describe("rename review: the page PATCH", () => {
  it("sends a renamed verified page back to review, with its old name, and the reviewer sees it", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.renameNeedsReview).toBe(true);

    const res = await req(f.editor, "PATCH", `/notes/${docId}`, { relPath: "HR/Your first week at Acme.md" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.sentBackToReview).toBe(true);
    const lc = await lifecycle(docId);
    expect(lc).toMatchObject({
      state: "in_review",
      origin: "edited_after_verified",
      set_by: f.editor.userId,
      renamed_from: "HR/Your first week.md",
      message: "Renamed after it was verified",
    });

    const view = (await req(f.author, "GET", `/notes/${docId}/verification`)).body;
    expect(view.locked).toBe(false);
    expect(view.lifecycle.renamedFrom).toBe("HR/Your first week.md");

    const feed = (await req(f.author, "GET", `/orgs/${f.org}/needs-review`)).body;
    const item = feed.items.find((i: any) => i.docId === docId);
    expect(item?.request).toMatchObject({ by: "Mark Kim", renamedFrom: "HR/Your first week.md" });
    expect(item.canApprove).toBe(false); // the owner rule routes to the author, who is not an approver here…
    expect(item.canConfirm).toBe(true); // …but may confirm it, which is what the Inbox offers
    // The person who renamed it may not sign off their own change.
    const own = (await req(f.editor, "GET", `/orgs/${f.org}/needs-review`)).body.items.find((i: any) => i.docId === docId);
    if (own) expect(own.canConfirm).toBe(false);

    // …but "Still accurate" from the author ends it, and the page is verified under its new name.
    const ok = await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(await lifecycle(docId)).toBeUndefined();
    expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.locked).toBe(true);
  });

  it("leaves a move that keeps the name, and an unverified page, alone", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const old = await seedFolder(f.vault, f.hr, "Old", "HR/Old");
    const moved = await req(f.editor, "PATCH", `/notes/${docId}`, { relPath: "HR/Old/Your first week.md", folderId: old });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.sentBackToReview).toBeUndefined();
    expect(await lifecycle(docId)).toBeUndefined();

    const plain = await seedNote(f.vault, f.hr, "HR/Draft.md", f.author.userId);
    await writeBody(plain, "Not checked yet.\n");
    const renamed = await req(f.editor, "PATCH", `/notes/${plain}`, { relPath: "HR/Draft 2.md" });
    expect(renamed.status).toBe(200);
    expect(await lifecycle(plain)).toBeUndefined();
  });

  it("keeps an edit's review and learns the first name when the page is renamed after it", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    await pool.query(
      `INSERT INTO note_lifecycle (doc_id, org_id, state, set_by, origin) VALUES ($1, $2, 'in_review', $3, 'edited_after_verified')`,
      [docId, f.org, f.editor.userId],
    );
    // Someone else renames it: the review stays the editor's, and the rename is credited to who made it.
    await req(f.author, "PATCH", `/notes/${docId}`, { relPath: "HR/Second.md" });
    await req(f.editor, "PATCH", `/notes/${docId}`, { relPath: "HR/Third.md" });
    expect(await lifecycle(docId)).toMatchObject({
      set_by: f.editor.userId,
      renamed_from: "HR/Your first week.md",
      renamed_by: f.author.userId,
    });
    expect((await lifecycle(docId)).renamed_at).toBeTruthy();
    expect((await req(f.owner, "POST", `/orgs/${f.org}/governance/sweep`)).status).toBe(200);
    const feed = (await req(f.author, "GET", `/orgs/${f.org}/needs-review`)).body;
    expect(feed.items.find((i: any) => i.docId === docId)?.request).toMatchObject({ by: "Mark Kim", renamedBy: "Priya Nair" });
  });

  it("does not name a rename on an edit's review in a space that keeps renames verified", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    await req(f.owner, "PUT", `/vaults/${f.vault}/rename-review`, { renamesNeedReview: false });
    await pool.query(
      `INSERT INTO note_lifecycle (doc_id, org_id, state, set_by, origin) VALUES ($1, $2, 'in_review', $3, 'edited_after_verified')`,
      [docId, f.org, f.editor.userId],
    );
    await req(f.editor, "PATCH", `/notes/${docId}`, { relPath: "HR/Second.md" });
    expect(await lifecycle(docId)).toMatchObject({ renamed_from: null, renamed_by: null });
    // The setting change is in the admin audit log.
    const { rows } = await pool.query("SELECT summary FROM admin_audit WHERE org_id = $1 AND action = 'rename_review.set'", [f.org]);
    expect(rows.map((r) => r.summary)).toEqual(["Renames of verified pages in “Renames” now keep the page verified"]);
  });

  it("lets renames through in a space that turned review off, team before company", async () => {
    const f = await fixture();
    const hrPage = await verifiedPage(f);
    const salesPage = await verifiedPage(f, f.sales, "Sales/Pricing.md");

    // The company space turns it off: HR's page follows it…
    const off = await req(f.owner, "PUT", `/vaults/${f.vault}/rename-review`, { renamesNeedReview: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toMatchObject({ renamesNeedReview: false, canManage: true, space: { kind: "company", groupId: null } });
    // …and so does the Sales page, whose team has no choice of its own.
    expect((await req(f.editor, "GET", `/notes/${salesPage}/verification`)).body.renameNeedsReview).toBe(false);
    // The team's settings page shows the company's choice it follows, not the default.
    const inherited = await req(f.lead, "GET", `/vaults/${f.vault}/rename-review?teamGroupId=${f.team}`);
    expect(inherited.body).toMatchObject({ renamesNeedReview: false, inherited: true, updatedAt: null });
    // The team's lead turns it back on for the team's space only.
    const on = await req(f.lead, "PUT", `/vaults/${f.vault}/rename-review?teamGroupId=${f.team}`, { renamesNeedReview: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body).toMatchObject({
      renamesNeedReview: true,
      inherited: false,
      updatedBy: "Lee Lead",
      space: { kind: "team", name: "Sales team" },
    });

    const hr = await req(f.editor, "PATCH", `/notes/${hrPage}`, { relPath: "HR/Week one.md" });
    expect(hr.body.sentBackToReview).toBeUndefined();
    expect(await lifecycle(hrPage)).toBeUndefined();
    expect((await req(f.editor, "GET", `/notes/${hrPage}/verification`)).body.locked).toBe(true);

    const sales = await req(f.editor, "PATCH", `/notes/${salesPage}`, { relPath: "Sales/Price list.md" });
    expect(sales.body.sentBackToReview).toBe(true);
  });
});

describe("rename review: the setting's routes", () => {
  it("is read by members and changed only by space admins", async () => {
    const f = await fixture();
    const read = await req(f.editor, "GET", `/vaults/${f.vault}/rename-review`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ renamesNeedReview: true, updatedAt: null, canManage: false });
    expect((await req(f.editor, "PUT", `/vaults/${f.vault}/rename-review`, { renamesNeedReview: false })).body.code).toBe(
      "not_space_admin",
    );
    // A team lead manages their team's space, not the company's.
    expect((await req(f.lead, "PUT", `/vaults/${f.vault}/rename-review`, { renamesNeedReview: false })).status).toBe(403);
    expect((await req(f.lead, "GET", `/vaults/${f.vault}/rename-review?teamGroupId=${f.team}`)).body.canManage).toBe(true);
    expect((await req(f.owner, "PUT", `/vaults/${f.vault}/rename-review`, { renamesNeedReview: "no" })).body.code).toBe(
      "invalid_value",
    );
    expect((await req(f.owner, "GET", `/vaults/${f.vault}/rename-review?teamGroupId=nope`)).body.code).toBe("unknown_team");
    expect((await req(null, "GET", `/vaults/${f.vault}/rename-review`)).status).toBe(401);
    const stranger = await signUp(`x-${randomUUID()}@rename.test`);
    expect((await req(stranger, "GET", `/vaults/${f.vault}/rename-review`)).status).toBe(403);
  });
});

describe("rename review: MCP", () => {
  it("move_note needs editVerified to rename a verified page, then sends it back", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const token = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "t")).token;

    const refused = await call(token, "move_note", { docId, relPath: "HR/Renamed.md" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("editVerified");
    expect((await pool.query("SELECT rel_path FROM notes WHERE id = $1", [docId])).rows[0].rel_path).toBe("HR/Your first week.md");

    // A move that keeps the name is not gated.
    const old = await seedFolder(f.vault, f.hr, "Old", "HR/Old");
    const moved = await call(token, "move_note", { docId, folderId: old });
    expect(moved.isError, moved.text).toBe(false);
    expect(await lifecycle(docId)).toBeUndefined();

    const ok = await call(token, "move_note", { docId, relPath: "HR/Old/Renamed.md", editVerified: true });
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.data.sentBackToReview).toBe(true);
    expect(await lifecycle(docId)).toMatchObject({ renamed_from: "HR/Old/Your first week.md", set_by: f.editor.userId });
    const unlocks = await pool.query("SELECT channel FROM verified_edit_unlocks WHERE doc_id = $1", [docId]);
    expect(unlocks.rows.map((r) => r.channel)).toEqual(["mcp"]);
  });

  it("get_rename_review and set_rename_review follow the web's rules", async () => {
    const f = await fixture();
    const leadToken = (await createMcpToken({ userId: f.lead.userId, organizationId: f.org }, "t")).token;
    const got = await call(leadToken, "get_rename_review", { vaultId: f.vault, teamGroupId: f.team });
    expect(got.isError, got.text).toBe(false);
    expect(got.data).toMatchObject({ renamesNeedReview: true, canManage: true });
    const company = await call(leadToken, "set_rename_review", { vaultId: f.vault, renamesNeedReview: false });
    expect(company.isError).toBe(true);
    const team = await call(leadToken, "set_rename_review", { vaultId: f.vault, teamGroupId: f.team, renamesNeedReview: false });
    expect(team.isError, team.text).toBe(false);
    expect(team.data.renamesNeedReview).toBe(false);

    // With it off, an agent renames a verified Sales page without editVerified and it stays verified.
    const salesPage = await verifiedPage(f, f.sales, "Sales/Pricing.md");
    const editorToken = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "t")).token;
    const renamed = await call(editorToken, "move_note", { docId: salesPage, relPath: "Sales/Price list.md" });
    expect(renamed.isError, renamed.text).toBe(false);
    expect(renamed.data.sentBackToReview).toBeUndefined();
    expect(await lifecycle(salesPage)).toBeUndefined();
  });
});
