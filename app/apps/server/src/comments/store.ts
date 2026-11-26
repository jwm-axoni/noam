import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * Inline comments (migration 044). The one place that reads and writes
 * `comment_threads` / `comments`; the HTTP routes (`http/routes/comments.ts`)
 * and the MCP tools (`comments/mcp.ts`) decide WHO may do what and then call
 * these. Nothing here checks permissions.
 *
 * Comments never enter the note's markdown: the anchor is the highlighted
 * text plus a little text either side, and a client finds it again in the
 * live text (see `findQuote`).
 */

export const MAX_BODY = 4000;
export const MAX_QUOTE = 1000;
export const MAX_CONTEXT = 64;
export const MAX_REL = 2048;
export const MAX_MENTIONS = 20;
/** Threads returned per note; older ones past this are left out (and counted). */
export const MAX_THREADS = 500;

export type CommentVia = "web" | "mcp";

export interface CommentActor {
  /** The accountable person; null for a service identity. */
  userId: string | null;
  /** The participant row that wrote it (an agent's for agent/service tokens). */
  participantId: string | null;
  via: CommentVia;
}

export interface CommentAnchor {
  /** The highlighted text; null = a comment on the whole page. */
  quote: string | null;
  prefix: string;
  suffix: string;
  /** Opaque client data (the web's Yjs relative positions), returned as-is. */
  rel: string | null;
}

export interface CommentAuthor {
  kind: "human" | "agent";
  userId: string | null;
  participantId: string | null;
  name: string;
  color: string;
}

export interface CommentView {
  id: string;
  author: CommentAuthor;
  via: CommentVia;
  body: string;
  mentions: { userId: string; name: string }[];
  createdAt: string;
  editedAt: string | null;
}

export interface ThreadView {
  id: string;
  docId: string;
  anchor: CommentAnchor;
  createdAt: string;
  createdBy: string | null;
  createdParticipant: string | null;
  /** Opened by an agent (an agent token or service identity), not by a person. */
  createdByAgent: boolean;
  resolved: { at: string; by: { name: string; kind: "human" | "agent" } | null } | null;
  comments: CommentView[];
}

export class CommentInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// Bidi overrides and other controls that make text read differently than it is.
const BAD_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/;

export function validateBody(value: unknown): string {
  if (typeof value !== "string") throw new CommentInputError("body_required", "A comment needs some text.");
  const body = value.replace(/\r\n?/g, "\n").trim();
  if (body.length === 0) throw new CommentInputError("body_required", "A comment needs some text.");
  if (body.length > MAX_BODY) {
    throw new CommentInputError("body_too_long", `A comment can be at most ${MAX_BODY} characters.`);
  }
  if (BAD_CHARS.test(body)) {
    throw new CommentInputError("invalid_characters", "The comment contains characters that can't be stored.");
  }
  return body;
}

function context(value: unknown, label: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > MAX_CONTEXT) {
    throw new CommentInputError("invalid_anchor", `${label} must be text of at most ${MAX_CONTEXT} characters.`);
  }
  return value;
}

/** Validate an anchor sent by a client. `quote` null or absent = the whole page. */
export function validateAnchor(input: unknown): CommentAnchor {
  const a = (input ?? {}) as Record<string, unknown>;
  if (typeof a !== "object" || Array.isArray(a)) throw new CommentInputError("invalid_anchor", "Bad anchor.");
  let quote: string | null = null;
  if (a.quote !== undefined && a.quote !== null) {
    if (typeof a.quote !== "string" || a.quote.length === 0 || a.quote.length > MAX_QUOTE) {
      throw new CommentInputError(
        "invalid_anchor",
        `The highlighted text must be 1 to ${MAX_QUOTE} characters.`,
      );
    }
    quote = a.quote;
  }
  let rel: string | null = null;
  if (a.rel !== undefined && a.rel !== null) {
    if (typeof a.rel !== "string" || a.rel.length > MAX_REL) {
      throw new CommentInputError("invalid_anchor", "Bad anchor position.");
    }
    rel = a.rel;
  }
  return {
    quote,
    prefix: quote === null ? "" : context(a.prefix, "prefix"),
    suffix: quote === null ? "" : context(a.suffix, "suffix"),
    rel: quote === null ? null : rel,
  };
}

/**
 * Find `quote` in `text`. One occurrence wins outright; with several, the one
 * whose surrounding text matches `prefix`/`suffix` best (longest match either
 * side) wins, and a tie is ambiguous. Pure; the web client and the MCP tools
 * use the same rule, so an anchor resolves the same way everywhere.
 */
