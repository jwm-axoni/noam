import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc } from "../src/index/indexer.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import {
  sealVault,
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
} from "./helpers/seed.js";

/**
 * Fix round 1 of S3c: the ways out a verifier found on the first cut.
 *
 *  - a team share of an EMPTY managed folder (or one inside it, or the vault
 *    while any managed folder exists) was judged by the docs it reached
 *    today, so it went through and every later draft followed it;
 *  - a rename in place (note or folder, a title change too) skipped the run
 *    taint, so a tainted identity could write managed text into a name;
 *  - `list_blocks` resolved a managed embed target's id, title and path for a
 *    service token whose model may not receive it; `list_folders` listed
 *    managed folders to it;
 *  - the taint was per TOKEN, so a second token of the same identity started
 *    clean;
 *  - `TRUNCATE egress_audit` emptied the append-only table.
 *
 * Plus tests for two taint paths nothing pinned: a search/query result
 * taints the run (`mcpRecordReturned`), and `create_folder` honours it; and
 * service-token taint on `edit_note` / `edit_block`.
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

async function refusals(orgId: string) {
  const { rows } = await pool.query<{ action: string; reason: string | null; tool: string | null; destination: string }>(
    `SELECT action, reason, tool, destination FROM egress_audit
      WHERE org_id = $1 AND outcome = 'refused' ORDER BY id`,
    [orgId],
  );
  return rows;
}

async function base() {
  const owner = await signUp("owner@example.com");
  const hrMember = await signUp("hr.member@example.com");
  const salesMember = await signUp("sales.member@example.com");
  const org = await seedOrg("Sample Co", "sample-co-gaps");
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, hrMember.userId, "member");
  await seedMember(org, salesMember.userId, "member");
  const vault = await seedVault(org);
  await sealVault(org);
  const hr = await seedGroup(org, "HR", "department");
  const sales = await seedGroup(org, "Sales", "department");
  await seedGroupMember(hr, hrMember.userId);
  await seedGroupMember(sales, salesMember.userId);
  const hrFolder = await seedFolder(vault, null, "HR", "HR");
  const salesFolder = await seedFolder(vault, null, "Sales", "Sales");
  await seedGroupShare(org, "folder", hrFolder, hr, "edit");
  await seedGroupShare(org, "folder", salesFolder, sales, "edit");
  const hrNote = await seedNote(vault, hrFolder, "HR/Policy.md");
  const salesNote = await seedNote(vault, salesFolder, "Sales/Pipeline.md");
  await persistBody(hrNote, "# Policy\n\nSalary bands are confidential.\n");
  await persistBody(salesNote, "# Pipeline\n\nQ3 pipeline. ^p1\n");
  return { owner, hrMember, salesMember, org, vault, hr, sales, hrFolder, salesFolder, hrNote, salesNote };
}
type Base = Awaited<ReturnType<typeof base>>;

/** Mark HR managed (owned by the HR department) and approve one model. */
async function manageHr(f: Base) {
  expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, { ownerGroupId: f.hr })).status).toBe(200);
  expect(
    (await req(f.owner, "PUT", `/api/orgs/${f.org}/egress-allowlist`, { models: ["approved-model"], tools: [] })).status,
  ).toBe(200);
}

/** An HR service identity that can also edit Sales, so refusals are egress refusals, not ACL ones. */
async function hrBot(f: Base, model = "approved-model", name = "HR bot") {
  const created = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities`, {
    name,
    maxPermission: "edit",
    groupId: f.hr,
    folderIds: [f.salesFolder],
  });
  expect(created.status).toBe(201);
  const row = (await created.json()) as { id: string };
  return { id: row.id, token: await mintToken(f, row.id, model) };
}

async function mintToken(f: Base, identityId: string, model: string): Promise<string> {
  const minted = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${identityId}/tokens`, { model });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { token: string }).token;
}

