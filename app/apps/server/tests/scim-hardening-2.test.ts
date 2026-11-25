import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { stewardCapFor } from "../src/groups/store.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { USERS } from "../src/scim/service.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import {
  seedFolder,
  seedItemPrivate,
  seedLock,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
  sealVault,
} from "./helpers/seed.js";

/**
 * PR #58 fix round 2: steward reach (item-Private, locks, department
 * membership, own rows only, atomic writes), reactivation and role restore,
 * idempotent deactivation, and the team-access refusal over group grants.
 * The pool-exhaustion deadlock has its own file (it needs a tiny pool):
 * scim-pool-deadlock.test.ts.
 */

const rec = recordingAppDeps();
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
const deactivateOp = { Operations: [{ op: "replace", path: "active", value: false }] };
const activateOp = { Operations: [{ op: "replace", path: "active", value: true }] };

interface Org {
  org: string;
  vault: string;
  owner: TestUser;
  token: string;
}
async function setup(tag: string, opts: { sealed?: boolean } = { sealed: true }): Promise<Org> {
  const owner = await signUp(`owner-${tag}@example.com`);
  const org = await seedOrg("Sample Co", `sample-co-${tag}`);
  await seedMember(org, owner.userId, "owner");
  const vault = await seedVault(org);
  if (opts.sealed) await sealVault(org);
  const res = await req(owner, "POST", `/api/orgs/${org}/scim-tokens`, { name: "IdP" });
  return { org, vault, owner, token: (await json(res)).token };
}
async function provision(o: Org, email: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await scim(o.token, "POST", USERS, { userName: email, emails: [{ value: email, primary: true }], ...extra });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}
async function group(o: Org, displayName: string, kind: "department" | "group", members: string[] = []) {
  const res = await scim(o.token, "POST", "/Groups", {
    displayName,
    members: members.map((value) => ({ value })),
    [EXT]: { kind },
  });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}
function grantBody(resourceId: string, principalType: string, principalId: string | undefined, permission: string) {
  return { resourceType: "folder", resourceId, principalType, ...(principalId ? { principalId } : {}), permission };
}
async function isMember(org: string, userId: string) {
  const { rows } = await pool.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, userId]);
  return rows.length > 0;
}
async function sessionWorks(u: TestUser) {
  return (await req(u, "GET", "/api/invitations/mine")).status !== 401;
}
async function shareRow(folder: string, principalId: string) {
  const { rows } = await pool.query<{ id: string; permission: string; created_by: string | null }>(
    "SELECT id, permission, created_by FROM shares WHERE resource_id = $1 AND principal_id = $2",
    [folder, principalId],
  );
  return rows[0] ?? null;
}
/** Wait until some backend of the server's pool is blocked on a row lock. */
async function waitForLockWait(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
    );
    if (rows.length) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no backend ever waited on the lock");
}

/** A Sales department with `deptPermission` on a Sales folder, and a steward in it. */
async function stewardSetup(tag: string, deptPermission: "view" | "edit" = "edit") {
  const a = await setup(tag);
  const steward = await signUp(`steward-${tag}@example.com`);
  const stewardId = await provision(a, steward.email);
  const colleague = await provision(a, `colleague-${tag}@example.com`);
  const colleague2 = await provision(a, `colleague2-${tag}@example.com`);
  const folder = await seedFolder(a.vault, null, "Sales", "Sales");
  const note = await seedNote(a.vault, folder, "Sales/Plan.md");
  const sales = await group(a, "Sales", "department", [stewardId]);
  expect(
    (await req(a.owner, "POST", "/api/shares", grantBody(folder, "group", sales, deptPermission))).status,
  ).toBe(201);
  expect((await req(a.owner, "PUT", `/api/orgs/${a.org}/groups/${sales}/stewards`, { userIds: [stewardId] })).status).toBe(
    200,
  );
  return { a, steward, stewardId, colleague, colleague2, folder, note, sales };
}

afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  rec.reset();
});

describe("fix 1: a steward's cap is the department grant's EFFECTIVE worth", () => {
  it("manages nothing on an item an admin set Private", async () => {
    const s = await stewardSetup("p1");
    await seedItemPrivate(s.a.org, "folder", s.folder);
    // The department grant is dropped by item-Private, for reading...
    expect(await effectivePermission(s.colleague, s.note)).toBe("none");
    // ...so it confers no management either.
    expect(await stewardCapFor(s.stewardId, s.a.org, null, [s.folder])).toBe("none");
    const res = await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"));
    expect(res.status).toBe(403);
    expect(await shareRow(s.folder, s.colleague)).toBeNull();
    expect(await effectivePermission(s.colleague, s.note)).toBe("none");
  });

  it("grants at most view under a lock, even from an edit department", async () => {
    const s = await stewardSetup("p2", "edit");
    await seedLock(s.a.org, "folder", s.folder, { type: "org" });
    expect(await stewardCapFor(s.stewardId, s.a.org, null, [s.folder])).toBe("view");
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "edit"))).status).toBe(403);
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"))).status).toBe(201);
  });
});

