import { randomBytes, randomUUID } from "node:crypto";
import { auditByUser } from "../../system/audit.js";
import { inPersonalSpace, resourceLabel } from "../../system/describe.js";
import { Hono } from "hono";
import type { Context } from "hono";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { BRAND_NAME } from "../../brand.js";
import { orgRole } from "../../permissions/lookup.js";
import { ancestorFolderIds, effectivePermission } from "../../permissions/resolver.js";
import { personalSpaceOwner } from "../../permissions/personal-spaces.js";
import { getSession } from "../session.js";
import { renderNoteHtml } from "../../render/note-html.js";
import {
  publicNoteAssetReferences,
  publicNoteReferencesAsset,
  redactPrivateCoverSources,
  renderPresentation,
} from "../../render/presentation.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import {
  egressBody,
  egressCheck,
  isBlobWithheldFromPublic,
  isDocManaged,
} from "../../egress/policy.js";
import { knowledgeBaseOfDoc, publishedRelPath } from "../../knowledge/base.js";
import { currentApproval } from "../../approvals/store.js";

/**
 * Public note links — the "anyone with the link can view" sibling of the
 * private `/open/note/…` deep link.
 *
 *   POST/GET/DELETE /api/notes/:docId/public-link   mint / inspect / revoke
 *   GET  /p/:token                                  the public read-only page
 *   GET  /p/:token/a/<rel_path>                     images the note embeds
 *
 * Access model: the token IS the capability. 24 random bytes (192 bits) of
 * base64url — entropy is the enumeration defense, so there is deliberately no
 * per-IP rate limiter here (managed deploys can add one at the reverse proxy).
 * Creation/revocation uses the same authority as share management
 * (`shares.ts` canManage): vault owner/admin or the note's creator.
 *
 * The public page is defensive on every axis: one byte-identical generic 404
 * for malformed/unknown/revoked tokens and deleted notes (nothing to
 * enumerate), `no-store` so revocation is instant, `no-referrer` so the token
 * never leaks via the Referer of an outbound link, and an escape-first
 * renderer (`render/note-html.ts`) so hostile note content can never become
 * markup.
 */

/** base64url of 24 bytes — exactly 32 chars, no padding. */
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

function mintToken(): string {
  return randomBytes(24).toString("base64url");
}

function publicOrigin(): string {
  try {
    return new URL(config.betterAuthUrl).origin;
  } catch {
    return "";
  }
}

function linkUrl(token: string): string {
  return `${publicOrigin()}/p/${token}`;
}

interface NoteInfo {
  vaultId: string;
  organizationId: string;
  createdBy: string | null;
  folderId: string | null;
}

