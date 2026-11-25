import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { listReadableDocsInVault, listVisibleFolders, vaultAccess } from "../src/permissions/vault-docs.js";
import {
  buildAccessContext,
  effectivePermission,
  resolveAccessForUser,
} from "../src/permissions/resolver.js";
import { vaultRootWritable } from "../src/permissions/http-gates.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import {
  sealVault,
  seedDeny,
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedItemPrivate,
  seedLock,
  seedMember,
  seedNote,
  seedOrg,
  seedUser,
  seedVault,
} from "./helpers/seed.js";

/**
 * Group principals in `shares` (migration 030). The resolver and its set-based
 * dual must agree on every (user, doc) pair, exactly as `vault-docs.test.ts`
 * checks for user and org grants — plus the "who can access" view, which is a
 * third reading of the same rules.
 */

afterAll(async () => {
  await pool.end();
});

async function assertLockstep(orgId: string, userIds: string[], vaultId: string, docIds: string[]) {
  for (const u of userIds) {
    const set = await listReadableDocsInVault(u, vaultId);
    const { rows } = await pool.query<{ role: string }>(
      `SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
      [orgId, u],
    );
    const role = rows[0]?.role ?? null;
    for (const d of docIds) {
      const eff = await effectivePermission(u, d);
      expect(set.has(d), `user=${u} doc=${d} eff=${eff}`).toBe(eff !== "none");
      const ctx = await buildAccessContext("file", d);
      const view = await resolveAccessForUser(ctx!, u, role);
      expect(view.permission, `who-can-access user=${u} doc=${d}`).toBe(eff);
    }
  }
}

interface Fixture {
  org: string;
  vault: string;
  owner: string;
  salesRep: string;
  hrRep: string;
  lead: string;
  plain: string;
  departed: string;
  sales: string;
  hr: string;
  leads: string;
  salesFolder: string;
  hrFolder: string;
  salesPlan: string;
  salesDeep: string;
  hrPolicy: string;
  hrSecret: string;
  general: string;
  docs: string[];
  users: string[];
}

/** A never-shared vault (no org grant), so every read below comes from a grant. */
async function fixture(): Promise<Fixture> {
  const org = await seedOrg("Sample Co", "sample-co-gg");
  const owner = await seedUser("owner@example.com");
  const salesRep = await seedUser("sales.rep@example.com");
  const hrRep = await seedUser("hr.rep@example.com");
  const lead = await seedUser("lead@example.com");
  const plain = await seedUser("plain@example.com");
  const departed = await seedUser("departed@example.com");
  await seedMember(org, owner, "owner");
  for (const u of [salesRep, hrRep, lead, plain]) await seedMember(org, u, "member");
  // `departed` is in the Sales department but no longer a member of the org.

  const vault = await seedVault(org);
  const salesFolder = await seedFolder(vault, null, "Sales", "Sales");
  const salesSub = await seedFolder(vault, salesFolder, "Deals", "Sales/Deals");
  const hrFolder = await seedFolder(vault, null, "HR", "HR");
  const salesPlan = await seedNote(vault, salesFolder, "Sales/Plan.md");
  const salesDeep = await seedNote(vault, salesSub, "Sales/Deals/Q1.md");
  const hrPolicy = await seedNote(vault, hrFolder, "HR/Policy.md");
  const hrSecret = await seedNote(vault, hrFolder, "HR/Secret.md");
  const general = await seedNote(vault, null, "General.md");

  const sales = await seedGroup(org, "Sales", "department");
  const hr = await seedGroup(org, "HR", "department");
  const leads = await seedGroup(org, "Leads", "group");
  await seedGroupMember(sales, salesRep);
  await seedGroupMember(sales, departed);
  await seedGroupMember(hr, hrRep);
  await seedGroupMember(sales, lead);
  await seedGroupMember(leads, lead);

  await seedGroupShare(org, "folder", salesFolder, sales, "edit");
  await seedGroupShare(org, "folder", hrFolder, hr, "view");
  await seedGroupShare(org, "file", hrPolicy, leads, "edit");

  return {
    org,
    vault,
    owner,
    salesRep,
    hrRep,
    lead,
    plain,
    departed,
    sales,
    hr,
    leads,
    salesFolder,
    hrFolder,
    salesPlan,
    salesDeep,
    hrPolicy,
    hrSecret,
    general,
    docs: [salesPlan, salesDeep, hrPolicy, hrSecret, general],
    users: [owner, salesRep, hrRep, lead, plain, departed],
  };
}

describe("group grants: resolver and readable set in lockstep", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("folder and file grants reach group members (and inherit down), nobody else", async () => {
    const f = await fixture();
    await assertLockstep(f.org, f.users, f.vault, f.docs);

    expect(await listReadableDocsInVault(f.salesRep, f.vault)).toEqual(new Set([f.salesPlan, f.salesDeep]));
    expect(await listReadableDocsInVault(f.hrRep, f.vault)).toEqual(new Set([f.hrPolicy, f.hrSecret]));
    // Sales department + the Leads group's file grant, highest wins.
    expect(await listReadableDocsInVault(f.lead, f.vault)).toEqual(
      new Set([f.salesPlan, f.salesDeep, f.hrPolicy]),
    );
    expect(await effectivePermission(f.lead, f.hrPolicy)).toBe("edit");
    expect(await effectivePermission(f.hrRep, f.hrPolicy)).toBe("view");
    expect(await effectivePermission(f.salesRep, f.salesDeep)).toBe("edit");
    // Not in a group, and a group membership without org membership is inert.
    expect(await listReadableDocsInVault(f.plain, f.vault)).toEqual(new Set());
    expect(await listReadableDocsInVault(f.departed, f.vault)).toEqual(new Set());
    expect(await effectivePermission(f.departed, f.salesPlan)).toBe("none");

    // The folder tree shows a department its own folders and nothing else.
    const tree = (await listVisibleFolders(f.salesRep, f.vault)).map((r) => r.path).sort();
    expect(tree).toEqual(["Sales", "Sales/Deals"]);
    expect((await listVisibleFolders(f.hrRep, f.vault)).map((r) => r.path)).toEqual(["HR"]);
  });

  it("locked caps a group's edit at view; a per-user deny beats it; item Private drops it", async () => {
    const f = await fixture();
    await seedLock(f.org, "file", f.salesPlan, { type: "org" });
    await seedDeny(f.org, "file", f.salesDeep, f.salesRep);
    await seedItemPrivate(f.org, "file", f.hrSecret);
    await assertLockstep(f.org, f.users, f.vault, f.docs);

    expect(await effectivePermission(f.salesRep, f.salesPlan)).toBe("view");
    expect(await effectivePermission(f.salesRep, f.salesDeep)).toBe("none");
    expect(await effectivePermission(f.lead, f.salesDeep)).toBe("edit");
    // Item Private withdraws the item from every TEAM grant, group grants included.
    expect(await effectivePermission(f.hrRep, f.hrSecret)).toBe("none");
    expect(await effectivePermission(f.hrRep, f.hrPolicy)).toBe("view");
  });

  it("a group grant still lifts out of a sealed vault, and authorship does not", async () => {
    const f = await fixture();
    await sealVault(f.org);
    const own = await seedNote(f.vault, null, "Mine.md", f.plain);
    await assertLockstep(f.org, f.users, f.vault, [...f.docs, own]);
    expect(await listReadableDocsInVault(f.salesRep, f.vault)).toEqual(new Set([f.salesPlan, f.salesDeep]));
    expect(await effectivePermission(f.plain, own)).toBe("none");
  });

  it("a group's vault-scoped grant is vault-wide for its members only", async () => {
    const f = await fixture();
    const staff = await seedGroup(f.org, "All Staff");
    await seedGroupMember(staff, f.plain);
    await seedGroupMember(staff, f.departed);
    await seedGroupShare(f.org, "vault", f.org, staff, "view");
    await assertLockstep(f.org, f.users, f.vault, f.docs);

    expect((await vaultAccess(pool, f.plain, f.vault))?.vaultWide).toBe(true);
    expect((await vaultAccess(pool, f.departed, f.vault))?.vaultWide).toBe(false);
    expect(await listReadableDocsInVault(f.plain, f.vault)).toEqual(new Set(f.docs));
    expect(await effectivePermission(f.plain, f.general)).toBe("view");
    // A view grant does not open the root to writes; an edit grant does, for members.
    await sealVault(f.org);
    expect(await vaultRootWritable(f.plain, f.org)).toBe(false);
    await pool.query("UPDATE shares SET permission = 'edit' WHERE principal_type = 'group' AND resource_type = 'vault'");
    expect(await vaultRootWritable(f.plain, f.org)).toBe(true);
    expect(await vaultRootWritable(f.departed, f.org)).toBe(false);
  });

  it("a deleted group resolves to nothing even if a share row survived", async () => {
    const f = await fixture();
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [f.sales]);
    await assertLockstep(f.org, f.users, f.vault, f.docs);
    expect(await listReadableDocsInVault(f.salesRep, f.vault)).toEqual(new Set());
  });

  it("a group from another org grants nothing here", async () => {
    const f = await fixture();
    const other = await seedOrg("Other Co", "other-co-gg");
    const foreign = await seedGroup(other, "Sales", "department");
    await seedGroupMember(foreign, f.plain);
    await seedGroupShare(f.org, "folder", f.salesFolder, foreign, "edit");
    await assertLockstep(f.org, f.users, f.vault, f.docs);
    expect(await listReadableDocsInVault(f.plain, f.vault)).toEqual(new Set());
  });

  it("the database keeps a user in at most one department per org", async () => {
    const f = await fixture();
    await expect(seedGroupMember(f.hr, f.salesRep)).rejects.toMatchObject({ code: "23505" });
    // Plain groups are many-to-many.
    const extra = await seedGroup(f.org, "Book Club");
    await seedGroupMember(extra, f.salesRep);
    await seedGroupMember(f.leads, f.salesRep);
  });
});
