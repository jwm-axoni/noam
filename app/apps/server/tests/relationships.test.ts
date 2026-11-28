import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { applyOps } from "../src/knowledge/database-page.js";
import { planEditList, SetPropertyError } from "../src/knowledge/frontmatter-set.js";
import {
  linkTarget,
  readRelationships,
  RelationInputError,
  relationKeyOn,
  relationLabel,
  wikilinkFor,
} from "../src/knowledge/relationships.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedItemPrivate, seedLock, seedMember, seedNote, seedOrg, seedShare, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Relationships: the properties of a page whose values are links to other
 * pages (`knowledge/relationships.ts`), the list edit that writes them
 * (`frontmatter-set.ts planEditList`), the three MCP tools and the
 * `page-faces` read the web draws their cards with.
 */

const edit = (md: string, key: string, change: (items: string[]) => string[]) => applyOps(md, planEditList(md, key, change));
const add = (md: string, key: string, item: string) => edit(md, key, (items) => [...items, item]);
const drop = (md: string, key: string, item: string) => edit(md, key, (items) => items.filter((i) => i !== item));

describe("planEditList", () => {
  it("adds a list to a page with no frontmatter, and to one with none of that key", () => {
    expect(add("# Hello\n", "area", "[[People]]")).toBe('---\narea: ["[[People]]"]\n---\n# Hello\n');
    expect(add("---\ntype: policy\n---\nBody\n", "area", "[[People]]")).toBe('---\ntype: policy\narea: ["[[People]]"]\n---\nBody\n');
    // Nothing to remove from a key that is not there.
    expect(planEditList("---\ntype: policy\n---\n", "area", () => [])).toEqual([]);
    expect(planEditList("Body\n", "area", () => [])).toEqual([]);
  });

  it("keeps a one-line list on one line, each kept item with its own text", () => {
    const md = "---\nrelated_to: ['[[Travel]]', \"[[Cards]]\"] # see also\nowner: Sam\n---\n";
    expect(add(md, "related_to", "[[Tax]]")).toBe(
      "---\nrelated_to: ['[[Travel]]', \"[[Cards]]\", \"[[Tax]]\"] # see also\nowner: Sam\n---\n",
    );
    expect(drop(md, "related_to", "[[Travel]]")).toBe('---\nrelated_to: ["[[Cards]]"] # see also\nowner: Sam\n---\n');
    // The edit is the changed middle only.
    const ops = planEditList(md, "related_to", (items) => [...items, "[[Tax]]"]);
    expect(ops).toEqual([{ index: md.indexOf("]] # see") - 0 + 3 - 0, deleteLength: 0, insert: ', "[[Tax]]"' }].map((o) => ({ ...o, index: md.indexOf('"[[Cards]]"') + '"[[Cards]]"'.length })));
    expect(planEditList(md, "related_to", (items) => items)).toEqual([]);
  });

  it("turns a single value into a list, and an empty key into one", () => {
    expect(add('---\narea: "[[People]]"\n---\n', "area", "[[Finance]]")).toBe('---\narea: ["[[People]]", "[[Finance]]"]\n---\n');
    expect(add("---\narea:\nowner: Sam\n---\n", "area", "[[People]]")).toBe('---\narea: ["[[People]]"]\nowner: Sam\n---\n');
    expect(add("---\narea: # where\n---\n", "area", "[[People]]")).toBe('---\narea: ["[[People]]"] # where\n---\n');
  });

  it("keeps a block list a block list", () => {
    const md = '---\nbelongs_to:\n  - "[[Finance policies]]"\n  - "[[Handbook]]"\nowner: Sam\n---\nBody\n';
    expect(add(md, "belongs_to", "[[Tax]]")).toBe(
      '---\nbelongs_to:\n  - "[[Finance policies]]"\n  - "[[Handbook]]"\n  - "[[Tax]]"\nowner: Sam\n---\nBody\n',
    );
    expect(drop(md, "belongs_to", "[[Finance policies]]")).toBe('---\nbelongs_to:\n  - "[[Handbook]]"\nowner: Sam\n---\nBody\n');
  });

  it("removes the key's lines with its last item", () => {
    expect(drop('---\ntype: policy\narea: ["[[People]]"]\nowner: Sam\n---\n', "area", "[[People]]")).toBe("---\ntype: policy\nowner: Sam\n---\n");
    expect(drop('---\narea:\n  - "[[People]]"\nowner: Sam\n---\n', "area", "[[People]]")).toBe("---\nowner: Sam\n---\n");
    expect(drop('---\narea: "[[People]]"\n---\nBody\n', "area", "[[People]]")).toBe("---\n---\nBody\n");
  });

  it("keeps CRLF line endings and writes a key outside ASCII quoted", () => {
    expect(add("---\r\ntype: policy\r\n---\r\nBody\r\n", "area", "[[People]]")).toBe('---\r\ntype: policy\r\narea: ["[[People]]"]\r\n---\r\nBody\r\n');
    const md = add("---\ntype: policy\n---\n", "gehört_zu", "[[Handbuch]]");
    expect(md).toBe('---\ntype: policy\n"gehört_zu": ["[[Handbuch]]"]\n---\n');
    expect(add(md, "gehört_zu", "[[Reisen]]")).toBe('---\ntype: policy\n"gehört_zu": ["[[Handbuch]]", "[[Reisen]]"]\n---\n');
  });

  it("refuses every shape it does not model, and writes nothing", () => {
    const bad = [
      "---\narea: |\n  text\n---\n",
      "---\narea:\n  nested: yes\n---\n",
      "---\narea:\n  - one\n  # a note\n  - two\n---\n",
      "---\narea:\n  - one # why\n---\n",
      "---\narea:\n  - [a, b]\n---\n",
      "---\narea: [a, [b]]\n---\n",
      "---\narea: {a: b}\n---\n",
      "---\narea: [a, b] trailing\n---\n",
      "---\narea: &anchor value\n---\n",
      "---\narea: one\narea: two\n---\n",
      "---\narea: [a,\n  b]\n---\n",
      "---\ntype: policy\n",
    ];
    for (const md of bad) expect(() => planEditList(md, "area", (items) => [...items, "[[X]]"]), md).toThrow(SetPropertyError);
    expect(() => planEditList("---\n---\n", "noam_kind", () => ["x"])).toThrow(SetPropertyError);
    expect(() => planEditList("---\n---\n", "a: b", () => ["x"])).toThrow(SetPropertyError);
    expect(() => planEditList("---\n---\n", "area", () => ["two\nlines"])).toThrow(SetPropertyError);
    expect(() => planEditList("---\n---\n", "area", () => Array.from({ length: 51 }, (_, i) => `[[P${i}]]`))).toThrow(SetPropertyError);
  });
});

