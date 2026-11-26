import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { sweepOrg } from "../src/governance/sweep.js";
import { canEditFolder } from "../src/permissions/http-gates.js";
import { buildAccessContext, effectivePermission, publishedReadPermission, resolveAccessForUser } from "../src/permissions/resolver.js";
import { recordingAppDeps } from "./helpers/app.js";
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
 * Knowledge base settings (migration 047): the four plain settings with their
 * defaults, Advanced (overdue handling, rules per page type, single pages),
 * how they reach the sweep, the draft-writers edit cap and AI reads, and the
 * HTTP + MCP surfaces that read and change them.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);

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
    text: body.result?.content?.[0]?.text as string | undefined,
  };
}

/** A Shared company with a "Deal desk" department whose knowledge base is a folder in its space. */
async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@kb.test`);
  const admin = await signUp(`admin-${randomUUID()}@kb.test`);
  const lead = await signUp(`lead-${randomUUID()}@kb.test`);
  const teammate = await signUp(`mate-${randomUUID()}@kb.test`);
  const outsider = await signUp(`out-${randomUUID()}@kb.test`);
  const stranger = await signUp(`stranger-${randomUUID()}@kb.test`);
  const org = await seedOrg("Demo Co", `kb-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  for (const u of [lead, teammate, outsider]) await seedMember(org, u.userId, "member");
  await seedVaultGrant(org, "edit"); // everyone at the company can edit by default
  const vault = await seedVault(org);
  const team = await seedGroup(org, "Deal desk", "department");
  await seedGroupMember(team, lead.userId);
  await seedGroupMember(team, teammate.userId);
  await pool.query(
    "INSERT INTO group_stewards (group_id, org_id, kind, user_id) VALUES ($1, $2, 'department', $3)",
    [team, org, lead.userId],
  );
  const space = await seedFolder(vault, null, "Deal desk", "Deal desk");
  await seedGroupShare(org, "folder", space, team, "edit");
  const kb = await seedFolder(vault, space, "Knowledge base", "Deal desk/Knowledge base");
  await pool.query(
    "INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id) VALUES ($1, $2, $3, $4)",
    [kb, org, vault, team],
  );
  const page = await seedNote(vault, kb, "Deal desk/Knowledge base/Pricing.md");
  const outside = await seedNote(vault, space, "Deal desk/Notes.md");
  return { owner, admin, lead, teammate, outsider, stranger, org, vault, team, space, kb, page, outside };
}

async function fresh(docId: string) {
  const { rows } = await pool.query("SELECT * FROM note_freshness WHERE doc_id = $1", [docId]);
  return rows[0] as any;
}

async function setType(docId: string, type: string) {
  // The sweep reads a note's type from its indexed head.
  await pool.query(
    `INSERT INTO note_index (doc_id, vault_id, title, content)
     SELECT id, vault_id, title, $2 FROM notes WHERE id = $1
     ON CONFLICT (doc_id) DO UPDATE SET content = EXCLUDED.content`,
    [docId, `---\ntype: ${type}\n---\n# Page\n`],
  );
}

