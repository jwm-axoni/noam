import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { canManageKnowledgeBase } from "../src/knowledge/base-settings.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { addSpaceAdmin, MAX_SPACE_ADMINS, removeSpaceAdmin, spaceRole } from "../src/spaces/admins.js";
import { clearGroupRowsForRejoin } from "../src/groups/store.js";
import { recordingAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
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
 * Space admins (migration 060): who runs a team's space. The lead and the
 * stewards are built in, space admins add and remove others, workspace
 * owners and admins can always run it, and none of it changes who reads what.
 * HTTP and MCP answer the same.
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

/** GTM Ops: a department with a lead (fixed by an admin), a steward, a teammate and a knowledge base. */
async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@sa.test`);
  const lead = await signUp(`lead-${randomUUID()}@sa.test`);
  const steward = await signUp(`steward-${randomUUID()}@sa.test`);
  const mate = await signUp(`mate-${randomUUID()}@sa.test`);
  const other = await signUp(`other-${randomUUID()}@sa.test`);
  const stranger = await signUp(`stranger-${randomUUID()}@sa.test`);
  const org = await seedOrg("Demo Co", `sa-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  for (const u of [lead, steward, mate, other]) await seedMember(org, u.userId, "member");
  const vault = await seedVault(org);
  const team = await seedGroup(org, "GTM Ops", "department");
  for (const u of [lead, steward, mate]) await seedGroupMember(team, u.userId);
  await pool.query("INSERT INTO group_stewards (group_id, org_id, kind, user_id) VALUES ($1, $2, 'department', $3)", [
    team,
    org,
    steward.userId,
  ]);
  await pool.query("UPDATE groups SET lead_user_id = $2, lead_override = true WHERE id = $1", [team, lead.userId]);
  const space = await seedFolder(vault, null, "GTM Ops", "GTM Ops");
  await seedGroupShare(org, "folder", space, team, "edit");
  const kb = await seedFolder(vault, space, "Knowledge base", "GTM Ops/Knowledge base");
  await pool.query("INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id) VALUES ($1, $2, $3, $4)", [
    kb,
    org,
    vault,
    team,
  ]);
  const page = await seedNote(vault, kb, "GTM Ops/Knowledge base/Pricing.md");
  return { owner, lead, steward, mate, other, stranger, org, vault, team, kb, page };
}

const base = (f: { org: string; team: string }) => `/orgs/${f.org}/spaces/${f.team}/admins`;

