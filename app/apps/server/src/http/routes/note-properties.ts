import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { planSetProperty, SetPropertyError } from "../../knowledge/frontmatter-set.js";
import { revisionOf, StaleRevisionError, type DocWriter } from "../../mcp/doc-writer.js";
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
 * Set or clear one frontmatter property of a note (session-authenticated):
 *
 *   PUT /api/notes/:docId/property   { key, value: string | null, expectedRevision?, editVerified? }
 *
 * The write behind the web's board (a card moved to another lane) and table.
 * It is an ordinary edit of the note's Markdown: one minimal span replacement
 * planned under the doc writer's per-doc lock (`knowledge/frontmatter-set.ts`),
 * so it lands in the `.md`, the CRDT and every open editor exactly like typing,
 * and agents read the same value through MCP. A shape the planner does not
 * support (a list, a multi-line value, a duplicate key) is refused with 409 and
 * the note is left byte for byte as it was.
 *
 * Gate: `effectivePermission` must be `edit` (403 `no_write_access` otherwise,
 * 404 for an unknown or deleted note). A note whose content never reached the
 * server is 409 `content_not_on_server` — "not uploaded" is not "empty", and
 * writing into it would seed a doc the owner's device has not pushed yet.
 * `expectedRevision` (sha256 of the body, as `read_note` and `/notes-list`
 * report it) makes the write conditional: 409 `revision_conflict` +
 * `currentRevision`. A verified page (`governance/verified-lock.ts`) is 409
 * `verified_locked` unless `editVerified: true`, and a change then sends it
 * back to review. The answer is `{ revision, changed }`.
 */

export interface NotePropertyRouteDeps {
  docWriter: DocWriter;
}

const MAX_BODY_BYTES = 4096;

export function createNotePropertyRoutes(deps: NotePropertyRouteDeps): Hono {
  const routes = new Hono();

  routes.put("/notes/:docId/property", async (c) => {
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
    const b = body as { key?: unknown; value?: unknown; expectedRevision?: unknown; editVerified?: unknown } | null;
    if (!b || typeof b !== "object" || typeof b.key !== "string") {
      return c.json({ error: "key is required", code: "invalid_key" }, 400);
    }
    if (b.value !== null && typeof b.value !== "string") {
      return c.json({ error: "value must be a string or null", code: "invalid_value" }, 400);
    }
    if (b.expectedRevision !== undefined && (typeof b.expectedRevision !== "string" || !/^[0-9a-f]{64}$/.test(b.expectedRevision))) {
      return c.json({ error: "expectedRevision must be a sha256 hex string", code: "invalid_revision" }, 400);
    }
    const key = b.key;
    const value = b.value as string | null;
    const expected = b.expectedRevision as string | undefined;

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

    // Validate the key and value before touching the doc, so a bad request
    // never opens a session on it.
    try {
      planSetProperty("", key, value);
    } catch (err) {
      if (err instanceof SetPropertyError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }

    if ((await deps.docWriter.peekContent(note.vault_id, docId)) === null) {
      return c.json(
        { error: "This page's text has not reached the server yet", code: "content_not_on_server" },
        409,
      );
    }

    let changed = false;
    try {
      const { revision } = await deps.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          if (expected !== undefined) {
            const actual = revisionOf(current);
            if (actual !== expected) throw new StaleRevisionError(expected, actual);
          }
          const ops = planSetProperty(current, key, value);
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
      if (err instanceof StaleRevisionError) {
        return c.json(
          { error: "The page changed since you loaded it", code: "revision_conflict", currentRevision: err.actual },
          409,
        );
      }
      if (err instanceof SetPropertyError) {
        return c.json({ error: err.message, code: err.code }, err.code === "invalid_key" || err.code === "invalid_value" ? 400 : 409);
      }
      throw err;
    }
  });

  return routes;
}
