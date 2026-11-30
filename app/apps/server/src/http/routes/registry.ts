import { isRename, sendBackForRename } from "../../governance/rename-review.js";
import { randomUUID } from "node:crypto";
import { ACCESS_CHECK_MAX } from "@noam/contracts/access";
import { Hono } from "hono";
import { config } from "../../config.js";
import { pool } from "../../db/pool.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { canCreateIn, canEditDoc, canEditFolder } from "../../permissions/http-gates.js";
import { effectivePermission } from "../../permissions/resolver.js";
import {
  listDeletedReadableDocsInVault,
  listReadableDocsInVault,
  listVisibleFolders,
} from "../../permissions/vault-docs.js";
import { purgeNoteIndex } from "../../index/indexer.js";
import {
  TreeOpError,
  deleteFolderCascade,
  deleteFolderIfEmpty,
  findFolder,
  findNote,
  moveFolder,
  moveNote,
  planFolderMove,
  planNoteMove,
  resolveFolderParent,
  resolveParentFolder,
} from "../../registry/tree-ops.js";
import { getSession } from "../session.js";
import { hiddenNotesAmong } from "../../registry/note-kinds.js";
import { egressBody, managedMoveCheck } from "../../egress/policy.js";
import { ROOT_FOLDER_ADMIN_ONLY_MESSAGE } from "../../mcp/service.js";

/** Client-supplied doc ids are UUIDs in practice; anything longer is refused (keys and logs embed them). */
export const MAX_CLIENT_DOC_ID = 128;

/** Most doc ids one `POST /vaults/:id/access-check` may ask about. The desktop
 *  imports the same contract and chunks requests to avoid a 400. */
export { ACCESS_CHECK_MAX };

/** Run `fn` over items with at most `limit` in flight, preserving nothing about
 *  order (callers here collect into a set/array they sort or don't care about).
 *  A rejection propagates, which is what turns a database failure into a 500
 *  rather than a partial, quietly-wrong answer. */
async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (cursor < items.length) await fn(items[cursor++]);
    }),
  );
}

export interface RegistryDeps {
  /** Force-close live sync sockets for a doc, so an editor open on a note that
   *  just got deleted out from under it reconnects and learns it's gone. */
  disconnectDoc?: (vaultId: string, docId: string) => void;
  /**
   * Called after any change to a vault's folder/note structure (create, rename,
   * move, delete). The vault channel broadcasts a `registry` control frame so
   * every open client re-pulls the registry and updates its local tree live —
   * without this, structural changes only surfaced on the next app restart.
   *
   * `originId` is the calling client's `x-noam-origin` (the same opaque id it
   * sends in its vault-channel hello), or null when it didn't send one. The
   * channel uses it to skip notifying the client that caused the change: a
   * 500-note reconcile otherwise bounced ~1,100 `registry` frames back at its
   * own author, each triggering a full per-subscriber ACL recompute.
   */
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
}

/** Header carrying the calling client's opaque instance id (see RegistryDeps). */
export const ORIGIN_HEADER = "x-noam-origin";

/**
 * Is this vault's ROOT closed to new folders/notes?
 *
 * "Freeze root" is a structural latch, not a permission: once a team has agreed
 * the top-level shape, nothing new lands beside it — by anyone, owners and
 * admins included. Making it role-scoped would defeat the point, because the
 * accidental root folder is nearly always created by someone who *does* have
 * permission. An owner/admin lifts the latch first, then creates.
 *
 * Only the root is affected. Everything nested keeps its normal ACL.
 */
export async function isRootFrozen(vaultId: string): Promise<boolean> {
  const { rows } = await pool.query<{ root_frozen: boolean }>(
    "SELECT root_frozen FROM vaults WHERE id = $1",
    [vaultId],
  );
  return rows[0]?.root_frozen === true;
}

/**
 * The 403 body for a member adding a TOP-LEVEL folder. Top-level folders are the
 * company's shared spaces (a team's folder, a department's), and only owners and
 * admins add one, so a vault does not sprawl into one space per person. Members
 * still create folders inside any folder they can edit, their My notes included
 * (which the server makes itself, `registry/personal-space.ts`). Notes at the
 * root are untouched: this is about spaces, not pages. Checked after the write
 * gate and the frozen root, so a member who could not write there anyway, or
 * hits a frozen root, is told that first.
 */
const isAdminRole = (role: string | null): boolean => role === "owner" || role === "admin";

const ROOT_FOLDER_ADMIN_ONLY_ERROR = {
  error: ROOT_FOLDER_ADMIN_ONLY_MESSAGE,
  code: "root_folder_admin_only",
} as const;

/** The 403 body every frozen-root refusal shares, so clients can match on a code. */
const ROOT_FROZEN_ERROR = {
  error: "This workspace's root is frozen — create this inside a folder instead.",
  code: "root_frozen",
} as const;

/**
 * The 403 body every permission refusal on a CREATE shares.
 *
 * It carries a `code` for the same reason `ROOT_FROZEN_ERROR` does: the desktop
 * explains a failed registration by its code and nothing else
 * (`lib/sync/registry.ts recordFailure`), so a refusal without one counts
 * silently toward "N items not synced" with no reason attached.
 *
 * **Precedence, deliberately: permission first, frozen root second.** Both
 * checks can fire on the same request (a read-only user creating at a frozen
 * root), and the permission gate runs first — telling someone to "move it into
 * a folder" is useless advice when they may not write to that folder either,
 * and it would leak that the root is frozen to someone with no write access at
 * all. A caller who may write still gets `root_frozen`, which is the case the
 * desktop's toast is for.
 */
