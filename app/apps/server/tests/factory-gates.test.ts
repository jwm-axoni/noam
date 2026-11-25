import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter, revisionOf, type DocWriter } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { createFactoryWorker } from "../src/factory/worker.js";
import { sweepPendingPublications } from "../src/factory/review.js";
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

/** A doc writer whose first `setContent` calls fail (a crash mid-publication). */
function flakyWriter(base: DocWriter, failures: number): DocWriter & { failed: number } {
  const w = {
    ...base,
    failed: 0,
    async setContent(...args: Parameters<DocWriter["setContent"]>) {
      if (w.failed < failures) {
        w.failed++;
        throw new Error("simulated crash before the body landed");
      }
      return base.setContent(...args);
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

  const created = await http(owner, "POST", "/factories", {
    vaultId: vault,
    name: "Weekly update",
    outputFolderId: updates,
    ownerUserId: factoryOwner.userId,
    recipe: { instructions: "Summarise.", sourceSelector: { docIds: [alpha, secret] }, outputTemplate: TEMPLATE },
  });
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

    expect(await sweepPendingPublications({ docWriter })).toBe(1);
    expect(await sweepPendingPublications({ docWriter })).toBe(0);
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
    // Racing submits with one key: still one row.
    const race = await Promise.all(
      Array.from({ length: 5 }, () => mcp(f.memberToken, "submit_factory_request", { factoryId: f.factoryId, idempotencyKey: "r" })),
    );
    expect(new Set(race.map((r) => r.data.request.id)).size).toBe(1);
    expect(race.filter((r) => r.data.created)).toHaveLength(1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM factory_requests");
    expect(rows[0].n).toBe(2);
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
    // An admin can.
    expect((await http(f.admin, "POST", `/factories/${f.factoryId}/recipes`, recipe)).status).toBe(201);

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
