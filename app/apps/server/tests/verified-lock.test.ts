import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { TOOLS, VERIFIED_EDIT_TOOLS } from "../src/mcp/tools.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import {
  createVerifiedEditWatcher,
  isVerified,
  isVerifiedLocked,
  readVerifiedLock,
  reviewerLabel,
  VERIFIED_LOCKED_MESSAGE,
  type VerifiedLockInput,
} from "../src/governance/verified-lock.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * The verified lock (migration 055, `governance/verified-lock.ts`): a verified
 * page outside My notes and every knowledge base is locked; the web asks once
 * before editing it, agents must pass `editVerified: true`, and the first real
 * change sends it back to review, which the reviewer's check ends.
 */

const docWriter = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);
const app = createApp(testAppDeps({ docWriter }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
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
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: (body.result?.content?.[0]?.text ?? "") as string,
  };
}

async function writeBody(docId: string, text: string) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

const POLICY = {
  default: { reviewIntervalDays: 90, reviewer: { kind: "owner" } },
  folders: [],
  stale: { afterNoEditDays: null, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
  feedRecipients: ["note_owner"],
  aiStaleMode: "normal",
};

const TEXT = "Welcome aboard. Day one is laptop setup.\n";

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@lock.test`);
  const author = await signUp(`author-${randomUUID()}@lock.test`, undefined, "Priya Nair");
  const editor = await signUp(`editor-${randomUUID()}@lock.test`, undefined, "Dana Ruiz");
  const org = await seedOrg("Locked", `lock-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, author.userId, "member");
  await seedMember(org, editor.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const hr = await seedFolder(vault, null, "HR", "HR");
  const res = await req(owner, "PUT", `/orgs/${org}/governance`, POLICY);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { owner, author, editor, org, vault, hr };
}

/** A page the author wrote and confirmed "Still accurate": Verified, and so locked. */
async function verifiedPage(f: Awaited<ReturnType<typeof fixture>>, folderId = f.hr, relPath = "HR/Your first week.md") {
  const docId = await seedNote(f.vault, folderId, relPath, f.author.userId);
  await writeBody(docId, TEXT);
  const ok = await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" });
  expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  return docId;
}

async function lifecycle(docId: string) {
  const { rows } = await pool.query("SELECT * FROM note_lifecycle WHERE doc_id = $1", [docId]);
  return rows[0] as any;
}

const base: VerifiedLockInput = {
  governed: true,
  mode: "recurring",
  state: "fresh",
  lifecycle: null,
  lastReviewedAt: "2026-11-06T10:00:00Z",
  inPersonalSpace: false,
  inKnowledgeBase: false,
};

describe("verified lock: the pure decision", () => {
  it("locks only a fresh, checked, governed page outside My notes and the knowledge base", () => {
    expect(isVerifiedLocked(base)).toBe(true);
    expect(isVerifiedLocked({ ...base, mode: "approval" })).toBe(true);
    for (const off of [
      { governed: false },
      { mode: "off" },
      { mode: null },
      { state: "due" },
      { state: "overdue" },
      { state: "stale" },
      { state: "unapproved" },
      { state: "in_review" },
      { lifecycle: "in_review" },
      { lifecycle: "obsolete" },
      { lastReviewedAt: null },
      { lastReviewedAt: "not a date" },
      { inPersonalSpace: true },
      { inKnowledgeBase: true },
    ] as Partial<VerifiedLockInput>[]) {
      expect(isVerifiedLocked({ ...base, ...off }), JSON.stringify(off)).toBe(false);
    }
    // Verified is the badge: a My notes or knowledge base page can be verified without the lock.
    expect(isVerified({ ...base, inPersonalSpace: true })).toBe(true);
    expect(isVerified({ ...base, inKnowledgeBase: true })).toBe(true);
  });

  it("names who reviews a change", () => {
    const none = { verifierNames: [], reviewerKind: "owner", groupName: null, ownerName: "Priya Nair" };
    expect(reviewerLabel(none)).toBe("Priya Nair");
    expect(reviewerLabel({ ...none, ownerName: null })).toBe("the workspace admins");
    expect(reviewerLabel({ ...none, verifierNames: ["Dana Ruiz"] })).toBe("Dana Ruiz");
    expect(reviewerLabel({ ...none, verifierNames: ["Legal", "Dana Ruiz"] })).toBe("Legal, Dana Ruiz");
    expect(reviewerLabel({ ...none, verifierNames: ["Legal", "A", null] })).toBe("Legal and 2 more");
    expect(reviewerLabel({ ...none, reviewerKind: "group", groupName: "People Ops" })).toBe("People Ops");
    expect(reviewerLabel({ ...none, reviewerKind: "group", groupName: null })).toBe("the workspace admins");
    expect(reviewerLabel({ ...none, reviewerKind: "admins" })).toBe("the workspace admins");
  });

  it("every content-write tool takes editVerified", () => {
    for (const name of VERIFIED_EDIT_TOOLS) {
      const tool = TOOLS.find((t) => t.name === name);
      expect(tool, name).toBeTruthy();
      expect((tool!.inputSchema as any).properties.editVerified?.type, name).toBe("boolean");
      expect(tool!.description, name).toContain("editVerified");
    }
    expect((TOOLS.find((t) => t.name === "read_note")!.inputSchema as any).properties.editVerified).toBeUndefined();
  });
});