const NO_WRITE_ACCESS_ERROR = (kind: "note" | "folder" | "file") =>
  ({
    error: `You do not have permission to create a ${kind} here.`,
    code: "no_write_access",
  }) as const;

/** 400 body for a path that disagrees with its folder (or names a folder that
 *  does not exist). Terminal for the desktop's `withRetry`, which is right: the
 *  request is wrong, not the network. */
function pathFolderMismatch(err: TreeOpError) {
  return { error: err.message, code: "path_folder_mismatch" } as const;
}

/** Colors are a short id from the client's palette (`lib/appearance`), or null
 *  to clear. Anything else is ignored rather than stored. */
function normalizeColor(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 32) return undefined;
  return value;
}

/**
 * Registry API (session-authenticated). Lets the client map local vault files to
 * server doc_ids: create/list/rename/delete vaults, folders, notes, files.
 * doc_id is the join key between the .md file, the Yjs doc, and the relational
 * rows, and is NEVER changed by a rename/move — only the path columns move, so a
 * note keeps one identity across devices (spec: "key by doc_id, never by path").
 */
export function createRegistryRoutes(deps: RegistryDeps = {}): Hono {
  const registryRoutes = new Hono();
  // `c` is threaded in so the origin travels with the notification. It is a hint
  // only — a client that omits or forges it just gets told to re-pull, which is
  // exactly the pre-existing behaviour. It never affects authorization.
  const changed = (c: { req: { header: (n: string) => string | undefined } }, vaultId: string) =>
    deps.onRegistryChanged?.(vaultId, c.req.header(ORIGIN_HEADER) ?? null);

  // ── vaults ─────────────────────────────────────────────────────────────────
  registryRoutes.post("/vaults", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const name = body.name;
    const organizationId = body.organizationId ?? session.activeOrganizationId;
    if (typeof name !== "string" || !name) {
      return c.json({ error: "name is required" }, 400);
    }
    if (typeof organizationId !== "string" || !organizationId) {
      return c.json({ error: "organizationId is required (no active org)" }, 400);
    }

    const role = await orgRole(organizationId, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only workspace owner/admin can create workspaces" }, 403);
    }

    // Is this the org's FIRST note collection? Asked before the insert, because
    // the answer decides whether the default access posture applies (below).
    const { rows: existing } = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM vaults WHERE organization_id = $1",
      [organizationId],
    );
    const isFirstVault = existing[0]?.n === "0";

    const id = randomUUID();
    await pool.query(
      "INSERT INTO vaults (id, organization_id, name) VALUES ($1, $2, $3)",
      [id, organizationId, name],
    );

    // Shared-with-team by default: a brand-new vault gets an org-wide `edit`
    // grant, so anyone invited can read and write its notes the moment they
    // join.
    //
    // This replaces an earlier private-by-default posture. That one was right
    // about solo vaults and wrong about what vaults are FOR: you invited
    // someone, and they landed on an empty sidebar with no way to ask for
    // access. Owners can still lock a vault down — Access panel → Private
    // (`setVaultMode` in AccessPanel.tsx) sends `PUT /api/orgs/:orgId/team-access`,
    // which drops this row AND every per-folder/per-file org grant with it.
    //
    // Only on the first collection. The grant is keyed on the ORG (one org can
    // own several collections and the grant covers all of them), so re-running
    // it later would resurrect a grant an owner had deliberately revoked —
    // silently re-opening a vault they had set to Private. A default is only a
    // default at creation time; after that the owner's choice is the truth.
    if (isFirstVault) {
      await pool.query(
        `INSERT INTO shares
           (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
         VALUES ($1, $2, 'vault', $2, 'org', $2, 'edit', $3)
         ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
        [randomUUID(), organizationId, session.userId],
      );
    }
    return c.json({ id, organizationId, name, rootFrozen: false }, 201);
  });

  registryRoutes.get("/vaults", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { rows } = await pool.query(
      `SELECT v.id, v.organization_id, v.name, v.created_at, v.root_frozen
         FROM vaults v
         JOIN member m ON m."organizationId" = v.organization_id
        WHERE m."userId" = $1
        ORDER BY v.created_at ASC`,
      [session.userId],
    );
    return c.json({ vaults: rows });
  });

  /**
   * Vault-level settings. Today that is one latch: `rootFrozen`.
   *
   * Owner/admin only to WRITE; every member reads it from `GET /api/vaults`, so
   * a member's Settings page shows the toggle in its real state (disabled) and
   * their client can explain a refusal before the server has to.
   */
  registryRoutes.patch("/vaults/:vaultId", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    const role = await orgRole(org, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a workspace owner or admin can change workspace settings" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.rootFrozen !== "boolean") {
      return c.json({ error: "rootFrozen (boolean) required" }, 400);
    }
    const { rows } = await pool.query<{ id: string; name: string; root_frozen: boolean }>(
      "UPDATE vaults SET root_frozen = $2 WHERE id = $1 RETURNING id, name, root_frozen",
      [vaultId, body.rootFrozen],
    );
    // Every open client re-pulls the registry on this frame, which is also how
    // they learn the latch moved — no separate broadcast to keep in step.
    changed(c, vaultId);
    return c.json({ id: rows[0].id, name: rows[0].name, rootFrozen: rows[0].root_frozen }, 200);
  });

  /**
   * The vault's WHOLE structure, unfiltered — folders and notes, ids and paths,
   * no content. Owner/admin only.
   *
   * Every other listing here is ACL-filtered, which is right for sync and fatal
   * for administration: the moment an item is set to Private it leaves
   * `GET /api/notes`, its file leaves the manager's disk, and the Access panel —
   * which was drawing its list from that disk — lost the only row you could
   * un-Private it from. A restriction you cannot see is a restriction you cannot
   * lift.
   *
   * Deliberately a separate endpoint rather than a flag on the sync listings.
   * Those feed the reconciler, and an unfiltered response reaching it would have
   * the client materialise notes it has no right to sync. The two must not be
   * one call with a mode switch.
   */
  registryRoutes.get("/vaults/:vaultId/access-tree", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    const role = await orgRole(org, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a workspace owner or admin can manage access" }, 403);
    }
    // Someone ELSE's personal space ("My notes", migration 037) shows as its
    // folder row only: no note or subfolder inside it, because even a filename
    // is content its owner never shared. The caller's own space shows in full.
    const othersPersonal = `WITH RECURSIVE hidden AS (
         SELECT f.id FROM folders f JOIN personal_spaces p ON p.folder_id = f.id
          WHERE f.vault_id = $1 AND p.user_id <> $2
         UNION ALL
         SELECT f.id FROM folders f JOIN hidden h ON f.parent_id = h.id
       )`;
    const [folders, notes] = await Promise.all([
      pool.query<{ id: string; path: string; color: string | null }>(
        `${othersPersonal}
         SELECT id, path, color FROM folders
          WHERE vault_id = $1
            AND (id NOT IN (SELECT id FROM hidden)
                 OR id IN (SELECT folder_id FROM personal_spaces))
          ORDER BY path`,
        [vaultId, session.userId],
      ),
      // Paths and titles only. This bypasses the ACL, so it carries the minimum
      // that lets someone administer the tree and nothing that would let them
      // read a note they've shut themselves out of.
      pool.query<{ id: string; rel_path: string }>(
        `${othersPersonal}
         SELECT id, rel_path FROM notes
          WHERE vault_id = $1 AND deleted_at IS NULL
            AND (folder_id IS NULL OR folder_id NOT IN (SELECT id FROM hidden))
          ORDER BY rel_path`,
        [vaultId, session.userId],
      ),
    ]);
    return c.json({
      folders: folders.rows.map((f) => ({ id: f.id, path: f.path, color: f.color })),
      notes: notes.rows.map((n) => ({ id: n.id, relPath: n.rel_path })),
    });
  });

  /**
   * Second opinion on a set of docs, before the client deletes their files.
   *
   * `GET /api/notes` and the vault channel's `ready.revoked` both come from
   * `listReadableDocsInVault` — one function, so "absent from the listing" and
   * "named as revoked" are not two answers, they are the same answer read twice.
   * A regression inside that resolver would therefore make a client both see an
   * empty listing AND be told the docs were revoked, which is precisely the
   * authority it needs to remove every one of them, outright and uncapped.
   *
   * This route is the independent one. It answers per doc through
   * `permissions/resolver.ts effectivePermission` — different SQL, a different
   * walk (`locateDoc` + parent chain) — and the two are held in agreement by
   * `tests/vault-docs.test.ts` rather than by sharing code. So a bug in either
   * alone shows up here as a DISAGREEMENT, and the client's rule is that a
   * disagreement leaves the file on disk.
   *
   * Member-gated only: a member asking "may I still read the notes I already
   * hold?" is asking about ids they already have. It names nothing back — the
   * response is the subset that resolves to `none`, so it cannot be used to
   * enumerate a vault.
   *
   * **An id is either ANSWERED or left out.** Only ids with a row in THIS vault
   * reach the resolver; anything else — an id from another vault, an id that was
   * never here — is simply absent from `none`, and the client's rule for an
   * unanswered id is to keep the file. Reporting those as `none` would have been
   * a false confirmation on the one route whose entire job is to be a second
   * opinion: an id the caller can read perfectly well in a different vault would
   * have come back corroborated-unreadable. A doc that is merely REVOKED still
   * has a live row here, so a real revocation always reaches the resolver and is
   * always answered.
   */
  registryRoutes.post("/vaults/:vaultId/access-check", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const docIds: unknown = (body as { docIds?: unknown }).docIds;
    if (!Array.isArray(docIds)) return c.json({ error: "docIds array required" }, 400);
    const ids = [...new Set(docIds.filter((d): d is string => typeof d === "string" && d !== ""))];
    // Bounded like every other list this protocol carries: a caller asking about
    // more docs than a vault channel will name in one frame is not a client.
    if (ids.length > ACCESS_CHECK_MAX) {
      return c.json({ error: `at most ${ACCESS_CHECK_MAX} docIds per request` }, 400);
    }
    // Scoped to THIS vault. An id with no row here is left UNANSWERED (see the
    // doc comment) rather than reported as unreadable. No `deleted_at` filter:
    // a soft-deleted note does have a row, and it should reach the resolver,
    // which answers `none` for it through `locateDoc`.
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM notes WHERE vault_id = $1 AND id = ANY($2::text[])",
      [vaultId, ids],
    );
    const present = new Set(rows.map((r) => r.id));
    const inVault = ids.filter((id) => present.has(id));
    // Bounded concurrency rather than a sequential await per doc.
    // `effectivePermission` is roughly seven queries (locate, ancestry, two
    // deny checks, role, vault baseline, share), so 2000 ids in series is
    // thousands of sequential round trips holding one pool connection — tens of
    // seconds on a managed database, and any proxy timeout in front of it turns
    // this into the client's "no answer, remove nothing" branch on every pass.
    // The same width the vault channel backfills at.
    const none: string[] = [];
    await runPool(inVault, config.backfillConcurrency, async (id) => {
      if ((await effectivePermission(session.userId, id)) === "none") none.push(id);
    });
    return c.json({ none });
  });

  // ── folders ──────────────────────────────────────────────────────────────
  registryRoutes.post("/folders", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const { vaultId, name, path, parentId } = body;
    if (typeof vaultId !== "string" || typeof name !== "string" || typeof path !== "string") {
      return c.json({ error: "vaultId, name, path are required" }, 400);
    }
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }

    // A given path maps to one folder per vault — adopt an existing row rather
    // than duplicating it (reconcile and on-demand create can race).
    //
    // Matched case-insensitively, and the response echoes the row's CANONICAL
    // path/name rather than what was asked for. A Mac and a Windows box see one
    // directory where Postgres would store two rows, and the desktop that then
    // maps its file to the twin's doc_id is the 2026-09-04 ping-pong (see
    // `samePath`). Echoing canonical is what lets the caller converge instead of
    // re-asking with its own spelling on every pass.
    const existing = await pool.query<{ id: string; parent_id: string | null; name: string; path: string }>(
      `SELECT id, parent_id, name, path FROM folders
        WHERE vault_id = $1 AND lower(path) = lower($2)
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      [vaultId, path],
    );
    if (existing.rows[0]) {
      const e = existing.rows[0];
      return c.json({ id: e.id, vaultId, parentId: e.parent_id, name: e.name, path: e.path }, 200);
    }

    // `path` is authoritative; `parentId` must be the folder at its dirname (or
    // is resolved from it when absent). See `resolveParentFolder` for the
    // incident this closes. `storedPath` is `path` rewritten onto the parent's
    // own spelling, so a subtree never mixes cases across levels.
    let resolvedParent: string | null;
    let storedPath: string;
    try {
      const loc = await resolveFolderParent(pool, vaultId, path, parentId ?? null);
      resolvedParent = loc.folderId;
      storedPath = loc.relPath;
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }

    // Write permission on the RESOLVED parent, not bare membership: a lock, a
    // `view` grant or the vault-wide Read-only posture has to stop new folders
    // landing, or read-only would mean "cannot change what exists" only. Checked
    // after the adopt path above, so re-registering an existing folder from any
    // device keeps working.
    if (!(await canCreateIn(session.userId, vaultId, resolvedParent))) {
      return c.json(NO_WRITE_ACCESS_ERROR("folder"), 403);
    }
    // Frozen root: only NEW root folders are refused. The adopt path above
    // already returned, so an existing folder still reconciles from every
    // device after the latch goes on. Judged on the RESOLVED parent, so a nested
    // path with no parentId is not mistaken for a root creation.
    if (resolvedParent === null && (await isRootFrozen(vaultId))) {
      return c.json(ROOT_FROZEN_ERROR, 403);
    }
    // After the frozen root, which says more (nobody adds anything there).
    if (resolvedParent === null && !isAdminRole(await orgRole(org, session.userId))) {
      return c.json(ROOT_FOLDER_ADMIN_ONLY_ERROR, 403);
    }

    const id = randomUUID();
    const color = normalizeColor(body.color) ?? null;
    try {
      await pool.query(
        `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by, color)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, vaultId, resolvedParent, name, storedPath, body.sort ?? 0, session.userId, color],
      );
    } catch (err) {
      // Lost the race against another device registering the same path: the
      // unique indexes `folders_vault_path_uq` (m022) / `folders_vault_path_ci_uq`
      // (m023) refused the twin. Adopt the winner — before those, this race
      // produced 2–5 rows per path and split a folder's notes across them.
      if ((err as { code?: string }).code === "23505") {
        const winner = await pool.query<{ id: string; parent_id: string | null; name: string; path: string }>(
          `SELECT id, parent_id, name, path FROM folders
            WHERE vault_id = $1 AND lower(path) = lower($2)
            ORDER BY created_at ASC, id ASC LIMIT 1`,
          [vaultId, storedPath],
        );
        const w = winner.rows[0];
        if (w) return c.json({ id: w.id, vaultId, parentId: w.parent_id, name: w.name, path: w.path }, 200);
      }
      throw err;
    }
    changed(c, vaultId);
    return c.json({ id, vaultId, parentId: resolvedParent, name, path: storedPath, color }, 201);
  });

  registryRoutes.get("/folders", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.query("vaultId");
    if (!vaultId) return c.json({ error: "vaultId query param required" }, 400);
    const org = await vaultOrg(vaultId);
    if (!org || !(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }
    // Private-by-default: only folders the caller may see (created / shared /
    // path-to-a-shared-note). Owner/admin + Open vaults see everything.
    const folders = await listVisibleFolders(session.userId, vaultId);
    // Folder tombstones ride the same response as note tombstones do on
    // GET /api/notes, and for the same reason: the client subtracts one set
    // from the other, so both must come from one snapshot. Ids only — an id is
    // the minimum that lets a client stop re-registering (and remove) a local
    // folder, and it leaks nothing about what the folder was called.
    const { rows: tombstones } = await pool.query<{ id: string }>(
      "SELECT id FROM folder_tombstones WHERE vault_id = $1",
      [vaultId],
    );
    return c.json({ folders, tombstones: tombstones.map((t) => t.id) });
  });

  // Rename / move a folder. Rewrites the folder's own row AND every descendant
  // folder + note's path prefix (old → new) in place — ids are untouched, so
  // backlinks and CRDT docs survive the move.
  registryRoutes.patch("/folders/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { rows } = await pool.query(
      "SELECT vault_id, path FROM folders WHERE id = $1",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown folder" }, 404);
    // Edit permission on the folder itself (not bare membership): owner/admin,
    // the folder's creator, or an edit share. Blocks renaming/moving folders a
    // member has no rights on.
    if (!(await canEditFolder(session.userId, id))) {
      return c.json({ error: "You cannot modify this folder" }, 403);
    }
    const newParentId = body.parentId === undefined ? undefined : (body.parentId ?? null);
    const moveInput = {
      path: typeof body.path === "string" ? body.path : undefined,
      name: typeof body.name === "string" ? body.name : undefined,
      parentId: newParentId,
    };
    // Resolve where the folder will land BEFORE gating: a `path`-only move to
    // another directory (or to the root) is a re-parent whether or not the
    // caller said `parentId`, and both gates below must see the real target.
    const current = (await findFolder(pool, id))!;
    let plan;
    try {
      plan = await planFolderMove(pool, current, moveInput);
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }
    // Re-parenting under another folder must not be a way to change inherited
    // access: require edit on the destination parent too (root/null is fine).
    if (
      plan.parentId != null &&
      plan.parentId !== current.parent_id &&
      !(await canEditFolder(session.userId, plan.parentId))
    ) {
      return c.json({ error: "You cannot move this folder there" }, 403);
    }

    // Managed spaces (S3c): a folder that is, contains or sits in a managed
    // space leaves it only by an owner/admin's hand (audited either way).
    if (plan.parentId !== current.parent_id) {
      const org = await vaultOrg(row.vault_id);
      const role = org ? await orgRole(org, session.userId) : null;
      const egress = await managedMoveCheck(
        { kind: "user", userId: session.userId, organizationId: org ?? "" },
        {
          kind: "folder",
          id,
          sourceFolderId: current.parent_id,
          destFolderId: plan.parentId,
          isAdmin: role === "owner" || role === "admin",
        },
      );
      if (!egress.allowed) return c.json(egressBody(egress.reason), 403);
    }

    // Moving a folder OUT to the root is a root creation by another name.
    if (plan.parentId === null && current.parent_id !== null) {
      const org = await vaultOrg(row.vault_id);
      if (await isRootFrozen(row.vault_id)) return c.json(ROOT_FROZEN_ERROR, 403);
      if (!isAdminRole(org ? await orgRole(org, session.userId) : null)) {
        return c.json(ROOT_FOLDER_ADMIN_ONLY_ERROR, 403);
      }
    }

    // Color is a vault-wide fact about the folder, so it rides the same PATCH
    // and syncs to every member like a rename does.
    const color = normalizeColor(body.color);
    if (color !== undefined) {
      await pool.query("UPDATE folders SET color = $2 WHERE id = $1", [id, color]);
    }

    try {
      const moved = await moveFolder(pool, id, moveInput);
      changed(c, moved.vaultId);
      return c.json(
        { id, vaultId: moved.vaultId, name: moved.name, path: moved.path, color },
        200,
      );
    } catch (err) {
      if (err instanceof TreeOpError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // Delete a folder subtree: soft-delete its notes (they keep their doc_id so a
  // teammate who has one open just loses tree visibility), then remove the
  // folder rows (ON DELETE CASCADE clears descendant folders).
  registryRoutes.delete("/folders/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const { rows } = await pool.query(
      "SELECT vault_id, path FROM folders WHERE id = $1",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown folder" }, 404);
    if (!(await canEditFolder(session.userId, id))) {
      return c.json({ error: "You cannot delete this folder" }, 403);
    }
    // `?ifEmpty=1`: delete only a folder that takes nothing with it (the web's
    // "Delete section"). Without it this route stays the recursive delete the
    // desktop's sidebar makes. Checked after the permission gate, so "not empty"
    // is only ever told to someone who could have deleted it anyway.
    // The check and the delete are one step (`deleteFolderIfEmpty`), so a page
    // put in the folder at that moment is never deleted with it.
    let deleted: { deletedNoteIds: string[] } | null;
    // Any value but "0" asks for the guard: a caller who writes `ifEmpty=true` meant it.
    const ifEmpty = c.req.query("ifEmpty");
    if (ifEmpty !== undefined && ifEmpty !== "0") {
      try {
        deleted = await deleteFolderIfEmpty(pool, id);
      } catch (err) {
        // Someone else deleted it between the read above and the lock.
        if (err instanceof TreeOpError) return c.json({ error: "Unknown folder" }, 404);
        throw err;
      }
      if (!deleted) {
        return c.json({ error: "This folder is not empty. Move what is in it out first.", code: "folder_not_empty" }, 409);
      }
    } else {
      deleted = await deleteFolderCascade(pool, id);
    }
    const { deletedNoteIds } = deleted;
    // Their derived index rows go with them (see the single-note delete below)…
    await purgeNoteIndex(deletedNoteIds);
    // …and anyone with one of them open is kicked off the now-gone doc. Without
    // this a folder delete left live editors happily typing into notes that no
    // longer exist anywhere in the tree — the single-note delete has always done
    // it, and there's no reason a cascade should be gentler.
    for (const docId of deletedNoteIds) deps.disconnectDoc?.(row.vault_id, docId);
    changed(c, row.vault_id);
    return c.json({ ok: true }, 200);
  });

  // ── notes (markdown docs; id == doc_id) ────────────────────────────────────
  registryRoutes.post("/notes", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const { vaultId, folderId, title, relPath } = body;
    if (typeof vaultId !== "string" || typeof relPath !== "string") {
      return c.json({ error: "vaultId and relPath are required" }, 400);
    }
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }

    // Client may supply a stable doc_id (generated locally); else we mint one.
    if (typeof body.docId === "string" && body.docId.length > MAX_CLIENT_DOC_ID) {
      return c.json({ error: `docId must be at most ${MAX_CLIENT_DOC_ID} characters`, code: "invalid_doc_id" }, 400);
    }
    const id = typeof body.docId === "string" && body.docId ? body.docId : randomUUID();

    // A live note already at this path IS this note — return it so the caller
    // adopts its doc_id. Registering the same path under a DIFFERENT id used to
    // create a second live row, forking the note's identity: two devices then
    // map one file to two docs, and every external write bounces between them,
    // duplicating the content each cycle (the 2026-08-25 runaway-daily-notes
    // incident). The unique index `notes_live_path_uq` backstops the race below.
    // Matched case-insensitively, because a case-variant of a live note's path is
    // the SAME FILE on macOS and Windows. Storing both forked one file across two
    // doc_ids and the two docs then wrote over each other through the disk
    // forever — the 2026-09-04 BenAI OS runaway (`samePath` in tree-ops carries
    // the full account). `notes_live_path_uq` (m021) could not see it: a
    // case-only difference satisfies an exact-path unique index.
    //
    // The response echoes the row's CANONICAL `rel_path`, not the caller's, so a
    // desktop whose disk spells it differently adopts this doc_id and stops
    // re-registering its own spelling on every reconcile pass.
    const { rows: samePathRows } = await pool.query<{
      id: string;
      folder_id: string | null;
      title: string | null;
      rel_path: string;
    }>(
      `SELECT id, folder_id, title, rel_path FROM notes
        WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      [vaultId, relPath],
    );
    if (samePathRows.length > 0) {
      const row = samePathRows[0];
      return c.json(
        {
          id: row.id,
          docId: row.id,
          vaultId,
          folderId: row.folder_id,
          title: row.title,
          relPath: row.rel_path,
        },
        200,
      );
    }

    // `relPath` is authoritative; `folderId` must be the folder at its dirname
    // (or is resolved from it when the client sent none). A desktop whose
    // folder map missed a parent, or an assistant that computed the two
    // inconsistently, otherwise writes a row every client renders in one place
    // and every ACL walk reads in another (2026-08-27 phantom-root-folder).
    let resolvedFolder: string | null;
    let storedRelPath: string;
    try {
      const loc = await resolveParentFolder(pool, vaultId, relPath, folderId ?? null);
      resolvedFolder = loc.folderId;
      storedRelPath = loc.relPath;
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }

    // Write permission on the RESOLVED folder, not bare membership — the same
    // gate MCP's `create_note` applies. Without it a user who is read-only on
    // every note in a folder could still fill it with new ones.
    if (!(await canCreateIn(session.userId, vaultId, resolvedFolder))) {
      return c.json(NO_WRITE_ACCESS_ERROR("note"), 403);
    }

    // Frozen root: refuse only notes that do not exist yet. Re-registering a
    // root note that predates the latch (a second device, a repeat reconcile)
    // has to keep working, or freezing the root would break sync for the very
    // notes the team froze it to protect. Judged on the RESOLVED parent.
    if (resolvedFolder === null && (await isRootFrozen(vaultId))) {
      const { rowCount } = await pool.query("SELECT 1 FROM notes WHERE id = $1", [id]);
      if (!rowCount) return c.json(ROOT_FROZEN_ERROR, 403);
    }
    // RETURNING tells us whether the row is actually ours. `DO NOTHING` alone is
    // silent about *why* nothing happened, and answering 201 regardless told the
    // client "doc `id` now belongs to `vaultId`" even when that id was already a
    // note in a DIFFERENT vault. The client persisted that mapping and then synced
    // against a doc it has no grant on: /api/sync-token 403s forever, the provider
    // reconnects on every rejection, and the note never loads. A doc_id is global,
    // so a collision across vaults has to be reported, not swallowed.
    let inserted;
    try {
      inserted = await pool.query(
        `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, color)
         VALUES ($1, $2, $3, $4, $5, $1, $6, $7)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          id,
          vaultId,
          resolvedFolder,
          title ?? null,
          storedRelPath,
          session.userId,
          normalizeColor(body.color) ?? null,
        ],
      );
    } catch (err) {
      // Lost the race against a concurrent register of the same path
      // (notes_live_path_uq m021, or notes_live_path_ci_uq m023 for a
      // case-variant). The winner's row is this note — adopt it, canonical path
      // and all.
      if ((err as { code?: string }).code === "23505") {
        const { rows } = await pool.query<{
          id: string;
          folder_id: string | null;
          title: string | null;
          rel_path: string;
        }>(
          `SELECT id, folder_id, title, rel_path FROM notes
            WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL
            ORDER BY created_at ASC, id ASC LIMIT 1`,
          [vaultId, storedRelPath],
        );
        const row = rows[0];
        if (row) {
          return c.json(
            {
              id: row.id,
              docId: row.id,
              vaultId,
              folderId: row.folder_id,
              title: row.title,
              relPath: row.rel_path,
            },
            200,
          );
        }
      }
      throw err;
    }
    if (inserted.rowCount === 0) {
      const { rows: existing } = await pool.query<{
        vault_id: string;
        rel_path: string;
        folder_id: string | null;
        title: string | null;
      }>("SELECT vault_id, rel_path, folder_id, title FROM notes WHERE id = $1", [id]);
      const row = existing[0];
      if (row && row.vault_id !== vaultId) {
        return c.json(
          {
            error: "doc_id already belongs to another workspace",
            code: "doc_id_conflict",
            docId: id,
          },
          409,
        );
      }
      // Re-registering the same note in the same vault is the ordinary adopt
      // path (a second device, or a repeat reconcile) — still a success. But
      // `ON CONFLICT DO NOTHING` wrote nothing, so when the caller asked for a
      // DIFFERENT path than the row holds, answering 201 with the requested
      // path told the client "this note now lives at `relPath`" about a move
      // that never happened. The client then mapped its file to a path the
      // server disagrees with and re-sent it on every reconcile — and at a
      // frozen root it reported a root note that does not exist. Echo the row's
      // CANONICAL path/folder instead, exactly as the two adopt paths above do,
      // and let the client converge quietly. Moving a note is `PATCH
      // /api/notes/:id`, which is permission- and latch-checked properly.
      if (row && row.rel_path !== storedRelPath) {
        return c.json(
          {
            id,
            docId: id,
            vaultId,
            folderId: row.folder_id,
            title: row.title,
            relPath: row.rel_path,
          },
          200,
        );
      }
    }
    changed(c, vaultId);
    return c.json(
      { id, docId: id, vaultId, folderId: resolvedFolder, title: title ?? null, relPath: storedRelPath },
      201,
    );
  });

  registryRoutes.get("/notes", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.query("vaultId");
    if (!vaultId) return c.json({ error: "vaultId query param required" }, 400);
    const org = await vaultOrg(vaultId);
    if (!org || !(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }
    // last_edited_* rides this pull deliberately: the file rows that show
    // "edited by X" are already re-fetched on every `registry` frame, so
    // attribution stays live without a second endpoint or a new wire frame.
    const { rows } = await pool.query(
      `SELECT n.id, n.vault_id, n.folder_id, n.title, n.rel_path, n.doc_id, n.created_by,
              n.created_at, n.updated_at, n.color,
              n.last_edited_by, u.name AS last_edited_by_name, n.last_edited_at,
              n.last_edited_participant, p.display_name AS last_edited_participant_name
         FROM notes n
         LEFT JOIN "user" u ON u.id = n.last_edited_by
         LEFT JOIN participants p ON p.id = n.last_edited_participant
        WHERE n.vault_id = $1 AND n.deleted_at IS NULL
        ORDER BY n.rel_path`,
      [vaultId],
    );
    // Private-by-default: hide notes the caller can't read (leaks title/path and
    // would make the client materialize a note it can't sync). Owner/admin +
    // Open vaults get the full set from the readable-docs resolver.
    const readable = await listReadableDocsInVault(session.userId, vaultId);
    // Tombstones ride along in the SAME response, deliberately. The client's
    // whole reason for asking is to subtract one set from the other, and two
    // requests would let a note deleted in between land in neither list (or, on
    // the other ordering, in both) — forcing the client to invent a precedence
    // rule. One request, one snapshot, no rule needed.
    //
    // Ids only, no path or title: this is the signal that lets a client delete a
    // local file, so it carries the minimum that can justify that.
    const tombstones = await listDeletedReadableDocsInVault(session.userId, vaultId);
    const visible = rows.filter((n) => readable.has(n.id));
    // Scaffolding notes (`noam_kind: index` / `folder-presentation`,
    // `registry/note-kinds.ts`) stay IN the list, because the desktop registry
    // reconciles against it and must still sync them. They are flagged
    // `hidden: true` so a browsing UI (the web folder tree) can leave them out.
    // Opt-in (`?flags=hidden`): desktop clients re-pull this on every registry
    // frame and ignore the flag, so they should not pay for the frontmatter scan.
    const wantHidden = c.req.query("flags") === "hidden";
    const hidden = wantHidden
      ? await hiddenNotesAmong(
          visible.map((n) => n.id),
          vaultId,
        )
      : new Set<string>();
    return c.json({
      notes: visible.map((n) => (hidden.has(n.id) ? { ...n, hidden: true } : n)),
      tombstones: [...tombstones],
    });
  });

  // Rename / move a single note (rel_path / folder / title). doc_id unchanged.
  registryRoutes.patch("/notes/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { rows } = await pool.query(
      "SELECT vault_id, rel_path, title, folder_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown note" }, 404);
    // Edit permission on the note itself (owner/admin, creator, or edit share),
    // not bare membership. This also closes the relocate-to-escalate path: a
    // member with no access to the note can't rename/move it at all.
    if (!(await canEditDoc(session.userId, id))) {
      return c.json({ error: "You cannot modify this note", code: "cannot_modify_note" }, 403);
    }
    const folderId = body.folderId === undefined ? undefined : (body.folderId ?? null);
    const moveInput = {
      relPath: typeof body.relPath === "string" ? body.relPath : undefined,
      title: body.title,
      folderId,
    };
    // Resolve the destination from the PATH first: a `relPath`-only move to
    // another folder (or out to the root) is a re-parent whether or not the
    // client also said `folderId`, and both gates below must judge the real one.
    const note = (await findNote(pool, id))!;
    let plan;
    try {
      plan = await planNoteMove(pool, note, moveInput);
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }
    // Same rule the folder route has always had, applied here too: moving a note
    // INTO a folder must not be a way to hand out access to it. Folder grants
    // inherit down, so without this a member could take a note only they can read
    // and drop it into a team-shared folder, granting the whole team edit on it.
    if (
      plan.folderId != null &&
      plan.folderId !== row.folder_id &&
      !(await canEditFolder(session.userId, plan.folderId))
    ) {
      return c.json({ error: "You cannot move this note there", code: "cannot_move_there" }, 403);
    }
    // Managed spaces (S3c): out of a managed space only by an owner/admin.
    if (plan.folderId !== row.folder_id) {
      const org = await vaultOrg(row.vault_id);
      const role = org ? await orgRole(org, session.userId) : null;
      const egress = await managedMoveCheck(
        { kind: "user", userId: session.userId, organizationId: org ?? "" },
        {
          kind: "note",
          id,
          sourceFolderId: row.folder_id,
          destFolderId: plan.folderId,
          isAdmin: role === "owner" || role === "admin",
        },
      );
      if (!egress.allowed) return c.json(egressBody(egress.reason), 403);
    }
    // Dragging a note out to the root is a root creation by another name —
    // unless it already lives there, which is a rename, not a move.
    if (plan.folderId === null && row.folder_id !== null && (await isRootFrozen(row.vault_id))) {
      return c.json(ROOT_FROZEN_ERROR, 403);
    }

    const color = normalizeColor(body.color);
    if (color !== undefined) {
      await pool.query("UPDATE notes SET color = $2 WHERE id = $1", [id, color]);
    }

    try {
      const moved = await moveNote(pool, id, moveInput);
      // A new name breaks links to the page: a verified page goes back to
      // review unless its space said renames don't need one
      // (governance/rename-review.ts). Never refused here: the web asks first,
      // and a Mac's rename on disk can't be undone.
      const sentBackToReview =
        isRename(row.rel_path, moved.relPath) &&
        (await sendBackForRename(id, { userId: session.userId }, row.rel_path));
      changed(c, moved.vaultId);
      return c.json(
        {
          id,
          docId: id,
          vaultId: moved.vaultId,
          relPath: moved.relPath,
          title: moved.title,
          folderId: moved.folderId,
          color,
          ...(sentBackToReview ? { sentBackToReview: true } : {}),
        },
        200,
      );
    } catch (err) {
      if (err instanceof TreeOpError) {
        return c.json(err.code ? { error: err.message, code: err.code } : { error: err.message }, 400);
      }
      throw err;
    }
  });

  // Soft-delete a note (keeps its row/doc_id; excluded from the registry list).
  registryRoutes.delete("/notes/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const { rows } = await pool.query(
      "SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Unknown note" }, 404);
    // Edit permission required to destroy a note — not bare membership.
    if (!(await canEditDoc(session.userId, id))) {
      return c.json({ error: "You cannot delete this note" }, 403);
    }
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
    // Drop the DERIVED search/graph rows with the note. They are a rebuildable
    // cache of the canonical Yjs state (migration 005), and note_index keeps a
    // full plain-text copy of the body — leaving it behind grew those tables
    // without bound and kept "deleted" content readable server-side. The Yjs
    // doc and the doc_id survive untouched, so re-creating the note re-indexes
    // it on its next store (indexer.scheduleIndex / backfillIndex).
    await purgeNoteIndex([id]);
    changed(c, row.vault_id);
    return c.json({ ok: true }, 200);
  });

  // ── files (generic vault-file <-> doc mapping; id == doc_id) ────────────────
  registryRoutes.post("/files", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const { vaultId, folderId, path } = body;
    if (typeof vaultId !== "string" || typeof path !== "string") {
      return c.json({ error: "vaultId and path are required" }, 400);
    }
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this workspace" }, 403);
    }
    if (typeof body.docId === "string" && body.docId.length > MAX_CLIENT_DOC_ID) {
      return c.json({ error: `docId must be at most ${MAX_CLIENT_DOC_ID} characters`, code: "invalid_doc_id" }, 400);
    }
    const id = typeof body.docId === "string" && body.docId ? body.docId : randomUUID();
    let resolvedFolder: string | null;
    let storedPath: string;
    try {
      const loc = await resolveParentFolder(pool, vaultId, path, folderId ?? null);
      resolvedFolder = loc.folderId;
      storedPath = loc.relPath;
    } catch (err) {
      if (err instanceof TreeOpError) return c.json(pathFolderMismatch(err), 400);
      throw err;
    }
    // Same create gate as notes and folders. A `files` row is a syncable doc
    // like any other, so a read-only user must not be able to add one.
    // Re-registering an existing file is an `ON CONFLICT DO NOTHING` below, but
    // it still has to get past this; a file that already exists is one the
    // caller could read, so the check is on the folder, not the row.
    if (!(await canCreateIn(session.userId, vaultId, resolvedFolder))) {
      return c.json(NO_WRITE_ACCESS_ERROR("file"), 403);
    }

    // Frozen root: same rule as notes — refuse only files that do not exist
    // yet, so a device re-registering a root file that predates the latch
    // still syncs.
    if (resolvedFolder === null && (await isRootFrozen(vaultId))) {
      const { rowCount } = await pool.query("SELECT 1 FROM files WHERE id = $1", [id]);
      if (!rowCount) return c.json(ROOT_FROZEN_ERROR, 403);
    }
    await pool.query(
      "INSERT INTO files (id, vault_id, folder_id, path) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING",
      [id, vaultId, resolvedFolder, storedPath],
    );
    changed(c, vaultId);
    return c.json({ id, docId: id, vaultId, folderId: resolvedFolder, path: storedPath }, 201);
  });

  return registryRoutes;
}
