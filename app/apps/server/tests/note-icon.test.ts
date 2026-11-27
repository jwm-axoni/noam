import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { PageIconError, parsePageIcon, planSetPageIcon } from "../src/knowledge/page-icon.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { noteIcon } from "../src/render/presentation.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedLock, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * A page's own icon: the pure planner (`knowledge/page-icon.ts`), the route
 * `PUT /api/notes/:docId/icon`, and the `type` each `notes-list` row now
 * carries so a page with no icon of its own can draw its type's.
 */

function apply(text: string, ops: { index: number; deleteLength: number; insert: string }[]): string {
  let out = text;
  for (const op of ops) out = out.slice(0, op.index) + op.insert + out.slice(op.index + op.deleteLength);
  return out;
}
const set = (md: string, icon: string | null, color: string | null = null) =>
  apply(md, planSetPageIcon(md, parsePageIcon(icon, color)));

describe("planSetPageIcon", () => {
  it("adds a frontmatter block to a page that has none", () => {
    const next = set("# Remote work\n", "laptop", "blue");
    expect(next).toBe('---\nnoam_presentation_version: 1\nnoam_icon: "lucide:laptop"\nnoam_icon_color: blue\n---\n# Remote work\n');
    expect(noteIcon(next)).toEqual({ kind: "lucide", id: "laptop", color: "blue" });
  });

  it("touches only its own keys and keeps every other byte", () => {
    const md = "---\ntype: policy # the kind\ntags: [hr, remote]\n---\nBody\r\n";
    const next = set(md, "shield-check", "green");
    expect(next.startsWith("---\ntype: policy # the kind\ntags: [hr, remote]\n")).toBe(true);
    expect(next.endsWith("---\nBody\r\n")).toBe(true);
    expect(noteIcon(next)).toEqual({ kind: "lucide", id: "shield-check", color: "green" });
  });

  it("replaces an icon the page already has, an emoji included, and changes nothing when it is the same", () => {
    const md = '---\nnoam_presentation_version: 1\nnoam_icon: "emoji:🌿"\nnoam_icon_color: green\nowner: Jane\n---\n';
    const next = set(md, "star", "amber");
    expect(noteIcon(next)).toEqual({ kind: "lucide", id: "star", color: "amber" });
    expect(next).toContain("owner: Jane");
    expect(planSetPageIcon(next, parsePageIcon("star", "amber"))).toEqual([]);
  });

  it("an icon with no colour drops a colour left from before", () => {
    const md = '---\nnoam_presentation_version: 1\nnoam_icon: "lucide:star"\nnoam_icon_color: amber\n---\n';
    expect(noteIcon(set(md, "star", null))).toEqual({ kind: "lucide", id: "star", color: null });
  });

  it("clearing removes the icon and its colour and keeps the rest", () => {
    const md = '---\nnoam_presentation_version: 1\nnoam_icon: "lucide:star"\nnoam_icon_color: amber\nnoam_cover: preset:dawn\ntype: doc\n---\nText\n';
    const next = set(md, null);
    expect(next).toBe("---\nnoam_presentation_version: 1\nnoam_cover: preset:dawn\ntype: doc\n---\nText\n");
    expect(set("No frontmatter\n", null)).toBe("No frontmatter\n");
  });

  it("refuses names and colours it does not know", () => {
    for (const bad of ["Shield", "a b", "lucide:star", "", "-x", "x".repeat(65), 3, undefined]) {
      expect(() => parsePageIcon(bad, null)).toThrow(PageIconError);
    }
    expect(() => parsePageIcon("star", "pink")).toThrow(PageIconError);
    expect(parsePageIcon(null, "blue")).toEqual({ icon: null, color: null });
  });
});

const writer = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter: writer }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const put = (user: TestUser | null, docId: string, body: unknown) => req(user, "PUT", `/notes/${docId}/icon`, body);

async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
  writer.store.set(docId, text);
}

