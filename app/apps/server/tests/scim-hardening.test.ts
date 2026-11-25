import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { USERS } from "../src/scim/service.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import {
  seedDeny,
  seedFolder,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
  sealVault,
} from "./helpers/seed.js";

/**
 * PR #58 fix round 1: cross-org reach of a SCIM token, inactive linking,
 * the group delete/PATCH race, multi-op PATCH folding, steward limits,
 * team-access over group rows, and `active` derived from membership.
 * Each block reproduces a reported defect.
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
async function provision(o: Org, email: string, extra: Record<string, unknown> = {}): Promise<Response> {
  return scim(o.token, "POST", USERS, { userName: email, emails: [{ value: email, primary: true }], ...extra });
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
async function share(by: TestUser, body: Record<string, unknown>) {
  return req(by, "POST", "/api/shares", body);
}
async function isMember(org: string, userId: string) {
  const { rows } = await pool.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, userId]);
  return rows.length > 0;
}
async function sessionWorks(u: TestUser) {
  return (await req(u, "GET", "/api/invitations/mine")).status !== 401;
}

afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  rec.reset();
  userKicks.length = 0;
});

describe("fix 1: a SCIM token cannot reach another org's people", () => {
  it("refuses to link B's owner from A's token, and B's owner keeps name and sessions", async () => {
    const a = await setup("x1a");
    const b = await setup("x1b");
    expect(await sessionWorks(b.owner)).toBe(true);
    const res = await provision(a, b.owner.email, { displayName: "Renamed By A", active: false });
    expect(res.status).toBe(409);
    expect((await json(res)).scimType).toBe("uniqueness");
    const { rows } = await pool.query(`SELECT name FROM "user" WHERE id = $1`, [b.owner.userId]);
    expect(rows[0].name).toBe(b.owner.email.split("@")[0]);
    expect(await sessionWorks(b.owner)).toBe(true);
    const { rows: links } = await pool.query("SELECT 1 FROM scim_users WHERE user_id = $1", [b.owner.userId]);
    expect(links).toHaveLength(0);
  });

  it("links an account in no org, or already in this org", async () => {
    const a = await setup("x2");
    const loner = await signUp("loner@example.com");
    expect((await provision(a, loner.email)).status).toBe(201);
    const inA = await signUp("in-a@example.com");
    await seedMember(a.org, inA.userId, "member");
    expect((await provision(a, inA.email)).status).toBe(201);
  });

  it("for a person in two orgs, A neither renames them nor signs them out of B", async () => {
    const a = await setup("x3a");
    const b = await setup("x3b");
    const both = await signUp("both@example.com");
    await seedMember(a.org, both.userId, "member");
    const id = (await json(await provision(a, both.email))).id;
    await seedMember(b.org, both.userId, "member");

    await scim(a.token, "PATCH", `${USERS}/${id}`, {
      Operations: [{ op: "replace", path: "displayName", value: "Renamed By A" }],
    });
    const { rows } = await pool.query(`SELECT name FROM "user" WHERE id = $1`, [both.userId]);
    expect(rows[0].name).toBe("both");

    await scim(a.token, "PATCH", `${USERS}/${id}`, { Operations: [{ op: "replace", path: "active", value: false }] });
    expect(await isMember(a.org, both.userId)).toBe(false);
    expect(await isMember(b.org, both.userId)).toBe(true);
    expect(await sessionWorks(both)).toBe(true);

    // Round 3: with no membership left, a LINKED account still keeps its
    // sessions (it is the person's own; only an account this org's SCIM
    // created is signed out — scim-hardening-2/3). The membership is gone.
    const solo = await signUp("solo@example.com");
    await seedMember(a.org, solo.userId, "member");
    const soloId = (await json(await provision(a, solo.email))).id;
    await scim(a.token, "PATCH", `${USERS}/${soloId}`, { Operations: [{ op: "replace", path: "active", value: false }] });
    expect(await isMember(a.org, solo.userId)).toBe(false);
    expect(await sessionWorks(solo)).toBe(true);
  });
});

describe("fix 2: POST with active:false runs the real deactivation", () => {
  it("removes an existing member's membership and MCP tokens (a linked account keeps its sessions)", async () => {
    const a = await setup("i1");
    const worker = await signUp("worker@example.com");
    await seedMember(a.org, worker.userId, "member");
    const mcp = (await createMcpToken({ userId: worker.userId, organizationId: a.org }, "run")).token;
    const res = await provision(a, worker.email, { active: false });
    expect(res.status).toBe(201);
    expect((await json(res)).active).toBe(false);
    expect(await isMember(a.org, worker.userId)).toBe(false);
    void mcp;
    const { rows } = await pool.query("SELECT 1 FROM mcp_tokens WHERE user_id = $1", [worker.userId]);
    expect(rows).toHaveLength(0);
    // Round 3: a linked account keeps its sessions; it reaches nothing here.
    expect(await sessionWorks(worker)).toBe(true);
    expect((await req(worker, "GET", `/api/notes?vaultId=${a.vault}`)).status).toBe(403);
  });

  it("refuses to link the owner as inactive, and writes nothing", async () => {
    const a = await setup("i2");
    const res = await provision(a, a.owner.email, { active: false });
    expect(res.status).toBe(400);
    expect((await json(res)).scimType).toBe("mutability");
    expect(await isMember(a.org, a.owner.userId)).toBe(true);
    const { rows } = await pool.query("SELECT 1 FROM scim_users WHERE user_id = $1", [a.owner.userId]);
    expect(rows).toHaveLength(0);
  });
});

describe("fix 3: group DELETE and membership writes are serialized per group", () => {
  it("a DELETE waits for a transaction holding the group, then sees and kicks the member it added", async () => {
    const a = await setup("r1");
    const early = (await json(await provision(a, "early@example.com"))).id;
    const late = (await json(await provision(a, "late@example.com"))).id;
    const folder = await seedFolder(a.vault, null, "Sales", "Sales");
    const note = await seedNote(a.vault, folder, "Sales/Plan.md");
    const g = await group(a, "Sales", "department", [early]);
    expect((await share(a.owner, { resourceType: "folder", resourceId: folder, principalType: "group", principalId: g, permission: "edit" })).status).toBe(201);
    userKicks.length = 0;

    // A concurrent writer holds the group row (as any membership write does)
    // and adds `late` before committing.
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT id FROM groups WHERE id = $1 FOR UPDATE", [g]);
      let settled = false;
      const del = scim(a.token, "DELETE", `/Groups/${g}`).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false); // blocked on the lock
      await other.query(
        "INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ($1, $2, 'department', $3)",
        [g, a.org, late],
      );
      await other.query("COMMIT");
      expect((await del).status).toBe(204);
    } finally {
      other.release();
    }
    expect(await effectivePermission(late, note)).toBe("none");
    expect(userKicks).toContainEqual({ vaultId: a.vault, docId: note, userId: late });
    expect(userKicks).toContainEqual({ vaultId: a.vault, docId: note, userId: early });
  });
});

describe("fix 4: PATCH operations fold in order", () => {
  it("add then valueless remove leaves the group empty, the added user included", async () => {
    const a = await setup("p1");
    const x = (await json(await provision(a, "x@example.com"))).id;
    const y = (await json(await provision(a, "y@example.com"))).id;
    const g = await group(a, "Leads", "group", [x]);
    const res = await scim(a.token, "PATCH", `/Groups/${g}`, {
      Operations: [
        { op: "add", path: "members", value: [{ value: y }] },
        { op: "remove", path: "members" },
      ],
    });
    expect((await json(res)).members).toEqual([]);
    // And remove-then-add keeps the added one.
    const res2 = await scim(a.token, "PATCH", `/Groups/${g}`, {
      Operations: [
        { op: "add", path: "members", value: [{ value: x }] },
        { op: "remove", path: `members[value eq "${x}"]` },
        { op: "add", path: "members", value: [{ value: y }] },
      ],
    });
    expect((await json(res2)).members.map((m: any) => m.value)).toEqual([y]);
  });
});

describe("fix 5: a steward passes on their department's access and no more", () => {
  async function stewardSetup() {
    const a = await setup("st");
    const steward = await signUp("steward@example.com");
    const stewardId = (await json(await provision(a, steward.email))).id;
    const colleague = (await json(await provision(a, "colleague@example.com"))).id;
    const outsider = await signUp("outsider@example.com");
    const folder = await seedFolder(a.vault, null, "Sales", "Sales");
    const note = await seedNote(a.vault, folder, "Sales/Plan.md");
    const dept = await group(a, "Sales", "department", [stewardId]);
    await share(a.owner, { resourceType: "folder", resourceId: folder, principalType: "group", principalId: dept, permission: "view" });
    await req(a.owner, "PUT", `/api/orgs/${a.org}/groups/${dept}/stewards`, { userIds: [stewardId] });
    return { a, steward, stewardId, colleague, outsider, folder, note };
  }
  const grant = (folder: string, principalType: string, principalId: string | undefined, permission: string) => ({
    resourceType: "folder",
    resourceId: folder,
    principalType,
    ...(principalId ? { principalId } : {}),
    permission,
  });

  it("cannot grant themselves (or anyone) edit above the department's view", async () => {
    const s = await stewardSetup();
    expect((await share(s.steward, grant(s.folder, "user", s.stewardId, "edit"))).status).toBe(403);
    expect(await effectivePermission(s.stewardId, s.note)).toBe("view");
    expect((await share(s.steward, grant(s.folder, "user", s.colleague, "view"))).status).toBe(201);
  });

  it("cannot delete or overwrite an admin's per-user block, nor set one", async () => {
    const s = await stewardSetup();
    await seedDeny(s.a.org, "folder", s.folder, s.colleague);
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM shares WHERE principal_id = $1 AND permission = 'denied'",
      [s.colleague],
    );
    expect((await req(s.steward, "DELETE", `/api/shares/${rows[0].id}`)).status).toBe(403);
    expect((await share(s.steward, grant(s.folder, "user", s.colleague, "view"))).status).toBe(403);
    expect((await share(s.steward, grant(s.folder, "user", s.stewardId, "locked"))).status).toBe(403);
    const { rows: still } = await pool.query("SELECT permission FROM shares WHERE id = $1", [rows[0].id]);
    expect(still[0].permission).toBe("denied");
  });

  it("cannot share org-wide above the department's level", async () => {
    const s = await stewardSetup();
    expect((await share(s.steward, grant(s.folder, "org", undefined, "edit"))).status).toBe(403);
    expect((await share(s.steward, grant(s.folder, "org", undefined, "view"))).status).toBe(201);
  });

  it("cannot share with a user outside the org", async () => {
    const s = await stewardSetup();
    expect((await share(s.steward, grant(s.folder, "user", s.outsider.userId, "view"))).status).toBe(403);
    const { rows } = await pool.query("SELECT 1 FROM shares WHERE principal_id = $1", [s.outsider.userId]);
    expect(rows).toHaveLength(0);
  });
});

describe("fix 6: Entire vault → Private enforces over group rows", () => {
  it("lists, clears, counts and kicks group grants; the sealed vault then reads as sealed", async () => {
    const a = await setup("t6", { sealed: false });
    await seedVaultGrant(a.org, "edit");
    const member = (await json(await provision(a, "m6@example.com"))).id;
    const folder = await seedFolder(a.vault, null, "Ops", "Ops");
    const note = await seedNote(a.vault, folder, "Ops/Runbook.md");
    const g = await group(a, "All Staff", "group", [member]);
    await share(a.owner, { resourceType: "vault", resourceId: a.org, principalType: "group", principalId: g, permission: "edit" });
    await share(a.owner, { resourceType: "folder", resourceId: folder, principalType: "group", principalId: g, permission: "edit" });

    const before = await json(await req(a.owner, "GET", `/api/orgs/${a.org}/team-access`));
    expect(before.groupOverrides.map((o: any) => o.resourceType).sort()).toEqual(["folder", "vault"]);
    expect(before.overrides).toEqual([]); // the desktop's team-mode list is untouched

    rec.reset();
    // Round 2: clearing group grants is an explicit opt-in (see
    // scim-hardening-2.test.ts for the refusal without it).
    const put = await json(
      await req(a.owner, "PUT", `/api/orgs/${a.org}/team-access`, { mode: "private", clearGroupGrants: true }),
    );
    expect(put.cleared).toBe(2);
    const { rows } = await pool.query("SELECT 1 FROM shares WHERE principal_type = 'group'");
    expect(rows).toHaveLength(0);
    expect(await effectivePermission(member, note)).toBe("none");
    expect(rec.disconnected).toContainEqual({ vaultId: a.vault, docId: note });
  });

  it("reports the caller's own group edit rows as lifts under Read-only, and nobody else's", async () => {
    const a = await setup("l6", { sealed: false });
    await seedVaultGrant(a.org, "view");
    const mine = await signUp("mine@example.com");
    const mineId = (await json(await provision(a, mine.email))).id;
    const theirs = (await json(await provision(a, "theirs@example.com"))).id;
    const f1 = await seedFolder(a.vault, null, "Mine", "Mine");
    const f2 = await seedFolder(a.vault, null, "Theirs", "Theirs");
    const g1 = await group(a, "Mine", "group", [mineId]);
    const g2 = await group(a, "Theirs", "group", [theirs]);
    await share(a.owner, { resourceType: "folder", resourceId: f1, principalType: "group", principalId: g1, permission: "edit" });
    await share(a.owner, { resourceType: "folder", resourceId: f2, principalType: "group", principalId: g2, permission: "edit" });
    const locks = (await json(await req(mine, "GET", `/api/vaults/${a.vault}/locks`))).locks as any[];
    const lifts = locks.filter((l) => l.permission === "edit").map((l) => l.resource_id);
    expect(lifts).toEqual([f1]);
  });
});

describe("fix 7: `active` is membership", () => {
  it("an admin's manual removal reads as inactive, and active:true restores it", async () => {
    const a = await setup("a7");
    const id = (await json(await provision(a, "gone@example.com"))).id;
    expect((await req(a.owner, "DELETE", `/api/orgs/${a.org}/members/${id}`)).status).toBe(200);
    expect((await json(await scim(a.token, "GET", `${USERS}/${id}`))).active).toBe(false);
    const on = await scim(a.token, "PATCH", `${USERS}/${id}`, { Operations: [{ op: "replace", path: "active", value: true }] });
    expect((await json(on)).active).toBe(true);
    expect(await isMember(a.org, id)).toBe(true);
  });
});
