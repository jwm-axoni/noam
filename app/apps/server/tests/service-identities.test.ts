import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createAgentToken } from "../src/mcp/tokens.js";
import { createAgentParticipant } from "../src/registry/participants.js";
import {
  listServiceReadableDocsInVault,
  servicePermission,
} from "../src/permissions/service-scope.js";
import type { LiveConnection } from "../src/sync/hocuspocus.js";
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
  seedVault,
} from "./helpers/seed.js";

/**
 * Service identities, egress rules on the HTTP surfaces, the audit table and
 * the activity view (S3c). The acceptance story is `managed-spaces-egress.test.ts`.
 */

let live: LiveConnection[] = [];
const rec = recordingAppDeps({ liveConnections: () => live });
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
async function mcpRaw(token: string, name: string, args: Record<string, unknown>) {
  return app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
}
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await mcpRaw(token, name, args);
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text as string,
  };
}

async function base() {
  const owner = await signUp("owner@example.com");
  const member = await signUp("member@example.com");
  const org = await seedOrg("Sample Co", "sample-co-svc");
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, member.userId, "member");
  const vault = await seedVault(org);
  await sealVault(org);
  const hr = await seedGroup(org, "HR", "department");
  const sales = await seedGroup(org, "Sales", "department");
  const hrFolder = await seedFolder(vault, null, "HR", "HR");
  const hrSub = await seedFolder(vault, hrFolder, "Reviews", "HR/Reviews");
  const salesFolder = await seedFolder(vault, null, "Sales", "Sales");
  const hrShare = await seedGroupShare(org, "folder", hrFolder, hr, "edit");
  await seedGroupShare(org, "folder", salesFolder, sales, "edit");
  const hrNote = await seedNote(vault, hrFolder, "HR/Policy.md");
  const reviewNote = await seedNote(vault, hrSub, "HR/Reviews/Q3.md");
  const salesNote = await seedNote(vault, salesFolder, "Sales/Pipeline.md");
  const rootNote = await seedNote(vault, null, "Root.md");
  for (const [id, text] of [
    [hrNote, "HR policy"],
    [reviewNote, "Q3 reviews"],
    [salesNote, "Pipeline"],
    [rootNote, "Root"],
  ]) {
    rec.docWriter.store.set(id, text);
  }
  return { owner, member, org, vault, hr, sales, hrFolder, hrSub, salesFolder, hrShare, hrNote, reviewNote, salesNote, rootNote };
}

async function identity(owner: TestUser, org: string, body: Record<string, unknown>, model = "approved-model") {
  const created = await req(owner, "POST", `/api/orgs/${org}/service-identities`, body);
  expect(created.status).toBe(201);
  const row = (await created.json()) as { id: string; participantId: string };
  const minted = await req(owner, "POST", `/api/orgs/${org}/service-identities/${row.id}/tokens`, { model });
  expect(minted.status).toBe(201);
  const t = (await minted.json()) as { token: string; id: string };
  return { ...row, token: t.token, tokenId: t.id };
}

