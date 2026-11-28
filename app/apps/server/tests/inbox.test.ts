import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { FileTypeError, fileTypeValue, suggestType } from "../src/inbox/suggest.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import type { TypeDef } from "../src/pagetypes/defs.js";
import { saveTypeDef } from "../src/pagetypes/store.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedAgentParticipant, seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * The Inbox's "To sort" list (migration 054, `src/inbox/`): a person's own new
 * pages with no type, the suggested type, filing, leaving one unfiled, and the
 * two MCP tools.
 */

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text as string | undefined,
  };
}

/** Give a note its text everywhere the server reads it: the CRDT log, the index and the test doc writer. */
async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
  docWriter.store.set(docId, text);
}

/** What the indexer does after a write through the real doc writer: the index follows the page's text. */
async function reindex(docId: string): Promise<void> {
  await pool.query("UPDATE note_index SET content = $2 WHERE doc_id = $1", [docId, docWriter.store.get(docId)]);
}

const MEETING: TypeDef = {
  key: "meeting",
  name: "Meeting",
  properties: [
    { key: "date", kind: "date", required: true },
    { key: "participants", kind: "people", required: true },
  ],
};

describe("the suggestion (pure)", () => {
  const base = { defs: [MEETING], known: ["Meeting", "policy", "Call notes"] };

  it("goes by the required properties a page already has", () => {
    expect(suggestType({ ...base, head: "---\ndate: 2026-11-03\n---\nHi", stem: "Untitled" })).toEqual({ type: "Meeting", why: "properties" });
  });

  it("then by a tag, then by a word of the name, singular or plural", () => {
    expect(suggestType({ ...base, head: "---\ntags: [policies]\n---\n", stem: "Travel" })).toEqual({ type: "policy", why: "tag" });
    expect(suggestType({ ...base, head: "Plain", stem: "Meetings with Ana" })).toEqual({ type: "Meeting", why: "name" });
    expect(suggestType({ ...base, head: "Plain", stem: "Call notes: Halden Foods" })).toEqual({ type: "Call notes", why: "name" });
  });

  it("says nothing when nothing fits", () => {
    expect(suggestType({ ...base, head: "Plain", stem: "Ideas for the offsite" })).toBeNull();
    expect(suggestType({ defs: [], known: [], head: "---\ndate: 2026-11-03\n---\n", stem: "Meeting" })).toBeNull();
  });

  it("files under a set-up type's own name, and refuses a value that is not one plain line", () => {
    expect(fileTypeValue(" meeting ", [MEETING])).toBe("Meeting");
    expect(fileTypeValue("Runbook", [MEETING])).toBe("Runbook");
    for (const bad of ["", "   ", "a\nb", "x".repeat(41), 7, null, "a‮b"]) {
      expect(() => fileTypeValue(bad, [MEETING]), JSON.stringify(bad)).toThrow(FileTypeError);
    }
  });
});