export function findQuote(
  text: string,
  quote: string,
  prefix = "",
  suffix = "",
): { index: number } | { error: "not_found" | "ambiguous"; count: number } {
  const hits: number[] = [];
  for (let i = text.indexOf(quote); i !== -1; i = text.indexOf(quote, i + 1)) {
    hits.push(i);
    if (hits.length > 10_000) break;
  }
  if (hits.length === 0) return { error: "not_found", count: 0 };
  if (hits.length === 1) return { index: hits[0] };
  const score = (i: number) => {
    let s = 0;
    const before = text.slice(Math.max(0, i - prefix.length), i);
    for (let k = 1; k <= prefix.length && before.endsWith(prefix.slice(prefix.length - k)); k++) s++;
    const after = text.slice(i + quote.length, i + quote.length + suffix.length);
    for (let k = 1; k <= suffix.length && after.startsWith(suffix.slice(0, k)); k++) s++;
    return s;
  };
  let best = -1;
  let bestAt: number[] = [];
  for (const i of hits) {
    const s = score(i);
    if (s > best) {
      best = s;
      bestAt = [i];
    } else if (s === best) bestAt.push(i);
  }
  if (bestAt.length === 1 && best > 0) return { index: bestAt[0] };
  return { error: "ambiguous", count: hits.length };
}

/** The text either side of a range, as stored on a thread. */
export function contextAround(text: string, from: number, to: number): { prefix: string; suffix: string } {
  return {
    prefix: text.slice(Math.max(0, from - 32), from),
    suffix: text.slice(to, to + 32),
  };
}

/**
 * Keep only mentions of people who are members of the org now. Unknown ids are
 * refused, not dropped, so a client never believes it mentioned someone.
 */
export async function validateMentions(orgId: string, value: unknown, db: Queryable = pool): Promise<string[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length === 0 || v.length > 200)) {
    throw new CommentInputError("invalid_mentions", "mentions must be a list of user ids.");
  }
  const ids = [...new Set(value as string[])];
  if (ids.length > MAX_MENTIONS) {
    throw new CommentInputError("invalid_mentions", `At most ${MAX_MENTIONS} people can be mentioned.`);
  }
  if (ids.length === 0) return [];
  const { rows } = await db.query<{ userId: string }>(
    `SELECT "userId" FROM member WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
    [orgId, ids],
  );
  if (rows.length !== ids.length) {
    throw new CommentInputError("invalid_mentions", "Only members of this workspace can be mentioned.");
  }
  return ids;
}

export interface NoteRow {
  docId: string;
  vaultId: string;
  orgId: string;
  folderId: string | null;
}

export async function noteForComments(docId: string, db: Queryable = pool): Promise<NoteRow | null> {
  const { rows } = await db.query<{ vault_id: string; organization_id: string; folder_id: string | null }>(
    `SELECT n.vault_id, v.organization_id, n.folder_id
       FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const r = rows[0];
  return r ? { docId, vaultId: r.vault_id, orgId: r.organization_id, folderId: r.folder_id } : null;
}

export interface ThreadRow {
  id: string;
  docId: string;
  createdBy: string | null;
  createdParticipant: string | null;
  createdByAgent: boolean;
  resolvedAt: Date | null;
}

export async function threadById(threadId: string, db: Queryable = pool): Promise<ThreadRow | null> {
  const { rows } = await db.query<{
    id: string;
    doc_id: string;
    created_by: string | null;
    created_participant: string | null;
    created_by_agent: boolean;
    resolved_at: Date | null;
  }>(
    `SELECT t.id, t.doc_id, t.created_by, t.created_participant, t.resolved_at,
            EXISTS (SELECT 1 FROM participants p WHERE p.id = t.created_participant AND p.kind = 'agent')
              AS created_by_agent
       FROM comment_threads t JOIN notes n ON n.id = t.doc_id
      WHERE t.id = $1 AND t.deleted_at IS NULL AND n.deleted_at IS NULL`,
    [threadId],
  );
  const r = rows[0];
  return r
    ? {
        id: r.id,
        docId: r.doc_id,
        createdBy: r.created_by,
        createdParticipant: r.created_participant,
        createdByAgent: r.created_by_agent,
        resolvedAt: r.resolved_at,
      }
    : null;
}

export interface CommentRow {
  id: string;
  threadId: string;
  docId: string;
  authorUserId: string | null;
  authorParticipantId: string | null;
  authorIsAgent: boolean;
  isFirst: boolean;
}

