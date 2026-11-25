import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { createFactoryWorker } from "../src/factory/worker.js";
import { testAppDeps } from "./helpers/app.js";
import { signIn, signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedDeny, seedFolder, seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Session 4 acceptance, server half: a weekly project update factory, run with
 * NO client connected (the doc writer's detached path is the only writer, as
 * it is when every desktop app is closed).
 *
 *   submit via MCP → kill the worker after it read its sources → a new worker
 *   takes the request over as attempt 2 → one draft → a reviewer on another
 *   session traces every source and approves the exact revision → one note,
 *   one receipt, a second approve refused → a second request is rejected and
 *   saved as an eval case → a new recipe version passes it → rollback re-pins
 *   the old version and the next request runs it → pause holds the queue and
 *   resume drains it → an idempotent re-submit never enqueues twice.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}

const docWriter = createDocWriter(serverWithNoLiveDocs());
const app = createApp(testAppDeps({ docWriter }));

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

const ALPHA = "# Alpha\n\nDelivery for Sample Co is on track; the pilot ships Friday.\n";
const BETA_APPROVED = "# Beta\n\nDelivery slipped one week while the vendor contract is signed.\n";
const BETA_EDITED = "# Beta\n\nDelivery slipped two weeks. (unreviewed edit)\n";
const GAMMA = "# Gamma\n\nDelivery has no open risks yet.\n";
const HIDDEN = "# Hidden\n\nDelivery secret: the owner must never read this.\n";

const TEMPLATE_V1 =
  "# {{factory}} {{week}}\n\n{{instructions}}\n\n## Status ({{source_count}} sources)\n\n{{sources}}\n";
const TEMPLATE_V2 = `${TEMPLATE_V1}\n## Risks\n\n{{inputs.risks}}\n`;

