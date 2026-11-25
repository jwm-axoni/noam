import { Hono, type Context } from "hono";
import { pool } from "../../db/pool.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { getSession } from "../session.js";
import { currentApprovalRevision } from "../../approvals/store.js";
import { extractDocText } from "../../index/indexer.js";
import { revisionOf } from "../../mcp/doc-writer.js";
import {
  createKnowledgeQuery,
  KnowledgeQueryError,
  type KnowledgeErrorCode,
} from "../../knowledge/query.js";
import { frontmatterEntries, frontmatterTags, frontmatterText } from "../../knowledge/markdown.js";
import { parseKnowledgeArgs } from "../../mcp/tools.js";
import { McpToolError } from "../../mcp/service.js";

/**
 * Server equivalents of the desktop's local SQLite reads (`lib/ipc.ts`), for a
 * client that has no local index (the browser build). All under
 * `/api/vaults/:vaultId/…`, session-authenticated, any vault member:
 *
 *   GET  /notes/:docId/backlinks   ← getBacklinks
 *   GET  /tags                     ← listTags (frontmatter `tags` only, see below)
 *   GET  /properties               ← listPropertyKeys
 *   GET  /properties/:key/values   ← listPropertyValues
 *   GET  /recent?limit=            ← listRecentNotes
 *   GET  /titles?limit=&cursor=    ← listNoteTitles (keyset-paginated)
 *   GET  /resolve-link?name=       ← resolveWikilink
 *   POST /knowledge/query          ← MCP `query_knowledge` input, same engine
 *   GET  /notes/:docId/related?relation=&columns=   ← the page editor's related
 *                                    records view (S2b), see below
 *
 * Every handler resolves the caller's readable set FIRST and every row, count
 * and title is computed only over it (`n.id = ANY(readable)`), so an unreadable
 * note can't surface as a backlink, a tag count, a property value, a wikilink
 * target or a title. A backlinks request for an unreadable note is 404, the
 * same answer as a note that doesn't exist.
 *
 * Tags here are the values of the raw frontmatter `tags` key, read like the
 * desktop's Rust `frontmatter_tags`; inline `#tags` in the body are indexed
 * only by the desktop's Rust `TAG_RE` and are not served.
 */
export const vaultReadRoutes = new Hono();

export const TITLE_SQL = `COALESCE(n.title, regexp_replace(regexp_replace(n.rel_path, '^.*/', ''), '\\.[^.]+$', ''))`;

const BACKLINKS_DEFAULT = 200;
const BACKLINKS_MAX = 500;
const TAGS_DEFAULT = 500;
const TAGS_MAX = 1000;
const PROPERTIES_DEFAULT = 500;
const PROPERTIES_MAX = 1000;
const VALUES_DEFAULT = 200;
const VALUES_MAX = 500;
const RECENT_DEFAULT = 20;
const RECENT_MAX = 50;
const TITLES_DEFAULT = 500;
const TITLES_MAX = 1000;
const MAX_NAME = 1024;
/**
 * Frontmatter window for tags, property keys/values AND `/recent`'s `noam_kind`
 * check: Rust refuses frontmatter over 64 KiB, so anything shorter must be read
 * whole or its closing fence is cut off.
 */
export const FRONTMATTER_CHARS = 64 * 1024 + 16;
/** Notes per round trip when scanning frontmatter. */
const SCAN_BATCH = 200;

export type VaultGate =
  | { ok: true; userId: string; vaultId: string; readable: string[] }
  | { ok: false; res: Response };

/** 401 / 404 unknown vault / 403 non-member, then the readable set. */
export async function gate(c: Context): Promise<VaultGate> {
  const session = await getSession(c);
  if (!session) return { ok: false, res: c.json({ error: "Authentication required" }, 401) };
  const vaultId = c.req.param("vaultId") ?? "";
  const org = await vaultOrg(vaultId);
  if (!org) return { ok: false, res: c.json({ error: "Unknown vault" }, 404) };
  if (!(await orgRole(org, session.userId))) {
    return { ok: false, res: c.json({ error: "Not a member of this vault" }, 403) };
  }
  const readable = [...(await listReadableDocsInVault(session.userId, vaultId))];
  return { ok: true, userId: session.userId, vaultId, readable };
}