export async function commentById(commentId: string, db: Queryable = pool): Promise<CommentRow | null> {
  const { rows } = await db.query<{
    id: string;
    thread_id: string;
    doc_id: string;
    author_user_id: string | null;
    author_participant_id: string | null;
    is_agent: boolean;
    is_first: boolean;
  }>(
    `SELECT c.id, c.thread_id, c.doc_id, c.author_user_id, c.author_participant_id,
            COALESCE(p.kind = 'agent', false) AS is_agent,
            NOT EXISTS (SELECT 1 FROM comments e
                         WHERE e.thread_id = c.thread_id AND e.deleted_at IS NULL
                           AND (e.created_at, e.id) < (c.created_at, c.id)) AS is_first
       FROM comments c
       JOIN comment_threads t ON t.id = c.thread_id AND t.deleted_at IS NULL
       JOIN notes n ON n.id = c.doc_id AND n.deleted_at IS NULL
       LEFT JOIN participants p ON p.id = c.author_participant_id
      WHERE c.id = $1 AND c.deleted_at IS NULL`,
    [commentId],
  );
  const r = rows[0];
  return r
    ? {
        id: r.id,
        threadId: r.thread_id,
        docId: r.doc_id,
        authorUserId: r.author_user_id,
        authorParticipantId: r.author_participant_id,
        authorIsAgent: r.is_agent,
        isFirst: r.is_first,
      }
    : null;
}

/** Open a thread with its first comment. */
export async function createThread(
  note: NoteRow,
  anchor: CommentAnchor,
  body: string,
  mentions: string[],
  actor: CommentActor,
): Promise<string> {
  const threadId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO comment_threads (id, org_id, vault_id, doc_id, quote, prefix, suffix, anchor_rel,
                                    created_by, created_participant)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        threadId,
        note.orgId,
        note.vaultId,
        note.docId,
        anchor.quote,
        anchor.prefix,
        anchor.suffix,
        anchor.rel,
        actor.userId,
        actor.participantId,
      ],
    );
    await insertComment(client, threadId, note.docId, body, mentions, actor);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return threadId;
}

