import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import {
  applyOps,
  databaseText,
  DatabaseInputError,
  isDatabaseHead,
  parseDatabaseChanges,
  planUpdateDatabase,
  readDatabaseSettings,
} from "../src/knowledge/database-page.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { noteIcon } from "../src/render/presentation.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedLock, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Database pages: the pure text and planner (`knowledge/database-page.ts`) and
 * the three MCP tools an agent makes the web's changes with (`create_database`,
 * `update_database`, `set_page_property`).
 */

const update = (md: string, raw: Parameters<typeof parseDatabaseChanges>[0]) =>
  applyOps(md, planUpdateDatabase(md, parseDatabaseChanges(raw)));

describe("a database page's text", () => {
  it("starts with its settings, then its description", () => {
    const text = databaseText(
      parseDatabaseChanges({ type: "Project", view: "board", columns: ["status", "owner", "due"], group: "status", sort: "-due" }) as { type: string },
      "Everything that is running.\n",
    );
    expect(text).toBe(
      [
        "---",
        "noam_kind: database",
        "noam_presentation_version: 1",
        "noam_icon: lucide:table",
        "noam_database_type: Project",
        "noam_database_view: board",
        'noam_database_columns: "status, owner, due"',
        "noam_database_group: status",
        'noam_database_sort: "-due"',
        "---",
        "Everything that is running.",
        "",
      ].join("\n"),
    );
    expect(isDatabaseHead(text)).toBe(true);
    expect(noteIcon(text)).toEqual({ kind: "lucide", id: "table", color: null });
    expect(readDatabaseSettings(text)).toEqual({
      type: "Project",
      view: "board",
      columns: ["status", "owner", "due"],
      group: "status",
      sort: "-due",
    });
  });

  it("opens as a table with nothing else picked", () => {
    const text = databaseText({ type: "Meeting" });
    expect(readDatabaseSettings(text)).toEqual({ type: "Meeting", view: "table", columns: null, group: null, sort: null });
    expect(isDatabaseHead("---\ntype: project\n---\n")).toBe(false);
    expect(isDatabaseHead("Just text")).toBe(false);
  });

  it("changes only the setting asked for and keeps every other byte", () => {
    const md = databaseText({ type: "Project" }, "About these.\r\n\r\n## Notes\n");
    const next = update(md, { view: "board", group: "status" });
    expect(readDatabaseSettings(next)).toMatchObject({ type: "Project", view: "board", group: "status" });
    expect(next.endsWith("---\nAbout these.\r\n\r\n## Notes\n")).toBe(true);
    expect(planUpdateDatabase(next, parseDatabaseChanges({ view: "board", group: "status" }))).toEqual([]);
    // null puts a setting back to its default by removing its line.
    const cleared = update(update(next, { columns: ["owner", "due"] }), { columns: null, group: null });
    expect(cleared).not.toContain("noam_database_columns");
    expect(cleared).not.toContain("noam_database_group");
    expect(readDatabaseSettings(cleared).view).toBe("board");
  });

  it("refuses settings that are not what they say", () => {
    const bad: Parameters<typeof parseDatabaseChanges>[0][] = [
      { type: "" },
      { type: "x".repeat(41) },
      { type: "a\nb" },
      { type: 3 },
      { view: "calendar" },
      { columns: "status" },
      { columns: ["status", "noam_kind"] },
      { columns: ["type"] },
      { columns: ["a, b"] },
      { columns: Array.from({ length: 13 }, (_, i) => `c${i}`) },
      { group: "noam_icon" },
      { group: 4 },
      { sort: "" },
      { sort: "-" },
      { sort: "-noam_cover" },
    ];
    for (const raw of bad) expect(() => parseDatabaseChanges(raw), JSON.stringify(raw)).toThrow(DatabaseInputError);
    expect(parseDatabaseChanges({ columns: ["Status", "status", " owner "], sort: "-Updated" })).toEqual({
      columns: ["Status", "owner"],
      sort: "-updated",
    });
    expect(parseDatabaseChanges({})).toEqual({});
    // Any name a set-up type can have, letters of every script included.
    expect(parseDatabaseChanges({ type: " Réunion " })).toEqual({ type: "Réunion" });
    expect(readDatabaseSettings(databaseText({ type: "会議" })).type).toBe("会議");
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
  const org = await seedOrg("Example Team", `db-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@db.test`);
  const alice = await signUp(`alice-${randomUUID()}@db.test`);
  const outsider = await signUp(`out-${randomUUID()}@db.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const folder = await seedFolder(vault, null, "Projects", "Projects");
  const row = await seedNote(vault, folder, "Projects/Billing revamp.md", alice.userId);
  await body(row, "---\ntype: project\nstatus: Planned\ntags: [billing, q4]\n---\n# Billing revamp\n");
  const locked = await seedNote(vault, folder, "Projects/Locked.md", alice.userId);
  await body(locked, "---\ntype: project\nstatus: Planned\n---\n");
  await seedLock(org, "file", locked, { type: "org" });
  const token = async (user: TestUser) => (await createMcpToken({ userId: user.userId, organizationId: org }, "test")).token;
  return { org, vault, folder, owner, alice, outsider, row, locked, token };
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

describe("MCP create_database and update_database", () => {
  it("makes a database page, never over a page that is already there", async () => {
    const alice = await f.token(f.alice);
    const made = await call(alice, "create_database", {
      vaultId: f.vault,
      relPath: "Projects/Projects tracker.md",
      type: "project",
      columns: ["status", "owner", "due"],
      sort: "due",
      description: "Each row is its own page.",
    });
    expect(made.isError, made.text).toBe(false);
    expect(made.data.database).toEqual({ type: "project", view: "table", columns: ["status", "owner", "due"], group: null, sort: "due" });
    const text = writer.store.get(made.data.docId)!;
    expect(isDatabaseHead(text)).toBe(true);
    expect(text.endsWith("---\nEach row is its own page.\n")).toBe(true);
    const { rows } = await pool.query("SELECT rel_path, created_by FROM notes WHERE id = $1", [made.data.docId]);
    expect(rows[0]).toEqual({ rel_path: "Projects/Projects tracker.md", created_by: f.alice.userId });

    const again = await call(alice, "create_database", { vaultId: f.vault, relPath: "Projects/Projects tracker.md", type: "meeting" });
    expect(again.isError).toBe(true);
    expect(writer.store.get(made.data.docId)).toBe(text);
    const over = await call(alice, "create_database", { vaultId: f.vault, relPath: "Projects/Billing revamp.md", type: "project" });
    expect(over.isError).toBe(true);
    expect(writer.store.get(f.row)).toContain("# Billing revamp");
  });

  it("refuses bad settings, a description that opens frontmatter, and someone outside the workspace", async () => {
    const alice = await f.token(f.alice);
    const at = (extra: Record<string, unknown>) =>
      call(alice, "create_database", { vaultId: f.vault, relPath: `Projects/${randomUUID()}.md`, type: "project", ...extra });
    expect((await call(alice, "create_database", { vaultId: f.vault, relPath: "Projects/No type.md" })).isError).toBe(true);
    expect((await at({ view: "calendar" })).isError).toBe(true);
    expect((await at({ columns: ["noam_kind"] })).isError).toBe(true);
    expect((await at({ description: "---\ntype: policy\n---\n" })).isError).toBe(true);
    expect((await at({ description: "x".repeat(4001) })).isError).toBe(true);
    const out = await call(await f.token(f.outsider), "create_database", { vaultId: f.vault, relPath: "Projects/Theirs.md", type: "project" });
    expect(out.data?.docId).toBeUndefined();
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE vault_id = $1", [f.vault]);
    expect(rows[0].n).toBe(2);
  });

  it("changes a database's settings and leaves its description alone", async () => {
    const alice = await f.token(f.alice);
    const made = await call(alice, "create_database", { vaultId: f.vault, relPath: "Projects/Tracker.md", type: "project", description: "About." });
    const docId = made.data.docId as string;
    const res = await call(alice, "update_database", { docId, view: "board", group: "status", sort: "-due" });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.changed).toBe(true);
    expect(res.data.database).toEqual({ type: "project", view: "board", columns: null, group: "status", sort: "-due" });
    expect(writer.store.get(docId)!.endsWith("---\nAbout.\n")).toBe(true);
    const same = await call(alice, "update_database", { docId, view: "board" });
    expect(same.data.changed).toBe(false);
    const cleared = await call(alice, "update_database", { docId, group: null, sort: null, type: "Meeting" });
    expect(cleared.data.database).toEqual({ type: "Meeting", view: "board", columns: null, group: null, sort: null });
  });

  it("refuses a page that is not a database, a bad setting and a page the token cannot change", async () => {
    const alice = await f.token(f.alice);
    const before = writer.store.get(f.row);
    const plain = await call(alice, "update_database", { docId: f.row, view: "board" });
    expect(plain.isError).toBe(true);
    expect(writer.store.get(f.row)).toBe(before);
    const made = await call(alice, "create_database", { vaultId: f.vault, relPath: "Projects/Tracker.md", type: "project" });
    const text = writer.store.get(made.data.docId);
    expect((await call(alice, "update_database", { docId: made.data.docId, view: "gallery" })).isError).toBe(true);
    const out = await call(await f.token(f.outsider), "update_database", { docId: made.data.docId, view: "list" });
    expect(out.data?.changed).toBeUndefined();
    expect(writer.store.get(made.data.docId)).toBe(text);
  });
});

describe("MCP set_page_property", () => {
  it("sets and clears one property and keeps every other byte", async () => {
    const alice = await f.token(f.alice);
    const res = await call(alice, "set_page_property", { docId: f.row, key: "status", value: "In progress" });
    expect(res.isError, res.text).toBe(false);
    expect(res.data).toMatchObject({ docId: f.row, key: "status", value: "In progress", changed: true });
    expect(writer.store.get(f.row)).toBe("---\ntype: project\nstatus: In progress\ntags: [billing, q4]\n---\n# Billing revamp\n");
    expect((await call(alice, "set_page_property", { docId: f.row, key: "status", value: "In progress" })).data.changed).toBe(false);
    const added = await call(alice, "set_page_property", { docId: f.row, key: "due", value: "2026-12-12" });
    expect(added.isError, added.text).toBe(false);
    expect(writer.store.get(f.row)).toContain("due: 2026-12-12\n");
    const cleared = await call(alice, "set_page_property", { docId: f.row, key: "due", value: null });
    expect(cleared.data.changed).toBe(true);
    expect(writer.store.get(f.row)).not.toContain("due:");
  });

  it("refuses a list, a reserved key, a value that is not one line, a locked page and an outsider", async () => {
    const alice = await f.token(f.alice);
    const before = writer.store.get(f.row);
    expect((await call(alice, "set_page_property", { docId: f.row, key: "tags", value: "one" })).isError).toBe(true);
    expect((await call(alice, "set_page_property", { docId: f.row, key: "noam_kind", value: "database" })).isError).toBe(true);
    expect((await call(alice, "set_page_property", { docId: f.row, key: "status", value: "a\nb" })).isError).toBe(true);
    expect((await call(alice, "set_page_property", { docId: f.row, key: "status", value: 3 })).isError).toBe(true);
    expect(writer.store.get(f.row)).toBe(before);
    const locked = writer.store.get(f.locked);
    expect((await call(alice, "set_page_property", { docId: f.locked, key: "status", value: "Done" })).isError).toBe(true);
    expect(writer.store.get(f.locked)).toBe(locked);
    const out = await call(await f.token(f.outsider), "set_page_property", { docId: f.row, key: "status", value: "Done" });
    expect(out.data?.changed).toBeUndefined();
    expect(writer.store.get(f.row)).toBe(before);
  });
});
