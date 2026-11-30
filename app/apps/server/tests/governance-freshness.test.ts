import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { runSweepTick, sweepOrg, SWEEP_TICK_LOCK_KEY } from "../src/governance/sweep.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedShare, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Freshness governance (migration 035): policy storage + validation, the
 * set-based sweep and its clocks, the Needs review feed, review actions, the
 * interval tick's advisory lock, and how MCP reads treat stale notes.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}
const docWriter = createDocWriter(serverWithNoLiveDocs());
const app = createApp(testAppDeps({ docWriter }));

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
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

type Partial2 = {
  default?: unknown;
  folders?: unknown[];
  stale?: Record<string, unknown>;
  feedRecipients?: unknown[];
  aiStaleMode?: string;
};
function policy(p: Partial2 = {}) {
  return {
    default: p.default ?? { reviewIntervalDays: null, reviewer: { kind: "owner" } },
    folders: p.folders ?? [],
    stale: {
      afterNoEditDays: null,
      approvalDriftDays: null,
      reviewDueCounts: false,
      flagUnapprovedInManagedAfterDays: null,
      ...(p.stale ?? {}),
    },
    feedRecipients: p.feedRecipients ?? ["note_owner"],
    aiStaleMode: p.aiStaleMode ?? "normal",
  };
}

