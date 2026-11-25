import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { stewardCapFor } from "../src/groups/store.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { USERS } from "../src/scim/service.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedVault, sealVault } from "./helpers/seed.js";

/**
 * PR #58 fix round 4: a manual rejoin (join code or invitation) can't bring
 * back department access the IdP or an admin took away, and an admin removal
 * racing an IdP department move neither deadlocks nor leaves a non-member in
 * a group.
 */

const userKicks: Array<{ vaultId: string; docId: string; userId: string }> = [];
const rec = recordingAppDeps({
  disconnectUserDoc: (vaultId, docId, userId) => userKicks.push({ vaultId, docId, userId }),
});
const app = createApp(rec.deps);
const EXT = "urn:noam:params:scim:schemas:extension:2.0:Group";

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}
function scim(token: string, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local/scim/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}
const json = (r: Response): Promise<any> => r.json();
const activeOp = (value: boolean) => ({ Operations: [{ op: "replace", path: "active", value }] });

interface Org {
  org: string;
  vault: string;
  owner: TestUser;
  token: string;
}
async function setup(tag: string): Promise<Org> {
  const owner = await signUp(`owner-${tag}@example.com`);
  const org = await seedOrg("Sample Co", `sample-co-${tag}`);
  await seedMember(org, owner.userId, "owner");
  const vault = await seedVault(org);
  await sealVault(org);
  const res = await req(owner, "POST", `/api/orgs/${org}/scim-tokens`, { name: "IdP" });
  return { org, vault, owner, token: (await json(res)).token };
}
async function provision(o: Org, email: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await scim(o.token, "POST", USERS, { userName: email, emails: [{ value: email, primary: true }], ...extra });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}
async function group(o: Org, displayName: string, kind: "department" | "group", members: string[] = []) {
  const res = await scim(o.token, "POST", "/Groups", { displayName, members: members.map((value) => ({ value })), [EXT]: { kind } });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}
function folderGrant(resourceId: string, principalType: string, principalId: string, permission: string) {
  return { resourceType: "folder", resourceId, principalType, principalId, permission };
}
async function sessionWorks(u: TestUser) {
  return (await req(u, "GET", "/api/invitations/mine")).status !== 401;
}
async function groupRowsOf(userId: string) {
  const m = await pool.query("SELECT 1 FROM group_members WHERE user_id = $1", [userId]);
  const s = await pool.query("SELECT 1 FROM group_stewards WHERE user_id = $1", [userId]);
  return { members: m.rows.length, stewards: s.rows.length };
}

/** A sealed vault whose Sales folder only the Sales department (edit) reaches, and a steward of it. */
async function salesWithSteward(tag: string, viaScim: boolean) {
  const a = await setup(tag);
  const steward = await signUp(`steward-${tag}@example.com`);
  if (viaScim) await provision(a, steward.email);
  else await seedMember(a.org, steward.userId, "member");
  const folder = await seedFolder(a.vault, null, "Sales", "Sales");
  const note = await seedNote(a.vault, folder, "Sales/Plan.md");
  const sales = await group(a, "Sales", "department", [steward.userId]);
  expect((await req(a.owner, "POST", "/api/shares", folderGrant(folder, "group", sales, "edit"))).status).toBe(201);
  expect((await req(a.owner, "PUT", `/api/orgs/${a.org}/groups/${sales}/stewards`, { userIds: [steward.userId] })).status).toBe(200);
  expect(await stewardCapFor(steward.userId, a.org, null, [folder])).toBe("edit");
  return { a, steward, folder, note, sales };
}

afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  rec.reset();
  userKicks.length = 0;
});

async function joinCode(o: Org): Promise<string> {
  return (await json(await req(o.owner, "GET", "/api/orgs/join-code"))).code as string;
}
async function isMember(org: string, userId: string) {
  const r = await pool.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, userId]);
  return r.rows.length > 0;
}

