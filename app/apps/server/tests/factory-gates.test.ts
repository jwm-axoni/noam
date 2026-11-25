import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { createDocWriter, revisionOf, type DocWriter } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { createSyncServer, type SyncContext } from "../src/sync/hocuspocus.js";
import { formatDocName } from "../src/sync/doc-name.js";
import { loadDocState } from "../src/yjs/persistence.js";
import { createFactoryWorker } from "../src/factory/worker.js";
import { sweepPendingPublications } from "../src/factory/review.js";
import { runEvalCases } from "../src/factory/eval.js";
import {
  assertEgressAllowed,
  excerptOf,
  renderTemplate,
  type FactoryGenerator,
} from "../src/factory/generator.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
  seedLock,
  seedDeny,
  seedFolder,
  seedMember,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * The factory's gates one at a time: lease takeover and fencing, pause
 * mid-run, exactly-once publication (racing approves, a crash between the note
 * row and its body), idempotent submit, owner-permission reads, who may do
 * what, retries, and recipe immutability.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}

const docWriter = createDocWriter(serverWithNoLiveDocs());

/** A doc writer whose first `editContent` calls fail (a crash mid-publication). */
function flakyWriter(base: DocWriter, failures: number): DocWriter & { failed: number } {
  const w = {
    ...base,
    failed: 0,
    async editContent(...args: Parameters<DocWriter["editContent"]>) {
      if (w.failed < failures) {
        w.failed++;
        throw new Error("simulated crash before the body landed");
      }
      return base.editContent(...args);
    },
  };
  return w;
}

