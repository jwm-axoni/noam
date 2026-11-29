import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { recordRead, type ReadPhase } from "../../reads/store.js";
import { getSession } from "../session.js";
import { recordPageView } from "../../analytics/store.js";

/**
 * Read tracking (session-authenticated), behind the web Ask's "What changed
 * since I last read it" (src/reads/):
 *
 *   POST /api/notes/:id/reads   { phase: "open" | "leave" }
 *        → { lastReadAt: ISO | null, edits: number | null }
 *
 * Records that the caller is viewing the note now, with the text the server
 * holds for it, and answers when they last read it before this visit and how
 * many edit sittings have changed it since (null when unknown: a first visit,
 * or a text that never reached the server). Only `open` starts a new visit.
 *
 * Gate: anyone who can read the note (`effectivePermission` is not `none`,
 * else 403); an unknown or deleted note is 404.
 */

export interface ReadRouteDeps {
  docWriter: DocWriter;
}

export function createReadRoutes(deps: ReadRouteDeps): Hono {
  const routes = new Hono();

  routes.post("/notes/:id/reads", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { phase?: unknown };
    const phase = body?.phase;
    if (phase !== "open" && phase !== "leave") {
      return c.json({ error: "phase must be open or leave", code: "invalid_phase" }, 400);
    }
    const { rows } = await pool.query<{ vault_id: string }>(
      "SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);
    if ((await effectivePermission(session.userId, docId)) === "none") {
      return c.json({ error: "You do not have access to this note", code: "no_access" }, 403);
    }
    const content = await deps.docWriter.peekContent(note.vault_id, docId);
    const state = await recordRead({
      userId: session.userId,
      docId,
      vaultId: note.vault_id,
      content,
      phase: phase as ReadPhase,
    });
    // A view for the page's analytics (src/analytics/): one per visit start.
    // Best effort: a failed count never fails the read.
    if (phase === "open") {
      await recordPageView({ docId, userId: session.userId, vaultId: note.vault_id }).catch((e) =>
        console.error("[analytics] view not counted", e),
      );
    }
    return c.json({ lastReadAt: state.lastReadAt ? state.lastReadAt.toISOString() : null, edits: state.edits });
  });

  return routes;
}
