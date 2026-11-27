import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { canCreateIn } from "../../permissions/http-gates.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { COPY_NAME_TRIES, copyPath } from "../../registry/copy-name.js";
import { copyFileDenies } from "../../registry/copy-privacy.js";
import { getSession } from "../session.js";
import { isRootFrozen, ORIGIN_HEADER } from "./registry.js";

/**
 * Duplicate a page (session-authenticated):
 *
 *   POST /api/notes/:docId/duplicate   → 201 { docId, vaultId, folderId, relPath }
 *
 * The write behind "Duplicate" in the web list's right-click menu. The copy is
 * a NEW note (its own doc_id, no approval, no comments, no shares of its own)
 * beside the original: same folder, named "<name> copy", then "<name> copy 2"…
 * Its text is the original's live text, written through the doc writer like
 * any other server-side write. A page that is itself Private (or blocked for
 * someone) gives a copy that is Private the same way and opens for whoever
 * made it (`registry/copy-privacy.ts`); everything else that decides who reads
 * a page sits on the folder, which the copy shares.
 *
 * Gates, both the caller's own: they must be able to READ the original
 * (`effectivePermission`; `none`, unknown and deleted are all 404) and to
 * CREATE in its folder (`canCreateIn`, 403 `no_write_access`; a frozen root is
 * 403 `root_frozen`). The copy never leaves the original's folder, so it stays
 * inside whatever managed space, knowledge base or personal space holds it. A
 * note whose text never reached the server is 409 `content_not_on_server`:
 * "not uploaded" is not "empty".
 */

export interface NoteDuplicateRouteDeps {
  docWriter: DocWriter;
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
}

export function createNoteDuplicateRoutes(deps: NoteDuplicateRouteDeps): Hono {
  const routes = new Hono();

  routes.post("/notes/:docId/duplicate", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId");

    const { rows } = await pool.query<{ vault_id: string; folder_id: string | null; rel_path: string; color: string | null }>(
      "SELECT vault_id, folder_id, rel_path, color FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note", code: "not_found" }, 404);
    if ((await effectivePermission(session.userId, docId)) === "none") {
      return c.json({ error: "Unknown note", code: "not_found" }, 404);
    }
    if (!(await canCreateIn(session.userId, note.vault_id, note.folder_id))) {
      return c.json({ error: "You can read this page but not add pages beside it", code: "no_write_access" }, 403);
    }
    if (note.folder_id === null && (await isRootFrozen(note.vault_id))) {
      return c.json(
        { error: "This workspace's root is frozen — move the page into a folder first.", code: "root_frozen" },
        403,
      );
    }

    const content = await deps.docWriter.peekContent(note.vault_id, docId);
    if (content === null) {
      return c.json(
        { error: "This page's text has not reached the server yet", code: "content_not_on_server" },
        409,
      );
    }

    // Claim a free name. The live-path unique indexes (m021, m023) settle a
    // race: a taken name is 23505 and the next one is tried.
    const id = randomUUID();
    let relPath: string | null = null;
    for (let n = 0; n < COPY_NAME_TRIES && relPath === null; n++) {
      const candidate = copyPath(note.rel_path, n);
      const taken = await pool.query(
        "SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL LIMIT 1",
        [note.vault_id, candidate],
      );
      if (taken.rowCount) continue;
      // The row and the page's own Private / blocked rows land together, before
      // any text is written: the copy is never easier to read than the page.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, color)
           VALUES ($1, $2, $3, NULL, $4, $1, $5, $6)`,
          [id, note.vault_id, note.folder_id, candidate, session.userId, note.color],
        );
        await copyFileDenies(client, { sourceId: docId, copyId: id, userId: session.userId });
        await client.query("COMMIT");
        relPath = candidate;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if ((err as { code?: string }).code !== "23505") throw err;
      } finally {
        client.release();
      }
    }
    if (relPath === null) {
      return c.json({ error: "Too many copies of this page already exist here", code: "too_many_copies" }, 409);
    }

    if (content) {
      try {
        await deps.docWriter.setContent(note.vault_id, id, content, { userId: session.userId });
      } catch (err) {
        // The row without its text would be an empty page nobody asked for.
        await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
        throw err;
      }
    }
    // After the text, so a client that pulls on the announcement finds it written.
    deps.onRegistryChanged?.(note.vault_id, c.req.header(ORIGIN_HEADER) ?? null);
    return c.json({ id, docId: id, vaultId: note.vault_id, folderId: note.folder_id, relPath }, 201);
  });

  return routes;
}