describe("a page's relationships", () => {
  it("are the properties whose values are all page links", () => {
    const md = [
      "---",
      "type: Policy",
      "tags: [hr, finance]",
      'area: "[[People & HR]]"',
      'related_to: ["[[Travel]]", "[[Policies/Company card rules|the card rules]]", "[[Handbook#Expenses]]"]',
      "belongs_to:",
      '  - "[[Finance policies.md]]"',
      'mixed: ["[[Travel]]", plain]',
      "owner: Priya",
      "noam_icon: lucide:shield",
      "empty: []",
      "---",
      "See [[Travel]].",
    ].join("\n");
    expect(readRelationships(md)).toEqual([
      { key: "area", targets: ["People & HR"] },
      { key: "related_to", targets: ["Travel", "Policies/Company card rules", "Handbook"] },
      { key: "belongs_to", targets: ["Finance policies"] },
    ]);
    expect(readRelationships("No frontmatter [[Travel]]")).toEqual([]);
  });

  it("reads a link's page, and nothing that is not one link", () => {
    expect(linkTarget("[[Travel]]")).toBe("Travel");
    expect(linkTarget(" [[HR/Travel.md|trips]] ")).toBe("HR/Travel");
    for (const no of ["Travel", "[[Travel]] and more", "[[]]", "[[a]] [[b]]", "[Travel]", "[[#Heading]]"]) expect(linkTarget(no), no).toBeNull();
  });

  it("finds the key a name means on a page", () => {
    const md = '---\nBelongs to: "[[Handbook]]"\nowner: Priya\n---\n';
    expect(relationKeyOn(md, "belongs_to")).toBe("Belongs to");
    expect(relationKeyOn(md, " Depends on ")).toBe("depends_on");
    expect(relationKeyOn(md, "Abhängig von")).toBe("abhängig_von");
    expect(relationLabel("depends_on")).toBe("Depends on");
    // A property that holds something else is not a relationship to add to.
    for (const name of ["owner", "type", "tags", "noam_kind", "", "a: b", "x".repeat(41)]) {
      expect(() => relationKeyOn(md, name), name).toThrow(RelationInputError);
    }
  });

  it("links a page by its name, or by its path when a namesake exists", () => {
    expect(wikilinkFor("HR/Policies/Travel.md", false)).toBe("[[Travel]]");
    expect(wikilinkFor("HR/Policies/Travel.md", true)).toBe("[[HR/Policies/Travel]]");
    expect(() => wikilinkFor("HR/Q3 [draft].md", false)).toThrow(RelationInputError);
  });
});