async function fixture() {
  const org = await seedOrg("Example Team", `inbox-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@inbox.test`);
  const alice = await signUp(`alice-${randomUUID()}@inbox.test`);
  const outsider = await signUp(`out-${randomUUID()}@inbox.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const eng = await seedFolder(vault, null, "Eng", "Eng");
  const ops = await seedFolder(vault, null, "Ops", "Ops");
  await saveTypeDef(vault, owner.userId, MEETING.name, MEETING.properties);

  const note = async (folder: string | null, path: string, by: string, text: string) => {
    const id = await seedNote(vault, folder, path, by);
    await body(id, text);
    return id;
  };
  const capture = await note(eng, "Eng/Call with Halden.md", alice.userId, "Rollout timeline and who signs off.");
  const partial = await note(eng, "Eng/Sync.md", alice.userId, "---\ndate: 2026-11-03\n---\nOnly a date.");
  const tagged = await note(ops, "Ops/Travel.md", alice.userId, "---\ntags: [policy]\n---\nFly economy.");
  // Not To sort: it says its type, it is filed by its properties, it is someone else's, it is old, it is an index page, it is a database page.
  const says = await note(eng, "Eng/Policy on travel.md", alice.userId, "---\ntype: policy\n---\nSays so.");
  const filed = await note(eng, "Eng/Standup.md", alice.userId, "---\ndate: 2026-11-02\nparticipants: [Ana]\n---\nHas both.");
  const theirs = await note(eng, "Eng/Owner idea.md", owner.userId, "The owner's own.");
  const old = await note(eng, "Eng/Old idea.md", alice.userId, "From the spring.");
  await pool.query("UPDATE notes SET created_at = now() - interval '45 days' WHERE id = $1", [old]);
  const index = await note(eng, "Eng/_Index.md", alice.userId, "---\nnoam_kind: index\n---\nIndex.");
  // A database page lists pages of a type; it is never one itself, so it is never something to sort.
  await note(eng, "Eng/Meetings tracker.md", alice.userId, "---\nnoam_kind: database\nnoam_database_type: Meeting\n---\nEvery meeting.");
  // Created one after another, so the newest-first order is known.
  let minutes = 0;
  for (const id of [tagged, partial, capture]) {
    await pool.query("UPDATE notes SET created_at = now() - make_interval(mins => $2) WHERE id = $1", [id, 30 - minutes]);
    minutes += 10;
  }
  return { org, vault, owner, alice, outsider, eng, ops, notes: { capture, partial, tagged, says, filed, theirs, old, index } };
}

type Fx = Awaited<ReturnType<typeof fixture>>;
const paths = (res: { body: any }) => res.body.items.map((i: any) => i.relPath);

describe("the Inbox's To sort", () => {
  let f: Fx;
  beforeEach(async () => {
    await resetDb();
    docWriter.store.clear();
    f = await fixture();
  });

  it("gates: session, a real workspace, membership", async () => {
    expect((await req(null, "GET", `/vaults/${f.vault}/to-sort`)).status).toBe(401);
    expect((await req(f.alice, "GET", "/vaults/nope/to-sort")).status).toBe(404);
    expect((await req(f.outsider, "GET", `/vaults/${f.vault}/to-sort`)).status).toBe(403);
    expect((await req(null, "PUT", `/notes/${f.notes.capture}/inbox`, { dismissed: true })).status).toBe(401);
    expect((await req(f.outsider, "PUT", `/notes/${f.notes.capture}/inbox`, { dismissed: true })).status).toBe(404);
    expect((await req(f.alice, "PUT", `/notes/${f.notes.capture}/inbox`, { dismissed: "yes" })).status).toBe(400);
  });

  it("lists the caller's own new pages with no type, newest first, each with what it looks like", async () => {
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(paths(res)).toEqual(["Eng/Call with Halden.md", "Eng/Sync.md", "Ops/Travel.md"]);
    expect(res.body.total).toBe(3);
    expect(res.body.truncated).toBe(false);
    const [capture, partial, tagged] = res.body.items;
    expect(capture).toMatchObject({ docId: f.notes.capture, excerpt: "Rollout timeline and who signs off.", by: { kind: "you" }, suggestion: null });
    expect(partial.suggestion).toEqual({ type: "Meeting", why: "properties" });
    expect(tagged.suggestion).toEqual({ type: "policy", why: "tag" });
    // What a page can be filed under: the set-up type, then what pages say.
    expect(res.body.types).toEqual(["Meeting", "policy"]);
    // The owner's list is their own page only.
    expect(paths(await req(f.owner, "GET", `/vaults/${f.vault}/to-sort`))).toEqual(["Eng/Owner idea.md"]);
  });

  it("narrows to a space's folder like the lists do", async () => {
    expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort?folderId=${f.ops}`))).toEqual(["Ops/Travel.md"]);
    expect((await req(f.alice, "GET", `/vaults/${f.vault}/to-sort?subteams=2`)).status).toBe(400);
  });

  it("leaves out imports and Automation outputs, and names the agent that made a page", async () => {
    const source = randomUUID();
    await pool.query(
      "INSERT INTO sources (id, org_id, vault_id, target_folder_id, provider, name, created_by) VALUES ($1, $2, $3, $4, 'confluence_export', 'Wiki', $5)",
      [source, f.org, f.vault, f.ops, f.alice.userId],
    );
    await pool.query(
      "INSERT INTO source_items (source_id, external_id, doc_id, content_hash, last_revision, planned_path) VALUES ($1, 'x1', $2, 'h', 'r', 'Ops/Travel.md')",
      [source, f.notes.tagged],
    );
    const agent = await seedAgentParticipant(f.org, "Sales researcher");
    await pool.query("UPDATE notes SET created_participant = $2 WHERE id = $1", [f.notes.partial, agent]);
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`);
    expect(paths(res)).toEqual(["Eng/Call with Halden.md", "Eng/Sync.md"]);
    expect(res.body.items[1].by).toMatchObject({ kind: "agent", name: "Sales researcher" });
  });

  it("reads a long frontmatter whole, so a filed page is never listed as having no type", async () => {
    const filler = Array.from({ length: 400 }, (_, i) => `note_${i}: ${"x".repeat(24)}`).join("\n");
    const long = await seedNote(f.vault, f.eng, "Eng/Long policy.md", f.alice.userId);
    await body(long, `---\n${filler}\ntype: policy\n---\nIts type sits past the first 8,000 characters.`);
    expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`))).not.toContain("Eng/Long policy.md");
  });

  it("lists a page made a moment ago, before its text has reached the server", async () => {
    await seedNote(f.vault, f.eng, "Eng/Just made.md", f.alice.userId);
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`);
    expect(res.body.items[0]).toMatchObject({ relPath: "Eng/Just made.md", excerpt: null, suggestion: null });
  });

  it("keeps looking past a run of newer pages that already have a type", async () => {
    // 600 newer pages of Alice's, each saying its type: more than one look at the list covers.
    const run = randomUUID();
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_at)
       SELECT $4 || '-' || g, $1, $2, 'Bulk ' || g, 'Eng/Bulk ' || g || '.md', $4 || '-' || g, $3, now() - make_interval(secs => g)
         FROM generate_series(1, 600) g`,
      [f.vault, f.eng, f.alice.userId, run],
    );
    await pool.query(
      `INSERT INTO note_index (doc_id, vault_id, title, content)
       SELECT $2 || '-' || g, $1, 'Bulk ' || g, E'---\\ntype: policy\\n---\\nFiled.' FROM generate_series(1, 600) g`,
      [f.vault, run],
    );
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`);
    expect(paths(res)).toEqual(["Eng/Call with Halden.md", "Eng/Sync.md", "Ops/Travel.md"]);
    expect(res.body).toMatchObject({ total: 3, truncated: false });
  });

  it("filing a page writes its type and takes it out of the list", async () => {
    const put = await req(f.alice, "PUT", `/notes/${f.notes.partial}/property`, { key: "type", value: "Meeting" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await reindex(f.notes.partial);
    expect(docWriter.store.get(f.notes.partial)).toContain("type: Meeting");
    expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`))).toEqual(["Eng/Call with Halden.md", "Ops/Travel.md"]);
  });

  it("leaving a page without a type takes it out of that person's list only, and can be undone", async () => {
    // The owner made a page too, and shares the list's rules.
    expect((await req(f.alice, "PUT", `/notes/${f.notes.capture}/inbox`, { dismissed: true })).body).toEqual({ dismissed: true });
    expect((await req(f.alice, "PUT", `/notes/${f.notes.capture}/inbox`, { dismissed: true })).status).toBe(200);
    expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`))).toEqual(["Eng/Sync.md", "Ops/Travel.md"]);
    // The page itself is untouched.
    expect(docWriter.store.get(f.notes.capture)).toBe("Rollout timeline and who signs off.");
    // The owner leaving ALICE's page unfiled changes nothing in alice's list.
    await req(f.owner, "PUT", `/notes/${f.notes.partial}/inbox`, { dismissed: true });
    expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`))).toEqual(["Eng/Sync.md", "Ops/Travel.md"]);
    await req(f.alice, "PUT", `/notes/${f.notes.capture}/inbox`, { dismissed: false });
    expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`))).toHaveLength(3);
  });

  describe("over MCP", () => {
    it("lists the person's Inbox with no page text, files a page, and leaves one unfiled", async () => {
      const { token } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const list = await call(token, "list_inbox", { vaultId: f.vault });
      expect(list.isError, list.text).toBe(false);
      expect(list.data.toSort.map((i: any) => [i.path, i.looksLike, i.madeBy])).toEqual([
        ["Eng/Call with Halden.md", null, "you"],
        ["Eng/Sync.md", "Meeting", "you"],
        ["Ops/Travel.md", "policy", "you"],
      ]);
      expect(JSON.stringify(list.data)).not.toContain("Rollout timeline");
      expect(list.data.types).toEqual(["Meeting", "policy"]);

      const filed = await call(token, "file_page", { docId: f.notes.partial, type: "meeting" });
      expect(filed.isError, filed.text).toBe(false);
      expect(filed.data).toMatchObject({ type: "Meeting", changed: true });
      expect(docWriter.store.get(f.notes.partial)).toContain("type: Meeting");
      const bad = await call(token, "file_page", { docId: f.notes.capture, type: "a\nb" });
      expect(bad.isError).toBe(true);

      const left = await call(token, "file_page", { docId: f.notes.capture, type: null });
      expect(left.isError, left.text).toBe(false);
      expect(left.data).toMatchObject({ leftUnfiled: true });
      expect(docWriter.store.get(f.notes.capture)).toBe("Rollout timeline and who signs off.");
      await reindex(f.notes.partial);
      const after = await call(token, "list_inbox", { vaultId: f.vault });
      expect(after.data.toSort.map((i: any) => i.path)).toEqual(["Ops/Travel.md"]);
      expect((await call(token, "list_inbox", { vaultId: "nope" })).isError).toBe(true);
    });

    it("an agent limited to a folder cannot list the Inbox, and a managed page is left out of it", async () => {
      const agent = await seedAgentParticipant(f.org, "Scoped helper");
      const { token: scoped } = await createAgentToken({
        organizationId: f.org,
        mintedBy: f.alice.userId,
        participantId: agent,
        name: "scoped",
        scopes: [{ resourceType: "folder", resourceId: f.eng, permission: "edit" }],
      });
      const refused = await call(scoped, "list_inbox", { vaultId: f.vault });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("whole workspace");
      // Nor take a page out of the person's list, though it reads the page; filing it is still an edit it may make.
      const left = await call(scoped, "file_page", { docId: f.notes.capture, type: null });
      expect(left.isError).toBe(true);
      expect(left.text).toContain("whole workspace");
      expect(paths(await req(f.alice, "GET", `/vaults/${f.vault}/to-sort`))).toContain("Eng/Call with Halden.md");

      await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [f.ops, f.org, f.owner.userId]);
      const { token } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const list = await call(token, "list_inbox", { vaultId: f.vault });
      expect(list.data.toSort.map((i: any) => i.path)).toEqual(["Eng/Call with Halden.md", "Eng/Sync.md"]);
    });

    it("a token of one workspace cannot leave a page of another unfiled", async () => {
      const other = await seedOrg("Other Team", `inbox-other-${randomUUID()}`);
      await seedMember(other, f.alice.userId, "owner");
      const otherVault = await seedVault(other);
      const theirs = await seedNote(otherVault, null, "Idea.md", f.alice.userId);
      await body(theirs, "Alice's own page, in her other workspace.");
      const { token } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const left = await call(token, "file_page", { docId: theirs, type: null });
      expect(left.isError).toBe(true);
      expect(left.text).toContain("Unknown note");
      const { rows } = await pool.query("SELECT 1 FROM inbox_dismissals WHERE doc_id = $1", [theirs]);
      expect(rows).toHaveLength(0);
    });
  });
});