describe("service identities", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
    live = [];
  });

  it("the point resolver and the readable set agree: group grants, folder scope, max cap, locks, item-Private", async () => {
    const f = await base();
    // A lock on HR/Reviews and an item-Private on the Sales folder.
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('lk', $1, 'folder', $2, 'org', $1, 'locked'), ('dn', $1, 'folder', $3, 'org', $1, 'denied')`,
      [f.org, f.hrSub, f.salesFolder],
    );
    const svc = await identity(f.owner, f.org, {
      name: "Mixed",
      maxPermission: "edit",
      groupId: f.sales, // dropped on Sales by the item-Private
      folderIds: [f.hrFolder], // a folder scope survives item-Private, like a per-user grant
    });
    const perms = Object.fromEntries(
      await Promise.all(
        [f.hrNote, f.reviewNote, f.salesNote, f.rootNote].map(async (d) => [d, await servicePermission(svc.id, d)]),
      ),
    );
    expect(perms).toEqual({
      [f.hrNote]: "edit",
      [f.reviewNote]: "view", // locked
      [f.salesNote]: "none", // group grant dropped by item-Private
      [f.rootNote]: "none",
    });
    const set = await listServiceReadableDocsInVault(svc.id, f.vault);
    expect([...set].sort()).toEqual(
      Object.entries(perms)
        .filter(([, p]) => p !== "none")
        .map(([d]) => d)
        .sort(),
    );
    // A group from ANOTHER org is refused at create; a deleted group grants nothing.
    const otherOrg = await seedOrg("Other", "other-svc");
    const foreign = await seedGroup(otherOrg, "X", "group");
    const bad = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities`, {
      name: "Bad",
      maxPermission: "view",
      groupId: foreign,
    });
    expect(bad.status).toBe(404);
    const viaHr = await identity(f.owner, f.org, { name: "HR only", maxPermission: "view", groupId: f.hr });
    expect(await servicePermission(viaHr.id, f.hrNote)).toBe("view"); // capped at max
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [f.hr]);
    expect(await servicePermission(viaHr.id, f.hrNote)).toBe("none");
    expect((await listServiceReadableDocsInVault(viaHr.id, f.vault)).size).toBe(0);
  });

  it("revocation during a run: department grant or scope narrows, the very next MCP call sees it", async () => {
    const f = await base();
    const svc = await identity(f.owner, f.org, { name: "HR Agent", maxPermission: "edit", groupId: f.hr });

    expect((await mcp(svc.token, "read_note", { docId: f.hrNote })).isError).toBe(false);
    expect((await mcp(svc.token, "append_note", { docId: f.hrNote, text: " +1" })).isError).toBe(false);
    expect((await mcp(svc.token, "read_note", { docId: f.salesNote })).isError).toBe(true);
    // Attributed to the identity's participant, never to a person.
    expect(rec.docWriter.writes.at(-1)!.actor).toEqual({ userId: null, participantId: svc.participantId });

    // The department's grant narrows edit → view.
    await pool.query("UPDATE shares SET permission = 'view' WHERE id = $1", [f.hrShare]);
    const w1 = await mcp(svc.token, "append_note", { docId: f.hrNote, text: " +2" });
    expect(w1.isError).toBe(true);
    expect(w1.text).toMatch(/read-only/);
    expect((await mcp(svc.token, "read_note", { docId: f.hrNote })).isError).toBe(false);

    // The department loses the grant entirely.
    await pool.query("DELETE FROM shares WHERE id = $1", [f.hrShare]);
    expect((await mcp(svc.token, "read_note", { docId: f.hrNote })).isError).toBe(true);
    const listed = await mcp(svc.token, "list_notes", { vaultId: f.vault });
    expect(listed.data.results).toEqual([]);

    // Restore, then narrow the SCOPE instead: max_permission view, then no group.
    await seedGroupShare(f.org, "folder", f.hrFolder, f.hr, "edit");
    expect((await mcp(svc.token, "append_note", { docId: f.hrNote, text: " +3" })).isError).toBe(false);
    expect((await req(f.owner, "PATCH", `/api/orgs/${f.org}/service-identities/${svc.id}`, { maxPermission: "view" })).status).toBe(200);
    expect((await mcp(svc.token, "append_note", { docId: f.hrNote, text: " +4" })).isError).toBe(true);
    expect((await mcp(svc.token, "read_note", { docId: f.hrNote })).isError).toBe(false);
    expect((await req(f.owner, "PATCH", `/api/orgs/${f.org}/service-identities/${svc.id}`, { groupId: null })).status).toBe(200);
    expect((await mcp(svc.token, "read_note", { docId: f.hrNote })).isError).toBe(true);

    // Revoking the token, then the identity, stops authentication outright.
    const t2 = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${svc.id}/tokens`, { model: "m" });
    const token2 = ((await t2.json()) as { token: string }).token;
    expect((await req(f.owner, "DELETE", `/api/orgs/${f.org}/service-identities/${svc.id}/tokens/${svc.tokenId}`)).status).toBe(200);
    expect((await mcpRaw(svc.token, "list_vaults", {})).status).toBe(401);
    expect((await mcpRaw(token2, "list_vaults", {})).status).toBe(200);
    expect((await req(f.owner, "DELETE", `/api/orgs/${f.org}/service-identities/${svc.id}`)).status).toBe(200);
    expect((await mcpRaw(token2, "list_vaults", {})).status).toBe(401);
    const { rows } = await pool.query("SELECT deactivated_at FROM participants WHERE id = $1", [svc.participantId]);
    expect(rows[0].deactivated_at).not.toBeNull();
  });

  it("owner/admin only: a member gets 403 on every S3c admin route", async () => {
    const f = await base();
    for (const [method, path] of [
      ["GET", `/api/orgs/${f.org}/service-identities`],
      ["POST", `/api/orgs/${f.org}/service-identities`],
      ["PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`],
      ["GET", `/api/orgs/${f.org}/managed-folders`],
      ["PUT", `/api/orgs/${f.org}/egress-allowlist`],
      ["GET", `/api/orgs/${f.org}/egress-audit`],
      ["GET", `/api/orgs/${f.org}/activity`],
    ]) {
      const res = await req(f.member, method, path, method === "GET" ? undefined : {});
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });
});