describe("fix 2: stewardship ends with department membership", () => {
  it("a move to another department deletes the steward row in the same write", async () => {
    const s = await stewardSetup("m1");
    const hr = await group(s.a, "HR", "department");
    const res = await scim(s.a.token, "PATCH", `/Groups/${hr}`, {
      Operations: [{ op: "add", path: "members", value: [{ value: s.stewardId }] }],
    });
    expect(res.status).toBe(200);
    const { rows } = await pool.query("SELECT 1 FROM group_stewards WHERE user_id = $1", [s.stewardId]);
    expect(rows).toHaveLength(0);
    expect(await stewardCapFor(s.stewardId, s.a.org, null, [s.folder])).toBe("none");
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"))).status).toBe(403);
    // Coming back to Sales does not resurrect it: an admin has to appoint again.
    await scim(s.a.token, "PATCH", `/Groups/${s.sales}`, {
      Operations: [{ op: "add", path: "members", value: [{ value: s.stewardId }] }],
    });
    expect(await stewardCapFor(s.stewardId, s.a.org, null, [s.folder])).toBe("none");
  });

  it("a removal from the department deletes it too", async () => {
    const s = await stewardSetup("m2");
    await scim(s.a.token, "PATCH", `/Groups/${s.sales}`, {
      Operations: [{ op: "remove", path: `members[value eq "${s.stewardId}"]` }],
    });
    const { rows } = await pool.query("SELECT 1 FROM group_stewards WHERE user_id = $1", [s.stewardId]);
    expect(rows).toHaveLength(0);
  });

  it("only a member of the department can be appointed, and a stale row confers nothing", async () => {
    const s = await stewardSetup("m3");
    // An org member who is NOT in Sales.
    const res = await req(s.a.owner, "PUT", `/api/orgs/${s.a.org}/groups/${s.sales}/stewards`, {
      userIds: [s.stewardId, s.colleague],
    });
    expect(res.status).toBe(400);
    expect((await json(res)).outsiders).toEqual([s.colleague]);
    const { rows } = await pool.query("SELECT user_id FROM group_stewards WHERE group_id = $1", [s.sales]);
    expect(rows.map((r) => r.user_id)).toEqual([s.stewardId]); // nothing written
    // A steward row without the membership (written behind the API's back)
    // is inert: the cap re-checks membership on every use.
    await pool.query("DELETE FROM group_members WHERE user_id = $1", [s.stewardId]);
    await pool.query("INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
      s.sales,
      s.a.org,
      s.stewardId,
    ]);
    expect(await stewardCapFor(s.stewardId, s.a.org, null, [s.folder])).toBe("none");
  });
});

describe("fix 3: a steward changes and removes only rows they created", () => {
  it("cannot overwrite or delete an admin's grant, or a row with no recorded creator", async () => {
    const s = await stewardSetup("c1", "edit");
    expect((await req(s.a.owner, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"))).status).toBe(201);
    const adminRow = (await shareRow(s.folder, s.colleague))!;
    expect(adminRow.created_by).toBe(s.a.owner.userId);

    const over = await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "edit"));
    expect(over.status).toBe(403);
    expect((await shareRow(s.folder, s.colleague))!.permission).toBe("view");
    expect((await req(s.steward, "DELETE", `/api/shares/${adminRow.id}`)).status).toBe(403);
    expect(await shareRow(s.folder, s.colleague)).not.toBeNull();

    // No creator recorded (pre-030 rows, seeds): treated as admin-made.
    const legacy = await seedShare(s.a.org, "folder", s.folder, s.colleague2, "view");
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague2, "edit"))).status).toBe(403);
    expect((await req(s.steward, "DELETE", `/api/shares/${legacy}`)).status).toBe(403);
    expect((await shareRow(s.folder, s.colleague2))!.permission).toBe("view");
  });

  it("can change and remove their own grant", async () => {
    const s = await stewardSetup("c2", "edit");
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"))).status).toBe(201);
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "edit"))).status).toBe(201);
    const own = (await shareRow(s.folder, s.colleague))!;
    expect(own).toMatchObject({ permission: "edit", created_by: s.stewardId });
    expect((await req(s.steward, "DELETE", `/api/shares/${own.id}`)).status).toBe(200);
    expect(await shareRow(s.folder, s.colleague)).toBeNull();
  });
});

