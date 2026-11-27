import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { deriveTeamTree, directoryLead, subtree, type TeamInput } from "../src/groups/tree.js";
import { indexDoc } from "../src/index/indexer.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { SCIM_ENTERPRISE_USER, USERS } from "../src/scim/service.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedAgentParticipant, seedFolder, seedGroupShare, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { saveTypeDef } from "../src/pagetypes/store.js";

/**
 * Team spaces from the company directory (migration 048): managers arrive
 * over SCIM, `groups/tree.ts` works out leads and parents, an admin can fix a
 * team, and the switcher's spaces + a team's home roll up the teams under it
 * over the caller's readable set only.
 */

const app = createApp(testAppDeps());
const EXT = "urn:noam:params:scim:schemas:extension:2.0:Group";

function call(user: TestUser | null, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: user ? authHeaders(user) : { "content-type": "application/json" },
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

async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
});

// ── the pure tree ──────────────────────────────────────────────────────────

const team = (id: string, extra: Partial<TeamInput> = {}): TeamInput => ({
  id,
  name: id,
  kind: "department",
  parentOverride: false,
  parentId: null,
  leadOverride: false,
  leadUserId: null,
  ...extra,
});
const sets = (o: Record<string, string[]>) => new Map(Object.entries(o).map(([k, v]) => [k, new Set(v)]));

describe("deriveTeamTree", () => {
  const managers = new Map([
    ["gus", "riley"],
    ["sam", "riley"],
    ["dana", "gus"],
    ["jordan", "dana"],
    ["marcus", "dana"],
  ]);
  const everyone = new Set(["riley", "gus", "sam", "dana", "jordan", "marcus"]);
  const members = sets({ sales: ["riley"], gtm: ["gus"], deal: ["dana", "jordan", "marcus"], se: ["sam"] });

  it("leads are the member whose manager is outside; parents follow the lead's manager", () => {
    const t = deriveTeamTree([team("sales"), team("gtm"), team("deal"), team("se")], members, managers, everyone);
    expect(t.nodes.get("deal")).toMatchObject({ leadUserId: "dana", leadSource: "directory", parentId: "gtm", parentSource: "directory" });
    expect(t.nodes.get("gtm")).toMatchObject({ leadUserId: "gus", parentId: "sales" });
    expect(t.nodes.get("se")).toMatchObject({ leadUserId: "sam", parentId: "sales" });
    expect(t.nodes.get("sales")).toMatchObject({ leadUserId: "riley", parentId: null, parentSource: null });
    expect(subtree(t, "sales")).toEqual(["sales", "gtm", "deal", "se"]);
  });

  it("no manager data: a team of several has no lead and no parent", () => {
    expect(directoryLead(new Set(["a", "b"]), new Map())).toBeNull();
    const t = deriveTeamTree([team("x")], sets({ x: ["a", "b"] }), new Map(), new Set(["a", "b"]));
    expect(t.nodes.get("x")).toMatchObject({ leadUserId: null, parentId: null });
  });

  it("two outside-managed members: the one with more reports in the team leads; a tie leads nobody", () => {
    const m = new Map([
      ["a", "boss"],
      ["b", "boss"],
      ["c", "a"],
    ]);
    expect(directoryLead(new Set(["a", "b", "c"]), m)).toBe("a");
    m.set("d", "b");
    expect(directoryLead(new Set(["a", "b", "c", "d"]), m)).toBeNull();
  });

  it("an admin fix wins over the directory, null included, and an absent lead is dropped", () => {
    const t = deriveTeamTree(
      [team("sales"), team("gtm"), team("deal", { parentOverride: true, parentId: null, leadOverride: true, leadUserId: "jordan" }), team("se")],
      members,
      managers,
      everyone,
    );
    expect(t.nodes.get("deal")).toMatchObject({ parentId: null, parentSource: "admin", leadUserId: "jordan", leadSource: "admin" });
    const gone = deriveTeamTree([team("deal", { leadOverride: true, leadUserId: "left-the-org" })], members, managers, everyone);
    expect(gone.nodes.get("deal")).toMatchObject({ leadUserId: null, leadSource: "admin" });
  });

  it("a loop in the directory is cut at a directory link, never an admin one", () => {
    const loop = new Map([
      ["a", "b"],
      ["b", "a"],
    ]);
    const t = deriveTeamTree(
      [team("ta", { parentOverride: true, parentId: "tb" }), team("tb")],
      sets({ ta: ["a"], tb: ["b"] }),
      loop,
      new Set(["a", "b"]),
    );
    expect(t.nodes.get("ta")).toMatchObject({ parentId: "tb", parentSource: "admin" });
    expect(t.nodes.get("tb")).toMatchObject({ parentId: null });
  });
});

