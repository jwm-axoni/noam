import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { buildAccessContext, effectivePermission, resolveAccessForUser } from "../src/permissions/resolver.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { canCreateIn } from "../src/permissions/http-gates.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Nobody but its owner manages anything inside a personal space ("My notes"):
 * `shares.ts canManage` refuses owners, admins and a note's creator on any
 * resource whose chain holds someone else's space, and the managed-folders PUT
 * refuses a space or a folder inside one.
 */
const rec = recordingAppDeps();
const app = createApp(rec.deps);

afterAll(async () => {
  await pool.end();
});

let n = 0;
async function person(orgId: string, role: "owner" | "admin" | "member"): Promise<TestUser> {
  const u = await signUp(`mn${++n}-${Date.now()}@example.com`);
  await seedMember(orgId, u.userId, role);
  return u;
}

function req(method: string, user: TestUser | null, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: user ? authHeaders(user) : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function codeOf(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { code?: string; error?: string }).code;
}

describe("personal space: managed by its owner only", () => {
  let org: string;
  let vault: string;
  let owner: TestUser;
  let admin: TestUser;
  let alice: TestUser;
  let bob: TestUser;
  let space: string;
  let spacePath: string;
  let inner: string;
  let doc: string;

  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-mn-${++n}`);
    owner = await person(org, "owner");
    admin = await person(org, "admin");
    alice = await person(org, "member");
    bob = await person(org, "member");
    await seedVaultGrant(org, "edit");
    vault = await seedVault(org);
    const made = (await (await req("POST", alice, `/api/vaults/${vault}/personal-space`)).json()) as {
      folderId: string;
      path: string;
    };
    space = made.folderId;
    spacePath = made.path;
    const res = await req("POST", alice, "/api/folders", {
      vaultId: vault,
      name: "Deals",
      path: `${spacePath}/Deals`,
      parentId: space,
    });
    expect(res.status).toBe(201);
    inner = ((await res.json()) as { id: string }).id;
    doc = await seedNote(vault, inner, `${spacePath}/Deals/plan.md`, alice.userId);
  });

  const share = (u: TestUser, resourceType: "folder" | "file", resourceId: string, body: Record<string, unknown>) =>
    req("POST", u, "/api/shares", { resourceType, resourceId, ...body });

  it("refuses owners and admins every share write inside someone else's space", async () => {
    for (const u of [owner, admin]) {
      for (const [rt, rid] of [
        ["folder", space],
        ["folder", inner],
        ["file", doc],
      ] as const) {
        // Grant themselves in by name.
        const self = await share(u, rt, rid, { principalType: "user", principalId: u.userId, permission: "edit" });
        expect(self.status).toBe(403);
        expect(await codeOf(self)).toBe("personal_space");
        // Open it to the team.
        const team = await share(u, rt, rid, { principalType: "org", permission: "edit" });
        expect(team.status).toBe(403);
        expect(await codeOf(team)).toBe("personal_space");
      }
      // Change the space's own rows: turn the deny into a grant.
      const lift = await share(u, "folder", space, { principalType: "org", permission: "view" });
      expect(lift.status).toBe(403);
      // Delete the deny and the owner's own grant.
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM shares WHERE resource_type = 'folder' AND resource_id = $1",
        [space],
      );
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        const del = await req("DELETE", u, `/api/shares/${r.id}`);
        expect(del.status).toBe(403);
        expect(await codeOf(del)).toBe("personal_space");
      }
      // Nor read who has access, or the share list.
      for (const path of [
        `/api/shares?resourceType=folder&resourceId=${space}`,
        `/api/resolve-access?resourceType=file&resourceId=${doc}`,
        `/api/resolve-access?resourceType=folder&resourceId=${inner}`,
      ]) {
        const r = await req("GET", u, path);
        expect(r.status).toBe(403);
        expect(await codeOf(r)).toBe("personal_space");
      }
    }
    const { rows: after } = await pool.query(
      "SELECT principal_type, permission FROM shares WHERE resource_type = 'folder' AND resource_id = $1 ORDER BY principal_type",
      [space],
    );
    expect(after).toEqual([
      { principal_type: "org", permission: "denied" },
      { principal_type: "user", permission: "edit" },
    ]);
    for (const u of [owner, admin, bob]) expect(await effectivePermission(u.userId, doc)).toBe("none");
    expect(await effectivePermission(alice.userId, doc)).toBe("edit");
  });

  it("refuses a note's creator once the note sits in someone else's space", async () => {
    const adminDoc = await seedNote(vault, inner, `${spacePath}/Deals/from-admin.md`, admin.userId);
    const res = await share(admin, "file", adminDoc, { principalType: "user", principalId: admin.userId, permission: "edit" });
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("personal_space");
  });

  it("leaves the space's owner what they had: sharing their own notes, and seeing who has access", async () => {
    const granted = await share(alice, "file", doc, { principalType: "user", principalId: bob.userId, permission: "view" });
    expect(granted.status).toBe(201);
    expect(await effectivePermission(bob.userId, doc)).toBe("view");

    const ra = await req("GET", alice, `/api/resolve-access?resourceType=file&resourceId=${doc}`);
    expect(ra.status).toBe(200);
    const body = (await ra.json()) as {
      grants: { principalType: string; principalId: string; canChange: boolean; canRemove: boolean }[];
      viewer: { isAdmin: boolean };
    };
    const bobRow = body.grants.find((g) => g.principalType === "user" && g.principalId === bob.userId);
    expect(bobRow).toMatchObject({ canChange: true, canRemove: true });

    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM shares WHERE resource_type = 'file' AND resource_id = $1 AND principal_id = $2",
      [doc, bob.userId],
    );
    expect((await req("DELETE", alice, `/api/shares/${rows[0].id}`)).status).toBe(200);
    expect(await effectivePermission(bob.userId, doc)).toBe("none");
  });

  it("lets an admin manage their OWN space as before", async () => {
    const own = (await (await req("POST", admin, `/api/vaults/${vault}/personal-space`)).json()) as { folderId: string };
    const res = await share(admin, "folder", own.folderId, { principalType: "user", principalId: bob.userId, permission: "view" });
    expect(res.status).toBe(201);
    // ...and still nothing in alice's.
    expect((await share(admin, "folder", space, { principalType: "user", principalId: bob.userId, permission: "view" })).status).toBe(403);
  });

  it("shows an admin no change or remove control on rows in someone else's space", async () => {
    // A team folder that holds alice's space (legacy layout) is still the
    // admin's to manage; the space's rows under it are not.
    const team = await seedFolder(vault, null, "Team", "Team");
    await pool.query("UPDATE folders SET parent_id = $2, path = 'Team/' || path WHERE id = $1", [space, team]);
    await pool.query("UPDATE folders SET path = 'Team/' || path WHERE id = $1", [inner]);
    expect((await share(owner, "folder", team, { principalType: "user", principalId: bob.userId, permission: "view" })).status).toBe(201);
    expect((await share(owner, "folder", space, { principalType: "user", principalId: bob.userId, permission: "view" })).status).toBe(403);
    // Nothing reaches inside: resolve-access on the space's contents is refused outright.
    expect((await req("GET", owner, `/api/resolve-access?resourceType=folder&resourceId=${inner}`)).status).toBe(403);
    expect((await req("GET", owner, `/api/resolve-access?resourceType=folder&resourceId=${team}`)).status).toBe(200);
  });

  it("refuses a managed-folders PUT on a space or a folder inside one, for everyone", async () => {
    const ownAdmin = (await (await req("POST", admin, `/api/vaults/${vault}/personal-space`)).json()) as { folderId: string };
    for (const [u, folder] of [
      [owner, space],
      [owner, inner],
      [admin, space],
      [admin, inner],
      [admin, ownAdmin.folderId],
    ] as const) {
      const res = await req("PUT", u, `/api/orgs/${org}/managed-folders/${folder}`, {});
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("personal_space_folder");
    }
    const list = (await (await req("GET", owner, `/api/orgs/${org}/managed-folders`)).json()) as {
      managedFolders: { path: string }[];
    };
    expect(list.managedFolders).toEqual([]);
    // An ordinary folder still can be marked.
    const hr = await seedFolder(vault, null, "HR", "HR");
    expect((await req("PUT", owner, `/api/orgs/${org}/managed-folders/${hr}`, {})).status).toBe(200);
  });

  it("keeps whole-vault enforcement working and the space private", async () => {
    // A legacy team row on the space (written before this rule) is cleared and
    // the deny put back, as before.
    await pool.query(
      "UPDATE shares SET permission = 'edit' WHERE resource_type = 'folder' AND resource_id = $1 AND principal_type = 'org'",
      [space],
    );
    expect(await effectivePermission(bob.userId, doc)).toBe("edit");
    for (const mode of ["readonly", "open"] as const) {
      const res = await req("PUT", owner, `/api/orgs/${org}/team-access`, { mode, clearGroupGrants: true });
      expect(res.status).toBe(200);
      const { rows } = await pool.query(
        "SELECT permission FROM shares WHERE resource_type = 'folder' AND resource_id = $1 AND principal_type = 'org'",
        [space],
      );
      expect(rows).toEqual([{ permission: "denied" }]);
      expect(await effectivePermission(bob.userId, doc)).toBe("none");
      expect(await effectivePermission(admin.userId, doc)).toBe("none");
      expect(await effectivePermission(alice.userId, doc)).toBe("edit");
    }
  });

  /** Resolver, who-can-access and the readable set, which must agree. */
  async function reads(u: TestUser, docId: string) {
    const ctx = await buildAccessContext("file", docId);
    const role = (
      await pool.query<{ role: string }>(`SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [
        org,
        u.userId,
      ])
    ).rows[0]?.role ?? null;
    return {
      resolver: await effectivePermission(u.userId, docId),
      list: (await resolveAccessForUser(ctx!, u.userId, role)).permission,
      readable: (await listReadableDocsInVault(u.userId, vault)).has(docId),
    };
  }

  const publish = (u: TestUser, docId: string) => req("POST", u, `/api/notes/${docId}/public-link`);

  it("never lets anyone but the owner publish a note in a space, even one shared to them", async () => {
    expect((await share(alice, "file", doc, { principalType: "user", principalId: admin.userId, permission: "view" })).status).toBe(201);
    expect(await effectivePermission(admin.userId, doc)).toBe("view");
    for (const u of [admin, owner]) {
      const res = await publish(u, doc);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("personal_space");
      expect((await req("GET", u, `/api/notes/${doc}/public-link`)).status).toBe(403);
      expect((await req("DELETE", u, `/api/notes/${doc}/public-link`)).status).toBe(403);
    }
    const { rows } = await pool.query("SELECT 1 FROM public_links WHERE doc_id = $1", [doc]);
    expect(rows).toHaveLength(0);
    // The space's owner still publishes their own note.
    expect((await publish(alice, doc)).status).toBe(201);
  });

  it("does not let a per-user vault grant into someone else's space", async () => {
    const team = await seedNote(vault, null, "team.md");
    for (const u of [admin, owner]) {
      const self = await req("POST", u, "/api/shares", {
        resourceType: "vault",
        resourceId: org,
        principalType: "user",
        principalId: u.userId,
        permission: "edit",
      });
      expect(self.status).toBe(201);
      expect(await reads(u, doc)).toEqual({ resolver: "none", list: "none", readable: false });
      expect(await reads(u, team)).toEqual({ resolver: "edit", list: "edit", readable: true });
      expect(await canCreateIn(u.userId, vault, inner)).toBe(false);
      expect((await publish(u, doc)).status).toBe(403);
    }
    expect(await reads(alice, doc)).toEqual({ resolver: "edit", list: "edit", readable: true });
  });

  it("does not let a per-user grant on a folder above a space reach inside it", async () => {
    const team = await seedFolder(vault, null, "Team", "Team");
    await pool.query("UPDATE folders SET parent_id = $2, path = 'Team/' || path WHERE id = $1", [space, team]);
    await pool.query("UPDATE folders SET path = 'Team/' || path WHERE id = $1", [inner]);
    await pool.query("UPDATE notes SET rel_path = 'Team/' || rel_path WHERE id = $1", [doc]);
    const teamDoc = await seedNote(vault, team, "Team/open.md");
    expect((await share(owner, "folder", team, { principalType: "user", principalId: admin.userId, permission: "edit" })).status).toBe(201);
    expect(await reads(admin, teamDoc)).toMatchObject({ resolver: "edit", readable: true });
    expect(await reads(admin, doc)).toEqual({ resolver: "none", list: "none", readable: false });
    expect(await canCreateIn(admin.userId, vault, inner)).toBe(false);

    // The owner's own shares inside the space still work.
    expect((await share(alice, "file", doc, { principalType: "user", principalId: admin.userId, permission: "view" })).status).toBe(201);
    expect(await reads(admin, doc)).toEqual({ resolver: "view", list: "view", readable: true });
    expect((await share(alice, "file", doc, { principalType: "user", principalId: bob.userId, permission: "edit" })).status).toBe(201);
    expect(await reads(bob, doc)).toEqual({ resolver: "edit", list: "edit", readable: true });
    expect(await reads(alice, doc)).toEqual({ resolver: "edit", list: "edit", readable: true });
  });
});
