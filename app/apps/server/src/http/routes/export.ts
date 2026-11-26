import { Hono } from "hono";
import type { Context } from "hono";
import { pool } from "../../db/pool.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault, listVisibleFolders, vaultAccess } from "../../permissions/vault-docs.js";
import { egressBody, egressCheck } from "../../egress/policy.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { getSession } from "../session.js";
import {
  EXPORT_FORMATS,
  EXPORT_MAX_PAGES,
  exportFolder,
  exportPage,
  type ExportFile,
  type ExportFormat,
  type ExportOptions,
  type ExportPage,
} from "../../export/service.js";
import { safeTimeZone } from "../../export/stamp.js";
import { ExportRenderError } from "../../export/renderHost.js";

/**
 * Page and folder export (Markdown, Word, PDF).
 *
 *   GET /api/notes/:docId/export?format=md|docx|pdf&images=1&stamp=1&tz=
 *   GET /api/vaults/:vaultId/export?format=…&folderId=&images=1&stamp=1&tz=
 *   GET /api/vaults/:vaultId/export/summary?folderId=
 *
 * Who may export is exactly who may read: `effectivePermission` for a page,
 * `listReadableDocsInVault` for a folder (so personal spaces, item-Private
 * notes and deleted notes never go into an archive), then the managed-space
 * egress gate (`egressCheck` destination `export`: owner/admin only for
 * managed content, audited). A folder export that reaches ANY managed page a
 * member may not export is refused whole rather than silently thinned, so
 * the archive never claims to be the folder when it is not.
 *
 * `images` and `stamp` default on. `tz` is the reader's IANA zone for the
 * stamp's dates (UTC when missing or unknown).
 */

export interface ExportRouteDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

function flag(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  return v === "1" || v === "true";
}

function parseFormat(v: string | undefined): ExportFormat | null {
  return (EXPORT_FORMATS as readonly string[]).includes(v ?? "") ? (v as ExportFormat) : null;
}