async function insertComment(
  db: Queryable,
  threadId: string,
  docId: string,
  body: string,
  mentions: string[],
  actor: CommentActor,
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO comments (id, thread_id, doc_id, author_user_id, author_participant_id, via, body, mentions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[])`,
    [id, threadId, docId, actor.userId, actor.participantId, actor.via, body, mentions],
  );
  return id;
}

export async function addReply(
  thread: ThreadRow,
  body: string,
  mentions: string[],
  actor: CommentActor,
): Promise<string> {
  return insertComment(pool, thread.id, thread.docId, body, mentions, actor);
}

export async function setResolved(threadId: string, resolved: boolean, actor: CommentActor): Promise<void> {
  if (resolved) {
    await pool.query(
      `UPDATE comment_threads
          SET resolved_at = now(), resolved_by = $2, resolved_participant = $3
        WHERE id = $1 AND resolved_at IS NULL AND deleted_at IS NULL`,
      [threadId, actor.userId, actor.participantId],
    );
  } else {
    await pool.query(
      `UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL, resolved_participant = NULL
        WHERE id = $1 AND deleted_at IS NULL`,
      [threadId],
    );
  }
}

export async function editComment(commentId: string, body: string, mentions: string[]): Promise<void> {
  await pool.query(
    `UPDATE comments SET body = $2, mentions = $3::text[], edited_at = now()
      WHERE id = $1 AND deleted_at IS NULL`,
    [commentId, body, mentions],
  );
}

/**
 * Soft-delete one comment. Deleting a thread's opening comment deletes the
 * whole thread: replies to a question nobody can see any more are noise.
 */
export async function deleteComment(row: CommentRow): Promise<{ threadDeleted: boolean }> {
  if (row.isFirst) {
    await pool.query(`UPDATE comment_threads SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`, [
      row.threadId,
    ]);
    return { threadDeleted: true };
  }
  await pool.query(`UPDATE comments SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`, [row.id]);
  return { threadDeleted: false };
}

/** Every live thread on a note, oldest first, each with its live comments. */
export async function listThreads(
  docId: string,
  db: Queryable = pool,
): Promise<{ threads: ThreadView[]; truncated: boolean }> {
  const { rows: threads } = await db.query<{
    id: string;
    quote: string | null;
    prefix: string;
    suffix: string;
    anchor_rel: string | null;
    created_at: Date;
    created_by: string | null;
    created_participant: string | null;
    created_by_agent: boolean;
    resolved_at: Date | null;
    resolver_name: string | null;
    resolver_kind: string | null;
  }>(
    `SELECT t.id, t.quote, t.prefix, t.suffix, t.anchor_rel, t.created_at, t.created_by,
            t.created_participant, t.resolved_at,
            EXISTS (SELECT 1 FROM participants cp WHERE cp.id = t.created_participant AND cp.kind = 'agent')
              AS created_by_agent,
            COALESCE(rp.display_name, ru.name) AS resolver_name,
            CASE WHEN rp.kind = 'agent' THEN 'agent' WHEN ru.id IS NOT NULL OR rp.id IS NOT NULL THEN 'human' END
              AS resolver_kind
       FROM comment_threads t
       LEFT JOIN participants rp ON rp.id = t.resolved_participant
       LEFT JOIN "user" ru ON ru.id = t.resolved_by
      WHERE t.doc_id = $1 AND t.deleted_at IS NULL
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT $2`,
    [docId, MAX_THREADS + 1],
  );
  const truncated = threads.length > MAX_THREADS;
  const kept = threads.slice(0, MAX_THREADS).reverse();
  if (kept.length === 0) return { threads: [], truncated };
  const { rows: comments } = await db.query<{
    id: string;
    thread_id: string;
    author_user_id: string | null;
    author_participant_id: string | null;
    via: CommentVia;
    body: string;
    mentions: string[];
    created_at: Date;
    edited_at: Date | null;
    p_kind: string | null;
    p_name: string | null;
    p_color: string | null;
    u_name: string | null;
    u_color: string | null;
  }>(
    `SELECT c.id, c.thread_id, c.author_user_id, c.author_participant_id, c.via, c.body, c.mentions,
            c.created_at, c.edited_at, p.kind AS p_kind, p.display_name AS p_name, p.color AS p_color,
            u.name AS u_name,
            CASE WHEN c.author_user_id IS NOT NULL THEN participant_color(c.author_user_id) END AS u_color
       FROM comments c
       LEFT JOIN participants p ON p.id = c.author_participant_id
       LEFT JOIN "user" u ON u.id = c.author_user_id
      WHERE c.thread_id = ANY($1::text[]) AND c.deleted_at IS NULL
      ORDER BY c.created_at, c.id`,
    [kept.map((t) => t.id)],
  );
  const mentionIds = [...new Set(comments.flatMap((c) => c.mentions))];
  const names = new Map<string, string>();
  if (mentionIds.length > 0) {
    const { rows } = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM "user" WHERE id = ANY($1::text[])`,
      [mentionIds],
    );
    for (const r of rows) names.set(r.id, r.name);
  }
  const byThread = new Map<string, CommentView[]>();
  for (const c of comments) {
    const agent = c.p_kind === "agent";
    const view: CommentView = {
      id: c.id,
      author: {
        kind: agent ? "agent" : "human",
        userId: agent ? null : c.author_user_id,
        participantId: c.author_participant_id,
        name: (agent ? c.p_name : (c.p_name ?? c.u_name)) ?? "Former member",
        color: c.p_color ?? c.u_color ?? "#a3a19c",
      },
      via: c.via,
      body: c.body,
      mentions: c.mentions.filter((id) => names.has(id)).map((id) => ({ userId: id, name: names.get(id)! })),
      createdAt: c.created_at.toISOString(),
      editedAt: c.edited_at?.toISOString() ?? null,
    };
    const list = byThread.get(c.thread_id) ?? [];
    list.push(view);
    byThread.set(c.thread_id, list);
  }
  return {
    truncated,
    threads: kept
      .map((t) => ({
        id: t.id,
        docId,
        anchor: { quote: t.quote, prefix: t.prefix, suffix: t.suffix, rel: t.anchor_rel },
        createdAt: t.created_at.toISOString(),
        createdBy: t.created_by,
        createdParticipant: t.created_participant,
        createdByAgent: t.created_by_agent,
        resolved: t.resolved_at
          ? {
              at: t.resolved_at.toISOString(),
              by: t.resolver_name
                ? { name: t.resolver_name, kind: (t.resolver_kind ?? "human") as "human" | "agent" }
                : null,
            }
          : null,
        comments: byThread.get(t.id) ?? [],
      }))
      // A thread whose every comment is gone (e.g. replies left after an
      // account deletion cascade) has nothing to show.
      .filter((t) => t.comments.length > 0),
  };
}