async function fixture(opts: { grant?: "edit" | "view" | null } = {}) {
  const owner = await signUp(`owner-${randomUUID()}@gov.test`);
  const admin = await signUp(`admin-${randomUUID()}@gov.test`);
  const member = await signUp(`member-${randomUUID()}@gov.test`);
  const org = await seedOrg("Governed", `gov-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  if (opts.grant !== null) await seedVaultGrant(org, opts.grant ?? "edit");
  const vault = await seedVault(org);
  return { owner, admin, member, org, vault };
}

async function setPolicy(user: TestUser, org: string, body: unknown) {
  const res = await req(user, "PUT", `/orgs/${org}/governance`, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

async function fresh(docId: string) {
  const { rows } = await pool.query("SELECT * FROM note_freshness WHERE doc_id = $1", [docId]);
  return rows[0] as { state: string; reasons: string[]; reviewer_kind: string | null } | undefined;
}

async function seedGroup(org: string, members: string[]) {
  const id = randomUUID();
  await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, $3, 'group')", [id, org, `g-${id}`]);
  for (const u of members) {
    await pool.query("INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ($1, $2, 'group', $3)", [
      id,
      org,
      u,
    ]);
  }
  return id;
}

async function backdate(docId: string, days: number) {
  await pool.query("UPDATE notes SET created_at = now() - make_interval(days => $2::int) WHERE id = $1", [
    docId,
    days,
  ]);
}

describe("freshness governance", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  // ── policy ────────────────────────────────────────────────────────────────

  it("policy routes are owner/admin only", async () => {
    const f = await fixture();
    const outsider = await signUp(`out-${randomUUID()}@gov.test`);
    expect((await req(null, "GET", `/orgs/${f.org}/governance`)).status).toBe(401);
    for (const u of [f.member, outsider]) {
      expect((await req(u, "GET", `/orgs/${f.org}/governance`)).status).toBe(403);
      expect((await req(u, "PUT", `/orgs/${f.org}/governance`, policy())).status).toBe(403);
      expect((await req(u, "POST", `/orgs/${f.org}/governance/sweep`)).status).toBe(403);
    }
    const unset = await req(f.admin, "GET", `/orgs/${f.org}/governance`);
    expect(unset.status).toBe(200);
    expect(unset.body.configured).toBe(false);
    expect((await req(f.admin, "POST", `/orgs/${f.org}/governance/sweep`)).status).toBe(200);
  });

  it("validates the policy and replaces it in full", async () => {
    const f = await fixture();
    const other = await fixture();
    const folder = await seedFolder(f.vault, null, "Ops", "Ops");
    const foreignFolder = await seedFolder(other.vault, null, "X", "X");
    const foreignGroup = await seedGroup(other.org, []);
    const bad: Array<[unknown, string?]> = [
      [{ ...policy(), stale: undefined }],
      [{ ...policy(), aiStaleMode: "loud" }],
      [policy({ default: { reviewIntervalDays: 0, reviewer: { kind: "owner" } } })],
      [policy({ default: { reviewIntervalDays: 1.5, reviewer: { kind: "owner" } } })],
      [policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "group" } } })],
      [policy({ stale: { afterNoEditDays: -1 } })],
      // Every days setting is a positive whole number (1 to 3650): 0, a minus, a fraction and a string are refused.
      [policy({ stale: { approvalDriftDays: 0 } })],
      [policy({ stale: { approvalDriftDays: -5 } })],
      [policy({ stale: { approvalDriftDays: "14" } })],
      [policy({ stale: { flagUnapprovedInManagedAfterDays: 0 } })],
      [policy({ stale: { flagUnapprovedInManagedAfterDays: 2.5 } })],
      [policy({ stale: { afterNoEditDays: 3651 } })],
      [policy({ stale: { reviewDueCounts: "yes" } })],
      [policy({ feedRecipients: ["everyone"] })],
      [policy({ feedRecipients: ["stewards"] }), "unsupported_recipient"],
      [policy({ folders: [{ folderId: foreignFolder, reviewIntervalDays: 5, reviewer: { kind: "owner" } }] }), "unknown_folder"],
      [
        policy({
          folders: [
            { folderId: folder, reviewIntervalDays: 5, reviewer: { kind: "owner" } },
            { folderId: folder, reviewIntervalDays: 6, reviewer: { kind: "owner" } },
          ],
        }),
      ],
      [policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "group", groupId: foreignGroup } } }), "unknown_group"],
      [null],
    ];
    for (const [body, code] of bad) {
      const res = await req(f.owner, "PUT", `/orgs/${f.org}/governance`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.code).toBe(code ?? "invalid_policy");
    }
    expect((await req(f.owner, "GET", `/orgs/${f.org}/governance`)).body.configured).toBe(false);

    const group = await seedGroup(f.org, [f.member.userId]);
    const p = policy({
      default: { reviewIntervalDays: 90, reviewer: { kind: "group", groupId: group } },
      folders: [{ folderId: folder, reviewIntervalDays: null, reviewer: { kind: "admins" } }],
      stale: { afterNoEditDays: 180, approvalDriftDays: 14, reviewDueCounts: true, flagUnapprovedInManagedAfterDays: 7 },
      feedRecipients: ["note_owner", "admins"],
      aiStaleMode: "approved_text_flag",
    });
    const put = await setPolicy(f.admin, f.org, p);
    expect(put.policy).toEqual({ ...p, types: [] });
    expect(put.updatedBy).toBe(f.admin.userId);
    const got = await req(f.owner, "GET", `/orgs/${f.org}/governance`);
    expect(got.body).toMatchObject({ configured: true, policy: p, updatedBy: f.admin.userId });

    // PUT replaces in full: the folder rule is gone.
    const replaced = await setPolicy(f.owner, f.org, policy());
    expect(replaced.policy.folders).toEqual([]);
    expect(replaced.updatedBy).toBe(f.owner.userId);
  });

  // ── sweep ─────────────────────────────────────────────────────────────────

  it("the closest folder rule wins; a null folder interval exempts its subtree", async () => {
    const f = await fixture();
    const a = await seedFolder(f.vault, null, "A", "A");
    const b = await seedFolder(f.vault, a, "B", "A/B");
    const c = await seedFolder(f.vault, b, "C", "A/B/C");
    const e = await seedFolder(f.vault, null, "E", "E");
    const inA = await seedNote(f.vault, a, "A/n.md", f.member.userId);
    const inC = await seedNote(f.vault, c, "A/B/C/n.md", f.member.userId);
    const atRoot = await seedNote(f.vault, null, "n.md", f.member.userId);
    const inE = await seedNote(f.vault, e, "E/n.md", f.member.userId);
    await setPolicy(
      f.owner,
      f.org,
      policy({
        default: { reviewIntervalDays: 30, reviewer: { kind: "owner" } },
        folders: [
          { folderId: a, reviewIntervalDays: 10, reviewer: { kind: "owner" } },
          { folderId: b, reviewIntervalDays: 100, reviewer: { kind: "admins" } },
          { folderId: e, reviewIntervalDays: null, reviewer: { kind: "owner" } },
        ],
        stale: { afterNoEditDays: 35 },
      }),
    );

    await sweepOrg(f.org, { now: inDays(15) });
    expect((await fresh(inA))?.state).toBe("overdue");
    expect(await fresh(inC)).toMatchObject({ state: "fresh", reviewer_kind: "admins" });
    expect((await fresh(atRoot))?.state).toBe("fresh");

    await sweepOrg(f.org, { now: inDays(40) });
    expect(await fresh(atRoot)).toMatchObject({ state: "stale", reasons: ["review_overdue", "no_edit"] });
    expect(await fresh(inC)).toMatchObject({ state: "stale", reasons: ["no_edit"] });
    // Exempt: no criterion applies, not even the org-level no-edit one.
    expect(await fresh(inE)).toMatchObject({ state: "fresh", reasons: [] });
  });

  it("review interval: due, then overdue, then stale when reviewDueCounts", async () => {
    const f = await fixture();
    const n = await seedNote(f.vault, null, "n.md", f.member.userId);
    await setPolicy(f.owner, f.org, policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "owner" } } }));
    await sweepOrg(f.org, { now: inDays(20) });
    expect((await fresh(n))?.state).toBe("fresh");
    await sweepOrg(f.org, { now: inDays(25) });
    expect(await fresh(n)).toMatchObject({ state: "due", reasons: ["review_due"] });
    await sweepOrg(f.org, { now: inDays(31) });
    expect(await fresh(n)).toMatchObject({ state: "overdue", reasons: ["review_overdue"] });

    await setPolicy(
      f.owner,
      f.org,
      policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "owner" } }, stale: { reviewDueCounts: true } }),
    );
    await sweepOrg(f.org, { now: inDays(31) });
    expect(await fresh(n)).toMatchObject({ state: "stale", reasons: ["review_overdue"] });
  });

  it("still_accurate restarts the review interval", async () => {
    const f = await fixture();
    const n = await seedNote(f.vault, null, "n.md", f.owner.userId);
    await backdate(n, 31);
    await setPolicy(f.owner, f.org, policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "owner" } } }));
    expect(await fresh(n)).toMatchObject({ state: "overdue", reasons: ["review_overdue"] });
    const ok = await req(f.owner, "POST", `/notes/${n}/review`, { action: "still_accurate" });
    expect(ok.status).toBe(201);
    expect((await fresh(n))?.state).toBe("fresh");
    // Due again a full interval after the review, not after creation.
    await sweepOrg(f.org, { now: inDays(20) });
    expect((await fresh(n))?.state).toBe("fresh");
    await sweepOrg(f.org, { now: inDays(31) });
    expect((await fresh(n))?.state).toBe("overdue");
  });

  it("no-edit staleness counts from the last edit", async () => {
    const f = await fixture();
    const n = await seedNote(f.vault, null, "n.md", f.member.userId);
    await setPolicy(f.owner, f.org, policy({ stale: { afterNoEditDays: 10 } }));
    await sweepOrg(f.org, { now: inDays(9) });
    expect((await fresh(n))?.state).toBe("fresh");
    await sweepOrg(f.org, { now: inDays(11) });
    expect(await fresh(n)).toMatchObject({ state: "stale", reasons: ["no_edit"] });
    await pool.query("UPDATE notes SET last_edited_at = now() + interval '5 days' WHERE id = $1", [n]);
    await sweepOrg(f.org, { now: inDays(11) });
    expect((await fresh(n))?.state).toBe("fresh");
  });

  it("unapproved in a managed folder; unmanaged and exempt notes are not flagged", async () => {
    const f = await fixture();
    const managed = await seedFolder(f.vault, null, "M", "M");
    const exempt = await seedFolder(f.vault, null, "X", "X");
    const inM = await seedNote(f.vault, managed, "M/n.md", f.member.userId);
    const inX = await seedNote(f.vault, exempt, "X/n.md", f.member.userId);
    const atRoot = await seedNote(f.vault, null, "n.md", f.member.userId);
    await setPolicy(
      f.owner,
      f.org,
      policy({
        folders: [
          { folderId: managed, reviewIntervalDays: 365, reviewer: { kind: "owner" } },
          { folderId: exempt, reviewIntervalDays: null, reviewer: { kind: "owner" } },
        ],
        stale: { flagUnapprovedInManagedAfterDays: 7 },
      }),
    );
    await sweepOrg(f.org, { now: inDays(6) });
    expect((await fresh(inM))?.state).toBe("fresh");
    await sweepOrg(f.org, { now: inDays(8) });
    expect(await fresh(inM)).toMatchObject({ state: "unapproved", reasons: ["unapproved"] });
    expect((await fresh(inX))?.state).toBe("fresh");
    expect((await fresh(atRoot))?.state).toBe("fresh");
  });

  it("approval drift: stale N days after the live text moved past the approval; approving resets it", async () => {
    const f = await fixture();
    const token = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "t")).token;
    const created = await call(token, "create_note", { vaultId: f.vault, relPath: "SOP.md", content: "A\n" });
    const doc = created.data.docId as string;
    await setPolicy(f.owner, f.org, policy({ stale: { approvalDriftDays: 3 } }));
    expect((await req(f.owner, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf("A\n") })).status).toBe(201);
    await sweepOrg(f.org, { now: inDays(100) });
    expect((await fresh(doc))?.state).toBe("fresh");

    expect((await call(token, "update_note", { docId: doc, content: "B\n" })).isError).toBe(false);
    await sweepOrg(f.org, { now: inDays(2) });
    expect((await fresh(doc))?.state).toBe("fresh");
    await sweepOrg(f.org, { now: inDays(4) });
    expect(await fresh(doc)).toMatchObject({ state: "stale", reasons: ["approval_drift"] });

    // Pruned history must not restart the clock: drop every captured version
    // and make the last edit recent, as 50 fresh edits would after pruning.
    await pool.query("DELETE FROM note_versions WHERE doc_id = $1", [doc]);
    await pool.query("UPDATE notes SET last_edited_at = $2 WHERE id = $1", [doc, inDays(4)]);
    await sweepOrg(f.org, { now: inDays(5) });
    expect(await fresh(doc)).toMatchObject({ state: "stale", reasons: ["approval_drift"] });

    // Approving the live text ends the drift (the route re-sweeps the note).
    await pool.query("UPDATE note_freshness SET state = 'stale' WHERE doc_id = $1", [doc]);
    expect((await req(f.owner, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf("B\n") })).status).toBe(201);
    expect(await fresh(doc)).toMatchObject({ state: "fresh", reasons: [] });
  });

  // ── review actions ────────────────────────────────────────────────────────

  it("approval and still_accurate reset the clocks; still_accurate needs edit and is recorded", async () => {
    const f = await fixture({ grant: null });
    const token = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "t")).token;
    const approvedDoc = (await call(token, "create_note", { vaultId: f.vault, relPath: "a.md", content: "A\n" })).data
      .docId as string;
    const confirmedDoc = await seedNote(f.vault, null, "b.md", f.owner.userId);
    await backdate(approvedDoc, 20);
    await backdate(confirmedDoc, 20);
    await seedShare(f.org, "file", confirmedDoc, f.member.userId, "view");
    await setPolicy(f.owner, f.org, policy({ stale: { afterNoEditDays: 10 } }));
    expect((await fresh(approvedDoc))?.state).toBe("stale");
    expect((await fresh(confirmedDoc))?.state).toBe("stale");

    expect((await req(f.owner, "POST", `/notes/${approvedDoc}/approvals`, { expectedRevision: revisionOf("A\n") })).status).toBe(201);
    expect((await fresh(approvedDoc))?.state).toBe("fresh");

    // A viewer cannot confirm; an outsider cannot even see the note.
    const viewer = await req(f.member, "POST", `/notes/${confirmedDoc}/review`, { action: "still_accurate" });
    expect(viewer.status).toBe(403);
    expect(viewer.body.code).toBe("no_write_access");
    const outsider = await signUp(`o-${randomUUID()}@gov.test`);
    expect((await req(outsider, "POST", `/notes/${confirmedDoc}/review`, { action: "still_accurate" })).status).toBe(403);
    expect((await req(f.owner, "POST", `/notes/${confirmedDoc}/review`, { action: "nope" })).status).toBe(400);
    expect((await fresh(confirmedDoc))?.state).toBe("stale");

    const ok = await req(f.owner, "POST", `/notes/${confirmedDoc}/review`, { action: "still_accurate" });
    expect(ok.status).toBe(201);
    expect(ok.body.freshness).toEqual({ state: "fresh", reasons: [] });
    const { rows } = await pool.query("SELECT action, user_id FROM note_reviews WHERE doc_id = $1", [confirmedDoc]);
    expect(rows).toEqual([{ action: "still_accurate", user_id: f.owner.userId }]);
    // The clock restarted at the review: stale again only 10 days later.
    await sweepOrg(f.org, { now: inDays(9) });
    expect((await fresh(confirmedDoc))?.state).toBe("fresh");
    await sweepOrg(f.org, { now: inDays(11) });
    expect((await fresh(confirmedDoc))?.state).toBe("stale");
  });

  // ── feed ──────────────────────────────────────────────────────────────────

  it("feed: recipients only, overdue first, with counts; snooze hides it for the snoozer only", async () => {
    const f = await fixture();
    const overdue = await seedNote(f.vault, null, "overdue.md", f.member.userId);
    const stale = await seedNote(f.vault, null, "stale.md", f.member.userId);
    const others = await seedNote(f.vault, null, "theirs.md", f.owner.userId);
    await setPolicy(
      f.owner,
      f.org,
      policy({ default: { reviewIntervalDays: 30, reviewer: { kind: "owner" } }, feedRecipients: ["note_owner", "admins"] }),
    );
    await sweepOrg(f.org, { now: inDays(31) });
    await pool.query("UPDATE note_freshness SET state = 'stale', reasons = '{no_edit}' WHERE doc_id = $1", [stale]);

    const mine = await req(f.member, "GET", `/orgs/${f.org}/needs-review`);
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((i: any) => i.docId)).toEqual([overdue, stale]);
    expect(mine.body.items[0]).toMatchObject({ state: "overdue", reasons: ["review_overdue"], title: "overdue.md" });
    expect(mine.body.counts).toEqual({ in_review: 0, overdue: 1, stale: 1, unapproved: 0, due: 0, total: 2 });
    // Admins are recipients of everything here.
    const adminFeed = await req(f.admin, "GET", `/orgs/${f.org}/needs-review`);
    expect(new Set(adminFeed.body.items.map((i: any) => i.docId))).toEqual(new Set([overdue, stale, others]));

    for (const days of [0, 91, 2.5, "7"]) {
      expect((await req(f.member, "POST", `/notes/${overdue}/review`, { action: "snooze", days })).status).toBe(400);
    }
    const snoozed = await req(f.member, "POST", `/notes/${overdue}/review`, { action: "snooze", days: 3 });
    expect(snoozed.status).toBe(201);
    expect(new Date(snoozed.body.snoozedUntil).getTime()).toBeGreaterThan(Date.now() + 2 * DAY);
    expect((await req(f.member, "GET", `/orgs/${f.org}/needs-review`)).body.items.map((i: any) => i.docId)).toEqual([
      stale,
    ]);
    // Per-user: the admin still sees it.
    const adminAfter = await req(f.admin, "GET", `/orgs/${f.org}/needs-review`);
    expect(adminAfter.body.items.map((i: any) => i.docId)).toContain(overdue);
    // An expired snooze no longer hides it.
    await pool.query("UPDATE note_reviews SET snoozed_until = now() - interval '1 minute' WHERE doc_id = $1", [overdue]);
    expect((await req(f.member, "GET", `/orgs/${f.org}/needs-review`)).body.items).toHaveLength(2);

    const outsider = await signUp(`o-${randomUUID()}@gov.test`);
    expect((await req(outsider, "GET", `/orgs/${f.org}/needs-review`)).status).toBe(403);
  });

  it("feed never shows a note the caller cannot read, even when they are a recipient", async () => {
    // Never-shared vault: admins keep no shortcut, authors keep their notes.
    const f = await fixture({ grant: null });
    const group = await seedGroup(f.org, [f.admin.userId, f.owner.userId]);
    const secret = await seedNote(f.vault, null, "secret.md", f.member.userId);
    const shared = await seedNote(f.vault, null, "shared.md", f.member.userId);
    await seedShare(f.org, "file", shared, f.admin.userId, "view");
    await setPolicy(
      f.owner,
      f.org,
      policy({
        default: { reviewIntervalDays: 10, reviewer: { kind: "group", groupId: group } },
        feedRecipients: ["note_owner", "admins"],
      }),
    );
    await sweepOrg(f.org, { now: inDays(20) });
    expect((await fresh(secret))?.state).toBe("overdue");

    const adminFeed = await req(f.admin, "GET", `/orgs/${f.org}/needs-review`);
    expect(adminFeed.body.items.map((i: any) => i.docId)).toEqual([shared]);
    expect(adminFeed.body.counts.total).toBe(1);
    expect(JSON.stringify(adminFeed.body)).not.toContain("secret");
    const ownerFeed = await req(f.owner, "GET", `/orgs/${f.org}/needs-review`);
    expect(ownerFeed.body.items).toEqual([]);
    expect(ownerFeed.body.counts.total).toBe(0);
    // The author reads both.
    const authorFeed = await req(f.member, "GET", `/orgs/${f.org}/needs-review`);
    expect(authorFeed.body.items.map((i: any) => i.docId).sort()).toEqual([secret, shared].sort());
  });

  // ── interval tick ─────────────────────────────────────────────────────────

  it("the tick's advisory lock lets only one runner sweep", async () => {
    const f = await fixture();
    const n = await seedNote(f.vault, null, "n.md", f.member.userId);
    await pool.query(
      "INSERT INTO governance_policies (org_id, stale_after_no_edit_days) VALUES ($1, 1)",
      [f.org],
    );
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [SWEEP_TICK_LOCK_KEY]);
      const skipped = await runSweepTick(pool, { now: inDays(5) });
      expect(skipped).toEqual({ ran: false, orgs: [] });
      expect(await fresh(n)).toBeUndefined();
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [SWEEP_TICK_LOCK_KEY]);
      holder.release();
    }
    const [a, b] = await Promise.all([runSweepTick(pool, { now: inDays(5) }), runSweepTick(pool, { now: inDays(5) })]);
    expect([a.ran, b.ran].filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect((await fresh(n))?.state).toBe("stale");
    // The lock is released afterwards.
    expect((await runSweepTick(pool, { now: inDays(5) })).ran).toBe(true);
  });

  // ── MCP ───────────────────────────────────────────────────────────────────

  describe("AI reads of stale notes", () => {
    async function mcpFixture(mode: string) {
      const f = await fixture();
      const token = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "t")).token;
      const doc = (await call(token, "create_note", { vaultId: f.vault, relPath: "Pricing.md", content: "pricing approved text\n" }))
        .data.docId as string;
      const freshDoc = (await call(token, "create_note", { vaultId: f.vault, relPath: "Other.md", content: "pricing other\n" }))
        .data.docId as string;
      await setPolicy(f.owner, f.org, policy({ stale: { approvalDriftDays: 1 }, aiStaleMode: mode }));
      await req(f.owner, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf("pricing approved text\n") });
      await call(token, "update_note", { docId: doc, content: "pricing draft text\n" });
      await sweepOrg(f.org, { now: inDays(2) });
      expect((await fresh(doc))?.state).toBe("stale");
      return { ...f, token, doc, freshDoc };
    }

    it("normal: live text plus a freshness label", async () => {
      const f = await mcpFixture("normal");
      const read = await call(f.token, "read_note", { docId: f.doc });
      expect(read.data.content).toBe("pricing draft text\n");
      expect(read.data.freshness).toEqual({ state: "stale", reasons: ["approval_drift"] });
      expect(read.data.servedText).toBe("live");
      const search = await call(f.token, "search_notes", { vaultId: f.vault, query: "pricing" });
      const hit = search.data.results?.find?.((h: any) => h.docId === f.doc) ?? search.data.find?.((h: any) => h.docId === f.doc);
      expect(hit?.freshness).toEqual({ state: "stale", reasons: ["approval_drift"] });
      const q = await call(f.token, "query_knowledge", { vaultId: f.vault, text: "pricing" });
      expect(q.isError, q.text).toBe(false);
      const item = q.data.items.find((i: any) => i.docId === f.doc);
      expect(item).toMatchObject({ freshness: { state: "stale" }, servedText: "live" });
    });

    it("approved_text_flag: the approved text is served for a stale note", async () => {
      const f = await mcpFixture("approved_text_flag");
      const read = await call(f.token, "read_note", { docId: f.doc });
      expect(read.data).toMatchObject({
        content: "pricing approved text\n",
        servedText: "approved",
        revision: revisionOf("pricing approved text\n"),
        liveRevision: revisionOf("pricing draft text\n"),
        freshness: { state: "stale", reasons: ["approval_drift"] },
      });
      // A write against the served approved revision is refused as stale.
      const write = await call(f.token, "update_note", { docId: f.doc, content: "x", expectedRevision: read.data.revision });
      expect(write.isError).toBe(true);
      const q = await call(f.token, "query_knowledge", { vaultId: f.vault, text: "pricing" });
      const item = q.data.items.find((i: any) => i.docId === f.doc);
      expect(item.servedText).toBe("approved");
      // The evidence names the revision it was taken from, not the live one.
      expect(item.sourceRevision).toBe(revisionOf("pricing approved text\n"));
      expect(item.liveRevision).toBe(revisionOf("pricing draft text\n"));
      expect(JSON.stringify(item.passages)).toContain("approved");
      expect(JSON.stringify(item.passages)).not.toContain("draft");
      expect((await call(f.token, "read_approved_note", { docId: f.doc })).data.content).toBe("pricing approved text\n");
      // A fresh note is served live.
      expect((await call(f.token, "read_note", { docId: f.freshDoc })).data.servedText).toBe("live");
    });

    it("hidden: stale notes leave search and query, and read_note refuses", async () => {
      const f = await mcpFixture("hidden");
      const read = await call(f.token, "read_note", { docId: f.doc });
      expect(read.isError).toBe(true);
      expect(read.text).toContain("stale_hidden");
      expect(read.data?.code).toBe("stale_hidden");
      const search = await call(f.token, "search_notes", { vaultId: f.vault, query: "pricing" });
      expect(JSON.stringify(search.data)).not.toContain(f.doc);
      expect(JSON.stringify(search.data)).toContain(f.freshDoc);
      const q = await call(f.token, "query_knowledge", { vaultId: f.vault, text: "pricing" });
      expect(q.data.items.map((i: any) => i.docId)).toEqual([f.freshDoc]);
      expect(q.data.count).toBe(1);
      const approved = await call(f.token, "read_approved_note", { docId: f.doc });
      expect(approved.isError).toBe(true);
      expect(approved.data?.code).toBe("stale_hidden");
      expect(approved.text).not.toContain("pricing approved text");
    });

    it("list_blocks follows the same policy: refused for a stale note under hidden and approved_text_flag", async () => {
      for (const [mode, code] of [
        ["hidden", "stale_hidden"],
        ["approved_text_flag", "stale_approved_only"],
      ] as const) {
        const f = await mcpFixture(mode);
        const blocks = await call(f.token, "list_blocks", { docId: f.doc });
        expect(blocks.isError, mode).toBe(true);
        expect(blocks.data?.code).toBe(code);
        expect(blocks.text).not.toContain("pricing draft text");
        expect((await call(f.token, "list_blocks", { docId: f.freshDoc })).isError).toBe(false);
      }
      const n = await mcpFixture("normal");
      expect((await call(n.token, "list_blocks", { docId: n.doc })).isError).toBe(false);
    });

    it("an ungoverned org's reads are unchanged", async () => {
      const f = await fixture();
      const token = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "t")).token;
      const doc = (await call(token, "create_note", { vaultId: f.vault, relPath: "n.md", content: "hello\n" })).data.docId;
      const read = await call(token, "read_note", { docId: doc });
      expect(read.data).not.toHaveProperty("freshness");
      expect(read.data).not.toHaveProperty("servedText");
    });
  });
});
