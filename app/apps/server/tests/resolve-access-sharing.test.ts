import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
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
 * The web Share popover's read: `GET /api/resolve-access` also returns the
 * grants that reach the resource (with names and a per-row `canChange` decided
 * by the server's own manage rules), the closest managed space, the org's
 * groups and the note's creator. Same gate as before.
 *
 * Fix round 1: membership goes only to owners/admins (a steward: their own
 * departments); canChange/canRemove follow the write routes, managed-space
 * egress included; grants an item-Private or a lock neutralises say so.
 */

const app = createApp(recordingAppDeps().deps);

afterAll(async () => {
  await pool.end();
});

async function get(user: TestUser, path: string) {
  const res = await app.fetch(new Request(`http://local/api${path}`, { headers: authHeaders(user) }));
  return { status: res.status, body: (await res.json()) as any };
}

async function userShare(org: string, type: "folder" | "file", id: string, user: string, perm: string, createdBy: string | null) {
  const sid = randomUUID();
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
     VALUES ($1, $2, $3, $4, 'user', $5, $6, $7)`,
    [sid, org, type, id, user, perm, createdBy],
  );
  return sid;
}

async function fixture() {
  const owner = await signUp("owner@share.test", "password12345", "Vault Owner");
  const steward = await signUp("steward@share.test", "password12345", "Sam Steward");
  const reader = await signUp("reader@share.test", "password12345", "Rae Reader");
  const outsider = await signUp("other@share.test", "password12345", "Oli Other");
  const org = await seedOrg("Demo", `demo-${randomUUID().slice(0, 8)}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, steward.userId, "member");
  await seedMember(org, reader.userId, "member");
  await seedMember(org, outsider.userId, "member");
  const vault = await seedVault(org);
  await seedVaultGrant(org, "view");
  const hr = await seedFolder(vault, null, "HR", "HR");
  const policies = await seedFolder(vault, hr, "Policies", "HR/Policies");
  const doc = await seedNote(vault, policies, "HR/Policies/Remote work.md", steward.userId);
  const dept = await seedGroup(org, "HR", "department");
  await seedGroupMember(dept, steward.userId);
  await pool.query(
    `INSERT INTO group_stewards (group_id, org_id, user_id) VALUES ($1, $2, $3)`,
    [dept, org, steward.userId],
  );
  await pool.query(
    `INSERT INTO managed_folders (folder_id, org_id, owner_group_id) VALUES ($1, $2, $3)`,
    [hr, org, dept],
  );
  const deptShare = await seedGroupShare(org, "folder", hr, dept, "edit");
  const byOwner = await userShare(org, "file", doc, reader.userId, "view", owner.userId);
  return { owner, steward, reader, outsider, org, vault, hr, policies, doc, dept, deptShare, byOwner };
}

