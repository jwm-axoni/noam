import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildIndexNotes, INDEX_FRONTMATTER } from "../scripts/demo/content.js";
import { createApp } from "../src/http/app.js";
import { isHiddenHead } from "../src/registry/note-kinds.js";
import { encodeListCursor } from "../src/http/routes/sidebar-lists.js";
import { indexDoc } from "../src/index/indexer.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  sealVault,
  seedDeny,
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * The web sidebar's read endpoints (`src/http/routes/sidebar-lists.ts`):
 * `/vaults/:id/types`, `/vaults/:id/notes-list` and `/orgs/:id/teams`, all
 * computed over the caller's readable set only.
 */

const app = createApp(testAppDeps());

async function req(user: TestUser | null, method: string, path: string) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(new Request(`http://local/api${path}`, { method, headers }));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const get = (user: TestUser | null, path: string) => req(user, "GET", path);

/** Store a note body as CRDT state and index it (note_index + note_knowledge_state). */
async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

let n = 0;

async function fixture() {
  const org = await seedOrg("Example Team", `sidebar-${++n}-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@sidebar.test`);
  const alice = await signUp(`alice-${randomUUID()}@sidebar.test`);
  const bob = await signUp(`bob-${randomUUID()}@sidebar.test`);
  const outsider = await signUp(`out-${randomUUID()}@sidebar.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedMember(org, bob.userId, "member");
  await seedVaultGrant(org, "edit"); // a Shared vault
  const vault = await seedVault(org);

  const eng = await seedFolder(vault, null, "Eng", "Eng");
  const sub = await seedFolder(vault, eng, "Sub", "Eng/Sub");
  const sales = await seedFolder(vault, null, "Sales", "Sales");

  const spec = await seedNote(vault, eng, "Eng/spec.md", alice.userId);
  await body(spec, "---\ntype: spec\n---\n# Spec\nThe spec body.");
  const deep = await seedNote(vault, sub, "Eng/Sub/deep.md", alice.userId);
  await body(deep, "---\ntype: spec\n---\nDeep note.");
  const deal = await seedNote(vault, sales, "Sales/deal.md", bob.userId);
  await body(deal, "---\ntype:   deal  \nstatus: open\n---\nA deal.");
  const readme = await seedNote(vault, null, "readme.md", owner.userId);
  await body(readme, "Just a readme.");
  // Item set to Private (which drops the team, the group grants and even
  // authorship), shared with bob by name: alice cannot read it, bob can.
  const secret = await seedNote(vault, eng, "Eng/secret.md", bob.userId);
  await body(secret, "---\ntype: spec\n---\nSecret.");
  await seedItemPrivate(org, "file", secret);
  await seedShare(org, "file", secret, bob.userId, "view");
  // A folder companion: never listed, never counted.
  const companion = await seedNote(vault, eng, "Eng/Eng.md", alice.userId);
  await body(companion, "---\nnoam_kind: folder-presentation\ntype: spec\n---\n");
  // A deleted note.
  const gone = await seedNote(vault, eng, "Eng/gone.md", alice.userId);
  await body(gone, "---\ntype: spec\n---\nGone.");
  await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);

  // Bob's personal space ("My notes"), with a typed note.
  const ps = await req(bob, "POST", `/vaults/${vault}/personal-space`);
  expect(ps.status).toBe(201);
  const personal = await seedNote(vault, ps.body.folderId, `${ps.body.path}/mine.md`, bob.userId);
  await body(personal, "---\ntype: spec\n---\nMine.");

  // Groups.
  const engineers = await seedGroup(org, "Engineers");
  await seedGroupMember(engineers, alice.userId);
  await seedGroupShare(org, "folder", eng, engineers, "view");
  const salesDept = await seedGroup(org, "Sales team", "department");
  await seedGroupMember(salesDept, bob.userId);
  await seedGroupShare(org, "folder", sales, salesDept, "edit");
  const ghost = await seedGroup(org, "Ghost"); // reaches only bob's personal space
  await seedGroupMember(ghost, alice.userId);
  await seedGroupShare(org, "folder", ps.body.folderId, ghost, "edit");
  const secretOnly = await seedGroup(org, "Secret only"); // reaches only the Private note
  await seedGroupShare(org, "file", secret, secretOnly, "view");
  const empty = await seedGroup(org, "Empty"); // no grants at all
  await seedGroupMember(empty, alice.userId);

  return {
    org, vault, owner, alice, bob, outsider,
    folders: { eng, sub, sales, personal: ps.body.folderId as string },
    notes: { spec, deep, deal, readme, secret, companion, gone, personal },
    groups: { engineers, salesDept, ghost, secretOnly, empty },
  };
}

type Fx = Awaited<ReturnType<typeof fixture>>;

async function listAll(user: TestUser, vault: string, query: string, limit: number) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let total = -1;
  do {
    const q = `${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await get(user, `/vaults/${vault}/notes-list?${q}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items.length).toBeLessThanOrEqual(limit);
    if (total === -1) total = res.body.total;
    else expect(res.body.total).toBe(total);
    for (const it of res.body.items) ids.push(it.docId);
    cursor = res.body.nextCursor;
    if (++pages > 50) throw new Error("paging did not end");
  } while (cursor);
  return { ids, total, pages };
}

describe("sidebar lists", () => {
  let f: Fx;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });
  afterAll(async () => {
    await resetDb();
  });

  describe("GET /vaults/:vaultId/types", () => {
    it("counts frontmatter types over the caller's readable set only", async () => {
      const res = await get(f.alice, `/vaults/${f.vault}/types`);
      expect(res.status).toBe(200);
      // secret (item-Private), bob's personal note, the companion and the deleted note are not counted.
      expect(res.body).toEqual({ types: [{ value: "spec", count: 2 }, { value: "deal", count: 1 }] });

      // Bob reads the Private note shared with him by name, and his own space.
      const asBob = await get(f.bob, `/vaults/${f.vault}/types`);
      expect(asBob.body.types).toEqual([{ value: "spec", count: 4 }, { value: "deal", count: 1 }]);
    });

    it("narrows to a team's space or a folder subtree, never wider than the readable set", async () => {
      const team = await get(f.alice, `/vaults/${f.vault}/types?teamGroupId=${f.groups.engineers}`);
      expect(team.status).toBe(200);
      // Engineers reaches Eng (spec + deep); the Private secret stays out.
      expect(team.body.types).toEqual([{ value: "spec", count: 2 }]);
      const folder = await get(f.bob, `/vaults/${f.vault}/types?folderId=${f.folders.personal}`);
      expect(folder.body.types).toEqual([{ value: "spec", count: 1 }]);
      // Someone else's My notes: nothing, not a 403 that says it exists.
      const other = await get(f.alice, `/vaults/${f.vault}/types?folderId=${f.folders.personal}`);
      expect(other.body.types).toEqual([]);
      const bad = await get(f.alice, `/vaults/${f.vault}/types?teamGroupId=a%00b`);
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("invalid_param");
    });

    it("sorts by count, then value", async () => {
      for (const t of ["beta", "alpha"]) {
        const id = await seedNote(f.vault, null, `${t}.md`, f.alice.userId);
        await body(id, `---\ntype: ${t}\n---\n`);
      }
      const res = await get(f.alice, `/vaults/${f.vault}/types`);
      expect(res.body.types.map((t: any) => t.value)).toEqual(["spec", "alpha", "beta", "deal"]);
    });
  });

  describe("GET /vaults/:vaultId/notes-list", () => {
    it("lists readable live notes with their fields", async () => {
      await pool.query(
        "INSERT INTO note_approvals (doc_id, vault_id, revision, content) VALUES ($1, $2, $3, $4), ($5, $2, 'stale-rev', 'old')",
        [f.notes.spec, f.vault, revisionOf("---\ntype: spec\n---\n# Spec\nThe spec body."), "approved", f.notes.deep],
      );
      await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1)", [f.org]);
      await pool.query(
        "INSERT INTO note_freshness (doc_id, org_id, vault_id, state) VALUES ($1, $2, $3, 'due')",
        [f.notes.spec, f.org, f.vault],
      );
      const res = await get(f.alice, `/vaults/${f.vault}/notes-list`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.total).toBe(4);
      expect(res.body.nextCursor).toBeNull();
      const ids = res.body.items.map((i: any) => i.docId).sort();
      expect(ids).toEqual([f.notes.spec, f.notes.deep, f.notes.deal, f.notes.readme].sort());
      const byId = new Map(res.body.items.map((i: any) => [i.docId, i]));
      const { rows } = await pool.query(`SELECT name FROM "user" WHERE id = $1`, [f.alice.userId]);
      expect(byId.get(f.notes.spec)).toEqual({
        docId: f.notes.spec,
        relPath: "Eng/spec.md",
        excerpt: "Spec The spec body.",
        approval: "approved",
        freshness: "due",
        team: "Engineers",
        updatedAt: expect.any(String),
        createdAt: expect.any(String),
        ownerName: rows[0].name,
        tags: [],
        icon: null,
        type: "spec",
      });
      expect(byId.get(f.notes.deep)).toMatchObject({ approval: "draft", freshness: null, team: "Engineers" });
      // A row's type is read like the Types section reads it: trimmed, and null when the page names none.
      expect(byId.get(f.notes.deal)).toMatchObject({ approval: "none", team: "Sales team", type: "deal" });
      expect(byId.get(f.notes.readme)).toMatchObject({ team: null, excerpt: "Just a readme.", type: null });
    });

    it("filters by type, folder subtree and team", async () => {
      const ids = async (q: string, u = f.alice) => {
        const res = await get(u, `/vaults/${f.vault}/notes-list?${q}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.total).toBe(res.body.items.length);
        return res.body.items.map((i: any) => i.docId).sort();
      };
      expect(await ids("type=spec")).toEqual([f.notes.spec, f.notes.deep].sort());
      expect(await ids("type=deal")).toEqual([f.notes.deal]);
      expect(await ids("type=Deal")).toEqual([]); // values keep their case, like /properties
      expect(await ids(`folderId=${f.folders.eng}`)).toEqual([f.notes.spec, f.notes.deep].sort());
      expect(await ids(`folderId=${f.folders.sub}`)).toEqual([f.notes.deep]);
      expect(await ids(`folderId=${f.folders.personal}`)).toEqual([]);
      expect(await ids(`folderId=${randomUUID()}`)).toEqual([]);
      expect(await ids(`teamGroupId=${f.groups.engineers}`)).toEqual([f.notes.spec, f.notes.deep].sort());
      expect(await ids(`teamGroupId=${f.groups.salesDept}`)).toEqual([f.notes.deal]);
      expect(await ids(`teamGroupId=${f.groups.ghost}`)).toEqual([]);
      expect(await ids(`teamGroupId=${f.groups.secretOnly}`)).toEqual([]);
      expect(await ids(`type=spec&folderId=${f.folders.sub}&teamGroupId=${f.groups.engineers}`)).toEqual([f.notes.deep]);
      // Bob reaches the Private note shared with him, and his own space.
      expect(await ids("type=spec", f.bob)).toEqual(
        [f.notes.spec, f.notes.deep, f.notes.secret, f.notes.personal].sort(),
      );
      // Item-Private drops group grants: the note is bob's by name, not through the team.
      expect(await ids(`teamGroupId=${f.groups.secretOnly}`, f.bob)).toEqual([]);
      expect(await ids(`teamGroupId=${f.groups.engineers}`, f.bob)).toEqual([f.notes.spec, f.notes.deep].sort());
    });

    it("a vault-wide group grant reaches every readable note", async () => {
      const all = await seedGroup(f.org, "Everyone");
      await seedGroupShare(f.org, "vault", f.org, all, "view");
      const res = await get(f.alice, `/vaults/${f.vault}/notes-list?teamGroupId=${all}`);
      expect(res.body.total).toBe(4);
      // The closest grant names the team: a folder grant beats the vault one.
      const byId = new Map(res.body.items.map((i: any) => [i.docId, i.team]));
      expect(byId.get(f.notes.spec)).toBe("Engineers");
      expect(byId.get(f.notes.readme)).toBe("Everyone");
    });

    it("pages with a keyset cursor without duplicates or skips", async () => {
      const extra: string[] = [];
      for (let i = 0; i < 9; i++) {
        const id = await seedNote(f.vault, null, `page-${i % 3}-${i}.md`, f.alice.userId);
        extra.push(id);
      }
      // Ties on the timestamp and on the title are broken by doc id.
      await pool.query("UPDATE notes SET last_edited_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY($1)", [extra]);
      await pool.query("UPDATE notes SET title = 'Same title' WHERE id = ANY($1)", [extra.slice(0, 5)]);
      const expected = [f.notes.spec, f.notes.deep, f.notes.deal, f.notes.readme, ...extra].sort();
      await pool.query("UPDATE notes SET created_at = '2026-01-02T00:00:00.654321Z' WHERE id = ANY($1)", [extra.slice(2, 7)]);
      for (const sort of ["updated", "title", "created", "name"]) {
        const { ids, total, pages } = await listAll(f.alice, f.vault, `sort=${sort}`, 4);
        expect(total).toBe(13);
        expect(pages).toBe(4);
        expect(new Set(ids).size).toBe(ids.length);
        expect([...ids].sort()).toEqual(expected);
      }
      const byUpdated = await listAll(f.alice, f.vault, "sort=updated", 200);
      const { rows } = await pool.query(
        `SELECT id FROM notes WHERE id = ANY($1) ORDER BY COALESCE(last_edited_at, updated_at) DESC, id COLLATE "C" DESC`,
        [expected],
      );
      expect(byUpdated.ids).toEqual(rows.map((r) => r.id));
      const byCreated = await listAll(f.alice, f.vault, "sort=created", 3);
      const created = await pool.query(
        `SELECT id FROM notes WHERE id = ANY($1) ORDER BY floor(extract(epoch FROM created_at) * 1000000) DESC, id COLLATE "C" DESC`,
        [expected],
      );
      expect(byCreated.ids).toEqual(created.rows.map((r) => r.id));
      // sort=name is the name a row shows (the file's stem, any case), not the index title.
      await pool.query("UPDATE notes SET rel_path = 'Zebra.md', title = 'Apple' WHERE id = $1", [extra[0]]);
      await pool.query("UPDATE notes SET rel_path = 'apple.md', title = 'Zebra' WHERE id = $1", [extra[1]]);
      const byName = await listAll(f.alice, f.vault, "sort=name", 3);
      const named = await pool.query(
        `SELECT id FROM notes WHERE id = ANY($1)
          ORDER BY lower(regexp_replace(regexp_replace(rel_path, '^.*/', ''), '\\.md$', '', 'i')) COLLATE "C", id COLLATE "C"`,
        [expected],
      );
      expect(byName.ids).toEqual(named.rows.map((r) => r.id));
      expect(byName.ids.indexOf(extra[1])).toBeLessThan(byName.ids.indexOf(extra[0]));
      // Filters page too.
      const typed = await listAll(f.alice, f.vault, "type=spec", 1);
      expect(typed.ids.sort()).toEqual([f.notes.spec, f.notes.deep].sort());
    });

    it("gives each row its tags and icon from the frontmatter", async () => {
      const a = await seedNote(f.vault, null, "tagged.md", f.alice.userId);
      await body(a, "---\ntags: [onboarding, \"#HR\", hr, policy]\nnoam_presentation_version: 1\nnoam_icon: \"emoji:🧭\"\n---\nTagged.");
      const b = await seedNote(f.vault, null, "lucide.md", f.alice.userId);
      await body(b, "---\nnoam_presentation_version: 1\nnoam_icon: lucide:book-open\nnoam_icon_color: teal\n---\nBook.");
      const c = await seedNote(f.vault, null, "bad-icon.md", f.alice.userId);
      await body(c, "---\nnoam_presentation_version: 1\nnoam_icon: lucide:Not Valid!\ntags: []\n---\nNope.");
      // One string is split on commas and spaces, and a number is no tag, as `/tags` reads them.
      const d = await seedNote(f.vault, null, "scalar-tags.md", f.alice.userId);
      await body(d, "---\ntags: hr, finance\n---\nScalar.");
      const e = await seedNote(f.vault, null, "number-tags.md", f.alice.userId);
      await body(e, "---\ntags: [2024, true, \"##real\"]\n---\nNumbers.");
      const res = await get(f.alice, `/vaults/${f.vault}/notes-list?limit=200`);
      expect(res.status).toBe(200);
      const byId = new Map(res.body.items.map((i: any) => [i.docId, i]));
      expect(byId.get(a)).toMatchObject({ tags: ["onboarding", "HR", "policy"], icon: { kind: "emoji", value: "🧭" } });
      expect(byId.get(b)).toMatchObject({ tags: [], icon: { kind: "lucide", id: "book-open", color: "teal" } });
      expect(byId.get(c)).toMatchObject({ tags: [], icon: null });
      expect(byId.get(d)).toMatchObject({ tags: ["hr", "finance"] });
      expect(byId.get(e)).toMatchObject({ tags: ["real"] });
      expect(await get(f.alice, `/vaults/${f.vault}/notes-list?sort=created`)).toMatchObject({ status: 200 });
    });

    it("refuses a bad cursor, limit or sort with 400", async () => {
      const bad = [
        "cursor=not-a-cursor",
        `cursor=${Buffer.from("[1,2]").toString("base64url")}`,
        `cursor=${encodeListCursor({ s: "updated", t: "99999999999999999999", d: "x" })}`,
        `cursor=${encodeListCursor({ s: "updated", t: "12.5", d: "x" })}`,
        `cursor=${encodeListCursor({ s: "updated", t: "1", d: "" })}`,
        // A title cursor is not an updated cursor.
        `sort=updated&cursor=${encodeListCursor({ s: "title", t: "a", d: "x" })}`,
        "limit=0",
        "limit=201",
        "limit=abc",
        "sort=random",
        `type=${"x".repeat(300)}`,
      ];
      for (const q of bad) {
        const res = await get(f.alice, `/vaults/${f.vault}/notes-list?${q}`);
        expect(res.status, q).toBe(400);
      }
      const ok = await get(f.alice, `/vaults/${f.vault}/notes-list?sort=title&limit=200&cursor=${encodeListCursor({ s: "title", t: "a", d: "x" })}`);
      expect(ok.status).toBe(200);
    });

    it("answers a NUL byte in a param or the cursor with 400, never 500", async () => {
      for (const q of ["folderId=a%00b", "teamGroupId=a%00b", "type=a%00b"]) {
        const res = await get(f.alice, `/vaults/${f.vault}/notes-list?${q}`);
        expect(res.status, q).toBe(400);
        expect(res.body.code, q).toBe("invalid_param");
      }
      for (const [sort, t, d] of [
        ["title", "a\u0000b", "x"],
        ["title", "a", "x\u0000y"],
        ["updated", "1", "x\u0000y"],
      ] as const) {
        const res = await get(
          f.alice,
          `/vaults/${f.vault}/notes-list?sort=${sort}&cursor=${encodeListCursor({ s: sort, t, d })}`,
        );
        expect(res.status, `${sort} ${JSON.stringify([t, d])}`).toBe(400);
        expect(res.body.code).toBe("invalid_cursor");
      }
    });

    it("pages sort=title through long ASCII and CJK titles with limit=1", async () => {
      const ascii = "A" + "x".repeat(2099);
      const longIds: string[] = [];
      for (const title of [ascii, ascii + "tail", "B" + "漢".repeat(1099), "C" + "😀".repeat(600)]) {
        const id = await seedNote(f.vault, null, `long-${longIds.length}.md`, f.alice.userId);
        await pool.query("UPDATE notes SET title = $2 WHERE id = $1", [id, title]);
        longIds.push(id);
      }
      const expected = [f.notes.spec, f.notes.deep, f.notes.deal, f.notes.readme, ...longIds].sort();
      const { ids, total } = await listAll(f.alice, f.vault, "sort=title", 1);
      expect(total).toBe(8);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual(expected);
      // The two ASCII titles share their first 512 characters: the id breaks the tie.
      const [a, b] = [longIds[0], longIds[1]].sort();
      expect(ids.indexOf(a) + 1).toBe(ids.indexOf(b));
    });
  });

  describe("GET /orgs/:orgId/teams", () => {
    it("lists only teams that reach readable notes, with the caller's membership", async () => {
      const res = await get(f.alice, `/orgs/${f.org}/teams`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        teams: [
          {
            groupId: f.groups.engineers,
            name: "Engineers",
            kind: "group",
            noteCount: 2,
            locked: true,
            isMember: true,
            // Only the caller's OWN teams carry the space details.
            memberCount: 1,
            folders: [{ id: f.folders.eng, vaultId: f.vault }],
          },
          { groupId: f.groups.salesDept, name: "Sales team", kind: "department", noteCount: 1, isMember: false },
        ],
      });
      // Bob READS his own space and the Private note shared with him, but both
      // are item-Private, where group grants reach nothing: Ghost and Secret
      // only stay hidden for him too, and Engineers does not count the secret.
      const asBob = await get(f.bob, `/orgs/${f.org}/teams`);
      expect(asBob.body.teams.map((t: any) => [t.name, t.noteCount, t.isMember])).toEqual([
        ["Engineers", 2, false],
        ["Sales team", 1, true],
      ]);
      // Once the secret is no longer Private, its group grant counts for bob.
      await pool.query("DELETE FROM shares WHERE resource_id = $1 AND principal_type = 'org'", [f.notes.secret]);
      const after = await get(f.bob, `/orgs/${f.org}/teams`);
      expect(after.body.teams.map((t: any) => [t.name, t.noteCount])).toEqual([
        ["Engineers", 3],
        ["Sales team", 1],
        ["Secret only", 1],
      ]);
      for (const t of asBob.body.teams) expect(Object.keys(t).sort()).not.toContain("members");
    });

    it("gives the caller's own teams their size and folders, never another team's", async () => {
      // A second Engineers grant, on Sales, and a second member.
      await seedGroupShare(f.org, "folder", f.folders.sales, f.groups.engineers, "view");
      await seedGroupMember(f.groups.engineers, f.owner.userId);
      const eng = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.find((t: any) => t.name === "Engineers");
      expect(eng.memberCount).toBe(2);
      // Ordered by path; both are folders alice can see.
      expect(eng.folders).toEqual([
        { id: f.folders.eng, vaultId: f.vault },
        { id: f.folders.sales, vaultId: f.vault },
      ]);
      const sales = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.find((t: any) => t.name === "Sales team");
      expect(sales).not.toHaveProperty("memberCount");
      expect(sales).not.toHaveProperty("folders");
    });

    it("leaves a team folder the caller cannot see out of its folders", async () => {
      // Ghost's only grant is bob's personal space, which alice cannot see:
      // the team is not listed at all, so its folder never leaks.
      const names = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.map((t: any) => t.name);
      expect(names).not.toContain("Ghost");
      // Engineers gains a grant on a folder Private to alice.
      const hidden = await seedFolder(f.vault, null, "Hidden", "Hidden");
      await seedItemPrivate(f.org, "folder", hidden);
      await seedGroupShare(f.org, "folder", hidden, f.groups.engineers, "view");
      const eng = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.find((t: any) => t.name === "Engineers");
      expect(eng.folders.map((x: any) => x.id)).toEqual([f.folders.eng]);
    });

    it("lists the caller's own team over an empty folder, so its space exists before its first note", async () => {
      const g = await seedGroup(f.org, "Marketing");
      const mkt = await seedFolder(f.vault, null, "Marketing", "Marketing");
      await seedGroupShare(f.org, "folder", mkt, g, "view");
      // Not a member yet: nothing to list.
      expect((await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.map((t: any) => t.name)).not.toContain("Marketing");
      await seedGroupMember(g, f.alice.userId);
      const teams = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams;
      expect(teams.find((t: any) => t.name === "Marketing")).toEqual({
        groupId: g,
        name: "Marketing",
        kind: "group",
        noteCount: 0,
        locked: true,
        isMember: true,
        memberCount: 1,
        folders: [{ id: mkt, vaultId: f.vault }],
      });
      // Still ordered by name with the teams that reach notes.
      expect(teams.map((t: any) => t.name)).toEqual(["Engineers", "Marketing", "Sales team"]);
      // A folder the caller cannot see gives no space, so the team stays out.
      await seedItemPrivate(f.org, "folder", mkt);
      expect((await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.map((t: any) => t.name)).not.toContain("Marketing");
    });

    it("hides a team whose only content is deleted", async () => {
      const g = await seedGroup(f.org, "Leftovers");
      await seedGroupShare(f.org, "file", f.notes.gone, g, "edit");
      const names = (await get(f.owner, `/orgs/${f.org}/teams`)).body.teams.map((t: any) => t.name);
      expect(names).not.toContain("Leftovers");
      expect(names).not.toContain("Empty");
    });
  });

  describe("team gates", () => {
    it("/teams counts only readable notes, also when the unreadable one is not Private", async () => {
      // A per-user deny (not item-Private) takes one Eng note from alice only.
      await seedDeny(f.org, "file", f.notes.deep, f.alice.userId);
      const denyOnly = await seedGroup(f.org, "Deny only");
      await seedGroupShare(f.org, "file", f.notes.deep, denyOnly, "view");
      const teams = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams;
      expect(teams.map((t: any) => [t.name, t.noteCount])).toEqual([
        ["Engineers", 1],
        ["Sales team", 1],
      ]);
      const asBob = (await get(f.bob, `/orgs/${f.org}/teams`)).body.teams;
      expect(asBob.map((t: any) => [t.name, t.noteCount])).toContainEqual(["Deny only", 1]);

      // A sealed vault: the group grant lifts its members only.
      const org = await seedOrg("Sealed", `sealed-${randomUUID()}`);
      await seedMember(org, f.alice.userId, "member");
      await seedMember(org, f.bob.userId, "member");
      await sealVault(org);
      const vault = await seedVault(org);
      const ops = await seedFolder(vault, null, "Ops", "Ops");
      await seedNote(vault, ops, "Ops/runbook.md", f.alice.userId);
      const g = await seedGroup(org, "Ops team");
      await seedGroupMember(g, f.bob.userId);
      await seedGroupShare(org, "folder", ops, g, "view");
      expect((await get(f.alice, `/orgs/${org}/teams`)).body.teams).toEqual([]);
      expect((await get(f.bob, `/orgs/${org}/teams`)).body.teams.map((t: any) => [t.name, t.noteCount])).toEqual([
        ["Ops team", 1],
      ]);
    });

    it("never names a team for a note under an item set Private", async () => {
      // bob reads the Private secret by name; Engineers' folder grant covers it but is dropped.
      const items = (await get(f.bob, `/vaults/${f.vault}/notes-list?limit=200`)).body.items;
      const secret = items.find((i: any) => i.docId === f.notes.secret);
      expect(secret).toBeDefined();
      expect(secret.team).toBeNull();
      expect(items.find((i: any) => i.docId === f.notes.spec).team).toBe("Engineers");
    });

    it("a Private ancestor covers a group grant on a subfolder", async () => {
      const priv = await seedFolder(f.vault, null, "Priv", "Priv");
      const inner = await seedFolder(f.vault, priv, "Inner", "Priv/Inner");
      const deeper = await seedFolder(f.vault, inner, "Deeper", "Priv/Inner/Deeper");
      const x = await seedNote(f.vault, deeper, "Priv/Inner/Deeper/x.md", f.owner.userId);
      await seedItemPrivate(f.org, "folder", priv);
      await seedShare(f.org, "file", x, f.alice.userId, "view");
      const g = await seedGroup(f.org, "Inner team");
      await seedGroupMember(g, f.alice.userId);
      await seedGroupShare(f.org, "folder", inner, g, "edit");

      const list = await get(f.alice, `/vaults/${f.vault}/notes-list?limit=200`);
      const item = list.body.items.find((i: any) => i.docId === x);
      expect(item).toBeDefined(); // readable by name
      expect(item.team).toBeNull();
      expect((await get(f.alice, `/vaults/${f.vault}/notes-list?teamGroupId=${g}`)).body.total).toBe(0);
      const names = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.map((t: any) => t.name);
      expect(names).not.toContain("Inner team");
    });

    it("a deleted group reaches nothing and names nothing", async () => {
      const g = await seedGroup(f.org, "AAA deleted");
      await seedGroupMember(g, f.alice.userId);
      // A grant on the note itself would win the team name over Engineers' folder grant.
      await seedGroupShare(f.org, "file", f.notes.spec, g, "edit");
      await seedGroupShare(f.org, "folder", f.folders.eng, g, "edit");
      const live = await get(f.alice, `/vaults/${f.vault}/notes-list?limit=200`);
      expect(live.body.items.find((i: any) => i.docId === f.notes.spec).team).toBe("AAA deleted");

      await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [g]);
      const after = await get(f.alice, `/vaults/${f.vault}/notes-list?limit=200`);
      expect(after.body.items.find((i: any) => i.docId === f.notes.spec).team).toBe("Engineers");
      expect((await get(f.alice, `/vaults/${f.vault}/notes-list?teamGroupId=${g}`)).body.total).toBe(0);
      const names = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams.map((t: any) => t.name);
      expect(names).toEqual(["Engineers", "Sales team"]);
    });
  });

  describe("hidden kinds (noam_kind: index)", () => {
    it("the demo seed marks every generated index page", () => {
      const pages = buildIndexNotes(["Eng/spec.md", "Eng/Sub/deep.md", "Sales/deal.md"]);
      expect(pages.map((p) => p.relPath)).toEqual(["Eng/_Index.md", "Sales/_Index.md", "_Workspace Index.md"]);
      for (const p of pages) {
        expect(p.body.startsWith(INDEX_FRONTMATTER)).toBe(true);
        expect(isHiddenHead(p.body)).toBe(true);
      }
    });

    it("an index page is left out of whats-new, notes-list, types, teams and recent, but not needs-review", async () => {
      const idx = await seedNote(f.vault, f.folders.eng, "Eng/_Index.md", f.alice.userId);
      await body(idx, "---\nnoam_kind: index\ntype: spec\n---\n# Eng\n\n- [[spec]]\n");
      // A real note whose name starts with "_" is NOT hidden: the server never judges by filename.
      const underscore = await seedNote(f.vault, null, "_scratch.md", f.alice.userId);
      await body(underscore, "Scratch.");

      const list = await get(f.alice, `/vaults/${f.vault}/notes-list?limit=200`);
      const ids = list.body.items.map((i: any) => i.docId);
      expect(ids).not.toContain(idx);
      expect(ids).toContain(underscore);
      expect(list.body.total).toBe(5);
      expect((await get(f.alice, `/vaults/${f.vault}/notes-list?folderId=${f.folders.eng}`)).body.total).toBe(2);
      expect((await get(f.alice, `/vaults/${f.vault}/notes-list?type=spec`)).body.total).toBe(2);
      expect((await get(f.alice, `/vaults/${f.vault}/types`)).body.types).toEqual([
        { value: "spec", count: 2 },
        { value: "deal", count: 1 },
      ]);
      const teams = (await get(f.alice, `/orgs/${f.org}/teams`)).body.teams;
      expect(teams.find((t: any) => t.name === "Engineers").noteCount).toBe(2);
      const recent = (await get(f.alice, `/vaults/${f.vault}/recent?limit=50`)).body.items.map((i: any) => i.id);
      expect(recent).not.toContain(idx);
      expect(recent).toContain(underscore);

      // The registry pull keeps every note (the desktop must still sync them) but
      // flags the scaffolding ones so the web folder tree can leave them out.
      // Without the opt-in nothing is flagged (desktop pulls skip the scan).
      const plain = await get(f.alice, `/notes?vaultId=${f.vault}`);
      expect(plain.body.notes.some((r: any) => "hidden" in r)).toBe(false);
      expect(plain.body.notes.map((r: any) => r.id)).toContain(idx);
      const pull = await get(f.alice, `/notes?vaultId=${f.vault}&flags=hidden`);
      expect(pull.status).toBe(200);
      const byId = new Map(pull.body.notes.map((r: any) => [r.id, r]));
      expect((byId.get(idx) as any)?.hidden).toBe(true);
      expect((byId.get(f.notes.companion) as any)?.hidden).toBe(true);
      expect((byId.get(underscore) as any)?.hidden).toBeUndefined();
      expect((byId.get(f.notes.spec) as any)?.hidden).toBeUndefined();

      const feed = await get(f.alice, `/orgs/${f.org}/whats-new?limit=50`);
      expect(feed.status).toBe(200);
      const feedIds = feed.body.items.map((i: any) => i.docId);
      expect(feedIds).not.toContain(idx);
      expect(feedIds).not.toContain(f.notes.companion);
      expect(feedIds).toContain(underscore);
      expect(feedIds).toContain(f.notes.spec);

      // Needs review is unchanged: governance still flags the index page to its owner.
      await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1)", [f.org]);
      await pool.query(
        `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reviewer_kind)
         VALUES ($1, $2, $3, 'unapproved', 'owner')`,
        [idx, f.org, f.vault],
      );
      const review = await get(f.alice, `/orgs/${f.org}/needs-review`);
      expect(review.status).toBe(200);
      expect(review.body.items.map((i: any) => i.docId)).toContain(idx);
    });
  });

  it("gates every route like its siblings", async () => {
    for (const path of [`/vaults/${f.vault}/types`, `/vaults/${f.vault}/notes-list`]) {
      expect((await get(null, path)).status).toBe(401);
      expect((await get(f.outsider, path)).status).toBe(403);
    }
    expect((await get(f.alice, `/vaults/${randomUUID()}/types`)).status).toBe(404);
    expect((await get(f.alice, `/vaults/${randomUUID()}/notes-list`)).status).toBe(404);
    expect((await get(null, `/orgs/${f.org}/teams`)).status).toBe(401);
    expect((await get(f.outsider, `/orgs/${f.org}/teams`)).status).toBe(403);
    expect((await get(f.alice, `/orgs/${randomUUID()}/teams`)).status).toBe(403);
    // Sibling parity: the vault-reads routes and What's new answer the same.
    expect((await get(f.outsider, `/vaults/${f.vault}/tags`)).status).toBe(403);
    expect((await get(f.outsider, `/orgs/${f.org}/whats-new`)).status).toBe(403);
  });
});
