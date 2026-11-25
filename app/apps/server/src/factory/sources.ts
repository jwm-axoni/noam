import type pg from "pg";
import { pool } from "../db/pool.js";
import { currentApproval } from "../approvals/store.js";
import { createKnowledgeQuery, type KnowledgeQuery } from "../knowledge/query.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import { effectivePermission } from "../permissions/resolver.js";
import { agentGrantPermission } from "../permissions/agent-grants.js";
import type { FactorySourceDoc } from "./generator.js";

/**
 * Reading a factory's sources — always AS THE FACTORY OWNER.
 *
 * Both halves of the selector go through the resolver for the owner:
 *   - `query` runs `query_knowledge`'s engine with the owner as the actor, so
 *     its candidate set is the owner's readable set before any filter runs;
 *   - every doc, explicit or queried, is then checked again with
 *     `effectivePermission(owner, docId)` right before its text is read.
 * The second check is not redundant: an explicit `docIds` entry never went
 * through the query's readable set, and access can change between the two.
 * A doc the owner cannot read is SKIPPED (counted, never read, never traced).
 */

export const MAX_FACTORY_SOURCES = 50;

export interface SourceSelector {
  /** A `query_knowledge` query (vaultId implied by the factory). */
  query?: KnowledgeQuery;
  /** Explicit notes, read in this order before any query results. */
  docIds?: string[];
  /** Cap on sources read per run (default and max 50). */
  maxSources?: number;
}

export class SourceReadError extends Error {}

export const RUN_AS_INACTIVE_MESSAGE = "This factory runs as an agent that is no longer active";

/**
 * Is `participantId` still a LIVE agent of the org that owns `vaultId`? The one
 * liveness test for a factory's run-as agent, used when its sources are read,
 * again right before its draft is committed (worker.ts), and before a draft
 * built under it is approved or published (review.ts): deactivation can land
 * at any point between those steps. With `lock`, the participant row is held
 * `FOR SHARE` for the rest of the caller's transaction, so a concurrent
 * deactivation waits until that transaction is over and the next check sees it.
 */
export async function runAsIsLive(
  participantId: string,
  vaultId: string,
  db: Pick<pg.PoolClient, "query"> = pool,
  opts: { lock?: boolean } = {},
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM participants p JOIN vaults v ON v.organization_id = p.organization_id
      WHERE p.id = $1 AND v.id = $2 AND p.kind = 'agent' AND p.deactivated_at IS NULL
      ${opts.lock ? "FOR SHARE OF p" : ""}`,
    [participantId, vaultId],
  );
  return Boolean(rows[0]);
}

interface NoteRow {
  id: string;
  rel_path: string;
  title: string | null;
}

function stem(relPath: string): string {
  return (relPath.split("/").pop() ?? relPath).replace(/\.[^.]+$/, "");
}

export async function readFactorySources(params: {
  ownerUserId: string | null;
  vaultId: string;
  /** Notes under this folder path are never picked up by the QUERY (no feedback loop). */
  outputFolderPath: string | null;
  selector: SourceSelector;
  docWriter: DocWriter;
  /**
   * The agent participant the factory runs AS (migration 041), or null. When
   * set, a source must ALSO be reachable by that agent's Access grants: the
   * read is min(owner, agent), so naming an agent only ever narrows. A run-as
   * agent that is no longer live fails the read closed rather than quietly
   * falling back to the owner alone.
   */
  runAsParticipantId?: string | null;
}): Promise<{ sources: FactorySourceDoc[]; skipped: number }> {
  const owner = params.ownerUserId;
  if (!owner) throw new SourceReadError("This factory has no owner, so it cannot read anything");
  const runAs = params.runAsParticipantId ?? null;
  if (runAs && !(await runAsIsLive(runAs, params.vaultId))) {
    throw new SourceReadError(RUN_AS_INACTIVE_MESSAGE);
  }
  const cap = Math.min(params.selector.maxSources ?? MAX_FACTORY_SOURCES, MAX_FACTORY_SOURCES);

  const outputPrefix = params.outputFolderPath ? `${params.outputFolderPath.toLowerCase()}/` : null;
  const sources: FactorySourceDoc[] = [];
  const seen = new Set<string>();
  let skipped = 0;

  /**
   * Read one candidate if it is eligible. The cap counts SOURCES READ, never
   * candidates: an excluded or unreadable candidate does not use up a slot, so
   * the caller keeps going until the cap is filled or the candidates run out.
   */
  async function consider(docId: string, fromQuery: boolean): Promise<void> {
    if (seen.has(docId)) return;
    seen.add(docId);
    const { rows } = await pool.query<NoteRow>(
      `SELECT id, rel_path, title FROM notes
        WHERE id = $1 AND vault_id = $2 AND deleted_at IS NULL`,
      [docId, params.vaultId],
    );
    const note = rows[0];
    if (!note) {
      skipped++;
      return;
    }
    if (fromQuery && outputPrefix && note.rel_path.toLowerCase().startsWith(outputPrefix)) {
      return; // the factory's own past output is not a source for its next run
    }
    if ((await effectivePermission(owner!, docId)) === "none") {
      skipped++;
      return;
    }
    if (runAs && (await agentGrantPermission(runAs, docId)) === "none") {
      skipped++;
      return;
    }
    const live = await params.docWriter.readContent(params.vaultId, docId);
    const revision = revisionOf(live);
    const approval = await currentApproval(docId);
    sources.push({
      docId,
      relPath: note.rel_path,
      title: note.title && note.title !== note.rel_path ? note.title : stem(note.rel_path),
      revision,
      approvalStatus: !approval ? "none" : approval.revision === revision ? "approved" : "draft",
      approvedRevision: approval?.revision ?? null,
      usedText: approval ? "approved" : "live",
      text: approval ? approval.content : live,
    });
  }

  for (const id of params.selector.docIds ?? []) {
    if (sources.length >= cap) break;
    await consider(id, false);
  }
  if (params.selector.query && sources.length < cap) {
    const run = createKnowledgeQuery({ actorId: owner, vaultId: params.vaultId });
    let cursor: string | undefined;
    // Page until the cap is filled with ELIGIBLE sources or the query is
    // exhausted: prior outputs under the output folder are dropped here, so
    // capping the candidate list first would let them crowd out real sources.
    do {
      const page = await run({
        ...params.selector.query,
        page: { limit: 50, ...(cursor ? { cursor } : {}) },
      });
      for (const item of page.items) {
        if (sources.length >= cap) break;
        await consider(item.docId, true);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor && sources.length < cap);
  }

  return { sources, skipped };
}