/** `?limit=` clamped to [1, max]; absent or unparsable → default. */
function limitParam(c: Context, fallback: number, max: number): number {
  const raw = Number.parseInt(c.req.query("limit") ?? "", 10);
  if (Number.isNaN(raw) || raw <= 0) return fallback;
  return Math.min(raw, max);
}

/** Strip `|alias` / `#heading` / `.md`, like Rust `Index::resolve_wikilink`. */
function normalizeLinkTarget(name: string): string {
  return (name.split("|")[0] ?? "").split("#")[0]!.trim().replace(/(\.md)+$/i, "");
}

/**
 * Resolve a wikilink target among READABLE notes: full relative path, then
 * basename anywhere (case-insensitive), then title — the order of Rust
 * `Index::resolve_wikilink`. Ties break by path so the answer is stable.
 */
async function resolveWikilink(
  vaultId: string,
  readable: string[],
  name: string,
): Promise<{ id: string; path: string } | null> {
  const target = normalizeLinkTarget(name);
  if (!target || readable.length === 0) return null;
  const base = target.split("/").pop() ?? target;
  const scope = "n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])";
  const steps: Array<[string, unknown[]]> = [
    [`lower(n.rel_path) = lower($3)`, [`${target}.md`]],
    [
      `(lower(n.rel_path) = lower($3) OR right(lower(n.rel_path), length($4)) = lower($4))`,
      [`${base}.md`, `/${base}.md`],
    ],
    [`lower(${TITLE_SQL}) = lower($3)`, [target]],
  ];
  for (const [cond, extra] of steps) {
    const { rows } = await pool.query<{ id: string; path: string }>(
      `SELECT n.id, n.rel_path AS path FROM notes n
        WHERE ${scope} AND ${cond}
        ORDER BY n.rel_path LIMIT 1`,
      [vaultId, readable, ...extra],
    );
    if (rows[0]) return rows[0];
  }
  return null;
}

// ── backlinks ───────────────────────────────────────────────────────────────
vaultReadRoutes.get("/vaults/:vaultId/notes/:docId/backlinks", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const docId = c.req.param("docId");
  const limit = limitParam(c, BACKLINKS_DEFAULT, BACKLINKS_MAX);

  const { rows: targetRows } = await pool.query<{ rel_path: string; title: string }>(
    `SELECT n.rel_path, ${TITLE_SQL} AS title FROM notes n
      WHERE n.id = $1 AND n.vault_id = $2 AND n.deleted_at IS NULL
        AND n.id = ANY($3::text[])`,
    [docId, g.vaultId, g.readable],
  );
  const target = targetRows[0];
  if (!target) return c.json({ error: "Unknown note" }, 404);

  const pathNoExt = target.rel_path.replace(/\.md$/i, "");
  const stem = (pathNoExt.split("/").pop() ?? pathNoExt);
  // Prefilter: link texts that COULD resolve here (full path, basename, title),
  // from readable live sources only. Each distinct text is then resolved the
  // same way resolve-link does, so a name another readable note wins is dropped.
  const { rows: linkRows } = await pool.query<{
    from_doc: string;
    to_title: string;
    path: string;
    title: string;
  }>(
    `WITH l AS (
       SELECT l.from_doc, l.to_title,
              lower(regexp_replace(trim(l.to_title), '(\\.md)+$', '', 'i')) AS t
         FROM note_links l
        WHERE l.vault_id = $1 AND l.from_doc = ANY($2::text[])
     )
     SELECT l.from_doc, l.to_title, n.rel_path AS path, ${TITLE_SQL} AS title
       FROM l JOIN notes n ON n.id = l.from_doc AND n.vault_id = $1 AND n.deleted_at IS NULL
      WHERE l.t = lower($3) OR l.t = lower($5)
         OR regexp_replace(l.t, '^.*/', '') = lower($4)`,
    [g.vaultId, g.readable, pathNoExt, stem, target.title],
  );

  const resolved = new Map<string, boolean>();
  const backlinks: Array<{ id: string; path: string; title: string; linkText: string }> = [];
  for (const row of linkRows) {
    let hit = resolved.get(row.to_title);
    if (hit === undefined) {
      hit = (await resolveWikilink(g.vaultId, g.readable, row.to_title))?.id === docId;
      resolved.set(row.to_title, hit);
    }
    if (hit) backlinks.push({ id: row.from_doc, path: row.path, title: row.title, linkText: row.to_title });
  }
  backlinks.sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : 1));
  return c.json({ items: backlinks.slice(0, limit), truncated: backlinks.length > limit });
});