/** The note, its collection and org — deleted notes are invisible here. */
async function liveNote(docId: string): Promise<NoteInfo | null> {
  const { rows } = await pool.query<{
    vault_id: string;
    organization_id: string;
    created_by: string | null;
    folder_id: string | null;
  }>(
    `SELECT n.vault_id, v.organization_id, n.created_by, n.folder_id
       FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    vaultId: row.vault_id,
    organizationId: row.organization_id,
    createdBy: row.created_by,
    folderId: row.folder_id,
  };
}

// ── Management API (session-gated) ──────────────────────────────────────────

export const publicLinkApiRoutes = new Hono();

/**
 * Same authority as `shares.ts` canManage for a file: org owner/admin or the
 * note's creator. Publishing a note to the open web is the widest possible
 * share, so it deliberately uses the share-management gate, not edit access.
 *
 * Read access is required ON TOP of it, and that is not redundant: the role no
 * longer implies read. In a Private vault, or under an item set to Private, an
 * owner can hold the management gate over a note they cannot open — and minting
 * a public link would have published its contents to the open web from a seat
 * that is not allowed to see them. Managing a restriction and reading through
 * it are different powers; only the first one is role-based.
 */
async function gate(
  userId: string,
  docId: string,
): Promise<
  | { ok: true; note: NoteInfo }
  | { ok: false; status: 404 | 403; error: string; code?: string }
> {
  const note = await liveNote(docId);
  if (!note) return { ok: false, status: 404, error: "Unknown note" };
  const role = await orgRole(note.organizationId, userId);
  const isAdmin = role === "owner" || role === "admin";
  const isCreator = note.createdBy !== null && note.createdBy === userId;
  // Someone else's personal space ("My notes") is theirs alone to publish
  // from, as it is theirs alone to share from (`shares.ts canManage`).
  const spaceOwner = await personalSpaceOwner(await ancestorFolderIds(pool, note.folderId));
  if (spaceOwner !== null && spaceOwner !== userId) {
    return {
      ok: false,
      status: 403,
      error: "This is in someone's personal space; only they can share it",
      code: "personal_space",
    };
  }
  if (!isAdmin && !isCreator) {
    return { ok: false, status: 403, error: "Not allowed to manage sharing here" };
  }
  if ((await effectivePermission(userId, docId)) === "none") {
    return { ok: false, status: 403, error: "No access to this note" };
  }
  return { ok: true, note };
}

interface LinkRow {
  id: string;
  doc_id: string;
  token: string;
  created_at: string;
}

publicLinkApiRoutes.post("/notes/:docId/public-link", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const docId = c.req.param("docId");
  const g = await gate(session.userId, docId);
  if (!g.ok) return c.json({ error: g.error, ...(g.code ? { code: g.code } : {}) }, g.status);

  // Managed spaces (S3c): the open web is outside company control, so a
  // managed note is never published — owners and admins included. Audited.
  const egress = await egressCheck(
    { kind: "user", userId: session.userId, organizationId: g.note.organizationId },
    [docId],
    { type: "public_link" },
  );
  if (!egress.allowed) return c.json(egressBody(egress.reason), 403);

  // Create-or-get: repeated copies must return the SAME url. The unique
  // doc_id key makes the race harmless — the loser's insert is a no-op and
  // both callers read back the one surviving row.
  const inserted = await pool.query<LinkRow>(
    `INSERT INTO public_links (id, doc_id, vault_id, org_id, token, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (doc_id) DO NOTHING
     RETURNING id, doc_id, token, created_at`,
    [randomUUID(), docId, g.note.vaultId, g.note.organizationId, mintToken(), session.userId],
  );
  const created = inserted.rows[0] ?? null;
  const row =
    created ??
    (
      await pool.query<LinkRow>(
        "SELECT id, doc_id, token, created_at FROM public_links WHERE doc_id = $1",
        [docId],
      )
    ).rows[0];
  if (!row) return c.json({ error: "Unknown note" }, 404);
  if (created) {
    await auditByUser(session.userId, {
      orgId: g.note.organizationId,
      area: "sharing",
      action: "public_link.create",
      summary: `Published ${await resourceLabel("file", docId)} to the web`,
      target: (await inPersonalSpace("file", docId).catch(() => true)) ? null : { type: "note", id: docId },
    });
  }
  return c.json(
    {
      id: row.id,
      docId: row.doc_id,
      token: row.token,
      url: linkUrl(row.token),
      createdAt: row.created_at,
      existing: created === null,
    },
    created === null ? 200 : 201,
  );
});

publicLinkApiRoutes.get("/notes/:docId/public-link", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const docId = c.req.param("docId");
  const g = await gate(session.userId, docId);
  if (!g.ok) return c.json({ error: g.error, ...(g.code ? { code: g.code } : {}) }, g.status);

  const { rows } = await pool.query<LinkRow>(
    "SELECT id, doc_id, token, created_at FROM public_links WHERE doc_id = $1",
    [docId],
  );
  const row = rows[0];
  return c.json({
    link: row
      ? {
          id: row.id,
          docId: row.doc_id,
          token: row.token,
          url: linkUrl(row.token),
          createdAt: row.created_at,
        }
      : null,
  });
});

publicLinkApiRoutes.delete("/notes/:docId/public-link", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const docId = c.req.param("docId");
  const g = await gate(session.userId, docId);
  if (!g.ok) return c.json({ error: g.error, ...(g.code ? { code: g.code } : {}) }, g.status);

  const removed = await pool.query("DELETE FROM public_links WHERE doc_id = $1", [docId]);
  if (removed.rowCount) {
    await auditByUser(session.userId, {
      orgId: g.note.organizationId,
      area: "sharing",
      action: "public_link.revoke",
      summary: `Stopped publishing ${await resourceLabel("file", docId)} to the web`,
      target: (await inPersonalSpace("file", docId).catch(() => true)) ? null : { type: "note", id: docId },
    });
  }
  // No disconnectDoc/onAclChanged: viewers are stateless HTTP requests, and no
  // sync-visible ACL changed. The next GET /p/<token> simply misses.
  return c.json({ revoked: true });
});

// ── Public pages (no auth) ──────────────────────────────────────────────────

export interface PublicPageDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

const PAGE_CSS = `
  :root {
    --bg-app: #ececf0; --bg-surface: #ffffff;
    --text-primary: #1a1a1e; --text-secondary: #6b6b76;
    --border: rgba(20, 20, 40, 0.09); --code-bg: #f1f1f4;
    --accent: #6d5ae6;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg-app: #101014; --bg-surface: #1d1d24;
      --text-primary: #f2f2f5; --text-secondary: #a6a6b2;
      --border: rgba(255, 255, 255, 0.09); --code-bg: #26262e;
      --accent: #8d7cf0;
    }
  }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
         margin: 0; background: var(--bg-app); color: var(--text-primary);
         line-height: 1.65; -webkit-font-smoothing: antialiased; }
  /* The app's editor sheet: a centred column at the same measure. */
  main { max-width: min(120ch, calc(100vw - 32px)); margin: 24px auto 48px;
         background: var(--bg-surface); border: 1px solid var(--border);
         border-radius: 14px; padding: 48px 64px 56px; }
  @media (max-width: 760px) { main { padding: 28px 20px 36px; margin: 0 auto 24px;
         border-radius: 0; border-left: none; border-right: none; } }
  .page-top { display: flex; align-items: center; gap: 12px; justify-content: space-between;
              margin-bottom: 20px; }
  a.open-app { display: inline-block; padding: 7px 16px; border-radius: 999px;
               background: var(--text-primary); color: var(--bg-surface);
               text-decoration: none; font-weight: 600; font-size: 0.9rem;
               white-space: nowrap; }
  article h1, article h2, article h3 { line-height: 1.3; }
  article img { max-width: 100%; height: auto; border-radius: 6px; }
  article pre { background: var(--code-bg); padding: 0.8rem 1rem; border-radius: 8px;
                overflow-x: auto; }
  article code { background: var(--code-bg); padding: 0.1em 0.35em; border-radius: 4px;
                 font-size: 0.92em; font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace; }
  article pre code { background: none; padding: 0; }
  article blockquote { margin: 0; padding-left: 1rem; border-left: 3px solid var(--border);
                       color: var(--text-secondary); }
  article a { color: var(--accent); }
  .wikilink { color: var(--text-secondary); border-bottom: 1px dotted var(--border); }
  /* Tables — the editor's exact treatment: natural column widths, cells wrap
     at a readable measure, a wide table scrolls in its wrapper. */
  .md-table { margin: 12px 0; overflow-x: auto; contain: inline-size; }
  .md-table table { border-collapse: collapse; width: max-content; font-size: 0.95em; }
  .md-table th, .md-table td { border: 1px solid var(--border); padding: 4px 12px;
                               text-align: left; vertical-align: top; max-width: 42ch; }
  .md-table th { font-weight: 600; }
  .md-table::-webkit-scrollbar { height: 8px; }
  .md-table::-webkit-scrollbar-thumb { background-color: var(--border); border-radius: 4px; }
  .md-table::-webkit-scrollbar-track { background: transparent; }
  footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--border);
           font-size: 0.85rem; color: var(--text-secondary); }
  footer a { color: inherit; }
  h1.doc-title { font-size: 1.7rem; margin: 0; }
  .doc-heading { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .doc-title { overflow-wrap: anywhere; }
  .note-icon { width: 36px; height: 36px; object-fit: contain; font-size: 30px; flex: none; }
  .note-icon-lucide { display: block; }
  .icon-color-violet { color: #7c5cff; }
  .icon-color-blue { color: #2f7de1; }
  .icon-color-teal { color: #0d9488; }
  .icon-color-green { color: #3f9d54; }
  .icon-color-amber { color: #d99114; }
  .icon-color-orange { color: #e0702f; }
  .icon-color-rose { color: #d94f77; }
  .icon-color-slate { color: #64748b; }
  .note-cover { display: block; width: 100%; object-fit: cover; border-radius: 8px; margin-bottom: 24px; }
  .note-cover-linen { background: repeating-linear-gradient(0deg, transparent 0 3px, #8276640d 3px 4px), #e7dfcf; }
  .note-cover-graphite { background: linear-gradient(135deg, #27292d, #52565c); }
  .note-cover-moss { background: linear-gradient(135deg, #617861, #b9c6a4); }
  .note-cover-dusk { background: linear-gradient(135deg, #645874, #b69298); }
  article mark { color: #202028; background: #f7e8a1; border-radius: 2px; }
  article mark[data-noam-color="green"] { background: #c6e8bb; }
  article mark[data-noam-color="blue"] { background: #bfdcf5; }
  article mark[data-noam-color="pink"] { background: #f5c5da; }
  article mark[data-noam-color="purple"] { background: #ddccf2; }
  @media (max-width: 520px) { .page-top { align-items: flex-start; flex-direction: column; } }
`;

function pageShell(title: string, inner: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${esc(title)} · ${esc(BRAND_NAME)}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
${inner}
<footer>Shared via ${esc(BRAND_NAME)} · <a href="https://noamapp.io" rel="noopener noreferrer">Get ${esc(BRAND_NAME)}</a></footer>
</main>
</body>
</html>`;
}

/** Headers every /p/* response carries — misses included, so 404s don't
 *  differ from hits on anything but the body. */
const PAGE_HEADERS: Record<string, string> = {
  // Revocation must be instant, and the token must never leak via Referer.
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
};

/** One generic page for malformed/unknown/revoked/deleted — byte-identical on
 *  purpose, so the response can't confirm that a link ever existed. */
const NOT_FOUND_HTML = pageShell(
  "Link not found",
  `<h1 class="doc-title">This link doesn&#39;t exist or has been turned off</h1>
<p>The person who shared it can create a new one from ${esc(BRAND_NAME)}.</p>`,
);

interface PublicNoteRow {
  doc_id: string;
  vault_id: string;
  org_id: string;
  title: string | null;
  rel_path: string;
}

async function noteForToken(token: string): Promise<PublicNoteRow | null> {
  if (!TOKEN_RE.test(token)) return null;
  const { rows } = await pool.query<PublicNoteRow>(
    `SELECT pl.doc_id, pl.vault_id, pl.org_id, n.title, n.rel_path
       FROM public_links pl
       JOIN notes n ON n.id = pl.doc_id AND n.deleted_at IS NULL
      WHERE pl.token = $1`,
    [token],
  );
  return rows[0] ?? null;
}

/** Display title: stored title, else the filename without extension. */
function noteTitle(row: PublicNoteRow): string {
  const t = row.title?.trim();
  if (t) return t.replace(/\.md$/i, "");
  const stem = row.rel_path.split("/").pop() ?? row.rel_path;
  return stem.replace(/\.md$/i, "");
}

/** Passive image types only — never SVG (active content). */
const IMAGE_MIME_ALLOWLIST = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

export function createPublicPageRoutes(deps: PublicPageDeps): Hono {
  const app = new Hono();

  /**
   * The text a link shows. Inside a knowledge base that is the PUBLISHED text
   * (its current approval), never the live draft, whenever the link was minted:
   * marking a folder as a knowledge base switches its links to the verified
   * version, and a page never verified is a miss (`undefined`). Elsewhere it
   * is the live text; null = content never reached this server. The title follows the same rule.
   */
  const shown = async (
    row: PublicNoteRow,
  ): Promise<{ text: string | null; title: string } | undefined> => {
    if (await knowledgeBaseOfDoc(row.doc_id)) {
      const approval = await currentApproval(row.doc_id);
      if (!approval) return undefined;
      // The name it had when it was verified: a rename since is draft metadata too.
      const path = publishedRelPath(row.rel_path, approval.relPath);
      const stem = (path.split("/").pop() ?? path).replace(/\.md$/i, "");
      return { text: approval.content, title: stem };
    }
    return { text: await deps.docWriter.peekContent(row.vault_id, row.doc_id), title: noteTitle(row) };
  };

  const miss = (c: Context) => c.html(NOT_FOUND_HTML, 404, PAGE_HEADERS);

  app.get("/p/:token", async (c) => {
    const token = c.req.param("token");
    const row = await noteForToken(token);
    if (!row) return miss(c);
    // A note that is managed NOW is not served, whenever its link was minted:
    // marking a folder managed (or moving a note into one) turns its links
    // off without touching the rows, and unmarking turns them back on.
    if (await isDocManaged(row.doc_id)) return miss(c);

    // null = content never reached this server; render as empty, not a miss —
    // the link is real and the note exists. A knowledge base page shows its
    // published text, and one never verified is a miss.
    const view = await shown(row);
    if (view === undefined) return miss(c);
    const md = view.text ?? "";
    const publicAssetReferences = publicNoteAssetReferences(md);
    const renderOptions = {
      assetUrl: (rel: string) =>
        publicAssetReferences.has(rel)
          ? `/p/${token}/a/${rel.split("/").map(encodeURIComponent).join("/")}`
          : null,
    };
    const { bodyHtml } = renderNoteHtml(redactPrivateCoverSources(md), renderOptions);
    const { iconHtml, coverHtml } = renderPresentation(md, renderOptions);
    const title = view.title;
    // The private-link flow, one click away: /open/note bounces into the app,
    // where the viewer's own session and ACL decide what they see — the button
    // grants nothing the ids don't already carry.
    const openHref = `/open/note/${encodeURIComponent(row.org_id)}/${encodeURIComponent(row.doc_id)}`;
    return c.html(
      pageShell(
        title,
        `${coverHtml}<div class="page-top"><div class="doc-heading">${iconHtml}<h1 class="doc-title">${esc(title)}</h1></div><a class="open-app" href="${esc(openHref)}">Open in ${esc(BRAND_NAME)}</a></div>\n<article>${bodyHtml}</article>`,
      ),
      200,
      PAGE_HEADERS,
    );
  });

  // Images the note embeds, scoped by the same token. The containment check —
  // the note's own current text must reference the path — is the per-note twin
  // of `canReadAttachment`, but exact rather than index-lagged: the token
  // grants this note, so it grants only what this note shows.
  app.get("/p/:token/a/*", async (c) => {
    const token = c.req.param("token");
    const row = await noteForToken(token);
    if (!row) return miss(c);
    if (await isDocManaged(row.doc_id)) return miss(c);

    const prefix = `/p/${token}/a/`;
    let relPath: string;
    try {
      relPath = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      return miss(c);
    }
    if (
      relPath === "" ||
      relPath.includes("\\") ||
      relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      return miss(c);
    }

    const md = (await shown(row))?.text;
    if (!md || !publicNoteReferencesAsset(md, relPath)) return miss(c);
    // An attachment that lives in a managed folder, or that a managed note
    // embeds, does not leave through an unmanaged note's link either.
    if (await isBlobWithheldFromPublic(row.vault_id, relPath)) return miss(c);

    const { rows } = await pool.query<{ id: string; mime: string | null }>(
      "SELECT id, mime FROM blobs WHERE vault_id = $1 AND rel_path = $2",
      [row.vault_id, relPath],
    );
    const blob = rows[0];
    // The stored mime is uploader-controlled: only passive image types render.
    if (!blob || !blob.mime || !IMAGE_MIME_ALLOWLIST.has(blob.mime)) return miss(c);

    const { rows: dataRows } = await pool.query<{ data: Buffer | null }>(
      "SELECT data FROM blobs WHERE id = $1",
      [blob.id],
    );
    const data = dataRows[0]?.data;
    if (!data) return miss(c);
    return c.body(data, 200, {
      ...PAGE_HEADERS,
      "Content-Type": blob.mime,
      "Content-Length": String(data.byteLength),
      "Content-Disposition": "inline",
    });
  });

  return app;
}
