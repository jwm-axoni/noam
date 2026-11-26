import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedFolder,
  seedItemPrivate,
  seedLock,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * The table/board views' server half: `PUT /api/notes/:docId/property` (one
 * frontmatter key, a minimal span edit through the doc writer, gated on edit)
 * and `GET /vaults/:id/notes-list?properties=1` (each row's flat frontmatter
 * and whether the caller may change it).
 */

const writer = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter: writer }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const put = (user: TestUser | null, docId: string, body: unknown) => req(user, "PUT", `/notes/${docId}/property`, body);

/** Store a note body as CRDT state + index it, and in the memory doc writer. */
async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
  writer.store.set(docId, text);
}

const PROJECT = "---\ntype: project\nstatus: Planned\nowner: Priya Nair\nnoam_kind_hint: x\n---\n# Office move\n";

async function fixture() {
  const org = await seedOrg("Example Team", `props-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@props.test`);
  const alice = await signUp(`alice-${randomUUID()}@props.test`);
  const bob = await signUp(`bob-${randomUUID()}@props.test`);
  const outsider = await signUp(`out-${randomUUID()}@props.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedMember(org, bob.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const projects = await seedFolder(vault, null, "Projects", "Projects");
  const move = await seedNote(vault, projects, "Projects/Office move.md", alice.userId);
  await body(move, PROJECT);
  const locked = await seedNote(vault, projects, "Projects/Locked.md", alice.userId);
  await body(locked, "---\ntype: project\nstatus: Done\n---\n");
  await seedLock(org, "file", locked, { type: "org" });
  const secret = await seedNote(vault, projects, "Projects/Secret.md", bob.userId);
  await body(secret, "---\ntype: project\nstatus: Planned\n---\n");
  await seedItemPrivate(org, "file", secret);
  await seedShare(org, "file", secret, bob.userId, "edit");
  const unsynced = await seedNote(vault, projects, "Projects/Unsynced.md", alice.userId);
  return { org, vault, owner, alice, bob, outsider, projects, notes: { move, locked, secret, unsynced } };
}

type Fx = Awaited<ReturnType<typeof fixture>>;
let f: Fx;

beforeEach(async () => {
  await resetDb();
  writer.store.clear();
  writer.writes.length = 0;
  f = await fixture();
});

afterAll(async () => {
  await pool.end();
});

describe("PUT /api/notes/:docId/property", () => {
  it("changes one line of the note, attributed to the caller", async () => {
    const res = await put(f.bob, f.notes.move, { key: "status", value: "In progress" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.changed).toBe(true);
    const text = writer.store.get(f.notes.move)!;
    expect(text).toBe(PROJECT.replace("status: Planned", "status: In progress"));
    expect(res.body.revision).toBe(revisionOf(text));
    expect(writer.writes.at(-1)?.actor).toEqual({ userId: f.bob.userId });
  });

  it("is a no-op (changed: false, nothing written) when the value is already set", async () => {
    const res = await put(f.alice, f.notes.move, { key: "status", value: "Planned" });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(false);
    expect(writer.store.get(f.notes.move)).toBe(PROJECT);
  });

  it("clears a key with null and adds a missing one", async () => {
    expect((await put(f.alice, f.notes.move, { key: "owner", value: null })).status).toBe(200);
    expect((await put(f.alice, f.notes.move, { key: "due", value: "2026-12-12" })).status).toBe(200);
    expect(writer.store.get(f.notes.move)).toBe(
      "---\ntype: project\nstatus: Planned\nnoam_kind_hint: x\ndue: 2026-12-12\n---\n# Office move\n",
    );
  });

  it("honours expectedRevision", async () => {
    const stale = await put(f.alice, f.notes.move, { key: "status", value: "Done", expectedRevision: "0".repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("revision_conflict");
    expect(stale.body.currentRevision).toBe(revisionOf(PROJECT));
    expect(writer.store.get(f.notes.move)).toBe(PROJECT);
    const fresh = await put(f.alice, f.notes.move, { key: "status", value: "Done", expectedRevision: revisionOf(PROJECT) });
    expect(fresh.status).toBe(200);
  });

  it("refuses a reader without edit, hides a note the caller cannot read, and needs a session", async () => {
    const lockedRes = await put(f.alice, f.notes.locked, { key: "status", value: "Planned" });
    expect(lockedRes.status).toBe(403);
    expect(lockedRes.body.code).toBe("no_write_access");
    const hidden = await put(f.alice, f.notes.secret, { key: "status", value: "Done" });
    expect(hidden.status).toBe(404);
    expect((await put(f.outsider, f.notes.move, { key: "status", value: "Done" })).status).toBe(404);
    expect((await put(null, f.notes.move, { key: "status", value: "Done" })).status).toBe(401);
    expect((await put(f.alice, randomUUID(), { key: "status", value: "Done" })).status).toBe(404);
    // Bob, shared by name, may write the Private note.
    expect((await put(f.bob, f.notes.secret, { key: "status", value: "Done" })).status).toBe(200);
    expect(writer.store.get(f.notes.locked)).toBe("---\ntype: project\nstatus: Done\n---\n");
  });

  it("refuses content that never reached the server", async () => {
    const res = await put(f.alice, f.notes.unsynced, { key: "status", value: "Done" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("content_not_on_server");
    expect(writer.store.has(f.notes.unsynced)).toBe(false);
  });

  it("validates the body and refuses unsupported shapes without writing", async () => {
    expect((await put(f.alice, f.notes.move, "not json")).body.code).toBe("invalid_body");
    expect((await put(f.alice, f.notes.move, { value: "x" })).body.code).toBe("invalid_key");
    expect((await put(f.alice, f.notes.move, { key: "status", value: 3 })).body.code).toBe("invalid_value");
    expect((await put(f.alice, f.notes.move, { key: "noam_kind", value: "index" })).status).toBe(400);
    expect((await put(f.alice, f.notes.move, { key: "status", value: "a\nb" })).status).toBe(400);
    expect((await put(f.alice, f.notes.move, { key: "status", value: "x", expectedRevision: "abc" })).body.code).toBe(
      "invalid_revision",
    );
    expect((await put(f.alice, f.notes.move, { key: "status", value: "x".repeat(5000) })).status).toBe(413);

    writer.store.set(f.notes.move, "---\nbase: &x val\nother: *x\n---\n");
    const clear = await put(f.alice, f.notes.move, { key: "base", value: null });
    expect(clear.status).toBe(409);
    expect(writer.store.get(f.notes.move)).toBe("---\nbase: &x val\nother: *x\n---\n");

    writer.store.set(f.notes.move, "---\nstatus: [a, b]\n---\n");
    const list = await put(f.alice, f.notes.move, { key: "status", value: "Done" });
    expect(list.status).toBe(409);
    expect(list.body.code).toBe("unsupported_value");
    expect(writer.store.get(f.notes.move)).toBe("---\nstatus: [a, b]\n---\n");
  });
});

describe("GET /vaults/:vaultId/notes-list?properties=1", () => {
  it("returns each row's frontmatter (minus noam_*) and the caller's edit right", async () => {
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?folderId=${f.projects}&properties=1&sort=title`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const byId = new Map<string, any>(res.body.items.map((it: any) => [it.docId, it]));
    expect(byId.has(f.notes.secret)).toBe(false);
    expect(byId.get(f.notes.move).properties).toEqual({ type: ["project"], status: ["Planned"], owner: ["Priya Nair"] });
    expect(byId.get(f.notes.move).canEdit).toBe(true);
    expect(byId.get(f.notes.locked).properties).toEqual({ type: ["project"], status: ["Done"] });
    expect(byId.get(f.notes.locked).canEdit).toBe(false);
    expect(byId.get(f.notes.unsynced).properties).toBeNull();
    expect(byId.get(f.notes.move).approvedAt).toBeNull();
  });

  it("reads frontmatter that runs past the excerpt's prefix", async () => {
    const long = await seedNote(f.vault, f.projects, "Projects/Long.md", f.alice.userId);
    const filler = Array.from({ length: 20 }, (_, i) => `note${i}: ${"x".repeat(450)}`).join("\n");
    await body(long, `---\ntype: project\n${filler}\nstatus: Blocked\n---\nBody\n`);
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?folderId=${f.projects}&properties=1`);
    const row = res.body.items.find((it: any) => it.docId === long);
    expect(row.properties.status).toEqual(["Blocked"]);
  });

  it("dates an approval only while the live text is the approved text", async () => {
    await pool.query(
      `INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by, approved_at)
       VALUES ($1, $2, $3, $4, $5, '2026-11-20T10:00:00Z')`,
      [f.notes.move, f.vault, revisionOf(PROJECT), PROJECT, f.owner.userId],
    );
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?folderId=${f.projects}&properties=1`);
    const move = res.body.items.find((it: any) => it.docId === f.notes.move);
    expect(move.approval).toBe("approved");
    expect(move.approvedAt).toBe("2026-11-20T10:00:00.000Z");
  });

  it("leaves the default shape alone and validates the flag", async () => {
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?folderId=${f.projects}`);
    expect(res.status).toBe(200);
    for (const it of res.body.items) {
      expect(it).not.toHaveProperty("properties");
      expect(it).not.toHaveProperty("canEdit");
    }
    expect((await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?properties=yes`)).status).toBe(400);
  });
});