describe("fix 8: the steward's write and its lock/block check are one statement", () => {
  it("an admin's lock committed while the steward's upsert waits is not overwritten", async () => {
    const s = await stewardSetup("a1", "edit");
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"))).status).toBe(201);
    const own = (await shareRow(s.folder, s.colleague))!;

    const admin = await pool.connect();
    let res: Response;
    try {
      await admin.query("BEGIN");
      await admin.query("UPDATE shares SET permission = 'locked' WHERE id = $1", [own.id]);
      const pending = req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "edit"));
      await waitForLockWait();
      await admin.query("COMMIT");
      res = await pending;
    } finally {
      admin.release();
    }
    expect(res.status).toBe(403);
    expect((await shareRow(s.folder, s.colleague))!.permission).toBe("locked");
  });

  it("an admin's lock committed while the steward's delete waits is not deleted", async () => {
    const s = await stewardSetup("a2", "edit");
    expect((await req(s.steward, "POST", "/api/shares", grantBody(s.folder, "user", s.colleague, "view"))).status).toBe(201);
    const own = (await shareRow(s.folder, s.colleague))!;

    const admin = await pool.connect();
    let res: Response;
    try {
      await admin.query("BEGIN");
      await admin.query("UPDATE shares SET permission = 'locked' WHERE id = $1", [own.id]);
      const pending = req(s.steward, "DELETE", `/api/shares/${own.id}`);
      await waitForLockWait();
      await admin.query("COMMIT");
      res = await pending;
    } finally {
      admin.release();
    }
    expect(res.status).toBe(403);
    expect((await shareRow(s.folder, s.colleague))!.permission).toBe("locked");
  });
});

describe("fix 4: reactivation does not pull in another org's person", () => {
  it("refuses active:true for someone who joined another org after deactivation", async () => {
    const a = await setup("r1");
    const b = await setup("r1b");
    const id = await provision(a, "mover@example.com");
    await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp);
    await seedMember(b.org, id, "member"); // now B's person
    const res = await scim(a.token, "PATCH", `${USERS}/${id}`, activateOp);
    expect(res.status).toBe(409);
    expect((await json(res)).scimType).toBe("uniqueness");
    expect(await isMember(a.org, id)).toBe(false);
    // PUT states active:true too, and is refused the same way.
    const put = await scim(a.token, "PUT", `${USERS}/${id}`, { userName: "mover@example.com", active: true });
    expect(put.status).toBe(409);
    expect(await isMember(a.org, id)).toBe(false);
  });

  it("re-adds someone who was in the same other orgs when deactivated, or is in none", async () => {
    const a = await setup("r2");
    const b = await setup("r2b");
    const both = await signUp("both@example.com");
    await seedMember(a.org, both.userId, "member");
    await seedMember(b.org, both.userId, "member");
    const id = await provision(a, both.email);
    await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp);
    expect((await scim(a.token, "PATCH", `${USERS}/${id}`, activateOp)).status).toBe(200);
    expect(await isMember(a.org, id)).toBe(true);

    const solo = await provision(a, "solo@example.com");
    await scim(a.token, "PATCH", `${USERS}/${solo}`, deactivateOp);
    expect((await scim(a.token, "PATCH", `${USERS}/${solo}`, activateOp)).status).toBe(200);
    expect(await isMember(a.org, solo)).toBe(true);
  });

  it("deactivating a linked account that belongs to no org leaves its sessions alone", async () => {
    const a = await setup("r3");
    const loner = await signUp("loner@example.com");
    expect(await sessionWorks(loner)).toBe(true);
    const id = await provision(a, loner.email, { active: false });
    expect(id).toBe(loner.userId);
    expect(await sessionWorks(loner)).toBe(true);
    await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp);
    expect(await sessionWorks(loner)).toBe(true);
    await scim(a.token, "DELETE", `${USERS}/${id}`);
    expect(await sessionWorks(loner)).toBe(true);
  });

  it("but does sign out an account this org's SCIM client created", async () => {
    const a = await setup("r4");
    const id = await provision(a, "made@example.com", { active: false });
    await pool.query(
      `INSERT INTO session (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval '1 day', now())`,
      [`s-${id}`, `t-${id}`, id],
    );
    await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp);
    const { rows } = await pool.query(`SELECT 1 FROM session WHERE "userId" = $1`, [id]);
    expect(rows).toHaveLength(0);
  });
});