describe("knowledge base settings", () => {
  beforeEach(async () => {
    await resetDb();
    rec.disconnected.length = 0;
  });
  afterAll(async () => {
    await pool.end();
  });

  it("a knowledge base with no settings row follows the defaults", async () => {
    const f = await fixture();
    const res = await req(f.admin, "GET", `/knowledge-bases/${f.kb}/settings`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.settings).toEqual({
      reviewers: null,
      readScope: "company",
      draftWriters: "team",
      recheckDays: 180,
      reviewersRequired: 1,
      overdueMode: "label",
      typeRules: [],
    });
    expect(res.body.space).toMatchObject({ kind: "team", name: "Deal desk", groupId: f.team, memberCount: 2 });
    expect(res.body.companyName).toBe("Demo Co");
    expect(res.body.defaultReviewers).toMatchObject({ kind: "leads", teamName: "Deal desk" });
    expect(res.body.defaultReviewers.people.map((p: any) => p.id)).toEqual([f.lead.userId]);
    expect(res.body.directory.groups.map((g: any) => g.name)).toEqual(["Deal desk"]);
    expect(res.body.pageRules).toEqual({ count: 0, pages: [] });
    expect(res.body.manage).toBe("admin");
  });

  it("owners, admins and the team's leads manage it; nobody else sees it", async () => {
    const f = await fixture();
    expect((await req(f.owner, "GET", `/knowledge-bases/${f.kb}/settings`)).status).toBe(200);
    const asLead = await req(f.lead, "GET", `/knowledge-bases/${f.kb}/settings`);
    expect(asLead.status).toBe(200);
    expect(asLead.body.manage).toBe("lead");
    expect((await req(f.teammate, "GET", `/knowledge-bases/${f.kb}/settings`)).status).toBe(403);
    expect((await req(f.teammate, "PUT", `/knowledge-bases/${f.kb}/settings`, {})).status).toBe(403);
    expect((await req(f.stranger, "GET", `/knowledge-bases/${f.kb}/settings`)).status).toBe(404);
    expect((await req(f.admin, "GET", `/knowledge-bases/${f.space}/settings`)).status).toBe(404);
    expect((await req(null, "GET", `/knowledge-bases/${f.kb}/settings`)).status).toBe(401);
    // The workspace's list says who may open Space settings (the space menu's item).
    const listed = async (u: TestUser) =>
      ((await req(u, "GET", `/orgs/${f.org}/knowledge-bases`)).body.knowledgeBases as { folderId: string; canManage: boolean }[]).find(
        (k) => k.folderId === f.kb,
      )?.canManage;
    expect(await listed(f.lead)).toBe(true);
    expect(await listed(f.admin)).toBe(true);
    expect(await listed(f.teammate)).toBe(false);
  });

  it("refuses bad settings with a 400 and writes nothing", async () => {
    const f = await fixture();
    const bad = [
      { recheckDays: 0 },
      { recheckDays: 4000 },
      { recheckDays: 1.5 },
      { draftWriters: "anyone" },
      { overdueMode: "delete" },
      { reviewersRequired: 3 },
      { readScope: "team" },
      { reviewers: [] },
      { reviewers: [{ kind: "user", id: "nobody" }] },
      { reviewers: [{ kind: "group", id: "nogroup" }] },
      { typeRules: [{ type: "Policy" }, { type: "policy" }] },
      { typeRules: [{ type: "" }] },
      { typeRules: [{ type: "x", recheckDays: 0 }] },
    ];
    for (const b of bad) {
      const res = await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, b);
      expect(res.status, JSON.stringify(b)).toBe(400);
    }
    const { rows } = await pool.query("SELECT 1 FROM knowledge_base_settings WHERE folder_id = $1", [f.kb]);
    expect(rows).toHaveLength(0);
  });

  it("the sweep applies the knowledge base's rule, even in a workspace with no review policy", async () => {
    const f = await fixture();
    await sweepOrg(f.org);
    const { rows: pol } = await pool.query("SELECT ai_stale_mode, review_interval_days FROM governance_policies WHERE org_id = $1", [f.org]);
    expect(pol).toEqual([{ ai_stale_mode: "normal", review_interval_days: null }]);
    const p = await fresh(f.page);
    expect(p).toMatchObject({ rule_source: "knowledge_base", mode: "approval", review_interval_days: 180, reviewer_kind: "verifiers" });
    expect(p.verifiers).toEqual([{ kind: "user", id: f.lead.userId }]);
    // A page outside the knowledge base keeps no rule.
    expect(await fresh(f.outside)).toMatchObject({ rule_source: "vault", mode: null, state: "fresh", reasons: [] });

    const other = await seedGroup(f.org, "Pricing reviewers");
    await seedGroupMember(other, f.outsider.userId);
    const put = await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, {
      reviewers: [{ kind: "group", id: other }],
      recheckDays: 90,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.sweep.evaluated).toBeGreaterThan(0);
    expect(await fresh(f.page)).toMatchObject({ review_interval_days: 90, verifiers: [{ kind: "group", id: other }] });
  });

  it("a team with no leads falls back to owners and admins", async () => {
    const f = await fixture();
    await pool.query("DELETE FROM group_stewards WHERE group_id = $1", [f.team]);
    await sweepOrg(f.org);
    expect(await fresh(f.page)).toMatchObject({ reviewer_kind: "admins", verifiers: [] });
    expect((await req(f.admin, "GET", `/knowledge-bases/${f.kb}/settings`)).body.defaultReviewers).toEqual({ kind: "admins" });
  });

  it("rules for a kind of page win over the knowledge base and the workspace's type rules", async () => {
    const f = await fixture();
    const policyDoc = await seedNote(f.vault, f.kb, "Deal desk/Knowledge base/Discounts.md");
    const template = await seedNote(f.vault, f.kb, "Deal desk/Knowledge base/Quote template.md");
    const elsewhere = await seedNote(f.vault, f.space, "Deal desk/Policy outside.md");
    await setType(policyDoc, "Policy");
    await setType(template, "template");
    await setType(elsewhere, "policy");
    // A workspace-wide policy rule (Governance › By note type).
    await pool.query(
      "INSERT INTO governance_type_rules (org_id, type_value, mode, review_interval_days) VALUES ($1, 'policy', 'recurring', 365)",
      [f.org],
    );
    const put = await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, {
      typeRules: [
        { type: "Policy", recheckDays: 90, reviewersRequired: 2 },
        { type: "template", recheckDays: null },
      ],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.settings.typeRules).toEqual([
      { type: "policy", recheckDays: 90, reviewersRequired: 2 },
      { type: "template", recheckDays: null, reviewersRequired: null },
    ]);
    expect(await fresh(policyDoc)).toMatchObject({
      rule_source: "knowledge_base_type",
      mode: "approval",
      review_interval_days: 90,
      verifiers: [{ kind: "user", id: f.lead.userId }],
    });
    expect(await fresh(template)).toMatchObject({ rule_source: "knowledge_base_type", review_interval_days: null, review_due_at: null });
    // Outside the knowledge base the workspace's rule still applies.
    expect(await fresh(elsewhere)).toMatchObject({ rule_source: "type", mode: "recurring", review_interval_days: 365 });
  });

  it("a closer folder rule inside the knowledge base still wins; a page rule beats everything", async () => {
    const f = await fixture();
    const sub = await seedFolder(f.vault, f.kb, "Archive", "Deal desk/Knowledge base/Archive");
    const old = await seedNote(f.vault, sub, "Deal desk/Knowledge base/Archive/Old.md");
    await pool.query("INSERT INTO governance_folder_rules (folder_id, org_id, review_interval_days) VALUES ($1, $2, NULL)", [sub, f.org]);
    // A rule on the knowledge base's own folder loses the tie.
    await pool.query("INSERT INTO governance_folder_rules (folder_id, org_id, review_interval_days) VALUES ($1, $2, 30)", [f.kb, f.org]);
    await pool.query(
      "INSERT INTO page_verification (doc_id, org_id, mode, review_interval_days) VALUES ($1, $2, 'recurring', 7)",
      [f.page, f.org],
    );
    await sweepOrg(f.org);
    expect(await fresh(old)).toMatchObject({ rule_source: "folder", mode: "off" });
    const p = await fresh(f.page);
    expect(p).toMatchObject({ rule_source: "page", review_interval_days: 7 });
    // The page rule names nobody, so the knowledge base's reviewers apply.
    expect(p.verifiers).toEqual([{ kind: "user", id: f.lead.userId }]);
    const other = await seedNote(f.vault, f.kb, "Deal desk/Knowledge base/Other.md");
    await sweepOrg(f.org);
    expect(await fresh(other)).toMatchObject({ rule_source: "knowledge_base", review_interval_days: 180 });
    // Single-page rules are counted for the settings page.
    const got = await req(f.lead, "GET", `/knowledge-bases/${f.kb}/settings`);
    expect(got.body.pageRules).toEqual({ count: 1, pages: [{ docId: f.page, relPath: "Deal desk/Knowledge base/Pricing.md" }] });
  });

  it("who can write drafts caps edit, never for owners, admins or reviewers", async () => {
    const f = await fixture();
    // The grants with the cap applied (`publishedReadPermission`; the live
    // page additionally needs draft-writer access, `knowledge/base.ts`).
    const perm = (u: TestUser, doc = f.page) => publishedReadPermission(u.userId, doc);
    const live = (u: TestUser) => effectivePermission(u.userId, f.page);
    // Default: everyone on the team. Someone else at the company keeps reading.
    expect(await perm(f.teammate)).toBe("edit");
    expect(await live(f.teammate)).toBe("edit");
    expect(await live(f.outsider)).toBe("none"); // a reader: the published version only
    expect(await perm(f.outsider)).toBe("view");
    expect(await perm(f.outsider, f.outside)).toBe("edit"); // outside the knowledge base, untouched
    expect(await perm(f.admin)).toBe("edit");
    expect(await canEditFolder(f.outsider.userId, f.kb)).toBe(false);
    expect(await canEditFolder(f.teammate.userId, f.kb)).toBe(true);
    const ctx = (await buildAccessContext("file", f.page))!;
    expect(await resolveAccessForUser(ctx, f.outsider.userId, "member")).toEqual({ permission: "view", capped: true });

    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { draftWriters: "reviewers" });
    expect(await perm(f.teammate)).toBe("view");
    // No longer a draft writer, so no longer on the live draft either.
    expect(await live(f.teammate)).toBe("none");
    expect(await perm(f.lead)).toBe("edit"); // the default reviewers are the team's leads
    expect(await live(f.lead)).toBe("edit");
    expect(await perm(f.owner)).toBe("edit");
    expect(await canEditFolder(f.teammate.userId, f.kb)).toBe(false);
    // Changing who may edit closes the knowledge base's live sockets.
    expect(rec.disconnected).toContainEqual({ vaultId: f.vault, docId: f.page });
    expect(rec.disconnected).not.toContainEqual({ vaultId: f.vault, docId: f.outside });

    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, {
      draftWriters: "reviewers",
      reviewers: [{ kind: "user", id: f.outsider.userId }],
    });
    expect(await perm(f.outsider)).toBe("edit");
    expect(await live(f.outsider)).toBe("edit");
    expect(await perm(f.lead)).toBe("view");

    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { draftWriters: "company" });
    expect(await perm(f.teammate)).toBe("edit");
    expect(await perm(f.lead)).toBe("edit");

    // The cap never grants: a page the team only views stays view-only.
    await pool.query("UPDATE shares SET permission = 'view' WHERE principal_type = 'org'");
    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { draftWriters: "team" });
    expect(await perm(f.outsider)).toBe("view");
  });

  it("re-saving the same writers and reviewers closes no sockets", async () => {
    const f = await fixture();
    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { recheckDays: 30 });
    expect(rec.disconnected).toEqual([]);
  });

  it("an overdue page is hidden from AI reads only when the knowledge base says so", async () => {
    const f = await fixture();
    await pool.query("UPDATE notes SET created_at = now() - interval '200 days' WHERE id = $1", [f.page]);
    await sweepOrg(f.org);
    expect((await fresh(f.page)).state).toBe("overdue");
    const token = (await createMcpToken({ userId: f.teammate.userId, organizationId: f.org }, "t")).token;
    const readable = await call(token, "read_note", { docId: f.page });
    expect(readable.isError, readable.text).toBe(false);
    expect(readable.data.freshness.state).toBe("overdue");

    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { overdueMode: "hide" });
    const hidden = await call(token, "read_note", { docId: f.page });
    expect(hidden.isError).toBe(true);
    expect(hidden.data.code).toBe("stale_hidden");
    // Pages that are not overdue, and pages outside, are untouched.
    expect((await call(token, "read_note", { docId: f.outside })).isError).toBe(false);
  });

  it("MCP: the same read and write, for the same people", async () => {
    const f = await fixture();
    const adminToken = (await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "a")).token;
    const leadToken = (await createMcpToken({ userId: f.lead.userId, organizationId: f.org }, "l")).token;
    const mateToken = (await createMcpToken({ userId: f.teammate.userId, organizationId: f.org }, "m")).token;

    const got = await call(leadToken, "get_knowledge_base_settings", { folderId: f.kb });
    expect(got.isError, got.text).toBe(false);
    expect(got.data.settings.recheckDays).toBe(180);
    expect(got.data.directory).toBeUndefined();
    const withDir = await call(leadToken, "get_knowledge_base_settings", { folderId: f.kb, includeDirectory: true });
    expect(withDir.data.directory.people.length).toBe(5);

    const denied = await call(mateToken, "get_knowledge_base_settings", { folderId: f.kb });
    expect(denied.isError).toBe(true);
    expect((await call(mateToken, "update_knowledge_base_settings", { folderId: f.kb, changes: { recheckDays: 30 } })).isError).toBe(true);
    expect((await call(adminToken, "get_knowledge_base_settings", { folderId: "nope" })).isError).toBe(true);

    // Only the named fields change.
    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { overdueMode: "hide", draftWriters: "company" });
    const upd = await call(adminToken, "update_knowledge_base_settings", {
      folderId: f.kb,
      changes: { recheckDays: 365, typeRules: [{ type: "policy", recheckDays: 90 }] },
    });
    expect(upd.isError, upd.text).toBe(false);
    expect(upd.data.settings).toMatchObject({
      recheckDays: 365,
      overdueMode: "hide",
      draftWriters: "company",
      typeRules: [{ type: "policy", recheckDays: 90, reviewersRequired: null }],
    });
    expect((await fresh(f.page)).review_interval_days).toBe(365);
    const { rows } = await pool.query("SELECT updated_by FROM knowledge_base_settings WHERE folder_id = $1", [f.kb]);
    expect(rows[0].updated_by).toBe(f.admin.userId);

    const unknown = await call(adminToken, "update_knowledge_base_settings", { folderId: f.kb, changes: { color: "red" } });
    expect(unknown.isError).toBe(true);
    const bad = await call(adminToken, "update_knowledge_base_settings", { folderId: f.kb, changes: { recheckDays: 0 } });
    expect(bad.isError).toBe(true);
  });

  it("deleting the knowledge base's folder deletes its settings", async () => {
    const f = await fixture();
    await req(f.admin, "PUT", `/knowledge-bases/${f.kb}/settings`, { typeRules: [{ type: "policy", recheckDays: 30 }] });
    await pool.query("DELETE FROM folders WHERE id = $1", [f.kb]);
    const a = await pool.query("SELECT 1 FROM knowledge_base_settings WHERE folder_id = $1", [f.kb]);
    const b = await pool.query("SELECT 1 FROM knowledge_base_type_rules WHERE folder_id = $1", [f.kb]);
    expect(a.rows.length + b.rows.length).toBe(0);
  });
});