// ── tags ────────────────────────────────────────────────────────────────────
// The RAW frontmatter `tags` key, read like Rust `frontmatter_tags`, over the
// same readable frontmatter scan as the property routes below. NOT from
// `note_labels`: its `kind = 'tag'` rows follow the knowledge catalog, which
// can give another key the type `tag`, or give `tags` the type `label`.
vaultReadRoutes.get("/vaults/:vaultId/tags", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const limit = limitParam(c, TAGS_DEFAULT, TAGS_MAX);
  const counts = new Map<string, number>();
  await scanFrontmatter(g.vaultId, g.readable, (head) => {
    for (const tag of frontmatterTags(head)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  });
  const items = [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
  return c.json({ items });
});

// ── properties ──────────────────────────────────────────────────────────────
// Keyed on the RAW frontmatter key, like Rust `list_property_keys` /
// `list_property_values` (which read each note's frontmatter JSON). NOT from
// `note_property_values`: its `property_id` is the knowledge-catalog id when a
// catalog maps the key, and it drops `noam_*` keys the desktop lists. So the
// readable notes' frontmatter is read from `note_index.content` in fixed
// chunks of the readable id set (bounded memory per round trip) and only the
// OUTPUT is capped.

/**
 * The readable ids, sorted, split into chunks of `size`. Each chunk is ONE
 * `n.id = ANY(chunk)` query (served by the `notes` primary key), so a scan is
 * `ceil(readable / size)` round trips, each touching at most `size` notes. An
 * SQL keyset over `(n.id COLLATE "C")` had no index behind it, so every batch
 * re-filtered all remaining readable notes: quadratic in vault size.
 */
export function scanChunks(readable: readonly string[], size: number = SCAN_BATCH): string[][] {
  const sorted = [...readable].sort();
  const chunks: string[][] = [];
  for (let i = 0; i < sorted.length; i += size) chunks.push(sorted.slice(i, i + size));
  return chunks;
}

/** Visit the frontmatter window of every live readable note that opens with `---`. */
async function scanFrontmatter(
  vaultId: string,
  readable: string[],
  visit: (head: string) => void,
): Promise<void> {
  for (const chunk of scanChunks(readable)) {
    const { rows } = await pool.query<{ head: string }>(
      `SELECT left(ni.content, ${FRONTMATTER_CHARS}) AS head
         FROM notes n JOIN note_index ni ON ni.doc_id = n.id
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
          AND (ni.content LIKE '---%' OR ni.content LIKE E'\\uFEFF---%')`,
      [vaultId, chunk],
    );
    for (const row of rows) visit(row.head);
  }
}

vaultReadRoutes.get("/vaults/:vaultId/properties", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const limit = limitParam(c, PROPERTIES_DEFAULT, PROPERTIES_MAX);
  const counts = new Map<string, number>();
  await scanFrontmatter(g.vaultId, g.readable, (head) => {
    for (const { key } of frontmatterEntries(head)) counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  const items = [...counts]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, limit);
  return c.json({ items });
});

vaultReadRoutes.get("/vaults/:vaultId/properties/:key/values", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const key = c.req.param("key");
  if (key.length > 256) return c.json({ error: "key too long" }, 400);
  const limit = limitParam(c, VALUES_DEFAULT, VALUES_MAX);
  const values = new Set<string>();
  await scanFrontmatter(g.vaultId, g.readable, (head) => {
    for (const value of frontmatterEntries(head).find((entry) => entry.key === key)?.values ?? []) values.add(value);
  });
  const items = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, limit);
  return c.json({ items });
});

