import { createHash } from "node:crypto";
import type pg from "pg";
import { CHUNKER_VERSION, chunkMarkdown, type Chunk } from "@noam/contracts/chunks";
import { pool as defaultPool } from "../db/pool.js";
import { pgText } from "../db/text.js";
import { publishedRelPath } from "../knowledge/base.js";
import { extractDocText } from "./indexer.js";

/**
 * The passage index (migration 062): every note cut into heading-aware chunks
 * by `@noam/contracts/chunks`, once per READING.
 *
 *   live      the note's current text, re-chunked by the indexer on each edit
 *             (`indexer.ts indexDocOnce`, inside its transaction);
 *   approved  the text of its current approval, re-chunked when an approval
 *             is recorded and whenever the indexer sees it change.
 *
 * A re-chunk is a DIFF per (doc_id, reading): a chunk whose id and content
 * hash are unchanged keeps its row, and so its `embedding`; a new or changed
 * chunk is written with `embedding = NULL`; a chunk that is gone is deleted.
 * Nothing here embeds (`embedding-worker.ts` does, from `embedding_state`).
 * Chunks never decide who reads what: every search over them starts from a
 * readable set (`chunk-search.ts`, `chunk-vector-search.ts`).
 */

type Queryable = Pick<pg.Pool, "query">;
type TransactionalQueryable = Queryable & Partial<Pick<pg.Pool, "connect">>;

export type ChunkReading = "live" | "approved";

export function revisionOfText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stem(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}

/** The live title, as note_index derives it. */
export function liveTitleOf(note: { title: string | null; rel_path: string }): string {
  return pgText(note.title ?? stem(note.rel_path));
}

/**
 * The approved reading's title: the file name the page had when it was
 * approved (`publishedRelPath`), so a published-only reader never learns a
 * rename made since, as on the knowledge base routes. An approval older than
 * `note_approvals.rel_path` gets NO title: the live one may be an unpublished
 * rename, and the chunks' heading paths are what search shows and matches.
 */
/** {@link approvedTitleOf} in SQL, over a `note_approvals` row aliased `a` (Postgres text holds no NUL). */
export function approvedTitleSql(a = "a"): string {
  return `CASE WHEN ${a}.rel_path IS NULL THEN ''
               ELSE regexp_replace(regexp_replace(${a}.rel_path, '^.*/', ''), '\\.[^.]+$', '') END`;
}

export function approvedTitleOf(
  note: { title: string | null; rel_path: string },
  approvalRelPath: string | null,
): string {
  if (!approvalRelPath) return "";
  return pgText(stem(publishedRelPath(note.rel_path, approvalRelPath)));
}

interface StateRow {
  revision: string;
  title: string;
  chunker_version: number;
}

async function readState(db: Queryable, docId: string, reading: ChunkReading): Promise<StateRow | null> {
  const { rows } = await db.query<StateRow>(
    "SELECT revision, title, chunker_version FROM note_chunk_state WHERE doc_id = $1 AND reading = $2",
    [docId, reading],
  );
  return rows[0] ?? null;
}

/**
 * Bring one reading of one note up to `text`. Skips the write when the stored
 * state already names this revision, title and chunker version. Returns true
 * when it re-chunked.
 */
export async function syncReading(
  db: Queryable,
  input: { docId: string; vaultId: string; reading: ChunkReading; text: string; title: string },
): Promise<boolean> {
  const revision = revisionOfText(input.text);
  const state = await readState(db, input.docId, input.reading);
  if (state && state.revision === revision && state.title === input.title && state.chunker_version === CHUNKER_VERSION) {
    return false;
  }
  const { metadata, chunks } = chunkMarkdown(input.text, { title: input.title });
  await writeChunks(db, input, revision, chunks, metadata.type, metadata.tags);
  await db.query(
    `INSERT INTO note_chunk_state (doc_id, reading, vault_id, revision, title, chunker_version, chunk_count, chunked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (doc_id, reading) DO UPDATE
       SET vault_id = EXCLUDED.vault_id, revision = EXCLUDED.revision, title = EXCLUDED.title,
           chunker_version = EXCLUDED.chunker_version, chunk_count = EXCLUDED.chunk_count, chunked_at = now()`,
    [input.docId, input.reading, input.vaultId, revision, input.title, CHUNKER_VERSION, chunks.length],
  );
  return true;
}