const writer = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter: writer }));

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const out = (await res.json()) as { result?: { structuredContent?: unknown; isError?: boolean; content?: Array<{ text: string }> } };
  return { isError: out.result?.isError ?? false, data: out.result?.structuredContent as any, text: out.result?.content?.[0]?.text ?? "" };
}

async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
  writer.store.set(docId, text);
}

async function fixture() {
  const org = await seedOrg("Example Team", `rel-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@rel.test`);
  const alice = await signUp(`alice-${randomUUID()}@rel.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const hr = await seedFolder(vault, null, "HR", "HR");
  const finance = await seedFolder(vault, null, "Finance", "Finance");
  const expenses = await seedNote(vault, hr, "HR/Expense reimbursement.md", alice.userId);
  await body(
    expenses,
    '---\ntype: Policy\nowner: Priya\nrelated_to: ["[[Travel]]", "[[Board minutes]]", "[[Gone page]]"]\n---\n# Expense reimbursement\n',
  );
  const travel = await seedNote(vault, hr, "HR/Travel.md", alice.userId);
  await body(travel, "---\ntype: Policy\nnoam_presentation_version: 1\nnoam_icon: lucide:plane\nnoam_icon_color: blue\n---\n# Travel\n");
  const people = await seedNote(vault, hr, "HR/People & HR.md", alice.userId);
  await body(people, "# People & HR\n");
  const hrBudget = await seedNote(vault, hr, "HR/Budget.md", alice.userId);
  await body(hrBudget, "# HR budget\n");
  const finBudget = await seedNote(vault, finance, "Finance/Budget.md", alice.userId);
  await body(finBudget, "# Finance budget\n");
  // The owner's private page: alice cannot open it.
  const minutes = await seedNote(vault, finance, "Finance/Board minutes.md", owner.userId);
  await body(minutes, "---\ntype: Meeting\n---\n# Board minutes\n");
  await seedItemPrivate(org, "file", minutes);
  // Private as the Access panel writes it: the team's deny plus its owner's own row.
  await seedShare(org, "file", minutes, owner.userId, "edit");
  const locked = await seedNote(vault, hr, "HR/Locked.md", alice.userId);
  await body(locked, "---\ntype: Policy\n---\n");
  await seedLock(org, "file", locked, { type: "org" });
  const token = async (user: TestUser) => (await createMcpToken({ userId: user.userId, organizationId: org }, "test")).token;
  return { org, vault, owner, alice, expenses, travel, people, hrBudget, finBudget, minutes, locked, token };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  await resetDb();
  writer.store.clear();
  f = await fixture();
});
afterAll(async () => {
  await pool.end();
});

describe("MCP list_relationships", () => {
  it("names the pages a caller can open, and nothing about the rest", async () => {
    const res = await call(await f.token(f.alice), "list_relationships", { docId: f.expenses });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.relationships).toEqual([
      {
        relation: "related_to",
        name: "Related to",
        pages: [
          // `title` is the index title, which this fixture seeds as the path.
          { link: "Travel", found: true, docId: f.travel, title: "HR/Travel.md", relPath: "HR/Travel.md" },
          // A page alice cannot open reads exactly like one that does not exist.
          { link: "Board minutes", found: false },
          { link: "Gone page", found: false },
        ],
      },
    ]);
    expect(res.data.standard.map((s: { relation: string }) => s.relation)).toEqual(["area", "belongs_to", "related_to"]);
    const owner = await call(await f.token(f.owner), "list_relationships", { docId: f.expenses });
    expect(owner.data.relationships[0].pages[1]).toMatchObject({ link: "Board minutes", found: true, docId: f.minutes });
    // No access to the page, no list.
    expect((await call(await f.token(f.alice), "list_relationships", { docId: f.minutes })).isError).toBe(true);
  });
});

describe("MCP add_relationship and remove_relationship", () => {
  it("adds a page by name or id, once, and writes only that property", async () => {
    const alice = await f.token(f.alice);
    const before = writer.store.get(f.expenses)!;
    const added = await call(alice, "add_relationship", { docId: f.expenses, relation: "Area", target: "People & HR" });
    expect(added.isError, added.text).toBe(false);
    expect(added.data).toMatchObject({ relation: "area", name: "Area", changed: true, page: { docId: f.people, link: "People & HR" } });
    expect(writer.store.get(f.expenses)).toBe(before.replace("---\n# Expense", 'area: ["[[People & HR]]"]\n---\n# Expense'));
    const again = await call(alice, "add_relationship", { docId: f.expenses, relation: "area", target: f.people });
    expect(again.data.changed).toBe(false);
    const more = await call(alice, "add_relationship", { docId: f.expenses, relation: "related_to", target: f.people });
    expect(more.data.changed).toBe(true);
    expect(writer.store.get(f.expenses)).toContain('related_to: ["[[Travel]]", "[[Board minutes]]", "[[Gone page]]", "[[People & HR]]"]');
    const named = await call(alice, "add_relationship", { docId: f.travel, relation: "Depends on", target: "[[Expense reimbursement]]" });
    expect(named.data).toMatchObject({ relation: "depends_on", name: "Depends on", changed: true });
    expect(writer.store.get(f.travel)).toContain('depends_on: ["[[Expense reimbursement]]"]');
  });

  it("links a page that shares its name by its whole path", async () => {
    const alice = await f.token(f.alice);
    const res = await call(alice, "add_relationship", { docId: f.expenses, relation: "related_to", target: f.finBudget });
    expect(res.isError, res.text).toBe(false);
    expect(writer.store.get(f.expenses)).toContain('"[[Finance/Budget]]"');
    const listed = await call(alice, "list_relationships", { docId: f.expenses });
    expect(listed.data.relationships[0].pages.at(-1)).toMatchObject({ found: true, docId: f.finBudget });
  });

  it("refuses a page the caller cannot open, itself, a bad name and a page it cannot change", async () => {
    const alice = await f.token(f.alice);
    const before = writer.store.get(f.expenses);
    for (const args of [
      { docId: f.expenses, relation: "related_to", target: f.minutes },
      { docId: f.expenses, relation: "related_to", target: "Board minutes" },
      { docId: f.expenses, relation: "related_to", target: "No such page" },
      { docId: f.expenses, relation: "related_to", target: f.expenses },
      { docId: f.expenses, relation: "owner", target: f.travel },
      { docId: f.expenses, relation: "noam_kind", target: f.travel },
      { docId: f.expenses, relation: "type", target: f.travel },
    ]) {
      const res = await call(alice, "add_relationship", args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    expect(writer.store.get(f.expenses)).toBe(before);
    const lockedBefore = writer.store.get(f.locked);
    expect((await call(alice, "add_relationship", { docId: f.locked, relation: "area", target: f.people })).isError).toBe(true);
    expect((await call(alice, "remove_relationship", { docId: f.locked, relation: "area", target: f.people })).isError).toBe(true);
    expect(writer.store.get(f.locked)).toBe(lockedBefore);
  });

  it("takes a page out by id, by name or by its link text, and the property with the last one", async () => {
    const alice = await f.token(f.alice);
    const byId = await call(alice, "remove_relationship", { docId: f.expenses, relation: "Related to", target: f.travel });
    expect(byId.isError, byId.text).toBe(false);
    expect(byId.data).toMatchObject({ relation: "related_to", changed: true });
    expect(writer.store.get(f.expenses)).toContain('related_to: ["[[Board minutes]]", "[[Gone page]]"]');
    // A link to a page that is gone (or that alice cannot open) clears by its text.
    expect((await call(alice, "remove_relationship", { docId: f.expenses, relation: "related_to", target: "Gone page" })).data.changed).toBe(true);
    expect((await call(alice, "remove_relationship", { docId: f.expenses, relation: "related_to", target: "Nothing here" })).data.changed).toBe(false);
    expect((await call(alice, "remove_relationship", { docId: f.expenses, relation: "area", target: "Travel" })).data.changed).toBe(false);
    const last = await call(alice, "remove_relationship", { docId: f.expenses, relation: "related_to", target: "[[Board minutes]]" });
    expect(last.data.changed).toBe(true);
    expect(writer.store.get(f.expenses)).toBe("---\ntype: Policy\nowner: Priya\n---\n# Expense reimbursement\n");
  });
});

describe("MCP remove_relationship with two pages of one name", () => {
  it("takes out only the links that name the page asked for", async () => {
    const alice = await f.token(f.alice);
    // `[[Budget]]` is Finance/Budget for alice (the first she can open), `[[HR/Budget]]` the other one.
    const head = (list: string) => `---\ntype: Policy\nrelated_to: [${list}]\n---\n# Expense reimbursement\n`;
    await body(f.expenses, head('"[[Budget]]", "[[HR/Budget]]", "[[Travel]]"'));
    const listed = await call(alice, "list_relationships", { docId: f.expenses });
    expect(listed.data.relationships[0].pages.map((p: { docId?: string }) => p.docId)).toEqual([f.finBudget, f.hrBudget, f.travel]);

    const byPath = await call(alice, "remove_relationship", { docId: f.expenses, relation: "related_to", target: "HR/Budget" });
    expect(byPath.isError, byPath.text).toBe(false);
    expect(byPath.data.changed).toBe(true);
    expect(writer.store.get(f.expenses)).toBe(head('"[[Budget]]", "[[Travel]]"'));

    // By id: every spelling that is that page goes, the namesake's stays.
    await body(f.expenses, head('"[[Budget]]", "[[HR/Budget]]", "[[Finance/Budget]]"'));
    const byId = await call(alice, "remove_relationship", { docId: f.expenses, relation: "related_to", target: f.finBudget });
    expect(byId.data.changed).toBe(true);
    expect(writer.store.get(f.expenses)).toBe(head('"[[HR/Budget]]"'));
    const other = await call(alice, "remove_relationship", { docId: f.expenses, relation: "related_to", target: f.finBudget });
    expect(other.data.changed).toBe(false);
    expect(writer.store.get(f.expenses)).toBe(head('"[[HR/Budget]]"'));
  });
});