// ── recent ──────────────────────────────────────────────────────────────────
// Newest content edit first (`last_edited_at`, else the registry `updated_at`).
// Folder companions (`noam_kind: folder-presentation`) are skipped BEFORE the
// limit, like Rust `list_recent_notes`, so they can't push real notes out.
vaultReadRoutes.get("/vaults/:vaultId/recent", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const limit = limitParam(c, RECENT_DEFAULT, RECENT_MAX);
  const batch = 100;
  const items: Array<{ id: string; path: string; title: string; mtime: number; kind: string | null }> = [];
  for (let offset = 0; items.length < limit; offset += batch) {
    const { rows } = await pool.query<{
      id: string;
      path: string;
      title: string;
      mtime: string;
      head: string | null;
    }>(
      `SELECT n.id, n.rel_path AS path, ${TITLE_SQL} AS title,
              floor(extract(epoch FROM COALESCE(n.last_edited_at, n.updated_at)))::bigint::text AS mtime,
              left(ni.content, ${FRONTMATTER_CHARS}) AS head
         FROM notes n LEFT JOIN note_index ni ON ni.doc_id = n.id
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
        ORDER BY COALESCE(n.last_edited_at, n.updated_at) DESC, n.rel_path ASC, n.id ASC
        LIMIT $3 OFFSET $4`,
      [g.vaultId, g.readable, batch, offset],
    );
    for (const row of rows) {
      const kind = row.head ? frontmatterText(row.head, "noam_kind") : null;
      if (kind === "folder-presentation") continue;
      items.push({ id: row.id, path: row.path, title: row.title, mtime: Number(row.mtime), kind });
      if (items.length >= limit) break;
    }
    if (rows.length < batch) break;
  }
  return c.json({ items });
});

// ── titles ──────────────────────────────────────────────────────────────────
function encodeTitleCursor(title: string, id: string): string {
  return Buffer.from(JSON.stringify([title, id]), "utf8").toString("base64url");
}
function decodeTitleCursor(raw: string): [string, string] | null {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "string")) {
      return value as [string, string];
    }
  } catch {
    /* fall through */
  }
  return null;
}

vaultReadRoutes.get("/vaults/:vaultId/titles", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const limit = limitParam(c, TITLES_DEFAULT, TITLES_MAX);
  const rawCursor = c.req.query("cursor");
  let after: [string, string] | null = null;
  if (rawCursor) {
    if (rawCursor.length > 4096 || !(after = decodeTitleCursor(rawCursor))) {
      return c.json({ error: "Invalid cursor" }, 400);
    }
  }
  const params: unknown[] = [g.vaultId, g.readable, limit + 1];
  let keyset = "";
  if (after) {
    params.push(after[0], after[1]);
    keyset = "WHERE (t.title, t.id) > ($4, $5)";
  }
  const { rows } = await pool.query<{ id: string; path: string; title: string }>(
    `SELECT t.id, t.path, t.title FROM (
       SELECT (n.id COLLATE "C") AS id, n.rel_path AS path, (${TITLE_SQL} COLLATE "C") AS title
         FROM notes n
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
     ) t ${keyset}
     ORDER BY t.title, t.id
     LIMIT $3`,
    params,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? encodeTitleCursor(last.title, last.id) : null;
  return c.json({ items: page, nextCursor });
});

// ── resolve-link ────────────────────────────────────────────────────────────
vaultReadRoutes.get("/vaults/:vaultId/resolve-link", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const name = c.req.query("name") ?? "";
  if (!name.trim()) return c.json({ error: "name query param required" }, 400);
  if (name.length > MAX_NAME) return c.json({ error: "name too long" }, 400);
  return c.json({ link: await resolveWikilink(g.vaultId, g.readable, name) });
});

// ── knowledge query ─────────────────────────────────────────────────────────
const KNOWLEDGE_STATUS: Record<KnowledgeErrorCode, 400 | 404 | 409 | 503> = {
  not_found: 404,
  stale_index: 409,
  cursor_expired: 409,
  limit_exceeded: 400,
  temporarily_unavailable: 503,
};

// Same input as the MCP `query_knowledge` tool minus `vaultId` (taken from the
// path), parsed by the SAME `parseKnowledgeArgs`, answered by the SAME
// `createKnowledgeQuery` over the session user's readable set.
vaultReadRoutes.post("/vaults/:vaultId/knowledge/query", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Body must be JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Body must be a JSON object" }, 400);
  }
  let query;
  try {
    ({ query } = parseKnowledgeArgs({ ...(body as Record<string, unknown>), vaultId: g.vaultId }));
  } catch (error) {
    if (error instanceof McpToolError) return c.json({ error: error.message }, 400);
    throw error;
  }
  try {
    return c.json(await createKnowledgeQuery({ actorId: g.userId, vaultId: g.vaultId })(query));
  } catch (error) {
    if (error instanceof KnowledgeQueryError) {
      return c.json({ error: error.message, code: error.code }, KNOWLEDGE_STATUS[error.code]);
    }
    throw error;
  }
});

