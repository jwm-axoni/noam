import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { effectivePermission, publishedReadPermission } from "../src/permissions/resolver.js";
import { listPublishedReadableDocsInVault, listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
  seedFolder,
  seedGroupMember,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Knowledge bases (migration 046, `knowledge/base.ts`): inside one, people who
 * neither write drafts there nor review a page read only its PUBLISHED text,
 * and a page never verified does not exist for them (product decision, 2026-11-26).
 *
 * Fixture: a Read-only workspace (org-wide `view`), so every member reads
 * everything; the editor gets `edit` on the knowledge base folder by name.
 */

const docWriter = memoryDocWriter();
const disconnected: string[] = [];
const aclChanged: string[] = [];
const app = createApp(
  testAppDeps({
    docWriter,
    disconnectDoc: (_v, d) => disconnected.push(d),
    onAclChanged: (v) => aclChanged.push(v),
  }),
);

async function http(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return { isError: (body.result?.isError ?? false) as boolean, data: body.result?.structuredContent as any, text: (body.result?.content?.[0]?.text ?? "") as string };
}

const PUBLISHED = "# Pricing approval rules\n\nDiscounts of 10% to 20% are answered within 2 working days.\n\nFinance reviews anything over $250k.\n";
const DRAFT = "# Pricing approval rules\n\nDiscounts of 10% to 20% are answered within 1 working day.\n\nDeals with a partner need the partner manager's OK.\n";

async function fixture() {
  const owner = await signUp(`owner-${crypto.randomUUID()}@kb.test`, undefined, "Olive Owner");
  const editor = await signUp(`editor-${crypto.randomUUID()}@kb.test`, undefined, "Dana Ruiz");
  const reader = await signUp(`reader-${crypto.randomUUID()}@kb.test`, undefined, "Sam Ortiz");
  const org = await seedOrg("Demo Co", `kb-${crypto.randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, editor.userId, "member");
  await seedMember(org, reader.userId, "member");
  await seedVaultGrant(org, "view");
  const vault = await seedVault(org);
  const outside = await seedFolder(vault, null, "Pages", "Pages");
  const plain = await seedNote(vault, outside, "Pages/Plain.md", editor.userId);
  docWriter.store.set(plain, "plain page\n");
  return { owner, editor, reader, org, vault, plain };
}

async function makeKb(f: Awaited<ReturnType<typeof fixture>>) {
  const made = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, {});
  expect(made.status).toBe(201);
  const kbFolder = made.body.folderId as string;
  await seedShare(f.org, "folder", kbFolder, f.editor.userId, "edit");
  const pricing = await seedFolder(f.vault, kbFolder, "Pricing", "Knowledge base/Pricing");
  const page = await seedNote(f.vault, pricing, "Knowledge base/Pricing/Pricing approval rules.md", f.editor.userId);
  docWriter.store.set(page, PUBLISHED);
  return { kbFolder, pricing, page };
}

async function approve(user: TestUser, docId: string) {
  const text = docWriter.store.get(docId)!;
  return http(user, "POST", `/api/notes/${docId}/approvals`, { expectedRevision: revisionOf(text) });
}

/** For every person and page, live access in the point form ⇔ the readable set. */
async function expectLockstep(users: TestUser[], vault: string, docIds: string[]) {
  for (const u of users) {
    const set = await listReadableDocsInVault(u.userId, vault);
    for (const d of docIds) {
      expect(set.has(d), `${u.email} ${d}`).toBe((await effectivePermission(u.userId, d)) !== "none");
    }
  }
}

beforeEach(async () => {
  await resetDb();
  docWriter.store.clear();
  disconnected.length = 0;
  aclChanged.length = 0;
});

describe("setting up a knowledge base", () => {
  it("owner/admin only, created once, at the root for the company", async () => {
    const f = await fixture();
    expect((await http(f.reader, "POST", `/api/vaults/${f.vault}/knowledge-base`, {})).status).toBe(403);
    const made = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    expect(made.body.path).toBe("Knowledge base");
    expect(aclChanged).toEqual([f.vault]);
    const again = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, {});
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ folderId: made.body.folderId, created: false });

    const list = await http(f.reader, "GET", `/api/orgs/${f.org}/knowledge-bases`);
    expect(list.body.knowledgeBases).toEqual([
      { folderId: made.body.folderId, vaultId: f.vault, groupId: null, path: "Knowledge base", writes: false, canManage: false },
    ]);
  });

  it("a team's goes inside the team's folder; nesting is refused", async () => {
    const f = await fixture();
    const team = crypto.randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'Deal desk', 'group')", [team, f.org]);
    // The team's folder happens to sit under a root folder named "Knowledge base".
    const root = await seedFolder(f.vault, null, "Knowledge base", "Knowledge base");
    const teamFolder = await seedFolder(f.vault, root, "Deal desk", "Knowledge base/Deal desk");
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'folder', $3, 'group', $4, 'edit')`,
      [crypto.randomUUID(), f.org, teamFolder, team],
    );
    expect((await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, { groupId: crypto.randomUUID() })).status).toBe(404);
    const made = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, { groupId: team });
    expect(made.status).toBe(201);
    expect(made.body.path).toBe("Knowledge base/Deal desk/Knowledge base");
    // The company's would adopt the root folder, which already holds the team's.
    const company = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, {});
    expect(company.status).toBe(409);
    expect(company.body.code).toBe("nested_knowledge_base");
    expect((await pool.query("SELECT 1 FROM knowledge_bases WHERE folder_id = $1", [root])).rowCount).toBe(0);
  });

  it("marking an existing folder closes the live sockets on its pages", async () => {
    const f = await fixture();
    const existing = await seedFolder(f.vault, null, "Knowledge base", "Knowledge base");
    const page = await seedNote(f.vault, existing, "Knowledge base/Rules.md");
    const made = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    expect(made.body.folderId).toBe(existing);
    expect(disconnected).toEqual([page]);
  });
});