describe("egress rules on the other exits", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
    live = [];
  });

  it("HTTP moves: a member cannot take a note or a folder out of a managed space; an admin can, audited", async () => {
    const f = await base();
    await seedGroupMember(f.hr, f.member.userId);
    await seedGroupShare(f.org, "folder", f.salesFolder, f.hr, "edit"); // member may write Sales too
    await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrSub}`, {});

    // Within the space (HR/Reviews → HR/Reviews) is fine; out to HR or Sales is not.
    const out = await req(f.member, "PATCH", `/api/notes/${f.reviewNote}`, { relPath: "Sales/Q3.md" });
    expect(out.status).toBe(403);
    expect(await out.json()).toEqual({ error: "egress_blocked", reason: "leaves_managed_space" });
    const up = await req(f.member, "PATCH", `/api/notes/${f.reviewNote}`, { relPath: "HR/Q3.md" });
    expect(up.status).toBe(403);
    const rename = await req(f.member, "PATCH", `/api/notes/${f.reviewNote}`, { relPath: "HR/Reviews/Q3 final.md" });
    expect(rename.status).toBe(200);
    // A folder that CONTAINS a managed one cannot be carried into Sales either.
    const folderMove = await req(f.member, "PATCH", `/api/folders/${f.hrFolder}`, { path: "Sales/HR", parentId: f.salesFolder });
    expect(folderMove.status).toBe(403);
    expect(await folderMove.json()).toEqual({ error: "egress_blocked", reason: "leaves_managed_space" });
    // Moving IN is not leaving.
    const into = await req(f.member, "PATCH", `/api/notes/${f.hrNote}`, { relPath: "HR/Reviews/Policy.md" });
    expect(into.status).toBe(200);

    // The owner (with a seat that can write both) may, and it is audited as allowed.
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('ov', $1, 'vault', $1, 'user', $2, 'edit')`,
      [f.org, f.owner.userId],
    );
    const adminMove = await req(f.owner, "PATCH", `/api/notes/${f.reviewNote}`, { relPath: "Sales/Q3.md" });
    expect(adminMove.status).toBe(200);
    const { rows } = await pool.query(
      `SELECT actor_id, outcome, reason FROM egress_audit WHERE org_id = $1 AND action = 'move' ORDER BY id`,
      [f.org],
    );
    expect(rows).toEqual([
      { actor_id: f.member.userId, outcome: "refused", reason: "leaves_managed_space" },
      { actor_id: f.member.userId, outcome: "refused", reason: "leaves_managed_space" },
      { actor_id: f.member.userId, outcome: "refused", reason: "leaves_managed_space" },
      { actor_id: f.owner.userId, outcome: "allowed", reason: null },
    ]);
  });

  it("shares: a team grant reaching managed content needs the owning department or an admin", async () => {
    const f = await base();
    // The member is HR's department steward, so they manage shares on HR content.
    await seedGroupMember(f.hr, f.member.userId);
    await pool.query(
      "INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3)",
      [f.hr, f.org, f.member.userId],
    );
    await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrSub}`, { ownerGroupId: f.hr });
    const share = (body: Record<string, unknown>, who = f.member) =>
      req(who, "POST", "/api/shares", { resourceType: "folder", resourceId: f.hrFolder, ...body });

    // Parent of the managed folder → the whole team: refused (the grant would inherit down).
    const toOrg = await share({ principalType: "org", permission: "view" });
    expect(toOrg.status).toBe(403);
    expect(await toOrg.json()).toEqual({ error: "egress_blocked", reason: "share_outside_department" });
    const toSales = await share({ principalType: "group", principalId: f.sales, permission: "view" });
    expect(toSales.status).toBe(403);
    // The owning department, a named person, a lock: fine.
    // (on the managed folder itself: HR's own row on HR/ is the admin's, not the steward's to change)
    expect((await share({ resourceId: f.hrSub, principalType: "group", principalId: f.hr, permission: "view" })).status).toBe(201);
    expect((await share({ principalType: "user", principalId: f.owner.userId, permission: "view" })).status).toBe(201);
    // An admin may share it out, audited as allowed.
    expect((await share({ principalType: "group", principalId: f.sales, permission: "view" }, f.owner)).status).toBe(201);
    const { rows } = await pool.query(
      `SELECT actor_id, destination, outcome, reason FROM egress_audit WHERE org_id = $1 AND action = 'share' ORDER BY id`,
      [f.org],
    );
    expect(rows).toEqual([
      { actor_id: f.member.userId, destination: `share:org:${f.org}`, outcome: "refused", reason: "share_outside_department" },
      { actor_id: f.member.userId, destination: `share:group:${f.sales}`, outcome: "refused", reason: "share_outside_department" },
      { actor_id: f.member.userId, destination: `share:group:${f.hr}`, outcome: "allowed", reason: null },
      { actor_id: f.owner.userId, destination: `share:group:${f.sales}`, outcome: "allowed", reason: null },
    ]);
  });

  it("a managed folder's own model list narrows the org allowlist; a tool declared by the token is checked too", async () => {
    const f = await base();
    await req(f.owner, "PUT", `/api/orgs/${f.org}/egress-allowlist`, { models: ["model-a", "model-b"], tools: ["tool-x"] });
    await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, { allowedModels: ["model-a"] });
    const svc = await identity(f.owner, f.org, { name: "HR Reader", maxPermission: "view", groupId: f.hr }, "model-b");
    const r = await mcp(svc.token, "read_note", { docId: f.hrNote });
    expect(r.data).toMatchObject({ error: "egress_blocked", reason: "model_not_approved" });
    const okTok = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${svc.id}/tokens`, {
      model: "model-a",
      tool: "tool-y",
    });
    const tok = ((await okTok.json()) as { token: string }).token;
    const r2 = await mcp(tok, "read_note", { docId: f.hrNote });
    expect(r2.data).toMatchObject({ error: "egress_blocked", reason: "tool_not_approved" });
    const okTok2 = await req(f.owner, "POST", `/api/orgs/${f.org}/service-identities/${svc.id}/tokens`, {
      model: "model-a",
      tool: "tool-x",
    });
    const tok2 = ((await okTok2.json()) as { token: string }).token;
    expect((await mcp(tok2, "read_note", { docId: f.hrNote })).isError).toBe(false);
    // An empty org allowlist approves nothing.
    await req(f.owner, "PUT", `/api/orgs/${f.org}/egress-allowlist`, { models: [], tools: [] });
    expect((await mcp(tok2, "read_note", { docId: f.hrNote })).data).toMatchObject({ reason: "model_not_approved" });
  });

  it("an agent token (mcp_) is audited on managed reads, tainted like a service, and never gets the admin move override", async () => {
    const f = await base();
    await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, {});
    // The owner can reach everything through a personal vault grant.
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('ov', $1, 'vault', $1, 'user', $2, 'edit')`,
      [f.org, f.owner.userId],
    );
    const agent = await createAgentParticipant({ organizationId: f.org, displayName: "Bot", harness: "custom", createdBy: f.owner.userId });
    const { token } = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.owner.userId,
      participantId: agent.id,
      name: "bot",
      scopes: [{ resourceType: "vault", resourceId: f.org, permission: "edit" }],
    });
    expect((await mcp(token, "read_note", { docId: f.hrNote })).isError).toBe(false);
    const moved = await mcp(token, "move_note", { docId: f.hrNote, relPath: "Sales/Policy.md" });
    expect(moved.data).toMatchObject({ error: "egress_blocked", reason: "leaves_managed_space" });
    const copied = await mcp(token, "update_note", { docId: f.salesNote, content: "HR policy" });
    expect(copied.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    // The run window ends: the taint is forgotten and the write goes through.
    await pool.query("UPDATE egress_taint SET last_at = now() - interval '31 minutes'");
    expect((await mcp(token, "update_note", { docId: f.salesNote, content: "Pipeline v2" })).isError).toBe(false);
    const { rows } = await pool.query(
      `SELECT actor_kind, destination, outcome FROM egress_audit WHERE org_id = $1 AND action = 'read'`,
      [f.org],
    );
    expect(rows).toEqual([{ actor_kind: "agent_token", destination: "tool:mcp-client", outcome: "allowed" }]);
  });

  it("the egress audit is append-only", async () => {
    const f = await base();
    const link = await (async () => {
      await req(f.owner, "PUT", `/api/orgs/${f.org}/managed-folders/${f.hrFolder}`, {});
      await seedGroupMember(f.hr, f.owner.userId);
      return req(f.owner, "POST", `/api/notes/${f.hrNote}/public-link`);
    })();
    expect(link.status).toBe(403);
    await expect(pool.query("UPDATE egress_audit SET outcome = 'allowed'")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM egress_audit")).rejects.toThrow(/append-only/);
    const res = await req(f.owner, "GET", `/api/orgs/${f.org}/egress-audit`);
    const body = (await res.json()) as { entries: Array<{ reason: string }> };
    expect(body.entries.map((e) => e.reason)).toEqual(["managed_space_no_public_link"]);
  });
});

describe("activity: sessions vs collaborators vs agent runs", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
    live = [];
  });

  it("returns three separate lists with separate counts", async () => {
    const f = await base();
    const outsider = await signUp("outsider@example.com"); // signed in, not a member
    const otherVault = await seedVault(await seedOrg("Other", "other-act"));
    live = [
      { vaultId: f.vault, docId: f.hrNote, userId: f.member.userId, participantId: null, readOnly: false },
      { vaultId: f.vault, docId: f.hrNote, userId: f.owner.userId, participantId: null, readOnly: true },
      { vaultId: f.vault, docId: f.salesNote, userId: f.member.userId, participantId: null, readOnly: false },
      { vaultId: otherVault, docId: "x", userId: outsider.userId, participantId: null, readOnly: false },
    ];
    const svc = await identity(f.owner, f.org, { name: "HR Agent", maxPermission: "view", groupId: f.hr });
    await mcp(svc.token, "read_note", { docId: f.hrNote });
    await mcp(svc.token, "list_notes", { vaultId: f.vault });

    const res = await req(f.owner, "GET", `/api/orgs/${f.org}/activity`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.signedInSessions.map((s: any) => s.userId).sort()).toEqual([f.owner.userId, f.member.userId].sort());
    expect(body.liveCollaborators).toHaveLength(2);
    expect(body.liveCollaborators.find((d: any) => d.docId === f.hrNote).connections).toHaveLength(2);
    expect(body.activeAgentRuns).toEqual([
      expect.objectContaining({
        kind: "service",
        serviceIdentityId: svc.id,
        participantName: "HR Agent",
        lastTool: "list_notes",
        calls: 2,
        userId: null,
      }),
    ]);
    expect(body.counts).toEqual({
      signedInUsers: 2,
      signedInSessions: 2,
      liveDocs: 2,
      liveSockets: 3,
      activeAgentRuns: 1,
    });
  });
});
