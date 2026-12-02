import type pg from "pg";
import { pool } from "../db/pool.js";
import { frontmatterText } from "../knowledge/markdown.js";

/**
 * Note kinds (`noam_kind` frontmatter) that are scaffolding rather than
 * content, and so stay out of listings and feeds:
 *
 *   folder-presentation  a folder's companion note (icon, cover, description)
 *   index                a generated index page (e.g. the demo seed's
 *                        `<Folder>/_Index.md` and `_Vault Index.md`)
 *
 * Skipped by `/recent`, `/types`, `/notes-list` (and its total), `/teams`
 * counts and What's new; `GET /api/notes?flags=hidden` keeps them but flags
 * them `hidden: true` (the web folder tree drops those). NOT by Needs review: a hidden-kind note governance
 * flags still needs a reviewer. Never by filename, since people may name real
 * notes with a leading "_".
 */
export const HIDDEN_NOTE_KINDS: readonly string[] = ["folder-presentation", "index"];

export function isHiddenKind(kind: string | null | undefined): boolean {
  return kind != null && HIDDEN_NOTE_KINDS.includes(kind);
}

/** True when this frontmatter window declares a hidden `noam_kind`. */
export function isHiddenHead(head: string): boolean {
  return isHiddenKind(frontmatterText(head, "noam_kind"));
}

/**
 * Frontmatter window for every frontmatter scan: Rust refuses frontmatter over
 * 64 KiB, so anything shorter must be read whole or its closing fence is cut off.
 */
export const FRONTMATTER_CHARS = 64 * 1024 + 16;
/** Notes per round trip when scanning frontmatter. */
const SCAN_BATCH = 200;

type Queryable = Pick<pg.Pool, "query">;

/**
 * The ids, sorted, split into chunks of `size`. Each chunk is ONE
 * `n.id = ANY(chunk)` query (served by the `notes` primary key), so a scan is
 * `ceil(ids / size)` round trips, each touching at most `size` notes. An SQL
 * keyset over `(n.id COLLATE "C")` had no index behind it, so every batch
 * re-filtered all remaining notes: quadratic in vault size.
 */
export function scanChunks(ids: readonly string[], size: number = SCAN_BATCH): string[][] {
  const sorted = [...ids].sort();
  const chunks: string[][] = [];
  for (let i = 0; i < sorted.length; i += size) chunks.push(sorted.slice(i, i + size));
  return chunks;
}

/**
 * Visit the frontmatter window of every live note among `ids` (in `vaultId`,
 * or any vault when null) that opens with `---` and whose window contains
 * `needle`, or any one of several (a cheap SQL prefilter; the caller's parse
 * decides). Chunked, so memory per round trip stays bounded.
 */
export async function scanHeads(
  ids: readonly string[],
  needle: string | readonly string[],
  visit: (id: string, head: string) => void,
  vaultId: string | null = null,
  db: Queryable = pool,
): Promise<void> {
  const needles = typeof needle === "string" ? [needle] : [...needle];
  for (const chunk of scanChunks(ids)) {
    const { rows } = await db.query<{ id: string; head: string }>(
      `SELECT n.id, left(ni.content, ${FRONTMATTER_CHARS}) AS head
         FROM notes n JOIN note_index ni ON ni.doc_id = n.id
        WHERE ($1::text IS NULL OR n.vault_id = $1) AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND (ni.content LIKE '---%' OR ni.content LIKE E'\\uFEFF---%')
          AND EXISTS (
            SELECT 1 FROM unnest($3::text[]) AS w(needle)
             WHERE strpos(left(ni.content, ${FRONTMATTER_CHARS}), w.needle) > 0
          )`,
      [vaultId, chunk, needles],
    );
    for (const row of rows) visit(row.id, row.head);
  }
}

/** The hidden-kind notes among `ids` (only windows that mention `noam_kind` are parsed). */
export async function hiddenNotesAmong(
  ids: readonly string[],
  vaultId: string | null = null,
  db: Queryable = pool,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  await scanHeads(
    ids,
    "noam_kind",
    (id, head) => {
      if (isHiddenHead(head)) out.add(id);
    },
    vaultId,
    db,
  );
  return out;
}

/**
 * {@link hiddenNotesAmong} for pages read ONLY as published: their kind is the
 * one their CURRENT approval's text declares, never the live draft's, so an
 * unpublished draft that adds or drops `noam_kind` changes nothing for those
 * readers until it is approved.
 */
export async function hiddenPublishedAmong(
  ids: readonly string[],
  vaultId: string | null = null,
  db: Queryable = pool,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const chunk of scanChunks(ids)) {
    const { rows } = await db.query<{ id: string; head: string }>(
      `SELECT n.id, left(ap.content, ${FRONTMATTER_CHARS}) AS head
         FROM notes n
         JOIN LATERAL (
           SELECT a.content FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
         ) ap ON true
        WHERE ($1::text IS NULL OR n.vault_id = $1) AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND (ap.content LIKE '---%' OR ap.content LIKE E'\\uFEFF---%')
          AND strpos(left(ap.content, ${FRONTMATTER_CHARS}), 'noam_kind') > 0`,
      [vaultId, chunk],
    );
    for (const row of rows) if (isHiddenHead(row.head)) out.add(row.id);
  }
  return out;
}
