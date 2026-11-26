// ============================================================================
//  DEMO FACTORY RUNS — gives the showcase's two factories something to review.
//
//  showcase.ts creates "Policy draft" and "Weekly digest" with no recipe, so
//  the Factory review page opened on an empty sidebar list. This publishes a
//  recipe for each (v1 pins itself), submits a handful of requests the way the
//  web's New request form does, runs them through the real worker (so every
//  draft has its attempt, sources and revision like a production run), and
//  then approves and rejects a few through the real review path. The result is
//  all three groups on the page: To review, In progress is left to whatever a
//  person submits next, and Done holds an approved and a rejected request.
//
//  Generic sample data only.
// ============================================================================

import { randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";

import { pool } from "../../src/db/pool.js";
import { createDocWriter } from "../../src/mcp/doc-writer.js";
import { createFactoryWorker } from "../../src/factory/worker.js";
import {
  publishRecipe,
  requireFactory,
  submitRequest,
} from "../../src/factory/store.js";
import { reviewRequest } from "../../src/factory/review.js";
import type { SyncContext } from "../../src/sync/hocuspocus.js";

interface Plan {
  factory: string;
  instructions: string;
  template: string;
  sources: string[];
  requests: Array<{
    title: string;
    decision?: "approve" | "reject";
    reason?: string;
    /** Backdate the review and publication. */ hoursAgo?: number;
  }>;
}

const PLANS: Plan[] = [
  {
    factory: "Policy draft",
    instructions:
      "Draft a policy update from the current approved HR policies. Keep the plain-words tone.",
    template:
      "# {{inputs.title}}\n\n{{instructions}}\n\n## Built from ({{source_count}} sources)\n\n{{sources}}\n\n## Related\n\n{{links}}\n",
    sources: [
      "HR/Policies/Expense reimbursement.md",
      "HR/Policies/Remote work.md",
      "HR/Policies/Working hours.md",
    ],
    requests: [
      { title: "Remote work FAQ", decision: "approve", hoursAgo: 72 },
      {
        title: "Contractor onboarding",
        decision: "reject",
        reason: "Contractors follow the vendor process, not HR onboarding.",
        hoursAgo: 48,
      },
      { title: "Travel policy refresh" },
      { title: "Holiday calendar 2027" },
    ],
  },
  {
    factory: "Weekly digest",
    instructions:
      "Summarise what changed in projects and decisions this week, one line each.",
    template: "# Weekly digest {{week}}\n\n{{instructions}}\n\n{{sources}}\n",
    sources: [
      "Engineering/Projects/Website redesign.md",
      "Engineering/Projects/Mobile app beta.md",
      "Engineering/Decisions/Weekly release train.md",
    ],
    requests: [
      { title: "Week 47 digest", decision: "approve", hoursAgo: 4 },
      { title: "Week 48 digest" },
    ],
  },
];

function noLiveDocs(): Server<SyncContext> {
  return {
    hocuspocus: { documents: new Map() },
  } as unknown as Server<SyncContext>;
}

export async function seedFactoryRuns(input: {
  vaultId: string;
  ownerId: string;
  docIdByPath: Map<string, string>;
}): Promise<{ drafts: number; reviewed: number }> {
  const docWriter = createDocWriter(noLiveDocs());
  const worker = createFactoryWorker({
    docWriter,
    workerId: "demo-seed",
    heartbeat: false,
  });
  const toReview: Array<{
    factoryId: string;
    requestId: string;
    decision: "approve" | "reject";
    reason?: string;
    hoursAgo?: number;
  }> = [];
  const requestIds: string[] = [];

  for (const plan of PLANS) {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM factories WHERE vault_id = $1 AND name = $2",
      [input.vaultId, plan.factory],
    );
    if (!rows[0]) continue;
    const factory = await requireFactory(rows[0].id);
    const docIds = plan.sources
      .map((p) => input.docIdByPath.get(p))
      .filter((d): d is string => !!d);
    if (docIds.length === 0) continue;
    await publishRecipe({
      factoryId: factory.id,
      instructions: plan.instructions,
      sourceSelector: { docIds },
      outputTemplate: plan.template,
      userId: input.ownerId,
    });
    for (const r of plan.requests) {
      const { request } = await submitRequest({
        factory,
        userId: input.ownerId,
        via: "ui",
        inputs: { title: r.title },
        idempotencyKey: randomUUID(),
      });
      requestIds.push(request.id);
      if (r.decision) {
        toReview.push({
          factoryId: factory.id,
          requestId: request.id,
          decision: r.decision,
          reason: r.reason,
          hoursAgo: r.hoursAgo,
        });
      }
    }
  }

  // Run them through the worker. A preview server with FACTORY_WORKER=on may
  // claim some first; either way, wait until none is queued or running.
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM factory_requests WHERE id = ANY($1) AND status IN ('queued','running')",
      [requestIds],
    );
    if (!rows[0]?.n) break;
    if (Date.now() > deadline)
      throw new Error("demo factory requests did not finish within 60 s");
    const outcome = await worker.runOnce();
    if (outcome === "idle") await new Promise((r) => setTimeout(r, 250));
  }

  let reviewed = 0;
  for (const r of toReview) {
    const { rows } = await pool.query<{ revision: string }>(
      "SELECT revision FROM factory_drafts WHERE request_id = $1",
      [r.requestId],
    );
    if (!rows[0]) continue;
    await reviewRequest(
      { docWriter },
      {
        factoryId: r.factoryId,
        requestId: r.requestId,
        reviewerId: input.ownerId,
        decision: r.decision,
        expectedRevision: rows[0].revision,
        reason: r.reason,
      },
    );
    reviewed++;
    // Spread the decisions over the past few days, so What's new does not open
    // on two factory outputs from this very second.
    if (r.hoursAgo) {
      const at = new Date(Date.now() - r.hoursAgo * 3_600_000);
      await pool.query(
        "UPDATE factory_reviews SET created_at = $2 WHERE request_id = $1",
        [r.requestId, at],
      );
      await pool.query(
        "UPDATE factory_requests SET created_at = $2::timestamptz - interval '20 minutes', completed_at = $2, updated_at = $2 WHERE id = $1",
        [r.requestId, at],
      );
      const { rows: rc } = await pool.query<{ note_id: string }>(
        "UPDATE factory_receipts SET published_at = $2 WHERE request_id = $1 RETURNING note_id",
        [r.requestId, at],
      );
      if (rc[0]) {
        await pool.query(
          "UPDATE notes SET created_at = $2, last_edited_at = $2 WHERE id = $1",
          [rc[0].note_id, at],
        );
      }
    }
  }
  const { rows: d } = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM factory_drafts WHERE request_id = ANY($1)",
    [requestIds],
  );
  return { drafts: d[0]?.n ?? 0, reviewed };
}
