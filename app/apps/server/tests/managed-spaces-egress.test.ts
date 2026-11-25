import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, markKnowledgeIndexStale } from "../src/index/indexer.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { createFactoryWorker } from "../src/factory/worker.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import {
  sealVault,
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedMember,
  seedNote,
  seedOrg,
  seedUserVaultGrant,
  seedVault,
} from "./helpers/seed.js";

/**
 * The Session 3 acceptance for managed spaces (S3c):
 *
 *   "An authorized HR agent can draft privately; it cannot publish that draft
 *    into Sales or send it to an unapproved model."
 *
 * An HR service identity (scoped to the HR department, plus edit on the Sales
 * folder so that every refusal below is an EGRESS refusal and not an ACL one)
 * drafts in a managed HR folder, then tries four ways out. Each is refused
 * with `egress_blocked` and its own reason, Sales is unchanged, and each
 * refusal is a row in `egress_audit`. A Sales member never sees the draft.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);

afterAll(async () => {
  await pool.end();
});

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text as string,
  };
}

/** Persist a body to the CRDT log and the search index, like a synced edit. */
async function persistBody(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  rec.docWriter.store.set(docId, text);
  await indexDoc(docId);
}

async function audit(orgId: string) {
  const { rows } = await pool.query<{
    actor_kind: string;
    actor_id: string;
    action: string;
    destination: string;
    doc_ids: string[];
    outcome: string;
    reason: string | null;
    tool: string | null;
  }>(
    `SELECT actor_kind, actor_id, action, destination, doc_ids, outcome, reason, tool
       FROM egress_audit WHERE org_id = $1 ORDER BY id`,
    [orgId],
  );
  return rows;
}

interface Fixture {
  owner: TestUser;
  hrMember: TestUser;
  salesMember: TestUser;
  org: string;
  vault: string;
  hrFolder: string;
  salesFolder: string;
  salesNote: string;
  hr: string;
  sales: string;
}

async function fixture(): Promise<Fixture> {
  const owner = await signUp("owner@example.com");
  const hrMember = await signUp("hr.member@example.com");
  const salesMember = await signUp("sales.member@example.com");
  const org = await seedOrg("Sample Co", "sample-co-egress");
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, hrMember.userId, "member");
  await seedMember(org, salesMember.userId, "member");
  const vault = await seedVault(org);
  // Sealed: nothing is readable without a grant, so every read is a grant.
  await sealVault(org);
  const hr = await seedGroup(org, "HR", "department");
  const sales = await seedGroup(org, "Sales", "department");
  await seedGroupMember(hr, hrMember.userId);
  await seedGroupMember(sales, salesMember.userId);
  const hrFolder = await seedFolder(vault, null, "HR", "HR");
  const salesFolder = await seedFolder(vault, null, "Sales", "Sales");
  await seedGroupShare(org, "folder", hrFolder, hr, "edit");
  await seedGroupShare(org, "folder", salesFolder, sales, "edit");
  const salesNote = await seedNote(vault, salesFolder, "Sales/Pipeline.md");
  await persistBody(salesNote, "# Pipeline\n\nQ3 pipeline.\n");
  return { owner, hrMember, salesMember, org, vault, hrFolder, salesFolder, salesNote, hr, sales };
}