describe("MCP add_relationship: a page already linked under another spelling", () => {
  const head = (list: string) => `---\ntype: Policy\nrelated_to: [${list}]\n---\n# Expense reimbursement\n`;
  const updatedAt = async (docId: string) =>
    (await pool.query<{ updated_at: Date }>("SELECT updated_at FROM notes WHERE id = $1", [docId])).rows[0]!.updated_at.toISOString();
  // Adding must leave the note exactly as it was: same bytes, same revision, same updated_at.
  async function expectNoOp(token: string, target: string, md: string) {
    await body(f.expenses, md);
    const read = await call(token, "read_note", { docId: f.expenses });
    const stamp = await updatedAt(f.expenses);
    const res = await call(token, "add_relationship", { docId: f.expenses, relation: "Related to", target });
    expect(res.isError, res.text).toBe(false);
    expect(res.data).toMatchObject({ relation: "related_to", changed: false, revision: read.data.revision, page: { docId: f.travel } });
    expect(writer.store.get(f.expenses)).toBe(md);
    expect(await updatedAt(f.expenses)).toBe(stamp);
  }

  it("knows the page by its whole path", async () => {
    await expectNoOp(await f.token(f.alice), f.travel, head('"[[HR/Travel]]", "[[Gone page]]"'));
  });

  it("knows the page by its title", async () => {
    await pool.query("UPDATE notes SET title = 'Booking travel' WHERE id = $1", [f.travel]);
    await expectNoOp(await f.token(f.alice), f.travel, head('"[[Booking travel]]"'));
  });

  it("knows the page through a .md ending, a heading and an alias, and keeps that spelling", async () => {
    const alice = await f.token(f.alice);
    await expectNoOp(alice, "Travel", head('"[[HR/Travel.md#Booking|trips]]"'));
    await expectNoOp(alice, "HR/Travel", head('"[[travel|Trips]]"'));
  });

  it("finds the page even when the property is full", async () => {
    const fifty = Array.from({ length: 49 }, (_, i) => `"[[Page ${i}]]"`).concat('"[[HR/Travel]]"').join(", ");
    await expectNoOp(await f.token(f.alice), f.travel, head(fifty));
  });

  it("still adds a different page that shares the name", async () => {
    const alice = await f.token(f.alice);
    // `[[Budget]]` is Finance/Budget for alice; HR/Budget is another page and gets its own link.
    await body(f.expenses, head('"[[Budget]]"'));
    const hr = await call(alice, "add_relationship", { docId: f.expenses, relation: "related_to", target: f.hrBudget });
    expect(hr.isError, hr.text).toBe(false);
    expect(hr.data.changed).toBe(true);
    expect(writer.store.get(f.expenses)).toBe(head('"[[Budget]]", "[[HR/Budget]]"'));
    // Finance/Budget is already there as `[[Budget]]`: no `[[Finance/Budget]]` beside it.
    const fin = await call(alice, "add_relationship", { docId: f.expenses, relation: "related_to", target: f.finBudget });
    expect(fin.isError, fin.text).toBe(false);
    expect(fin.data.changed).toBe(false);
    expect(writer.store.get(f.expenses)).toBe(head('"[[Budget]]", "[[HR/Budget]]"'));
    const listed = await call(alice, "list_relationships", { docId: f.expenses });
    expect(listed.data.relationships[0].pages.map((p: { docId?: string }) => p.docId)).toEqual([f.finBudget, f.hrBudget]);
  });
});

