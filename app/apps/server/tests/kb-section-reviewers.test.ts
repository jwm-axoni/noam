import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { sweepOrg } from "../src/governance/sweep.js";
import { createStructureResweep } from "../src/governance/structure-resweep.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { writesKnowledgeBase } from "../src/knowledge/base.js";
import { canEditFolder } from "../src/permissions/http-gates.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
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
} from "./helpers/seed.js";

/**
 * Reviewers by section and "Also tell" (migration 061, the picked option A):
 * one GTM Ops knowledge base whose Deal Desk and Sales sections each send
 * their pages to their own reviewers, General falling back to the knowledge
 * base's, and an "Also tell" list that sees pages needing a check in the
 * Inbox without being able to approve them.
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
  return { isError: (body.result?.isError ?? false) as boolean, data: body.result?.structuredContent as any, text: body.result?.content?.[0]?.text as string | undefined };
}

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@sec.test`);
  const lead = await signUp(`lead-${randomUUID()}@sec.test`);
  const aisha = await signUp(`aisha-${randomUUID()}@sec.test`);
  const tomas = await signUp(`tomas-${randomUUID()}@sec.test`);
  const dana = await signUp(`dana-${randomUUID()}@sec.test`);
  const mate = await signUp(`mate-${randomUUID()}@sec.test`);
  const org = await seedOrg("Demo Co", `sec-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  for (const u of [lead, aisha, tomas, dana, mate]) await seedMember(org, u.userId, "member");
  const vault = await seedVault(org);
  const team = await seedGroup(org, "GTM Ops", "department");
  for (const u of [lead, aisha, tomas, dana, mate]) await seedGroupMember(team, u.userId);
  await pool.query("INSERT INTO group_stewards (group_id, org_id, kind, user_id) VALUES ($1, $2, 'department', $3)", [team, org, lead.userId]);
  const space = await seedFolder(vault, null, "GTM Ops", "GTM Ops");
  await seedGroupShare(org, "folder", space, team, "edit");
  const kb = await seedFolder(vault, space, "Knowledge base", "GTM Ops/Knowledge base");
  await pool.query("INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id) VALUES ($1, $2, $3, $4)", [kb, org, vault, team]);
  const dealDesk = await seedFolder(vault, kb, "Deal Desk", "GTM Ops/Knowledge base/Deal Desk");
  const quotes = await seedFolder(vault, dealDesk, "Quotes", "GTM Ops/Knowledge base/Deal Desk/Quotes");
  const sales = await seedFolder(vault, kb, "Sales", "GTM Ops/Knowledge base/Sales");
  const elsewhere = await seedFolder(vault, space, "Projects", "GTM Ops/Projects");
  const discount = await seedNote(vault, dealDesk, "GTM Ops/Knowledge base/Deal Desk/Discounts.md");
  const deep = await seedNote(vault, quotes, "GTM Ops/Knowledge base/Deal Desk/Quotes/Terms.md");
  const stages = await seedNote(vault, sales, "GTM Ops/Knowledge base/Sales/Stages.md");
  const charter = await seedNote(vault, kb, "GTM Ops/Knowledge base/Charter.md");
  return { owner, lead, aisha, tomas, dana, mate, org, vault, team, kb, dealDesk, sales, elsewhere, discount, deep, stages, charter };
}

type F = Awaited<ReturnType<typeof fixture>>;

async function verdict(docId: string) {
  const { rows } = await pool.query("SELECT reviewer_kind, verifiers, watchers FROM note_freshness WHERE doc_id = $1", [docId]);
  return rows[0] as any;
}

const settingsPath = (f: F) => `/knowledge-bases/${f.kb}/settings`;

async function put(f: F, user: TestUser, patch: Record<string, unknown>) {
  const cur = await req(user, "GET", settingsPath(f));
  return req(user, "PUT", settingsPath(f), { ...cur.body.settings, ...patch });
}

describe("knowledge base reviewers by section", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("lists every section with its page count, General last, and starts with none set", async () => {
    const f = await fixture();
    const res = await req(f.lead, "GET", settingsPath(f));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.sections).toEqual([
      { folderId: f.dealDesk, name: "Deal Desk", pages: 2, general: false },
      { folderId: f.sales, name: "Sales", pages: 1, general: false },
      { folderId: f.kb, name: "General", pages: 1, general: true },
    ]);
    expect(res.body.settings.sectionReviewers).toEqual([]);
    expect(res.body.settings.alsoNotify).toEqual([]);
  });

  it("a section's pages go to its own reviewers, deep pages too; others keep the knowledge base's", async () => {
    const f = await fixture();
    const res = await put(f, f.lead, {
      sectionReviewers: [
        { folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] },
        { folderId: f.sales, reviewers: [] }, // empty = use the knowledge base's
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.settings.sectionReviewers).toEqual([{ folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] }]);
    expect((await verdict(f.discount)).verifiers).toEqual([{ kind: "user", id: f.aisha.userId }]);
    expect((await verdict(f.deep)).verifiers).toEqual([{ kind: "user", id: f.aisha.userId }]);
    expect((await verdict(f.stages)).verifiers).toEqual([{ kind: "user", id: f.lead.userId }]);
    expect((await verdict(f.charter)).verifiers).toEqual([{ kind: "user", id: f.lead.userId }]);
    // General can have its own too: the knowledge base's own folder.
    await put(f, f.lead, { sectionReviewers: [{ folderId: f.kb, reviewers: [{ kind: "user", id: f.tomas.userId }] }] });
    expect((await verdict(f.charter)).verifiers).toEqual([{ kind: "user", id: f.tomas.userId }]);
    expect((await verdict(f.discount)).verifiers).toEqual([{ kind: "user", id: f.lead.userId }]);
  });

  it("the section's reviewer may approve; the Inbox says so", async () => {
    const f = await fixture();
    await put(f, f.lead, { sectionReviewers: [{ folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] }] });
    await pool.query(`INSERT INTO note_lifecycle (doc_id, org_id, state, revision) VALUES ($1, $2, 'in_review', 'r1')`, [f.discount, f.org]);
    await sweepOrg(f.org);
    const feed = await req(f.aisha, "GET", `/orgs/${f.org}/needs-review`);
    expect(feed.status).toBe(200);
    const item = feed.body.items.find((i: any) => i.docId === f.discount);
    expect(item).toMatchObject({ canApprove: true });
    // Tomás reviews nothing here and is told nothing.
    const other = await req(f.tomas, "GET", `/orgs/${f.org}/needs-review`);
    expect(other.body.items.map((i: any) => i.docId)).not.toContain(f.discount);
  });

  it("Also tell: shows pages needing a check in the Inbox, never as an approver", async () => {
    const f = await fixture();
    const res = await put(f, f.lead, { alsoNotify: [{ kind: "user", id: f.dana.userId }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await pool.query(`INSERT INTO note_lifecycle (doc_id, org_id, state, revision) VALUES ($1, $2, 'in_review', 'r1')`, [f.stages, f.org]);
    await sweepOrg(f.org);
    expect((await verdict(f.stages)).watchers).toEqual([{ kind: "user", id: f.dana.userId }]);
    const feed = await req(f.dana, "GET", `/orgs/${f.org}/needs-review`);
    const item = feed.body.items.find((i: any) => i.docId === f.stages);
    expect(item).toMatchObject({ canApprove: false });
    const mate = await req(f.mate, "GET", `/orgs/${f.org}/needs-review`);
    expect(mate.body.items.map((i: any) => i.docId)).not.toContain(f.stages);
  });

  it("a save that leaves the new lists out keeps them (an older client)", async () => {
    const f = await fixture();
    await put(f, f.lead, {
      sectionReviewers: [{ folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] }],
      alsoNotify: [{ kind: "user", id: f.dana.userId }],
    });
    const cur = await req(f.lead, "GET", settingsPath(f));
    const { sectionReviewers: _s, alsoNotify: _a, ...old } = cur.body.settings;
    const res = await req(f.lead, "PUT", settingsPath(f), { ...old, recheckDays: 90 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.settings.recheckDays).toBe(90);
    expect(res.body.settings.sectionReviewers).toHaveLength(1);
    expect(res.body.settings.alsoNotify).toEqual([{ kind: "user", id: f.dana.userId }]);
  });

  it("refuses a folder that isn't a section and a person outside the workspace", async () => {
    const f = await fixture();
    const notSection = await put(f, f.lead, { sectionReviewers: [{ folderId: f.elsewhere, reviewers: [{ kind: "user", id: f.aisha.userId }] }] });
    expect(notSection.status).toBe(400);
    expect(notSection.body.code).toBe("unknown_section");
    const notMember = await put(f, f.lead, { alsoNotify: [{ kind: "user", id: "nobody" }] });
    expect(notMember.status).toBe(400);
    expect(notMember.body.code).toBe("unknown_reviewer");
    const twice = await put(f, f.lead, {
      sectionReviewers: [
        { folderId: f.sales, reviewers: [{ kind: "user", id: f.aisha.userId }] },
        { folderId: f.sales, reviewers: [{ kind: "user", id: f.tomas.userId }] },
      ],
    });
    expect(twice.body.code).toBe("duplicate_section");
  });

  it("a deleted section or a reviewer who left drops out quietly on the next save", async () => {
    const f = await fixture();
    await put(f, f.lead, {
      sectionReviewers: [
        { folderId: f.sales, reviewers: [{ kind: "user", id: f.tomas.userId }] },
        { folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] },
      ],
    });
    await pool.query(`DELETE FROM member WHERE "userId" = $1`, [f.tomas.userId]);
    const res = await put(f, f.lead, { recheckDays: 30 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.settings.sectionReviewers).toEqual([{ folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] }]);
  });

  it("with drafts written by reviewers only, a section's reviewer may edit their section and no other", async () => {
    const f = await fixture();
    await put(f, f.lead, {
      draftWriters: "reviewers",
      sectionReviewers: [{ folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] }],
    });
    expect(await effectivePermission(f.aisha.userId, f.discount)).toBe("edit");
    // Outside her section she reads the published version only, and Stages was never published.
    expect(await effectivePermission(f.aisha.userId, f.stages)).toBe("none");
    // The knowledge base's reviewer (the lead) still edits Sales, and the deep Deal Desk page belongs to Aisha.
    expect(await effectivePermission(f.lead.userId, f.stages)).toBe("edit");
    expect(await effectivePermission(f.aisha.userId, f.deep)).toBe("edit");
    expect(await effectivePermission(f.mate.userId, f.discount)).toBe("none");
  });

  it("MCP: sets sections and Also tell, merging over what is stored", async () => {
    const f = await fixture();
    const token = (await createMcpToken({ userId: f.lead.userId, organizationId: f.org }, "l")).token;
    const r1 = await call(token, "update_knowledge_base_settings", {
      folderId: f.kb,
      changes: { sectionReviewers: [{ folderId: f.sales, reviewers: [{ kind: "user", id: f.tomas.userId }] }] },
    });
    expect(r1.isError, r1.text).toBe(false);
    const r2 = await call(token, "update_knowledge_base_settings", {
      folderId: f.kb,
      changes: { alsoNotify: [{ kind: "group", id: f.team }] },
    });
    expect(r2.isError, r2.text).toBe(false);
    expect(r2.data.settings.sectionReviewers).toEqual([{ folderId: f.sales, reviewers: [{ kind: "user", id: f.tomas.userId }] }]);
    expect(r2.data.settings.alsoNotify).toEqual([{ kind: "group", id: f.team }]);
    const got = await call(token, "get_knowledge_base_settings", { folderId: f.kb });
    expect(got.data.sections.map((s: any) => s.name)).toEqual(["Deal Desk", "Sales", "General"]);
  });

  it("General's reviewers edit General's pages but get no drafts of the other sections", async () => {
    const f = await fixture();
    await put(f, f.lead, {
      draftWriters: "reviewers",
      sectionReviewers: [{ folderId: f.kb, reviewers: [{ kind: "user", id: f.dana.userId }] }],
    });
    expect(await effectivePermission(f.dana.userId, f.charter)).toBe("edit");
    expect(await writesKnowledgeBase(f.dana.userId, { folderId: f.kb, orgId: f.org, vaultId: f.vault, groupId: f.team } as any)).toBe(false);
    expect(await effectivePermission(f.dana.userId, f.stages)).toBe("none");
    // The knowledge base's own reviewer (the lead) still writes drafts everywhere, General included.
    const kbRow = { folderId: f.kb, orgId: f.org, vaultId: f.vault, groupId: f.team } as any;
    expect(await writesKnowledgeBase(f.lead.userId, kbRow)).toBe(true);
    expect(await canEditFolder(f.lead.userId, f.kb)).toBe(true);
    expect(await effectivePermission(f.lead.userId, f.charter)).toBe("edit");
    expect(await effectivePermission(f.lead.userId, f.stages)).toBe("edit");
  });

  it("a section's reviewers outrank a workspace type rule's named verifiers", async () => {
    const f = await fixture();
    await pool.query(
      `INSERT INTO note_index (doc_id, vault_id, title, content)
       SELECT id, vault_id, title, $2 FROM notes WHERE id = $1
       ON CONFLICT (doc_id) DO UPDATE SET content = EXCLUDED.content`,
      [f.discount, "---\ntype: policy\n---\n# Discounts\n"],
    );
    await pool.query(
      `INSERT INTO governance_type_rules (org_id, type_value, mode, review_interval_days, verifiers)
       VALUES ($1, 'policy', 'recurring', 365, $2)`,
      [f.org, JSON.stringify([{ kind: "user", id: f.mate.userId }])],
    );
    await put(f, f.lead, { sectionReviewers: [{ folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] }] });
    expect((await verdict(f.discount)).verifiers).toEqual([{ kind: "user", id: f.aisha.userId }]);
  });

  it("never names a section the caller cannot see", async () => {
    const f = await fixture();
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'folder', $3, 'user', $4, 'denied')`,
      [randomUUID(), f.org, f.sales, f.lead.userId],
    );
    const res = await req(f.lead, "GET", settingsPath(f));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.sections.map((s: any) => s.name)).toEqual(["Deal Desk", "General"]);
  });

  it("a page created or moved in a section gets its reviewers on the next structural change, not the next hour", async () => {
    const f = await fixture();
    await put(f, f.lead, {
      draftWriters: "reviewers",
      sectionReviewers: [
        { folderId: f.sales, reviewers: [{ kind: "user", id: f.tomas.userId }] },
        { folderId: f.dealDesk, reviewers: [{ kind: "user", id: f.aisha.userId }] },
      ],
    });
    const fresh = await seedNote(f.vault, f.sales, "GTM Ops/Knowledge base/Sales/Playbook.md");
    await pool.query("UPDATE notes SET folder_id = $2, rel_path = $3 WHERE id = $1", [
      f.discount,
      f.sales,
      "GTM Ops/Knowledge base/Sales/Discounts.md",
    ]);
    const resweep = createStructureResweep({ delayMs: 5 });
    resweep.touch(f.vault);
    await new Promise((r) => setTimeout(r, 300));
    await resweep.close();
    expect((await verdict(fresh)).verifiers).toEqual([{ kind: "user", id: f.tomas.userId }]);
    expect((await verdict(f.discount)).verifiers).toEqual([{ kind: "user", id: f.tomas.userId }]);
    expect(await effectivePermission(f.tomas.userId, fresh)).toBe("edit");
    expect(await effectivePermission(f.aisha.userId, f.discount)).toBe("none");
  });

  it("a section's reviewers read its drafts from where the page is now, before any sweep and past a page's own verifiers", async () => {
    const f = await fixture();
    await put(f, f.lead, {
      draftWriters: "reviewers",
      sectionReviewers: [
        { folderId: f.sales, reviewers: [{ kind: "user", id: f.tomas.userId }] },
        { folderId: f.kb, reviewers: [{ kind: "user", id: f.dana.userId }] },
      ],
    });
    // No sweep after any of this: the page's folder chain decides, not the verdict.
    const fresh = await seedNote(f.vault, f.sales, "GTM Ops/Knowledge base/Sales/Playbook.md");
    await pool.query("UPDATE notes SET folder_id = $2, rel_path = $3 WHERE id = $1", [
      f.discount,
      f.sales,
      "GTM Ops/Knowledge base/Sales/Discounts.md",
    ]);
    // A page rule naming someone else does not hide Stages from its section's reviewer.
    await pool.query(
      `INSERT INTO page_verification (doc_id, org_id, mode, verifiers) VALUES ($1, $2, 'approval', $3::jsonb)`,
      [f.stages, f.org, JSON.stringify([{ kind: "user", id: f.mate.userId }])],
    );
    await sweepOrg(f.org);
    const generalPage = await seedNote(f.vault, f.kb, "GTM Ops/Knowledge base/Welcome.md");
    for (const doc of [fresh, f.discount, f.stages]) expect(await effectivePermission(f.tomas.userId, doc)).toBe("edit");
    expect(await effectivePermission(f.dana.userId, generalPage)).toBe("edit");
    expect(await effectivePermission(f.dana.userId, fresh)).toBe("none");
    const tomasSet = await listReadableDocsInVault(f.tomas.userId, f.vault);
    for (const doc of [fresh, f.discount, f.stages]) expect(tomasSet.has(doc)).toBe(true);
    expect(tomasSet.has(f.charter)).toBe(false);
    const danaSet = await listReadableDocsInVault(f.dana.userId, f.vault);
    expect(danaSet.has(generalPage)).toBe(true);
    expect(danaSet.has(fresh)).toBe(false);
    // The page rule's own verifier still reads it too.
    expect(await effectivePermission(f.mate.userId, f.stages)).not.toBe("none");
  });

  it("the structure resweep waits, runs once per burst, and once more for a change made during a run", async () => {
    let runs = 0;
    let release: () => void = () => {};
    const resweep = createStructureResweep({
      delayMs: 5,
      orgToSweep: async (v) => (v === "none" ? null : "org-1"),
      sweep: () => {
        runs++;
        return new Promise<void>((r) => (release = r));
      },
    });
    resweep.touch("v1");
    resweep.touch("v2");
    resweep.touch("none");
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(1);
    resweep.touch("v1"); // during the run
    release();
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(2);
    release();
    await resweep.close();
  });
});