describe("readers get the published version only", () => {
  it("the tree hands each reader the face of the text they may see: type, icon, tags and excerpt", async () => {
    const f = await fixture();
    const { page, kbFolder } = await makeKb(f);
    const approvedText =
      '---\ntype: policy\ntags: [pricing, sales]\nnoam_presentation_version: 1\nnoam_icon: "lucide:scale"\nnoam_icon_color: blue\n---\n# Pricing\n\nThe published rule.\n';
    docWriter.store.set(page, approvedText);
    expect((await approve(f.owner, page)).status).toBe(201);
    // A draft since then: another type, another icon, other words.
    const draftText = approvedText.replace("type: policy", "type: doc").replace("lucide:scale", "lucide:star").replace("The published rule.", "A secret draft line.");
    docWriter.store.set(page, draftText);
    await pool.query(
      `INSERT INTO note_index (doc_id, vault_id, content) VALUES ($1, $2, $3)
       ON CONFLICT (doc_id) DO UPDATE SET content = EXCLUDED.content`,
      [page, f.vault, draftText],
    );

    const reader = await http(f.reader, "GET", `/api/vaults/${f.vault}/knowledge-base/${kbFolder}/tree`);
    expect(reader.body.pages).toHaveLength(1);
    expect(reader.body.pages[0]).toMatchObject({
      access: "published",
      type: "policy",
      icon: { kind: "lucide", id: "scale", color: "blue" },
      tags: ["pricing", "sales"],
      excerpt: "Pricing The published rule.",
      ownerName: "Dana Ruiz",
    });
    expect(JSON.stringify(reader.body)).not.toContain("secret draft");

    const editor = await http(f.editor, "GET", `/api/vaults/${f.vault}/knowledge-base/${kbFolder}/tree`);
    expect(editor.body.pages[0]).toMatchObject({ access: "live", type: "doc", icon: { kind: "lucide", id: "star", color: "blue" } });
    expect(editor.body.pages[0].excerpt).toContain("A secret draft line.");
    expect(typeof editor.body.pages[0].updatedAt).toBe("string");
  });

  it("a page nobody verified yet does not exist for a reader, on any surface", async () => {
    const f = await fixture();
    const { page, kbFolder } = await makeKb(f);
    const readerToken = (await createMcpToken({ userId: f.reader.userId, organizationId: f.org }, "r")).token;

    expect(await effectivePermission(f.reader.userId, page)).toBe("none");
    expect(await publishedReadPermission(f.reader.userId, page)).toBe("view");
    expect((await listReadableDocsInVault(f.reader.userId, f.vault)).has(page)).toBe(false);
    expect((await listPublishedReadableDocsInVault(f.reader.userId, f.vault)).has(page)).toBe(true);
    // Outside the knowledge base nothing changed.
    expect(await effectivePermission(f.reader.userId, f.plain)).toBe("view");

    expect((await http(f.reader, "GET", `/api/notes/${page}/kb`)).status).toBe(404);
    const tree = await http(f.reader, "GET", `/api/vaults/${f.vault}/knowledge-base/${kbFolder}/tree`);
    expect(tree.status).toBe(200);
    expect(tree.body.pages).toEqual([]);
    expect(tree.body.folders.map((x: any) => x.name)).toEqual(["Knowledge base"]);
    const sync = await http(f.reader, "POST", "/api/sync-token", { docId: page });
    expect(sync.status).toBe(403);
    expect(sync.body.code).toBeUndefined();
    expect((await http(f.reader, "GET", `/api/notes/${page}/approval`)).status).toBe(403);
    expect((await mcp(readerToken, "read_note", { docId: page })).isError).toBe(true);
    const approved = await mcp(readerToken, "read_approved_note", { docId: page });
    expect(approved.isError).toBe(true);
    expect(approved.text).toMatch(/do not have access/);
    expect((await mcp(readerToken, "list_knowledge_base", { vaultId: f.vault })).data.pages).toEqual([]);
    const status = await http(f.reader, "POST", `/api/orgs/${f.org}/kb-status`, { docIds: [page] });
    expect(status.body.statuses).toEqual({});

    await expectLockstep([f.owner, f.editor, f.reader], f.vault, [page, f.plain]);
  });

  it("editor submits, reviewer verifies, the reader then reads exactly the verified text", async () => {
    const f = await fixture();
    const { page, kbFolder } = await makeKb(f);

    const before = await http(f.editor, "GET", `/api/notes/${page}/kb`);
    expect(before.body).toMatchObject({ access: "live", status: "draft", canEdit: true, canSubmit: true, canPublish: false });
    expect(before.body.author).toEqual({ id: f.editor.userId, name: "Dana Ruiz" });

    // A reader can't submit; the editor can.
    expect((await http(f.reader, "POST", `/api/notes/${page}/kb/review`, { action: "submit" })).status).toBe(404);
    const sub = await http(f.editor, "POST", `/api/notes/${page}/kb/review`, { action: "submit" });
    expect(sub.status).toBe(200);
    expect(sub.body.state).toBe("in_review");
    const inReview = await http(f.owner, "GET", `/api/notes/${page}/kb`);
    expect(inReview.body).toMatchObject({ access: "live", status: "in_review", canPublish: true, canSendBack: true });
    expect(inReview.body.inReview.requestedBy).toEqual({ id: f.editor.userId, name: "Dana Ruiz" });

    // The editor is no reviewer: approving stays the reviewer's.
    expect((await approve(f.editor, page)).status).toBe(403);
    expect((await approve(f.owner, page)).status).toBe(201);
    const verified = await http(f.editor, "GET", `/api/notes/${page}/kb`);
    expect(verified.body).toMatchObject({ status: "verified", inReview: null, changes: null });

    const read = await http(f.reader, "GET", `/api/notes/${page}/kb`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ access: "published", status: "verified", canEdit: false, canSubmit: false, canPublish: false });
    expect(read.body.published.content).toBe(PUBLISHED);
    expect(read.body.published.publishedBy.id).toBe(f.owner.userId);
    expect(read.body.liveRevision).toBeUndefined();

    const tree = await http(f.reader, "GET", `/api/vaults/${f.vault}/knowledge-base/${kbFolder}/tree`);
    expect(tree.body.pages).toEqual([expect.objectContaining({ docId: page, access: "published", status: "verified" })]);
    expect(tree.body.folders.map((x: any) => x.name)).toEqual(["Knowledge base", "Pricing"]);
    expect(tree.body.knowledgeBase.writes).toBe(false);

    // Live sync says why it refuses, so the client reads the published text.
    const sync = await http(f.reader, "POST", "/api/sync-token", { docId: page });
    expect(sync.status).toBe(403);
    expect(sync.body.code).toBe("published_only");
    await expectLockstep([f.owner, f.editor, f.reader], f.vault, [page, f.plain]);
  });

  it("after edits the reader keeps the published text; the editor sees what changed and who changed it", async () => {
    const f = await fixture();
    const { page } = await makeKb(f);
    expect((await approve(f.owner, page)).status).toBe(201);
    // One saved version by the editor, then a newer unsaved edit by the owner.
    const mid = PUBLISHED.replace("2 working days", "1 working day");
    await pool.query(
      `INSERT INTO note_versions (doc_id, vault_id, content, sha256, cause, author_id, created_at)
       VALUES ($1, $2, $3, $4, 'idle', $5, now() + interval '1 second')`,
      [page, f.vault, mid, revisionOf(mid), f.editor.userId],
    );
    docWriter.store.set(page, DRAFT);
    await pool.query("UPDATE notes SET last_edited_by = $2 WHERE id = $1", [page, f.owner.userId]);

    const read = await http(f.reader, "GET", `/api/notes/${page}/kb`);
    expect(read.body.published.content).toBe(PUBLISHED);
    expect(read.body.changes).toBeNull();

    const draft = await http(f.editor, "GET", `/api/notes/${page}/kb`);
    expect(draft.body.status).toBe("draft");
    expect(draft.body.changes.count).toBe(2);
    const ops = draft.body.changes.ops as Array<{ t: string; text: string; by?: { id: string } | null }>;
    expect(ops.filter((o) => o.t !== "+").map((o) => o.text).join("")).toBe(PUBLISHED);
    expect(ops.filter((o) => o.t !== "-").map((o) => o.text).join("")).toBe(DRAFT);
    const added = (s: string) => ops.find((o) => o.t === "+" && o.text.includes(s));
    expect(added("day")?.by?.id).toBe(f.editor.userId);
    expect(added("partner")?.by?.id).toBe(f.owner.userId);
    expect(draft.body.changes.contributors.map((p: any) => p.id)).toEqual([f.editor.userId, f.owner.userId]);
  });

  it("send back returns the page to Draft; only the submitter or a reviewer may", async () => {
    const f = await fixture();
    const { page } = await makeKb(f);
    await http(f.editor, "POST", `/api/notes/${page}/kb/review`, { action: "submit" });
    const other = await signUp(`other-${crypto.randomUUID()}@kb.test`);
    await seedMember(f.org, other.userId, "member");
    const kbFolder = (await pool.query("SELECT folder_id FROM knowledge_bases WHERE vault_id = $1", [f.vault])).rows[0].folder_id;
    await seedShare(f.org, "folder", kbFolder, other.userId, "edit");
    expect((await http(other, "POST", `/api/notes/${page}/kb/review`, { action: "send_back" })).status).toBe(403);
    const back = await http(f.owner, "POST", `/api/notes/${page}/kb/review`, { action: "send_back" });
    expect(back.status).toBe(200);
    expect(back.body.state).toBe("draft");
    expect((await http(f.owner, "GET", `/api/notes/${page}/kb`)).body.status).toBe("draft");
    expect((await http(f.owner, "POST", `/api/notes/${f.plain}/kb/review`, { action: "submit" })).status).toBe(409);
  });

  it("a page's named verifier reads the live draft without edit rights", async () => {
    const f = await fixture();
    const { page } = await makeKb(f);
    await pool.query(
      `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, verifiers)
       VALUES ($1, $2, $3, 'unapproved', $4::jsonb)`,
      [page, f.org, f.vault, JSON.stringify([{ kind: "user", id: f.reader.userId }])],
    );
    expect(await effectivePermission(f.reader.userId, page)).toBe("view");
    expect((await http(f.reader, "GET", `/api/notes/${page}/kb`)).body).toMatchObject({ access: "live", canPublish: true });
    await expectLockstep([f.owner, f.editor, f.reader], f.vault, [page, f.plain]);
  });
});