describe("verified lock: server", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  it("GET /verification says locked, who owns it, who verified it and who reviews a change", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const v = await req(f.editor, "GET", `/notes/${docId}/verification`);
    expect(v.status).toBe(200);
    expect(v.body.locked).toBe(true);
    expect(v.body.owner).toEqual({ userId: f.author.userId, name: "Priya Nair" });
    expect(v.body.verifiedBy).toBe("Priya Nair");
    expect(v.body.reviewer).toBe("Priya Nair");
    expect(v.body.canEdit).toBe(true);
  });

  it("is not locked before a check, in My notes, or in a knowledge base", async () => {
    const f = await fixture();
    const unchecked = await seedNote(f.vault, f.hr, "HR/Draft.md", f.author.userId);
    await writeBody(unchecked, TEXT);
    await req(f.owner, "POST", `/orgs/${f.org}/governance/sweep`);
    expect((await req(f.editor, "GET", `/notes/${unchecked}/verification`)).body.locked).toBe(false);

    const space = await ensurePersonalSpace(f.vault, f.org, f.author.userId);
    const mine = await verifiedPage(f, space.folderId, `${space.path}/Mine.md`);
    const lockMine = await readVerifiedLock(mine);
    expect(lockMine).toMatchObject({ verified: true, locked: false, inPersonalSpace: true });

    const kbFolder = await seedFolder(f.vault, f.hr, "Knowledge base", "HR/Knowledge base");
    await pool.query("INSERT INTO knowledge_bases (folder_id, org_id, vault_id, group_id) VALUES ($1, $2, $3, NULL)", [
      kbFolder,
      f.org,
      f.vault,
    ]);
    const kbPage = await seedNote(f.vault, kbFolder, "HR/Knowledge base/Benefits.md", f.author.userId);
    await writeBody(kbPage, TEXT);
    const lockKb = await readVerifiedLock(kbPage);
    expect(lockKb?.inKnowledgeBase).toBe(true);
    expect(lockKb?.locked).toBe(false);
  });

  it("POST /verification/edit records the knowing choice and changes nothing else", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const viewer = await signUp(`viewer-${randomUUID()}@lock.test`);
    await seedMember(f.org, viewer.userId, "member");
    await pool.query("UPDATE shares SET permission = 'view' WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);
    expect((await req(viewer, "POST", `/notes/${docId}/verification/edit`)).body.code).toBe("no_write_access");
    await pool.query("UPDATE shares SET permission = 'edit' WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);

    const res = await req(f.editor, "POST", `/notes/${docId}/verification/edit`);
    expect(res.status).toBe(200);
    expect(res.body.locked).toBe(true);
    const { rows } = await pool.query("SELECT user_id, channel FROM verified_edit_unlocks WHERE doc_id = $1", [docId]);
    expect(rows).toEqual([{ user_id: f.editor.userId, channel: "web" }]);
    expect(await lifecycle(docId)).toBeUndefined();
  });

  it("MCP refuses a locked page without editVerified, and with it writes and sends it back to review", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const token = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "t")).token;

    const read = await call(token, "read_note", { docId });
    expect(read.data).toMatchObject({ verified: true, locked: true, reviewer: "Priya Nair" });

    for (const [name, args] of [
      ["update_note", { docId, content: "Changed.\n" }],
      ["append_note", { docId, text: "More.\n" }],
      ["edit_note", { docId, edits: [{ type: "replace", find: "Day one", replace: "Day 1" }] }],
      ["set_page_property", { docId, key: "status", value: "draft" }],
      ["set_page_icon", { docId, icon: "map" }],
    ] as const) {
      const refused = await call(token, name, args);
      expect(refused.isError, name).toBe(true);
      expect(refused.data?.code, name).toBe("verified_locked");
      expect(refused.text, name).toBe(VERIFIED_LOCKED_MESSAGE);
    }
    expect(await docWriter.peekContent(f.vault, docId)).toBe(TEXT);

    // A write that changes nothing leaves it verified.
    const same = await call(token, "update_note", { docId, content: TEXT, editVerified: true });
    expect(same.isError).toBe(false);
    expect((await readVerifiedLock(docId))?.locked).toBe(true);

    const ok = await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.data.sentBackToReview).toBe(true);
    const lc = await lifecycle(docId);
    expect(lc).toMatchObject({ state: "in_review", origin: "edited_after_verified", set_by: f.editor.userId });
    expect(lc.revision).toBe(revisionOf(TEXT + "Bring your ID.\n"));
    const v = await req(f.author, "GET", `/notes/${docId}/verification`);
    expect(v.body.locked).toBe(false);
    expect(v.body.effective.state).toBe("in_review");
    expect(v.body.lifecycle.origin).toBe("edited_after_verified");
    // Now not locked: an ordinary write needs no flag.
    expect((await call(token, "append_note", { docId, text: "x\n" })).isError).toBe(false);
    const { rows } = await pool.query("SELECT channel FROM verified_edit_unlocks WHERE doc_id = $1", [docId]);
    expect(rows).toEqual([{ channel: "mcp" }]);

    // It is in the reviewer's To approve feed.
    const feed = await req(f.author, "GET", `/orgs/${f.org}/needs-review`);
    expect(feed.body.items.map((i: any) => i.docId)).toContain(docId);
  });

  it("HTTP property and icon PUTs refuse a locked page unless editVerified", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const refused = await req(f.editor, "PUT", `/notes/${docId}/property`, { key: "status", value: "draft" });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("verified_locked");
    const icon = await req(f.editor, "PUT", `/notes/${docId}/icon`, { icon: "map" });
    expect(icon.body.code).toBe("verified_locked");
    expect((await req(f.editor, "PUT", `/notes/${docId}/icon`, { icon: "map", editVerified: "yes" })).status).toBe(400);
    const ok = await req(f.editor, "PUT", `/notes/${docId}/property`, { key: "status", value: "draft", editVerified: true });
    expect(ok.status).toBe(200);
    expect(ok.body.changed).toBe(true);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified" });
  });

  it("a socket edit of a locked page sends it back to review; an unlocked page is left alone", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const other = await seedNote(f.vault, f.hr, "HR/Other.md", f.author.userId);
    await writeBody(other, TEXT);
    const sent: string[] = [];
    const watcher = createVerifiedEditWatcher({
      peekContent: docWriter.peekContent,
      revisionOf,
      delayMs: 10_000,
      onSentBack: (d) => sent.push(d),
    });
    // Edits on the socket (sync server onDocEdited); the first editor is the one named.
    await writeBody(docId, "Typed.\n");
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    watcher.touch(f.vault, docId, { userId: f.owner.userId, participantId: null });
    watcher.touch(f.vault, other, { userId: f.editor.userId, participantId: null });
    await watcher.flush();
    expect(sent).toEqual([docId]);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified", set_by: f.editor.userId });
    expect(await lifecycle(other)).toBeUndefined();
    // Again: already in review, nothing new.
    watcher.touch(f.vault, docId, { userId: f.owner.userId, participantId: null });
    await watcher.flush();
    expect(sent).toEqual([docId]);
    expect((await lifecycle(docId)).set_by).toBe(f.editor.userId);
    watcher.stop();
  });

  it("a failing check never throws out of the hook", async () => {
    const watcher = createVerifiedEditWatcher({
      peekContent: async () => {
        throw new Error("boom");
      },
      revisionOf,
    });
    expect(() => watcher.touch("v", "not-a-note", { userId: null, participantId: null })).not.toThrow();
    await expect(watcher.flush()).resolves.toBeUndefined();
  });

  it("the reviewer's Still accurate ends it and re-locks; the editor can neither confirm it away nor withdraw it", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const token = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "t")).token;
    await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });

    expect((await req(f.editor, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review" });
    const withdraw = await req(f.editor, "POST", `/notes/${docId}/lifecycle`, { action: "withdraw" });
    expect(withdraw.status).toBe(403);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review" });

    expect((await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    expect(await lifecycle(docId)).toBeUndefined();
    const v = await req(f.editor, "GET", `/notes/${docId}/verification`);
    expect(v.body.locked).toBe(true);
  });

  it("a review someone asked for is not ended by Still accurate", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const asked = await req(f.editor, "POST", `/notes/${docId}/lifecycle`, { action: "request_review" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" });
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: null });
  });
});
