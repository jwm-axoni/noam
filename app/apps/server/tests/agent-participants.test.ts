import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createAgentToken, createMcpToken, verifyMcpToken } from "../src/mcp/tokens.js";
import type { McpAuth } from "../src/mcp/tokens.js";
import { mcpDocPermission, mcpReadableDocsInVault } from "../src/permissions/mcp-access.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import {
  listServiceReadableDocsInVault,
  servicePermission,
} from "../src/permissions/service-scope.js";
import { createAgentPresence } from "../src/sync/agent-presence.js";
import { config } from "../src/config.js";
import type { PresenceState } from "../src/sync/vault-protocol.js";
import { createFactoryWorker } from "../src/factory/worker.js";
import { finishPublication, reviewRequest, sweepPendingPublications } from "../src/factory/review.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
import { agentGrantPermission, loadAgentGrants } from "../src/permissions/agent-grants.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import {
  seedAgentParticipant,
  seedDeny,
  seedFolder,
  seedItemPrivate,
  seedLock,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Agents as first-class participants (S8, migration 041): Access grants that
 * name an agent participant, honoured in lockstep by the point and set forms
 * for both agent tokens and service identities; one-way deactivation that
 * kills every credential and socket; attribution of agent writes in the feed
 * and audit; registry-stamped agent presence; factories that run as an agent.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const mem = rec.docWriter;

afterAll(async () => {
  await pool.end();
});

