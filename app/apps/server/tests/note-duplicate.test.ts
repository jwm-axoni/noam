import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { copyPath } from "../src/registry/copy-name.js";
import { recordingAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  freezeVaultRoot,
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
 * "Duplicate" in the web list's right-click menu and its agent twin:
 * `POST /api/notes/:docId/duplicate` and MCP `duplicate_note`. A copy is a new
 * note beside the original, made only by someone who can read the original and
 * create in its folder.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const writer = rec.docWriter;

async function dup(user: TestUser | null, docId: string) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(new Request(`http://local/api/notes/${docId}/duplicate`, { method: "POST", headers }));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as { result?: { structuredContent?: unknown; isError?: boolean; content?: Array<{ text: string }> } };
  return { isError: body.result?.isError ?? false, data: body.result?.structuredContent as any, text: body.result?.content?.[0]?.text ?? "" };
}

const LEAVE = "---\ntype: policy\ntags: [hr]\n---\n# Leave\n\nSixteen weeks.\n";

async function fixture() {
  const org = await seedOrg("Example Team", `dup-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@dup.test`);
  const alice = await signUp(`alice-${randomUUID()}@dup.test`);
  const bob = await signUp(`bob-${randomUUID()}@dup.test`);
  const outsider = await signUp(`out-${randomUUID()}@dup.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedMember(org, bob.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const hr = await seedFolder(vault, null, "HR", "HR");
  const leave = await seedNote(vault, hr, "HR/Leave.md", alice.userId);
  writer.store.set(leave, LEAVE);
  // A folder the team can read but not change.
  const legal = await seedFolder(vault, null, "Legal", "Legal");
  await seedLock(org, "folder", legal, { type: "org" });
  const terms = await seedNote(vault, legal, "Legal/Terms.md", owner.userId);
  writer.store.set(terms, "# Terms\n");
  // Bob's private note: nobody else reads it.
  const secret = await seedNote(vault, hr, "HR/Secret.md", bob.userId);
  writer.store.set(secret, "# Secret\n");
  await seedItemPrivate(org, "file", secret);
  await seedShare(org, "file", secret, bob.userId, "edit");
  const unsynced = await seedNote(vault, hr, "HR/Unsynced.md", alice.userId);
  const rootNote = await seedNote(vault, null, "Welcome.md", owner.userId);
  writer.store.set(rootNote, "# Welcome\n");
  return { org, vault, owner, alice, bob, outsider, hr, legal, notes: { leave, terms, secret, unsynced, rootNote } };
}

let f: Awaited<ReturnType<typeof fixture>>;

beforeEach(async () => {
  await resetDb();
  rec.reset();
  f = await fixture();
});

afterAll(async () => {
  await pool.end();
});

async function row(docId: string) {
  const { rows } = await pool.query<{ rel_path: string; folder_id: string | null; created_by: string | null; deleted_at: Date | null }>(
    "SELECT rel_path, folder_id, created_by, deleted_at FROM notes WHERE id = $1",
    [docId],
  );
  return rows[0];
}

describe("copyPath", () => {
  it("names copies in order, in the same folder", () => {
    expect(copyPath("HR/Leave.md", 0)).toBe("HR/Leave copy.md");
    expect(copyPath("HR/Leave.md", 1)).toBe("HR/Leave copy 2.md");
    expect(copyPath("Leave.md", 0)).toBe("Leave copy.md");
  });

  it("a copy of a copy counts on instead of stacking the word", () => {
    expect(copyPath("HR/Leave copy.md", 0)).toBe("HR/Leave copy 2.md");
    expect(copyPath("HR/Leave copy 3.md", 0)).toBe("HR/Leave copy 4.md");
  });

  it("reads a two-digit number as its own counter, a longer one as part of the name", () => {
    expect(copyPath("HR/Budget copy 2024.md", 0)).toBe("HR/Budget copy 2024 copy.md");
    expect(copyPath("HR/Leave copy 49.md", 0)).toBe("HR/Leave copy 50.md");
  });

  it("cuts a long name by bytes, so a copy still fits a 255-byte filename", () => {
    const original = `HR/${"界".repeat(83)}.md`;
    const name = copyPath(original, 9).split("/").pop()!;
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name.endsWith(" copy 10.md")).toBe(true);
    // Never through a character.
    expect(name).not.toContain("\uFFFD");
    expect([...name.slice(0, name.indexOf(" copy"))].every((ch) => ch === "界")).toBe(true);
  });

  it("keeps a dot inside the name and cuts a very long one", () => {
    expect(copyPath("HR/v1.2 notes.md", 0)).toBe("HR/v1.2 notes copy.md");
    const long = copyPath(`HR/${"a".repeat(400)}.md`, 0);
    expect(long.length).toBeLessThan(200);
    expect(long.endsWith(" copy.md")).toBe(true);
  });
});

describe("POST /api/notes/:docId/duplicate", () => {
  it("makes a new note beside the original with the same text, created by the caller", async () => {
    const res = await dup(f.bob, f.notes.leave);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.relPath).toBe("HR/Leave copy.md");
    expect(res.body.docId).not.toBe(f.notes.leave);
    expect(res.body.folderId).toBe(f.hr);
    expect(writer.store.get(res.body.docId)).toBe(LEAVE);
    expect(writer.store.get(f.notes.leave)).toBe(LEAVE);
    const made = await row(res.body.docId);
    expect(made.created_by).toBe(f.bob.userId);
    expect(made.folder_id).toBe(f.hr);
    expect(rec.registryBroadcasts.map((b) => b.vaultId)).toEqual([f.vault]);
  });

  it("the copy carries no approval of its own", async () => {
    const res = await dup(f.alice, f.notes.leave);
    const { rowCount } = await pool.query("SELECT 1 FROM note_approvals WHERE doc_id = $1", [res.body.docId]);
    expect(rowCount).toBe(0);
  });

  it("takes the next free name, case-insensitively", async () => {
    await seedNote(f.vault, f.hr, "HR/leave COPY.md", f.alice.userId);
    const second = await dup(f.alice, f.notes.leave);
    expect(second.body.relPath).toBe("HR/Leave copy 2.md");
    const third = await dup(f.alice, f.notes.leave);
    expect(third.body.relPath).toBe("HR/Leave copy 3.md");
  });

  it("is 401 without a session and 404 for a note the caller cannot read, unknown or deleted", async () => {
    expect((await dup(null, f.notes.leave)).status).toBe(401);
    expect((await dup(f.outsider, f.notes.leave)).status).toBe(404);
    expect((await dup(f.alice, f.notes.secret)).status).toBe(404);
    expect((await dup(f.alice, randomUUID())).status).toBe(404);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [f.notes.leave]);
    expect((await dup(f.alice, f.notes.leave)).status).toBe(404);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE vault_id = $1", [f.vault]);
    expect(rows[0].n).toBe(5);
  });

  it("refuses a reader who cannot add pages to the folder, and writes nothing", async () => {
    const res = await dup(f.alice, f.notes.terms);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("no_write_access");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE vault_id = $1", [f.vault]);
    expect(rows[0].n).toBe(5);
    expect(rec.registryBroadcasts).toEqual([]);
  });

  it("refuses a note whose text never reached the server", async () => {
    const res = await dup(f.alice, f.notes.unsynced);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("content_not_on_server");
  });

  it("refuses a copy at a frozen root, but still copies inside a folder", async () => {
    await freezeVaultRoot(f.vault);
    const atRoot = await dup(f.owner, f.notes.rootNote);
    expect(atRoot.status).toBe(403);
    expect(atRoot.body.code).toBe("root_frozen");
    expect((await dup(f.owner, f.notes.leave)).status).toBe(201);
  });

  it("a copy of a Private page is Private too, and opens for whoever made it", async () => {
    // Bob's private page: he duplicates it. Alice edits HR but must not read the copy.
    const res = await dup(f.bob, f.notes.secret);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.relPath).toBe("HR/Secret copy.md");
    expect(await effectivePermission(f.bob.userId, res.body.docId)).toBe("edit");
    expect(await effectivePermission(f.alice.userId, res.body.docId)).toBe("none");
    expect(await effectivePermission(f.owner.userId, res.body.docId)).toBe(
      await effectivePermission(f.owner.userId, f.notes.secret),
    );
    const listed = await listReadableDocsInVault(f.alice.userId, f.vault);
    expect(listed.has(res.body.docId)).toBe(false);
    expect((await listReadableDocsInVault(f.bob.userId, f.vault)).has(res.body.docId)).toBe(true);
  });

  it("a copy of a page blocked for one person stays blocked for them", async () => {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'file', $3, 'user', $4, 'denied')`,
      [randomUUID(), f.org, f.notes.leave, f.bob.userId],
    );
    expect(await effectivePermission(f.bob.userId, f.notes.leave)).toBe("none");
    const res = await dup(f.alice, f.notes.leave);
    expect(res.status).toBe(201);
    expect(await effectivePermission(f.bob.userId, res.body.docId)).toBe("none");
    expect(await effectivePermission(f.alice.userId, res.body.docId)).toBe("edit");
  });

  it("copies an empty note as an empty note", async () => {
    writer.store.set(f.notes.unsynced, "");
    const res = await dup(f.alice, f.notes.unsynced);
    expect(res.status).toBe(201);
    expect(res.body.relPath).toBe("HR/Unsynced copy.md");
    expect(writer.store.get(res.body.docId) ?? "").toBe("");
  });
});