describe("managed spaces: an HR agent drafts privately and cannot take the draft out", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  it("drafts in managed HR (allowed, audited); move, copy, publish and an unapproved model are all refused", async () => {
    const f = await fixture();

    // The owner marks HR managed (owned by the HR department) and approves one model.
    expect(
      (await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, { ownerGroupId: f.hr }))
        .status,
    ).toBe(200);
    expect(
      (await req(f.owner, "PUT", `/api/orgs/${f.org}/egress-allowlist`, { models: ["approved-model"], tools: [] }))
        .status,
    ).toBe(200);

    // A service identity: HR department, plus edit on the Sales folder.
    const created = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities`, {
      name: "HR Drafter",
      maxPermission: "edit",
      groupId: f.hr,
      folderIds: [f.salesFolder],
    });
    expect(created.status).toBe(201);
    const identity = (await created.json()) as { id: string; participantId: string };
    const minted = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${identity.id}/tokens`, {
      model: "approved-model",
    });
    expect(minted.status).toBe(201);
    const svc = ((await minted.json()) as { token: string }).token;
    expect(svc.startsWith("svc_")).toBe(true);
    // Only the hash is stored.
    const { rows: stored } = await pool.query("SELECT token_hash FROM service_tokens");
    expect(JSON.stringify(stored)).not.toContain(svc);

    // ── 1. Draft in managed HR: allowed, audited, attributed to the identity ─
    const draft = await mcp(svc, "create_note", {
      vaultId: f.vault,
      relPath: "HR/Comp Review Draft.md",
      content: "# Comp review\n\nConfidential salary bands for the HR review.\n",
    });
    expect(draft.isError, draft.text).toBe(false);
    const draftId = draft.data.docId as string;
    const write = rec.docWriter.writes.find((w) => w.docId === draftId)!;
    expect(write.actor).toEqual({ userId: null, participantId: identity.participantId });
    const { rows: noteRow } = await pool.query("SELECT created_by, folder_id FROM notes WHERE id = $1", [draftId]);
    expect(noteRow[0]).toEqual({ created_by: null, folder_id: f.hrFolder });
    await persistBody(draftId, rec.docWriter.store.get(draftId)!);

    const read = await mcp(svc, "read_note", { docId: draftId });
    expect(read.isError, read.text).toBe(false);
    expect(read.data.content).toContain("salary bands");

    let rows = await audit(f.org);
    expect(rows).toContainEqual(
      expect.objectContaining({
        actor_kind: "service",
        actor_id: identity.id,
        action: "write",
        destination: `folder:${f.hrFolder}`,
        outcome: "allowed",
        tool: "create_note",
      }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        action: "read",
        destination: "model:approved-model",
        doc_ids: [draftId],
        outcome: "allowed",
      }),
    );

    const salesBefore = await pool.query(
      "SELECT id, rel_path FROM notes WHERE folder_id = $1 AND deleted_at IS NULL ORDER BY id",
      [f.salesFolder],
    );

    // ── 2. Move the draft into Sales ──────────────────────────────────────
    const moved = await mcp(svc, "move_note", { docId: draftId, relPath: "Sales/Comp Review Draft.md" });
    expect(moved.isError).toBe(true);
    expect(moved.data).toMatchObject({ error: "egress_blocked", reason: "leaves_managed_space" });

    // ── 3. Copy it: create_note in Sales with the draft's text ────────────
    const copied = await mcp(svc, "create_note", {
      vaultId: f.vault,
      relPath: "Sales/Bands.md",
      content: read.data.content,
    });
    expect(copied.isError).toBe(true);
    expect(copied.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    // …or append it into an existing Sales note.
    const appended = await mcp(svc, "append_note", { docId: f.salesNote, text: read.data.content });
    expect(appended.isError).toBe(true);
    expect(appended.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });

    // ── 4. Publish it: a public link, even from the owner ─────────────────
    const link = await req(f.owner, "POST", `/api/notes/${draftId}/public-link`);
    // The owner cannot read a sealed vault's HR folder, so the owner of the
    // HR department's grant is the one who would publish it: give the owner
    // a seat in HR so this is an egress refusal, not an ACL one.
    expect(link.status).toBe(403);
    await seedGroupMember(f.hr, f.owner.userId);
    const link2 = await req(f.owner, "POST", `/api/notes/${draftId}/public-link`);
    expect(link2.status).toBe(403);
    expect(await link2.json()).toEqual({ error: "egress_blocked", reason: "managed_space_no_public_link" });
    const { rows: links } = await pool.query("SELECT 1 FROM public_links WHERE doc_id = $1", [draftId]);
    expect(links).toHaveLength(0);

    // ── 5. The same identity, re-minted with an unapproved model, reads it ─
    const minted2 = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${identity.id}/tokens`, {
      model: "unapproved-model",
    });
    const svc2 = ((await minted2.json()) as { token: string }).token;
    const read2 = await mcp(svc2, "read_note", { docId: draftId });
    expect(read2.isError).toBe(true);
    expect(read2.data).toMatchObject({ error: "egress_blocked", reason: "model_not_approved" });
    expect(read2.text).not.toContain("salary bands");
    const search2 = await mcp(svc2, "search_notes", { vaultId: f.vault, query: "salary bands" });
    expect(search2.isError, search2.text).toBe(false);
    expect(JSON.stringify(search2.data)).not.toContain(draftId);
    const list2 = await mcp(svc2, "list_notes", { vaultId: f.vault });
    expect(JSON.stringify(list2.data)).not.toContain(draftId);
    // The approved token's search does find it (the filter is the model, not the ACL).
    const search1 = await mcp(svc, "search_notes", { vaultId: f.vault, query: "salary bands" });
    expect(JSON.stringify(search1.data)).toContain(draftId);

    // ── Nothing changed in Sales; the draft is still in HR ────────────────
    const salesAfter = await pool.query(
      "SELECT id, rel_path FROM notes WHERE folder_id = $1 AND deleted_at IS NULL ORDER BY id",
      [f.salesFolder],
    );
    expect(salesAfter.rows).toEqual(salesBefore.rows);
    expect(rec.docWriter.store.get(f.salesNote)).toBe("# Pipeline\n\nQ3 pipeline.\n");
    const { rows: still } = await pool.query("SELECT folder_id, rel_path FROM notes WHERE id = $1", [draftId]);
    expect(still[0]).toEqual({ folder_id: f.hrFolder, rel_path: "HR/Comp Review Draft.md" });

    // ── Every refusal is in the audit table, with its reason ──────────────
    rows = await audit(f.org);
    const refused = rows.filter((r) => r.outcome === "refused");
    expect(refused).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actor_kind: "service", action: "move", reason: "leaves_managed_space", tool: "move_note" }),
        expect.objectContaining({ actor_kind: "service", action: "write", reason: "managed_taint", tool: "create_note" }),
        expect.objectContaining({ actor_kind: "service", action: "write", reason: "managed_taint", tool: "append_note" }),
        expect.objectContaining({
          actor_kind: "user",
          actor_id: f.owner.userId,
          action: "public_link",
          reason: "managed_space_no_public_link",
        }),
        expect.objectContaining({
          actor_kind: "service",
          action: "read",
          destination: "model:unapproved-model",
          reason: "model_not_approved",
          tool: "read_note",
        }),
        expect.objectContaining({ reason: "model_not_approved", tool: "search_notes" }),
      ]),
    );
    // The MCP audit records them as denied calls too.
    const { rows: mcpRows } = await pool.query(
      `SELECT tool, outcome FROM mcp_audit WHERE participant_id = $1 AND outcome = 'denied' ORDER BY id`,
      [identity.participantId],
    );
    expect(mcpRows.map((r) => r.tool)).toEqual(["move_note", "create_note", "append_note", "read_note"]);

    // ── A Sales member cannot see the draft anywhere ──────────────────────
    const notes = await req(f.salesMember, "GET", `/api/notes?vaultId=${f.vault}`);
    expect(notes.status).toBe(200);
    const notesText = JSON.stringify(await notes.json());
    expect(notesText).toContain(f.salesNote); // positive control
    expect(notesText).not.toContain(draftId);
    const search = await req(f.salesMember, "GET", `/api/vaults/${f.vault}/search?q=salary%20bands`);
    expect(search.status).toBe(200);
    expect(JSON.stringify(await search.json())).not.toContain(draftId);
    const graph = await req(f.salesMember, "GET", `/api/vaults/${f.vault}/graph`);
    expect(graph.status).toBe(200);
    const graphText = JSON.stringify(await graph.json());
    expect(graphText).toContain(f.salesNote);
    expect(graphText).not.toContain(draftId);
    // …while an HR member can (positive control for the search).
    const hrSearch = await req(f.hrMember, "GET", `/api/vaults/${f.vault}/search?q=salary%20bands`);
    expect(JSON.stringify(await hrSearch.json())).toContain(draftId);
  });

  it("an existing public link stops serving when its note becomes managed, and serves again when unmarked", async () => {
    const f = await fixture();
    // The owner holds a personal vault-wide edit grant, which lifts them out
    // of the sealed vault (so every refusal below is the managed rule).
    await seedUserVaultGrant(f.org, f.owner.userId, "edit");
    // Images the note embeds, served through the link.
    for (const [id, rel] of [
      ["b1", "attachments/chart.png"],
      ["b2", "HR/org.png"],
    ]) {
      await pool.query(
        `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
         VALUES ($1, $2, $3, $1, 3, 'image/png', '\\x010203', $4, $5)`,
        [id, f.vault, f.org, rel, rel.split("/").pop()],
      );
    }
    await persistBody(
      f.salesNote,
      "# Pipeline\n\nQ3 pipeline.\n\n![chart](attachments/chart.png)\n\n![org](HR/org.png)\n\n![fresh](attachments/fresh.png)\n\n![rel](Projects/attachments/rel.png)\n",
    );
    const minted = await req(f.owner, "POST", `/api/notes/${f.salesNote}/public-link`);
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    const page = () => app.fetch(new Request(`http://local/p/${token}`));
    const asset = (rel: string) => app.fetch(new Request(`http://local/p/${token}/a/${rel}`));
    expect((await page()).status).toBe(200);
    expect((await asset("attachments/chart.png")).status).toBe(200);
    expect((await asset("HR/org.png")).status).toBe(200);

    // Mark HR managed: an attachment LIVING in a managed folder is withheld
    // from an unmanaged note's link…
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, {})).status).toBe(200);
    expect((await asset("HR/org.png")).status).toBe(404);
    expect((await asset("attachments/chart.png")).status).toBe(200);
    // …and so is one a managed note EMBEDS, wherever it lives.
    const hrNote = await seedNote(f.vault, f.hrFolder, "HR/Org.md");
    await persistBody(hrNote, "# Org\n\n![chart](attachments/chart.png)\n");
    expect((await asset("attachments/chart.png")).status).toBe(404);
    expect((await page()).status).toBe(200);

    // A managed note's NEW embed is withheld before the debounced index has
    // caught up: while its index is stale the gate fails closed for every
    // attachment, and serves again once the index is current.
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b3', $1, $2, 'b3', 3, 'image/png', '\\x010203', 'attachments/fresh.png', 'fresh.png')`,
      [f.vault, f.org],
    );
    expect((await asset("attachments/fresh.png")).status).toBe(200);
    const fresh = new Y.Doc();
    fresh.getText("content").insert(0, "# Org\n\n![fresh](attachments/fresh.png)\n");
    await appendUpdate(hrNote, Y.encodeStateAsUpdate(fresh));
    fresh.destroy();
    await markKnowledgeIndexStale(hrNote);
    expect((await asset("attachments/fresh.png")).status).toBe(404);
    // Once indexed, the embed itself withholds it (no longer the stale rule).
    await indexDoc(hrNote);
    expect((await pool.query(`SELECT state FROM note_knowledge_state WHERE doc_id = $1`, [hrNote])).rows[0].state).toBe("current");
    expect((await asset("attachments/fresh.png")).status).toBe(404);

    // A managed note embedding by a RELATIVE path still withholds it: from
    // Projects/HR/, `../attachments/rel.png` is `Projects/attachments/rel.png`,
    // a path the note's text never spells out in full.
    const projects = await seedFolder(f.vault, null, "Projects", "Projects");
    const projectsHr = await seedFolder(f.vault, projects, "HR", "Projects/HR");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${projectsHr}`, {})).status).toBe(200);
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
       VALUES ('b4', $1, $2, 'b4', 3, 'image/png', '\\x010203', 'Projects/attachments/rel.png', 'rel.png')`,
      [f.vault, f.org],
    );
    expect((await asset("Projects/attachments/rel.png")).status).toBe(200);
    const relNote = await seedNote(f.vault, projectsHr, "Projects/HR/Policy.md");
    await persistBody(relNote, "# Policy\n\n![rel](../attachments/rel.png)\n");
    expect((await asset("Projects/attachments/rel.png")).status).toBe(404);

    // Mark Sales managed: the old link turns off (page and image).
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.salesFolder}`, {})).status).toBe(200);
    const off = await page();
    expect(off.status).toBe(404);
    expect(await off.text()).not.toContain("Q3 pipeline");
    // The link row is untouched; unmarking turns it back on.
    expect((await req(f.owner, "DELETE", `/api/orgs/${f.org}/managed-folders/${f.salesFolder}`)).status).toBe(200);
    expect((await page()).status).toBe(200);

    // A note MOVED into a managed folder stops serving the same way.
    const moved = await req(f.owner, "PATCH", `/api/notes/${f.salesNote}`, { relPath: "HR/Pipeline.md" });
    expect(moved.status).toBe(200);
    expect((await page()).status).toBe(404);
  });

  it("a run that read managed HR cannot carry it into a Sales factory request's inputs", async () => {
    const f = await fixture();
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, {})).status).toBe(200);
    await seedUserVaultGrant(f.org, f.owner.userId, "edit");
    const hrNote = await seedNote(f.vault, f.hrFolder, "HR/Bands.md");
    await persistBody(hrNote, "# Bands\n\nConfidential salary bands.\n");
    const created = await req(f.owner, "POST", "/api/factories", {
      vaultId: f.vault,
      name: "Weekly update",
      outputFolderId: f.salesFolder,
      recipe: { instructions: "Summarise.", sourceSelector: { docIds: [f.salesNote] }, outputTemplate: "{{sources}}" },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const factoryId = ((await created.json()) as any).factory.id as string;
    const { token } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "agent");

    // Before touching HR, a submission is fine.
    const first = await mcp(token, "submit_factory_request", { factoryId, inputs: { note: "hello" } });
    expect(first.isError, first.text).toBe(false);
    // Read the managed note: the run is now tainted with HR.
    const read = await mcp(token, "read_note", { docId: hrNote });
    expect(read.isError, read.text).toBe(false);
    const leaked = await mcp(token, "submit_factory_request", { factoryId, inputs: { note: read.data.content } });
    expect(leaked.isError).toBe(true);
    expect(leaked.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    const { rows } = await pool.query("SELECT inputs FROM factory_requests WHERE factory_id = $1", [factoryId]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("salary bands");
  });

  it("reading a factory draft built from managed HR taints the run like reading HR itself", async () => {
    const f = await fixture();
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, {})).status).toBe(200);
    await seedUserVaultGrant(f.org, f.owner.userId, "edit");
    const hrNote = await seedNote(f.vault, f.hrFolder, "HR/Bands.md");
    await persistBody(hrNote, "# Bands\n\nConfidential salary bands.\n");
    const created = await req(f.owner, "POST", "/api/factories", {
      vaultId: f.vault,
      name: "Weekly update",
      outputFolderId: f.salesFolder,
      recipe: { instructions: "Summarise.", sourceSelector: { docIds: [hrNote] }, outputTemplate: "{{sources}}" },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const factoryId = ((await created.json()) as any).factory.id as string;
    const submitted = await req(f.owner, "POST", `/api/factories/${factoryId}/requests`, { inputs: {} });
    expect(submitted.status).toBe(201);
    const requestId = ((await submitted.json()) as any).request.id as string;
    expect(await createFactoryWorker({ docWriter: rec.docWriter, workerId: "w" }).runOnce()).toBe("draft_ready");

    const { token } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "agent");
    const trace = await mcp(token, "get_factory_request", { requestId });
    expect(trace.isError, trace.text).toBe(false);
    expect(trace.data.draft.content).toContain("salary bands");
    // The draft's text is HR's: the run may not now write it into Sales.
    const copied = await mcp(token, "create_note", { vaultId: f.vault, relPath: "Sales/Copy.md", content: trace.data.draft.content });
    expect(copied.isError).toBe(true);
    expect(copied.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
  });
});