async function http(user: TestUser | null, method: string, path: string, body?: unknown, bearer?: string) {
  const headers: Record<string, string> = user
    ? authHeaders(user)
    : { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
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
  if (res.status !== 200) return { status: res.status, isError: true, data: null as any, text: "" };
  const body = (await res.json()) as any;
  return {
    status: res.status,
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: (body.result?.content?.[0]?.text ?? "") as string,
  };
}

/**
 * An OPEN vault (org-wide edit), so the owner and the member can reach
 * everything and every refusal below is the agent's own grants talking.
 *
 *   Root.md
 *   Projects/Plan.md
 *   Projects/Deep/Nested.md
 *   Other/Secret.md
 */
async function base() {
  const owner = await signUp(`owner-${crypto.randomUUID()}@example.com`);
  const member = await signUp(`member-${crypto.randomUUID()}@example.com`);
  const org = await seedOrg("Sample Co", `sample-${crypto.randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const projects = await seedFolder(vault, null, "Projects", "Projects", owner.userId);
  const deep = await seedFolder(vault, projects, "Deep", "Projects/Deep", owner.userId);
  const other = await seedFolder(vault, null, "Other", "Other", owner.userId);
  const root = await seedNote(vault, null, "Root.md", owner.userId);
  const plan = await seedNote(vault, projects, "Projects/Plan.md", owner.userId);
  const nested = await seedNote(vault, deep, "Projects/Deep/Nested.md", owner.userId);
  const secret = await seedNote(vault, other, "Other/Secret.md", owner.userId);
  for (const [id, text] of [
    [root, "root text"],
    [plan, "plan text"],
    [nested, "nested text"],
    [secret, "secret text"],
  ]) {
    mem.store.set(id, text);
  }
  const created = await http(owner, "POST", `/orgs/${org}/participants`, {
    kind: "agent",
    displayName: "Drafting agent",
    harness: "custom",
  });
  expect(created.status).toBe(201);
  const agent = created.body.id as string;
  return { owner, member, org, vault, projects, deep, other, root, plan, nested, secret, agent };
}

type Fixture = Awaited<ReturnType<typeof base>>;

async function grantAgent(
  f: Fixture,
  resourceType: "folder" | "file" | "vault",
  resourceId: string,
  permission: "view" | "edit",
  as: TestUser = f.owner,
  principalId: string = f.agent,
) {
  return http(as, "POST", "/shares", { resourceType, resourceId, principalType: "agent", principalId, permission });
}

async function agentTokenFor(f: Fixture, minter: string, scopes: unknown[] = []) {
  const { token, row } = await createAgentToken({
    organizationId: f.org,
    mintedBy: minter,
    participantId: f.agent,
    name: "agent",
    scopes,
  });
  const auth = (await verifyMcpToken(token)) as McpAuth;
  return { token, row, auth };
}

async function serviceFor(f: Fixture, model = "approved-model") {
  // A service identity owns its OWN participant; grants go to that one.
  const created = await http(f.owner, "POST", `/orgs/${f.org}/service-identities`, {
    name: `Service ${++rpcId}`,
    maxPermission: "edit",
    folderIds: [],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const minted = await http(f.owner, "POST", `/orgs/${f.org}/service-identities/${created.body.id}/tokens`, { model });
  expect(minted.status).toBe(201);
  return {
    id: created.body.id as string,
    participantId: created.body.participantId as string,
    token: minted.body.token as string,
  };
}

describe("agent participants (migration 041)", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  // ── grants ──────────────────────────────────────────────────────────────

  it("an Access grant to an agent reaches its token, capped by the minter, never past it", async () => {
    const f = await base();
    expect((await grantAgent(f, "folder", f.projects, "edit")).status).toBe(201);

    // A token with NO scope rows: the participant's grant is its whole reach.
    const { token } = await agentTokenFor(f, f.owner.userId);
    expect((await mcp(token, "read_note", { docId: f.plan })).data.content).toBe("plan text");
    expect((await mcp(token, "read_note", { docId: f.nested })).data.content).toBe("nested text");
    expect((await mcp(token, "read_note", { docId: f.secret })).isError).toBe(true);
    expect((await mcp(token, "read_note", { docId: f.root })).isError).toBe(true);
    const edit = await mcp(token, "update_note", { docId: f.plan, content: "plan by agent" });
    expect(edit.isError, edit.text).toBe(false);

    // Minted by a member who is denied Nested: the grant cannot lift the agent past them.
    await seedDeny(f.org, "file", f.nested, f.member.userId);
    const capped = await agentTokenFor(f, f.member.userId);
    expect((await mcp(capped.token, "read_note", { docId: f.plan })).isError).toBe(false);
    expect((await mcp(capped.token, "read_note", { docId: f.nested })).isError).toBe(true);

    // A view grant caps writes.
    expect((await grantAgent(f, "folder", f.projects, "view")).status).toBe(201);
    expect((await mcp(token, "update_note", { docId: f.plan, content: "x" })).isError).toBe(true);
  });

  it("point and set forms agree for agent tokens and service identities; humans are untouched", async () => {
    const f = await base();
    await seedLock(f.org, "file", f.nested, { type: "org" });
    await seedItemPrivate(f.org, "folder", f.other);
    const svc = await serviceFor(f);
    for (const principal of [f.agent, svc.participantId]) {
      expect((await grantAgent(f, "folder", f.projects, "edit", f.owner, principal)).status).toBe(201);
      expect((await grantAgent(f, "file", f.secret, "view", f.owner, principal)).status).toBe(201);
    }
    const memberBefore = await listReadableDocsInVault(f.member.userId, f.vault);
    const memberPerms = await Promise.all([f.root, f.plan, f.nested, f.secret].map((d) => effectivePermission(f.member.userId, d)));

    const { auth } = await agentTokenFor(f, f.owner.userId);
    const docs = [f.root, f.plan, f.nested, f.secret];
    const agentPoint = Object.fromEntries(await Promise.all(docs.map(async (d) => [d, await mcpDocPermission(auth, d)])));
    expect(agentPoint).toEqual({
      [f.root]: "none",
      [f.plan]: "edit",
      [f.nested]: "view", // locked, through the minter's own cap
      [f.secret]: "none", // item-Private drops the minter (owner) here, so the agent too
    });
    const agentSet = await mcpReadableDocsInVault(auth, f.vault);
    expect([...agentSet].sort()).toEqual(docs.filter((d) => agentPoint[d] !== "none").sort());

    const svcPoint = Object.fromEntries(await Promise.all(docs.map(async (d) => [d, await servicePermission(svc.id, d)])));
    expect(svcPoint).toEqual({
      [f.root]: "none",
      [f.plan]: "edit",
      [f.nested]: "view", // org lock caps a service identity at view
      [f.secret]: "view", // a per-principal grant survives item-Private, like a per-user grant
    });
    const svcSet = await listServiceReadableDocsInVault(svc.id, f.vault);
    expect([...svcSet].sort()).toEqual(docs.filter((d) => svcPoint[d] !== "none").sort());

    // No user-keyed answer moved.
    expect(await listReadableDocsInVault(f.member.userId, f.vault)).toEqual(memberBefore);
    expect(await Promise.all(docs.map((d) => effectivePermission(f.member.userId, d)))).toEqual(memberPerms);
  });

  it("only an owner/admin grants an agent, view/edit only, to a live agent of the same org", async () => {
    const f = await base();
    // A member who created a note can manage its shares, but not grant an agent.
    const mine = await seedNote(f.vault, null, "Mine.md", f.member.userId);
    const byMember = await grantAgent(f, "file", mine, "view", f.member);
    expect(byMember.status).toBe(403);
    expect(byMember.body.code).toBe("owner_or_admin_required");
    expect((await grantAgent(f, "file", mine, "edit")).status).toBe(201);

    const locked = await http(f.owner, "POST", "/shares", {
      resourceType: "folder",
      resourceId: f.projects,
      principalType: "agent",
      principalId: f.agent,
      permission: "locked",
    });
    expect(locked.status).toBe(400);
    expect(locked.body.code).toBe("agent_grant_only");

    // A human participant is not an agent principal, nor is an unknown id.
    const { rows: human } = await pool.query<{ id: string }>(
      "SELECT id FROM participants WHERE organization_id = $1 AND user_id = $2",
      [f.org, f.member.userId],
    );
    expect((await grantAgent(f, "folder", f.projects, "view", f.owner, human[0].id)).status).toBe(404);
    expect((await grantAgent(f, "folder", f.projects, "view", f.owner, "nope")).status).toBe(404);

    // The CHECK backs the route: no agent lock row can exist.
    await expect(
      pool.query(
        `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
         VALUES ('bad', $1, 'folder', $2, 'agent', $3, 'locked')`,
        [f.org, f.projects, f.agent],
      ),
    ).rejects.toThrow();
  });

  it("cross-org: another org's agent cannot be granted here, and a grant never reaches another org", async () => {
    const f = await base();
    const g = await base();
    expect((await grantAgent(f, "folder", f.projects, "view", f.owner, g.agent)).status).toBe(404);
    // A vault-wide grant in org F is keyed by F's org id: it reaches nothing in G.
    expect((await grantAgent(f, "vault", f.org, "edit")).status).toBe(201);
    const { token } = await agentTokenFor(f, f.owner.userId);
    expect((await mcp(token, "read_note", { docId: f.root })).isError).toBe(false);
    expect((await mcp(token, "read_note", { docId: g.root })).isError).toBe(true);
    // Forge a row naming G's agent on F's org: loadAgentGrants requires the
    // agent's own org, so it grants nothing.
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('forged', $1, 'vault', $1, 'agent', $2, 'edit')`,
      [f.org, g.agent],
    );
    const other = await createAgentToken({
      organizationId: g.org,
      mintedBy: g.owner.userId,
      participantId: g.agent,
      name: "g",
      scopes: [],
    });
    expect((await mcp(other.token, "read_note", { docId: f.root })).isError).toBe(true);
    expect((await mcp(other.token, "read_note", { docId: g.root })).isError).toBe(true);
  });

  it("an agent token cannot act as an admin: no session routes, no management", async () => {
    const f = await base();
    expect((await grantAgent(f, "vault", f.org, "edit")).status).toBe(201);
    const { token } = await agentTokenFor(f, f.owner.userId);
    // The bearer is an MCP credential, never a session.
    expect((await http(null, "POST", "/shares", {
      resourceType: "folder", resourceId: f.projects, principalType: "agent", principalId: f.agent, permission: "edit",
    }, token)).status).toBe(401);
    expect((await http(null, "POST", `/orgs/${f.org}/participants`, { kind: "agent", displayName: "x", harness: "custom" }, token)).status).toBe(401);
    expect((await http(null, "GET", `/orgs/${f.org}/egress-audit`, undefined, token)).status).toBe(401);
    // And its edit grant does not carry an owner's shortcut: a locked note stays view.
    await seedLock(f.org, "file", f.root, { type: "org" });
    expect((await mcp(token, "update_note", { docId: f.root, content: "x" })).isError).toBe(true);
  });

  // ── deactivation + revocation ─────────────────────────────────────────

  it("deactivating an agent kills its tokens, service identity, grants and sockets, one-way", async () => {
    const f = await base();
    expect((await grantAgent(f, "folder", f.projects, "edit")).status).toBe(201);
    const { token, row } = await agentTokenFor(f, f.owner.userId);
    expect((await mcp(token, "read_note", { docId: f.plan })).isError).toBe(false);

    const res = await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: true });
    expect(res.status).toBe(200);
    expect(rec.disconnectedParticipants).toContain(f.agent);
    expect(rec.participantGone).toContainEqual({ organizationId: f.org, participantId: f.agent });

    expect((await mcp(token, "read_note", { docId: f.plan })).status).toBe(401);
    const { rows: tokens } = await pool.query("SELECT 1 FROM mcp_tokens WHERE id = $1", [row.id]);
    expect(tokens).toHaveLength(0);
    const { rows: shares } = await pool.query("SELECT 1 FROM shares WHERE principal_type = 'agent' AND principal_id = $1", [f.agent]);
    expect(shares).toHaveLength(0);
    // One-way.
    expect((await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: false })).status).toBe(400);
    expect((await grantAgent(f, "folder", f.projects, "view")).status).toBe(404);

    // A service identity's participant deactivated directly takes the identity with it.
    const svc = await serviceFor(f);
    expect((await mcp(svc.token, "list_vaults")).status).toBe(200);
    expect((await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${svc.participantId}`, { deactivated: true })).status).toBe(200);
    expect((await mcp(svc.token, "list_vaults")).status).toBe(401);
    const { rows: si } = await pool.query("SELECT revoked_at FROM service_identities WHERE id = $1", [svc.id]);
    expect(si[0].revoked_at).not.toBeNull();
  });

  it("revoking a service identity closes its participant's sockets and retracts its chip", async () => {
    const f = await base();
    const svc = await serviceFor(f);
    expect((await http(f.owner, "DELETE", `/orgs/${f.org}/service-identities/${svc.id}`)).status).toBe(200);
    expect(rec.disconnectedParticipants).toContain(svc.participantId);
    expect(rec.participantGone).toContainEqual({ organizationId: f.org, participantId: svc.participantId });
    expect((await mcp(svc.token, "list_vaults")).status).toBe(401);
  });

  it("a revoked agent token is refused while the participant's grant stays for its other credentials", async () => {
    const f = await base();
    expect((await grantAgent(f, "folder", f.projects, "view")).status).toBe(201);
    const a = await agentTokenFor(f, f.owner.userId);
    const b = await agentTokenFor(f, f.owner.userId);
    expect((await http(f.owner, "DELETE", `/mcp/tokens/${a.row.id}`)).status).toBe(200);
    expect((await mcp(a.token, "read_note", { docId: f.plan })).status).toBe(401);
    expect((await mcp(b.token, "read_note", { docId: f.plan })).isError).toBe(false);
  });

  // ── Access view ────────────────────────────────────────────────────────

  it("who-can-access lists agents with their grant, lock-capped", async () => {
    const f = await base();
    expect((await grantAgent(f, "folder", f.projects, "edit")).status).toBe(201);
    // A grant with no live credential is listed, but can do nothing.
    const noCred = await http(f.owner, "GET", `/resolve-access?resourceType=file&resourceId=${f.nested}`);
    expect(noCred.body.agents).toEqual([
      expect.objectContaining({ participantId: f.agent, grant: "edit", permission: "none" }),
    ]);
    await agentTokenFor(f, f.owner.userId);
    const onNested = await http(f.owner, "GET", `/resolve-access?resourceType=file&resourceId=${f.nested}`);
    expect(onNested.status).toBe(200);
    expect(onNested.body.agents).toEqual([
      expect.objectContaining({
        participantId: f.agent,
        displayName: "Drafting agent",
        grant: "edit",
        permission: "edit",
        capped: false,
      }),
    ]);
    await seedLock(f.org, "folder", f.deep, { type: "org" });
    const locked = await http(f.owner, "GET", `/resolve-access?resourceType=file&resourceId=${f.nested}`);
    expect(locked.body.agents[0]).toMatchObject({ permission: "view", capped: true });
    const onSecret = await http(f.owner, "GET", `/resolve-access?resourceType=file&resourceId=${f.secret}`);
    expect(onSecret.body.agents).toEqual([]);
    // The members list is unchanged in shape.
    expect(onSecret.body.members.length).toBeGreaterThan(0);
  });

  // ── attribution ────────────────────────────────────────────────────────

  it("agent writes are attributed to the agent in the feed, registry and audit, not the minter", async () => {
    const f = await base();
    expect((await grantAgent(f, "vault", f.org, "edit")).status).toBe(201);
    const { token, row } = await agentTokenFor(f, f.owner.userId);
    const created = await mcp(token, "create_note", {
      vaultId: f.vault,
      relPath: "Projects/By agent.md",
      content: "hello from the agent",
      // A claimed identity in the request body is ignored.
      participantId: "someone-else",
    });
    expect(created.isError, created.text).toBe(false);
    const { rows: n } = await pool.query("SELECT created_by, created_participant FROM notes WHERE id = $1", [created.data.docId]);
    expect(n[0]).toEqual({ created_by: f.owner.userId, created_participant: f.agent });
    // The memory writer records the stamped actor the server resolved.
    expect(mem.writes.at(-1)?.actor).toMatchObject({ participantId: f.agent });

    // A human edit, stamped with the member's own registry row.
    const { rows: hp } = await pool.query<{ id: string }>(
      "SELECT id FROM participants WHERE organization_id = $1 AND user_id = $2",
      [f.org, f.member.userId],
    );
    await pool.query(
      "UPDATE notes SET last_edited_by = $2, last_edited_participant = $3, last_edited_at = now() + interval '1 second' WHERE id = $1",
      [f.nested, f.member.userId, hp[0].id],
    );
    // Simulate the version-capture stamp the doc writer's hook makes in production.
    await pool.query(
      "UPDATE notes SET last_edited_by = $2, last_edited_participant = $3, last_edited_at = now() + interval '1 second' WHERE id = $1",
      [f.plan, f.owner.userId, f.agent],
    );

    const feed = await http(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(feed.status).toBe(200);
    const byDoc = new Map<string, any>(feed.body.items.map((i: any) => [i.docId, i]));
    // `actor` stays the accountable human (the minter), as before migration
    // 041; the agent is only in `agent`.
    const ownerName = f.owner.email.split("@")[0];
    expect(byDoc.get(created.data.docId)).toMatchObject({
      kind: "created",
      actor: { id: f.owner.userId, kind: "human", name: ownerName, participantId: null },
      agent: { participantId: f.agent, name: "Drafting agent" },
    });
    expect(byDoc.get(f.plan)).toMatchObject({
      kind: "updated",
      actor: { id: f.owner.userId, kind: "human", name: ownerName },
      agent: { participantId: f.agent, name: "Drafting agent" },
    });
    for (const item of feed.body.items) expect(item.actor?.name).not.toBe("Drafting agent");
    expect(byDoc.get(f.nested)).toMatchObject({
      kind: "updated",
      actor: { id: f.member.userId, kind: "human", participantId: hp[0].id },
      agent: null,
    });
    // A human's own create keeps a human actor.
    expect(byDoc.get(f.root)).toMatchObject({ kind: "created", actor: { id: f.owner.userId, kind: "human" }, agent: null });

    const { rows: audit } = await pool.query(
      "SELECT participant_id, user_id, tool FROM mcp_audit WHERE token_id = $1 AND tool = 'create_note'",
      [row.id],
    );
    expect(audit).toEqual([{ participant_id: f.agent, user_id: f.owner.userId, tool: "create_note" }]);
  });

  it("a user token's create is attributed to the person's own row", async () => {
    const f = await base();
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "u");
    const created = await mcp(token, "create_note", { vaultId: f.vault, relPath: "Projects/Mine.md", content: "x" });
    expect(created.isError, created.text).toBe(false);
    const feed = await http(f.owner, "GET", `/orgs/${f.org}/whats-new`);
    const item = feed.body.items.find((i: any) => i.docId === created.data.docId);
    expect(item.actor).toMatchObject({ id: f.member.userId, kind: "human" });
    expect(item.actor.participantId).toEqual(expect.any(String));
    expect(item.agent).toBeNull();
  });

  // ── egress ─────────────────────────────────────────────────────────────

  it("managed-space egress still applies to an agent reached through an Access grant", async () => {
    const f = await base();
    expect((await http(f.owner, "PUT", `/orgs/${f.org}/managed-folders/${f.projects}`, {})).status).toBe(200);
    expect((await http(f.owner, "PUT", `/orgs/${f.org}/egress-allowlist`, { models: ["approved-model"], tools: [] })).status).toBe(200);
    const good = await serviceFor(f, "approved-model");
    const bad = await serviceFor(f, "unapproved-model");
    for (const s of [good, bad]) {
      expect((await grantAgent(f, "folder", f.projects, "view", f.owner, s.participantId)).status).toBe(201);
    }
    expect((await mcp(good.token, "read_note", { docId: f.plan })).data?.content).toBe("plan text");
    const refused = await mcp(bad.token, "read_note", { docId: f.plan });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("model_not_approved");
    // The grant to an agent over managed content was itself an audited share.
    const { rows } = await pool.query(
      "SELECT outcome FROM egress_audit WHERE org_id = $1 AND action = 'share' AND destination LIKE 'share:agent:%'",
      [f.org],
    );
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.outcome === "allowed")).toBe(true);
  });

  // ── presence ───────────────────────────────────────────────────────────

  it("agent writes publish a registry-stamped presence frame; humans and dead agents publish none", async () => {
    const f = await base();
    const frames: Array<{ vaultId: string; frame: PresenceState }> = [];
    let t = 1_000_000;
    const presence = createAgentPresence({
      enabled: true,
      publish: (vaultId, frame) => void frames.push({ vaultId, frame }),
      now: () => t,
      cacheMs: 0,
    });
    const { rows: human } = await pool.query<{ id: string }>(
      "SELECT id FROM participants WHERE organization_id = $1 AND user_id = $2",
      [f.org, f.member.userId],
    );
    await presence.touch(f.vault, f.plan, human[0].id);
    await presence.touch(f.vault, f.plan, null);
    expect(frames).toHaveLength(0);

    await presence.touch(f.vault, f.plan, f.agent);
    const { rows: p } = await pool.query("SELECT color FROM participants WHERE id = $1", [f.agent]);
    expect(frames).toEqual([
      {
        vaultId: f.vault,
        frame: {
          userId: `agent:${f.agent}`,
          participantId: f.agent,
          docId: f.plan,
          name: "Drafting agent",
          color: p[0].color,
          status: "online",
        },
      },
    ]);
    // Throttled within the heartbeat window, then again.
    await presence.touch(f.vault, f.plan, f.agent);
    expect(frames).toHaveLength(1);
    t += 10_001;
    await presence.touch(f.vault, f.plan, f.agent);
    expect(frames).toHaveLength(2);

    // Another org's collection never carries it.
    const g = await base();
    await presence.touch(g.vault, g.plan, f.agent);
    expect(frames).toHaveLength(2);

    await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: true });
    t += 10_001;
    await presence.touch(f.vault, f.plan, f.agent);
    expect(frames).toHaveLength(2);
  });

  // ── factories ──────────────────────────────────────────────────────────

  it("a factory can run as an agent: sources narrow to the agent's grants and the output is the agent's", async () => {
    const f = await base();
    const admin = await signUp(`admin-${crypto.randomUUID()}@example.com`);
    await seedMember(f.org, admin.userId, "admin");
    const updates = await seedFolder(f.vault, null, "Updates", "Updates", f.owner.userId);
    expect((await grantAgent(f, "folder", f.projects, "view")).status).toBe(201);

    const bad = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault,
      name: "Bad",
      outputFolderId: updates,
      runAsParticipantId: "nope",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_run_as");

    const created = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault,
      name: "Weekly",
      outputFolderId: updates,
      runAsParticipantId: f.agent,
      recipe: {
        instructions: "Summarise.",
        sourceSelector: { docIds: [f.plan, f.secret] },
        outputTemplate: "# {{factory}}\n\n{{sources}}\n",
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const factoryId = created.body.factory.id as string;
    expect(created.body.factory.runAsParticipantId).toBe(f.agent);

    // Only the factory owner may re-point it.
    const byAdmin = await http(admin, "POST", `/factories/${factoryId}/run-as`, { participantId: null });
    expect(byAdmin.status).toBe(403);
    expect(byAdmin.body.code).toBe("not_factory_owner");

    const submitted = await http(f.owner, "POST", `/factories/${factoryId}/requests`, { inputs: {} });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    const requestId = submitted.body.request.id as string;
    expect(await createFactoryWorker({ docWriter: mem }).runOnce()).toBe("draft_ready");
    const trace = (await http(f.owner, "GET", `/factories/${factoryId}/requests/${requestId}`)).body;
    // The owner could read Secret; the agent could not, so it is not a source.
    expect(trace.sources.map((s: any) => s.docId)).toEqual([f.plan]);

    const approved = await http(f.owner, "POST", `/factories/${factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: trace.draft.revision,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    const noteId = approved.body.noteId as string;
    const { rows: n } = await pool.query("SELECT created_by, created_participant FROM notes WHERE id = $1", [noteId]);
    expect(n[0]).toEqual({ created_by: f.owner.userId, created_participant: f.agent });
    expect(mem.writes.at(-1)?.actor).toMatchObject({ userId: f.owner.userId, participantId: f.agent });

    const feed = await http(f.owner, "GET", `/orgs/${f.org}/whats-new`);
    const item = feed.body.items.find((i: any) => i.docId === noteId);
    expect(item).toMatchObject({
      kind: "factory_output",
      actor: { id: f.owner.userId, kind: "human" },
      agent: { participantId: f.agent },
    });

    // A request already QUEUED when the agent is deactivated, and one
    // submitted after: both fail closed. The trigger leaves run-as pointing at
    // the dead agent, so the factory never falls back to the owner's reach.
    const queued = await http(f.owner, "POST", `/factories/${factoryId}/requests`, { inputs: { n: "1" } });
    expect(queued.status).toBe(201);
    await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: true });
    const after = await http(f.owner, "GET", `/factories/${factoryId}`);
    expect(after.body.factory.runAsParticipantId).toBe(f.agent);
    const later = await http(f.owner, "POST", `/factories/${factoryId}/requests`, { inputs: { n: "2" } });
    expect(later.status).toBe(201);
    const { rows: receiptsBefore } = await pool.query("SELECT count(*)::int AS n FROM factory_receipts");
    for (let i = 0; i < 12; i++) {
      const out = await createFactoryWorker({ docWriter: mem, workerId: `w${i}` }).runOnce();
      expect(out).not.toBe("draft_ready");
      if (out === "idle") break;
    }
    for (const rid of [queued.body.request.id, later.body.request.id]) {
      const t = (await http(f.owner, "GET", `/factories/${factoryId}/requests/${rid}`)).body;
      expect(t.draft).toBeNull();
      expect(t.sources ?? []).toEqual([]);
      const { rows: src } = await pool.query(
        "SELECT count(*)::int AS n FROM factory_sources s JOIN factory_attempts a ON a.id = s.attempt_id WHERE a.request_id = $1",
        [rid],
      );
      expect(src[0].n).toBe(0);
    }
    const { rows: drafts } = await pool.query(
      "SELECT count(*)::int AS n FROM factory_drafts WHERE request_id = ANY($1::text[])",
      [[queued.body.request.id, later.body.request.id]],
    );
    expect(drafts[0].n).toBe(0);
    const { rows: receiptsAfter } = await pool.query("SELECT count(*)::int AS n FROM factory_receipts");
    expect(receiptsAfter[0].n).toBe(receiptsBefore[0].n);
  });

  it("a factory whose run-as agent died mid-flight fails its read closed", async () => {
    const f = await base();
    const updates = await seedFolder(f.vault, null, "Updates", "Updates", f.owner.userId);
    const extra = await seedAgentParticipant(f.org, "Spare agent", f.owner.userId);
    const created = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault,
      name: "Weekly",
      outputFolderId: updates,
      runAsParticipantId: extra,
      recipe: { instructions: "S.", sourceSelector: { docIds: [f.plan] }, outputTemplate: "{{sources}}" },
    });
    expect(created.status).toBe(201);
    // Bypass the trigger's cleanup to model a read racing the deactivation.
    await pool.query("ALTER TABLE participants DISABLE TRIGGER participants_agent_deactivated_trg");
    try {
      await pool.query("UPDATE participants SET deactivated_at = now() WHERE id = $1", [extra]);
    } finally {
      await pool.query("ALTER TABLE participants ENABLE TRIGGER participants_agent_deactivated_trg");
    }
    await http(f.owner, "POST", `/factories/${created.body.factory.id}/requests`, { inputs: {} });
    const outcome = await createFactoryWorker({ docWriter: mem }).runOnce();
    expect(outcome).not.toBe("draft_ready");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM factory_drafts");
    expect(rows[0].n).toBe(0);
  });
  // ── run-as liveness after the read ─────────────────────────────────────

  /** A factory running as `f.agent` with a view grant on Projects, and one request. */
  async function runAsFactory(f: Fixture) {
    const updates = await seedFolder(f.vault, null, "Updates", "Updates", f.owner.userId);
    expect((await grantAgent(f, "folder", f.projects, "view")).status).toBe(201);
    const created = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault,
      name: "Weekly",
      outputFolderId: updates,
      runAsParticipantId: f.agent,
      recipe: { instructions: "S.", sourceSelector: { docIds: [f.plan] }, outputTemplate: "{{sources}}" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const factoryId = created.body.factory.id as string;
    const submitted = await http(f.owner, "POST", `/factories/${factoryId}/requests`, { inputs: {} });
    expect(submitted.status).toBe(201);
    return { factoryId, requestId: submitted.body.request.id as string, updates };
  }

  const deactivate = async (f: Fixture) =>
    expect((await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: true })).status).toBe(200);

  const notesIn = async (folderId: string) =>
    (await pool.query("SELECT count(*)::int AS n FROM notes WHERE folder_id = $1", [folderId])).rows[0].n as number;

  it("a run-as agent deactivated after the source read and before the draft commits leaves no draft", async () => {
    const f = await base();
    const { requestId } = await runAsFactory(f);
    let sourcesRead = 0;
    const worker = createFactoryWorker({
      docWriter: mem,
      hooks: {
        // Sources are recorded (the agent was live then); generation is next.
        afterSourcesRead: async () => {
          sourcesRead++;
          await deactivate(f);
        },
      },
    });
    const outcome = await worker.runOnce();
    expect(sourcesRead).toBe(1);
    expect(["requeued", "failed"]).toContain(outcome);
    const { rows: req } = await pool.query("SELECT status, last_error FROM factory_requests WHERE id = $1", [requestId]);
    expect(req[0].status).not.toBe("draft_ready");
    expect(req[0].last_error).toMatch(/no longer active/);
    const { rows: drafts } = await pool.query("SELECT count(*)::int AS n FROM factory_drafts WHERE request_id = $1", [
      requestId,
    ]);
    expect(drafts[0].n).toBe(0);
    const { rows: att } = await pool.query(
      "SELECT status, step FROM factory_attempts WHERE request_id = $1 ORDER BY attempt_number",
      [requestId],
    );
    expect(att[0]).toMatchObject({ status: "failed", step: "sources_read" });
    // Retries fail at the read; nothing ever reaches draft_ready.
    for (let i = 0; i < 6; i++) {
      const out = await createFactoryWorker({ docWriter: mem, workerId: `r${i}` }).runOnce();
      expect(out).not.toBe("draft_ready");
      if (out === "idle") break;
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM factory_drafts")).rows[0].n).toBe(0);
  });

  it("a draft whose run-as agent died before approval is refused 409 run_as_inactive and publishes nothing", async () => {
    const f = await base();
    const { factoryId, requestId, updates } = await runAsFactory(f);
    expect(await createFactoryWorker({ docWriter: mem }).runOnce()).toBe("draft_ready");
    const trace = (await http(f.owner, "GET", `/factories/${factoryId}/requests/${requestId}`)).body;
    expect(trace.draft.revision).toBeTruthy();
    await deactivate(f);

    const writesBefore = mem.writes.length;
    const refused = await http(f.owner, "POST", `/factories/${factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: trace.draft.revision,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("run_as_inactive");
    expect(await notesIn(updates)).toBe(0);
    expect(mem.writes.length).toBe(writesBefore);
    const { rows: counts } = await pool.query(
      `SELECT (SELECT count(*)::int FROM factory_reviews WHERE request_id = $1) AS reviews,
              (SELECT count(*)::int FROM factory_receipts WHERE request_id = $1) AS receipts,
              (SELECT status FROM factory_requests WHERE id = $1) AS status`,
      [requestId],
    );
    expect(counts[0]).toEqual({ reviews: 0, receipts: 0, status: "draft_ready" });
  });

  it("a pending receipt whose run-as agent died is never published, by the approve's finish or the sweep", async () => {
    const f = await base();
    const { factoryId, requestId } = await runAsFactory(f);
    expect(await createFactoryWorker({ docWriter: mem }).runOnce()).toBe("draft_ready");
    const trace = (await http(f.owner, "GET", `/factories/${factoryId}/requests/${requestId}`)).body;
    // Approve while the agent is live, with a writer that fails, so the receipt
    // is left pending for the sweep (the crash-between-steps path).
    const failing = {
      ...mem,
      editContent: async () => {
        throw new Error("simulated write failure");
      },
    };
    const approved = await reviewRequest(
      { docWriter: failing },
      { factoryId, requestId, reviewerId: f.owner.userId, decision: "approve", expectedRevision: trace.draft.revision },
    );
    expect(approved.receipt.status).toBe("pending");
    await deactivate(f);

    const writesBefore = mem.writes.length;
    await expect(finishPublication({ docWriter: mem }, String(approved.receipt.id), f.owner.userId)).rejects.toMatchObject({
      status: 409,
      code: "run_as_inactive",
    });
    expect(await sweepPendingPublications({ docWriter: mem }, { graceSeconds: 0 })).toBe(0);
    expect(mem.writes.length).toBe(writesBefore);
    expect(mem.store.get(approved.noteId as string) ?? "").toBe("");
    const { rows: rc } = await pool.query("SELECT status FROM factory_receipts WHERE id = $1", [approved.receipt.id]);
    expect(rc[0].status).toBe("pending");
  });

  it("a live run-as agent still drafts and publishes end to end through the re-checks", async () => {
    const f = await base();
    const { factoryId, requestId } = await runAsFactory(f);
    let hooked = 0;
    const worker = createFactoryWorker({ docWriter: mem, hooks: { afterSourcesRead: () => void hooked++ } });
    expect(await worker.runOnce()).toBe("draft_ready");
    expect(hooked).toBe(1);
    const { rows: d } = await pool.query("SELECT run_as_participant_id FROM factory_drafts WHERE request_id = $1", [
      requestId,
    ]);
    expect(d[0].run_as_participant_id).toBe(f.agent);
    const trace = (await http(f.owner, "GET", `/factories/${factoryId}/requests/${requestId}`)).body;
    const approved = await http(f.owner, "POST", `/factories/${factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: trace.draft.revision,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.receipt.status).toBe("published");
    expect(mem.store.get(approved.body.noteId)).toBe(trace.draft.content);
    expect(mem.writes.at(-1)?.actor).toMatchObject({ userId: f.owner.userId, participantId: f.agent });
  });

  // ── fix round 1 ────────────────────────────────────────────────────────

  it("who-can-access reports what the credential can do: personal space, max_permission, item-Private", async () => {
    const f = await base();
    const ps = await ensurePersonalSpace(f.vault, f.org, f.member.userId);
    if (!ps.ok) throw new Error("personal space");
    const mine = await seedNote(f.vault, ps.folderId, `${ps.path}/Mine.md`, f.member.userId);
    await seedItemPrivate(f.org, "folder", f.other);
    const svc = await serviceFor(f);
    const capped = await http(f.owner, "POST", `/orgs/${f.org}/service-identities`, {
      name: "Viewer", maxPermission: "view", folderIds: [],
    });
    expect(capped.status).toBe(201);
    for (const p of [svc.participantId, capped.body.participantId]) {
      expect((await grantAgent(f, "vault", f.org, "edit", f.owner, p)).status).toBe(201);
    }
    const byId = async (docId: string, viewer = f.owner) => {
      const r = await http(viewer, "GET", `/resolve-access?resourceType=file&resourceId=${docId}`);
      expect(r.status).toBe(200);
      return new Map<string, any>(r.body.agents.map((a: any) => [a.participantId, a]));
    };
    // Inside a personal space nothing reaches a service identity, whatever the grant.
    // Only the space's owner may ask who can access it; the vault owner is refused.
    expect((await http(f.owner, "GET", `/resolve-access?resourceType=file&resourceId=${mine}`)).status).toBe(403);
    const inPersonal = await byId(mine, f.member);
    expect(inPersonal.get(svc.participantId)).toMatchObject({ grant: "edit", permission: "none" });
    expect(await servicePermission(svc.id, mine)).toBe("none");
    // max_permission view caps the edit grant.
    const onPlan = await byId(f.plan);
    expect(onPlan.get(svc.participantId)).toMatchObject({ permission: "edit" });
    expect(onPlan.get(capped.body.participantId)).toMatchObject({ grant: "edit", permission: "view", capped: true });
    // Item-Private does not drop a per-principal grant (same as servicePermission).
    const onSecret = await byId(f.secret);
    expect(onSecret.get(svc.participantId).permission).toBe(await servicePermission(svc.id, f.secret));
  });

  it("only an owner/admin deletes an agent grant, even on a note the caller created", async () => {
    const f = await base();
    const admin = await signUp(`admin-${crypto.randomUUID()}@example.com`);
    await seedMember(f.org, admin.userId, "admin");
    const mine = await seedNote(f.vault, null, "Mine.md", f.member.userId);
    const g = await grantAgent(f, "file", mine, "edit", admin);
    expect(g.status).toBe(201);
    const byCreator = await http(f.member, "DELETE", `/shares/${g.body.id}`);
    expect(byCreator.status).toBe(403);
    expect(byCreator.body.code).toBe("owner_or_admin_required");
    const { rows } = await pool.query("SELECT 1 FROM shares WHERE id = $1", [g.body.id]);
    expect(rows).toHaveLength(1);
    // The creator still manages their own non-agent shares.
    const human = await http(f.member, "POST", "/shares", {
      resourceType: "file", resourceId: mine, principalType: "user", principalId: f.owner.userId, permission: "view",
    });
    expect(human.status).toBe(201);
    expect((await http(f.member, "DELETE", `/shares/${human.body.id}`)).status).toBe(200);
    expect((await http(admin, "DELETE", `/shares/${g.body.id}`)).status).toBe(200);
  });

  it("AGENT_PRESENCE_ENABLED off (the default): an agent edit publishes nothing", async () => {
    const f = await base();
    expect(config.agentPresenceEnabled).toBe(false);
    const frames: PresenceState[] = [];
    const queries: string[] = [];
    const db = { query: (sql: string, params?: unknown[]) => (queries.push(sql), pool.query(sql, params)) };
    const presence = createAgentPresence({ publish: (_v, frame) => void frames.push(frame), db: db as any });
    for (let i = 0; i < 3; i++) await presence.touch(f.vault, f.plan, f.agent);
    expect(frames).toEqual([]);
    expect(queries).toEqual([]);
    expect(presence.sizes()).toEqual({ throttle: 0, cache: 0 });
    // Revocation still announces `gone` (the route fires it regardless of the flag).
    await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: true });
    expect(rec.participantGone).toContainEqual({ organizationId: f.org, participantId: f.agent });
  });

  it("agent presence keeps its throttle map bounded", async () => {
    const f = await base();
    let t = 5_000_000;
    const presence = createAgentPresence({
      enabled: true, publish: () => {}, now: () => t, maxEntries: 5 });
    const docs: string[] = [];
    for (let i = 0; i < 12; i++) docs.push(await seedNote(f.vault, null, `Bulk ${i}.md`, f.owner.userId));
    for (const d of docs) await presence.touch(f.vault, d, f.agent);
    expect(presence.sizes().throttle).toBeLessThanOrEqual(5);
    t += 10_001;
    await presence.touch(f.vault, docs[0], f.agent);
    // Everything older than the window is gone; only the fresh entry remains.
    expect(presence.sizes().throttle).toBe(1);
    expect(presence.sizes().cache).toBeLessThanOrEqual(5);
  });

  it("M11: a service identity's max_permission view caps an agent edit grant", async () => {
    const f = await base();
    const created = await http(f.owner, "POST", `/orgs/${f.org}/service-identities`, {
      name: "S", maxPermission: "view", folderIds: [],
    });
    expect(created.status).toBe(201);
    expect((await grantAgent(f, "folder", f.projects, "edit", f.owner, created.body.participantId)).status).toBe(201);
    expect(await servicePermission(created.body.id, f.plan)).toBe("view");
    expect((await listServiceReadableDocsInVault(created.body.id, f.vault)).has(f.plan)).toBe(true);
  });

  it("M21: the run-as endpoint refuses another org's agent", async () => {
    const f = await base();
    const g = await base();
    const updates = await seedFolder(f.vault, null, "Updates", "Updates", f.owner.userId);
    const c = await http(f.owner, "POST", "/factories", { vaultId: f.vault, name: "W", outputFolderId: updates });
    expect(c.status).toBe(201);
    const r = await http(f.owner, "POST", `/factories/${c.body.factory.id}/run-as`, { participantId: g.agent });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("invalid_run_as");
    const created = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault, name: "W2", outputFolderId: updates, runAsParticipantId: g.agent,
    });
    expect(created.status).toBe(400);
  });

  it("M5: a forged share row on a dead agent grants nothing, and re-granting is refused", async () => {
    const f = await base();
    const { token } = await agentTokenFor(f, f.owner.userId);
    await http(f.owner, "PATCH", `/orgs/${f.org}/participants/${f.agent}`, { deactivated: true });
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ('forged-dead', $1, 'vault', $1, 'agent', $2, 'edit')`,
      [f.org, f.agent],
    );
    expect(await loadAgentGrants(f.agent)).toEqual([]);
    expect(await agentGrantPermission(f.agent, f.plan)).toBe("none");
    expect((await grantAgent(f, "vault", f.org, "edit")).status).toBe(404);
    expect((await mcp(token, "read_note", { docId: f.plan })).status).toBe(401);
    const ra = await http(f.owner, "GET", `/resolve-access?resourceType=file&resourceId=${f.plan}`);
    expect(ra.body.agents).toEqual([]);
  });
});