describe("GET /api/resolve-access sharing detail", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("returns grants with names, the managed space and the creator", async () => {
    const f = await fixture();
    const { status, body } = await get(f.owner, `/resolve-access?resourceType=file&resourceId=${f.doc}`);
    expect(status).toBe(200);
    expect(body.createdBy).toBe(f.steward.userId);
    expect(body.managed).toMatchObject({ folderId: f.hr, name: "HR", ownerGroupId: f.dept, ownerGroupName: "HR" });
    expect(body.managed.ownerMemberIds).toEqual([f.steward.userId]);
    const dept = body.grants.find((g: any) => g.id === f.deptShare);
    expect(dept).toMatchObject({
      principalType: "group",
      principalName: "HR",
      groupKind: "department",
      inherited: true,
      folderName: "HR",
      permission: "edit",
      memberIds: [f.steward.userId],
      stewardIds: [f.steward.userId],
      canChange: true,
    });
    const person = body.grants.find((g: any) => g.id === f.byOwner);
    expect(person).toMatchObject({
      principalType: "user",
      principalName: "Rae Reader",
      inherited: false,
      createdByName: "Vault Owner",
      canChange: true,
    });
    // The vault posture is listed but never changed from a note.
    const posture = body.grants.find((g: any) => g.resourceType === "vault");
    expect(posture).toMatchObject({ principalType: "org", permission: "view", canChange: false });
    expect(body.groups).toEqual([{ id: f.dept, name: "HR", kind: "department", memberCount: 1 }]);
    expect(body.viewer).toEqual({ userId: f.owner.userId, stewardCap: null, isAdmin: true });
  });

  it("a steward may change only rows they created, at most their cap", async () => {
    const f = await fixture();
    // The note's creator is the steward here; make a note they did not write.
    const other = await seedNote(f.vault, f.policies, "HR/Policies/Leave.md", null);
    await userShare(f.org, "file", other, f.reader.userId, "view", f.owner.userId);
    const mine = await userShare(f.org, "file", other, f.outsider.userId, "view", f.steward.userId);
    const { status, body } = await get(f.steward, `/resolve-access?resourceType=file&resourceId=${other}`);
    expect(status).toBe(200);
    expect(body.viewer.stewardCap).toBe("edit");
    const byId = new Map(body.grants.map((g: any) => [g.id, g.canChange]));
    expect(byId.get(mine)).toBe(true);
    const adminRow = body.grants.find((g: any) => g.principalId === f.reader.userId);
    expect(adminRow.canChange).toBe(false);
    // The department's folder row was written by no one (admin-made).
    expect(byId.get(f.deptShare)).toBe(false);
  });

  it("keeps the gate: a plain member gets 403 and no detail", async () => {
    const f = await fixture();
    const { status, body } = await get(f.reader, `/resolve-access?resourceType=file&resourceId=${f.doc}`);
    expect(status).toBe(403);
    expect(body.grants).toBeUndefined();
  });

  it("an unmanaged note reports managed: null", async () => {
    const f = await fixture();
    const loose = await seedNote(f.vault, null, "Loose.md", f.owner.userId);
    const { body } = await get(f.owner, `/resolve-access?resourceType=file&resourceId=${loose}`);
    expect(body.managed).toBeNull();
    expect(body.grants.every((g: any) => g.resourceType === "vault")).toBe(true);
  });

  it("B1: a plain member who created a note gets counts, never membership or ungranted groups", async () => {
    const f = await fixture();
    const secret = await seedGroup(f.org, "Secret Taskforce", "department");
    await seedGroupMember(secret, f.reader.userId);
    const everyone = await seedGroup(f.org, "Everyone group", "group");
    await seedGroupMember(everyone, f.reader.userId);
    await seedGroupMember(everyone, f.steward.userId);
    await seedGroupShare(f.org, "vault", f.org, everyone, "view");
    const mine = await seedNote(f.vault, null, "Mine.md", f.outsider.userId);
    expect((await get(f.outsider, `/orgs/${f.org}/groups`)).status).toBe(403);
    const { status, body } = await get(f.outsider, `/resolve-access?resourceType=file&resourceId=${mine}`);
    expect(status).toBe(200);
    expect(body.groups).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("Secret Taskforce");
    for (const g of body.grants) {
      expect(g.memberIds).toEqual([]);
      expect(g.stewardIds).toEqual([]);
    }
    const vaultGroup = body.grants.find((g: any) => g.principalId === everyone);
    expect(vaultGroup).toMatchObject({ principalName: "Everyone group", memberCount: 2, reach: 2 });
    expect(body.viewer.isAdmin).toBe(false);
    // In the managed space too: the owning department is named, its members are not.
    const theirs = await seedNote(f.vault, f.policies, "HR/Policies/Theirs.md", f.outsider.userId);
    const managed = await get(f.outsider, `/resolve-access?resourceType=file&resourceId=${theirs}`);
    expect(managed.body.managed).toMatchObject({ ownerGroupId: f.dept, ownerGroupName: "HR", ownerMemberIds: [], ownerMemberCount: 1 });
    expect(managed.body.grants.find((g: any) => g.id === f.deptShare).memberIds).toEqual([]);
  });

  it("B1: a steward sees their own department's members, not another group's", async () => {
    const f = await fixture();
    const eng = await seedGroup(f.org, "Eng", "group");
    await seedGroupMember(eng, f.reader.userId);
    await seedGroupShare(f.org, "folder", f.hr, eng, "view");
    const other = await seedNote(f.vault, f.policies, "HR/Policies/Leave.md", null);
    const { status, body } = await get(f.steward, `/resolve-access?resourceType=file&resourceId=${other}`);
    expect(status).toBe(200);
    expect(body.grants.find((g: any) => g.id === f.deptShare).memberIds).toEqual([f.steward.userId]);
    expect(body.grants.find((g: any) => g.principalId === eng)).toMatchObject({ memberIds: [], memberCount: 1 });
    expect(body.groups.map((g: any) => g.id)).toEqual([f.dept]);
    expect(body.managed.ownerMemberIds).toEqual([f.steward.userId]);
  });

  it("B2: a creator's row for a non-owning group in a managed space is remove-only, as the routes are", async () => {
    const f = await fixture();
    const eng = await seedGroup(f.org, "Eng", "group");
    const engRow = await seedGroupShare(f.org, "file", f.doc, eng, "view");
    const audits = async () => (await pool.query(`SELECT count(*)::int AS n FROM egress_audit`)).rows[0].n;
    const before = await audits();
    // f.steward created the note, so manages it as its creator, not as a steward.
    const { body } = await get(f.steward, `/resolve-access?resourceType=file&resourceId=${f.doc}`);
    expect(body.grants.find((g: any) => g.id === engRow)).toMatchObject({ canChange: false, canRemove: true });
    expect(body.grants.find((g: any) => g.id === f.byOwner)).toMatchObject({ canChange: true, canRemove: true });
    expect(await audits()).toBe(before); // a read is not an egress attempt
    // …which is what the write routes do.
    const post = await app.fetch(
      new Request("http://local/api/shares", {
        method: "POST",
        headers: { ...authHeaders(f.steward), "content-type": "application/json" },
        body: JSON.stringify({ resourceType: "file", resourceId: f.doc, principalType: "group", principalId: eng, permission: "edit" }),
      }),
    );
    expect(post.status).toBe(403);
    expect(((await post.json()) as any).reason).toBe("share_outside_department");
    const del = await app.fetch(new Request(`http://local/api/shares/${engRow}`, { method: "DELETE", headers: authHeaders(f.steward) }));
    expect(del.status).toBeLessThan(300);
    // An owner/admin may re-grant it.
    const again = await seedGroupShare(f.org, "file", f.doc, eng, "view");
    const admin = await get(f.owner, `/resolve-access?resourceType=file&resourceId=${f.doc}`);
    expect(admin.body.grants.find((g: any) => g.id === again)).toMatchObject({ canChange: true, canRemove: true });
  });

  it("B2: a steward's own row above their cap is remove-only", async () => {
    const f = await fixture();
    const other = await seedNote(f.vault, f.policies, "HR/Policies/Leave.md", null);
    const mine = await userShare(f.org, "file", other, f.outsider.userId, "edit", f.steward.userId);
    await pool.query(`UPDATE shares SET permission = 'view' WHERE id = $1`, [f.deptShare]);
    const { body } = await get(f.steward, `/resolve-access?resourceType=file&resourceId=${other}`);
    expect(body.viewer.stewardCap).toBe("view");
    expect(body.grants.find((g: any) => g.id === mine)).toMatchObject({ canChange: false, canRemove: true });
  });

  it("B3: on an item-Private note the team and group grants let nobody in", async () => {
    const f = await fixture();
    const eng = await seedGroup(f.org, "Eng", "group");
    await seedGroupMember(eng, f.reader.userId);
    const team = await seedFolder(f.vault, null, "Team", "Team");
    const engRow = await seedGroupShare(f.org, "folder", team, eng, "edit");
    const priv = await seedNote(f.vault, team, "Team/Private.md", f.owner.userId);
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'file', $3, 'org', $2, 'denied')`,
      [randomUUID(), f.org, priv],
    );
    const { body } = await get(f.owner, `/resolve-access?resourceType=file&resourceId=${priv}`);
    expect(body.itemPrivate).toBe(true);
    expect(body.grants.find((g: any) => g.id === engRow)).toMatchObject({ effective: "none", reach: 0 });
    expect(body.grants.find((g: any) => g.resourceType === "vault")).toMatchObject({ effective: "none", reach: 0 });
    expect(body.summary.groups).toEqual([]);
    expect(body.members.find((m: any) => m.userId === f.reader.userId).permission).toBe("none");
  });

  it("an org lock caps a team row at view; the summary counts groups and the people beyond them", async () => {
    const f = await fixture();
    // A vault with no posture: only grants reach.
    await pool.query(`DELETE FROM shares WHERE resource_type = 'vault' AND principal_type = 'org'`);
    const eng = await seedGroup(f.org, "Eng", "group");
    await seedGroupMember(eng, f.reader.userId);
    await seedGroupMember(eng, f.outsider.userId);
    const team = await seedFolder(f.vault, null, "Team", "Team");
    const engRow = await seedGroupShare(f.org, "folder", team, eng, "edit");
    const note = await seedNote(f.vault, team, "Team/Plan.md", null);
    const extra = await signUp("extra@share.test", "password12345", "Ezra Extra");
    await seedMember(f.org, extra.userId, "member");
    await userShare(f.org, "file", note, extra.userId, "view", f.owner.userId);
    await userShare(f.org, "file", note, f.steward.userId, "view", f.owner.userId);
    let { body } = await get(f.owner, `/resolve-access?resourceType=file&resourceId=${note}`);
    expect(body.summary).toEqual({ groups: [{ id: eng, name: "Eng" }], others: 2 });
    expect(body.grants.find((g: any) => g.id === engRow)).toMatchObject({ effective: "edit", reach: 2 });
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'folder', $3, 'org', $2, 'locked')`,
      [randomUUID(), f.org, team],
    );
    ({ body } = await get(f.owner, `/resolve-access?resourceType=file&resourceId=${note}`));
    expect(body.grants.find((g: any) => g.id === engRow)).toMatchObject({ permission: "edit", effective: "view" });
  });
});