async function writeChunks(
  db: Queryable,
  input: { docId: string; vaultId: string; reading: ChunkReading },
  revision: string,
  chunks: Chunk[],
  noteType: string | null,
  tags: string[],
): Promise<void> {
  const ids = chunks.map((c) => c.id);
  if (chunks.length > 0) {
    // One statement for the whole note, BEFORE the stale rows go, so their
    // embeddings can still be carried. An unchanged (id, content hash) keeps
    // its embedding; a new or renamed id whose content hash some existing row
    // of this reading has takes that row's embedding (a duplicate section
    // losing its `~2`, a moved block); anything else is NULL for the embedder.
    await db.query(
      `WITH carry AS (
         SELECT DISTINCT ON (content_hash) content_hash, embedding, embedder_id
           FROM note_chunks
          WHERE doc_id = $1 AND reading = $2 AND embedding IS NOT NULL
          ORDER BY content_hash, chunk_id
       )
       INSERT INTO note_chunks
         (doc_id, reading, chunk_id, vault_id, revision, ordinal, heading_path, block_id, text,
          content_hash, start_offset, end_offset, note_type, tags, embedding, embedder_id, embedding_state)
       SELECT $1, $2, u.chunk_id, $3, $4, u.ordinal, u.heading_path, u.block_id, u.text,
              u.content_hash, u.start_offset, u.end_offset, $5, $6::text[], carry.embedding, carry.embedder_id,
              CASE WHEN carry.embedding IS NULL THEN 'pending' ELSE 'embedded' END
         FROM unnest($7::text[], $8::int[], $9::text[], $10::text[], $11::text[], $12::text[], $13::int[], $14::int[])
           AS u(chunk_id, ordinal, heading_path, block_id, text, content_hash, start_offset, end_offset)
         LEFT JOIN carry ON carry.content_hash = u.content_hash
       ON CONFLICT (doc_id, reading, chunk_id) DO UPDATE
       SET vault_id = EXCLUDED.vault_id,
           revision = EXCLUDED.revision,
           ordinal = EXCLUDED.ordinal,
           heading_path = EXCLUDED.heading_path,
           block_id = EXCLUDED.block_id,
           text = EXCLUDED.text,
           start_offset = EXCLUDED.start_offset,
           end_offset = EXCLUDED.end_offset,
           note_type = EXCLUDED.note_type,
           tags = EXCLUDED.tags,
           -- Same text: keep this row's embedding, or take the one carried by
           -- hash when this row has none (a duplicate whose ~2 copy held it).
           embedding = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                            THEN COALESCE(note_chunks.embedding, EXCLUDED.embedding)
                            ELSE EXCLUDED.embedding END,
           embedder_id = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                                   AND note_chunks.embedding IS NOT NULL
                              THEN note_chunks.embedder_id ELSE EXCLUDED.embedder_id END,
           -- The embedding worker's state (migration 064) follows the same rule:
           -- same text keeps it (or becomes embedded by the carried vector), new
           -- text starts over as pending (or embedded, when one was carried).
           embedding_state = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                                  THEN CASE WHEN note_chunks.embedding IS NULL AND EXCLUDED.embedding IS NOT NULL
                                            THEN 'embedded' ELSE note_chunks.embedding_state END
                                  ELSE EXCLUDED.embedding_state END,
           embedding_attempts = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                                     THEN note_chunks.embedding_attempts ELSE 0 END,
           embedding_next_retry_at = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                                          THEN note_chunks.embedding_next_retry_at END,
           embedding_error = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                                  THEN note_chunks.embedding_error END,
           embedding_policy_key = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                                       THEN note_chunks.embedding_policy_key END,
           content_hash = EXCLUDED.content_hash,
           updated_at = CASE WHEN note_chunks.content_hash = EXCLUDED.content_hash
                             THEN note_chunks.updated_at ELSE now() END`,
      [
        input.docId,
        input.reading,
        input.vaultId,
        revision,
        noteType === null ? null : pgText(noteType),
        tags.map(pgText),
        ids,
        chunks.map((c) => c.ordinal),
        chunks.map((c) => pgText(c.heading)),
        chunks.map((c) => c.blockId),
        chunks.map((c) => pgText(c.text)),
        chunks.map((c) => c.contentHash),
        chunks.map((c) => c.startOffset),
        chunks.map((c) => c.endOffset),
      ],
    );
  }
  await db.query("DELETE FROM note_chunks WHERE doc_id = $1 AND reading = $2 AND NOT (chunk_id = ANY($3::text[]))", [
    input.docId,
    input.reading,
    ids,
  ]);
}

