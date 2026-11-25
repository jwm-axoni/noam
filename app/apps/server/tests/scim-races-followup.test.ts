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
 * Follow-up to PR #58: the two races Codex found. A SCIM DELETE racing an
 * `active: true` never leaves a member with no SCIM record, and a group grant
 * waits for a membership write's group lock.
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

async function isMember(org: string, userId: string) {
  const r = await pool.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, userId]);
  return r.rows.length > 0;
}
async function scimRow(org: string, userId: string) {
  const r = await pool.query("SELECT 1 FROM scim_users WHERE org_id = $1 AND user_id = $2", [org, userId]);
  return r.rows.length > 0;
}

describe("SCIM races", () => {
  it("a DELETE racing active:true never leaves a member without a SCIM record", async () => {
    for (let i = 0; i < 15; i++) {
      await resetDb();
      const a = await setup(`del${i}`);
      const u = await signUp(`gone-${i}@example.com`);
      const id = await provision(a, u.email);
      expect((await scim(a.token, "PATCH", `${USERS}/${id}`, activeOp(false))).status).toBe(200);
      const [del] = await Promise.all([
        scim(a.token, "DELETE", `${USERS}/${id}`),
        scim(a.token, "PATCH", `${USERS}/${id}`, activeOp(true)),
      ]);
      expect([204, 409]).toContain(del.status);
      if (!(await scimRow(a.org, u.userId))) expect(await isMember(a.org, u.userId)).toBe(false);
    }
  });

  it("a group grant waits for a membership write's group lock", async () => {
    const a = await setup("lock");
    const folder = await seedFolder(a.vault, null, "Sales", "Sales");
    const sales = await group(a, "Sales", "department");
    const held = await pool.connect();
    try {
      await held.query("BEGIN");
      await held.query("SELECT 1 FROM groups WHERE id = $1 FOR UPDATE", [sales]);
      const pending = req(a.owner, "POST", "/api/shares", folderGrant(folder, "group", sales, "edit"));
      await new Promise((r) => setTimeout(r, 300));
      const before = await pool.query("SELECT 1 FROM shares WHERE principal_id = $1", [sales]);
      expect(before.rows).toHaveLength(0);
      await held.query("COMMIT");
      expect((await pending).status).toBe(201);
    } finally {
      held.release();
    }
  });

  it("a department move waits for a grant holding the department it leaves", async () => {
    const a = await setup("leave");
    const u = await signUp("mover-leave@example.com");
    await provision(a, u.email);
    const sales = await group(a, "Sales", "department", [u.userId]);
    const hr = await group(a, "HR", "department");
    const held = await pool.connect();
    try {
      // Stand in for a share POST to Sales: it holds Sales' row lock until it commits.
      await held.query("BEGIN");
      await held.query("SELECT 1 FROM groups WHERE id = $1 FOR UPDATE", [sales]);
      const move = scim(a.token, "PATCH", `/Groups/${hr}`, {
        Operations: [{ op: "add", path: "members", value: [{ value: u.userId }] }],
      });
      await new Promise((r) => setTimeout(r, 300));
      const mid = await pool.query("SELECT group_id FROM group_members WHERE user_id = $1", [u.userId]);
      expect(mid.rows.map((r) => r.group_id)).toEqual([sales]);
      await held.query("COMMIT");
      expect((await move).status).toBe(200);
    } finally {
      held.release();
    }
    const after = await pool.query("SELECT group_id FROM group_members WHERE user_id = $1", [u.userId]);
    expect(after.rows.map((r) => r.group_id)).toEqual([hr]);
  });
});