describe("MCP duplicate_note", () => {
  async function tokenFor(user: TestUser): Promise<string> {
    const { token } = await createMcpToken({ userId: user.userId, organizationId: f.org }, "test");
    return token;
  }

  it("copies a note the token can read into a folder it can write", async () => {
    const res = await call(await tokenFor(f.bob), "duplicate_note", { docId: f.notes.leave });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.relPath).toBe("HR/Leave copy.md");
    expect(res.data.copiedFrom).toBe(f.notes.leave);
    expect(res.data.adopted).toBe(false);
    expect(writer.store.get(res.data.docId)).toBe(LEAVE);
    const again = await call(await tokenFor(f.bob), "duplicate_note", { docId: f.notes.leave });
    expect(again.data.relPath).toBe("HR/Leave copy 2.md");
  });

  it("refuses a note the token cannot read, and a folder it cannot write", async () => {
    const alice = await tokenFor(f.alice);
    expect((await call(alice, "duplicate_note", { docId: f.notes.secret })).isError).toBe(true);
    const locked = await call(alice, "duplicate_note", { docId: f.notes.terms });
    expect(locked.isError).toBe(true);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE vault_id = $1", [f.vault]);
    expect(rows[0].n).toBe(5);
  });

  it("refuses a note whose text never reached the server instead of copying it as empty", async () => {
    const res = await call(await tokenFor(f.alice), "duplicate_note", { docId: f.notes.unsynced });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not reached the server/);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE vault_id = $1", [f.vault]);
    expect(rows[0].n).toBe(5);
  });

  it("refuses a Private page, whose copy an agent could not keep private", async () => {
    const res = await call(await tokenFor(f.bob), "duplicate_note", { docId: f.notes.secret });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/private/);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE vault_id = $1", [f.vault]);
    expect(rows[0].n).toBe(5);
  });

  it("never writes the copy into a note that already has the name, even an empty one", async () => {
    // Somebody's empty page already sits at the first copy name.
    const rival = await seedNote(f.vault, f.hr, "HR/Leave copy.md", f.alice.userId);
    writer.store.set(rival, "");
    const res = await call(await tokenFor(f.bob), "duplicate_note", { docId: f.notes.leave });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.relPath).toBe("HR/Leave copy 2.md");
    expect(res.data.docId).not.toBe(rival);
    expect(writer.store.get(rival) ?? "").toBe("");
  });
});

describe("PATCH /api/notes/:id refusal codes", () => {
  async function patch(user: TestUser, docId: string, body: unknown) {
    const res = await app.fetch(
      new Request(`http://local/api/notes/${docId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: `Bearer ${user.token}` },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }

  it("names a taken path, a page the caller cannot change and a folder they cannot move into", async () => {
    await seedNote(f.vault, f.hr, "HR/Other.md", f.alice.userId);
    const taken = await patch(f.alice, f.notes.leave, { relPath: "HR/Other.md" });
    expect(taken.status).toBe(400);
    expect(taken.body.code).toBe("path_taken");
    const locked = await patch(f.alice, f.notes.terms, { relPath: "Legal/Terms 2.md" });
    expect(locked.status).toBe(403);
    expect(locked.body.code).toBe("cannot_modify_note");
    const into = await patch(f.alice, f.notes.leave, { relPath: "Legal/Leave.md", folderId: f.legal });
    expect(into.status).toBe(403);
    expect(into.body.code).toBe("cannot_move_there");
  });
});
