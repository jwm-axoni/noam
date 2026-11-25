import { pool } from "../db/pool.js";
import { currentApproval } from "../approvals/store.js";
import { createKnowledgeQuery, type KnowledgeQuery } from "../knowledge/query.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import { effectivePermission } from "../permissions/resolver.js";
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
}): Promise<{ sources: FactorySourceDoc[]; skipped: number }> {
  const owner = params.ownerUserId;
  if (!owner) throw new SourceReadError("This factory has no owner, so it cannot read anything");
  const cap = Math.min(params.selector.maxSources ?? MAX_FACTORY_SOURCES, MAX_FACTORY_SOURCES);

  const ordered: string[] = [];
  const seen = new Set<string>();
  const queried = new Set<string>();
  for (const id of params.selector.docIds ?? []) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  if (params.selector.query) {
    const run = createKnowledgeQuery({ actorId: owner, vaultId: params.vaultId });
    let cursor: string | undefined;
    do {
      const remaining = cap - ordered.length;
      if (remaining <= 0) break;
      const page = await run({
        ...params.selector.query,
        page: { limit: Math.min(50, Math.max(remaining, 1)), ...(cursor ? { cursor } : {}) },
      });
      for (const item of page.items) {
        if (seen.has(item.docId)) continue;
        seen.add(item.docId);
        ordered.push(item.docId);
        queried.add(item.docId);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  const outputPrefix = params.outputFolderPath ? `${params.outputFolderPath.toLowerCase()}/` : null;
  const sources: FactorySourceDoc[] = [];
  let skipped = 0;
  for (const docId of ordered) {
    if (sources.length >= cap) break;
    const { rows } = await pool.query<NoteRow>(
      `SELECT id, rel_path, title FROM notes
        WHERE id = $1 AND vault_id = $2 AND deleted_at IS NULL`,
      [docId, params.vaultId],
    );
    const note = rows[0];
    if (!note) {
      skipped++;
      continue;
    }
    if (queried.has(docId) && outputPrefix && note.rel_path.toLowerCase().startsWith(outputPrefix)) {
      continue; // the factory's own past output is not a source for its next run
    }
    if ((await effectivePermission(owner, docId)) === "none") {
      skipped++;
      continue;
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
  return { sources, skipped };
}