describe("rejoin gates", () => {
  it("an IdP-deactivated person can't rejoin by join code, and their department grant stays dark", async () => {
    const s = await salesWithSteward("r1", true);
    expect((await scim(s.a.token, "PATCH", `${USERS}/${s.steward.userId}`, activeOp(false))).status).toBe(200);
    const res = await req(s.steward, "POST", "/api/orgs/join", { code: await joinCode(s.a) });
    expect(res.status).toBe(403);
    expect((await json(res)).error).toBe("scim_deactivated");
    expect(await isMember(s.a.org, s.steward.userId)).toBe(false);
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("none");
    // The IdP is still the way back.
    expect((await scim(s.a.token, "PATCH", `${USERS}/${s.steward.userId}`, activeOp(true))).status).toBe(200);
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("edit");
  });

  it("an IdP-deactivated person can't come back through an invitation either", async () => {
    const s = await salesWithSteward("r2", true);
    expect((await scim(s.a.token, "PATCH", `${USERS}/${s.steward.userId}`, activeOp(false))).status).toBe(200);
    const invId = randomUUID();
    await pool.query(
      `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
       VALUES ($1, $2, $3, 'member', 'pending', now() + interval '1 day', $4, now())`,
      [invId, s.a.org, s.steward.email, s.a.owner.userId],
    );
    const res = await req(s.steward, "POST", "/api/auth/organization/accept-invitation", { invitationId: invId });
    expect(res.status).toBe(403);
    expect(await isMember(s.a.org, s.steward.userId)).toBe(false);
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("none");
  });

  it("an invitation rejoin of an active person starts with no group rows", async () => {
    const s = await salesWithSteward("r3", true);
    expect((await req(s.a.owner, "DELETE", `/api/orgs/${s.a.org}/members/${s.steward.userId}`)).status).toBe(200);
    // The IdP re-sends the department while they're out.
    expect(
      (await scim(s.a.token, "PATCH", `/Groups/${s.sales}`, { Operations: [{ op: "add", path: "members", value: [{ value: s.steward.userId }] }] })).status,
    ).toBe(200);
    const invId = randomUUID();
    await pool.query(
      `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
       VALUES ($1, $2, $3, 'member', 'pending', now() + interval '1 day', $4, now())`,
      [invId, s.a.org, s.steward.email, s.a.owner.userId],
    );
    const res = await req(s.steward, "POST", "/api/auth/organization/accept-invitation", { invitationId: invId });
    expect(res.status).toBe(200);
    expect(await isMember(s.a.org, s.steward.userId)).toBe(true);
    expect(await groupRowsOf(s.steward.userId)).toEqual({ members: 0, stewards: 0 });
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("none");
  });

  it("a join-code rejoin after an admin removal ignores a department the IdP re-sent meanwhile", async () => {
    const s = await salesWithSteward("r4", true);
    expect((await req(s.a.owner, "DELETE", `/api/orgs/${s.a.org}/members/${s.steward.userId}`)).status).toBe(200);
    expect(
      (await scim(s.a.token, "PATCH", `/Groups/${s.sales}`, { Operations: [{ op: "add", path: "members", value: [{ value: s.steward.userId }] }] })).status,
    ).toBe(200);
    expect((await req(s.steward, "POST", "/api/orgs/join", { code: await joinCode(s.a) })).status).toBeLessThan(300);
    expect(await groupRowsOf(s.steward.userId)).toEqual({ members: 0, stewards: 0 });
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("none");
    // A later IdP assignment, made while they ARE a member, is honoured.
    expect(
      (await scim(s.a.token, "PATCH", `/Groups/${s.sales}`, { Operations: [{ op: "add", path: "members", value: [{ value: s.steward.userId }] }] })).status,
    ).toBe(200);
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("edit");
  });

  it("accepting a stale invitation while already a member keeps the department rows", async () => {
    const s = await salesWithSteward("r5", true);
    const invId = randomUUID();
    await pool.query(
      `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
       VALUES ($1, $2, $3, 'member', 'pending', now() + interval '1 day', $4, now())`,
      [invId, s.a.org, s.steward.email, s.a.owner.userId],
    );
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("edit");
    await req(s.steward, "POST", "/api/auth/organization/accept-invitation", { invitationId: invId });
    expect(await isMember(s.a.org, s.steward.userId)).toBe(true);
    expect(await groupRowsOf(s.steward.userId)).toEqual({ members: 1, stewards: 1 });
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("edit");
  });

  it("an admin removal racing an IdP department move never fails (smoke test)", async () => {
    for (let i = 0; i < 12; i++) {
      await resetDb();
      const a = await setup(`race${i}`);
      const u = await signUp(`mover-${i}@example.com`);
      await provision(a, u.email);
      const d1 = await group(a, "Sales", "department", [u.userId]);
      const d2 = await group(a, "HR", "department");
      void d1;
      const [del, patch] = await Promise.all([
        req(a.owner, "DELETE", `/api/orgs/${a.org}/members/${u.userId}`),
        scim(a.token, "PATCH", `/Groups/${d2}`, { Operations: [{ op: "add", path: "members", value: [{ value: u.userId }] }] }),
      ]);
      expect(del.status).toBe(200);
      expect(patch.status).toBeLessThan(500);
    }
  });
});