describe("links and moves never reopen the draft", () => {
  it("a public link on a knowledge base page shows the published text, and a page never verified is a miss", async () => {
    const f = await fixture();
    const { page } = await makeKb(f);
    const minted = await http(f.owner, "POST", `/api/notes/${page}/public-link`);
    expect(minted.status).toBe(201);
    const token = minted.body.token as string;
    const show = async () => {
      const res = await app.fetch(new Request(`http://local/p/${token}`));
      return { status: res.status, html: await res.text() };
    };
    // Never verified: nobody outside sees it.
    expect((await show()).status).toBe(404);
    expect((await approve(f.owner, page)).status).toBe(201);
    docWriter.store.set(page, DRAFT);
    const after = await show();
    expect(after.status).toBe(200);
    expect(after.html).toContain("2 working days");
    expect(after.html).not.toContain("1 working day");
    expect(after.html).not.toContain("partner manager");
  });

  it("a link minted before the folder became a knowledge base switches to the published text", async () => {
    const f = await fixture();
    const folder = await seedFolder(f.vault, null, "Knowledge base", "Knowledge base");
    const page = await seedNote(f.vault, folder, "Knowledge base/Rules.md", f.editor.userId);
    docWriter.store.set(page, DRAFT);
    const minted = await http(f.owner, "POST", `/api/notes/${page}/public-link`);
    expect(minted.status).toBe(201);
    expect((await app.fetch(new Request(`http://local/p/${minted.body.token}`))).status).toBe(200);
    expect((await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, {})).status).toBe(201);
    expect((await app.fetch(new Request(`http://local/p/${minted.body.token}`))).status).toBe(404);
  });

  it("a folder move that nests one knowledge base in another keeps the point and set forms equal", async () => {
    const f = await fixture();
    const team = crypto.randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'Deal desk', 'group')", [team, f.org]);
    const teamFolder = await seedFolder(f.vault, null, "Deal desk", "Deal desk");
    await seedShare(f.org, "folder", teamFolder, f.reader.userId, "edit");
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'folder', $3, 'group', $4, 'edit')`,
      [crypto.randomUUID(), f.org, teamFolder, team],
    );
    // On the team: its knowledge base's drafts are written by the team by
    // default (knowledge base settings, "Who can write drafts").
    await seedGroupMember(team, f.reader.userId);
    const teamKb = await http(f.owner, "POST", `/api/vaults/${f.vault}/knowledge-base`, { groupId: team });
    expect(teamKb.status).toBe(201);
    const teamPage = await seedNote(f.vault, teamKb.body.folderId, "Deal desk/Knowledge base/Desk.md", f.editor.userId);
    docWriter.store.set(teamPage, "desk\n");
    const { kbFolder, page } = await makeKb(f);
    // The editor writes drafts in the company's knowledge base, the reader only
    // in the team's; the closest knowledge base decides for both forms.
    const mover = await signUp(`mover-${crypto.randomUUID()}@kb.test`, undefined, "Max Mover");
    await seedMember(f.org, mover.userId, "member");
    await seedShare(f.org, "folder", teamFolder, mover.userId, "edit");
    await seedShare(f.org, "folder", kbFolder, mover.userId, "edit");
    const moved = await http(mover, "PATCH", `/api/folders/${teamFolder}`, { parentId: kbFolder, path: "Knowledge base/Deal desk" });
    expect(moved.status).toBe(200);
    await expectLockstep([f.owner, f.editor, f.reader], f.vault, [page, teamPage, f.plain]);
    expect(await effectivePermission(f.reader.userId, teamPage)).toBe("edit");
    expect(await effectivePermission(f.reader.userId, page)).toBe("none");
  });
});

describe("agents read the knowledge base's verified text, never its drafts", () => {
  it("an editor's agent token reads published only and cannot submit", async () => {
    const f = await fixture();
    const { page } = await makeKb(f);
    const participantId = await seedAgentParticipant(f.org, "Docs agent", f.editor.userId);
    const agent = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.editor.userId,
      participantId,
      name: "docs",
      scopes: [{ resourceType: "vault", resourceId: f.org, permission: "edit" }],
    });
    const editorToken = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "e")).token;

    // Never verified: the agent sees nothing; the editor's own assistant sees the draft.
    expect((await mcp(agent.token, "list_knowledge_base", { vaultId: f.vault })).data.pages).toEqual([]);
    expect((await mcp(agent.token, "read_note", { docId: page })).isError).toBe(true);
    expect((await mcp(agent.token, "read_approved_note", { docId: page })).isError).toBe(true);
    const mine = await mcp(editorToken, "list_knowledge_base", { vaultId: f.vault });
    expect(mine.data.pages).toEqual([expect.objectContaining({ docId: page, access: "live", status: "draft" })]);

    expect((await mcp(agent.token, "submit_for_review", { docId: page })).isError).toBe(true);
    const sub = await mcp(editorToken, "submit_for_review", { docId: page, message: "Ready" });
    expect(sub.isError).toBe(false);
    expect(sub.data.state).toBe("in_review");

    expect((await approve(f.owner, page)).status).toBe(201);
    docWriter.store.set(page, DRAFT);
    const pub = await mcp(agent.token, "read_approved_note", { docId: page });
    expect(pub.isError).toBe(false);
    expect(pub.data.content).toBe(PUBLISHED);
    expect(pub.data.liveRevision).toBeUndefined();
    expect(pub.data.liveChanged).toBeUndefined();
    expect((await mcp(agent.token, "read_note", { docId: page })).isError).toBe(true);
    const listed = await mcp(agent.token, "list_knowledge_base", { vaultId: f.vault });
    expect(listed.data.pages).toEqual([expect.objectContaining({ docId: page, access: "published", status: "verified" })]);
    // The search and listing tools never return the page to the agent.
    const notes = await mcp(agent.token, "list_notes", { vaultId: f.vault });
    expect(JSON.stringify(notes.data)).not.toContain(page);
    expect(JSON.stringify(notes.data)).toContain(f.plain);
  });

  it("an agent scoped elsewhere learns no knowledge base folder, team or path", async () => {
    const f = await fixture();
    await makeKb(f);
    const outside = (await pool.query("SELECT folder_id FROM notes WHERE id = $1", [f.plain])).rows[0].folder_id;
    const participantId = await seedAgentParticipant(f.org, "Scoped agent", f.owner.userId);
    const agent = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.owner.userId,
      participantId,
      name: "scoped",
      scopes: [{ resourceType: "folder", resourceId: outside, permission: "view" }],
    });
    const listed = await mcp(agent.token, "list_knowledge_base", { vaultId: f.vault });
    expect(listed.isError).toBe(false);
    expect(listed.data).toEqual({ knowledgeBases: [], pages: [] });
  });
});

describe("a rename after publishing waits for the next verification", () => {
  it("readers see the name that was verified, on the tree, the page and MCP", async () => {
    const f = await fixture();
    const { page, kbFolder } = await makeKb(f);
    expect((await approve(f.owner, page)).status).toBe(201);
    // The editor renames the page (as move_note does: path and title, no new approval).
    await pool.query("UPDATE notes SET rel_path = $2, title = $3 WHERE id = $1", [
      page,
      "Knowledge base/Pricing/Secret new pricing.md",
      "Secret new pricing",
    ]);
    const tree = await http(f.reader, "GET", `/api/vaults/${f.vault}/knowledge-base/${kbFolder}/tree`);
    expect(tree.body.pages.map((p: any) => p.relPath)).toEqual(["Knowledge base/Pricing/Pricing approval rules.md"]);
    const kb = await http(f.reader, "GET", `/api/notes/${page}/kb`);
    expect(kb.body.relPath).toBe("Knowledge base/Pricing/Pricing approval rules.md");
    const editorKb = await http(f.editor, "GET", `/api/notes/${page}/kb`);
    expect(editorKb.body.relPath).toBe("Knowledge base/Pricing/Secret new pricing.md");

    const participantId = await seedAgentParticipant(f.org, "Docs agent", f.editor.userId);
    const agent = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.editor.userId,
      participantId,
      name: "docs",
      scopes: [{ resourceType: "vault", resourceId: f.org, permission: "edit" }],
    });
    const read = await mcp(agent.token, "read_approved_note", { docId: page });
    expect(read.data).toMatchObject({ title: "Pricing approval rules", relPath: "Knowledge base/Pricing/Pricing approval rules.md" });
    const listed = await mcp(agent.token, "list_knowledge_base", { vaultId: f.vault });
    expect(JSON.stringify(listed.data)).not.toContain("Secret new pricing");
    const link = await http(f.owner, "POST", `/api/notes/${page}/public-link`);
    expect(link.status).toBe(201);
    const html = await (await app.fetch(new Request(`http://local/p/${link.body.token}`))).text();
    expect(html).toContain("Pricing approval rules");
    expect(html).not.toContain("Secret new pricing");
    expect(listed.data.pages[0]).toMatchObject({ title: "Pricing approval rules" });
  });
});