describe("GET /api/vaults/:vaultId/page-faces", () => {
  const faces = async (user: TestUser, ids: string[]) => {
    const res = await app.fetch(
      new Request(`http://local/api/vaults/${f.vault}/page-faces?ids=${ids.map(encodeURIComponent).join(",")}`, { headers: authHeaders(user) }),
    );
    return { status: res.status, body: (await res.json()) as { faces?: Array<{ docId: string; icon: unknown; type: string | null }> } };
  };

  it("answers the icon and type of the pages the caller reads, and no other id", async () => {
    const res = await faces(f.alice, [f.travel, f.people, f.minutes, "nope"]);
    expect(res.status).toBe(200);
    expect(res.body.faces!.sort((a, b) => (a.docId < b.docId ? -1 : 1))).toEqual(
      [
        { docId: f.travel, icon: { kind: "lucide", id: "plane", color: "blue" }, type: "Policy" },
        { docId: f.people, icon: null, type: null },
      ].sort((a, b) => (a.docId < b.docId ? -1 : 1)),
    );
    const owner = await faces(f.owner, [f.minutes]);
    expect(owner.body.faces).toEqual([{ docId: f.minutes, icon: null, type: "Meeting" }]);
    expect((await faces(f.alice, [])).body.faces).toEqual([]);
  });

  it("is for members only", async () => {
    const outsider = await signUp(`out-${randomUUID()}@rel.test`);
    expect((await faces(outsider, [f.travel])).status).toBe(403);
    const anon = await app.fetch(new Request(`http://local/api/vaults/${f.vault}/page-faces?ids=${f.travel}`));
    expect(anon.status).toBe(401);
  });
});
