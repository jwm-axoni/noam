import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { getSession } from "../session.js";
import { chunkReadingsFor } from "../../index/chunk-search.js";
import { hybridSearch, noteTextRanks, pageFaces } from "../../index/hybrid-search.js";
import { hiddenNotesAmong, hiddenPublishedAmong } from "../../registry/note-kinds.js";

/**
 * Read-only views over the note index (spec: links + vectors).
 *
 *  - GET /api/vaults/:vaultId/graph  → nodes + wikilink edges for a graph view.
 *  - GET /api/vaults/:vaultId/search?k= → semantic + keyword search over notes.
 *    The path now belongs to the full-text search (`search.ts`), mounted first;
 *    it hands on only requests that send `k` and neither `limit` nor `cursor`.
 *
 * Both are gated like GET /vaults/:vaultId/locks: any member of the vault
 * may read.
 */
export const graphRoutes = new Hono();

/** Filename stem of a rel_path (drop directories + extension). */
function relPathStem(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}

/** Gate: caller must be a member of the vault. 404/403 otherwise. */
async function gateVaultMember(
  vaultId: string,
  userId: string,
): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {
  const org = await vaultOrg(vaultId);
  if (!org) return { ok: false, status: 404, error: "Unknown workspace" };
  if (!(await orgRole(org, userId))) {
    return { ok: false, status: 403, error: "Not a member of this workspace" };
  }
  return { ok: true };
}

// Graph: every note in the vault plus its outgoing wikilink edges. `toDocId` is
// resolved by matching a link's raw title against note titles / rel_path stems
// (case-insensitive) in the same vault; unresolved links keep toDocId = null.
graphRoutes.get("/vaults/:vaultId/graph", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const vaultId = c.req.param("vaultId");

  const gate = await gateVaultMember(vaultId, session.userId);
  if (!gate.ok) return c.json({ error: gate.error }, gate.status);

  const { rows: allNoteRows } = await pool.query<{
    id: string;
    title: string | null;
    rel_path: string;
  }>(
    `SELECT id, title, rel_path FROM notes
      WHERE vault_id = $1 AND deleted_at IS NULL ORDER BY rel_path`,
    [vaultId],
  );

  // Private-by-default: restrict the graph to notes the caller may read, so a
  // member can't harvest every private note's id/title/path. Owner/admin and
  // Open vaults get the full set from the resolver. Mirrors GET /notes.
  const readable = await listReadableDocsInVault(session.userId, vaultId);
  const noteRows = allNoteRows.filter((n) => readable.has(n.id));

  const nodes = noteRows.map((n) => ({
    docId: n.id,
    title: n.title ?? relPathStem(n.rel_path),
    relPath: n.rel_path,
  }));

  // Resolve targets by lowercased title AND rel_path stem.
  const byTitle = new Map<string, string>();
  for (const n of noteRows) {
    const title = (n.title ?? relPathStem(n.rel_path)).toLowerCase();
    if (!byTitle.has(title)) byTitle.set(title, n.id);
    const stem = relPathStem(n.rel_path).toLowerCase();
    if (!byTitle.has(stem)) byTitle.set(stem, n.id);
  }

  // The JOIN keeps edges of soft-deleted notes out of the graph. The delete
  // paths now purge note_links (registry.ts / indexer.ts), so this is a
  // belt-and-braces guard against any row that outlives its note — and it means
  // the rows never reach the heap in the first place.
  const { rows: linkRows } = await pool.query<{ from_doc: string; to_title: string }>(
    `SELECT l.from_doc, l.to_title
       FROM note_links l
       JOIN notes n ON n.id = l.from_doc AND n.deleted_at IS NULL
      WHERE l.vault_id = $1`,
    [vaultId],
  );
  // Only edges out of a readable note; targets already resolve within the
  // readable node set (byTitle is built from noteRows).
  const links = linkRows
    .filter((l) => readable.has(l.from_doc))
    .map((l) => ({
      fromDoc: l.from_doc,
      toTitle: l.to_title,
      toDocId: byTitle.get(l.to_title.toLowerCase()) ?? null,
    }));

  return c.json({ nodes, links });
});

// Legacy search (`?k=` callers): the shared hybrid ranking
// (`index/hybrid-search.ts`) over the caller's readable set, in its old
// `{ results: [{ docId, title, relPath, score }] }` shape. The web's own search
// is `routes/search.ts`.
graphRoutes.get("/vaults/:vaultId/search", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const vaultId = c.req.param("vaultId");

  const gate = await gateVaultMember(vaultId, session.userId);
  if (!gate.ok) return c.json({ error: gate.error }, gate.status);

  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ error: "q query param required" }, 400);
  const kRaw = Number.parseInt(c.req.query("k") ?? "10", 10);
  const k = Number.isNaN(kRaw) || kRaw <= 0 ? 10 : Math.min(kRaw, 100);

  // Only readable notes are ever scored: scoring unreadable ones would be a
  // content oracle. The same sets as the web search: what the caller reads
  // live, the pages it may read only as published (matched and named by their
  // approved text alone), and no hidden kinds (index pages, folder companions).
  const { live, approved } = await chunkReadingsFor(session.userId, vaultId);
  // A published-only page's kind is its approved text's, never the draft's.
  for (const id of await hiddenNotesAmong([...live], vaultId)) live.delete(id);
  for (const id of await hiddenPublishedAmong([...approved], vaultId)) approved.delete(id);
  const { pages } = await hybridSearch({
    orgId: (await vaultOrg(vaultId)) ?? "",
    vaultId,
    query: q,
    k,
    live,
    approved,
    pageLists: [await noteTextRanks({ vaultId, query: q, docIds: live, k: 50 })],
  });
  const faces = await pageFaces(pages);
  const results = pages.flatMap((p) => {
    const face = faces.get(p.docId);
    return face ? [{ docId: p.docId, title: face.title, relPath: face.relPath, score: p.score }] : [];
  });
  return c.json({ results });
});