let writerForApp: DocWriter = docWriter;
const proxyWriter: DocWriter = {
  editContent: (...a) => writerForApp.editContent(...a),
  setContent: (...a) => writerForApp.setContent(...a),
  appendContent: (...a) => writerForApp.appendContent(...a),
  readContent: (...a) => writerForApp.readContent(...a),
  peekContent: (...a) => writerForApp.peekContent(...a),
};
const app = createApp(testAppDeps({ docWriter: proxyWriter }));

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown> = {}) {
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

async function http(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${user.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

const TEMPLATE = "# {{factory}}\n\n{{sources}}\n";

async function fixture(opts: { factoryOwner?: "owner" | "member" } = {}) {
  const owner = await signUp(`owner-${crypto.randomUUID()}@example.com`);
  const admin = await signUp(`admin-${crypto.randomUUID()}@example.com`);
  const member = await signUp(`member-${crypto.randomUUID()}@example.com`);
  const outsider = await signUp(`outsider-${crypto.randomUUID()}@example.com`);
  const org = await seedOrg("Sample Co", `sample-${crypto.randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedMember(org, outsider.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org, "Delivery");
  const projects = await seedFolder(vault, null, "Projects", "Projects", owner.userId);
  const updates = await seedFolder(vault, null, "Updates", "Updates", owner.userId);
  // The outsider cannot read the output folder.
  await seedDeny(org, "folder", updates, outsider.userId);
  const ownerToken = (await createMcpToken({ userId: owner.userId, organizationId: org }, "o")).token;
  const memberToken = (await createMcpToken({ userId: member.userId, organizationId: org }, "m")).token;
  const outsiderToken = (await createMcpToken({ userId: outsider.userId, organizationId: org }, "x")).token;
  const note = async (relPath: string, content: string) => {
    const r = await mcp(ownerToken, "create_note", { vaultId: vault, relPath, content });
    if (r.isError) throw new Error(r.text);
    return r.data.docId as string;
  };
  const alpha = await note("Projects/Alpha.md", "# Alpha\n\nDelivery is on track.\n");
  const secret = await note("Projects/Secret.md", "# Secret\n\nDelivery secret text.\n");
  const factoryOwner = opts.factoryOwner === "member" ? member : owner;
  // The factory owner cannot read Secret.
  await seedDeny(org, "file", secret, factoryOwner.userId);

  // A factory is owned by whoever creates it. A member-owned factory is one an
  // admin created and then lost the admin role.
  const setRole = (role: string) =>
    pool.query(`UPDATE member SET role = $1 WHERE "organizationId" = $2 AND "userId" = $3`, [
      role,
      org,
      member.userId,
    ]);
  if (opts.factoryOwner === "member") await setRole("admin");
  const created = await http(factoryOwner, "POST", "/factories", {
    vaultId: vault,
    name: "Weekly update",
    outputFolderId: updates,
    recipe: { instructions: "Summarise.", sourceSelector: { docIds: [alpha, secret] }, outputTemplate: TEMPLATE },
  });
  if (opts.factoryOwner === "member") await setRole("member");
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  return {
    owner,
    admin,
    member,
    outsider,
    org,
    vault,
    projects,
    updates,
    ownerToken,
    memberToken,
    outsiderToken,
    alpha,
    secret,
    factoryId: created.body.factory.id as string,
  };
}

async function submit(f: Awaited<ReturnType<typeof fixture>>, inputs: Record<string, string> = {}) {
  const r = await http(f.member, "POST", `/factories/${f.factoryId}/requests`, { inputs });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.request.id as string;
}

async function trace(f: Awaited<ReturnType<typeof fixture>>, requestId: string, user = f.owner) {
  return (await http(user, "GET", `/factories/${f.factoryId}/requests/${requestId}`)).body;
}

describe("factory gates", () => {
  beforeEach(async () => {
    writerForApp = docWriter;
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  // ── lease takeover + fencing ─────────────────────────────────────────────

  it("a worker that lost its lease writes nothing when it wakes up (fencing)", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const reached = gate();
    const release = gate();
    const zombie = createFactoryWorker({
      docWriter,
      workerId: "zombie",
      heartbeat: false,
      hooks: { afterSourcesRead: async () => (reached.open(), release.opened) },
    });
    const zombieRun = zombie.runOnce();
    await reached.opened;
    // The zombie is stalled (a GC pause, a partition): its lease runs out.
    await pool.query("UPDATE factory_requests SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [
      requestId,
    ]);
    const fresh = createFactoryWorker({ docWriter, workerId: "fresh" });
    expect(await fresh.runOnce()).toBe("draft_ready");
    release.open();
    expect(await zombieRun).toBe("lost_lease");

    const t = await trace(f, requestId);
    expect(t.attempts.map((a: any) => [a.attemptNumber, a.workerId, a.status])).toEqual([
      [1, "zombie", "abandoned"],
      [2, "fresh", "succeeded"],
    ]);
    expect(t.draft.attemptNumber).toBe(2);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM factory_drafts WHERE request_id = $1", [requestId]);
    expect(rows[0].n).toBe(1);
  });

  it("a stale worker waking while the new attempt is still running cannot write its draft", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const zombieReached = gate();
    const zombieRelease = gate();
    const zombie = createFactoryWorker({
      docWriter,
      workerId: "zombie",
      heartbeat: false,
      hooks: { afterSourcesRead: async () => (zombieReached.open(), zombieRelease.opened) },
    });
    const zombieRun = zombie.runOnce();
    await zombieReached.opened;
    await pool.query("UPDATE factory_requests SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [
      requestId,
    ]);
    const freshReached = gate();
    const freshRelease = gate();
    const fresh = createFactoryWorker({
      docWriter,
      workerId: "fresh",
      hooks: { afterSourcesRead: async () => (freshReached.open(), freshRelease.opened) },
    });
    const freshRun = fresh.runOnce();
    await freshReached.opened;
    // Both are now past their sources; the request is `running` under attempt 2.
    zombieRelease.open();
    expect(await zombieRun).toBe("lost_lease");
    freshRelease.open();
    expect(await freshRun).toBe("draft_ready");
    const t = await trace(f, requestId);
    expect(t.draft.attemptNumber).toBe(2);
    expect(t.attempts.map((a: any) => a.status)).toEqual(["abandoned", "succeeded"]);
  });

  it("a live lease is never taken over, and two workers never claim the same request", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const reached = gate();
    const release = gate();
    const a = createFactoryWorker({
      docWriter,
      workerId: "a",
      hooks: { afterSourcesRead: async () => (reached.open(), release.opened) },
    });
    const runA = a.runOnce();
    await reached.opened;
    const b = createFactoryWorker({ docWriter, workerId: "b" });
    expect(await b.runOnce()).toBe("idle");
    release.open();
    expect(await runA).toBe("draft_ready");
    expect((await trace(f, requestId)).attempts).toHaveLength(1);

    // Two workers racing for one queued request: exactly one claims it.
    const second = await submit(f);
    const [x, y] = await Promise.all([
      createFactoryWorker({ docWriter, workerId: "x" }).runOnce(),
      createFactoryWorker({ docWriter, workerId: "y" }).runOnce(),
    ]);
    expect([x, y].sort()).toEqual(["draft_ready", "idle"]);
    expect((await trace(f, second)).attempts).toHaveLength(1);
  });

  it("an expired lease on the last attempt fails the request; retry re-queues it safely", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    await pool.query("UPDATE factory_requests SET max_attempts = 1 WHERE id = $1", [requestId]);
    const reached = gate();
    const w = createFactoryWorker({
      docWriter,
      workerId: "dies",
      hooks: { afterSourcesRead: async () => (reached.open(), new Promise<void>(() => {})) },
    });
    void w.runOnce();
    await reached.opened;
    w.kill();
    await pool.query("UPDATE factory_requests SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [
      requestId,
    ]);
    const next = createFactoryWorker({ docWriter, workerId: "next" });
    expect(await next.runOnce()).toBe("idle");
    let t = await trace(f, requestId);
    expect(t.request.status).toBe("failed");
    expect(t.attempts[0].status).toBe("abandoned");

    const retried = await http(f.member, "POST", `/factories/${f.factoryId}/requests/${requestId}/retry`);
    expect(retried.status).toBe(200);
    expect(retried.body.request.status).toBe("queued");
    expect(await next.runOnce()).toBe("draft_ready");
    t = await trace(f, requestId);
    expect(t.request.attemptCount).toBe(2);
    expect(t.draft.attemptNumber).toBe(2);
  });

  it("a generator error re-queues until attempts run out, then fails", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const broken: FactoryGenerator = {
      id: "builtin:assemble",
      model: null,
      async generate() {
        throw new Error("boom");
      },
    };
    const w = createFactoryWorker({ docWriter, generators: [broken] });
    expect(await w.runOnce()).toBe("requeued");
    expect(await w.runOnce()).toBe("requeued");
    expect(await w.runOnce()).toBe("failed");
    expect(await w.runOnce()).toBe("idle");
    const t = await trace(f, requestId);
    expect(t.request).toMatchObject({ status: "failed", lastError: "boom", attemptCount: 3 });
    expect(t.draft).toBeNull();
  });

  // ── pause ────────────────────────────────────────────────────────────────

  it("pausing mid-run stops the attempt before the draft and leaves the request queued", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const w = createFactoryWorker({
      docWriter,
      workerId: "p",
      hooks: {
        afterSourcesRead: async () => {
          const r = await http(f.owner, "POST", `/factories/${f.factoryId}/pause`);
          expect(r.status).toBe(200);
        },
      },
    });
    expect(await w.runOnce()).toBe("paused");
    let t = await trace(f, requestId);
    expect(t.request.status).toBe("queued");
    expect(t.draft).toBeNull();
    expect(t.attempts.map((a: any) => [a.status, a.step])).toEqual([["paused", "sources_read"]]);
    const plain = createFactoryWorker({ docWriter });
    expect(await plain.runOnce()).toBe("idle");

    await http(f.owner, "POST", `/factories/${f.factoryId}/resume`);
    expect(await plain.runOnce()).toBe("draft_ready");
    t = await trace(f, requestId);
    expect(t.request).toMatchObject({ status: "draft_ready", attemptCount: 2 });
    // A paused attempt does not use up the budget.
    expect(t.request.maxAttempts).toBe(4);
  });

  // ── exactly-once publication ─────────────────────────────────────────────

  it("two approves racing publish one note and one receipt", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    await createFactoryWorker({ docWriter }).runOnce();
    const rev = (await trace(f, requestId)).draft.revision;
    const path = `/factories/${f.factoryId}/requests/${requestId}/reviews`;
    const results = await Promise.all([
      http(f.owner, "POST", path, { decision: "approve", expectedRevision: rev }),
      http(f.admin, "POST", path, { decision: "approve", expectedRevision: rev }),
      http(f.admin, "POST", path, { decision: "reject", expectedRevision: rev }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const { rows } = await pool.query<{ notes: number; receipts: number; reviews: number }>(
      `SELECT (SELECT count(*)::int FROM notes WHERE folder_id = $1) AS notes,
              (SELECT count(*)::int FROM factory_receipts WHERE request_id = $2) AS receipts,
              (SELECT count(*)::int FROM factory_reviews WHERE request_id = $2) AS reviews`,
      [f.updates, requestId],
    );
    expect(rows[0].reviews).toBe(1);
    const winner = results.find((r) => r.status === 201)!;
    if (winner.body.decision === "approve") expect(rows[0]).toMatchObject({ notes: 1, receipts: 1 });
    else expect(rows[0]).toMatchObject({ notes: 0, receipts: 0 });
  });

  it("a crash between the note row and its body is finished by the sweep, once", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    await createFactoryWorker({ docWriter }).runOnce();
    const draft = (await trace(f, requestId)).draft;
    writerForApp = flakyWriter(docWriter, 1);
    const approved = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: draft.revision,
    });
    expect(approved.status).toBe(201);
    expect(approved.body.receipt.status).toBe("pending");
    expect(await docWriter.readContent(f.vault, approved.body.noteId)).toBe("");

    const again = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: draft.revision,
    });
    expect(again.status).toBe(409);

    // A fresh pending receipt is left to its approve for a grace period.
    expect(await sweepPendingPublications({ docWriter })).toBe(0);
    expect(await sweepPendingPublications({ docWriter }, { graceSeconds: 0 })).toBe(1);
    expect(await sweepPendingPublications({ docWriter }, { graceSeconds: 0 })).toBe(0);
    expect(await docWriter.readContent(f.vault, approved.body.noteId)).toBe(draft.content);
    const t = await trace(f, requestId);
    expect(t.receipt).toMatchObject({ status: "published", revision: draft.revision, noteId: approved.body.noteId });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notes WHERE folder_id = $1", [f.updates]);
    expect(rows[0].n).toBe(1);
  });

  it("a review needs a draft, the exact revision, and a reviewer", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const path = `/factories/${f.factoryId}/requests/${requestId}/reviews`;
    const early = await http(f.owner, "POST", path, { decision: "approve", expectedRevision: "x" });
    expect(early.body.code).toBe("not_ready");
    await createFactoryWorker({ docWriter }).runOnce();
    const rev = (await trace(f, requestId)).draft.revision;
    expect((await http(f.owner, "POST", path, { decision: "approve" })).status).toBe(400);
    const stale = await http(f.owner, "POST", path, { decision: "approve", expectedRevision: revisionOf("old") });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "revision_conflict", currentRevision: rev });
    const byMember = await http(f.member, "POST", path, { decision: "approve", expectedRevision: rev });
    expect(byMember.status).toBe(403);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM factory_reviews");
    expect(rows[0].n).toBe(0);
  });

  it("a factory owner who is a plain member can review their factory", async () => {
    const f = await fixture({ factoryOwner: "member" });
    const requestId = await submit(f);
    await createFactoryWorker({ docWriter }).runOnce();
    const rev = (await trace(f, requestId)).draft.revision;
    const r = await http(f.member, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "reject",
      expectedRevision: rev,
      reason: "Too short.",
    });
    expect(r.status).toBe(201);
  });

  // ── idempotent submit ────────────────────────────────────────────────────

  it("an idempotency key enqueues once, and refuses different inputs", async () => {
    const f = await fixture();
    const path = `/factories/${f.factoryId}/requests`;
    const a = await http(f.member, "POST", path, { inputs: { week: "48" }, idempotencyKey: "k" });
    const b = await http(f.member, "POST", path, { inputs: { week: "48" }, idempotencyKey: "k" });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.request.id).toBe(a.body.request.id);
    const c = await http(f.member, "POST", path, { inputs: { week: "49" }, idempotencyKey: "k" });
    expect(c.status).toBe(409);
    expect(c.body).toMatchObject({ code: "idempotency_conflict", requestId: a.body.request.id });
    // Racing submits with one key: still one row. A trigger holds every insert
    // of this key for 300 ms, so the five really overlap: each one's insert
    // starts before any commits. A check-then-insert would see no row five
    // times and then hit the unique index; ON CONFLICT answers all five.
    await pool.query(`CREATE OR REPLACE FUNCTION factory_test_slow_insert() RETURNS trigger AS $$
      BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER factory_test_slow_insert BEFORE INSERT ON factory_requests
      FOR EACH ROW WHEN (NEW.idempotency_key = 'r') EXECUTE FUNCTION factory_test_slow_insert()`);
    let race: Awaited<ReturnType<typeof mcp>>[];
    try {
      race = await Promise.all(
        Array.from({ length: 5 }, () =>
          mcp(f.memberToken, "submit_factory_request", { factoryId: f.factoryId, idempotencyKey: "r" }),
        ),
      );
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS factory_test_slow_insert ON factory_requests");
      await pool.query("DROP FUNCTION IF EXISTS factory_test_slow_insert()");
    }
    expect(race.map((r) => r.isError)).toEqual([false, false, false, false, false]);
    expect(new Set(race.map((r) => r.data.request.id)).size).toBe(1);
    expect(race.filter((r) => r.data.created)).toHaveLength(1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM factory_requests");
    expect(rows[0].n).toBe(2);

    // The key is per submitter: another member's "k" is a request of their own.
    const other = await http(f.admin, "POST", path, { inputs: { week: "50" }, idempotencyKey: "k" });
    expect(other.status).toBe(201);
    expect(other.body.request).toMatchObject({ submittedBy: f.admin.userId, inputs: { week: "50" } });
    expect(other.body.request.id).not.toBe(a.body.request.id);
  });

  // ── owner-permission reads ───────────────────────────────────────────────

  it("reads as the factory OWNER: a note the owner cannot read is skipped, even when named explicitly", async () => {
    const f = await fixture({ factoryOwner: "member" });
    const requestId = await submit(f);
    await createFactoryWorker({ docWriter }).runOnce();
    const t = await trace(f, requestId);
    expect(t.sources.map((s: any) => s.docId)).toEqual([f.alpha]);
    expect(t.attempts[0].skippedSources).toBe(1);
    expect(t.draft.content).toContain("Delivery is on track.");
    expect(t.draft.content).not.toContain("secret");
  });

  it("a viewer who cannot read a source sees its id, revision and status only", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    await createFactoryWorker({ docWriter }).runOnce();
    await seedDeny(f.org, "file", f.alpha, f.member.userId);
    const t = await trace(f, requestId, f.member);
    expect(t.sources[0]).toMatchObject({ docId: f.alpha, restricted: true, approvalStatus: "none" });
    expect(t.sources[0].title).toBeUndefined();
    expect(t.sources[0].relPath).toBeUndefined();
    // The draft was built from that source, so its content is withheld too.
    expect(t.draft).toMatchObject({ content: null, restricted: true, revision: expect.any(String) });
  });

  // ── who may do what ──────────────────────────────────────────────────────

  it("managers manage, output-folder readers submit, everyone else is refused", async () => {
    const f = await fixture();
    // A plain member cannot create factories, publish, pin or pause.
    expect(
      (
        await http(f.member, "POST", "/factories", {
          vaultId: f.vault,
          name: "Mine",
          outputFolderId: f.updates,
        })
      ).status,
    ).toBe(403);
    const recipe = { instructions: "x", sourceSelector: { docIds: [f.alpha] }, outputTemplate: "y" };
    expect((await http(f.member, "POST", `/factories/${f.factoryId}/recipes`, recipe)).status).toBe(403);
    expect((await http(f.member, "POST", `/factories/${f.factoryId}/pin`, { version: 1 })).status).toBe(403);
    expect((await http(f.member, "POST", `/factories/${f.factoryId}/pause`)).status).toBe(403);
    // An admin may pause and resume someone else's factory, but not change
    // what it reads: recipes and pins are the factory owner's alone.
    const adminRecipe = await http(f.admin, "POST", `/factories/${f.factoryId}/recipes`, recipe);
    expect(adminRecipe.status).toBe(403);
    expect(adminRecipe.body.code).toBe("not_factory_owner");
    const adminPin = await http(f.admin, "POST", `/factories/${f.factoryId}/pin`, { version: 1 });
    expect(adminPin.status).toBe(403);
    expect(adminPin.body.code).toBe("not_factory_owner");
    expect((await http(f.admin, "POST", `/factories/${f.factoryId}/pause`)).status).toBe(200);
    expect((await http(f.admin, "POST", `/factories/${f.factoryId}/resume`)).status).toBe(200);
    expect((await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, recipe)).status).toBe(201);

    // The outsider cannot read the output folder: no submit, no listing, no trace.
    expect((await http(f.outsider, "POST", `/factories/${f.factoryId}/requests`, {})).status).toBe(404);
    const listed = await mcp(f.outsiderToken, "list_factories", {});
    expect(listed.data.factories).toEqual([]);
    const sub = await mcp(f.outsiderToken, "submit_factory_request", { factoryId: f.factoryId });
    expect(sub.isError).toBe(true);
    const requestId = await submit(f);
    const peek = await mcp(f.outsiderToken, "get_factory_request", { requestId });
    expect(peek.isError).toBe(true);
    expect((await http(f.outsider, "GET", `/factories/${f.factoryId}/requests/${requestId}`)).status).toBe(404);

    // An agent token scoped away from the output folder cannot submit either.
    const participantId = await seedAgentParticipant(f.org, "Delivery agent", f.member.userId);
    const agent = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.member.userId,
      participantId,
      name: "scoped",
      scopes: [{ resourceType: "folder", resourceId: f.projects, permission: "view" }],
    });
    const agentSub = await mcp(agent.token, "submit_factory_request", { factoryId: f.factoryId });
    expect(agentSub.isError).toBe(true);
    expect(agentSub.text).toMatch(/cannot submit/);
  });

  it("a recipe needs a valid selector, and a published version is immutable", async () => {
    const f = await fixture();
    const bad = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "x",
      sourceSelector: { query: { where: [{ propertyId: "status", op: "nope", value: 1 }] } },
      outputTemplate: "y",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_selector");
    const empty = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "x",
      sourceSelector: {},
      outputTemplate: "y",
    });
    expect(empty.status).toBe(400);
    const unknownGenerator = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "x",
      sourceSelector: { docIds: [f.alpha] },
      outputTemplate: "y",
      generator: "nope",
    });
    expect(unknownGenerator.status).toBe(400);
    expect(unknownGenerator.body.code).toBe("unknown_generator");
    await expect(
      pool.query("UPDATE factory_recipes SET instructions = 'changed' WHERE factory_id = $1", [f.factoryId]),
    ).rejects.toThrow(/immutable/);
    expect((await http(f.owner, "POST", `/factories/${f.factoryId}/pin`, { version: 9 })).status).toBe(404);
  });

  it("an eval case needs a rejected draft and is saved once", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const path = `/factories/${f.factoryId}/requests/${requestId}/eval-case`;
    expect((await http(f.owner, "POST", path, { reason: "x" })).body.code).toBe("not_rejected");
    await createFactoryWorker({ docWriter }).runOnce();
    const rev = (await trace(f, requestId)).draft.revision;
    await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "reject",
      expectedRevision: rev,
    });
    expect((await http(f.owner, "POST", path, {})).body.code).toBe("reason_required");
    expect((await http(f.member, "POST", path, { reason: "x" })).status).toBe(403);
    expect((await http(f.owner, "POST", path, { reason: "Wrong." })).status).toBe(201);
    expect((await http(f.owner, "POST", path, { reason: "Wrong." })).body.code).toBe("already_saved");
    const cases = await http(f.owner, "GET", `/factories/${f.factoryId}/eval-cases`);
    expect(cases.body.cases).toHaveLength(1);
  });

  // ── borrowed access (fix round 1, H1) ────────────────────────────────────

  it("a factory is owned by its creator: naming another owner is refused", async () => {
    const f = await fixture();
    const base = { vaultId: f.vault, outputFolderId: f.updates };
    const other = await http(f.admin, "POST", "/factories", { ...base, name: "Other", ownerUserId: f.member.userId });
    expect(other.status).toBe(400);
    expect(other.body.code).toBe("invalid_owner");
    const self = await http(f.admin, "POST", "/factories", { ...base, name: "Mine", ownerUserId: f.admin.userId });
    expect(self.status).toBe(201);
    expect(self.body.factory.ownerUserId).toBe(f.admin.userId);
    const implicit = await http(f.admin, "POST", "/factories", { ...base, name: "Mine too" });
    expect(implicit.body.factory.ownerUserId).toBe(f.admin.userId);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM factories WHERE owner_user_id = $1", [
      f.member.userId,
    ]);
    expect(rows[0].n).toBe(0);
  });

  it("an admin who cannot read a source gets no draft content, no eval output, and cannot approve", async () => {
    const f = await fixture();
    // The factory owner reads Alpha; the admin is denied it.
    await seedDeny(f.org, "file", f.alpha, f.admin.userId);
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");

    const asOwner = await trace(f, requestId, f.owner);
    expect(asOwner.draft).toMatchObject({ restricted: false });
    expect(asOwner.draft.content).toContain("Delivery is on track.");

    const asAdmin = await trace(f, requestId, f.admin);
    expect(asAdmin.sources[0]).toMatchObject({ docId: f.alpha, restricted: true });
    expect(asAdmin.draft).toMatchObject({ content: null, restricted: true, revision: asOwner.draft.revision });
    expect(JSON.stringify(asAdmin)).not.toContain("on track");

    const adminToken = (await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "a")).token;
    const viaMcp = await mcp(adminToken, "get_factory_request", { requestId });
    expect(viaMcp.isError, viaMcp.text).toBe(false);
    expect(viaMcp.data.draft).toMatchObject({ content: null, restricted: true });
    expect(JSON.stringify(viaMcp.data)).not.toContain("on track");
    const memberView = await mcp(f.memberToken, "get_factory_request", { requestId });
    expect(memberView.data.draft.content).toContain("Delivery is on track.");

    // Approving needs every source too; nothing is written.
    const path = `/factories/${f.factoryId}/requests/${requestId}/reviews`;
    const approve = await http(f.admin, "POST", path, { decision: "approve", expectedRevision: asOwner.draft.revision });
    expect(approve.status).toBe(403);
    expect(approve.body.code).toBe("sources_restricted");
    const { rows } = await pool.query<{ notes: number; reviews: number; receipts: number }>(
      `SELECT (SELECT count(*)::int FROM notes WHERE folder_id = $1) AS notes,
              (SELECT count(*)::int FROM factory_reviews) AS reviews,
              (SELECT count(*)::int FROM factory_receipts) AS receipts`,
      [f.updates],
    );
    expect(rows[0]).toEqual({ notes: 0, reviews: 0, receipts: 0 });

    // Rejecting needs every source too (a rejected draft is what an eval case
    // is saved from), and so do saving a case and running the cases.
    const reject = await http(f.admin, "POST", path, { decision: "reject", expectedRevision: asOwner.draft.revision, reason: "No." });
    expect(reject.status).toBe(403);
    expect(reject.body.code).toBe("sources_restricted");
    expect((await pool.query("SELECT 1 FROM factory_reviews")).rowCount).toBe(0);
    await http(f.owner, "POST", path, { decision: "reject", expectedRevision: asOwner.draft.revision, reason: "No." });
    // The reviewer's reason can quote the sources, so it follows the draft's gate.
    expect((await trace(f, requestId, f.admin)).review).toMatchObject({ decision: "reject", reason: null });
    expect((await mcp(adminToken, "get_factory_request", { requestId })).data.review.reason).toBeNull();
    expect((await trace(f, requestId, f.owner)).review.reason).toBe("No.");
    const casePath = `/factories/${f.factoryId}/requests/${requestId}/eval-case`;
    const adminSave = await http(f.admin, "POST", casePath, { reason: "x", expected: { mustInclude: ["is on track"] } });
    expect(adminSave.status).toBe(403);
    expect(adminSave.body.code).toBe("sources_restricted");
    expect((await pool.query("SELECT 1 FROM factory_eval_cases")).rowCount).toBe(0);
    expect((await http(f.owner, "POST", casePath, { reason: "Says on track", expected: { mustInclude: ["is on track"] } })).status).toBe(201);
    // Listing the cases is gated the same way: the reason and expectations can
    // quote source text, so the admin sees the case id only.
    const adminList = await http(f.admin, "GET", `/factories/${f.factoryId}/eval-cases`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.cases).toEqual([{ id: expect.any(String), restricted: true }]);
    expect(JSON.stringify(adminList.body)).not.toContain("on track");
    const ownerList = await http(f.owner, "GET", `/factories/${f.factoryId}/eval-cases`);
    expect(ownerList.body.cases[0]).toMatchObject({ restricted: false, reason: "Says on track", expected: { mustInclude: ["is on track"] } });
    const adminRun = await http(f.admin, "POST", `/factories/${f.factoryId}/recipes/1/eval-runs`);
    expect(adminRun.status).toBe(403);
    expect(adminRun.body.code).toBe("sources_restricted");
    expect(JSON.stringify(adminRun.body)).not.toContain("on track");
    expect((await pool.query("SELECT 1 FROM factory_eval_runs")).rowCount).toBe(0);
    const ownerRun = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes/1/eval-runs`);
    expect(ownerRun.body.results[0].restricted).toBe(false);
    expect(ownerRun.body.results[0].output).toContain("Delivery is on track.");
  });

  it("an eval result for a case the caller cannot read is its id only: a hit and a miss look the same", async () => {
    const f = await fixture();
    // Two rejected requests, saved by the OWNER (who reads Alpha) as cases
    // whose only difference is whether the probe string is in Alpha.
    const caseIds: string[] = [];
    for (const probe of ["is on track", "is late"]) {
      const requestId = await submit(f, { title: probe });
      expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
      const rev = (await trace(f, requestId)).draft.revision;
      await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
        decision: "reject",
        expectedRevision: rev,
        reason: "Probe.",
      });
      const saved = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/eval-case`, {
        expected: { mustInclude: [probe], maxChars: 0, differsFromRejected: false },
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      caseIds.push(saved.body.id);
    }
    // The admin passes the run's up-front gate, then loses Alpha before the
    // cases run (access changing mid-run): every case is restricted.
    let denied = false;
    const out = await runEvalCases({
      factoryId: f.factoryId,
      version: 1,
      userId: f.admin.userId,
      docWriter,
      beforeCase: async () => {
        if (!denied) await seedDeny(f.org, "file", f.alpha, f.admin.userId);
        denied = true;
      },
    });
    expect(out.results).toEqual([
      { caseId: caseIds[0], restricted: true },
      { caseId: caseIds[1], restricted: true },
    ]);
    expect(out).toMatchObject({ passed: null, failed: null, restricted: true });
    expect(JSON.stringify(out)).not.toMatch(/on track|is late|characters/);
    // The owner, who can read Alpha, gets the verdicts: the probes differ.
    const asOwner = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes/1/eval-runs`);
    const failed = asOwner.body.results.map((r: any) => r.failures.map((x: any) => x.check));
    expect(failed).toEqual([["maxChars"], ["mustInclude", "maxChars"]]);
  });

  it("a case saved from sources the caller cannot read stays restricted when a later recipe reads only readable ones", async () => {
    const f = await fixture();
    await seedDeny(f.org, "file", f.alpha, f.admin.userId);
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
    const rev = (await trace(f, requestId)).draft.revision;
    await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "reject",
      expectedRevision: rev,
      reason: "Probe.",
    });
    const saved = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/eval-case`, {
      expected: { mustInclude: ["Delivery is on track"] },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    // Version 2 reads only Beta, which the admin can read.
    const beta = await mcp(f.ownerToken, "create_note", {
      vaultId: f.vault,
      relPath: "Projects/Beta.md",
      content: "# Beta\n\nNothing to report.\n",
    });
    expect(beta.isError, beta.text).toBe(false);
    const v2 = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "Summarise.",
      sourceSelector: { docIds: [beta.data.docId] },
      outputTemplate: TEMPLATE,
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(201);
    const asAdmin = await http(f.admin, "POST", `/factories/${f.factoryId}/recipes/${v2.body.recipe?.version ?? 2}/eval-runs`);
    expect(asAdmin.status, JSON.stringify(asAdmin.body)).toBe(201);
    expect(asAdmin.body.results).toEqual([{ caseId: saved.body.id, restricted: true }]);
    expect(asAdmin.body).toMatchObject({ passed: null, failed: null, restricted: true });
    expect(JSON.stringify(asAdmin.body)).not.toContain("on track");
    const asOwner = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes/2/eval-runs`);
    expect(asOwner.body.results[0]).toMatchObject({ restricted: false, passed: false });
    expect(JSON.stringify(asOwner.body.results[0].failures)).toContain("Delivery is on track");
  });

  it("a draft whose source rows are not all visible is withheld, even from someone who can read everything", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
    expect((await trace(f, requestId)).draft.restricted).toBe(false);
    // The interleaving the trace must survive: a draft visible while its
    // attempt's source rows are not. Hide the rows, keep the recorded count.
    const { rows } = await pool.query<{ id: string; source_count: number }>(
      "SELECT id, source_count FROM factory_attempts WHERE request_id = $1",
      [requestId],
    );
    expect(rows[0].source_count).toBe(1);
    const hidden = await pool.query("DELETE FROM factory_sources WHERE attempt_id = $1 RETURNING *", [rows[0].id]);
    expect(hidden.rowCount).toBe(1);
    const t = await trace(f, requestId);
    expect(t.draft).toMatchObject({ content: null, restricted: true });
    // ...and so is every decision built on it.
    for (const decision of ["approve", "reject"]) {
      const r = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
        decision,
        expectedRevision: t.draft.revision,
      });
      expect([decision, r.status, r.body.code]).toEqual([decision, 403, "sources_restricted"]);
    }
    // A count never recorded (NULL) fails closed the same way.
    await pool.query("UPDATE factory_attempts SET source_count = NULL WHERE id = $1", [rows[0].id]);
    expect((await trace(f, requestId)).draft.restricted).toBe(true);
    // An attempt that RECORDED zero sources has nothing to check: its draft shows.
    await pool.query("UPDATE factory_attempts SET source_count = 0 WHERE id = $1", [rows[0].id]);
    expect((await trace(f, requestId)).draft.restricted).toBe(false);
  });

  it("another org's factory id is 404 on every factory route", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    const stranger = await signUp(`stranger-${crypto.randomUUID()}@example.com`);
    const strangerOrg = await seedOrg("Other Co", `other-${crypto.randomUUID()}`);
    await seedMember(strangerOrg, stranger.userId, "owner");
    const base = `/factories/${f.factoryId}`;
    const calls: Array<[string, string, unknown?]> = [
      ["GET", base],
      ["POST", `${base}/recipes`, { instructions: "x", sourceSelector: { docIds: [f.alpha] }, outputTemplate: "y" }],
      ["POST", `${base}/pin`, { version: 1 }],
      ["POST", `${base}/pause`],
      ["POST", `${base}/requests/${requestId}/reviews`, { decision: "approve", expectedRevision: "x" }],
      ["POST", `${base}/requests/${requestId}/eval-case`, { reason: "x" }],
      ["GET", `${base}/eval-cases`],
      ["POST", `${base}/recipes/1/eval-runs`],
    ];
    for (const [method, path, b] of calls) {
      const r = await http(stranger, method, path, b);
      expect([method, path, r.status]).toEqual([method, path, 404]);
    }
  });

  // ── publication across instances (fix round 1, M1) ───────────────────────

  /** A draft-ready request whose approve committed the note row but not the body. */
  async function pendingPublication(f: Awaited<ReturnType<typeof fixture>>) {
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
    const draft = (await trace(f, requestId)).draft;
    writerForApp = flakyWriter(docWriter, 1);
    const ap = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: draft.revision,
    });
    writerForApp = docWriter;
    expect(ap.status).toBe(201);
    expect(ap.body.receipt.status).toBe("pending");
    return { requestId, draft, noteId: ap.body.noteId as string };
  }

  /**
   * A doc writer standing for ANOTHER server instance (its own per-process doc
   * lock). Its `editContent` announces itself and then waits up to 300 ms for
   * the rival instance to reach `editContent` too, so without a cross-instance
   * lock both writes really overlap; with one, the rival never gets there and
   * the wait just times out.
   */
  function instance(arrived: ReturnType<typeof gate>, rival: ReturnType<typeof gate>): DocWriter {
    const w = createDocWriter(serverWithNoLiveDocs());
    return {
      ...w,
      async editContent(...a: Parameters<DocWriter["editContent"]>) {
        arrived.open();
        await Promise.race([rival.opened, new Promise((r) => setTimeout(r, 300))]);
        return w.editContent(...a);
      },
    };
  }

  it("two instances sweeping one pending receipt publish one copy of the body, every time", async () => {
    const f = await fixture();
    for (let i = 0; i < 4; i++) {
      const { draft, noteId, requestId } = await pendingPublication(f);
      const a = gate();
      const b = gate();
      await Promise.all([
        sweepPendingPublications({ docWriter: instance(a, b) }, { graceSeconds: 0 }),
        sweepPendingPublications({ docWriter: instance(b, a) }, { graceSeconds: 0 }),
      ]);
      expect(await docWriter.readContent(f.vault, noteId)).toBe(draft.content);
      expect((await trace(f, requestId)).receipt.status).toBe("published");
    }
  });

  it("an approve on one instance racing another instance's sweep publishes one copy, every time", async () => {
    const f = await fixture();
    for (let i = 0; i < 4; i++) {
      const requestId = await submit(f);
      expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
      const draft = (await trace(f, requestId)).draft;
      const a = gate();
      const b = gate();
      writerForApp = instance(a, b);
      const approve = http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
        decision: "approve",
        expectedRevision: draft.revision,
      });
      await a.opened; // the receipt is committed as pending and A is about to write the body
      const [ap] = await Promise.all([
        approve,
        sweepPendingPublications({ docWriter: instance(b, a) }, { graceSeconds: 0 }),
      ]);
      writerForApp = docWriter;
      expect(ap.status).toBe(201);
      expect(await docWriter.readContent(f.vault, ap.body.noteId)).toBe(draft.content);
      expect((await trace(f, requestId)).receipt.status).toBe("published");
    }
  });

  it("the sweep never writes the draft into a note that already has content", async () => {
    const f = await fixture();
    const { noteId, requestId } = await pendingPublication(f);
    await docWriter.setContent(f.vault, noteId, "Edited by hand.\n");
    expect(await sweepPendingPublications({ docWriter }, { graceSeconds: 0 })).toBe(1);
    expect(await docWriter.readContent(f.vault, noteId)).toBe("Edited by hand.\n");
    expect((await trace(f, requestId)).receipt).toMatchObject({ status: "published", bodyWritten: false });
  });

  it("a human edit landing between the emptiness check and the write is kept (one step under the doc lock)", async () => {
    const f = await fixture();
    const { noteId, requestId, draft } = await pendingPublication(f);
    // The edit arrives the moment publication reaches the doc writer: before
    // its plan runs, while the per-doc lock is queued behind it. A read-then-
    // set would have read "" just before and then overwritten this.
    const editingWriter: DocWriter = {
      ...docWriter,
      async editContent(...a: Parameters<DocWriter["editContent"]>) {
        const human = docWriter.setContent(f.vault, noteId, "Typed by a person.\n");
        const pub = docWriter.editContent(...a);
        await human;
        return pub;
      },
    };
    expect(await sweepPendingPublications({ docWriter: editingWriter }, { graceSeconds: 0 })).toBe(1);
    expect(await docWriter.readContent(f.vault, noteId)).toBe("Typed by a person.\n");
    expect((await trace(f, requestId)).receipt).toMatchObject({ status: "published", bodyWritten: false });
    // The normal path records that the body landed.
    const other = await pendingPublication(f);
    expect(await sweepPendingPublications({ docWriter }, { graceSeconds: 0 })).toBe(1);
    expect(await docWriter.readContent(f.vault, other.noteId)).toBe(draft.content);
    expect((await trace(f, other.requestId)).receipt.bodyWritten).toBe(true);
  });

  // ── publication into a note open live on this instance (fix round 3) ─────

  /** A real sync server holding the note open (a direct connection, as an editor would). */
  async function liveNote(vaultId: string, noteId: string) {
    const server = createSyncServer(0, undefined, undefined, async () => {});
    const name = formatDocName(vaultId, noteId);
    const conn = await server.hocuspocus.openDirectConnection(name, {});
    return {
      server,
      liveText: () => server.hocuspocus.documents.get(name)!.getText("content").toString(),
      close: () => conn.disconnect(),
    };
  }

  /** The note's text as a fresh load from doc_updates + doc_snapshots sees it. */
  async function storedText(noteId: string): Promise<string> {
    const state = await loadDocState(noteId);
    const doc = new Y.Doc();
    try {
      if (state) Y.applyUpdate(doc, state);
      return doc.getText("content").toString();
    } finally {
      doc.destroy();
    }
  }

  it("into a note open live here, the receipt is published only once the body is stored", async () => {
    const f = await fixture();
    const { noteId, requestId, draft } = await pendingPublication(f);
    const note = await liveNote(f.vault, noteId);
    const blocker = await pool.connect();
    try {
      // Hold every append to doc_updates: Hocuspocus's onChange persist waits,
      // and so does anything publication itself appends.
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE doc_updates IN EXCLUSIVE MODE");
      let settled = false;
      const sweep = sweepPendingPublications({ docWriter: createDocWriter(note.server) }, { graceSeconds: 0 }).finally(
        () => (settled = true),
      );
      const waiting = async () =>
        (
          await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'doc_updates'::regclass AND NOT granted",
          )
        ).rows[0].n;
      const deadline = Date.now() + 5000;
      while (!settled && (await waiting()) < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      // The body is in the live doc but not in storage, so the receipt waits.
      expect(note.liveText()).toBe(draft.content);
      expect(await storedText(noteId)).toBe("");
      expect(settled).toBe(false);
      expect((await trace(f, requestId)).receipt.status).toBe("pending");
      await blocker.query("COMMIT");
      expect(await sweep).toBe(1);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
      await note.close();
    }
    expect(await storedText(noteId)).toBe(draft.content);
    expect((await trace(f, requestId)).receipt).toMatchObject({ status: "published", bodyWritten: true });
  });

  it("a failed persist on the live path leaves the receipt pending, and the sweep then publishes one copy", async () => {
    const f = await fixture();
    const { noteId, requestId, draft } = await pendingPublication(f);
    const note = await liveNote(f.vault, noteId);
    try {
      const { rows: mark } = await pool.query<{ id: string | null }>(
        "SELECT max(id)::text AS id FROM doc_updates WHERE doc_id = $1",
        [noteId],
      );
      const failing = createDocWriter(note.server, undefined, undefined, async () => {
        throw new Error("simulated persistence failure");
      });
      // Hold Hocuspocus's own (un-awaited) onChange append while the failing
      // sweep runs: if it landed first, the flush would find the body stored
      // and never call the failing persist.
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("LOCK TABLE doc_updates IN EXCLUSIVE MODE");
        expect(await sweepPendingPublications({ docWriter: failing }, { graceSeconds: 0 })).toBe(0);
      } finally {
        await blocker.query("COMMIT").catch(() => {});
        blocker.release();
      }
      expect((await trace(f, requestId)).receipt.status).toBe("pending");
      expect(note.liveText()).toBe(draft.content);
      // The un-awaited onChange append is lost as well (the process died before
      // it ran): drop whatever it wrote, so storage has no body at all.
      const since = mark[0].id ?? "0";
      const deadline = Date.now() + 5000;
      for (;;) {
        const { rowCount } = await pool.query("DELETE FROM doc_updates WHERE doc_id = $1 AND id > $2::bigint", [
          noteId,
          since,
        ]);
        if (rowCount || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(await storedText(noteId)).toBe("");

      // The retry finds the body already in the live doc: it inserts nothing,
      // stores what the live doc holds, and only then publishes.
      expect(await sweepPendingPublications({ docWriter: createDocWriter(note.server) }, { graceSeconds: 0 })).toBe(1);
      expect(note.liveText()).toBe(draft.content);
      expect(await storedText(noteId)).toBe(draft.content);
      expect((await trace(f, requestId)).receipt).toMatchObject({ status: "published", bodyWritten: true });
      expect(await sweepPendingPublications({ docWriter: createDocWriter(note.server) }, { graceSeconds: 0 })).toBe(0);
    } finally {
      await note.close();
    }
  });

  it("a retry into a live doc opened before another instance stored the body publishes one copy", async () => {
    const f = await fixture();
    const { noteId, requestId, draft } = await pendingPublication(f);
    // Instance B holds the note open live, still empty.
    const note = await liveNote(f.vault, noteId);
    try {
      expect(note.liveText()).toBe("");
      // Instance A stored the body detached, then died before the receipt
      // committed: storage has the body, B's live doc never saw it.
      await createDocWriter(serverWithNoLiveDocs()).setContent(f.vault, noteId, draft.content);
      expect(await storedText(noteId)).toBe(draft.content);
      expect(note.liveText()).toBe("");
      expect((await trace(f, requestId)).receipt.status).toBe("pending");

      // B's sweep merges what is stored before planning: it sees the body,
      // inserts nothing, and publishes. One copy, live and stored.
      expect(await sweepPendingPublications({ docWriter: createDocWriter(note.server) }, { graceSeconds: 0 })).toBe(1);
      expect(note.liveText()).toBe(draft.content);
      expect(await storedText(noteId)).toBe(draft.content);
      expect((await trace(f, requestId)).receipt.status).toBe("published");
    } finally {
      await note.close();
    }
  });

  it("a failed persist on the detached path leaves the receipt pending, and the sweep then publishes one copy", async () => {
    const f = await fixture();
    const { noteId, requestId, draft } = await pendingPublication(f);
    const failing = createDocWriter(serverWithNoLiveDocs(), undefined, undefined, async () => {
      throw new Error("simulated persistence failure");
    });
    expect(await sweepPendingPublications({ docWriter: failing }, { graceSeconds: 0 })).toBe(0);
    expect((await trace(f, requestId)).receipt.status).toBe("pending");
    expect(await storedText(noteId)).toBe("");
    expect(await sweepPendingPublications({ docWriter }, { graceSeconds: 0 })).toBe(1);
    expect(await storedText(noteId)).toBe(draft.content);
    expect((await trace(f, requestId)).receipt).toMatchObject({ status: "published", bodyWritten: true });
  });

  it("deleting a user who published a recipe keeps the recipe, minus attribution; other updates are refused", async () => {
    const f = await fixture();
    const before = await pool.query("SELECT * FROM factory_recipes WHERE factory_id = $1", [f.factoryId]);
    expect(before.rows[0].published_by).toBe(f.owner.userId);
    // Clearing attribution is no cover for changing contents in the same UPDATE.
    await expect(
      pool.query("UPDATE factory_recipes SET instructions = 'changed', published_by = NULL WHERE factory_id = $1", [
        f.factoryId,
      ]),
    ).rejects.toThrow(/immutable/);
    // Another owner keeps the org alive; then the publisher's account goes.
    await pool.query(`UPDATE member SET role = 'owner' WHERE "organizationId" = $1 AND "userId" = $2`, [
      f.org,
      f.admin.userId,
    ]);
    await pool.query(`DELETE FROM "user" WHERE id = $1`, [f.owner.userId]);
    const after = await pool.query("SELECT * FROM factory_recipes WHERE factory_id = $1", [f.factoryId]);
    expect(after.rows[0]).toEqual({ ...before.rows[0], published_by: null });
    // Contents stay immutable, and so does attribution in any other direction.
    await expect(
      pool.query("UPDATE factory_recipes SET instructions = 'changed' WHERE factory_id = $1", [f.factoryId]),
    ).rejects.toThrow(/immutable/);
    await expect(
      pool.query("UPDATE factory_recipes SET published_by = $2 WHERE factory_id = $1", [f.factoryId, f.admin.userId]),
    ).rejects.toThrow(/immutable/);
  });

  it("publication goes through the create gate: a locked output folder is 403 and creates no note", async () => {
    const f = await fixture();
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
    const rev = (await trace(f, requestId)).draft.revision;
    await seedLock(f.org, "folder", f.updates, { type: "user", id: f.owner.userId });
    const ap = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: rev,
    });
    expect(ap.status, JSON.stringify(ap.body)).toBe(403);
    expect(ap.body.code).toBe("no_write_access");
    const { rows } = await pool.query<{ notes: number; receipts: number; status: string }>(
      `SELECT (SELECT count(*)::int FROM notes WHERE folder_id = $1) AS notes,
              (SELECT count(*)::int FROM factory_receipts) AS receipts,
              (SELECT status FROM factory_requests WHERE id = $2) AS status`,
      [f.updates, requestId],
    );
    expect(rows[0]).toEqual({ notes: 0, receipts: 0, status: "draft_ready" });
  });

  // ── what a recipe can read (fix round 1) ─────────────────────────────────

  it("an explicit docId from another vault is never read, even though the owner can read it", async () => {
    const f = await fixture();
    const otherVault = await seedVault(f.org, "Elsewhere");
    const made = await mcp(f.ownerToken, "create_note", {
      vaultId: otherVault,
      relPath: "Elsewhere.md",
      content: "# Elsewhere\n\nOther vault text.\n",
    });
    expect(made.isError, made.text).toBe(false);
    const foreign = made.data.docId as string;
    const ownerCanRead = await mcp(f.ownerToken, "read_note", { docId: foreign });
    expect(ownerCanRead.isError).toBe(false); // the owner really can read it
    const v2 = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "x",
      sourceSelector: { docIds: [foreign, f.alpha] },
      outputTemplate: TEMPLATE,
      pin: true,
    });
    expect(v2.status).toBe(201);
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
    const t = await trace(f, requestId);
    expect(t.sources.map((s: any) => s.docId)).toEqual([f.alpha]);
    expect(t.attempts[0].skippedSources).toBe(1);
    expect(t.draft.content).not.toContain("Other vault text");
  });

  it("maxSources counts eligible sources: prior outputs never crowd out real ones", async () => {
    const f = await fixture();
    for (let i = 1; i <= 5; i++) {
      const r = await mcp(f.ownerToken, "create_note", {
        vaultId: f.vault,
        relPath: `Projects/Report ${i}.md`,
        content: `# Report ${i}\n\nDelivery report ${i}.\n`,
      });
      expect(r.isError, r.text).toBe(false);
    }
    const query = { text: "Delivery", consistency: "allow-stale" };
    // The query pages in docId order: move its FIRST three hits under the
    // output folder, as if they were earlier outputs of this factory.
    const hits = await mcp(f.ownerToken, "query_knowledge", { vaultId: f.vault, ...query });
    expect(hits.isError, hits.text).toBe(false);
    const ordered = hits.data.items.map((x: any) => x.docId as string);
    expect(ordered.length).toBeGreaterThanOrEqual(5);
    for (const docId of ordered.slice(0, 3)) {
      const moved = await mcp(f.ownerToken, "move_note", { docId, folderId: f.updates });
      expect(moved.isError, moved.text).toBe(false);
    }
    const v2 = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "x",
      sourceSelector: { query, maxSources: 2 },
      outputTemplate: TEMPLATE,
      pin: true,
    });
    expect(v2.status).toBe(201);
    const requestId = await submit(f);
    expect(await createFactoryWorker({ docWriter, heartbeat: false }).runOnce()).toBe("draft_ready");
    const t = await trace(f, requestId);
    expect(t.sources.map((s: any) => s.docId)).toEqual(ordered.slice(3, 5));
    expect(t.sources.every((s: any) => !s.relPath.startsWith("Updates/"))).toBe(true);
  });
});