async function fixture() {
  const owner = await signUp(`owner-${crypto.randomUUID()}@example.com`, undefined, "Olivia Owner");
  const reviewerAccount = await signUp(`reviewer-${crypto.randomUUID()}@example.com`, undefined, "Rae Reviewer");
  const member = await signUp(`member-${crypto.randomUUID()}@example.com`, undefined, "Max Member");
  const org = await seedOrg("Sample Co", `sample-${crypto.randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, reviewerAccount.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org, "Delivery");
  await seedFolder(vault, null, "Projects", "Projects", owner.userId);
  const updates = await seedFolder(vault, null, "Updates", "Updates", owner.userId);

  const ownerToken = (await createMcpToken({ userId: owner.userId, organizationId: org }, "owner")).token;
  const memberToken = (await createMcpToken({ userId: member.userId, organizationId: org }, "member")).token;

  const note = async (relPath: string, content: string) => {
    const r = await mcp(ownerToken, "create_note", { vaultId: vault, relPath, content });
    if (r.isError) throw new Error(r.text);
    return r.data.docId as string;
  };
  const alpha = await note("Projects/Alpha.md", ALPHA);
  const beta = await note("Projects/Beta.md", BETA_APPROVED);
  const gamma = await note("Projects/Gamma.md", GAMMA);
  const hidden = await note("Projects/Hidden.md", HIDDEN);
  // The factory owner is denied this one note: the factory must never read it.
  await seedDeny(org, "file", hidden, owner.userId);

  // Alpha approved as is; Beta approved, then edited past its approval (draft).
  for (const docId of [alpha, beta]) {
    const read = await mcp(ownerToken, "read_note", { docId });
    const ok = await http(owner, "POST", `/notes/${docId}/approvals`, { expectedRevision: read.data.revision });
    expect(ok.status).toBe(201);
  }
  const edit = await mcp(ownerToken, "update_note", { docId: beta, content: BETA_EDITED });
  expect(edit.isError, edit.text).toBe(false);

  // The reviewer works from ANOTHER session (another device): a fresh sign-in.
  const reviewer = await signIn(reviewerAccount.email);

  return { owner, reviewer, member, org, vault, updates, ownerToken, memberToken, alpha, beta, gamma, hidden };
}

describe("factory acceptance: weekly project update, no client connected", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  it("runs, survives a worker restart, is reviewed exactly once and improves through an eval case", async () => {
    const f = await fixture();

    // ── a manager creates the factory with recipe v1 (auto-pinned) ─────────
    const created = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault,
      name: "Weekly update",
      outputFolderId: f.updates,
      recipe: {
        instructions: "Summarise this week's delivery status for the team.",
        sourceSelector: {
          docIds: [f.hidden],
          query: { text: "Delivery", consistency: "allow-stale" },
        },
        outputTemplate: TEMPLATE_V1,
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const factoryId = created.body.factory.id as string;
    expect(created.body.factory.pinnedVersion).toBe(1);

    // ── submit via MCP; an idempotent re-submit does not enqueue twice ─────
    const listed = await mcp(f.memberToken, "list_factories", { vaultId: f.vault });
    expect(listed.data.factories.map((x: any) => x.id)).toEqual([factoryId]);
    const sub = await mcp(f.memberToken, "submit_factory_request", {
      factoryId,
      inputs: { title: "Week 48 update", risks: "None reported." },
      idempotencyKey: "2026-W48",
    });
    expect(sub.isError, sub.text).toBe(false);
    expect(sub.data.created).toBe(true);
    expect(sub.data.request).toMatchObject({ status: "queued", submittedVia: "mcp" });
    const requestId = sub.data.request.id as string;
    const again = await mcp(f.memberToken, "submit_factory_request", {
      factoryId,
      inputs: { risks: "None reported.", title: "Week 48 update" },
      idempotencyKey: "2026-W48",
    });
    expect(again.data).toMatchObject({ created: false, request: { id: requestId } });
    const { rows: queued } = await pool.query("SELECT id FROM factory_requests WHERE factory_id = $1", [factoryId]);
    expect(queued).toHaveLength(1);

    // ── worker A claims, reads its sources, and is killed before the draft ─
    const reached = gate();
    const release = gate();
    const workerA = createFactoryWorker({
      docWriter,
      workerId: "worker-a",
      leaseSeconds: 1,
      hooks: {
        afterSourcesRead: async () => {
          reached.open();
          await release.opened;
        },
      },
    });
    const runA = workerA.runOnce();
    await reached.opened;
    workerA.kill();
    release.open(); // even once it wakes, the killed attempt writes nothing
    expect(await runA).toBe("killed");

    const midRun = await mcp(f.memberToken, "get_factory_request", { requestId });
    expect(midRun.data.request).toMatchObject({ status: "running", attemptCount: 1 });
    expect(midRun.data.attempts).toHaveLength(1);
    expect(midRun.data.attempts[0]).toMatchObject({ workerId: "worker-a", step: "sources_read", status: "running" });
    expect(midRun.data.draft).toBeNull();

    // ── a new worker takes the request over once the lease expires ─────────
    const workerB = createFactoryWorker({ docWriter, workerId: "worker-b", leaseSeconds: 30 });
    expect(await workerB.runOnce()).toBe("idle"); // lease still held by the dead worker
    await sleep(1_200);
    expect(await workerB.runOnce()).toBe("draft_ready");

    const { rows: drafts } = await pool.query("SELECT id FROM factory_drafts WHERE request_id = $1", [requestId]);
    expect(drafts).toHaveLength(1);

    // ── the reviewer (another session) traces every source ─────────────────
    const trace = await http(f.reviewer, "GET", `/factories/${factoryId}/requests/${requestId}`);
    expect(trace.status).toBe(200);
    expect(trace.body.request).toMatchObject({ status: "draft_ready", attemptCount: 2, recipeVersion: 1 });
    expect(trace.body.attempts.map((a: any) => [a.attemptNumber, a.workerId, a.status, a.recipeVersion])).toEqual([
      [1, "worker-a", "abandoned", 1],
      [2, "worker-b", "succeeded", 1],
    ]);
    expect(trace.body.draft.attemptNumber).toBe(2);
    const bySource = Object.fromEntries(trace.body.sources.map((s: any) => [s.docId, s]));
    expect(Object.keys(bySource).sort()).toEqual([f.alpha, f.beta, f.gamma].sort());
    expect(bySource[f.alpha]).toMatchObject({
      revision: revisionOf(ALPHA),
      approvalStatus: "approved",
      approvedRevision: revisionOf(ALPHA),
      usedText: "approved",
      relPath: "Projects/Alpha.md",
      restricted: false,
    });
    expect(bySource[f.beta]).toMatchObject({
      revision: revisionOf(BETA_EDITED),
      approvalStatus: "draft",
      approvedRevision: revisionOf(BETA_APPROVED),
      usedText: "approved",
    });
    expect(bySource[f.gamma]).toMatchObject({ revision: revisionOf(GAMMA), approvalStatus: "none", usedText: "live" });
    // The owner was denied Hidden: skipped, never read, never traced.
    expect(trace.body.attempts[1].skippedSources).toBe(1);
    expect(trace.body.attempts[1].sources.map((s: any) => s.docId)).not.toContain(f.hidden);

    const draft = trace.body.draft;
    expect(draft.revision).toBe(revisionOf(draft.content));
    expect(draft.content).toContain("[[Alpha]]");
    expect(draft.content).toContain("the pilot ships Friday");
    expect(draft.content).toContain("slipped one week"); // Beta's APPROVED text…
    expect(draft.content).not.toContain("unreviewed edit"); // …not the unreviewed edit
    expect(draft.content).not.toContain("secret");

    // ── a stale review is refused; the exact revision is approved once ─────
    const stale = await http(f.reviewer, "POST", `/factories/${factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: revisionOf("something else"),
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "revision_conflict", currentRevision: draft.revision });

    const approved = await http(f.reviewer, "POST", `/factories/${factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: draft.revision,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.receipt).toMatchObject({ status: "published", revision: draft.revision });

    const twice = await http(f.reviewer, "POST", `/factories/${factoryId}/requests/${requestId}/reviews`, {
      decision: "approve",
      expectedRevision: draft.revision,
    });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe("already_reviewed");

    const { rows: published } = await pool.query<{ id: string; rel_path: string; created_by: string }>(
      "SELECT id, rel_path, created_by FROM notes WHERE folder_id = $1 AND deleted_at IS NULL",
      [f.updates],
    );
    expect(published).toHaveLength(1);
    expect(published[0].rel_path).toBe(`Updates/Week 48 update (${requestId.slice(0, 8)}).md`);
    expect(published[0].created_by).toBe(f.reviewer.userId);
    expect(await docWriter.readContent(f.vault, published[0].id)).toBe(draft.content);
    const { rows: receipts } = await pool.query("SELECT * FROM factory_receipts WHERE request_id = $1", [requestId]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      note_id: published[0].id,
      revision: draft.revision,
      recipe_version: 1,
      status: "published",
    });
    expect(receipts[0].sources).toHaveLength(3);

    const finalTrace = await mcp(f.memberToken, "get_factory_request", { requestId });
    expect(finalTrace.data.request.status).toBe("approved");
    expect(finalTrace.data.review).toMatchObject({ decision: "approve", draftRevision: draft.revision });
    expect(finalTrace.data.receipt).toMatchObject({ noteId: published[0].id, recipeVersion: 1 });

    // ── a second request is rejected and becomes an eval case ──────────────
    const second = await http(f.member, "POST", `/factories/${factoryId}/requests`, {
      inputs: { title: "Week 49 update", risks: "Vendor contract unsigned." },
      via: "ui",
    });
    expect(second.status).toBe(201);
    const secondId = second.body.request.id as string;
    expect(await workerB.runOnce()).toBe("draft_ready");
    const secondTrace = await http(f.reviewer, "GET", `/factories/${factoryId}/requests/${secondId}`);
    const rejected = await http(f.reviewer, "POST", `/factories/${factoryId}/requests/${secondId}/reviews`, {
      decision: "reject",
      expectedRevision: secondTrace.body.draft.revision,
      reason: "The update has no risks section.",
    });
    expect(rejected.status).toBe(201);
    const evalCase = await http(f.reviewer, "POST", `/factories/${factoryId}/requests/${secondId}/eval-case`, {
      expected: { mustInclude: ["## Risks", "Vendor contract unsigned."] },
    });
    expect(evalCase.status, JSON.stringify(evalCase.body)).toBe(201);
    expect(evalCase.body).toMatchObject({ reason: "The update has no risks section.", recipeVersion: 1 });

    // ── recipe v2 is published (not pinned) and its eval run reports the case
    const v2 = await http(f.owner, "POST", `/factories/${factoryId}/recipes`, {
      instructions: "Summarise this week's delivery status for the team, then the risks.",
      sourceSelector: { query: { text: "Delivery", consistency: "allow-stale" } },
      outputTemplate: TEMPLATE_V2,
    });
    expect(v2.status).toBe(201);
    expect(v2.body).toEqual({ version: 2, pinned: false });
    const runV2 = await http(f.reviewer, "POST", `/factories/${factoryId}/recipes/2/eval-runs`);
    expect(runV2.status).toBe(201);
    expect(runV2.body).toMatchObject({ version: 2, passed: 1, failed: 0 });
    expect(runV2.body.results[0]).toMatchObject({ caseId: evalCase.body.id, passed: true, failures: [] });
    const runV1 = await http(f.reviewer, "POST", `/factories/${factoryId}/recipes/1/eval-runs`);
    expect(runV1.body).toMatchObject({ version: 1, passed: 0, failed: 1 });
    expect(runV1.body.results[0].failures.map((x: any) => x.check)).toEqual([
      "mustInclude",
      "mustInclude",
      "differsFromRejected",
    ]);
    // A dry run: no request, no draft, no note.
    const { rows: counts } = await pool.query<{ r: string; d: string; n: string }>(
      `SELECT (SELECT count(*) FROM factory_requests WHERE factory_id = $1) AS r,
              (SELECT count(*) FROM factory_drafts d JOIN factory_requests q ON q.id = d.request_id WHERE q.factory_id = $1) AS d,
              (SELECT count(*) FROM notes WHERE folder_id = $2) AS n`,
      [factoryId, f.updates],
    );
    expect(counts[0]).toEqual({ r: "2", d: "2", n: "1" });

    // ── pin v2, then roll back to v1: the next request runs v1 ─────────────
    expect((await http(f.owner, "POST", `/factories/${factoryId}/pin`, { version: 2 })).body).toMatchObject({
      version: 2,
      kind: "pin",
      previous: 1,
    });
    const onV2 = await http(f.member, "POST", `/factories/${factoryId}/requests`, { inputs: { risks: "Low." } });
    expect(await workerB.runOnce()).toBe("draft_ready");
    const onV2Trace = await http(f.reviewer, "GET", `/factories/${factoryId}/requests/${onV2.body.request.id}`);
    expect(onV2Trace.body.draft).toMatchObject({ recipeVersion: 2 });
    expect(onV2Trace.body.draft.content).toContain("## Risks\n\nLow.");

    const rollback = await http(f.owner, "POST", `/factories/${factoryId}/pin`, { version: 1 });
    expect(rollback.body).toMatchObject({ version: 1, kind: "rollback", previous: 2 });
    const onV1 = await http(f.member, "POST", `/factories/${factoryId}/requests`, { inputs: { risks: "Low." } });
    expect(await workerB.runOnce()).toBe("draft_ready");
    const onV1Trace = await http(f.reviewer, "GET", `/factories/${factoryId}/requests/${onV1.body.request.id}`);
    expect(onV1Trace.body.request.recipeVersion).toBe(1);
    expect(onV1Trace.body.attempts[0].recipeVersion).toBe(1);
    expect(onV1Trace.body.draft.content).not.toContain("## Risks");
    const detail = await http(f.owner, "GET", `/factories/${factoryId}`);
    expect(detail.body.pins.map((p: any) => [p.version, p.kind])).toEqual([
      [1, "pin"],
      [2, "pin"],
      [1, "rollback"],
    ]);
    expect(detail.body.recipes.map((r: any) => r.version)).toEqual([1, 2]);

    // ── pause holds the queue; resume drains it ────────────────────────────
    expect((await http(f.owner, "POST", `/factories/${factoryId}/pause`)).body.factory.status).toBe("paused");
    const held = await mcp(f.memberToken, "submit_factory_request", { factoryId, idempotencyKey: "held" });
    expect(held.data.request.status).toBe("queued");
    expect(await workerB.runOnce()).toBe("idle");
    expect((await mcp(f.memberToken, "get_factory_request", { requestId: held.data.request.id })).data.request.status).toBe(
      "queued",
    );
    await http(f.owner, "POST", `/factories/${factoryId}/resume`);
    expect(await workerB.runOnce()).toBe("draft_ready");
    expect(await workerB.runOnce()).toBe("idle");
    expect((await mcp(f.memberToken, "get_factory_request", { requestId: held.data.request.id })).data.request.status).toBe(
      "draft_ready",
    );
  });
});
