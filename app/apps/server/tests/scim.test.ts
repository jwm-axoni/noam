import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { parseEqFilter, ScimError, USERS } from "../src/scim/service.js";
import { isStewardFor } from "../src/groups/store.js";
import { sealVault, seedFolder, seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * SCIM 2.0 at /scim/v2 (migration 030): token minting and auth, Users and
 * Groups, the department marker, deactivation, and department stewards.
 * The end-to-end department move lives in `scim-department-move.test.ts`.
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

async function json(res: Response): Promise<any> {
  return res.json();
}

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
  expect(res.status).toBe(201);
  return { org, vault, owner, token: (await json(res)).token };
}

async function provision(o: Org, email: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await scim(o.token, "POST", "/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: email,
    emails: [{ value: email, primary: true }],
    ...extra,
  });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}

async function group(o: Org, displayName: string, kind: "department" | "group", members: string[] = []) {
  const res = await scim(o.token, "POST", "/Groups", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group", EXT],
    displayName,
    members: members.map((value) => ({ value })),
    [EXT]: { kind },
  });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}

async function isMember(org: string, userId: string): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [
    org,
    userId,
  ]);
  return rows.length > 0;
}

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  rec.reset();
  userKicks.length = 0;
});

describe("SCIM tokens", () => {
  it("owner/admin mint; only a sha256 is stored; a plain member cannot", async () => {
    const o = await setup("t1");
    const { rows } = await pool.query<{ token_hash: string }>("SELECT token_hash FROM scim_tokens WHERE org_id = $1", [
      o.org,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(createHash("sha256").update(o.token).digest("hex"));
    expect(JSON.stringify(rows)).not.toContain(o.token);

    const member = await signUp("member-t1@example.com");
    await seedMember(o.org, member.userId, "member");
    expect((await req(member, "POST", `/api/orgs/${o.org}/scim-tokens`, {})).status).toBe(403);
    const listed = await json(await req(o.owner, "GET", `/api/orgs/${o.org}/scim-tokens`));
    expect(listed.tokens[0]).toMatchObject({ name: "IdP" });
    expect(JSON.stringify(listed)).not.toContain(o.token);
  });

  it("refuses a missing, unknown or revoked token with a SCIM 401", async () => {
    const o = await setup("t2");
    const none = await app.fetch(new Request("http://local/scim/v2/Users"));
    expect(none.status).toBe(401);
    expect(none.headers.get("content-type")).toContain("application/scim+json");
    expect((await json(none)).schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    expect((await scim("scim_nope", "GET", "/Users")).status).toBe(401);
    expect((await scim(o.token, "GET", "/Users")).status).toBe(200);

    const { id } = (await json(await req(o.owner, "GET", `/api/orgs/${o.org}/scim-tokens`))).tokens[0];
    expect((await req(o.owner, "DELETE", `/api/orgs/${o.org}/scim-tokens/${id}`)).status).toBe(200);
    expect((await scim(o.token, "GET", "/Users")).status).toBe(401);
  });

  it("scopes every resource to the token's org", async () => {
    const a = await setup("t3a");
    const b = await setup("t3b");
    const user = await provision(a, "x@example.com");
    const g = await group(a, "Sales", "department", [user]);
    expect((await scim(b.token, "GET", `${USERS}/${user}`)).status).toBe(404);
    expect((await scim(b.token, "GET", `/Groups/${g}`)).status).toBe(404);
    expect((await json(await scim(b.token, "GET", "/Users"))).totalResults).toBe(0);
    // A user of org A cannot be put in a group of org B.
    const res = await scim(b.token, "POST", "/Groups", { displayName: "X", members: [{ value: user }] });
    expect(res.status).toBe(400);
    expect((await json(res)).scimType).toBe("invalidValue");
  });
});

describe("SCIM Users", () => {
  it("creates a member, links an existing account by email, and filters", async () => {
    const o = await setup("u1");
    const existing = await signUp("existing@example.com");
    const id = await provision(o, "existing@example.com", { externalId: "emp-1" });
    expect(id).toBe(existing.userId);
    const fresh = await provision(o, "new.hire@example.com", { displayName: "New Hire" });
    expect(await isMember(o.org, fresh)).toBe(true);
    const { rows } = await pool.query(`SELECT name FROM "user" WHERE id = $1`, [fresh]);
    expect(rows[0].name).toBe("New Hire");

    const byName = await json(await scim(o.token, "GET", `/Users?filter=${encodeURIComponent('userName eq "EXISTING@example.com"')}`));
    expect(byName.totalResults).toBe(1);
    expect(byName.Resources[0]).toMatchObject({ id, userName: "existing@example.com", externalId: "emp-1", active: true });
    const byExt = await json(await scim(o.token, "GET", `/Users?filter=${encodeURIComponent('externalId eq "emp-1"')}`));
    expect(byExt.Resources.map((r: any) => r.id)).toEqual([id]);
    expect((await json(await scim(o.token, "GET", "/Users"))).totalResults).toBe(2);
    const bad = await scim(o.token, "GET", `/Users?filter=${encodeURIComponent('title co "x"')}`);
    expect(bad.status).toBe(400);
    expect((await json(bad)).scimType).toBe("invalidFilter");

    const dup = await scim(o.token, "POST", "/Users", { userName: "existing@example.com" });
    expect(dup.status).toBe(409);
    expect((await json(dup)).scimType).toBe("uniqueness");
  });

  it("active:false deactivates (membership, sessions, MCP tokens, sockets); active:true restores membership", async () => {
    const o = await setup("u2");
    const worker = await signUp("worker@example.com");
    const id = await provision(o, "worker@example.com");
    const folder = await seedFolder(o.vault, null, "Sales", "Sales");
    const note = await seedNote(o.vault, folder, "Sales/A.md");
    const sales = await group(o, "Sales", "department", [id]);
    expect(
      (
        await req(o.owner, "POST", "/api/shares", {
          resourceType: "folder",
          resourceId: folder,
          principalType: "group",
          principalId: sales,
          permission: "edit",
        })
      ).status,
    ).toBe(201);
    expect(await effectivePermission(id, note)).toBe("edit");
    const mcp = (await createMcpToken({ userId: id, organizationId: o.org }, "run")).token;
    const call = () =>
      app.fetch(
        new Request("http://local/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${mcp}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_note", arguments: { docId: note } } }),
        }),
      );
    expect((await call()).status).toBe(200);
    expect((await req(worker, "GET", `/api/notes?vaultId=${o.vault}`)).status).toBe(200);
    rec.reset();

    const off = await scim(o.token, "PATCH", `${USERS}/${id}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "replace", value: { active: "False" } }],
    });
    expect(off.status).toBe(200);
    expect((await json(off)).active).toBe(false);
    expect(await isMember(o.org, id)).toBe(false);
    expect(await effectivePermission(id, note)).toBe("none");
    // A LINKED account keeps its session (round 3: only an account this
    // org's SCIM created is signed out), but the session reaches nothing here.
    expect((await req(worker, "GET", `/api/notes?vaultId=${o.vault}`)).status).toBe(403);
    expect((await call()).status).toBe(401); // MCP token refused
    expect(rec.disconnected).toContainEqual({ vaultId: o.vault, docId: note });
    expect(rec.aclBroadcasts).toContain(o.vault);
    // The group membership survives, inert, for a reactivation.
    expect((await json(await scim(o.token, "GET", `/Groups/${sales}`))).members.map((m: any) => m.value)).toEqual([id]);

    const on = await scim(o.token, "PATCH", `${USERS}/${id}`, {
      Operations: [{ op: "replace", path: "active", value: true }],
    });
    expect((await json(on)).active).toBe(true);
    expect(await isMember(o.org, id)).toBe(true);
    expect(await effectivePermission(id, note)).toBe("edit");
    // The old MCP token was deleted at deactivation, not merely suspended.
    expect((await call()).status).toBe(401);
  });

  it("PUT replaces, DELETE deactivates and forgets; the owner cannot be deactivated", async () => {
    const o = await setup("u3");
    const id = await provision(o, "temp@example.com");
    const put = await scim(o.token, "PUT", `${USERS}/${id}`, {
      userName: "temp.renamed@example.com",
      externalId: "emp-9",
      displayName: "Temp Worker",
      active: true,
    });
    expect(await json(put)).toMatchObject({ userName: "temp.renamed@example.com", externalId: "emp-9", displayName: "Temp Worker" });
    const dept = await group(o, "HR", "department", [id]);

    expect((await scim(o.token, "DELETE", `${USERS}/${id}`)).status).toBe(204);
    expect((await scim(o.token, "GET", `${USERS}/${id}`)).status).toBe(404);
    expect(await isMember(o.org, id)).toBe(false);
    expect((await json(await scim(o.token, "GET", `/Groups/${dept}`))).members).toEqual([]);

    const ownerScim = await provision(o, o.owner.email);
    const refused = await scim(o.token, "PATCH", `${USERS}/${ownerScim}`, {
      Operations: [{ op: "replace", path: "active", value: false }],
    });
    expect(refused.status).toBe(400);
    expect((await json(refused)).scimType).toBe("mutability");
    expect(await isMember(o.org, o.owner.userId)).toBe(true);
  });
});

describe("SCIM Groups", () => {
  it("marks departments with the Noam extension; kind is immutable; filters by displayName/externalId", async () => {
    const o = await setup("g1");
    const res = await scim(o.token, "POST", "/Groups", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group", EXT],
      displayName: "Sales",
      externalId: "grp-sales",
      [EXT]: { kind: "department" },
    });
    const sales = await json(res);
    expect(sales[EXT]).toEqual({ kind: "department" });
    const plain = await json(await scim(o.token, "POST", "/Groups", { displayName: "Book Club" }));
    expect(plain[EXT]).toEqual({ kind: "group" });

    const f = await json(await scim(o.token, "GET", `/Groups?filter=${encodeURIComponent('displayName eq "sales"')}`));
    expect(f.Resources.map((g: any) => g.id)).toEqual([sales.id]);
    const e = await json(await scim(o.token, "GET", `/Groups?filter=${encodeURIComponent('externalId eq "grp-sales"')}`));
    expect(e.totalResults).toBe(1);

    const flip = await scim(o.token, "PUT", `/Groups/${sales.id}`, { displayName: "Sales", [EXT]: { kind: "group" } });
    expect(flip.status).toBe(400);
    expect((await json(flip)).scimType).toBe("mutability");
    expect((await scim(o.token, "POST", "/Groups", { displayName: "SALES" })).status).toBe(409);
    expect((await scim(o.token, "POST", "/Groups", { displayName: "X", [EXT]: { kind: "team" } })).status).toBe(400);
  });

  it("PATCH add/remove/replace members and rename; DELETE removes the group and its grants", async () => {
    const o = await setup("g2");
    const a = await provision(o, "a@example.com");
    const b = await provision(o, "b@example.com");
    const c = await provision(o, "c@example.com");
    const g = await group(o, "Leads", "group");
    const members = async () =>
      ((await json(await scim(o.token, "GET", `/Groups/${g}`))).members as any[]).map((m) => m.value).sort();

    await scim(o.token, "PATCH", `/Groups/${g}`, {
      Operations: [{ op: "add", path: "members", value: [{ value: a }, { value: b }] }],
    });
    expect(await members()).toEqual([a, b].sort());
    await scim(o.token, "PATCH", `/Groups/${g}`, {
      Operations: [{ op: "remove", path: `members[value eq "${a}"]` }],
    });
    expect(await members()).toEqual([b]);
    await scim(o.token, "PATCH", `/Groups/${g}`, {
      Operations: [
        { op: "replace", path: "members", value: [{ value: c }] },
        { op: "replace", value: { displayName: "Team Leads" } },
      ],
    });
    expect(await members()).toEqual([c]);
    expect((await json(await scim(o.token, "GET", `/Groups/${g}`))).displayName).toBe("Team Leads");
    await scim(o.token, "PATCH", `/Groups/${g}`, { Operations: [{ op: "remove", path: "members" }] });
    expect(await members()).toEqual([]);

    const unknown = await scim(o.token, "PATCH", `/Groups/${g}`, {
      Operations: [{ op: "add", path: "members", value: [{ value: "no-such-user" }] }],
    });
    expect(unknown.status).toBe(400);

    const folder = await seedFolder(o.vault, null, "Ops", "Ops");
    await req(o.owner, "POST", "/api/shares", {
      resourceType: "folder",
      resourceId: folder,
      principalType: "group",
      principalId: g,
      permission: "view",
    });
    expect((await scim(o.token, "DELETE", `/Groups/${g}`)).status).toBe(204);
    expect((await scim(o.token, "GET", `/Groups/${g}`)).status).toBe(404);
    const { rows } = await pool.query("SELECT 1 FROM shares WHERE principal_type = 'group' AND principal_id = $1", [g]);
    expect(rows).toHaveLength(0);
    // The name is free again.
    expect((await scim(o.token, "POST", "/Groups", { displayName: "Team Leads" })).status).toBe(201);
  });

  it("joining a department leaves the previous one; leaving narrows and kicks only that user, widening kicks nobody", async () => {
    const o = await setup("g3");
    const rep = await provision(o, "rep@example.com");
    const peer = await provision(o, "peer@example.com");
    const salesFolder = await seedFolder(o.vault, null, "Sales", "Sales");
    const hrFolder = await seedFolder(o.vault, null, "HR", "HR");
    const plan = await seedNote(o.vault, salesFolder, "Sales/Plan.md");
    const policy = await seedNote(o.vault, hrFolder, "HR/Policy.md");
    const sales = await group(o, "Sales", "department", [rep, peer]);
    const hr = await group(o, "HR", "department");
    for (const [folder, g] of [
      [salesFolder, sales],
      [hrFolder, hr],
    ]) {
      await req(o.owner, "POST", "/api/shares", {
        resourceType: "folder",
        resourceId: folder,
        principalType: "group",
        principalId: g,
        permission: "edit",
      });
    }
    rec.reset();
    userKicks.length = 0;

    // Widening: a new member of HR. Nobody is kicked; the channel re-resolves.
    const outsider = await provision(o, "outsider@example.com");
    rec.reset();
    await scim(o.token, "PATCH", `/Groups/${hr}`, {
      Operations: [{ op: "add", path: "members", value: [{ value: outsider }] }],
    });
    expect(userKicks).toEqual([]);
    expect(rec.disconnected).toEqual([]);
    expect(rec.aclBroadcasts).toContain(o.vault);
    expect(await effectivePermission(outsider, policy)).toBe("edit");

    // The move: rep joins HR, and is therefore out of Sales.
    await scim(o.token, "PATCH", `/Groups/${hr}`, {
      Operations: [{ op: "add", path: "members", value: [{ value: rep }] }],
    });
    const salesMembers = (await json(await scim(o.token, "GET", `/Groups/${sales}`))).members.map((m: any) => m.value);
    expect(salesMembers).toEqual([peer]);
    expect(await effectivePermission(rep, plan)).toBe("none");
    expect(await effectivePermission(rep, policy)).toBe("edit");
    expect(userKicks).toEqual([{ vaultId: o.vault, docId: plan, userId: rep }]);
    expect(rec.disconnected).toEqual([]); // the peer who keeps access is never kicked

    // An explicit removal narrows the same way.
    userKicks.length = 0;
    await scim(o.token, "PATCH", `/Groups/${sales}`, {
      Operations: [{ op: "remove", path: "members", value: [{ value: peer }] }],
    });
    expect(userKicks).toEqual([{ vaultId: o.vault, docId: plan, userId: peer }]);
    expect(await effectivePermission(peer, plan)).toBe("none");
  });

  it("an edit→view narrowing kicks that user", async () => {
    const o = await setup("g4");
    const rep = await provision(o, "rep4@example.com");
    const folder = await seedFolder(o.vault, null, "Sales", "Sales");
    const plan = await seedNote(o.vault, folder, "Sales/Plan.md");
    const editors = await group(o, "Editors", "group", [rep]);
    const viewers = await group(o, "Viewers", "group", [rep]);
    for (const [g, permission] of [
      [editors, "edit"],
      [viewers, "view"],
    ]) {
      await req(o.owner, "POST", "/api/shares", {
        resourceType: "folder",
        resourceId: folder,
        principalType: "group",
        principalId: g,
        permission,
      });
    }
    userKicks.length = 0;
    await scim(o.token, "PATCH", `/Groups/${editors}`, {
      Operations: [{ op: "remove", path: `members[value eq "${rep}"]` }],
    });
    expect(await effectivePermission(rep, plan)).toBe("view");
    expect(userKicks).toEqual([{ vaultId: o.vault, docId: plan, userId: rep }]);
  });
});

describe("group shares and department stewards", () => {
  it("a group share grants view/edit only, and only to a live group of the same org", async () => {
    const o = await setup("s1");
    const other = await setup("s1b");
    const folder = await seedFolder(o.vault, null, "Sales", "Sales");
    const sales = await group(o, "Sales", "department");
    const foreign = await group(other, "Sales", "department");
    const post = (principalId: string, permission: string) =>
      req(o.owner, "POST", "/api/shares", {
        resourceType: "folder",
        resourceId: folder,
        principalType: "group",
        principalId,
        permission,
      });
    expect((await post(sales, "locked")).status).toBe(400);
    expect((await post(sales, "denied")).status).toBe(400);
    expect((await post(foreign, "view")).status).toBe(404);
    expect((await post(sales, "view")).status).toBe(201);
  });

  it("a steward manages shares on content granted to their department, nowhere else", async () => {
    const o = await setup("s2");
    const steward = await signUp("steward@example.com");
    const stewardId = await provision(o, "steward@example.com");
    expect(stewardId).toBe(steward.userId);
    const colleague = await provision(o, "colleague@example.com");
    const salesFolder = await seedFolder(o.vault, null, "Sales", "Sales");
    const deals = await seedFolder(o.vault, salesFolder, "Deals", "Sales/Deals");
    const deal = await seedNote(o.vault, deals, "Sales/Deals/Big.md");
    const hrFolder = await seedFolder(o.vault, null, "HR", "HR");
    const sales = await group(o, "Sales", "department", [stewardId]);
    const club = await group(o, "Book Club", "group", [stewardId]);
    await req(o.owner, "POST", "/api/shares", {
      resourceType: "folder",
      resourceId: salesFolder,
      principalType: "group",
      principalId: sales,
      permission: "edit",
    });
    const shareTo = (resourceType: string, resourceId: string) =>
      req(steward, "POST", "/api/shares", {
        resourceType,
        resourceId,
        principalType: "user",
        principalId: colleague,
        permission: "view",
      });

    // Not a steward yet: the department grant gives read/edit, not management.
    expect((await shareTo("folder", salesFolder)).status).toBe(403);

    // Stewards are departments-only and members-only.
    expect((await req(o.owner, "PUT", `/api/orgs/${o.org}/groups/${club}/stewards`, { userIds: [stewardId] })).status).toBe(400);
    expect((await req(o.owner, "PUT", `/api/orgs/${o.org}/groups/${sales}/stewards`, { userIds: ["nobody"] })).status).toBe(400);
    expect((await req(steward, "PUT", `/api/orgs/${o.org}/groups/${sales}/stewards`, { userIds: [stewardId] })).status).toBe(403);
    const set = await req(o.owner, "PUT", `/api/orgs/${o.org}/groups/${sales}/stewards`, { userIds: [stewardId] });
    expect((await json(set)).stewards).toEqual([stewardId]);

    expect((await shareTo("folder", salesFolder)).status).toBe(201);
    expect((await shareTo("folder", deals)).status).toBe(201); // inherited down
    expect((await shareTo("file", deal)).status).toBe(201);
    expect((await shareTo("folder", hrFolder)).status).toBe(403); // not their department's
    expect(
      (await req(steward, "PUT", `/api/orgs/${o.org}/team-access`, { mode: "open" })).status,
    ).toBe(403); // never the vault posture

    const listed = await json(await req(o.owner, "GET", `/api/orgs/${o.org}/groups`));
    expect(listed.groups.find((g: any) => g.id === sales)).toMatchObject({ kind: "department", stewards: [stewardId] });

    // A deactivated steward manages nothing (the rule, and the route: their
    // linked account keeps its session, which is refused as a non-member).
    expect(await isStewardFor(stewardId, o.org, null, [salesFolder])).toBe(true);
    await scim(o.token, "PATCH", `${USERS}/${stewardId}`, { Operations: [{ op: "replace", path: "active", value: false }] });
    expect(await isStewardFor(stewardId, o.org, null, [salesFolder])).toBe(false);
    expect((await shareTo("folder", salesFolder)).status).toBe(403);
  });
});

describe("filter parser", () => {
  it("accepts only `attr eq \"value\"` on the allowed attributes", () => {
    expect(parseEqFilter('userName eq "a@b.c"', ["userName"])).toEqual({ attr: "userName", value: "a@b.c" });
    expect(parseEqFilter('USERNAME EQ "x\\"y"', ["userName"])).toEqual({ attr: "userName", value: 'x"y' });
    expect(parseEqFilter(undefined, ["userName"])).toBeNull();
    expect(() => parseEqFilter('userName sw "a"', ["userName"])).toThrow(ScimError);
    expect(() => parseEqFilter('emails eq "a"', ["userName"])).toThrow(ScimError);
    expect(() => parseEqFilter('userName eq "a" or userName eq "b"', ["userName"])).toThrow(ScimError);
  });
});
