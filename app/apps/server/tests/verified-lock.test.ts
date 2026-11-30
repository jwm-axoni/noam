import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  editedBeforeVerified,
  isVerified,
  isVerifiedLocked,
  readVerifiedLock,
  maySignOffEdit,
  reviewerExcludingEditor,
  reviewerLabel,
  VERIFIED_LOCKED_MESSAGE,
  type VerifiedLockInput,
} from "../src/governance/verified-lock.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * The verified lock (migration 057, `governance/verified-lock.ts`): a verified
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

describe("verified lock: who signs off a change", () => {
  const u = (id: string) => ({ kind: "user" as const, id });
  it("never routes a change back to the person who made it", () => {
    // Named verifiers other than the editor.
    expect(reviewerExcludingEditor({ verifiers: [u("a"), u("b")], reviewerKind: "verifiers", ownerId: "o", editorId: "a" }))
      .toEqual({ verifiers: [u("b")], editorIsReviewer: false });
    // The editor was the only verifier: the admins.
    expect(reviewerExcludingEditor({ verifiers: [u("a")], reviewerKind: "verifiers", ownerId: "o", editorId: "a" }))
      .toEqual({ verifiers: [], editorIsReviewer: true });
    // The owner reviews, and the owner made the change: the admins.
    expect(reviewerExcludingEditor({ verifiers: [], reviewerKind: "owner", ownerId: "o", editorId: "o" }))
      .toEqual({ verifiers: [], editorIsReviewer: true });
    expect(reviewerExcludingEditor({ verifiers: [], reviewerKind: "owner", ownerId: "o", editorId: "x" }))
      .toEqual({ verifiers: [], editorIsReviewer: false });
    expect(reviewerLabel({ verifierNames: [], reviewerKind: "owner", groupName: null, ownerName: "Priya Nair", editorIsReviewer: true }))
      .toBe("the workspace admins");
  });

  it("an edit made before the latest verification was covered by it", () => {
    const at = new Date("2026-11-06T10:00:00Z");
    expect(editedBeforeVerified(new Date("2026-11-06T09:59:59Z"), at)).toBe(true);
    expect(editedBeforeVerified(at, at)).toBe(true);
    expect(editedBeforeVerified(new Date("2026-11-06T10:00:01Z"), at)).toBe(false);
    expect(editedBeforeVerified(at, null)).toBe(false);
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

  it("the editor cannot launder their change: re-asking keeps the origin and they still cannot withdraw it", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const token = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "t")).token;
    await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });
    expect(await lifecycle(docId)).toMatchObject({ origin: "edited_after_verified", set_by: f.editor.userId });

    const asked = await req(f.editor, "POST", `/notes/${docId}/lifecycle`, { action: "request_review", message: "please look" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified", set_by: f.editor.userId });
    const withdraw = await req(f.editor, "POST", `/notes/${docId}/lifecycle`, { action: "withdraw" });
    expect(withdraw.status).toBe(403);
    expect(withdraw.body.code).toBe("self_sign_off");
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified" });
    expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.locked).toBe(false);
  });

  it("the owner who edits their own page cannot sign it off; a workspace admin can, and the UI names the admins", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f); // the author owns it and the rule routes to the owner
    const before = await req(f.author, "GET", `/notes/${docId}/verification`);
    expect(before.body.reviewer).toBe("the workspace admins");
    expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.reviewer).toBe("Priya Nair");

    const token = (await createMcpToken({ userId: f.author.userId, organizationId: f.org }, "t")).token;
    await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });
    expect(await lifecycle(docId)).toMatchObject({ origin: "edited_after_verified", set_by: f.author.userId });
    expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.reviewer).toBe("the workspace admins");
    expect(await maySignOffEdit(f.author.userId, docId, false)).toBe(false);

    expect((await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review" });
    expect((await req(f.author, "POST", `/notes/${docId}/lifecycle`, { action: "withdraw" })).status).toBe(403);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review" });

    // The workspace owner is the exception.
    expect((await req(f.owner, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    expect(await lifecycle(docId)).toBeUndefined();
  });

  it("under approval steps a named verifier cannot approve their own change, and Still accurate does not end it", async () => {
    const f = await fixture();
    const docId = await seedNote(f.vault, f.hr, "HR/Leave.md", f.author.userId);
    await writeBody(docId, TEXT);
    const rule = await req(f.owner, "PUT", `/notes/${docId}/verification`, {
      rule: { mode: "approval", reviewIntervalDays: 365, verifiers: [{ kind: "user", id: f.author.userId }, { kind: "user", id: f.editor.userId }] },
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(200);
    expect((await req(f.author, "POST", `/notes/${docId}/approvals`, { expectedRevision: revisionOf(TEXT) })).status).toBe(201);
    expect((await req(f.author, "GET", `/notes/${docId}/verification`)).body.locked).toBe(true);

    const token = (await createMcpToken({ userId: f.author.userId, organizationId: f.org }, "t")).token;
    const w = await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });
    expect(w.isError, w.text).toBe(false);
    const changed = (await docWriter.peekContent(f.vault, docId))!;
    expect((await req(f.editor, "GET", `/notes/${docId}/verification`)).body.reviewer).toBe("Dana Ruiz");

    const self = await req(f.author, "POST", `/notes/${docId}/approvals`, { expectedRevision: revisionOf(changed) });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe("self_sign_off");
    // The other verifier's Still accurate is not an approval of the new text.
    expect((await req(f.editor, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified" });
    expect((await req(f.editor, "POST", `/notes/${docId}/approvals`, { expectedRevision: revisionOf(changed) })).status).toBe(201);
    expect(await lifecycle(docId)).toBeUndefined();
  });

  it("a deleted reviewer group signs nothing off", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const g = await seedGroup(f.org, "Stewards");
    await seedGroupMember(g, f.editor.userId);
    await pool.query("UPDATE note_freshness SET reviewer_kind = 'group', reviewer_group_id = $2, verifiers = '[]' WHERE doc_id = $1", [docId, g]);
    expect(await maySignOffEdit(f.editor.userId, docId, false)).toBe(true);
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [g]);
    expect(await maySignOffEdit(f.editor.userId, docId, false)).toBe(false);
  });

  it("an edit that landed before the latest verification does not send the page back", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const sent: string[] = [];
    const watcher = createVerifiedEditWatcher({
      peekContent: docWriter.peekContent,
      revisionOf,
      delayMs: 10_000,
      now: () => Date.now() - 60_000, // the edit is a minute older than the Still accurate
      onSentBack: (d) => sent.push(d),
    });
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    await watcher.flush();
    expect(sent).toEqual([]);
    expect(await lifecycle(docId)).toBeUndefined();
    watcher.stop();
  });

  it("an ungoverned vault skips the lock query, and remembers that for a while", async () => {
    const org = await seedOrg("Plain", `plain-${randomUUID()}`);
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "a.md", null);
    const spy = vi.spyOn(pool, "query");
    const watcher = createVerifiedEditWatcher({ peekContent: docWriter.peekContent, revisionOf, delayMs: 10_000 });
    for (let i = 0; i < 3; i++) {
      watcher.touch(vault, docId, { userId: null, participantId: null });
      await watcher.flush();
    }
    const sqls = spy.mock.calls.map((c) => String(c[0]));
    spy.mockRestore();
    watcher.stop();
    expect(sqls.filter((q) => q.includes("WITH RECURSIVE chain"))).toHaveLength(0);
    expect(sqls.filter((q) => q.includes("governance_policies"))).toHaveLength(1);
  });

  it("an edit by the person it routes to reaches the admins' Needs review, and they get no Approve", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f); // the author owns it; the rule routes to the owner
    const token = (await createMcpToken({ userId: f.author.userId, organizationId: f.org }, "t")).token;
    await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });

    const admins = await req(f.owner, "GET", `/orgs/${f.org}/needs-review`);
    expect(admins.body.items.map((i: any) => i.docId)).toContain(docId);
    const own = await req(f.author, "GET", `/orgs/${f.org}/needs-review`);
    const item = own.body.items.find((i: any) => i.docId === docId);
    expect(item?.canApprove ?? false).toBe(false);
    // Someone who is neither the editor nor an admin still does not get it.
    expect((await req(f.editor, "GET", `/orgs/${f.org}/needs-review`)).body.items.map((i: any) => i.docId)).not.toContain(docId);
  });

  it("a named verifier who changed the page is offered no Approve for it", async () => {
    const f = await fixture();
    const docId = await seedNote(f.vault, f.hr, "HR/Leave.md", f.author.userId);
    await writeBody(docId, TEXT);
    await req(f.owner, "PUT", `/notes/${docId}/verification`, {
      rule: { mode: "approval", reviewIntervalDays: 365, verifiers: [{ kind: "user", id: f.author.userId }] },
    });
    expect((await req(f.author, "POST", `/notes/${docId}/approvals`, { expectedRevision: revisionOf(TEXT) })).status).toBe(201);
    const token = (await createMcpToken({ userId: f.author.userId, organizationId: f.org }, "t")).token;
    await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });
    expect((await req(f.author, "GET", `/notes/${docId}/verification`)).body.canApprove).toBe(false);
    expect((await req(f.author, "GET", `/notes/${docId}/approval`)).body.canApprove).toBe(false);
    // The sole verifier was the editor: the admins get it, and may approve.
    const admins = await req(f.owner, "GET", `/orgs/${f.org}/needs-review`);
    expect(admins.body.items.find((i: any) => i.docId === docId)?.canApprove).toBe(true);
  });

  it("the editor's own Still accurate, pressed before the check runs, does not keep their change Verified", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const sent: string[] = [];
    const watcher = createVerifiedEditWatcher({ peekContent: docWriter.peekContent, revisionOf, delayMs: 10_000, onSentBack: (d) => sent.push(d) });
    await writeBody(docId, "Typed on the socket.\n");
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    await new Promise((r) => setTimeout(r, 20));
    expect((await req(f.editor, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    await watcher.flush();
    expect(sent).toEqual([docId]);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified", set_by: f.editor.userId });
    watcher.stop();
  });

  it("the reviewer's Still accurate, pressed after the edit, does cover it", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const sent: string[] = [];
    const watcher = createVerifiedEditWatcher({ peekContent: docWriter.peekContent, revisionOf, delayMs: 10_000, onSentBack: (d) => sent.push(d) });
    await writeBody(docId, "Typed on the socket.\n");
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    await new Promise((r) => setTimeout(r, 20));
    expect((await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    await watcher.flush();
    expect(sent).toEqual([]);
    expect(await lifecycle(docId)).toBeUndefined();
    watcher.stop();
  });

  it("an edit that lands between a Still accurate's read and its lock keeps the page in review", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const token = (await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "t")).token;
    await call(token, "append_note", { docId, text: "Bring your ID.\n", editVerified: true });
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified" });
    // The reviewer's read sees the text so far; a further edit lands before the lock.
    let landing: (() => Promise<void>) | null = () => writeBody(docId, "Typed after the read.\n");
    const racing = {
      ...docWriter,
      peekContent: async (vaultId: string, id: string, db?: Parameters<typeof docWriter.peekContent>[2]) => {
        const text = await docWriter.peekContent(vaultId, id, db);
        const edit = landing;
        landing = null;
        if (edit) await edit();
        return text;
      },
    };
    const racingApp = createApp(testAppDeps({ docWriter: racing }));
    const res = await racingApp.fetch(
      new Request(`http://local/api/notes/${docId}/review`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${f.author.token}` },
        body: JSON.stringify({ action: "still_accurate" }),
      }),
    );
    expect(res.status).toBe(201);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified" });
    // With no edit in between, the same confirmation ends it.
    expect((await req(f.author, "POST", `/notes/${docId}/review`, { action: "still_accurate" })).status).toBe(201);
    expect(await lifecycle(docId)).toBeUndefined();
  });

  it("an edit stamped before the latest Still accurate but not the text it confirmed still sends the page back", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const sent: string[] = [];
    const watcher = createVerifiedEditWatcher({
      peekContent: docWriter.peekContent,
      revisionOf,
      delayMs: 10_000,
      now: () => Date.now() - 60_000, // the edit is "older" than the Still accurate, whose read missed it
      onSentBack: (d) => sent.push(d),
    });
    await writeBody(docId, "Typed on the socket.\n");
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    await watcher.flush();
    expect(sent).toEqual([docId]);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified", set_by: f.editor.userId });
    watcher.stop();
  });

  it("close() on shutdown runs a send-back still inside the throttle window, then takes no more edits", async () => {
    const f = await fixture();
    const docId = await verifiedPage(f);
    const other = await verifiedPage(f, f.hr, "HR/Other.md");
    const sent: string[] = [];
    const watcher = createVerifiedEditWatcher({ peekContent: docWriter.peekContent, revisionOf, delayMs: 60_000, onSentBack: (d) => sent.push(d) });
    await writeBody(docId, "Typed just before SIGTERM.\n");
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    await watcher.close();
    expect(sent).toEqual([docId]);
    expect(await lifecycle(docId)).toMatchObject({ state: "in_review", origin: "edited_after_verified" });
    await writeBody(other, "Typed after close.\n");
    watcher.touch(f.vault, other, { userId: f.editor.userId, participantId: null });
    await watcher.flush();
    expect(sent).toEqual([docId]);
  });

  it("close() gives up after its timeout instead of hanging shutdown", async () => {
    let release!: () => void;
    const stuck = new Promise<null>((resolve) => (release = () => resolve(null)));
    const f = await fixture();
    const docId = await verifiedPage(f);
    const watcher = createVerifiedEditWatcher({ peekContent: () => stuck, revisionOf, delayMs: 60_000 });
    watcher.touch(f.vault, docId, { userId: f.editor.userId, participantId: null });
    const started = Date.now();
    await watcher.close(50);
    expect(Date.now() - started).toBeLessThan(2_000);
    release();
    await watcher.flush(); // let the check finish before the next test resets the database
  });

  it("migration 057 runs again cleanly (dev databases that ran it as 055)", async () => {
    const sql = readFileSync(new URL("../migrations/057_verified_lock.sql", import.meta.url), "utf8");
    await expect(pool.query(sql)).resolves.toBeDefined();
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