describe("fix 5: reactivation restores the role", () => {
  it("an admin deactivated and reactivated is an admin again", async () => {
    const a = await setup("o1");
    const id = await provision(a, "lead@example.com");
    await pool.query(`UPDATE member SET role = 'admin' WHERE "organizationId" = $1 AND "userId" = $2`, [a.org, id]);
    await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp);
    // A second deactivation must not forget it.
    await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp);
    expect((await scim(a.token, "PATCH", `${USERS}/${id}`, activateOp)).status).toBe(200);
    const { rows } = await pool.query(`SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [a.org, id]);
    expect(rows[0].role).toBe("admin");
  });
});

describe("fix 7: deactivation is idempotent and always runs", () => {
  async function handRemoved(tag: string) {
    const a = await setup(tag);
    const id = await provision(a, `gone-${tag}@example.com`);
    const folder = await seedFolder(a.vault, null, "Ops", "Ops");
    await seedShare(a.org, "folder", folder, id, "edit");
    await createMcpToken({ userId: id, organizationId: a.org }, "run");
    await pool.query(
      `INSERT INTO session (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval '1 day', now())`,
      [`s-${id}`, `t-${id}`, id],
    );
    // An admin removes the member row by hand; nothing else is cleaned.
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [a.org, id]);
    return { a, id };
  }
  async function leftovers(id: string) {
    const t = await pool.query("SELECT 1 FROM mcp_tokens WHERE user_id = $1", [id]);
    const s = await pool.query(`SELECT 1 FROM session WHERE "userId" = $1`, [id]);
    const g = await pool.query("SELECT 1 FROM shares WHERE principal_id = $1", [id]);
    return { tokens: t.rows.length, sessions: s.rows.length, shares: g.rows.length };
  }

  it("PATCH active:false on an already-inactive user finishes the cleanup", async () => {
    const { a, id } = await handRemoved("d1");
    const before = await json(await scim(a.token, "GET", `${USERS}/${id}`));
    expect(before.active).toBe(false); // derived: no member row
    expect((await scim(a.token, "PATCH", `${USERS}/${id}`, deactivateOp)).status).toBe(200);
    expect(await leftovers(id)).toEqual({ tokens: 0, sessions: 0, shares: 0 });
  });

  it("PUT active:false does too", async () => {
    const { a, id } = await handRemoved("d2");
    const put = await scim(a.token, "PUT", `${USERS}/${id}`, { userName: "gone-d2@example.com", active: false });
    expect(put.status).toBe(200);
    expect(await leftovers(id)).toEqual({ tokens: 0, sessions: 0, shares: 0 });
  });
});

describe("team-access refuses to clear group grants silently", () => {
  it("409 group_overrides_present with the counts, and writes nothing, unless clearGroupGrants", async () => {
    const a = await setup("t1", { sealed: false });
    await seedVaultGrant(a.org, "edit");
    const member = await provision(a, "m@example.com");
    const folder = await seedFolder(a.vault, null, "Ops", "Ops");
    const note = await seedNote(a.vault, folder, "Ops/Runbook.md");
    const g = await group(a, "All Staff", "group", [member]);
    await req(a.owner, "POST", "/api/shares", { resourceType: "vault", resourceId: a.org, principalType: "group", principalId: g, permission: "edit" });
    await req(a.owner, "POST", "/api/shares", grantBody(folder, "group", g, "edit"));

    const refused = await req(a.owner, "PUT", `/api/orgs/${a.org}/team-access`, { mode: "readonly" });
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({
      code: "group_overrides_present",
      groupOverrides: 2,
      counts: { folders: 1, files: 0, vault: 1 },
    });
    const { rows } = await pool.query("SELECT 1 FROM shares WHERE principal_type = 'group'");
    expect(rows).toHaveLength(2);
    expect((await json(await req(a.owner, "GET", `/api/orgs/${a.org}/team-access`))).mode).toBe("open");
    expect(rec.disconnected).toEqual([]);
    expect(await effectivePermission(member, note)).toBe("edit");

    const ok = await req(a.owner, "PUT", `/api/orgs/${a.org}/team-access`, { mode: "readonly", clearGroupGrants: true });
    expect(ok.status).toBe(200);
    expect((await json(ok)).cleared).toBe(2);
    expect(await effectivePermission(member, note)).toBe("view");
  });

  it("a vault with no group grants needs no opt-in", async () => {
    const a = await setup("t2", { sealed: false });
    expect((await req(a.owner, "PUT", `/api/orgs/${a.org}/team-access`, { mode: "readonly" })).status).toBe(200);
  });
});