// ── related records (S2b) ───────────────────────────────────────────────────
const RELATED_MAX = 50;
const RELATION_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const COLUMN_RE = /^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,63}$/;

/**
 * The rows of a `noam-related` view: the notes `docId` points at through one
 * typed relationship (`noam_relationships: [<relation>:<noam_document_id>]`,
 * indexed into `note_relationships`), for THIS caller.
 *
 * The source note must be readable (else 404, like a note that does not
 * exist). A target resolves only among the caller's readable notes — the same
 * unique-identity rule the knowledge traversal uses — so an unreadable target
 * is simply not a row, and nothing about it (title, count, status) is
 * returned. Each row: `{ docId, title, path, properties, updatedAt, approval }`
 * where `properties` holds the requested frontmatter `columns` (at most two)
 * and `approval` compares the newest `note_approvals` revision with the
 * note's persisted text (`approved` | `draft` | `none`). Capped at 50.
 */
vaultReadRoutes.get("/vaults/:vaultId/notes/:docId/related", async (c) => {
  const g = await gate(c);
  if (!g.ok) return g.res;
  const docId = c.req.param("docId");
  const relation = (c.req.query("relation") ?? "").trim().toLowerCase();
  if (!RELATION_RE.test(relation)) return c.json({ error: "relation must be a relationship id" }, 400);
  const columns = (c.req.query("columns") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (columns.length > 2 || columns.some((col) => !COLUMN_RE.test(col))) {
    return c.json({ error: "columns must be at most two frontmatter keys" }, 400);
  }
  if (!g.readable.includes(docId)) return c.json({ error: "Unknown note" }, 404);
  const { rows: source } = await pool.query(
    `SELECT 1 FROM notes WHERE id = $1 AND vault_id = $2 AND deleted_at IS NULL`,
    [docId, g.vaultId],
  );
  if (source.length === 0) return c.json({ error: "Unknown note" }, 404);

  const { rows } = await pool.query<{
    doc_id: string;
    rel_path: string;
    updated_at: Date | null;
    head: string | null;
  }>(
    `WITH unique_identity AS (
       SELECT document_id, min(doc_id) AS doc_id
         FROM note_knowledge_identities
        WHERE vault_id = $1 AND doc_id = ANY($2::text[])
        GROUP BY document_id HAVING count(*) = 1
     ), edges AS (
       SELECT DISTINCT ON (u.doc_id) u.doc_id, r.value_order
         FROM note_relationships r
         JOIN unique_identity u ON u.document_id = r.target_document_id
        WHERE r.vault_id = $1 AND r.from_doc = $3 AND r.relationship_id = $4
        ORDER BY u.doc_id, r.value_order
     )
     SELECT n.id AS doc_id, n.rel_path,
            COALESCE(n.last_edited_at, n.updated_at) AS updated_at,
            left(ni.content, ${FRONTMATTER_CHARS}) AS head
       FROM edges e
       JOIN notes n ON n.id = e.doc_id AND n.vault_id = $1 AND n.deleted_at IS NULL
       LEFT JOIN note_index ni ON ni.doc_id = n.id
      WHERE n.id = ANY($2::text[])
      ORDER BY e.value_order, n.rel_path
      LIMIT ${RELATED_MAX}`,
    [g.vaultId, g.readable, docId, relation],
  );

  const items = await Promise.all(
    rows.map(async (row) => {
      const entries = row.head ? frontmatterEntries(row.head) : [];
      const properties: Record<string, string> = {};
      for (const col of columns) {
        const hit = entries.find((e) => e.key === col);
        properties[col] = hit ? hit.values.join(", ") : "";
      }
      const approved = await currentApprovalRevision(row.doc_id);
      const live = approved === null ? null : revisionOf(await extractDocText(row.doc_id));
      return {
        docId: row.doc_id,
        title: row.rel_path.replace(/^.*\//, "").replace(/\.[^.]+$/, ""),
        path: row.rel_path,
        properties,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        approval: approved === null ? "none" : approved === live ? "approved" : "draft",
      };
    }),
  );
  return c.json({ relation, items });
});