/** RFC 6266: an ASCII fallback plus the exact UTF-8 name. */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function send(c: Context, file: ExportFile): Response {
  return c.body(new Uint8Array(file.data), 200, {
    "Content-Type": file.contentType,
    "Content-Disposition": contentDisposition(file.filename),
    "Content-Length": String(file.data.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
}

/** Build and send; a renderer that ran out of time or broke is a 422, not a 500. */
async function build(c: Context, make: () => Promise<ExportFile>): Promise<Response> {
  try {
    return send(c, await make());
  } catch (err) {
    if (err instanceof ExportRenderError) {
      const error =
        err.code === "export_too_complex"
          ? "This export is too large or complex to build. Try Markdown, or export fewer pages."
          : "This export could not be built. Try Markdown instead.";
      return c.json({ error, code: err.code }, 422);
    }
    throw err;
  }
}

async function userName(userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ name: string | null }>(`SELECT name FROM "user" WHERE id = $1`, [userId]);
  return rows[0]?.name?.trim() || null;
}

interface FolderRow {
  id: string;
  path: string;
  name: string;
}

async function folderInVault(vaultId: string, folderId: string): Promise<FolderRow | null> {
  const { rows } = await pool.query<FolderRow>(
    "SELECT id, path, name FROM folders WHERE id = $1 AND vault_id = $2",
    [folderId, vaultId],
  );
  return rows[0] ?? null;
}

/** Live notes under `folder` (its whole subtree; the vault when null) that `readable` holds. */
async function pagesUnder(
  vaultId: string,
  folder: FolderRow | null,
  readable: Set<string>,
): Promise<Array<{ docId: string; relPath: string }>> {
  if (readable.size === 0) return [];
  const prefix = folder ? `${folder.path.toLowerCase()}/` : "";
  const { rows } = await pool.query<{ id: string; rel_path: string }>(
    `SELECT id, rel_path FROM notes
      WHERE vault_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])
        AND ($3 = '' OR left(lower(rel_path), length($3)) = $3)
        AND lower(rel_path) LIKE '%.md'
      ORDER BY rel_path`,
    [vaultId, [...readable], prefix],
  );
  return rows.map((r) => ({ docId: r.id, relPath: r.rel_path }));
}

export function createExportRoutes(deps: ExportRouteDeps): Hono {
  const routes = new Hono();

  routes.get("/notes/:docId/export", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const format = parseFormat(c.req.query("format"));
    if (!format) return c.json({ error: "format must be md, docx or pdf", code: "invalid_format" }, 400);
    const docId = c.req.param("docId");

    const { rows } = await pool.query<{ vault_id: string; rel_path: string; organization_id: string }>(
      `SELECT n.vault_id, n.rel_path, v.organization_id
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = $1 AND n.deleted_at IS NULL`,
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);
    if ((await effectivePermission(session.userId, docId)) === "none") {
      return c.json({ error: "You do not have access to this note", code: "no_access" }, 403);
    }
    const role = await orgRole(note.organization_id, session.userId);
    const egress = await egressCheck(
      { kind: "user", userId: session.userId, organizationId: note.organization_id },
      [docId],
      { type: "export" },
      { isAdmin: role === "owner" || role === "admin" },
    );
    if (!egress.allowed) return c.json(egressBody(egress.reason), 403);

    const text = await deps.docWriter.peekContent(note.vault_id, docId);
    if (text === null) {
      return c.json({ error: "This note's content has not reached the server yet", code: "content_not_on_server" }, 409);
    }
    const opts: ExportOptions = {
      format,
      images: flag(c.req.query("images"), true),
      stamp: flag(c.req.query("stamp"), true),
      timeZone: safeTimeZone(c.req.query("tz")),
      exporter: { userId: session.userId, name: await userName(session.userId) },
    };
    const page: ExportPage = { docId, vaultId: note.vault_id, relPath: note.rel_path, text };
    return build(c, () => exportPage(page, opts));
  });

  /** Resolve the vault, membership, optional folder and the readable pages under it. */
  async function folderScope(c: Context, userId: string) {
    const vaultId = c.req.param("vaultId") ?? "";
    const access = await vaultAccess(pool, userId, vaultId);
    if (!access) return { error: c.json({ error: "Unknown workspace" }, 404) } as const;
    if (!access.role) return { error: c.json({ error: "Not a member of this workspace", code: "not_a_member" }, 403) } as const;
    const folderId = c.req.query("folderId");
    let folder: FolderRow | null = null;
    if (folderId) {
      folder = await folderInVault(vaultId, folderId);
      // A folder the caller may not see in the tree is unknown to them: its
      // name must not come back through the summary (same set as /api/folders).
      if (folder && !(await listVisibleFolders(userId, vaultId)).some((f) => f.id === folder!.id)) folder = null;
      if (!folder) return { error: c.json({ error: "Unknown folder", code: "folder_not_found" }, 404) } as const;
    }
    const readable = await listReadableDocsInVault(userId, vaultId);
    const pages = await pagesUnder(vaultId, folder, readable);
    const { rows } = await pool.query<{ name: string }>("SELECT name FROM vaults WHERE id = $1", [vaultId]);
    return { vaultId, access, folder, pages, name: folder?.name ?? rows[0]?.name ?? "Vault" } as const;
  }

  routes.get("/vaults/:vaultId/export/summary", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const scope = await folderScope(c, session.userId);
    if ("error" in scope) return scope.error;
    return c.json({
      name: scope.name,
      folderId: scope.folder?.id ?? null,
      pages: scope.pages.length,
      maxPages: EXPORT_MAX_PAGES,
    });
  });

  routes.get("/vaults/:vaultId/export", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const format = parseFormat(c.req.query("format"));
    if (!format) return c.json({ error: "format must be md, docx or pdf", code: "invalid_format" }, 400);
    const scope = await folderScope(c, session.userId);
    if ("error" in scope) return scope.error;
    if (scope.pages.length === 0) return c.json({ error: "Nothing here you can export", code: "nothing_to_export" }, 404);
    if (scope.pages.length > EXPORT_MAX_PAGES) {
      return c.json(
        { error: `A folder export holds at most ${EXPORT_MAX_PAGES} pages`, code: "export_too_large", pages: scope.pages.length },
        413,
      );
    }
    const isAdmin = scope.access.role === "owner" || scope.access.role === "admin";
    const egress = await egressCheck(
      { kind: "user", userId: session.userId, organizationId: scope.access.organizationId },
      scope.pages.map((p) => p.docId),
      { type: "export" },
      { isAdmin },
    );
    if (!egress.allowed) return c.json(egressBody(egress.reason), 403);

    const pages: ExportPage[] = [];
    for (const p of scope.pages) {
      const text = await deps.docWriter.peekContent(scope.vaultId, p.docId);
      // A note whose content never reached the server has nothing to export.
      if (text === null) continue;
      pages.push({ docId: p.docId, vaultId: scope.vaultId, relPath: p.relPath, text });
    }
    if (pages.length === 0) return c.json({ error: "Nothing here you can export", code: "nothing_to_export" }, 404);
    const opts: ExportOptions = {
      format,
      images: flag(c.req.query("images"), true),
      stamp: flag(c.req.query("stamp"), true),
      timeZone: safeTimeZone(c.req.query("tz")),
      exporter: { userId: session.userId, name: await userName(session.userId) },
    };
    return build(c, () => exportFolder(pages, scope.name, opts));
  });

  return routes;
}
