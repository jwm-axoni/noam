import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { sweepOrg } from "../src/governance/sweep.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedLock, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Verification rules (migration 043): per note type and per page, named
 * verifiers, the in_review / obsolete lifecycle, and how they reach the sweep,
 * the Needs review feed, approvals and AI reads.
 */

const docWriter = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);
const app = createApp(testAppDeps({ docWriter }));
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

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
  return { isError: (body.result?.isError ?? false) as boolean, data: body.result?.structuredContent as any };
}

async function body(docId: string, text: string) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

function policy(extra: Record<string, unknown> = {}) {
  return {
    default: { reviewIntervalDays: null, reviewer: { kind: "owner" } },
    folders: [],
    stale: { afterNoEditDays: null, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
    feedRecipients: ["note_owner"],
    aiStaleMode: "normal",
    ...extra,
  };
}

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@ver.test`);
  const admin = await signUp(`admin-${randomUUID()}@ver.test`);
  const author = await signUp(`author-${randomUUID()}@ver.test`);
  const verifier = await signUp(`verifier-${randomUUID()}@ver.test`);
  const other = await signUp(`other-${randomUUID()}@ver.test`);
  const org = await seedOrg("Verified", `ver-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  for (const u of [author, verifier, other]) await seedMember(org, u.userId, "member");
  await seedVaultGrant(org, "edit"); // a Shared vault
  const vault = await seedVault(org);
  const hr = await seedFolder(vault, null, "HR", "HR");
  return { owner, admin, author, verifier, other, org, vault, hr };
}

async function group(org: string, members: string[]) {
  const id = randomUUID();
  await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, $3, 'group')", [id, org, `g-${id}`]);
  for (const u of members) {
    await pool.query("INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ($1, $2, 'group', $3)", [id, org, u]);
  }
  return id;
}

