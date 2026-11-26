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
    expect(body.viewer).toEqual({ userId: f.owner.userId, stewardCap: null });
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
});
