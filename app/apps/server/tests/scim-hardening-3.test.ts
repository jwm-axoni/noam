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
 * PR #58 fix round 3: group rows on an ordinary removal, sessions of a
 * linked account, admin ownership of a narrowed steward row, and two
 * concurrent department moves of one person. (The post-commit fail-closed
 * path needs a mocked resolver: scim-postcommit-failclosed.test.ts.)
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

describe("fix 1: leaving the org ends stewardship (and, outside SCIM, group membership)", () => {
  it("an admin removal clears both; rejoining by join code brings neither back", async () => {
    const s = await salesWithSteward("g1", false);
    expect((await req(s.a.owner, "DELETE", `/api/orgs/${s.a.org}/members/${s.steward.userId}`)).status).toBe(200);
    expect(await groupRowsOf(s.steward.userId)).toEqual({ members: 0, stewards: 0 });

    const code = (await json(await req(s.a.owner, "GET", "/api/orgs/join-code"))).code as string;
    expect((await req(s.steward, "POST", "/api/orgs/join", { code })).status).toBeLessThan(300);
    expect(await stewardCapFor(s.steward.userId, s.a.org, null, [s.folder])).toBe("none");
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("none");
    expect((await req(s.steward, "POST", "/api/shares", folderGrant(s.folder, "org", s.a.org, "view"))).status).toBe(403);
  });

  it("leaving clears both too", async () => {
    const s = await salesWithSteward("g2", false);
    expect((await req(s.steward, "POST", `/api/orgs/${s.a.org}/leave`)).status).toBe(200);
    expect(await groupRowsOf(s.steward.userId)).toEqual({ members: 0, stewards: 0 });
  });

  it("SCIM active:false ends stewardship but keeps the (inert) department membership for reactivation", async () => {
    const s = await salesWithSteward("g3", true);
    expect((await scim(s.a.token, "PATCH", `${USERS}/${s.steward.userId}`, activeOp(false))).status).toBe(200);
    expect(await groupRowsOf(s.steward.userId)).toEqual({ members: 1, stewards: 0 });
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("none"); // inert while not a member

    expect((await scim(s.a.token, "PATCH", `${USERS}/${s.steward.userId}`, activeOp(true))).status).toBe(200);
    expect(await effectivePermission(s.steward.userId, s.note)).toBe("edit"); // the department is back
    expect(await stewardCapFor(s.steward.userId, s.a.org, null, [s.folder])).toBe("none"); // stewardship is not
  });

  it("a repeated active:false on someone removed by hand clears a leftover steward row", async () => {
    const s = await salesWithSteward("g4", true);
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [s.a.org, s.steward.userId]);
    expect((await scim(s.a.token, "PATCH", `${USERS}/${s.steward.userId}`, activeOp(false))).status).toBe(200);
    expect((await groupRowsOf(s.steward.userId)).stewards).toBe(0);
  });
});

describe("fix 2: only an account this org's SCIM created is signed out", () => {
  it("linked while active, then deactivated: the person's sessions survive", async () => {
    const a = await setup("s1");
    const loner = await signUp("loner@example.com");
    expect(await provision(a, loner.email)).toBe(loner.userId); // linked, and now a member
    expect((await scim(a.token, "PATCH", `${USERS}/${loner.userId}`, activeOp(false))).status).toBe(200);
    expect(await sessionWorks(loner)).toBe(true);
  });

  it("linked inactive, activated, then deactivated: the sessions survive too", async () => {
    const a = await setup("s2");
    const loner = await signUp("loner2@example.com");
    await provision(a, loner.email, { active: false });
    expect(await sessionWorks(loner)).toBe(true);
    await scim(a.token, "PATCH", `${USERS}/${loner.userId}`, activeOp(true));
    await scim(a.token, "PATCH", `${USERS}/${loner.userId}`, activeOp(false));
    expect(await sessionWorks(loner)).toBe(true);
    await scim(a.token, "DELETE", `${USERS}/${loner.userId}`);
    expect(await sessionWorks(loner)).toBe(true);
  });
});

describe("fix 3: an admin's write takes ownership of the row", () => {
  it("a steward cannot put back a grant the owner narrowed", async () => {
    const s = await salesWithSteward("o1", false);
    const colleague = await signUp("colleague-o1@example.com");
    await seedMember(s.a.org, colleague.userId, "member");
    expect((await req(s.steward, "POST", "/api/shares", folderGrant(s.folder, "user", colleague.userId, "edit"))).status).toBe(201);
    expect((await req(s.a.owner, "POST", "/api/shares", folderGrant(s.folder, "user", colleague.userId, "view"))).status).toBe(201);
    const row = async () =>
      (
        await pool.query("SELECT id, permission, created_by FROM shares WHERE resource_id = $1 AND principal_id = $2", [
          s.folder,
          colleague.userId,
        ])
      ).rows[0];
    expect(await row()).toMatchObject({ permission: "view", created_by: s.a.owner.userId });
    expect((await req(s.steward, "POST", "/api/shares", folderGrant(s.folder, "user", colleague.userId, "edit"))).status).toBe(403);
    expect((await req(s.steward, "DELETE", `/api/shares/${(await row()).id}`)).status).toBe(403);
    expect((await row()).permission).toBe("view");
  });
});

describe("fix 4: two concurrent department moves of one person are serialized", () => {
  it("the second move reads the first one's department as prior and kicks its docs", async () => {
    const a = await setup("c1");
    const u = await provision(a, "mover@example.com");
    const depts: Record<string, { id: string; note: string }> = {};
    for (const name of ["Sales", "Support", "HR"]) {
      const folder = await seedFolder(a.vault, null, name, name);
      const note = await seedNote(a.vault, folder, `${name}/Plan.md`);
      const id = await group(a, name, "department", name === "Sales" ? [u] : []);
      expect((await req(a.owner, "POST", "/api/shares", folderGrant(folder, "group", id, "edit"))).status).toBe(201);
      depts[name] = { id, note };
    }
    userKicks.length = 0;

    // Hold the person's Sales membership row, so both moves get as far as
    // their write (each must delete it) and wait there.
    const holder = await pool.connect();
    let results: Response[];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2 FOR UPDATE", [depts.Sales.id, u]);
      const move = (to: string) =>
        scim(a.token, "PATCH", `/Groups/${depts[to].id}`, { Operations: [{ op: "add", path: "members", value: [{ value: u }] }] });
      const pending = Promise.all([move("Support"), move("HR")]);
      for (let i = 0; ; i++) {
        const { rows } = await pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        );
        if (rows[0].n >= 2) break;
        if (i > 200) throw new Error("the two moves never both waited");
        await new Promise((r) => setTimeout(r, 25));
      }
      await holder.query("COMMIT");
      results = await pending;
    } finally {
      holder.release();
    }
    expect(results.map((r) => r.status)).toEqual([200, 200]);

    const { rows } = await pool.query<{ name: string }>(
      "SELECT g.name FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = $1",
      [u],
    );
    expect(rows).toHaveLength(1);
    const finalDept = rows[0].name;
    const firstDept = finalDept === "HR" ? "Support" : "HR";
    expect(await effectivePermission(u, depts[firstDept].note)).toBe("none");
    // The department the person passed through was taken away by the second
    // move, and that move kicked them off its content.
    expect(userKicks).toContainEqual({ vaultId: a.vault, docId: depts[firstDept].note, userId: u });
    expect(userKicks).toContainEqual({ vaultId: a.vault, docId: depts.Sales.note, userId: u });
  });
});