async function setPolicy(user: TestUser, org: string, p: unknown) {
  const res = await req(user, "PUT", `/orgs/${org}/governance`, p);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

async function fresh(docId: string) {
  const { rows } = await pool.query("SELECT * FROM note_freshness WHERE doc_id = $1", [docId]);
  return rows[0] as any;
}

const POLICY_DOC = "---\ntype: Policy\n---\n# Travel\nBook two weeks ahead.\n";

describe("verification rules", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  it("stores type rules on the policy; a PUT without types keeps them", async () => {
    const f = await fixture();
    const g = await group(f.org, [f.verifier.userId]);
    const types = [
      { type: " Policy ", mode: "approval", reviewIntervalDays: 365, verifiers: [{ kind: "group", id: g }] },
      { type: "runbook", mode: "recurring", reviewIntervalDays: 90, verifiers: [] },
      { type: "meeting", mode: "off", reviewIntervalDays: null, verifiers: [] },
    ];
    const put = await setPolicy(f.admin, f.org, policy({ types }));
    expect(put.policy.types).toEqual([
      { type: "meeting", mode: "off", reviewIntervalDays: null, verifiers: [] },
      { type: "policy", mode: "approval", reviewIntervalDays: 365, verifiers: [{ kind: "group", id: g }] },
      { type: "runbook", mode: "recurring", reviewIntervalDays: 90, verifiers: [] },
    ]);
    const kept = await setPolicy(f.admin, f.org, policy());
    expect(kept.policy.types).toHaveLength(3);

    const bad = [
      [{ type: "x", mode: "recurring", reviewIntervalDays: null }],
      [{ type: "x", mode: "off", reviewIntervalDays: 5 }],
      [{ type: "x", mode: "sometimes" }],
      [{ type: "", mode: "approval" }],
      [{ type: "a", mode: "approval" }, { type: "A", mode: "approval" }],
      [{ type: "x", mode: "approval", verifiers: [{ kind: "user", id: "nobody" }] }],
      [{ type: "x", mode: "approval", verifiers: [{ kind: "group", id: "nogroup" }] }],
    ];
    for (const t of bad) {
      expect((await req(f.admin, "PUT", `/orgs/${f.org}/governance`, policy({ types: t }))).status).toBe(400);
    }
    expect((await setPolicy(f.admin, f.org, policy({ types: [] }))).policy.types).toEqual([]);
  });

  it("precedence: page rule > type rule > folder rule > vault default", async () => {
    const f = await fixture();
    const typed = await seedNote(f.vault, f.hr, "HR/travel.md", f.author.userId);
    await body(typed, POLICY_DOC);
    const plain = await seedNote(f.vault, f.hr, "HR/plain.md", f.author.userId);
    await body(plain, "# Plain\n");
    const root = await seedNote(f.vault, null, "root.md", f.author.userId);
    await body(root, "# Root\n");
    await setPolicy(
      f.admin,
      f.org,
      policy({
        default: { reviewIntervalDays: 180, reviewer: { kind: "owner" } },
        folders: [{ folderId: f.hr, reviewIntervalDays: 60, reviewer: { kind: "admins" } }],
        types: [{ type: "policy", mode: "recurring", reviewIntervalDays: 10, verifiers: [{ kind: "user", id: f.verifier.userId }] }],
      }),
    );
    expect(await fresh(typed)).toMatchObject({ rule_source: "type", mode: "recurring", review_interval_days: 10, reviewer_kind: "verifiers" });
    expect(await fresh(plain)).toMatchObject({ rule_source: "folder", mode: "recurring", review_interval_days: 60, reviewer_kind: "admins" });
    expect(await fresh(root)).toMatchObject({ rule_source: "vault", review_interval_days: 180, reviewer_kind: "owner" });

    await sweepOrg(f.org, { now: inDays(11) });
    expect((await fresh(typed)).state).toBe("overdue");
    expect((await fresh(plain)).state).toBe("fresh");

    // The author sets a stricter page rule: it wins over the type.
    const set = await req(f.author, "PUT", `/notes/${typed}/verification`, {
      rule: { mode: "recurring", reviewIntervalDays: 5, verifiers: [] },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.effective).toMatchObject({ source: "page", mode: "recurring", reviewIntervalDays: 5 });
    expect(set.body.typeRule).toMatchObject({ type: "policy", reviewIntervalDays: 10 });
    // Back to the type default.
    const reset = await req(f.author, "PUT", `/notes/${typed}/verification`, { rule: null });
    expect(reset.body.effective.source).toBe("type");
    expect(reset.body.pageRule).toBeNull();
  });

  it("the view names a folder's group reviewer, and null once the group is gone", async () => {
    const f = await fixture();
    const g = await group(f.org, [f.verifier.userId]);
    const doc = await seedNote(f.vault, f.hr, "HR/plain.md", f.author.userId);
    await body(doc, "# Plain\n");
    await setPolicy(
      f.admin,
      f.org,
      policy({ folders: [{ folderId: f.hr, reviewIntervalDays: 60, reviewer: { kind: "group", groupId: g } }] }),
    );
    const view = await req(f.author, "GET", `/notes/${doc}/verification`);
    expect(view.body.effective.reviewer).toEqual({ kind: "group", groupId: g, name: `g-${g}` });
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [g]);
    const gone = await req(f.author, "GET", `/notes/${doc}/verification`);
    expect(gone.body.effective.reviewer).toEqual({ kind: "group", groupId: g, name: null });
  });

  it("who may set a page rule, and only admins turn it off", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "doc.md", f.author.userId);
    await body(doc, "# Doc\n");
    const rule = { mode: "recurring", reviewIntervalDays: 30, verifiers: [] };
    expect((await req(f.author, "PUT", `/notes/${doc}/verification`, { rule })).body.code).toBe("governance_off");
    await setPolicy(f.admin, f.org, policy());
    expect((await req(f.other, "PUT", `/notes/${doc}/verification`, { rule })).status).toBe(403);
    expect((await req(f.author, "PUT", `/notes/${doc}/verification`, { rule: { mode: "off" } })).status).toBe(403);
    expect((await req(f.author, "PUT", `/notes/${doc}/verification`, { rule: { mode: "recurring" } })).status).toBe(400);
    expect(
      (await req(f.admin, "PUT", `/notes/${doc}/verification`, { rule: { ...rule, verifiers: [{ kind: "user", id: "ghost" }] } }))
        .body.code,
    ).toBe("unknown_verifier");
    expect((await req(f.author, "PUT", `/notes/${doc}/verification`, { rule })).status).toBe(200);
    const off = await req(f.admin, "PUT", `/notes/${doc}/verification`, { rule: { mode: "off" } });
    expect(off.status).toBe(200);
    expect(off.body.effective).toMatchObject({ source: "page", mode: "off", state: "fresh" });
    // A reader sees the rule and what they may do.
    const view = await req(f.other, "GET", `/notes/${doc}/verification`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ governed: true, canEditRule: false, canTurnOff: false, canApprove: false, canRetire: false });
    const outsider = await signUp(`out-${randomUUID()}@ver.test`);
    expect((await req(outsider, "GET", `/notes/${doc}/verification`)).status).toBe(403);
  });

  it("an author can only make a page stricter; a page rule with no verifiers inherits them", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "travel.md", f.author.userId);
    await body(doc, POLICY_DOC);
    await setPolicy(
      f.admin,
      f.org,
      policy({ types: [{ type: "policy", mode: "approval", reviewIntervalDays: 10, verifiers: [{ kind: "user", id: f.verifier.userId }] }] }),
    );
    const put = (user: TestUser, rule: unknown) => req(user, "PUT", `/notes/${doc}/verification`, { rule });
    expect((await put(f.author, { mode: "recurring", reviewIntervalDays: 5 })).status).toBe(403);
    expect((await put(f.author, { mode: "approval", reviewIntervalDays: 20 })).status).toBe(403);
    expect((await put(f.author, { mode: "approval", reviewIntervalDays: null })).status).toBe(403);
    expect(
      (await put(f.author, { mode: "approval", reviewIntervalDays: 5, verifiers: [{ kind: "user", id: f.author.userId }] })).status,
    ).toBe(403);
    const ok = await put(f.author, { mode: "approval", reviewIntervalDays: 5 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.effective).toMatchObject({ source: "page", reviewIntervalDays: 5 });
    expect(ok.body.effective.verifiers.map((v: any) => v.id)).toEqual([f.verifier.userId]);
    expect(await fresh(doc)).toMatchObject({ reviewer_kind: "verifiers" });
    // The author is not a verifier and still cannot approve.
    expect((await req(f.author, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf(POLICY_DOC) })).status).toBe(403);
    // An admin may loosen it and name anyone.
    expect((await put(f.admin, { mode: "recurring", reviewIntervalDays: 400, verifiers: [{ kind: "user", id: f.other.userId }] })).status).toBe(200);
    expect(await fresh(doc)).toMatchObject({ rule_source: "page", mode: "recurring", review_interval_days: 400 });
  });

  it("named verifiers get the feed item, may confirm and approve; others may not", async () => {
    const f = await fixture();
    const g = await group(f.org, [f.verifier.userId]);
    const doc = await seedNote(f.vault, null, "travel.md", f.author.userId);
    await body(doc, POLICY_DOC);
    await setPolicy(
      f.admin,
      f.org,
      policy({ types: [{ type: "policy", mode: "recurring", reviewIntervalDays: 5, verifiers: [{ kind: "group", id: g }] }] }),
    );
    await sweepOrg(f.org, { now: inDays(6) });
    const feed = await req(f.verifier, "GET", `/orgs/${f.org}/needs-review`);
    expect(feed.body.items.map((i: any) => i.docId)).toEqual([doc]);
    expect(feed.body.items[0]).toMatchObject({ ruleSource: "type", mode: "recurring", state: "overdue" });
    expect((await req(f.other, "GET", `/orgs/${f.org}/needs-review`)).body.items).toEqual([]);

    const view = await req(f.verifier, "GET", `/notes/${doc}/verification`);
    expect(view.body).toMatchObject({ canVerify: true, canApprove: true, canRetire: true, canEditRule: false });
    expect(view.body.effective.verifiers[0]).toMatchObject({ kind: "group", id: g, detail: "1 person" });

    // Both are capped at view here; the verifier may still confirm.
    for (const u of [f.verifier, f.other]) await seedLock(f.org, "file", doc, { type: "user", id: u.userId });
    expect((await req(f.other, "POST", `/notes/${doc}/review`, { action: "still_accurate" })).status).toBe(403);
    expect((await req(f.verifier, "POST", `/notes/${doc}/review`, { action: "still_accurate" })).status).toBe(201);
    expect((await fresh(doc)).state).toBe("fresh");

    const rev = revisionOf(POLICY_DOC);
    expect((await req(f.other, "POST", `/notes/${doc}/approvals`, { expectedRevision: rev })).status).toBe(403);
    expect((await req(f.verifier, "POST", `/notes/${doc}/approvals`, { expectedRevision: rev })).status).toBe(201);
    expect((await req(f.verifier, "GET", `/notes/${doc}/approval`)).body.canApprove).toBe(true);
  });

  it("approval mode: never-approved flag, request review, approval ends it", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "travel.md", f.author.userId);
    await body(doc, POLICY_DOC);
    await setPolicy(
      f.admin,
      f.org,
      policy({
        stale: { afterNoEditDays: null, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: 1 },
        types: [{ type: "policy", mode: "approval", reviewIntervalDays: null, verifiers: [{ kind: "user", id: f.verifier.userId }] }],
      }),
    );
    // The flag takes at least a day (days settings are positive whole numbers), so look two days on.
    await sweepOrg(f.org, { now: inDays(2) });
    expect((await fresh(doc)).state).toBe("unapproved");

    await seedLock(f.org, "file", doc, { type: "user", id: f.other.userId }); // view only
    expect((await req(f.other, "POST", `/notes/${doc}/lifecycle`, { action: "request_review" })).status).toBe(403);
    expect((await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "bogus" })).status).toBe(400);
    const asked = await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "request_review", message: "New hotel rule" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.lifecycle).toMatchObject({ state: "in_review", revision: revisionOf(POLICY_DOC), message: "New hotel rule" });
    expect(asked.body.effective.state).toBe("in_review");
    const feed = await req(f.verifier, "GET", `/orgs/${f.org}/needs-review`);
    expect(feed.body.items[0]).toMatchObject({ docId: doc, state: "in_review" });
    expect(feed.body.counts.in_review).toBe(1);
    // The Inbox's "To approve" row: who asked, what they said, and that this reader may approve.
    expect(feed.body.items[0].canApprove).toBe(true);
    expect(feed.body.items[0].request).toMatchObject({ message: "New hotel rule" });
    expect(typeof feed.body.items[0].request.by).toBe("string");
    expect(Number.isNaN(Date.parse(feed.body.items[0].request.at))).toBe(false);

    expect((await req(f.verifier, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf(POLICY_DOC) })).status).toBe(201);
    const after = await req(f.author, "GET", `/notes/${doc}/verification`);
    expect(after.body.lifecycle).toBeNull();
    expect(after.body.effective.state).toBe("fresh");

    // Withdraw: the requester, a verifier or an admin.
    await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "request_review" });
    expect((await req(f.other, "POST", `/notes/${doc}/lifecycle`, { action: "withdraw" })).status).toBe(403);
    expect((await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "withdraw" })).status).toBe(200);
    expect((await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "withdraw" })).status).toBe(409);
  });

  it("obsolete: exempt from review, out of AI search, flagged on read, restorable", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "old.md", f.author.userId);
    await body(doc, "# Old pricing\npricing from 2019\n");
    await setPolicy(f.admin, f.org, policy({ default: { reviewIntervalDays: 5, reviewer: { kind: "owner" } } }));
    await sweepOrg(f.org, { now: inDays(6) });
    expect((await fresh(doc)).state).toBe("overdue");

    expect((await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "obsolete" })).status).toBe(403);
    const retired = await req(f.admin, "POST", `/notes/${doc}/lifecycle`, { action: "obsolete" });
    expect(retired.status).toBe(200);
    expect(retired.body.lifecycle.state).toBe("obsolete");
    expect((await fresh(doc))).toMatchObject({ state: "fresh", lifecycle: "obsolete", reasons: [] });
    expect((await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "request_review" })).body.code).toBe("note_obsolete");

    const token = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "t")).token;
    const search = await call(token, "search_notes", { vaultId: f.vault, query: "pricing" });
    expect(JSON.stringify(search.data)).not.toContain(doc);
    const read = await call(token, "read_note", { docId: doc });
    expect(read.isError).toBe(false);
    expect(read.data.freshness).toMatchObject({ lifecycle: "obsolete" });

    expect((await req(f.admin, "POST", `/notes/${doc}/lifecycle`, { action: "restore" })).status).toBe(200);
    const back = await call(token, "search_notes", { vaultId: f.vault, query: "pricing" });
    expect(JSON.stringify(back.data)).toContain(doc);
  });

  it("a named verifier who retires a note can restore it", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "old2.md", f.author.userId);
    await body(doc, "# Old\n");
    await setPolicy(f.admin, f.org, policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "owner" } } }));
    const set = await req(f.admin, "PUT", `/notes/${doc}/verification`, {
      rule: { mode: "recurring", reviewIntervalDays: 30, verifiers: [{ kind: "user", id: f.verifier.userId }] },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const retired = await req(f.verifier, "POST", `/notes/${doc}/lifecycle`, { action: "obsolete" });
    expect(retired.status, JSON.stringify(retired.body)).toBe(200);
    expect(retired.body.canRetire).toBe(true);
    const back = await req(f.verifier, "POST", `/notes/${doc}/lifecycle`, { action: "restore" });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.lifecycle).toBeNull();
  });

  it("an author can neither clear nor loosen a page rule an admin set", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "locked.md", f.author.userId);
    await body(doc, "# Locked\n");
    await setPolicy(f.admin, f.org, policy());
    const v = [{ kind: "user", id: f.verifier.userId }];
    expect(
      (await req(f.admin, "PUT", `/notes/${doc}/verification`, { rule: { mode: "approval", reviewIntervalDays: 7, verifiers: v } }))
        .status,
    ).toBe(200);
    expect((await req(f.author, "PUT", `/notes/${doc}/verification`, { rule: null })).status).toBe(403);
    expect(
      (await req(f.author, "PUT", `/notes/${doc}/verification`, { rule: { mode: "recurring", reviewIntervalDays: 3650, verifiers: [] } }))
        .status,
    ).toBe(403);
    expect(
      (await req(f.author, "PUT", `/notes/${doc}/verification`, { rule: { mode: "approval", reviewIntervalDays: 30, verifiers: [] } }))
        .status,
    ).toBe(403);
    // Tightening is allowed, and the admin's verifiers and lock stay.
    const tighter = await req(f.author, "PUT", `/notes/${doc}/verification`, {
      rule: { mode: "approval", reviewIntervalDays: 3, verifiers: [] },
    });
    expect(tighter.status, JSON.stringify(tighter.body)).toBe(200);
    expect(tighter.body.pageRule).toMatchObject({ mode: "approval", reviewIntervalDays: 3, verifiers: v });
    expect((await req(f.author, "PUT", `/notes/${doc}/verification`, { rule: null })).status).toBe(403);
    // The admin can still clear it.
    expect((await req(f.admin, "PUT", `/notes/${doc}/verification`, { rule: null })).status).toBe(200);
  });

  it("a stale note stays stale (and hidden from AI) while a review is pending", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "aged.md", f.author.userId);
    await body(doc, "# Aged\nquarterly pricing sheet\n");
    const p = policy({
      stale: { afterNoEditDays: 1, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
      aiStaleMode: "hidden",
    });
    await setPolicy(f.admin, f.org, p);
    await sweepOrg(f.org, { now: inDays(3) });
    expect((await fresh(doc)).state).toBe("stale");
    expect((await req(f.author, "POST", `/notes/${doc}/lifecycle`, { action: "request_review" })).status).toBe(200);
    await sweepOrg(f.org, { now: inDays(3) });
    const v = await fresh(doc);
    expect(v.state).toBe("stale");
    expect(v.reasons).toContain("in_review");
    // Stale outranks in review, so the feed says a request stands by the request itself.
    const feed = await req(f.author, "GET", `/orgs/${f.org}/needs-review`);
    const row = feed.body.items.find((i: { docId: string }) => i.docId === doc);
    expect(row).toMatchObject({ state: "stale", canApprove: false });
    expect(row.request).toMatchObject({ message: null });
    expect(typeof row.request.by).toBe("string");
    const token = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "t")).token;
    const search = await call(token, "search_notes", { vaultId: f.vault, query: "pricing" });
    expect(JSON.stringify(search.data)).not.toContain(doc);
  });
});