describe("factory generator", () => {
  it("renders the template deterministically from the sources", () => {
    const input = {
      factory: { id: "f", name: "Weekly update" },
      recipe: { version: 1, instructions: "Summarise.", outputTemplate: "# {{factory}} {{week}} {{date}}\n{{sources}}\n{{inputs.title}} {{nope}}" },
      inputs: { title: "Week 48" },
      sources: [
        {
          docId: "d",
          relPath: "Projects/Alpha.md",
          title: "Alpha",
          revision: "a".repeat(64),
          approvalStatus: "approved" as const,
          approvedRevision: "a".repeat(64),
          usedText: "approved" as const,
          text: "---\ntags: [x]\n---\n# Alpha\n\nOn   track.\n",
        },
      ],
      requestedAt: new Date("2026-11-25T10:00:00Z"),
    };
    const out = renderTemplate(input);
    expect(out).toBe(
      `# Weekly update 2026-W48 2026-11-25\n- [[Alpha]] (approved, revision ${"a".repeat(12)}): On track.\nWeek 48 {{nope}}`,
    );
    expect(renderTemplate(input)).toBe(out);
    expect(excerptOf("word ".repeat(200)).length).toBeLessThanOrEqual(281);
  });

  it("refuses a model-backed generator until an egress check exists", () => {
    expect(() => assertEgressAllowed({ id: "x", model: "some-model", generate: async () => "" })).toThrow(/egress/);
    expect(() => assertEgressAllowed({ id: "y", model: null, generate: async () => "" })).not.toThrow();
  });
});