// ── over HTTP ──────────────────────────────────────────────────────────────

interface Org {
  org: string;
  vault: string;
  owner: TestUser;
  token: string;
  users: Record<string, TestUser>;
  groups: Record<string, string>;
  folders: Record<string, string>;
}

/**
 * Sales (Riley) ▸ GTM Ops (Gus) ▸ Deal desk (Dana, Jordan, Marcus), and
 * Sales ▸ Sales Engineering (Sam), all from SCIM managers. Folders: one per
 * team, each granted to its team.
 */
async function setup(tag: string, opts: { sealed: boolean }): Promise<Org> {
  const owner = await signUp(`owner-${tag}@example.com`);
  const org = await seedOrg("Demo Co", `demo-${tag}`);
  await seedMember(org, owner.userId, "owner");
  const vault = await seedVault(org);
  if (opts.sealed) await sealVault(org);
  else await seedVaultGrant(org, "edit");
  const token = (await json(await call(owner, "POST", `/api/orgs/${org}/scim-tokens`, { name: "IdP" }))).token as string;
  const users: Record<string, TestUser> = {};
  const ids: Record<string, string> = {};
  const people: Array<[string, string | null]> = [
    ["riley", null],
    ["gus", "riley"],
    ["sam", "riley"],
    ["dana", "gus"],
    ["jordan", "dana"],
    ["marcus", "dana"],
  ];
  for (const [p, mgr] of people) {
    const email = `${p}-${tag}@example.com`;
    users[p] = await signUp(email);
    await pool.query(`UPDATE "user" SET name = $2 WHERE id = $1`, [users[p].userId, p[0].toUpperCase() + p.slice(1)]);
    const res = await scim(token, "POST", USERS, {
      userName: email,
      externalId: `emp-${p}`,
      displayName: p[0].toUpperCase() + p.slice(1),
      emails: [{ value: email, primary: true }],
      // Gus's manager is named by IdP externalId, the rest by SCIM id.
      ...(mgr ? { [SCIM_ENTERPRISE_USER]: { manager: { value: p === "gus" ? `emp-${mgr}` : ids[mgr] } } } : {}),
    });
    expect(res.status).toBe(201);
    ids[p] = (await json(res)).id;
  }
  const groups: Record<string, string> = {};
  for (const [name, who] of [
    ["Sales", ["riley"]],
    ["GTM Ops", ["gus"]],
    ["Deal desk", ["dana", "jordan", "marcus"]],
    ["Sales Engineering", ["sam"]],
  ] as const) {
    const res = await scim(token, "POST", "/Groups", {
      displayName: name,
      members: who.map((p) => ({ value: ids[p] })),
      [EXT]: { kind: "department" },
    });
    expect(res.status).toBe(201);
    groups[name] = (await json(res)).id;
  }
  const folders: Record<string, string> = {};
  for (const name of Object.keys(groups)) {
    folders[name] = await seedFolder(vault, null, name, name);
    await seedGroupShare(org, "folder", folders[name], groups[name], "edit");
  }
  return { org, vault, owner, token, users, groups, folders };
}

/** Mark `<team>/Knowledge base` as that team's knowledge base (migration 046). */
async function kbFor(o: Org, team: string): Promise<string> {
  const id = await seedFolder(o.vault, o.folders[team], "Knowledge base", `${team}/Knowledge base`);
  o.folders[`${team}/Knowledge base`] = id;
  await pool.query(`INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id) VALUES ($1, $2, $3, $4)`, [
    id,
    o.org,
    o.vault,
    o.groups[team],
  ]);
  return id;
}

async function note(o: Org, folder: string, name: string, text: string, by: TestUser): Promise<string> {
  const id = await seedNote(o.vault, o.folders[folder], `${folder}/${name}.md`, by.userId);
  await body(id, text);
  return id;
}

