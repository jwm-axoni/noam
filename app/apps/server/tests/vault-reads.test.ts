import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc } from "../src/index/indexer.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedDeny, seedMember, seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { scanChunks } from "../src/http/routes/vault-reads.js";
import { frontmatterEntries, frontmatterTags } from "../src/knowledge/markdown.js";

/**
 * The server read endpoints that stand in for the desktop's local SQLite reads
 * (`src/http/routes/vault-reads.ts`). Each one is checked for its data on a
 * small vault AND for hiding a note the caller cannot read.
 */

const app = createApp(testAppDeps());

async function writeBody(docId: string, body: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, body);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
}

function get(user: TestUser | null, path: string) {
  return app.fetch(
    new Request(`http://local/api${path}`, {
      headers: user ? { authorization: `Bearer ${user.token}` } : {},
    }),
  );
}

function post(user: TestUser | null, path: string, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  return app.fetch(
    new Request(`http://local/api${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
  );
}

async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

let rpcId = 0;
async function mcpQueryKnowledge(token: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name: "query_knowledge", arguments: args },
      }),
    }),
  );
  const body = (await res.json()) as { result?: { structuredContent?: unknown; isError?: boolean } };
  return { isError: body.result?.isError ?? false, data: body.result?.structuredContent as any };
}

interface Fixture {
  owner: TestUser;
  member: TestUser;
  stranger: TestUser;
  orgId: string;
  vault: string;
  alpha: string;
  beta: string;
  gamma: string;
  secret: string;
  companion: string;
}

let n = 0;
async function fixture(): Promise<Fixture> {
  n++;
  const owner = await signUp(`owner${n}@reads.test`);
  const member = await signUp(`member${n}@reads.test`);
  const stranger = await signUp(`stranger${n}@reads.test`);
  const org = await createOrg(owner, "Reads", `reads-${n}`);
  await seedMember(org.id, member.userId, "member");
  const vault = await seedVault(org.id);
  await seedVaultGrant(org.id, "edit");

  const alpha = await seedNote(vault, null, "Alpha.md");
  const beta = await seedNote(vault, null, "Projects/Beta.md");
  const gamma = await seedNote(vault, null, "Gamma.md");
  const secret = await seedNote(vault, null, "Secret.md");
  const companion = await seedNote(vault, null, "Projects/Projects.md");
  // A title that differs from the filename, for the title step of resolution.
  await pool.query("UPDATE notes SET title = NULL WHERE vault_id = $1", [vault]);
  await pool.query("UPDATE notes SET title = 'Launch Plan' WHERE id = $1", [gamma]);

  await writeBody(alpha, "---\ntags: [project, shared]\nstatus: active\n---\nSee [[Beta]] and [[Secret]].");
  await writeBody(beta, "---\ntags: [project]\nstatus: done\n---\nBack to [[alpha|the first]].");
  await writeBody(gamma, "Plan body, see [[Projects/Beta#Intro]].");
  await writeBody(
    secret,
    "---\ntags: [project, classified]\nstatus: hidden-value\ncodename: falcon\n---\nPoints at [[Beta]] and [[Alpha]].",
  );
  await writeBody(companion, "---\nnoam_kind: folder-presentation\n---\n");
  for (const id of [alpha, beta, gamma, secret, companion]) await indexDoc(id);

  // Deterministic "last edit" order: companion newest, then secret, gamma, beta, alpha.
  const order = [alpha, beta, gamma, secret, companion];
  for (const [i, id] of order.entries()) {
    await pool.query(
      "UPDATE notes SET last_edited_at = timestamptz '2026-01-01T00:00:00Z' + ($2 || ' minutes')::interval WHERE id = $1",
      [id, String(i)],
    );
  }

  await seedDeny(org.id, "file", secret, member.userId);
  return { owner, member, stranger, orgId: org.id, vault, alpha, beta, gamma, secret, companion };
}

describe("vault read endpoints", () => {
  let f: Fixture;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("backlinks: resolves path, basename and alias links; hides an unreadable source", async () => {
    const ownerView = await json(await get(f.owner, `/vaults/${f.vault}/notes/${f.beta}/backlinks`));
    expect(ownerView.items.map((b: any) => b.id).sort()).toEqual([f.alpha, f.gamma, f.secret].sort());
    const fromGamma = ownerView.items.find((b: any) => b.id === f.gamma);
    expect(fromGamma).toMatchObject({ path: "Gamma.md", title: "Launch Plan", linkText: "Projects/Beta" });

    const memberView = await json(await get(f.member, `/vaults/${f.vault}/notes/${f.beta}/backlinks`));
    expect(memberView.items.map((b: any) => b.id).sort()).toEqual([f.alpha, f.gamma].sort());
    expect(JSON.stringify(memberView)).not.toContain("Secret");

    const alphaLinks = await json(await get(f.member, `/vaults/${f.vault}/notes/${f.alpha}/backlinks`));
    expect(alphaLinks.items).toEqual([
      { id: f.beta, path: "Projects/Beta.md", title: "Beta", linkText: "alpha" },
    ]);
  });

  it("backlinks: an unreadable or unknown note is 404", async () => {
    expect((await get(f.member, `/vaults/${f.vault}/notes/${f.secret}/backlinks`)).status).toBe(404);
    expect((await get(f.member, `/vaults/${f.vault}/notes/no-such-note/backlinks`)).status).toBe(404);
    expect((await get(f.owner, `/vaults/${f.vault}/notes/${f.secret}/backlinks`)).status).toBe(200);
  });

  it("tags: counts only readable notes", async () => {
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/tags`));
    expect(owner.items).toEqual([
      { name: "project", count: 3 },
      { name: "classified", count: 1 },
      { name: "shared", count: 1 },
    ]);
    const member = await json(await get(f.member, `/vaults/${f.vault}/tags`));
    expect(member.items).toEqual([
      { name: "project", count: 2 },
      { name: "shared", count: 1 },
    ]);
    const limited = await json(await get(f.owner, `/vaults/${f.vault}/tags?limit=1`));
    expect(limited.items).toEqual([{ name: "project", count: 3 }]);
  });

  it("tags: an unindented block list under `tags:` is read, for tags and property values", async () => {
    const flat = await seedNote(f.vault, null, "Flat.md");
    await writeBody(flat, "---\ntags:\n- alpha\n- beta\n---\nFlat.");
    await indexDoc(flat);

    const tags = await json(await get(f.owner, `/vaults/${f.vault}/tags`));
    expect(tags.items).toContainEqual({ name: "alpha", count: 1 });
    expect(tags.items).toContainEqual({ name: "beta", count: 1 });
    const values = await json(await get(f.owner, `/vaults/${f.vault}/properties/tags/values`));
    expect(values.items).toEqual(expect.arrayContaining(["alpha", "beta"]));
  });

  it("tags: read like the desktop's frontmatter_tags, deduped per note, ordered by count then name", async () => {
    const scalar = await seedNote(f.vault, null, "Scalar.md");
    const mixed = await seedNote(f.vault, null, "Mixed.md");
    const hidden = await seedNote(f.vault, null, "HiddenTags.md");
    const gone = await seedNote(f.vault, null, "GoneTags.md");
    // A string is split on commas and spaces; `#` prefixes are dropped.
    await writeBody(scalar, "---\ntags: \"#shared, beta  beta\"\n---\nScalar.");
    // List members: only strings count (a quoted number is a string); no splitting.
    await writeBody(mixed, "---\ntags: [shared, 7, true, null, \"8\", '#two words', shared]\n---\nMixed.");
    await writeBody(hidden, "---\ntags: [shared, hidden-tag]\n---\nHidden.");
    await writeBody(gone, "---\ntags: [shared, ghost-tag]\n---\nGone.");
    for (const id of [scalar, mixed, hidden, gone]) await indexDoc(id);
    await seedDeny(f.orgId, "file", hidden, f.member.userId);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);

    const member = await json(await get(f.member, `/vaults/${f.vault}/tags`));
    expect(member.items).toEqual([
      { name: "shared", count: 3 },
      { name: "project", count: 2 },
      { name: "8", count: 1 },
      { name: "beta", count: 1 },
      { name: "two words", count: 1 },
    ]);
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/tags`));
    expect(owner.items).toContainEqual({ name: "shared", count: 4 });
    expect(owner.items).toContainEqual({ name: "hidden-tag", count: 1 });
    expect(JSON.stringify(owner)).not.toContain("ghost-tag");
    const limited = await json(await get(f.member, `/vaults/${f.vault}/tags?limit=2`));
    expect(limited.items).toEqual([
      { name: "shared", count: 3 },
      { name: "project", count: 2 },
    ]);
  });

  it("tags: the raw `tags` key only, whatever type the knowledge catalog gives a property", async () => {
    const catalog = await seedNote(f.vault, null, "_Noam/Knowledge schema.md");
    await writeBody(
      catalog,
      `---\nnoam_kind: knowledge-schema\nnoam_knowledge_version: 1\n---\n\n\`\`\`json\n${JSON.stringify({
        version: 1,
        properties: [
          { id: "topics", key: "topic_names", name: "Topics", type: { kind: "tag", cardinality: "many" } },
          { id: "kinds", key: "tags", name: "Kinds", type: { kind: "label", cardinality: "many" } },
        ],
        labels: [],
        relationships: [],
      })}\n\`\`\``,
    );
    await indexDoc(catalog);
    const topical = await seedNote(f.vault, null, "Topical.md");
    await writeBody(topical, "---\ntopic_names: [astronomy, botany]\n---\nTopical.");
    const labelled = await seedNote(f.vault, null, "Labelled.md");
    await writeBody(labelled, "---\ntags: [kept-label]\n---\nLabelled.");
    for (const id of [topical, labelled]) await indexDoc(id);

    // Precondition: the knowledge index typed `topic_names` as tags and `tags` as labels.
    const { rows } = await pool.query<{ label: string; kind: string }>(
      "SELECT label, kind FROM note_labels WHERE doc_id = ANY($1::text[]) ORDER BY label",
      [[topical, labelled]],
    );
    expect(rows).toEqual([
      { label: "astronomy", kind: "tag" },
      { label: "botany", kind: "tag" },
      { label: "kept-label", kind: "label" },
    ]);

    const tags = await json(await get(f.owner, `/vaults/${f.vault}/tags`));
    const names = tags.items.map((t: any) => t.name);
    expect(names).not.toContain("astronomy");
    expect(names).not.toContain("botany");
    expect(tags.items).toContainEqual({ name: "kept-label", count: 1 });
    expect(tags.items).toContainEqual({ name: "project", count: 3 });
  });

  it("properties: keys and values come only from readable notes", async () => {
    // `noam_kind` comes from the folder companion: the desktop lists `noam_*` keys too.
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/properties`));
    expect(owner.items).toEqual([
      { key: "status", count: 3 },
      { key: "tags", count: 3 },
      { key: "codename", count: 1 },
      { key: "noam_kind", count: 1 },
    ]);
    const member = await json(await get(f.member, `/vaults/${f.vault}/properties`));
    expect(member.items).toEqual([
      { key: "status", count: 2 },
      { key: "tags", count: 2 },
      { key: "noam_kind", count: 1 },
    ]);

    const ownerValues = await json(await get(f.owner, `/vaults/${f.vault}/properties/status/values`));
    expect(ownerValues.items).toEqual(["active", "done", "hidden-value"]);
    const memberValues = await json(await get(f.member, `/vaults/${f.vault}/properties/status/values`));
    expect(memberValues.items).toEqual(["active", "done"]);
    const hiddenKey = await json(await get(f.member, `/vaults/${f.vault}/properties/codename/values`));
    expect(hiddenKey.items).toEqual([]);
    const limited = await json(await get(f.owner, `/vaults/${f.vault}/properties/status/values?limit=1`));
    expect(limited.items).toEqual(["active"]);
  });

  it("properties: keyed on the raw frontmatter key (incl. noam_*), not the knowledge-catalog id", async () => {
    const catalog = await seedNote(f.vault, null, "_Noam/Knowledge schema.md");
    await writeBody(
      catalog,
      `---\nnoam_kind: knowledge-schema\nnoam_knowledge_version: 1\n---\n\n\`\`\`json\n${JSON.stringify({
        version: 1,
        properties: [
          { id: "workflow", key: "project_status", name: "Status", type: { kind: "text", cardinality: "one" } },
        ],
        labels: [],
        relationships: [],
      })}\n\`\`\``,
    );
    await indexDoc(catalog);
    const open = await seedNote(f.vault, null, "Open.md");
    const closed = await seedNote(f.vault, null, "Closed.md");
    await writeBody(open, "---\nproject_status: active\nnoam_icon: star\n---\nOpen.");
    await writeBody(closed, "---\nproject_status: archived-secret\n---\nClosed.");
    for (const id of [open, closed]) await indexDoc(id);
    await seedDeny(f.orgId, "file", closed, f.member.userId);

    // Precondition: the knowledge index really did key these rows by the catalog id.
    const { rows } = await pool.query<{ property_id: string }>(
      "SELECT DISTINCT property_id FROM note_property_values WHERE doc_id = ANY($1::text[])",
      [[open, closed]],
    );
    expect(rows.map((r) => r.property_id)).toEqual(["workflow"]);

    const ownerKeys = (await json(await get(f.owner, `/vaults/${f.vault}/properties`))).items;
    const keyOf = (items: any[]) => Object.fromEntries(items.map((i: any) => [i.key, i.count]));
    expect(keyOf(ownerKeys)).toMatchObject({
      project_status: 2,
      noam_kind: 2,
      noam_knowledge_version: 1,
      noam_icon: 1,
    });
    expect(keyOf(ownerKeys)).not.toHaveProperty("workflow");
    const memberKeys = keyOf((await json(await get(f.member, `/vaults/${f.vault}/properties`))).items);
    expect(memberKeys.project_status).toBe(1);

    const values = (user: TestUser, key: string) =>
      get(user, `/vaults/${f.vault}/properties/${encodeURIComponent(key)}/values`).then(json);
    expect((await values(f.owner, "project_status")).items).toEqual(["active", "archived-secret"]);
    expect((await values(f.member, "project_status")).items).toEqual(["active"]);
    expect((await values(f.owner, "workflow")).items).toEqual([]);
    expect((await values(f.member, "noam_kind")).items).toEqual(["folder-presentation", "knowledge-schema"]);
    expect((await values(f.owner, "noam_icon")).items).toEqual(["star"]);
  });

  it("properties: a soft-deleted note's keys and values never appear", async () => {
    const gone = await seedNote(f.vault, null, "Gone.md");
    await writeBody(gone, "---\nghostkey: ghostvalue\nstatus: ghost-status\n---\nGone.");
    await indexDoc(gone);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
    // Precondition: its indexed body is still there, so only the filter hides it.
    const { rows } = await pool.query("SELECT 1 FROM note_index WHERE doc_id = $1", [gone]);
    expect(rows).toHaveLength(1);

    for (const user of [f.owner, f.member]) {
      const keys = await json(await get(user, `/vaults/${f.vault}/properties`));
      expect(keys.items.map((i: any) => i.key)).not.toContain("ghostkey");
      expect(JSON.stringify(keys)).not.toContain("ghost");
      const ghost = await json(await get(user, `/vaults/${f.vault}/properties/ghostkey/values`));
      expect(ghost.items).toEqual([]);
      const status = await json(await get(user, `/vaults/${f.vault}/properties/status/values`));
      expect(status.items).not.toContain("ghost-status");
    }
    const ownerKeys = await json(await get(f.owner, `/vaults/${f.vault}/properties`));
    expect(ownerKeys.items.find((i: any) => i.key === "status")).toEqual({ key: "status", count: 3 });
  });

  it("properties: a note whose frontmatter follows a UTF-8 BOM is read", async () => {
    const bom = await seedNote(f.vault, null, "Bom.md");
    await writeBody(bom, "\uFEFF---\nbomkey: bomvalue\n---\nBody.");
    await indexDoc(bom);
    // Precondition: the BOM really is the first character of the indexed body.
    const { rows } = await pool.query<{ content: string }>(
      "SELECT content FROM note_index WHERE doc_id = $1",
      [bom],
    );
    expect(rows[0]!.content.startsWith("\uFEFF---")).toBe(true);

    const keys = await json(await get(f.owner, `/vaults/${f.vault}/properties`));
    expect(keys.items).toContainEqual({ key: "bomkey", count: 1 });
    const values = await json(await get(f.owner, `/vaults/${f.vault}/properties/bomkey/values`));
    expect(values.items).toEqual(["bomvalue"]);
  });

  it("properties: an unquoted YAML null is no value (like Rust scalar_to_string); a quoted one is", async () => {
    const nulls = await seedNote(f.vault, null, "Nulls.md");
    const quoted = await seedNote(f.vault, null, "Quoted.md");
    await writeBody(nulls, "---\nstatus: ~\nreviewer: null\n---\nNulls.");
    await writeBody(quoted, "---\nstatus: \"null\"\nreviewer: '~'\n---\nQuoted.");
    for (const id of [nulls, quoted]) await indexDoc(id);

    const keys = await json(await get(f.owner, `/vaults/${f.vault}/properties`));
    // The key still counts on a null-valued note, as Rust lists every map key.
    expect(keys.items).toContainEqual({ key: "status", count: 5 });
    expect(keys.items).toContainEqual({ key: "reviewer", count: 2 });
    const status = await json(await get(f.owner, `/vaults/${f.vault}/properties/status/values`));
    expect(status.items).toEqual(["active", "done", "hidden-value", "null"]);
    const reviewer = await json(await get(f.owner, `/vaults/${f.vault}/properties/reviewer/values`));
    expect(reviewer.items).toEqual(["~"]);
  });

  it("frontmatterEntries: skips unquoted null forms in scalars and lists, keeps quoted ones", () => {
    const md = [
      "---",
      "a: null",
      "b: ~",
      "c:",
      "d: \"null\"",
      "e: '~'",
      "f: [x, null, ~, NULL, \"~\"]",
      "g:",
      "  - Null",
      "  - y",
      "h: null # trailing comment",
      "i: nullable",
      "---",
      "body",
    ].join("\n");
    expect(frontmatterEntries(md)).toEqual([
      { key: "a", values: [] },
      { key: "b", values: [] },
      { key: "c", values: [] },
      { key: "d", values: ["null"] },
      { key: "e", values: ["~"] },
      { key: "f", values: ["x", "~"] },
      { key: "g", values: ["y"] },
      { key: "h", values: [] },
      { key: "i", values: ["nullable"] },
    ]);
  });

  it("frontmatterEntries: an unindented block list reads like an indented one", () => {
    const md = (lines: string[]) => ["---", ...lines, "---", "body"].join("\n");
    expect(frontmatterEntries(md(["status:", "- active", "- done", "next: x"]))).toEqual([
      { key: "status", values: ["active", "done"] },
      { key: "next", values: ["x"] },
    ]);
    expect(frontmatterEntries(md(["status:", "  - active", "  - done"]))).toEqual([
      { key: "status", values: ["active", "done"] },
    ]);
    expect(frontmatterEntries(md(["status: [active, done]"]))).toEqual([
      { key: "status", values: ["active", "done"] },
    ]);
    expect(frontmatterEntries(md(["status: active"]))).toEqual([{ key: "status", values: ["active"] }]);
    // A key that starts with a dash is still a key, not a list item.
    expect(frontmatterEntries(md(["status:", "-1: x"]))).toEqual([
      { key: "status", values: [] },
      { key: "-1", values: ["x"] },
    ]);
  });

  it("frontmatterTags: lists keep members whole, a string is split, only strings count", () => {
    const md = (lines: string[]) => ["---", ...lines, "---", "body"].join("\n");
    expect(frontmatterTags(md(["tags:", "- alpha", "- beta"]))).toEqual(["alpha", "beta"]);
    expect(frontmatterTags(md(["tags:", "  - '#a b'", "  - 3", "  - c # note"]))).toEqual(["a b", "c"]);
    expect(frontmatterTags(md(["tags: a, b c,,#d"]))).toEqual(["a", "b", "c", "d"]);
    expect(frontmatterTags(md(["tags: [x, x, 1.5, FALSE, ~, \"2\"]"]))).toEqual(["x", "2"]);
    for (const value of ["42", "true", "null", "~", ""]) {
      expect(frontmatterTags(md([`tags: ${value}`])), value).toEqual([]);
    }
    expect(frontmatterTags(md(["tags: \"42\""]))).toEqual(["42"]);
    expect(frontmatterTags(md(["labels: [x]", "topic_names: [y]"]))).toEqual([]);
    expect(frontmatterTags("no frontmatter, tags: x")).toEqual([]);
  });

  it("scanChunks: sorted,disjoint chunks of at most the batch size that cover every id once", () => {
    expect(scanChunks([])).toEqual([]);
    expect(scanChunks(["c", "a", "b", "e", "d"], 2)).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    const ids = Array.from({ length: 1001 }, (_, i) => `id-${String(1000 - i).padStart(4, "0")}`);
    const chunks = scanChunks(ids);
    expect(chunks).toHaveLength(6);
    expect(chunks.slice(0, 5).every((chunk) => chunk.length === 200)).toBe(true);
    expect(chunks[5]).toHaveLength(1);
    expect(chunks.flat()).toEqual([...ids].sort());
    // The input is not mutated.
    expect(ids[0]).toBe("id-1000");
  });

  it("caps hold on a vault larger than every limit; backlinks report truncated", async () => {
    const BULK = 1005;
    // SQL-seeded in ONE transaction: notes, their indexed frontmatter (a distinct
    // key, a distinct value AND a distinct `tags` value each), a [[Beta]] link each, and a
    // `current` knowledge state so no background reprojection re-indexes them.
    // Unique per run: `note_index` has no FK to `notes`, so `resetDb` leaves its rows.
    const prefix = `bulk-${crypto.randomUUID()}-`;
    try {
      const seed = await pool.connect();
      try {
        await seed.query("BEGIN");
        const ids = "FROM generate_series(1, $2::int) AS g(i), LATERAL (SELECT $3 || lpad(i::text, 4, '0') AS id) d";
        await seed.query(
          `INSERT INTO notes (id, vault_id, title, rel_path, doc_id, last_edited_at)
           SELECT d.id, $1, NULL, 'Bulk/N' || lpad(i::text, 4, '0') || '.md', d.id,
                  timestamptz '2025-01-01T00:00:00Z' + (i || ' seconds')::interval ${ids}`,
          [f.vault, BULK, prefix],
        );
        await seed.query(
          `INSERT INTO note_index (doc_id, vault_id, title, content)
           SELECT d.id, $1, NULL,
                  E'---\\nk' || lpad(i::text, 4, '0') || E': x\\nbulk: v' || lpad(i::text, 4, '0') ||
                  E'\\ntags: t' || lpad(i::text, 4, '0') || E'\\n---\\nSee [[Beta]].'
             ${ids}`,
          [f.vault, BULK, prefix],
        );
        await seed.query(
          `INSERT INTO note_knowledge_state (doc_id, vault_id, state) SELECT d.id, $1, 'current' ${ids}`,
          [f.vault, BULK, prefix],
        );
        await seed.query(
          `INSERT INTO note_links (vault_id, from_doc, to_title) SELECT $1, d.id, 'Beta' ${ids}`,
          [f.vault, BULK, prefix],
        );
        await seed.query("COMMIT");
      } catch (error) {
        await seed.query("ROLLBACK");
        throw error;
      } finally {
        seed.release();
      }
      const at = (path: string) => get(f.owner, `/vaults/${f.vault}${path}`).then(json);

      const backDefault = await at(`/notes/${f.beta}/backlinks`);
      expect(backDefault.items).toHaveLength(200);
      expect(backDefault.truncated).toBe(true);
      const backMax = await at(`/notes/${f.beta}/backlinks?limit=9999`);
      expect(backMax.items).toHaveLength(500);
      expect(backMax.truncated).toBe(true);
      const backSmall = await at(`/notes/${f.alpha}/backlinks`);
      expect(backSmall.truncated).toBe(false);

      expect((await at(`/tags`)).items).toHaveLength(500);
      expect((await at(`/tags?limit=9999`)).items).toHaveLength(1000);
      expect((await at(`/properties`)).items).toHaveLength(500);
      expect((await at(`/properties?limit=9999`)).items).toHaveLength(1000);
      expect((await at(`/properties/bulk/values`)).items).toHaveLength(200);
      const values = (await at(`/properties/bulk/values?limit=9999`)).items;
      expect(values).toHaveLength(500);
      expect(values[0]).toBe("v0001");
      expect((await at(`/recent`)).items).toHaveLength(20);
      expect((await at(`/recent?limit=9999`)).items).toHaveLength(50);
      const titles = await at(`/titles?limit=9999`);
      expect(titles.items).toHaveLength(1000);
      expect(titles.nextCursor).not.toBeNull();
      expect((await at(`/titles`)).items).toHaveLength(500);

      // The frontmatter scan is linear: one query per SCAN_BATCH (200) readable ids.
      const { rows: [{ total }] } = await pool.query<{ total: number }>(
        "SELECT count(*)::int AS total FROM notes WHERE vault_id = $1 AND deleted_at IS NULL",
        [f.vault],
      );
      expect(total).toBe(BULK + 5);
      for (const path of [`/properties`, `/tags`]) {
        const spy = vi.spyOn(pool, "query");
        try {
          expect((await at(path)).items, path).toHaveLength(500);
          const scans = spy.mock.calls.filter(
            ([sql]) => typeof sql === "string" && sql.includes("FROM notes n JOIN note_index ni"),
          );
          expect(scans, path).toHaveLength(Math.ceil(total / 200));
          for (const [sql] of scans) expect(sql as string).not.toMatch(/ORDER BY|COLLATE/);
        } finally {
          spy.mockRestore();
        }
      }
    } finally {
      await pool.query("DELETE FROM note_index WHERE starts_with(doc_id, $1)", [prefix]);
      await pool.query("DELETE FROM note_links WHERE starts_with(from_doc, $1)", [prefix]);
    }
  });

  it("session-only: an mcp_ bearer token is 401 on every route", async () => {
    const { token } = await createMcpToken({ userId: f.owner.userId, organizationId: f.orgId }, "test");
    expect(token.startsWith("mcp_")).toBe(true);
    const asMcp: TestUser = { ...f.owner, token };
    const paths = [
      `/notes/${f.alpha}/backlinks`,
      `/tags`,
      `/properties`,
      `/properties/status/values`,
      `/recent`,
      `/titles`,
      `/resolve-link?name=Alpha`,
    ];
    for (const path of paths) {
      const res = await get(asMcp, `/vaults/${f.vault}${path}`);
      expect(res.status, path).toBe(401);
      expect(JSON.stringify(await res.json())).not.toMatch(/Alpha|Beta|project/);
    }
    expect((await post(asMcp, `/vaults/${f.vault}/knowledge/query`, {})).status).toBe(401);
    // The same token does work where it is meant to: the MCP endpoint.
    expect((await mcpQueryKnowledge(token, { vaultId: f.vault })).isError).toBe(false);
    // And the owner's real session still reads.
    expect((await get(f.owner, `/vaults/${f.vault}/tags`)).status).toBe(200);
  });

  it("recent: newest edit first, skips folder companions and unreadable notes, bounded", async () => {
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/recent`));
    expect(owner.items.map((r: any) => r.id)).toEqual([f.secret, f.gamma, f.beta, f.alpha]);
    expect(owner.items[1]).toMatchObject({ path: "Gamma.md", title: "Launch Plan", kind: null });
    expect(typeof owner.items[0].mtime).toBe("number");
    expect(owner.items[0].mtime).toBeGreaterThan(owner.items[1].mtime);

    const member = await json(await get(f.member, `/vaults/${f.vault}/recent?limit=2`));
    expect(member.items.map((r: any) => r.id)).toEqual([f.gamma, f.beta]);

    const capped = await json(await get(f.owner, `/vaults/${f.vault}/recent?limit=9999`));
    expect(capped.items.length).toBeLessThanOrEqual(50);
  });

  it("recent: a folder companion whose frontmatter runs past 8 KiB is still skipped", async () => {
    const big = await seedNote(f.vault, null, "Big/Big.md");
    // `noam_kind` first, then ~20 KiB of frontmatter, so the closing fence sits
    // well past 8 KiB but inside the 64 KiB window Rust parses.
    const filler = Array.from({ length: 200 }, (_, i) => `k${i}: ${"x".repeat(96)}`).join("\n");
    await writeBody(big, `---\nnoam_kind: folder-presentation\n${filler}\n---\nBody.`);
    await indexDoc(big);
    const { rows } = await pool.query<{ fence: number }>(
      "SELECT position(E'\\n---\\nBody.' IN content) AS fence FROM note_index WHERE doc_id = $1",
      [big],
    );
    expect(rows[0]!.fence).toBeGreaterThan(8192);
    expect(rows[0]!.fence).toBeLessThan(64 * 1024);
    // Newest edit of all, so it would lead the list if it were not skipped.
    await pool.query("UPDATE notes SET last_edited_at = timestamptz '2027-01-01T00:00:00Z' WHERE id = $1", [big]);

    const owner = await json(await get(f.owner, `/vaults/${f.vault}/recent`));
    expect(owner.items.map((r: any) => r.id)).toEqual([f.secret, f.gamma, f.beta, f.alpha]);
  });

  it("titles: readable notes only, keyset-paginated", async () => {
    const all = await json(await get(f.member, `/vaults/${f.vault}/titles`));
    expect(all.items.map((t: any) => t.title)).toEqual(["Alpha", "Beta", "Launch Plan", "Projects"]);
    expect(all.nextCursor).toBeNull();

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const qs: string = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : "?limit=1";
      const page: any = await json(await get(f.member, `/vaults/${f.vault}/titles${qs}`));
      expect(page.items.length).toBeLessThanOrEqual(1);
      seen.push(...page.items.map((t: any) => t.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.items.map((t: any) => t.id));
    expect(seen).not.toContain(f.secret);

    const owner = await json(await get(f.owner, `/vaults/${f.vault}/titles`));
    expect(owner.items.map((t: any) => t.id)).toContain(f.secret);
    expect((await get(f.member, `/vaults/${f.vault}/titles?cursor=garbage`)).status).toBe(400);
  });

  it("resolve-link: path, basename, title, case-insensitive; never an unreadable target", async () => {
    const r = async (user: TestUser, name: string) =>
      (await json(await get(user, `/vaults/${f.vault}/resolve-link?name=${encodeURIComponent(name)}`))).link;
    expect(await r(f.member, "projects/beta")).toEqual({ id: f.beta, path: "Projects/Beta.md" });
    expect(await r(f.member, "BETA")).toEqual({ id: f.beta, path: "Projects/Beta.md" });
    expect(await r(f.member, "Alpha|shown#Heading")).toEqual({ id: f.alpha, path: "Alpha.md" });
    expect(await r(f.member, "alpha.md")).toEqual({ id: f.alpha, path: "Alpha.md" });
    expect(await r(f.member, "launch plan")).toEqual({ id: f.gamma, path: "Gamma.md" });
    expect(await r(f.member, "Ghost")).toBeNull();
    expect(await r(f.member, "Secret")).toBeNull();
    expect(await r(f.owner, "Secret")).toEqual({ id: f.secret, path: "Secret.md" });
    expect((await get(f.member, `/vaults/${f.vault}/resolve-link`)).status).toBe(400);
  });

  it("knowledge query: matches MCP query_knowledge for the same input and hides unreadable notes", async () => {
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.orgId }, "test");
    for (const input of [
      { text: "project" },
      { where: [{ propertyId: "status", op: "eq", value: "hidden-value" }] },
      { consistency: "allow-stale", limit: 1 },
    ]) {
      const res = await post(f.member, `/vaults/${f.vault}/knowledge/query`, input);
      expect(res.status).toBe(200);
      const http = await json(res);
      const mcp = await mcpQueryKnowledge(token, { vaultId: f.vault, ...input });
      expect(mcp.isError).toBe(false);
      expect(http).toEqual(mcp.data);
      expect(JSON.stringify(http)).not.toContain(f.secret);
    }
    const hidden = await json(await post(f.member, `/vaults/${f.vault}/knowledge/query`, {
      where: [{ propertyId: "status", op: "eq", value: "hidden-value" }],
    }));
    expect(hidden).toEqual({ items: [], count: 0, nextCursor: null });

    const ownerHidden = await json(await post(f.owner, `/vaults/${f.vault}/knowledge/query`, {
      where: [{ propertyId: "status", op: "eq", value: "hidden-value" }],
    }));
    expect(ownerHidden.count).toBe(1);
    expect(ownerHidden.items[0].docId).toBe(f.secret);

    expect((await post(f.member, `/vaults/${f.vault}/knowledge/query`, { limit: 51 })).status).toBe(400);
  });

  it("401 without a session, 403 for a non-member, 404 for an unknown vault on every route", async () => {
    const routes: Array<(u: TestUser | null, vault: string) => Promise<Response>> = [
      (u, v) => get(u, `/vaults/${v}/notes/${f.alpha}/backlinks`),
      (u, v) => get(u, `/vaults/${v}/tags`),
      (u, v) => get(u, `/vaults/${v}/properties`),
      (u, v) => get(u, `/vaults/${v}/properties/status/values`),
      (u, v) => get(u, `/vaults/${v}/recent`),
      (u, v) => get(u, `/vaults/${v}/titles`),
      (u, v) => get(u, `/vaults/${v}/resolve-link?name=Alpha`),
      (u, v) => post(u, `/vaults/${v}/knowledge/query`, {}),
    ];
    for (const route of routes) {
      expect((await route(null, f.vault)).status).toBe(401);
      const forbidden = await route(f.stranger, f.vault);
      expect(forbidden.status).toBe(403);
      expect(JSON.stringify(await forbidden.json())).not.toMatch(/Alpha|Beta|project/);
      expect((await route(f.owner, "no-such-vault")).status).toBe(404);
    }
  });
});