describe("S3c fix round 1", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  it("a team share of an EMPTY managed folder, a folder inside one, or the vault is refused for a non-admin", async () => {
    const f = await base();
    await manageHr(f);
    // An HR steward (a delegate, not an admin) with an empty folder inside HR.
    expect(
      (await req(f.owner, "PUT", `/api/orgs/${f.org}/groups/${f.hr}/stewards`, { userIds: [f.hrMember.userId] })).status,
    ).toBe(200);
    const drafts = await seedFolder(f.vault, f.hrFolder, "Drafts", "HR/Drafts", f.hrMember.userId);
    const share = (resourceType: string, resourceId: string, principalType: string, principalId?: string) =>
      req(f.hrMember, "POST", "/api/shares", { resourceType, resourceId, principalType, principalId, permission: "view" });

    const toSales = await share("folder", drafts, "group", f.sales);
    expect(toSales.status).toBe(403);
    expect(await toSales.json()).toEqual({ error: "egress_blocked", reason: "share_outside_department" });
    expect((await share("folder", drafts, "org")).status).toBe(403);
    const { rows: none } = await pool.query("SELECT 1 FROM shares WHERE resource_id = $1", [drafts]);
    expect(none).toHaveLength(0);
    // The owning department may still be granted it.
    expect((await share("folder", drafts, "group", f.hr)).status).toBe(201);

    // An empty managed space itself (a second one, nothing in it yet).
    const legal = await seedFolder(f.vault, null, "Legal", "Legal");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${legal}`, {})).status).toBe(200);
    // A parent of an empty managed folder: its subtree contains one.
    const outer = await seedFolder(f.vault, null, "Outer", "Outer");
    const inner = await seedFolder(f.vault, outer, "Inner", "Outer/Inner");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${inner}`, {})).status).toBe(200);
    // A member who can manage those (made their creator via an admin's user edit grant).
    await seedGroupShare(f.org, "folder", legal, f.hr, "edit");
    await seedGroupShare(f.org, "folder", outer, f.hr, "edit");
    expect((await share("folder", legal, "group", f.sales)).status).toBe(403);
    expect((await share("folder", outer, "group", f.sales)).status).toBe(403);

    // The vault resource: refused for a team grant while any managed folder
    // exists, unless the grantee owns every one (here Legal has no owner).
    const vaultShare = await req(f.owner, "POST", "/api/shares", {
      resourceType: "vault",
      resourceId: f.org,
      principalType: "group",
      principalId: f.hr,
      permission: "view",
    });
    // The owner is an admin: allowed, and audited as an allowed share.
    expect(vaultShare.status).toBe(201);

    const rows = await refusals(f.org);
    expect(rows.filter((r) => r.action === "share" && r.reason === "share_outside_department").length).toBeGreaterThanOrEqual(4);
    const { rows: allowed } = await pool.query(
      `SELECT 1 FROM egress_audit WHERE org_id = $1 AND action = 'share' AND outcome = 'allowed'
          AND destination = $2`,
      [f.org, `share:group:${f.hr}`],
    );
    expect(allowed.length).toBeGreaterThanOrEqual(1);
  });

  it("a vault-resource team share by a non-admin manager is refused when the org has a managed folder", async () => {
    const f = await base();
    await manageHr(f);
    // Make the HR member an admin-less manager of the vault resource is not
    // possible (vault management is owner/admin), so judge the policy directly.
    const { egressCheck, managedFoldersForResource } = await import("../src/egress/policy.js");
    const managed = await managedFoldersForResource("vault", f.org);
    expect(managed).toEqual([f.hrFolder]);
    const principal = { kind: "user" as const, userId: f.hrMember.userId, organizationId: f.org };
    const toSales = await egressCheck(principal, [], { type: "share", principalType: "group", principalId: f.sales }, {
      managedFolderIds: managed,
    });
    expect(toSales).toMatchObject({ allowed: false, reason: "share_outside_department" });
    const toHr = await egressCheck(principal, [], { type: "share", principalType: "group", principalId: f.hr }, {
      managedFolderIds: managed,
    });
    expect(toHr.allowed).toBe(true);
    const toOrg = await egressCheck(principal, [], { type: "share", principalType: "org", principalId: f.org }, {
      managedFolderIds: managed,
    });
    expect(toOrg).toMatchObject({ allowed: false, reason: "share_outside_department" });
  });

  it("add_relationship cannot carry a managed page's name into a note outside its space", async () => {
    const f = await base();
    await manageHr(f);
    const salesOther = await seedNote(f.vault, f.salesFolder, "Sales/Targets.md");
    await persistBody(salesOther, "# Targets\n");
    const hrOther = await seedNote(f.vault, f.hrFolder, "HR/Leave.md");
    await persistBody(hrOther, "# Leave\n");
    const bot = await hrBot(f);

    // A clean run: a Sales page related to a Sales page is an ordinary write.
    const plain = await mcp(bot.token, "add_relationship", { docId: f.salesNote, relation: "related_to", target: salesOther });
    expect(plain.isError, plain.text).toBe(false);
    const before = rec.docWriter.store.get(f.salesNote);
    expect(before).toContain('related_to: ["[[Targets]]"]');

    // Still a clean run, but the target is managed: its name may not land in Sales.
    for (const target of [f.hrNote, "Policy", "[[HR/Policy]]"]) {
      const leaked = await mcp(bot.token, "add_relationship", { docId: f.salesNote, relation: "related_to", target });
      expect(leaked.isError, target).toBe(true);
      expect(leaked.data, target).toEqual({ error: "egress_blocked", reason: "managed_taint" });
    }
    expect(rec.docWriter.store.get(f.salesNote)).toBe(before);
    const rows = await refusals(f.org);
    expect(rows.filter((r) => r.reason === "managed_taint" && r.tool === "add_relationship")).toHaveLength(3);

    // Inside the managed space the same link is fine.
    const inside = await mcp(bot.token, "add_relationship", { docId: hrOther, relation: "related_to", target: f.hrNote });
    expect(inside.isError, inside.text).toBe(false);
    expect(rec.docWriter.store.get(hrOther)).toContain('related_to: ["[[Policy]]"]');
  });

  it("add_relationship of a managed page already linked from a Sales note is still refused, not a quiet no-op", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f);
    // Someone already wrote the managed page's path into the Sales note by hand.
    const held = '---\nrelated_to: ["[[HR/Policy]]"]\n---\n# Pipeline\n';
    await persistBody(f.salesNote, held);
    for (const target of [f.hrNote, "HR/Policy", "Policy"]) {
      const res = await mcp(bot.token, "add_relationship", { docId: f.salesNote, relation: "related_to", target });
      expect(res.isError, target).toBe(true);
      expect(res.data, target).toEqual({ error: "egress_blocked", reason: "managed_taint" });
    }
    expect(rec.docWriter.store.get(f.salesNote)).toBe(held);
  });

  it("a tainted identity cannot rename a Sales note or folder in place, nor retitle it; renames inside HR still work", async () => {
    const f = await base();
    await manageHr(f);
    const sub = await seedFolder(f.vault, f.salesFolder, "Sub", "Sales/Sub");
    const bot = await hrBot(f);
    expect((await mcp(bot.token, "read_note", { docId: f.hrNote })).isError).toBe(false);

    const renamed = await mcp(bot.token, "move_note", { docId: f.salesNote, relPath: "Sales/Salary bands leaked.md" });
    expect(renamed.isError).toBe(true);
    expect(renamed.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    const retitled = await mcp(bot.token, "move_note", { docId: f.salesNote, title: "Salary bands leaked" });
    expect(retitled.data).toMatchObject({ reason: "managed_taint" });
    const { rows: note } = await pool.query("SELECT rel_path, title FROM notes WHERE id = $1", [f.salesNote]);
    expect(note[0].rel_path).toBe("Sales/Pipeline.md");
    expect(note[0].title).not.toBe("Salary bands leaked");

    const folderRename = await mcp(bot.token, "move_folder", { folderId: sub, path: "Sales/Salary bands leaked" });
    expect(folderRename.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    const { rows: folder } = await pool.query("SELECT path FROM folders WHERE id = $1", [sub]);
    expect(folder[0].path).toBe("Sales/Sub");

    // Inside the tainted space a rename is still fine, the managed folder itself included.
    expect((await mcp(bot.token, "move_note", { docId: f.hrNote, relPath: "HR/Policy 2026.md" })).isError).toBe(false);
    const hrRename = await mcp(bot.token, "move_folder", { folderId: f.hrFolder, path: "People" });
    // The bot cannot rename at the root for ACL reasons or can; either way it is never a taint refusal.
    expect(hrRename.data?.reason).not.toBe("managed_taint");

    const rows = await refusals(f.org);
    expect(rows.filter((r) => r.reason === "managed_taint" && r.tool === "move_note")).toHaveLength(2);
    expect(rows.filter((r) => r.reason === "managed_taint" && r.tool === "move_folder")).toHaveLength(1);
  });

  it("list_blocks does not resolve a managed embed for an unapproved model; list_folders hides managed folders", async () => {
    const f = await base();
    await manageHr(f);
    const reviews = await seedFolder(f.vault, f.hrFolder, "Reviews", "HR/Reviews");
    const bot = await hrBot(f, "unapproved-model");
    await persistBody(f.salesNote, "# Pipeline\n\n![[HR/Policy]]\n");

    const lb = await mcp(bot.token, "list_blocks", { docId: f.salesNote });
    expect(lb.isError, lb.text).toBe(false);
    const embeds = lb.data.blocks.flatMap((b: any) => b.embeds ?? []);
    expect(embeds).toEqual([{ kind: "embed", restricted: true }]);
    expect(JSON.stringify(lb.data)).not.toContain(f.hrNote);
    expect(JSON.stringify(lb.data)).not.toContain("HR/Policy.md");

    // The approved model still resolves it.
    const ok = await mintToken(f, bot.id, "approved-model");
    const lb2 = await mcp(ok, "list_blocks", { docId: f.salesNote });
    expect(JSON.stringify(lb2.data)).toContain(f.hrNote);

    const folders = await mcp(bot.token, "list_folders", { vaultId: f.vault });
    expect(folders.isError, folders.text).toBe(false);
    const ids = JSON.stringify(folders.data);
    expect(ids).not.toContain(f.hrFolder);
    expect(ids).not.toContain(reviews);
    expect(ids).toContain(f.salesFolder);
    const folders2 = JSON.stringify((await mcp(ok, "list_folders", { vaultId: f.vault })).data);
    expect(folders2).toContain(f.hrFolder);
    expect(folders2).toContain(reviews);

    const rows = await refusals(f.org);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "model_not_approved", tool: "list_blocks" }),
        expect.objectContaining({ reason: "model_not_approved", tool: "list_folders" }),
      ]),
    );
  });

  it("taint follows the service identity: a second token of the same identity is tainted too", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f);
    const second = await mintToken(f, bot.id, "approved-model");
    const r = await mcp(bot.token, "read_note", { docId: f.hrNote });
    expect(r.isError).toBe(false);
    const w = await mcp(second, "update_note", { docId: f.salesNote, content: r.data.content });
    expect(w.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    expect(rec.docWriter.store.get(f.salesNote)).toBe("# Pipeline\n\nQ3 pipeline. ^p1\n");
  });

  it("egress_audit refuses TRUNCATE (and UPDATE and DELETE)", async () => {
    const f = await base();
    await pool.query(
      `INSERT INTO egress_audit (org_id, actor_kind, actor_id, action, destination, outcome)
       VALUES ($1, 'user', 'u', 'read', 'x', 'allowed')`,
      [f.org],
    );
    await expect(pool.query("TRUNCATE egress_audit")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM egress_audit")).rejects.toThrow(/append-only/);
    await expect(pool.query("UPDATE egress_audit SET reason = 'x'")).rejects.toThrow(/append-only/);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM egress_audit");
    expect(rows[0].n).toBe(1);
    // The trigger is back on after a test reset (resetDb disables it only inside its own transaction).
    await resetDb();
    await expect(pool.query("TRUNCATE egress_audit")).rejects.toThrow(/append-only/);
  });

  it("search_notes and query_knowledge results taint the run", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f);
    const search = await mcp(bot.token, "search_notes", { vaultId: f.vault, query: "salary bands" });
    expect(JSON.stringify(search.data)).toContain(f.hrNote);
    const w = await mcp(bot.token, "append_note", { docId: f.salesNote, text: "\nnote\n" });
    expect(w.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });

    const bot2 = await hrBot(f, "approved-model", "HR bot 2");
    const q = await mcp(bot2.token, "query_knowledge", { vaultId: f.vault, text: "salary" });
    expect(q.isError, q.text).toBe(false);
    expect(JSON.stringify(q.data)).toContain(f.hrNote);
    const w2 = await mcp(bot2.token, "append_note", { docId: f.salesNote, text: "\nnote\n" });
    expect(w2.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    expect(rec.docWriter.store.get(f.salesNote)).toBe("# Pipeline\n\nQ3 pipeline. ^p1\n");
  });

  it("create_folder, edit_note and edit_block honour the taint of a service token", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f);
    // Untainted control: all three work in Sales.
    const pre = await mcp(bot.token, "edit_note", {
      docId: f.salesNote,
      edits: [{ type: "insert_after", anchor: "Q3 pipeline.", text: " Ok." }],
    });
    expect(pre.isError, pre.text).toBe(false);
    expect((await mcp(bot.token, "create_folder", { vaultId: f.vault, name: "Before", path: "Sales/Before" })).isError).toBe(false);

    expect((await mcp(bot.token, "read_note", { docId: f.hrNote })).isError).toBe(false);
    const folder = await mcp(bot.token, "create_folder", { vaultId: f.vault, name: "Salary bands", path: "Sales/Salary bands" });
    expect(folder.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    const { rows } = await pool.query("SELECT 1 FROM folders WHERE path = 'Sales/Salary bands'");
    expect(rows).toHaveLength(0);
    const before = rec.docWriter.store.get(f.salesNote);
    const edit = await mcp(bot.token, "edit_note", {
      docId: f.salesNote,
      edits: [{ type: "replace", find: "Q3 pipeline.", replace: "Salary bands are confidential." }],
    });
    expect(edit.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    const block = await mcp(bot.token, "edit_block", {
      docId: f.salesNote,
      blockId: "p1",
      op: "replace",
      markdown: "Salary bands are confidential. ^p1",
    });
    expect(block.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    expect(rec.docWriter.store.get(f.salesNote)).toBe(before);
    const tools = (await refusals(f.org)).filter((r) => r.reason === "managed_taint").map((r) => r.tool);
    expect(tools).toEqual(expect.arrayContaining(["create_folder", "edit_note", "edit_block"]));
  });
});