async function fixture() {
  const org = await seedOrg("Example Team", `icon-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@icon.test`);
  const alice = await signUp(`alice-${randomUUID()}@icon.test`);
  const outsider = await signUp(`out-${randomUUID()}@icon.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const folder = await seedFolder(vault, null, "Policies", "Policies");
  const remote = await seedNote(vault, folder, "Policies/Remote work.md", alice.userId);
  await body(remote, "---\ntype: policy\ntags: [hr]\n---\n# Remote work\n");
  const locked = await seedNote(vault, folder, "Policies/Locked.md", alice.userId);
  await body(locked, "---\ntype: policy\n---\n");
  await seedLock(org, "file", locked, { type: "org" });
  const odd = await seedNote(vault, folder, "Policies/Odd.md", alice.userId);
  await body(odd, "---\n  nested:\n    deep: 1\n---\n");
  const plain = await seedNote(vault, folder, "Policies/Plain.md", alice.userId);
  await body(plain, "Just text\n");
  const unsynced = await seedNote(vault, folder, "Policies/Unsynced.md", alice.userId);
  return { org, vault, owner, alice, outsider, notes: { remote, locked, odd, plain, unsynced } };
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

describe("PUT /api/notes/:docId/icon", () => {
  it("sets the page's icon as a frontmatter edit, and clears it again", async () => {
    const r = await put(f.alice, f.notes.remote, { icon: "laptop", color: "blue" });
    expect(r.status).toBe(200);
    expect(r.body.changed).toBe(true);
    const text = writer.store.get(f.notes.remote)!;
    expect(text).toContain("type: policy\ntags: [hr]\n");
    expect(noteIcon(text)).toEqual({ kind: "lucide", id: "laptop", color: "blue" });
    expect((await put(f.alice, f.notes.remote, { icon: "laptop", color: "blue" })).body.changed).toBe(false);

    const cleared = await put(f.alice, f.notes.remote, { icon: null });
    expect(cleared.status).toBe(200);
    expect(noteIcon(writer.store.get(f.notes.remote)!)).toBeNull();
    expect(writer.store.get(f.notes.remote)).toContain("# Remote work");
  });

  it("refuses without a session, for an outsider, for a view-only reader and for a bad body", async () => {
    expect((await put(null, f.notes.remote, { icon: "star" })).status).toBe(401);
    expect((await put(f.outsider, f.notes.remote, { icon: "star" })).status).toBe(404);
    expect((await put(f.alice, "nope", { icon: "star" })).status).toBe(404);
    const locked = await put(f.alice, f.notes.locked, { icon: "star" });
    expect([locked.status, locked.body.code]).toEqual([403, "no_write_access"]);
    expect((await put(f.alice, f.notes.remote, {})).body.code).toBe("invalid_icon");
    expect((await put(f.alice, f.notes.remote, { icon: "Not An Icon" })).body.code).toBe("invalid_icon");
    expect((await put(f.alice, f.notes.remote, { icon: "star", color: "pink" })).body.code).toBe("invalid_color");
    expect(noteIcon(writer.store.get(f.notes.remote)!)).toBeNull();
  });

  it("leaves a page alone when its text is not on the server or its frontmatter is a shape it can't edit", async () => {
    const unsynced = await put(f.alice, f.notes.unsynced, { icon: "star" });
    expect([unsynced.status, unsynced.body.code]).toEqual([409, "content_not_on_server"]);
    const before = writer.store.get(f.notes.odd);
    const odd = await put(f.alice, f.notes.odd, { icon: "star" });
    expect(odd.status).toBe(409);
    expect(writer.store.get(f.notes.odd)).toBe(before);
  });
});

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

describe("MCP set_page_icon", () => {
  async function tokenFor(user: TestUser): Promise<string> {
    const { token } = await createMcpToken({ userId: user.userId, organizationId: f.org }, "test");
    return token;
  }

  it("sets and clears the icon of a page the token can edit", async () => {
    const alice = await tokenFor(f.alice);
    const res = await call(alice, "set_page_icon", { docId: f.notes.remote, icon: "laptop", color: "blue" });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.changed).toBe(true);
    const text = writer.store.get(f.notes.remote)!;
    expect(text).toContain("type: policy\ntags: [hr]\n");
    expect(noteIcon(text)).toEqual({ kind: "lucide", id: "laptop", color: "blue" });

    const cleared = await call(alice, "set_page_icon", { docId: f.notes.remote, icon: null });
    expect(cleared.isError, cleared.text).toBe(false);
    expect(noteIcon(writer.store.get(f.notes.remote)!)).toBeNull();
  });

  it("refuses a page the token can only view or cannot read, and a name it does not know", async () => {
    const alice = await tokenFor(f.alice);
    const before = writer.store.get(f.notes.locked);
    expect((await call(alice, "set_page_icon", { docId: f.notes.locked, icon: "star" })).isError).toBe(true);
    expect(writer.store.get(f.notes.locked)).toBe(before);
    // A token of someone outside the workspace gets no answer at all and writes nothing.
    const out = await call(await tokenFor(f.outsider), "set_page_icon", { docId: f.notes.remote, icon: "star" });
    expect(out.data?.changed).toBeUndefined();
    expect(noteIcon(writer.store.get(f.notes.remote)!)).toBeNull();
    expect((await call(alice, "set_page_icon", { docId: f.notes.remote, icon: "Not An Icon" })).isError).toBe(true);
    expect((await call(alice, "set_page_icon", { docId: f.notes.remote, icon: "star", color: "pink" })).isError).toBe(true);
    expect(noteIcon(writer.store.get(f.notes.remote)!)).toBeNull();
  });
});

describe("notes-list rows carry the page's type and icon", () => {
  it("returns the first type, null for a page with none, and the icon once set", async () => {
    await put(f.alice, f.notes.plain, { icon: "plane", color: "teal" });
    await indexDoc(f.notes.plain);
    // The memory writer does not persist: index the new text the route wrote.
    await pool.query("UPDATE note_index SET content = $2 WHERE doc_id = $1", [f.notes.plain, writer.store.get(f.notes.plain)]);
    const r = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?limit=50`);
    expect(r.status).toBe(200);
    const by = new Map<string, any>(r.body.items.map((i: any) => [i.relPath, i]));
    expect(by.get("Policies/Remote work.md").type).toBe("policy");
    expect(by.get("Policies/Plain.md").type).toBeNull();
    expect(by.get("Policies/Plain.md").icon).toEqual({ kind: "lucide", id: "plane", color: "teal" });
  });
});
