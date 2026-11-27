import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { parseTypeName, parseTypeProperties, type TypeDef } from "../src/pagetypes/defs.js";
import { effectiveTypes, fitOf, typeNeedles } from "../src/pagetypes/match.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
  seedFolder,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Page types (migration 053, `src/pagetypes/`): a type is its set of
 * properties, and a page with every required one counts as that type. The
 * pure rule, the routes, the lists that read types, and the three MCP tools.
 */

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));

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

async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

const MEETING: TypeDef = {
  key: "meeting",
  name: "Meeting",
  properties: [
    { key: "date", kind: "date", required: true },
    { key: "participants", kind: "people", required: true },
    { key: "related", kind: "pages", required: false },
  ],
};
const DECISION: TypeDef = {
  key: "decision",
  name: "Decision",
  properties: [{ key: "decided", kind: "date", required: true }],
};

describe("the rule (pure)", () => {
  const fm = (lines: string) => `---\n${lines}\n---\nBody.`;

  it("a page that says its type is that type and nothing else", () => {
    expect(effectiveTypes(fm("type: Policy\ndate: 2026-01-02\nparticipants: [a]"), [MEETING])).toEqual(["Policy"]);
    expect(effectiveTypes(fm("type: [Policy, Doc]"), [MEETING])).toEqual(["Policy", "Doc"]);
  });

  it("a value naming a set-up type reads as that type's name, whatever its case", () => {
    expect(effectiveTypes(fm("type: meeting"), [MEETING])).toEqual(["Meeting"]);
    expect(effectiveTypes(fm("type: [MEETING, meeting, policy]"), [MEETING])).toEqual(["Meeting", "policy"]);
    // With nothing set up, a value is kept as written.
    expect(effectiveTypes(fm("type: meeting"), [])).toEqual(["meeting"]);
  });

  it("a page with no type and every required property is filed as that type", () => {
    expect(effectiveTypes(fm("date: 2026-01-02\nparticipants: [Ana, Bo]"), [MEETING, DECISION])).toEqual(["Meeting"]);
    expect(fitOf(fm("date: 2026-01-02\nparticipants: [Ana]"), MEETING)).toBe("filed");
  });

  it("some of them is not enough, and an empty value is no value", () => {
    expect(effectiveTypes(fm("date: 2026-01-02"), [MEETING])).toEqual([]);
    expect(fitOf(fm("date: 2026-01-02"), MEETING)).toBe("partial");
    expect(effectiveTypes(fm("date: 2026-01-02\nparticipants:"), [MEETING])).toEqual([]);
    expect(effectiveTypes(fm("date: 2026-01-02\nparticipants: []"), [MEETING])).toEqual([]);
    expect(fitOf(fm("title: x"), MEETING)).toBe("none");
  });

  it("the type asking for the most wins, and a tie is not guessed", () => {
    const LOG: TypeDef = { key: "log", name: "Log", properties: [{ key: "date", kind: "date", required: true }] };
    const both = fm("date: 2026-01-02\nparticipants: [a]");
    expect(effectiveTypes(both, [MEETING, LOG])).toEqual(["Meeting"]);
    expect(effectiveTypes(both, [LOG, MEETING])).toEqual(["Meeting"]);
    expect(effectiveTypes(fm("date: 2026-01-02"), [MEETING, LOG])).toEqual(["Log"]);
    // Meeting asks for two, Decision for one: Meeting. Two types asking for one each: nobody.
    expect(effectiveTypes(fm("date: 2026-01-02\nparticipants: [a]\ndecided: 2026-01-03"), [MEETING, DECISION])).toEqual(["Meeting"]);
    expect(effectiveTypes(fm("date: 2026-01-02\ndecided: 2026-01-03"), [LOG, DECISION])).toEqual([]);
    expect(effectiveTypes(fm("date: 2026-01-02\ndecided: 2026-01-03"), [DECISION, LOG, MEETING])).toEqual([]);
  });

  it("a type with no required property claims nothing, and no frontmatter is no type", () => {
    const loose: TypeDef = { key: "doc", name: "Doc", properties: [{ key: "summary", kind: "text", required: false }] };
    expect(effectiveTypes(fm("summary: hello"), [loose])).toEqual([]);
    expect(effectiveTypes("Just text, date: 2026-01-02", [MEETING])).toEqual([]);
    expect(fitOf(fm("type: meeting"), MEETING)).toBe("says");
  });

  it("the scan looks for `type` and each type's first required property", () => {
    expect(typeNeedles([MEETING, DECISION]).sort()).toEqual(["date", "decided", "type"]);
    expect(typeNeedles([])).toEqual(["type"]);
  });

  it("checks a type's name and properties", () => {
    expect(parseTypeName("  Meeting notes ")).toBe("Meeting notes");
    for (const bad of ["", "   ", "a: b", "#tag", "x".repeat(41), "İ".repeat(21), "- dash", "two\nlines", 7]) {
      expect(() => parseTypeName(bad), String(bad)).toThrow();
    }
    expect(parseTypeProperties([{ key: " date ", kind: "date", required: true }, { key: "Related to", kind: "pages" }])).toEqual([
      { key: "date", kind: "date", required: true },
      { key: "Related to", kind: "pages", required: false },
    ]);
    for (const bad of [
      [{ key: "type", kind: "text" }],
      [{ key: "noam_icon", kind: "text" }],
      [{ key: "date", kind: "date" }, { key: "Date", kind: "date" }],
      [{ key: "a:b", kind: "text" }],
      [{ key: "date", kind: "moment" }],
      [{ key: "date", kind: "date", required: "yes" }],
      Array.from({ length: 21 }, (_, i) => ({ key: `p${i}`, kind: "text" })),
      "nope",
    ]) {
      expect(() => parseTypeProperties(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

async function fixture() {
  const org = await seedOrg("Example Team", `types-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@types.test`);
  const alice = await signUp(`alice-${randomUUID()}@types.test`);
  const outsider = await signUp(`out-${randomUUID()}@types.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const eng = await seedFolder(vault, null, "Eng", "Eng");

  const says = await seedNote(vault, eng, "Eng/Kickoff.md", alice.userId);
  await body(says, "---\ntype: Meeting\n---\nSays so.");
  const filed = await seedNote(vault, eng, "Eng/Standup.md", alice.userId);
  await body(filed, "---\ndate: 2026-11-02\nparticipants: [Ana, Bo]\n---\nHas both.");
  const partial = await seedNote(vault, eng, "Eng/Call.md", alice.userId);
  await body(partial, "---\ndate: 2026-11-03\n---\nHas one.");
  const policy = await seedNote(vault, eng, "Eng/Policy.md", alice.userId);
  await body(policy, "---\ntype: Policy\ndate: 2026-11-04\nparticipants: [Cy]\n---\nSays Policy.");
  const plain = await seedNote(vault, null, "Readme.md", owner.userId);
  await body(plain, "No frontmatter.");
  // Private to the owner: alice's lists never count it.
  const secret = await seedNote(vault, eng, "Eng/Board.md", owner.userId);
  await body(secret, "---\ndate: 2026-11-05\nparticipants: [Di]\n---\nSecret.");
  await seedItemPrivate(org, "file", secret);
  await seedShare(org, "file", secret, owner.userId, "edit");
  return { org, vault, owner, alice, outsider, eng, notes: { says, filed, partial, policy, plain, secret } };
}

type Fx = Awaited<ReturnType<typeof fixture>>;
const MEETING_BODY = { name: "Meeting", properties: MEETING.properties };

async function listed(f: Fx, user: TestUser, type: string): Promise<string[]> {
  const res = await req(user, "GET", `/vaults/${f.vault}/notes-list?type=${encodeURIComponent(type)}&limit=200`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items.map((i: any) => i.relPath).sort();
}

describe("page types", () => {
  let f: Fx;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });

  it("gates: session, membership, and only owners and admins write", async () => {
    expect((await req(null, "GET", `/vaults/${f.vault}/page-types`)).status).toBe(401);
    expect((await req(f.outsider, "GET", `/vaults/${f.vault}/page-types`)).status).toBe(403);
    expect((await req(f.owner, "GET", `/vaults/nope/page-types`)).status).toBe(404);
    const read = await req(f.alice, "GET", `/vaults/${f.vault}/page-types`);
    expect(read.body).toEqual({ types: [], canEdit: false });
    for (const res of [
      await req(f.alice, "PUT", `/vaults/${f.vault}/page-types/meeting`, MEETING_BODY),
      await req(f.alice, "POST", `/vaults/${f.vault}/page-types/preview`, MEETING_BODY),
      await req(f.alice, "DELETE", `/vaults/${f.vault}/page-types/meeting`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("not_admin");
    }
    expect((await req(null, "PUT", `/vaults/${f.vault}/page-types/meeting`, "x".repeat(20_000))).status).toBe(401);
    expect((await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, { name: "Meeting", properties: [], pad: "x".repeat(9000) })).status).toBe(413);
  });

  it("saves, reads back, replaces and deletes a type", async () => {
    const made = await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, MEETING_BODY);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body).toMatchObject({ key: "meeting", name: "Meeting", properties: MEETING.properties });
    const read = await req(f.alice, "GET", `/vaults/${f.vault}/page-types`);
    expect(read.body.types.map((t: any) => t.name)).toEqual(["Meeting"]);
    expect((await req(f.owner, "GET", `/vaults/${f.vault}/page-types`)).body.canEdit).toBe(true);
    // The same type in another case replaces it in place.
    const again = await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, { name: "meeting", properties: [] });
    expect(again.body).toMatchObject({ key: "meeting", name: "meeting", properties: [] });
    expect((await req(f.owner, "GET", `/vaults/${f.vault}/page-types`)).body.types).toHaveLength(1);
    // A type keeps its name.
    const renamed = await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, { name: "Meetings", properties: [] });
    expect(renamed.status).toBe(400);
    expect(renamed.body.code).toBe("key_mismatch");
    const bad = await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, { name: "Meeting", properties: [{ key: "type", kind: "text" }] });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("reserved_property");
    expect((await req(f.owner, "DELETE", `/vaults/${f.vault}/page-types/meeting`)).body).toEqual({ deleted: "meeting" });
    expect((await req(f.owner, "DELETE", `/vaults/${f.vault}/page-types/meeting`)).status).toBe(404);
    expect((await req(f.owner, "DELETE", `/vaults/${f.vault}/page-types/${"x".repeat(60)}`)).status).toBe(404);
  });

  it("a name whose key is long in UTF-16 but 40 characters or fewer can still be read and deleted", async () => {
    // 13 astral letters and 13 "İ": 39 UTF-16 units as a name, 39 characters as a key, 52 units as a key.
    const name = "\u{1D49C}".repeat(13) + "İ".repeat(13);
    const key = encodeURIComponent(name.toLowerCase());
    const put = await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/${key}`, { name, properties: [] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await req(f.owner, "DELETE", `/vaults/${f.vault}/page-types/${key}`)).status).toBe(200);
    expect((await req(f.owner, "GET", `/vaults/${f.vault}/page-types`)).body.types).toEqual([]);
  });

  it("a page with every required property is listed under the type, without its text changing", async () => {
    // Before anyone sets the type up, only the page that says so is a Meeting.
    expect(await listed(f, f.alice, "Meeting")).toEqual(["Eng/Kickoff.md"]);
    await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, MEETING_BODY);
    expect(await listed(f, f.alice, "Meeting")).toEqual(["Eng/Kickoff.md", "Eng/Standup.md"]);
    // The owner also reads their Private page; alice's list never holds it.
    expect(await listed(f, f.owner, "Meeting")).toEqual(["Eng/Board.md", "Eng/Kickoff.md", "Eng/Standup.md"]);
    // Asked for in another case, it is the same list.
    expect(await listed(f, f.alice, "meeting")).toEqual(["Eng/Kickoff.md", "Eng/Standup.md"]);
    // A page that says another type stays that type.
    expect(await listed(f, f.alice, "Policy")).toEqual(["Eng/Policy.md"]);
    const types = await req(f.alice, "GET", `/vaults/${f.vault}/types`);
    expect(types.body.types).toEqual([{ value: "Meeting", count: 2 }, { value: "Policy", count: 1 }]);
    // Its list row carries the type, so it draws the type's icon.
    const all = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?limit=200`);
    const row = (path: string) => all.body.items.find((i: any) => i.relPath === path);
    expect(row("Eng/Standup.md").type).toBe("Meeting");
    expect(row("Eng/Call.md").type).toBeNull();
    // Nothing was written into the page.
    const { rows } = await pool.query<{ content: string }>("SELECT content FROM note_index WHERE doc_id = $1", [f.notes.filed]);
    expect(rows[0].content).toBe("---\ndate: 2026-11-02\nparticipants: [Ana, Bo]\n---\nHas both.");
    // Deleting the type takes the filed page back out; the one that says so stays.
    await req(f.owner, "DELETE", `/vaults/${f.vault}/page-types/meeting`);
    expect(await listed(f, f.alice, "Meeting")).toEqual(["Eng/Kickoff.md"]);
    // With no setup a value keeps its case again, as before types: only the page's own spelling lists it.
    expect(await listed(f, f.alice, "meeting")).toEqual([]);
  });

  it("a saved filter's Type rule reads types the same way", async () => {
    await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, MEETING_BODY);
    const made = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: "Meetings", rules: [{ field: "type", op: "is", value: "Meeting" }] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const res = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?filterId=${made.body.id}&limit=200`);
    expect(res.body.items.map((i: any) => i.relPath).sort()).toEqual(["Eng/Kickoff.md", "Eng/Standup.md"]);
    expect((await req(f.alice, "GET", `/vaults/${f.vault}/filters/options`)).body.types).toEqual(["Meeting", "Policy"]);
  });

  it("a filed page gets its type's review rule, like a page that says its type", async () => {
    const policy = {
      default: { reviewIntervalDays: null, reviewer: { kind: "owner" } },
      folders: [],
      stale: { afterNoEditDays: null, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
      feedRecipients: ["note_owner"],
      aiStaleMode: "normal",
      types: [{ type: "meeting", mode: "recurring", reviewIntervalDays: 10, verifiers: [] }],
    };
    const put = await req(f.owner, "PUT", `/orgs/${f.org}/governance`, policy);
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const source = async (docId: string) =>
      (await pool.query<{ rule_source: string }>("SELECT rule_source FROM note_freshness WHERE doc_id = $1", [docId])).rows[0]?.rule_source;
    expect(await source(f.notes.says)).toBe("type");
    expect(await source(f.notes.filed)).not.toBe("type");
    // Saving the type re-reads the rules: the page with both properties is a Meeting now.
    await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/meeting`, MEETING_BODY);
    expect(await source(f.notes.filed)).toBe("type");
    expect(await source(f.notes.partial)).not.toBe("type");
    expect(await source(f.notes.policy)).not.toBe("type");
    await req(f.owner, "DELETE", `/vaults/${f.vault}/page-types/meeting`);
    expect(await source(f.notes.filed)).not.toBe("type");
  });

  it("previews what a draft would file, over the caller's own pages", async () => {
    const mine = await req(f.owner, "POST", `/vaults/${f.vault}/page-types/preview`, MEETING_BODY);
    // Standup and the owner's Private Board have both; Call has one. Pages that say a type are neither.
    expect(mine.body).toEqual({ filed: 2, partial: 1 });
    const none = await req(f.owner, "POST", `/vaults/${f.vault}/page-types/preview`, { name: "Meeting", properties: [{ key: "date", kind: "date" }] });
    expect(none.body).toEqual({ filed: 0, partial: 0 });
    // A type that asks for less does not take Meeting's pages: the one asking for the most wins.
    await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/log`, { name: "Log", properties: [{ key: "date", kind: "date", required: true }] });
    expect((await req(f.owner, "POST", `/vaults/${f.vault}/page-types/preview`, MEETING_BODY)).body).toEqual({ filed: 2, partial: 1 });
    // A page a type asking for as much also claims is filed by neither, so it counts as "partial".
    await req(f.owner, "PUT", `/vaults/${f.vault}/page-types/sync`, { name: "Sync", properties: MEETING.properties });
    expect((await req(f.owner, "POST", `/vaults/${f.vault}/page-types/preview`, MEETING_BODY)).body).toEqual({ filed: 0, partial: 3 });
  });

  describe("over MCP", () => {
    it("lists types for any token, and only an owner's or admin's whole-vault token changes them", async () => {
      const { token: admin } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "owner");
      const { token: member } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const saved = await call(admin, "save_type", { vaultId: f.vault, name: "Meeting", properties: MEETING.properties });
      expect(saved.isError, saved.text).toBe(false);
      expect(saved.data.filedWhen).toContain("date, participants");
      const list = await call(member, "list_types", { vaultId: f.vault });
      expect(list.isError, list.text).toBe(false);
      expect(list.data.types.map((t: any) => t.type)).toEqual(["Meeting"]);
      for (const res of [
        await call(member, "save_type", { vaultId: f.vault, name: "Doc", properties: [] }),
        await call(member, "delete_type", { vaultId: f.vault, name: "Meeting" }),
      ]) {
        expect(res.isError).toBe(true);
        expect(res.text).toContain("owner or admin");
      }
      const bad = await call(admin, "save_type", { vaultId: f.vault, name: "Meeting", properties: [{ key: "type", kind: "text" }] });
      expect(bad.isError).toBe(true);
      // The web shows what the agent saved, and the lists follow.
      expect((await req(f.alice, "GET", `/vaults/${f.vault}/page-types`)).body.types).toHaveLength(1);
      expect(await listed(f, f.alice, "Meeting")).toEqual(["Eng/Kickoff.md", "Eng/Standup.md"]);
      const gone = await call(admin, "delete_type", { vaultId: f.vault, name: "meeting" });
      expect(gone.isError, gone.text).toBe(false);
      expect((await call(admin, "delete_type", { vaultId: f.vault, name: "Meeting" })).isError).toBe(true);
      expect((await call(admin, "list_types", { vaultId: "nope" })).isError).toBe(true);
    });

    it("an admin's agent limited to a folder reads types but cannot change them", async () => {
      const agent = await seedAgentParticipant(f.org, "Scoped helper");
      const { token } = await createAgentToken({
        organizationId: f.org,
        mintedBy: f.owner.userId,
        participantId: agent,
        name: "scoped",
        scopes: [{ resourceType: "folder", resourceId: f.eng, permission: "edit" }],
      });
      expect((await call(token, "list_types", { vaultId: f.vault })).isError).toBe(false);
      const res = await call(token, "save_type", { vaultId: f.vault, name: "Meeting", properties: [] });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("whole vault");
    });

    it("a run that read a managed space cannot put its words in a type", async () => {
      const pay = await seedFolder(f.vault, null, "Pay", "Pay", f.owner.userId);
      const bands = await seedNote(f.vault, pay, "Pay/Bands.md", f.owner.userId);
      docWriter.store.set(bands, "# Bands\n\nCodename Bluebird.\n");
      await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [pay, f.org, f.owner.userId]);
      const { token } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "owner");
      const before = await call(token, "save_type", { vaultId: f.vault, name: "Meeting", properties: MEETING.properties });
      expect(before.isError, before.text).toBe(false);
      expect((await call(token, "read_note", { docId: bands })).isError).toBe(false);
      const res = await call(token, "save_type", {
        vaultId: f.vault,
        name: "Codename Bluebird",
        properties: [{ key: "bluebird", kind: "text", required: false }],
      });
      expect(res.isError).toBe(true);
      expect(res.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
      // Nothing was saved, reading still works, and a delete (no words) still does.
      expect((await call(token, "list_types", { vaultId: f.vault })).data.types.map((t: any) => t.type)).toEqual(["Meeting"]);
      expect((await call(token, "delete_type", { vaultId: f.vault, name: "Meeting" })).isError).toBe(false);
    });
  });
});