/**
 * Fix round 2: a service token whose model (or declared tool) is not approved
 * for a managed space touches none of it through ANY MCP tool. Before, only
 * reads asked; a write path answered for managed text instead: `edit_note`
 * succeeded, failed "anchor not found" or "matches N times" (a substring
 * oracle), `anchor_block` returned block ids and the revision, writes returned
 * `bytes`, and `create_note` at an existing managed note's path returned its
 * id and stored title (the adoption branch).
 */
describe("S3c fix round 2: an unapproved model touches no managed doc or folder", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  const HR_BODY = "# Policy\n\nSalary bands are confidential.\n";
  const refused = (reason = "model_not_approved") => ({ error: "egress_blocked", reason });

  /** The refusal carries the reason and nothing else: no id, title, revision or byte count. */
  function expectBareRefusal(r: { isError: boolean; data: any; text: string }, f: Base, reason?: string) {
    expect(r.isError).toBe(true);
    expect(r.data).toEqual(refused(reason));
    expect(r.text).not.toContain(f.hrNote);
    expect(r.text).not.toContain(f.hrFolder);
    expect(r.text).not.toMatch(/Policy|Salary|[0-9a-f]{64}/);
  }

  it("edit_note: a matching, a missing and a repeated anchor refuse identically and write nothing", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f, "unapproved-model");
    const hit = await mcp(bot.token, "edit_note", {
      docId: f.hrNote,
      edits: [{ type: "insert_after", anchor: "Salary bands are confidential", text: "" }],
    });
    const miss = await mcp(bot.token, "edit_note", {
      docId: f.hrNote,
      edits: [{ type: "insert_after", anchor: "Salary bands are public", text: "" }],
    });
    const dup = await mcp(bot.token, "edit_note", {
      docId: f.hrNote,
      edits: [{ type: "insert_after", anchor: "a", text: "" }],
    });
    for (const r of [hit, miss, dup]) expectBareRefusal(r, f);
    expect(miss.text).toBe(hit.text);
    expect(dup.text).toBe(hit.text);
    expect(miss.data).toEqual(hit.data);
    expect(dup.data).toEqual(hit.data);
    expect(rec.docWriter.store.get(f.hrNote)).toBe(HR_BODY);
    const rows = (await refusals(f.org)).filter((r) => r.tool === "edit_note");
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r).toMatchObject({ action: "write", reason: "model_not_approved", destination: "model:unapproved-model" });
    }
  });

  it("anchor_block, edit_block and list_blocks refuse with no block id or revision", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f, "unapproved-model");
    const byIndex = await mcp(bot.token, "anchor_block", { docId: f.hrNote, index: 1 });
    const byText = await mcp(bot.token, "anchor_block", { docId: f.hrNote, text: "Salary bands" });
    const missing = await mcp(bot.token, "anchor_block", { docId: f.hrNote, text: "no such text" });
    for (const r of [byIndex, byText, missing]) expectBareRefusal(r, f);
    expect(byText.text).toBe(missing.text);
    const block = await mcp(bot.token, "edit_block", { docId: f.hrNote, blockId: "x1", op: "delete" });
    expectBareRefusal(block, f);
    // A read refusal is bare too (fix round 3 dropped the echoed doc id).
    const listed = await mcp(bot.token, "list_blocks", { docId: f.hrNote });
    expect(listed.data).toEqual(refused());
    expect(rec.docWriter.store.get(f.hrNote)).toBe(HR_BODY);
    const tools = (await refusals(f.org)).map((r) => r.tool);
    expect(tools).toEqual(expect.arrayContaining(["anchor_block", "edit_block", "list_blocks"]));
  });

  it("update_note and append_note refuse with no bytes or revision and write nothing", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f, "unapproved-model");
    expectBareRefusal(await mcp(bot.token, "update_note", { docId: f.hrNote, content: "replaced" }), f);
    expectBareRefusal(await mcp(bot.token, "append_note", { docId: f.hrNote, text: "\nmore\n" }), f);
    expect(rec.docWriter.store.get(f.hrNote)).toBe(HR_BODY);
    const tools = (await refusals(f.org)).map((r) => r.tool);
    expect(tools).toEqual(expect.arrayContaining(["update_note", "append_note"]));
  });

  it("create_note at an existing managed note's path does not adopt it (no id, no title)", async () => {
    const f = await base();
    await manageHr(f);
    await pool.query("UPDATE notes SET title = 'Confidential pay policy' WHERE id = $1", [f.hrNote]);
    const bot = await hrBot(f, "unapproved-model");
    const same = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "HR/Policy.md" });
    const caseVariant = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "hr/policy.md" });
    const fresh = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "HR/Absent.md" });
    for (const r of [same, caseVariant, fresh]) {
      expectBareRefusal(r, f);
      expect(r.text).not.toContain("Confidential pay policy");
    }
    expect(fresh.text).toBe(same.text);
    const { rows } = await pool.query("SELECT 1 FROM notes WHERE rel_path = 'HR/Absent.md'");
    expect(rows).toHaveLength(0);
    // create_folder's adoption branch too: a managed folder inside unmanaged
    // Sales, so the destination (Sales) is unmanaged and only the adopted row is.
    const secret = await seedFolder(f.vault, f.salesFolder, "Secret", "Sales/Secret");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${secret}`, {})).status).toBe(200);
    const folder = await mcp(bot.token, "create_folder", { vaultId: f.vault, name: "Secret", path: "Sales/Secret" });
    expectBareRefusal(folder, f);
    expect(folder.text).not.toContain(secret);
    // Control: an unmanaged sibling is still adopted.
    const open = await seedFolder(f.vault, f.salesFolder, "Open", "Sales/Open");
    const adopted = await mcp(bot.token, "create_folder", { vaultId: f.vault, name: "Open", path: "Sales/Open" });
    expect(adopted.data).toMatchObject({ folderId: open, adopted: true });
    const tools = (await refusals(f.org)).map((r) => r.tool);
    expect(tools).toEqual(expect.arrayContaining(["create_note", "create_folder"]));
  });

  it("delete_note, move_note, move_folder and delete_folder refuse and change nothing", async () => {
    const f = await base();
    await manageHr(f);
    const sub = await seedFolder(f.vault, f.hrFolder, "Sub", "HR/Sub");
    const bot = await hrBot(f, "unapproved-model");
    expectBareRefusal(await mcp(bot.token, "move_note", { docId: f.hrNote, relPath: "HR/Renamed.md" }), f);
    expectBareRefusal(await mcp(bot.token, "move_note", { docId: f.hrNote, relPath: "Sales/Policy.md" }), f);
    expectBareRefusal(await mcp(bot.token, "move_folder", { folderId: sub, path: "HR/Sub2" }), f);
    expectBareRefusal(await mcp(bot.token, "move_folder", { folderId: f.hrFolder, path: "Sales/HR" }), f);
    // "not empty" vs a delete would say what is inside: both refuse the same.
    const empty = await mcp(bot.token, "delete_folder", { folderId: sub });
    const full = await mcp(bot.token, "delete_folder", { folderId: f.hrFolder });
    expectBareRefusal(empty, f);
    expect(full.text).toBe(empty.text);
    expectBareRefusal(await mcp(bot.token, "delete_note", { docId: f.hrNote }), f);
    // A folder that CONTAINS a managed space (Sales holds a managed Secret).
    const secret = await seedFolder(f.vault, f.salesFolder, "Secret", "Sales/Secret");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${secret}`, {})).status).toBe(200);
    expectBareRefusal(await mcp(bot.token, "move_folder", { folderId: f.salesFolder, path: "Sales2" }), f);
    expectBareRefusal(await mcp(bot.token, "delete_folder", { folderId: f.salesFolder, recursive: true }), f);
    // Moving an unmanaged note INTO the managed space is a write there too.
    expectBareRefusal(await mcp(bot.token, "move_note", { docId: f.salesNote, relPath: "HR/Pipeline.md" }), f);
    const { rows: notes } = await pool.query("SELECT id, rel_path, deleted_at FROM notes ORDER BY rel_path");
    expect(notes.map((n) => [n.rel_path, n.deleted_at])).toEqual([
      ["HR/Policy.md", null],
      ["Sales/Pipeline.md", null],
    ]);
    const { rows: folders } = await pool.query("SELECT path FROM folders ORDER BY path");
    expect(folders.map((r) => r.path)).toEqual(["HR", "HR/Sub", "Sales", "Sales/Secret"]);
    const tools = (await refusals(f.org)).map((r) => r.tool);
    expect(tools).toEqual(expect.arrayContaining(["move_note", "move_folder", "delete_folder", "delete_note"]));
  });

  it("an approved model with an unapproved declared tool is refused as tool_not_approved", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f);
    const minted = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${bot.id}/tokens`, {
      model: "approved-model",
      tool: "unlisted-tool",
    });
    expect(minted.status).toBe(201);
    const token = ((await minted.json()) as { token: string }).token;
    const r = await mcp(token, "edit_note", {
      docId: f.hrNote,
      edits: [{ type: "insert_after", anchor: "Salary bands are confidential", text: "" }],
    });
    expectBareRefusal(r, f, "tool_not_approved");
    const rows = (await refusals(f.org)).filter((x) => x.tool === "edit_note");
    expect(rows).toEqual([expect.objectContaining({ reason: "tool_not_approved", destination: "tool:unlisted-tool" })]);
  });

  it("controls: an approved model still writes the managed space, and an unapproved one still writes outside it", async () => {
    const f = await base();
    await manageHr(f);
    const ok = await hrBot(f);
    const w = await mcp(ok.token, "edit_note", {
      docId: f.hrNote,
      edits: [{ type: "insert_after", anchor: "Salary bands are confidential.", text: " Ask HR." }],
    });
    expect(w.isError, w.text).toBe(false);
    const created = await mcp(ok.token, "create_note", { vaultId: f.vault, relPath: "HR/Policy.md" });
    expect(created.isError, created.text).toBe(false);
    expect(created.data).toMatchObject({ docId: f.hrNote, adopted: true });

    const other = await hrBot(f, "unapproved-model", "HR bot 2");
    const s = await mcp(other.token, "edit_note", {
      docId: f.salesNote,
      edits: [{ type: "insert_after", anchor: "Q3 pipeline.", text: " Ok." }],
    });
    expect(s.isError, s.text).toBe(false);
    const mv = await mcp(other.token, "move_note", { docId: f.salesNote, relPath: "Sales/Pipeline 2.md" });
    expect(mv.isError, mv.text).toBe(false);
  });
});

/**
 * Fix round 3:
 *  - D1: a `managed_taint` refusal named the tainted spaces' folder ids, and
 *    the run is per identity, so a sibling token with an unapproved model
 *    learned them;
 *  - D2: create/move resolved the location BEFORE the service approval check,
 *    so "is not inside folder <stored path>" repeated a managed path for a
 *    managed `folderId`/`parentId`, and "No folder at ..." vs a refusal told
 *    which managed subfolders exist;
 *  - Codex P1: `list_notes`, `list_folders` and resolved `list_blocks` embeds
 *    returned managed titles and paths without tainting the run;
 *  - read refusals echoed `docIds`.
 */
describe("S3c fix round 3", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  const bare = (reason = "model_not_approved") => ({ error: "egress_blocked", reason });

  it("a managed_taint refusal carries no folder ids (they stay in the audit row)", async () => {
    const f = await base();
    await manageHr(f);
    const hrSub = await seedFolder(f.vault, f.hrFolder, "Comp 2027", "HR/Comp 2027");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${hrSub}`, {})).status).toBe(200);
    const bands = await seedNote(f.vault, hrSub, "HR/Comp 2027/Bands.md");
    await persistBody(bands, "# Bands\n\nL5 is 100k.\n");
    const bot = await hrBot(f);
    const sibling = await mintToken(f, bot.id, "unapproved-model");
    expect((await mcp(bot.token, "read_note", { docId: bands })).isError).toBe(false);

    for (const token of [sibling, bot.token]) {
      const r = await mcp(token, "create_note", { vaultId: f.vault, relPath: "Sales/x.md" });
      expect(r.isError).toBe(true);
      expect(r.data).toEqual(bare("managed_taint"));
      for (const s of [JSON.stringify(r.data), r.text]) {
        expect(s).not.toContain(f.hrFolder);
        expect(s).not.toContain(hrSub);
      }
    }
    const { rows } = await pool.query<{ managed_folder_ids: string[] }>(
      `SELECT managed_folder_ids FROM egress_audit
        WHERE org_id = $1 AND outcome = 'refused' AND reason = 'managed_taint'`,
      [f.org],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) expect([...r.managed_folder_ids].sort()).toEqual([f.hrFolder, hrSub].sort());
  });

  it("an unapproved token gets one bare refusal for an existing and a missing managed subpath, and no path for a managed folder id", async () => {
    const f = await base();
    await manageHr(f);
    const hrSub = await seedFolder(f.vault, f.hrFolder, "Comp 2027", "HR/Comp 2027");
    const salesSub = await seedFolder(f.vault, f.salesFolder, "Sub", "Sales/Sub");
    const bot = await hrBot(f, "unapproved-model");
    const same = async (tool: string, a: Record<string, unknown>, b: Record<string, unknown>) => {
      const hit = await mcp(bot.token, tool, a);
      const miss = await mcp(bot.token, tool, b);
      expect(hit.data, `${tool} existing`).toEqual(bare());
      expect(miss.text, `${tool}: existing vs missing`).toBe(hit.text);
      expect(JSON.stringify(miss.data)).toBe(JSON.stringify(hit.data));
    };
    await same(
      "create_note",
      { vaultId: f.vault, relPath: "HR/Comp 2027/x.md" },
      { vaultId: f.vault, relPath: "HR/Nope 2027/x.md" },
    );
    await same(
      "create_folder",
      { vaultId: f.vault, name: "x", path: "HR/Comp 2027/x" },
      { vaultId: f.vault, name: "x", path: "HR/Nope 2027/x" },
    );
    await same(
      "move_note",
      { docId: f.salesNote, relPath: "HR/Comp 2027/x.md" },
      { docId: f.salesNote, relPath: "HR/Nope 2027/x.md" },
    );
    await same(
      "move_folder",
      { folderId: salesSub, path: "HR/Comp 2027/S" },
      { folderId: salesSub, path: "HR/Nope 2027/S" },
    );

    // A managed folder id with a path outside it: no stored path, no id back.
    const byId = [
      await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "x.md", folderId: hrSub }),
      await mcp(bot.token, "create_folder", { vaultId: f.vault, name: "x", path: "x", parentId: hrSub }),
      await mcp(bot.token, "move_note", { docId: f.salesNote, relPath: "Sales/x.md", folderId: hrSub }),
      await mcp(bot.token, "move_folder", { folderId: salesSub, path: "x", parentId: hrSub }),
    ];
    for (const r of byId) {
      expect(r.isError).toBe(true);
      expect(r.data).toEqual(bare());
      for (const s of [JSON.stringify(r.data), r.text]) {
        expect(s).not.toMatch(/HR|Comp 2027/);
        expect(s).not.toContain(hrSub);
        expect(s).not.toContain(f.hrFolder);
      }
    }
    const { rows: notes } = await pool.query("SELECT rel_path FROM notes ORDER BY rel_path");
    expect(notes.map((n) => n.rel_path)).toEqual(["HR/Policy.md", "Sales/Pipeline.md"]);
    const { rows: folders } = await pool.query("SELECT path FROM folders ORDER BY path");
    expect(folders.map((r) => r.path)).toEqual(["HR", "HR/Comp 2027", "Sales", "Sales/Sub"]);
  });

  it("controls: an approved service token and a plain user token resolve exactly as before", async () => {
    const f = await base();
    await manageHr(f);
    const hrSub = await seedFolder(f.vault, f.hrFolder, "Comp 2027", "HR/Comp 2027");
    const ok = await hrBot(f);
    const missing = await mcp(ok.token, "create_note", { vaultId: f.vault, relPath: "HR/Nope 2027/x.md" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('No folder at "HR/Nope 2027"');
    const mismatch = await mcp(ok.token, "create_note", { vaultId: f.vault, relPath: "x.md", folderId: hrSub });
    expect(mismatch.text).toContain('is not inside folder "HR/Comp 2027"');
    const created = await mcp(ok.token, "create_note", { vaultId: f.vault, relPath: "HR/Comp 2027/x.md" });
    expect(created.isError, created.text).toBe(false);
    const folder = await mcp(ok.token, "create_folder", { vaultId: f.vault, name: "y", path: "HR/Comp 2027/y" });
    expect(folder.isError, folder.text).toBe(false);

    const user = (await createMcpToken({ userId: f.hrMember.userId, organizationId: f.org }, "user run")).token;
    const uMissing = await mcp(user, "create_note", { vaultId: f.vault, relPath: "HR/Nope 2027/x.md" });
    expect(uMissing.text).toContain('No folder at "HR/Nope 2027"');
    const uMismatch = await mcp(user, "create_folder", { vaultId: f.vault, name: "x", path: "x", parentId: hrSub });
    expect(uMismatch.text).toContain('is not inside its parent "HR/Comp 2027"');
    const uCreated = await mcp(user, "create_note", { vaultId: f.vault, relPath: "HR/Comp 2027/z.md" });
    expect(uCreated.isError, uCreated.text).toBe(false);
  });

  it("list_notes, list_folders and a resolved list_blocks embed taint an allowed run", async () => {
    const f = await base();
    await manageHr(f);
    await pool.query("UPDATE notes SET title = 'Salary bands' WHERE id = $1", [f.hrNote]);
    await persistBody(f.salesNote, "# Pipeline\n\n![[HR/Policy]]\n");

    const a = await hrBot(f, "approved-model", "lister");
    const notes = await mcp(a.token, "list_notes", { vaultId: f.vault });
    const title = notes.data.results.find((n: any) => n.docId === f.hrNote)?.title;
    expect(title).toBe("Salary bands");
    const w1 = await mcp(a.token, "create_note", { vaultId: f.vault, relPath: `Sales/${title}.md` });
    expect(w1.data).toEqual(bare("managed_taint"));

    const b = await hrBot(f, "approved-model", "folder lister");
    const folders = await mcp(b.token, "list_folders", { vaultId: f.vault });
    expect(JSON.stringify(folders.data)).toContain(f.hrFolder);
    const w2 = await mcp(b.token, "create_note", { vaultId: f.vault, relPath: "Sales/HR.md" });
    expect(w2.data).toEqual(bare("managed_taint"));

    const c = await hrBot(f, "approved-model", "block lister");
    const lb = await mcp(c.token, "list_blocks", { docId: f.salesNote });
    expect(JSON.stringify(lb.data)).toContain(f.hrNote);
    const w3 = await mcp(c.token, "create_note", { vaultId: f.vault, relPath: "Sales/Salary bands.md" });
    expect(w3.data).toEqual(bare("managed_taint"));

    const { rows } = await pool.query("SELECT 1 FROM notes WHERE rel_path LIKE 'Sales/%' AND rel_path <> 'Sales/Pipeline.md'");
    expect(rows).toHaveLength(0);
    const { rows: allowed } = await pool.query<{ tool: string }>(
      "SELECT tool FROM egress_audit WHERE org_id = $1 AND outcome = 'allowed' AND action = 'read'",
      [f.org],
    );
    expect(allowed.map((r) => r.tool)).toEqual(expect.arrayContaining(["list_notes", "list_folders", "list_blocks"]));

    // Control: an untainted identity still creates that note in Sales.
    const d = await hrBot(f, "approved-model", "fresh");
    const w4 = await mcp(d.token, "create_note", { vaultId: f.vault, relPath: "Sales/Salary bands.md" });
    expect(w4.isError, w4.text).toBe(false);
  });

  it("read refusals are bare: no docIds", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f, "unapproved-model");
    for (const tool of ["read_note", "read_approved_note", "list_blocks"]) {
      const r = await mcp(bot.token, tool, { docId: f.hrNote });
      expect(r.isError, tool).toBe(true);
      expect(r.data, tool).toEqual(bare());
      expect(r.text).not.toContain(f.hrNote);
    }
    const minted = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${bot.id}/tokens`, {
      model: "approved-model",
      tool: "unlisted-tool",
    });
    const token = ((await minted.json()) as { token: string }).token;
    const t = await mcp(token, "read_note", { docId: f.hrNote });
    expect(t.data).toEqual(bare("tool_not_approved"));
  });
});

describe("S3c fix round 4", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  const bare = (reason = "model_not_approved") => ({ error: "egress_blocked", reason });

  it("listings taint service tokens only: a user token lists two managed spaces, then writes in Sales", async () => {
    const f = await base();
    await manageHr(f);
    // A second managed space the HR member can also edit, and Sales too.
    const legal = await seedFolder(f.vault, null, "Legal", "Legal");
    await seedGroupShare(f.org, "folder", legal, f.hr, "edit");
    await seedGroupShare(f.org, "folder", f.salesFolder, f.hr, "edit");
    const contract = await seedNote(f.vault, legal, "Legal/Contract.md");
    await persistBody(contract, "# Contract\n");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${legal}`, {})).status).toBe(200);
    await persistBody(f.salesNote, "# Pipeline\n\n![[HR/Policy]]\n");

    const user = (await createMcpToken({ userId: f.hrMember.userId, organizationId: f.org }, "assistant")).token;
    const listed = await mcp(user, "list_notes", { vaultId: f.vault });
    expect(listed.data.results.map((n: any) => n.docId)).toEqual(expect.arrayContaining([f.hrNote, contract]));
    expect(JSON.stringify((await mcp(user, "list_folders", { vaultId: f.vault })).data)).toContain(legal);
    expect(JSON.stringify((await mcp(user, "list_blocks", { docId: f.salesNote })).data)).toContain(f.hrNote);
    const created = await mcp(user, "create_note", { vaultId: f.vault, relPath: "Sales/standup.md" });
    expect(created.isError, created.text).toBe(false);
    const appended = await mcp(user, "append_note", { docId: f.salesNote, text: "\nmore\n" });
    expect(appended.isError, appended.text).toBe(false);

    // A service token is still tainted by the same listing.
    const bot = await hrBot(f);
    expect((await mcp(bot.token, "list_notes", { vaultId: f.vault })).isError).toBe(false);
    const w = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "Sales/x.md" });
    expect(w.data).toEqual(bare("managed_taint"));
  });

  it("a non-ASCII managed folder: an existing and a missing subpath answer identically", async () => {
    const f = await base();
    await manageHr(f);
    const ik = await seedFolder(f.vault, null, "İK", "İK");
    await seedFolder(f.vault, ik, "Comp", "İK/Comp");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${ik}`, {})).status).toBe(200);
    const bot = await hrBot(f, "unapproved-model");
    const pairs: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["create_note", { vaultId: f.vault, relPath: "İK/Comp/x.md" }, { vaultId: f.vault, relPath: "İK/Nope/x.md" }],
      ["create_folder", { vaultId: f.vault, name: "x", path: "İK/Comp/x" }, { vaultId: f.vault, name: "x", path: "İK/Nope/x" }],
      ["move_note", { docId: f.salesNote, relPath: "İK/Comp/x.md" }, { docId: f.salesNote, relPath: "İK/Nope/x.md" }],
    ];
    for (const [tool, a, b] of pairs) {
      const hit = await mcp(bot.token, tool, a);
      const miss = await mcp(bot.token, tool, b);
      expect(hit.data, `${tool} existing`).toEqual(bare());
      expect(miss.text, `${tool}: existing vs missing`).toBe(hit.text);
      expect(JSON.stringify(miss.data)).toBe(JSON.stringify(hit.data));
    }
  });

  it("a folder name with a slash, or empty, '.' or '..', is refused over HTTP and MCP", async () => {
    const f = await base();
    const user = (await createMcpToken({ userId: f.salesMember.userId, organizationId: f.org }, "sales run")).token;
    for (const name of ["HR/Nope 2027", "HR\\Nope", "", ".", ".."]) {
      const http = await req(f.salesMember, "PATCH", `/api/folders/${f.salesFolder}`, { name });
      expect(http.status, `HTTP ${JSON.stringify(name)}`).toBe(400);
      const r = await mcp(user, "move_folder", { folderId: f.salesFolder, name });
      expect(r.isError, `MCP ${JSON.stringify(name)}`).toBe(true);
      expect(r.text).toContain("one path segment");
    }
    const { rows } = await pool.query("SELECT path, name, parent_id FROM folders WHERE id = $1", [f.salesFolder]);
    expect(rows[0]).toEqual({ path: "Sales", name: "Sales", parent_id: null });
    const { rows: notes } = await pool.query("SELECT rel_path FROM notes WHERE id = $1", [f.salesNote]);
    expect(notes[0].rel_path).toBe("Sales/Pipeline.md");
    // Control: a plain rename still works.
    const ok = await mcp(user, "move_folder", { folderId: f.salesFolder, name: "Sales 2" });
    expect(ok.isError, ok.text).toBe(false);
  });

  it("deleting the managed folder it read does not lift the taint", async () => {
    const f = await base();
    await manageHr(f);
    const bot = await hrBot(f);
    expect((await mcp(bot.token, "read_note", { docId: f.hrNote })).isError).toBe(false);
    const del = await mcp(bot.token, "delete_folder", { folderId: f.hrFolder, recursive: true });
    expect(del.isError, del.text).toBe(false);
    const { rows } = await pool.query("SELECT 1 FROM managed_folders WHERE folder_id = $1", [f.hrFolder]);
    expect(rows).toHaveLength(0);
    const w = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "Sales/x.md" });
    expect(w.isError).toBe(true);
    expect(w.data).toEqual(bare("managed_taint"));
  });

  it("an approved token that adopts an existing managed folder is tainted by it", async () => {
    const f = await base();
    await manageHr(f);
    const deals = await seedFolder(f.vault, f.salesFolder, "Deals", "Sales/Deals");
    expect((await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${deals}`, {})).status).toBe(200);
    const bot = await hrBot(f);
    const adopted = await mcp(bot.token, "create_folder", { vaultId: f.vault, name: "deals", path: "Sales/deals" });
    expect(adopted.isError, adopted.text).toBe(false);
    expect(adopted.data).toMatchObject({ folderId: deals, path: "Sales/Deals", adopted: true });
    const w = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "Sales/x.md" });
    expect(w.data).toEqual(bare("managed_taint"));
    // Control: a write inside the adopted space is still allowed.
    const inside = await mcp(bot.token, "create_note", { vaultId: f.vault, relPath: "Sales/Deals/y.md" });
    expect(inside.isError, inside.text).toBe(false);
  });
});