describe("space admins", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("lists the lead and stewards as built-in admins and the workspace admins beside them", async () => {
    const f = await fixture();
    const res = await req(f.lead, "GET", `${base(f)}?directory=1`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.groupName).toBe("GTM Ops");
    expect(res.body.builtIn.map((b: any) => [b.userId, b.why])).toEqual([
      [f.lead.userId, ["lead"]],
      [f.steward.userId, ["steward"]],
    ]);
    expect(res.body.added).toEqual([]);
    expect(res.body.workspaceAdmins.map((w: any) => w.userId)).toEqual([f.owner.userId]);
    expect(res.body.directory).toHaveLength(5);
    expect(res.body.you).toEqual({ userId: f.lead.userId, role: "space_admin" });
  });

  it("refuses a member who doesn't run the space (403) and an outsider (404)", async () => {
    const f = await fixture();
    expect((await req(f.mate, "GET", base(f))).status).toBe(403);
    expect((await req(f.stranger, "GET", base(f))).body.code).toBe("not_found");
    expect((await req(f.mate, "POST", base(f), { userId: f.mate.userId })).status).toBe(403);
    expect((await req(f.owner, "GET", `/orgs/${f.org}/spaces/nope/admins`)).status).toBe(404);
  });

  it("a space admin adds another, who can then run the space and its knowledge base", async () => {
    const f = await fixture();
    expect(await canManageKnowledgeBase(f.other.userId, { orgId: f.org, groupId: f.team })).toBeNull();
    const add = await req(f.lead, "POST", base(f), { userId: f.other.userId });
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect(add.body.changed).toBe(true);
    expect(add.body.added).toMatchObject([{ userId: f.other.userId, addedBy: { userId: f.lead.userId } }]);
    expect(await spaceRole(f.other.userId, f.org, f.team)).toBe("space_admin");
    expect(await canManageKnowledgeBase(f.other.userId, { orgId: f.org, groupId: f.team })).toBe("lead");
    expect((await req(f.other, "GET", `/knowledge-bases/${f.kb}/settings`)).status).toBe(200);
    // …and add someone else in turn, by email.
    const byEmail = await req(f.other, "POST", base(f), { userId: f.mate.email.toUpperCase() });
    expect(byEmail.status, JSON.stringify(byEmail.body)).toBe(200);
    expect(byEmail.body.added.map((a: any) => a.userId)).toEqual([f.other.userId, f.mate.userId]);
    // Adding again changes nothing.
    expect((await req(f.lead, "POST", base(f), { userId: f.other.userId })).body.changed).toBe(false);
    const { rows } = await pool.query("SELECT action FROM admin_audit WHERE org_id = $1 ORDER BY id", [f.org]);
    expect(rows.map((r) => r.action)).toEqual(["space_admin.add", "space_admin.add"]);
  });

  it("running a space grants no reading", async () => {
    const f = await fixture();
    // The page is readable only through the team's folder grant.
    expect(await effectivePermission(f.other.userId, f.page)).toBe("none");
    await req(f.owner, "POST", base(f), { userId: f.other.userId });
    expect(await effectivePermission(f.other.userId, f.page)).toBe("none");
  });

  it("removes an added admin but never a built-in one", async () => {
    const f = await fixture();
    await req(f.owner, "POST", base(f), { userId: f.other.userId });
    const builtIn = await req(f.other, "DELETE", `${base(f)}/${f.lead.userId}`);
    expect(builtIn.status).toBe(400);
    expect(builtIn.body.code).toBe("built_in_admin");
    const rm = await req(f.steward, "DELETE", `${base(f)}/${f.other.userId}`);
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);
    expect(rm.body.changed).toBe(true);
    expect(rm.body.added).toEqual([]);
    expect(await spaceRole(f.other.userId, f.org, f.team)).toBeNull();
    // Gone already: nothing to do.
    expect((await req(f.owner, "DELETE", `${base(f)}/${f.other.userId}`)).body.changed).toBe(false);
  });

  it("refuses someone outside the workspace and a full list", async () => {
    const f = await fixture();
    const out = await req(f.lead, "POST", base(f), { userId: f.stranger.userId });
    expect(out.status).toBe(400);
    expect(out.body.code).toBe("not_a_member");
    const ids: string[] = [];
    for (let i = 0; i < MAX_SPACE_ADMINS; i++) {
      const u = await signUp(`n${i}-${randomUUID()}@sa.test`);
      await seedMember(f.org, u.userId, "member");
      ids.push(u.userId);
    }
    await pool.query(
      `INSERT INTO space_admins (group_id, org_id, user_id) SELECT $1, $2, unnest($3::text[])`,
      [f.team, f.org, ids],
    );
    const full = await req(f.lead, "POST", base(f), { userId: f.other.userId });
    expect(full.status).toBe(409);
    expect(full.body.code).toBe("too_many_admins");
  });

  it("leaving the workspace ends being a space admin, and a deleted group has no space", async () => {
    const f = await fixture();
    await req(f.owner, "POST", base(f), { userId: f.other.userId });
    const left = await req(f.owner, "DELETE", `/orgs/${f.org}/members/${f.other.userId}`);
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    const { rows } = await pool.query("SELECT 1 FROM space_admins WHERE user_id = $1", [f.other.userId]);
    expect(rows).toHaveLength(0);
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [f.team]);
    expect((await req(f.owner, "GET", base(f))).status).toBe(404);
    expect(await spaceRole(f.steward.userId, f.org, f.team)).toBeNull();
  });

  it("the team's lead from the tree can manage the knowledge base, not only stewards", async () => {
    const f = await fixture();
    expect(await canManageKnowledgeBase(f.lead.userId, { orgId: f.org, groupId: f.team })).toBe("lead");
    expect(await canManageKnowledgeBase(f.mate.userId, { orgId: f.org, groupId: f.team })).toBeNull();
    // The company knowledge base stays the workspace admins' alone.
    expect(await canManageKnowledgeBase(f.lead.userId, { orgId: f.org, groupId: null })).toBeNull();
    expect(await canManageKnowledgeBase(f.owner.userId, { orgId: f.org, groupId: null })).toBe("admin");
  });

  it("MCP: a space admin lists, adds and removes; an agent token may list but not change", async () => {
    const f = await fixture();
    const leadToken = (await createMcpToken({ userId: f.lead.userId, organizationId: f.org }, "l")).token;
    const list = await call(leadToken, "list_space_admins", { spaceId: f.team });
    expect(list.isError, list.text).toBe(false);
    expect(list.data.builtIn.map((b: any) => b.userId)).toEqual([f.lead.userId, f.steward.userId]);
    const add = await call(leadToken, "add_space_admin", { spaceId: f.team, person: f.other.email });
    expect(add.isError, add.text).toBe(false);
    expect(add.data.added.map((a: any) => a.userId)).toEqual([f.other.userId]);
    const builtIn = await call(leadToken, "remove_space_admin", { spaceId: f.team, person: f.steward.userId });
    expect(builtIn.isError).toBe(true);
    const rm = await call(leadToken, "remove_space_admin", { spaceId: f.team, person: f.other.userId });
    expect(rm.isError, rm.text).toBe(false);
    expect(rm.data.added).toEqual([]);

    const mateToken = (await createMcpToken({ userId: f.mate.userId, organizationId: f.org }, "m")).token;
    expect((await call(mateToken, "list_space_admins", { spaceId: f.team })).isError).toBe(true);

    const participantId = await seedAgentParticipant(f.org, "Ops agent", f.lead.userId);
    const agentToken = (
      await createAgentToken({
        organizationId: f.org,
        mintedBy: f.lead.userId,
        participantId,
        name: "ops",
        scopes: [{ resourceType: "vault", resourceId: f.org, permission: "edit" }],
      })
    ).token;
    expect((await call(agentToken, "list_space_admins", { spaceId: f.team })).isError).toBe(false);
    const viaAgent = await call(agentToken, "add_space_admin", { spaceId: f.team, person: f.other.userId });
    expect(viaAgent.isError).toBe(true);
    expect(await spaceRole(f.other.userId, f.org, f.team)).toBeNull();
  });

  it("an add is checked again under the locks, and a row left from a race does not survive a rejoin", async () => {
    const f = await fixture();
    // The adder no longer runs the space by the time the add takes the locks.
    const refused = await addSpaceAdmin(f.org, f.team, f.other.userId, f.mate.userId);
    expect(refused).toMatchObject({ ok: false, status: 403, code: "not_allowed" });
    // A removal is checked under the same locks, so a self-add queued behind it is refused afterwards.
    await addSpaceAdmin(f.org, f.team, f.mate.userId, f.lead.userId);
    // Whichever runs first, the removal is the last word.
    const [removed] = await Promise.all([
      removeSpaceAdmin(f.org, { id: f.team, name: "GTM Ops" }, f.mate.userId, f.lead.userId),
      new Promise((r) => setTimeout(r, 20)).then(() => addSpaceAdmin(f.org, f.team, f.mate.userId, f.mate.userId)),
    ]);
    expect(removed).toMatchObject({ ok: true, changed: true });
    expect(await spaceRole(f.mate.userId, f.org, f.team)).toBeNull();
    expect(await removeSpaceAdmin(f.org, { id: f.team, name: "GTM Ops" }, f.lead.userId, f.mate.userId)).toMatchObject({
      status: 403,
    });
    // A row written for someone while they were out is cleared when they come back.
    await pool.query("INSERT INTO space_admins (group_id, org_id, user_id, added_by) VALUES ($1, $2, $3, $4)", [
      f.team,
      f.org,
      f.other.userId,
      f.owner.userId,
    ]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await clearGroupRowsForRejoin(client, f.org, f.other.userId);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await spaceRole(f.other.userId, f.org, f.team)).toBeNull();
  });
});