describe("SCIM enterprise manager", () => {
  it("stores the manager from POST, returns it, and takes every PATCH form IdPs send", async () => {
    const o = await setup("m1", { sealed: false });
    const jordan = o.users.jordan.userId;
    let r = await json(await scim(o.token, "GET", `${USERS}/${jordan}`));
    expect(r[SCIM_ENTERPRISE_USER].manager.value).toBe(o.users.dana.userId);
    expect(r.schemas).toContain(SCIM_ENTERPRISE_USER);

    const patch = (op: Record<string, unknown>) => scim(o.token, "PATCH", `${USERS}/${jordan}`, { Operations: [op] });
    // Entra: a bare string on the manager path.
    expect((await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: "emp-gus" })).status).toBe(200);
    r = await json(await scim(o.token, "GET", `${USERS}/${jordan}`));
    expect(r[SCIM_ENTERPRISE_USER].manager.value).toBe("emp-gus");
    // Okta: manager.value path.
    await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager.value`, value: "emp-dana" });
    expect((await json(await scim(o.token, "GET", `${USERS}/${jordan}`)))[SCIM_ENTERPRISE_USER].manager.value).toBe("emp-dana");
    // No path: the extension object.
    await patch({ op: "replace", value: { [SCIM_ENTERPRISE_USER]: { manager: { value: "emp-sam" } } } });
    expect((await json(await scim(o.token, "GET", `${USERS}/${jordan}`)))[SCIM_ENTERPRISE_USER].manager.value).toBe("emp-sam");
    // remove clears it.
    await patch({ op: "remove", path: `${SCIM_ENTERPRISE_USER}:manager` });
    expect((await json(await scim(o.token, "GET", `${USERS}/${jordan}`)))[SCIM_ENTERPRISE_USER]).toBeUndefined();
    // A bad value is refused.
    expect((await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: { value: 42 } })).status).toBe(400);
    expect((await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: "a\u0000b" })).status).toBe(400);
    expect((await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: "a\u202eb" })).status).toBe(400);
    // A shape that names no manager is refused, never read as "clear".
    expect((await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: ["emp-gus"] })).status).toBe(400);
    expect((await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: { displayName: "Gus" } })).status).toBe(400);
    // Removing the whole enterprise extension clears the manager.
    await patch({ op: "replace", path: `${SCIM_ENTERPRISE_USER}:manager`, value: "emp-gus" });
    expect((await patch({ op: "remove", path: SCIM_ENTERPRISE_USER })).status).toBe(200);
    expect((await json(await scim(o.token, "GET", `${USERS}/${jordan}`)))[SCIM_ENTERPRISE_USER]).toBeUndefined();
  });

  it("PUT replaces the resource: no manager stated means none", async () => {
    const o = await setup("m2", { sealed: false });
    const u = o.users.jordan;
    const res = await scim(o.token, "PUT", `${USERS}/${u.userId}`, { userName: u.email, active: true });
    expect(res.status).toBe(200);
    expect((await json(res))[SCIM_ENTERPRISE_USER]).toBeUndefined();
  });
});

describe("GET /orgs/:orgId/team-spaces", () => {
  it("a lead sees their team rolled up and every team under it; a member sees their team and the teams above", async () => {
    const o = await setup("s1", { sealed: false });
    const riley = await json(await call(o.users.riley, "GET", `/api/orgs/${o.org}/team-spaces`));
    const byName = (r: any) => Object.fromEntries(r.spaces.map((s: any) => [s.name, s]));
    const rs = byName(riley);
    expect(Object.keys(rs).sort()).toEqual(["Deal desk", "GTM Ops", "Sales", "Sales Engineering"]);
    expect(rs.Sales).toMatchObject({ relation: "own", isLead: true, parentId: null, memberCount: 6, teamCount: 3 });
    expect(rs.Sales.folders).toHaveLength(4);
    // The team's own folder comes first and is marked, so New note lands there, not in a sub-team's.
    expect(rs.Sales.folders[0]).toMatchObject({ id: o.folders.Sales, own: true });
    expect(rs.Sales.folders.filter((f: any) => f.own)).toHaveLength(1);
    expect(rs["GTM Ops"]).toMatchObject({ relation: "under", parentId: o.groups.Sales, teamCount: 1, memberCount: 4 });
    expect(rs["GTM Ops"].childIds).toEqual([o.groups["Deal desk"]]);

    const jordan = byName(await json(await call(o.users.jordan, "GET", `/api/orgs/${o.org}/team-spaces`)));
    expect(Object.keys(jordan).sort()).toEqual(["Deal desk", "GTM Ops", "Sales"]);
    expect(jordan["Deal desk"]).toMatchObject({ relation: "own", isLead: false, memberCount: 3 });
    expect(jordan.Sales).toMatchObject({ relation: "above" });
    // Teams above roll up too, but only "Teams under you" for a lead: Jordan sees no Sales Engineering card.
    expect(jordan.Sales.childIds).toEqual([o.groups["GTM Ops"]]);
  });

  it("refuses a non-member and an anonymous caller", async () => {
    const o = await setup("s2", { sealed: false });
    const stranger = await signUp("stranger-s2@example.com");
    expect((await call(stranger, "GET", `/api/orgs/${o.org}/team-spaces`)).status).toBe(403);
    expect((await call(null, "GET", `/api/orgs/${o.org}/team-spaces`)).status).toBe(401);
  });

  it("lists only folders the caller can see", async () => {
    const o = await setup("s3", { sealed: true });
    const jordan = await json(await call(o.users.jordan, "GET", `/api/orgs/${o.org}/team-spaces`));
    const sales = jordan.spaces.find((s: any) => s.name === "Sales");
    // Sealed: Jordan reads only Deal desk's folder, so Sales rolls up just that one.
    expect(sales.folders.map((f: any) => f.id)).toEqual([o.folders["Deal desk"]]);
  });
});

describe("GET /vaults/:vaultId/team-spaces/:groupId/home", () => {
  it("a team home lists its knowledge base, projects, meetings and working pages", async () => {
    const o = await setup("h1", { sealed: false });
    const { jordan, dana } = o.users;
    await kbFor(o, "Deal desk");
    const rules = await note(o, "Deal desk/Knowledge base", "Pricing approval rules", "# Rules\nApprove above 20%.", dana);
    await pool.query(`INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by) VALUES ($1, $2, $3, $4, $5)`, [
      rules,
      o.vault,
      revisionOf("# Rules\nApprove above 20%."),
      "# Rules\nApprove above 20%.",
      o.owner.userId,
    ]);
    const guide = await note(o, "Deal desk/Knowledge base", "Quote template guide", "Draft guide.", jordan);
    await pool.query(`INSERT INTO note_lifecycle (doc_id, org_id, state, revision) VALUES ($1, $2, 'in_review', $3)`, [
      guide,
      o.org,
      revisionOf("Draft guide."),
    ]);
    await note(o, "Deal desk", "Q4 pricing exceptions", "---\ntype: project\nowner: Dana\nstatus: In progress\n---\nBody", dana);
    await note(o, "Deal desk", "Weekly deal review", "---\ntype: meeting\ndate: 2026-11-24\nattendees: [Dana, Jordan, Marcus]\n---\nNotes", jordan);
    await note(o, "Deal desk", "Exception log", "Log.", dana);
    await note(o, "Sales Engineering", "Demo checklist", "Not Deal desk's.", o.users.sam);

    const res = await call(jordan, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups["Deal desk"]}/home`);
    expect(res.status).toBe(200);
    const h = await json(res);
    expect(h.team).toMatchObject({ name: "Deal desk", rollup: false, lead: { name: "Dana" }, teamCount: 0 });
    expect(h.team.chain.map((c: any) => c.name)).toEqual(["Sales", "GTM Ops"]);
    expect(h.team.people.count).toBe(3);
    expect(h.team.people.sample[0].name).toBe("Dana");
    expect(h.sections.knowledgeBase.items.map((i: any) => [i.relPath, i.status]).sort()).toEqual([
      ["Deal desk/Knowledge base/Pricing approval rules.md", "verified"],
      ["Deal desk/Knowledge base/Quote template guide.md", "in_review"],
    ]);
    expect(h.sections.projects.items[0]).toMatchObject({ owner: "Dana", status: "In progress", team: "Deal desk" });
    expect(h.sections.meetings.items[0]).toMatchObject({ date: "2026-11-24", people: 3 });
    expect(h.sections.working.items.map((i: any) => i.relPath)).toEqual(["Deal desk/Exception log.md"]);
    expect(h.sections.changed).toBeUndefined();
  });

  it("a page its properties file under a set-up type is in the team home's Meetings", async () => {
    const o = await setup("h1b", { sealed: false });
    const { jordan } = o.users;
    await saveTypeDef(o.vault, o.owner.userId, "Meeting", [
      { key: "date", kind: "date", required: true },
      { key: "attendees", kind: "people", required: true },
    ]);
    await note(o, "Deal desk", "Pipeline sync", "---\ndate: 2026-11-25\nattendees: [Dana, Jordan]\n---\nNotes", jordan);
    await note(o, "Deal desk", "Loose notes", "---\ndate: 2026-11-25\n---\nNotes", jordan);

    const res = await call(jordan, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups["Deal desk"]}/home`);
    expect(res.status).toBe(200);
    const h = await json(res);
    expect(h.sections.meetings.items.map((i: any) => i.relPath)).toEqual(["Deal desk/Pipeline sync.md"]);
    expect(h.sections.meetings.items[0]).toMatchObject({ date: "2026-11-25", people: 2 });
    expect(h.sections.working.items.map((i: any) => i.relPath)).toEqual(["Deal desk/Loose notes.md"]);
  });

  it("an approved page outside a knowledge base is a working page, and a published-only reader sees only verified pages", async () => {
    const o = await setup("h5", { sealed: true });
    const { dana, riley } = o.users;
    const kb = await kbFor(o, "Deal desk");
    // Riley (Sales) may read Deal desk's knowledge base, not edit it: published text only.
    await seedGroupShare(o.org, "folder", kb, o.groups.Sales, "view");
    const loose = await note(o, "Deal desk", "Approved memo", "Memo.", dana);
    const pub = await note(o, "Deal desk/Knowledge base", "Pricing approval rules", "Rules v1.", dana);
    await note(o, "Deal desk/Knowledge base", "Unpublished guide", "Never approved.", dana);
    for (const [id, text] of [
      [loose, "Memo."],
      [pub, "Rules v1."],
    ]) {
      await pool.query(`INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by) VALUES ($1, $2, $3, $4, $5)`, [
        id,
        o.vault,
        revisionOf(text),
        text,
        o.owner.userId,
      ]);
    }
    // The draft moves on after publishing; a reader still sees Verified.
    await body(pub, "Rules v2 in progress.");

    const dd = await json(await call(dana, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups["Deal desk"]}/home`));
    expect(dd.sections.knowledgeBase.items.map((i: any) => [i.relPath, i.status]).sort()).toEqual([
      ["Deal desk/Knowledge base/Pricing approval rules.md", "draft"],
      ["Deal desk/Knowledge base/Unpublished guide.md", "draft"],
    ]);
    expect(dd.sections.working.items.map((i: any) => i.relPath)).toContain("Deal desk/Approved memo.md");

    const rh = await json(await call(riley, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups.Sales}/home`));
    expect(rh.sections.knowledgeBase.total).toBe(1);
    expect(rh.sections.knowledgeBase.items[0]).toMatchObject({ relPath: "Deal desk/Knowledge base/Pricing approval rules.md", status: "verified" });
    expect(JSON.stringify(rh)).not.toContain("Unpublished guide");
    const changed = rh.sections.changed.items.find((i: any) => i.docId === pub);
    expect(changed).toMatchObject({ change: "published" });
  });

  it("a roll-up home spans every team under it and shows what changed this week", async () => {
    const o = await setup("h2", { sealed: false });
    await note(o, "Deal desk", "Exception log", "Log.", o.users.dana);
    await note(o, "Sales Engineering", "Demo checklist", "Checklist.", o.users.sam);
    const h = await json(await call(o.users.riley, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups.Sales}/home`));
    expect(h.team).toMatchObject({ rollup: true, teamCount: 3, lead: { name: "Riley" } });
    expect(h.team.children.map((c: any) => c.name)).toEqual(["GTM Ops", "Sales Engineering"]);
    expect(h.sections.working).toBeUndefined();
    expect(h.sections.changed.total).toBe(2);
    expect(h.sections.changed.items.map((i: any) => i.team).sort()).toEqual(["Deal desk", "Sales Engineering"]);
    expect(h.sections.changed.items[0].change).toBe("new");
  });

  it("a knowledge base page written weeks ago and published today is in this week's changes", async () => {
    const o = await setup("h4", { sealed: false });
    await kbFor(o, "Deal desk");
    const old = await note(o, "Deal desk/Knowledge base", "Discount policy", "Policy.", o.users.dana);
    await pool.query(
      `UPDATE notes SET created_at = now() - interval '30 days', updated_at = now() - interval '30 days', last_edited_at = now() - interval '30 days' WHERE id = $1`,
      [old],
    );
    let h = await json(await call(o.users.riley, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups.Sales}/home`));
    expect(h.sections.changed.total).toBe(0);
    await pool.query(`INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by) VALUES ($1, $2, $3, $4, $5)`, [
      old,
      o.vault,
      revisionOf("Policy."),
      "Policy.",
      o.owner.userId,
    ]);
    h = await json(await call(o.users.riley, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups.Sales}/home`));
    expect(h.sections.changed.items).toHaveLength(1);
    expect(h.sections.changed.items[0]).toMatchObject({ relPath: "Deal desk/Knowledge base/Discount policy.md", change: "published" });
    expect(Date.now() - Date.parse(h.sections.changed.items[0].updatedAt)).toBeLessThan(60_000);
  });

  it("is computed over the readable set, and a space that is not the caller's is 404", async () => {
    const o = await setup("h3", { sealed: true });
    await note(o, "Deal desk", "Exception log", "Log.", o.users.dana);
    await note(o, "Sales Engineering", "Demo checklist", "Checklist.", o.users.sam);
    const h = await json(await call(o.users.jordan, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups.Sales}/home`));
    expect(h.team.relation).toBe("above");
    expect(h.sections.changed.items.map((i: any) => i.relPath)).toEqual(["Deal desk/Exception log.md"]);
    // Faces only for a team the caller is in: Sales is above Jordan, so a count.
    expect(h.team.people).toEqual({ count: 6, sample: [] });
    // Sales Engineering is not Jordan's space: counted, never named.
    expect(h.team.children.map((c: any) => c.name)).toEqual(["GTM Ops"]);
    expect(h.team.hiddenTeams).toBe(1);
    const res = await call(o.users.jordan, "GET", `/api/vaults/${o.vault}/team-spaces/${o.groups["Sales Engineering"]}/home`);
    expect(res.status).toBe(404);
  });
});

describe("notes-list and types with subteams=1", () => {
  it("a team scope can roll up the teams under it", async () => {
    const o = await setup("l1", { sealed: false });
    await note(o, "Deal desk", "Exception log", "---\ntype: log\n---\nLog.", o.users.dana);
    await note(o, "Sales Engineering", "Demo checklist", "---\ntype: checklist\n---\nChecklist.", o.users.sam);
    const base = `/api/vaults/${o.vault}`;
    const own = await json(await call(o.users.riley, "GET", `${base}/notes-list?teamGroupId=${o.groups.Sales}`));
    expect(own.total).toBe(0);
    const all = await json(await call(o.users.riley, "GET", `${base}/notes-list?teamGroupId=${o.groups.Sales}&subteams=1`));
    expect(all.total).toBe(2);
    const types = await json(await call(o.users.riley, "GET", `${base}/types?teamGroupId=${o.groups["GTM Ops"]}&subteams=1`));
    expect(types.types).toEqual([{ value: "log", count: 1 }]);
    expect((await call(o.users.riley, "GET", `${base}/notes-list?teamGroupId=${o.groups.Sales}&subteams=2`)).status).toBe(400);
  });
});

describe("PUT /orgs/:orgId/groups/:groupId/placement", () => {
  it("an admin fixes a team, a loop is refused, and 'directory' hands it back", async () => {
    const o = await setup("p1", { sealed: false });
    const url = (g: string) => `/api/orgs/${o.org}/groups/${o.groups[g]}/placement`;
    expect((await call(o.users.jordan, "PUT", url("Deal desk"), { parent: { groupId: null } })).status).toBe(403);

    let r = await json(await call(o.owner, "GET", url("Deal desk")));
    expect(r.parent).toMatchObject({ current: { name: "GTM Ops" }, source: "directory", directory: { name: "GTM Ops" } });

    let res = await call(o.owner, "PUT", url("Deal desk"), { parent: { groupId: o.groups["Sales Engineering"] }, lead: { userId: o.users.jordan.userId } });
    expect(res.status).toBe(200);
    r = await json(res);
    expect(r.parent).toMatchObject({ current: { name: "Sales Engineering" }, source: "admin", directory: { name: "GTM Ops" } });
    expect(r.lead).toMatchObject({ current: { name: "Jordan" }, source: "admin", directory: { name: "Dana" } });

    // Sales under Deal desk would loop (Deal desk is inside Sales).
    res = await call(o.owner, "PUT", url("Sales"), { parent: { groupId: o.groups["Deal desk"] } });
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe("team_loop");
    expect((await call(o.owner, "PUT", url("Sales"), { parent: { groupId: o.groups.Sales } })).status).toBe(409);

    // A lead must be a member; nonsense bodies are 400.
    const stranger = await signUp("stranger-p1@example.com");
    expect((await call(o.owner, "PUT", url("Sales"), { lead: { userId: stranger.userId } })).status).toBe(400);
    expect((await call(o.owner, "PUT", url("Sales"), {})).status).toBe(400);
    expect((await call(o.owner, "PUT", url("Sales"), { parent: "elsewhere" })).status).toBe(400);

    r = await json(await call(o.owner, "PUT", url("Deal desk"), { parent: "directory", lead: "directory" }));
    expect(r.parent).toMatchObject({ current: { name: "GTM Ops" }, source: "directory" });
    expect(r.lead).toMatchObject({ current: { name: "Dana" }, source: "directory" });
  });
});

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const b = (await res.json()) as any;
  return { isError: (b.result?.isError ?? false) as boolean, data: b.result?.structuredContent as any, text: b.result?.content?.[0]?.text as string };
}

describe("MCP list_teams and set_team_placement", () => {
  it("an agent reads the tree the person sees, and an admin's assistant fixes a team", async () => {
    const o = await setup("mcp1", { sealed: false });
    const jordanTok = (await createMcpToken({ userId: o.users.jordan.userId, organizationId: o.org }, "j")).token;
    const r = await mcp(jordanTok, "list_teams", {});
    expect(r.isError).toBe(false);
    const teams = Object.fromEntries(r.data.teams.map((t: any) => [t.name, t]));
    expect(Object.keys(teams).sort()).toEqual(["Deal desk", "GTM Ops", "Sales"]);
    expect(teams["Deal desk"]).toMatchObject({ partOf: { name: "GTM Ops" }, partOfSource: "directory", lead: { name: "Dana" }, yourSpace: "own" });
    // A member gets no email or user id for a lead.
    expect(teams["Deal desk"].lead.email).toBeUndefined();
    // A member cannot fix the tree.
    const refused = await mcp(jordanTok, "set_team_placement", { teamId: o.groups["Deal desk"], partOf: null });
    expect(refused.isError).toBe(true);

    const ownerTok = (await createMcpToken({ userId: o.owner.userId, organizationId: o.org }, "o")).token;
    const all = await mcp(ownerTok, "list_teams", {});
    expect(all.data.teams).toHaveLength(4);
    const lead = (all.data.teams as any[]).find((t) => t.name === "Deal desk").lead;
    expect(lead).toMatchObject({ name: "Dana", email: o.users.dana.email });
    // An agent token an admin minted reads names only.
    const participantId = await seedAgentParticipant(o.org, "Helper", o.owner.userId);
    const agentTok = (await createAgentToken({ organizationId: o.org, mintedBy: o.owner.userId, participantId, name: "a", scopes: [] })).token;
    const viaAgent = await mcp(agentTok, "list_teams", {});
    expect(viaAgent.isError).toBe(false);
    for (const t of viaAgent.data.teams as any[]) if (t.lead) expect(Object.keys(t.lead)).toEqual(["name"]);
    const fixed = await mcp(ownerTok, "set_team_placement", {
      teamId: o.groups["Deal desk"],
      partOf: o.groups.Sales,
      lead: o.users.jordan.email,
    });
    expect(fixed.isError).toBe(false);
    expect(fixed.data).toMatchObject({ parent: { current: { name: "Sales" }, source: "admin" }, lead: { current: { name: "Jordan" }, source: "admin" } });
    const loop = await mcp(ownerTok, "set_team_placement", { teamId: o.groups.Sales, partOf: o.groups["Deal desk"] });
    expect(loop.isError).toBe(true);
    const back = await mcp(ownerTok, "set_team_placement", { teamId: o.groups["Deal desk"], partOf: "directory", lead: "directory" });
    expect(back.data.parent).toMatchObject({ current: { name: "GTM Ops" }, source: "directory" });
    const stranger = await mcp(ownerTok, "set_team_placement", { teamId: o.groups.Sales, lead: "nobody@example.com" });
    expect(stranger.isError).toBe(true);
  });
});