export async function dropReading(db: Queryable, docId: string, reading: ChunkReading): Promise<void> {
  await db.query("DELETE FROM note_chunks WHERE doc_id = $1 AND reading = $2", [docId, reading]);
  await db.query("DELETE FROM note_chunk_state WHERE doc_id = $1 AND reading = $2", [docId, reading]);
}

/**
 * The approved reading follows the note's current approval (its newest
 * note_approvals row, the only source of "approved"); with none, it is dropped.
 */
export async function syncApprovedReading(
  db: Queryable,
  note: { id: string; vault_id: string; title: string | null; rel_path: string },
): Promise<boolean> {
  const { rows } = await db.query<{ id: string; revision: string; rel_path: string | null }>(
    "SELECT id, revision, rel_path FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1",
    [note.id],
  );
  const approval = rows[0];
  if (!approval) {
    await dropReading(db, note.id, "approved");
    return false;
  }
  const title = approvedTitleOf(note, approval.rel_path);
  // The indexer calls this on every edit: only fetch the approved text when
  // the stored reading is not already of it.
  const state = await readState(db, note.id, "approved");
  if (state && state.revision === approval.revision && state.title === title && state.chunker_version === CHUNKER_VERSION) {
    return false;
  }
  const { rows: text } = await db.query<{ content: string }>("SELECT content FROM note_approvals WHERE id = $1", [
    approval.id,
  ]);
  return syncReading(db, { docId: note.id, vaultId: note.vault_id, reading: "approved", text: text[0].content, title });
}

/** Delete every chunk of these notes (soft or hard delete, see `purgeNoteIndex`). */
export async function purgeNoteChunks(docIds: string[], db: Queryable = defaultPool): Promise<void> {
  if (docIds.length === 0) return;
  await db.query("DELETE FROM note_chunks WHERE doc_id = ANY($1::text[])", [docIds]);
  await db.query("DELETE FROM note_chunk_state WHERE doc_id = ANY($1::text[])", [docIds]);
}

async function inTransaction<T>(db: TransactionalQueryable, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  if (!db.connect) return fn(db);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Chunk both readings of one note now, from its stored Yjs state and its
 * current approval. Holds the note row's lock (as the indexer does), so it
 * never interleaves with an index of the same note. A note that is gone or
 * deleted has its chunks dropped. Used by the backfill and after an approval.
 */
export async function chunkDoc(
  docId: string,
  db: TransactionalQueryable = defaultPool,
): Promise<{ live: boolean; approved: boolean } | null> {
  return inTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; vault_id: string; title: string | null; rel_path: string }>(
      "SELECT id, vault_id, title, rel_path FROM notes WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
      [docId],
    );
    const note = rows[0];
    if (!note) {
      await purgeNoteChunks([docId], tx);
      return null;
    }
    const text = await extractDocText(docId, tx);
    const live = await syncReading(tx, {
      docId,
      vaultId: note.vault_id,
      reading: "live",
      text,
      title: liveTitleOf(note),
    });
    const approved = await syncApprovedReading(tx, note);
    return { live, approved };
  });
}
