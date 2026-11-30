import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { SetPropertyError } from "../../knowledge/frontmatter-set.js";
import { PageIconError, parsePageIcon, planSetPageIcon } from "../../knowledge/page-icon.js";
import { type DocWriter } from "../../mcp/doc-writer.js";
import { effectivePermission } from "../../permissions/resolver.js";
import {
  readVerifiedLock,
  recordUnlock,
  sendBackToReview,
  VERIFIED_LOCKED_CODE,
  VERIFIED_LOCKED_MESSAGE,
} from "../../governance/verified-lock.js";
import { getSession } from "../session.js";

/**
 * Give a page its own icon, or take it away (session-authenticated):
 *
 *   PUT /api/notes/:docId/icon   { icon: string | null, color?: string | null, editVerified? }
 *
 * The write behind the web's icon picker (the row menu's "Change icon"). It is
 * an ordinary edit of the note's Markdown, planned under the doc writer's
 * per-doc lock (`knowledge/page-icon.ts`), so it reaches the `.md`, the CRDT and
 * every open editor like typing, and agents make the same change with the MCP
 * tool `set_page_icon`. `icon: null` clears it: the page shows its type's icon.
 *
 * Gate: `effectivePermission` must be `edit` (403 `no_write_access`; an unknown,
 * deleted or unreadable note is 404). Content that never reached the server is
 * 409 `content_not_on_server`; a frontmatter shape the planner does not model is
 * 409 with nothing written. A verified page is 409 `verified_locked` unless
 * `editVerified: true`, and a change then sends it back to review
 * (`governance/verified-lock.ts`). The answer is `{ revision, changed }`.
 */

export interface NoteIconRouteDeps {
  docWriter: DocWriter;
}

const MAX_BODY_BYTES = 1024;

export function createNoteIconRoutes(deps: NoteIconRouteDeps): Hono {
  const routes = new Hono();

  routes.put("/notes/:docId/icon", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId");

    const raw = await c.req.text();
    if (raw.length > MAX_BODY_BYTES) return c.json({ error: "Body too large", code: "body_too_large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: "Body must be JSON", code: "invalid_body" }, 400);
    }
    const b = body as { icon?: unknown; color?: unknown; editVerified?: unknown } | null;
    if (!b || typeof b !== "object" || b.icon === undefined) {
      return c.json({ error: "icon is required (a name, or null to clear it)", code: "invalid_icon" }, 400);
    }
    let input;
    try {
      input = parsePageIcon(b.icon, b.color);
    } catch (err) {
      if (err instanceof PageIconError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }

    const { rows } = await pool.query<{ vault_id: string }>(
      "SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note", code: "not_found" }, 404);
    const permission = await effectivePermission(session.userId, docId);
    if (permission === "none") return c.json({ error: "Unknown note", code: "not_found" }, 404);
    if (permission !== "edit") {
      return c.json({ error: "You can read this page but not change it", code: "no_write_access" }, 403);
    }
    // The verified lock (governance/verified-lock.ts): a verified page is
    // changed only on purpose, and the change sends it back to review.
    if (b.editVerified !== undefined && typeof b.editVerified !== "boolean") {
      return c.json({ error: "editVerified must be a boolean", code: "invalid_body" }, 400);
    }
    const lock = await readVerifiedLock(docId);
    if (lock?.locked && b.editVerified !== true) {
      return c.json({ error: VERIFIED_LOCKED_MESSAGE, code: VERIFIED_LOCKED_CODE, reviewer: lock.reviewer }, 409);
    }
    if ((await deps.docWriter.peekContent(note.vault_id, docId)) === null) {
      return c.json({ error: "This page's text has not reached the server yet", code: "content_not_on_server" }, 409);
    }

    let changed = false;
    try {
      const { revision } = await deps.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          const ops = planSetPageIcon(current, input);
          changed = ops.length > 0;
          return ops;
        },
        { userId: session.userId },
        { durable: true },
      );
      if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
      if (changed && lock?.locked) {
        await recordUnlock(lock, { userId: session.userId }, "http");
        await sendBackToReview(docId, { userId: session.userId }, revision);
      }
      return c.json({ revision, changed });
    } catch (err) {
      if (err instanceof SetPropertyError) {
        return c.json({ error: "This page's properties are written in a way this can't change", code: err.code }, 409);
      }
      throw err;
    }
  });

  return routes;
}
