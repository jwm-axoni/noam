import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { pool } from "../../db/pool.js";
import {
  docsForResource,
  docsForResources,
  orgRole,
  resolveResource,
} from "../../permissions/lookup.js";
import {
  buildAccessContext,
  isDenied,
  resolveAccessForUser,
} from "../../permissions/resolver.js";
import { auditByUser } from "../../system/audit.js";
import { inPersonalSpace, shareSummary } from "../../system/describe.js";
import { getSession } from "../session.js";
import { stewardCapFor } from "../../groups/store.js";
import { personalSpaceOwner } from "../../permissions/personal-spaces.js";
import { userGroupIdsSql } from "../../permissions/groups.js";
import { grantCovering, type AgentGrant } from "../../permissions/agent-grants.js";
import { serviceFolderPermission, servicePermission } from "../../permissions/service-scope.js";
import type { Permission } from "../../permissions/resolver.js";
import { egressBody, egressCheck, managedFoldersForResource } from "../../egress/policy.js";

/**
 * Share management API (session-authenticated) — spec 04 §3/§4.
 * Create/list/revoke shares on folders/files. Authorized for vault
 * owner/admin or the resource creator. On revoke we disconnect live sockets for
 * every affected doc (instant kill).
 */

type Queryable = Pick<pg.Pool, "query">;

/** The three postures the vault-level control offers. */
type TeamAccessMode = "open" | "readonly" | "private";

/**
 * The `shares.permission` a mode writes on the vault row.
 *
 * Private writes `denied` — a real row — rather than deleting the grant and
 * leaving none. Absence already meant something else: a vault that was never
 * shared, where people keep the notes they wrote (`created_by`,
 * private-by-default). Those two want opposite answers about authorship, so
 * they cannot be the same state. `denied` is the one the resolver reads as
 * `sealed`: nobody reaches anything, the owner who pressed it included, until
 * something is shared by name.
 */
const MODE_PERMISSION: Record<TeamAccessMode, "edit" | "view" | "denied"> = {
  open: "edit",
  readonly: "view",
  private: "denied",
};

/**
 * How much access a grant confers, so a change can be judged as widening or
 * NARROWING. `locked` and `denied` rank 0 alongside "no row": neither grants
 * anything, they only cap or block what another row granted.
 *
 * Only a narrowing needs a socket kick — the client reconnects and re-mints a
 * token, so a widening arrives on its own. This is the rule `POST /shares`
 * already follows when it kicks on view/locked/denied and never on edit.
 */
function grantRank(permission: string | null | undefined): number {
  return permission === "edit" ? 2 : permission === "view" ? 1 : 0;
}

/**
 * Both `denied` (sealed) and no row at all report **Private**: the panel offers
 * three choices and a never-shared vault is not a fourth one to explain. They
 * differ only in what the resolver does with authorship, and pressing the
 * button is what turns the second into the first.
 */
function modeOf(permission: string | null | undefined): TeamAccessMode {
  if (permission === "edit") return "open";
  if (permission === "view") return "readonly";
  return "private";
}

export interface TeamAccessOverride {
  id: string;
  vaultId: string;
  resourceType: "folder" | "file";
  resourceId: string;
  permission: "edit" | "view" | "locked" | "denied";
}

/**
 * Every per-item row the vault-level control owns: the org-principal grants,
 * locks and denies on a folder or file living in one of the org's note
 * collections.
 *
 * Per-USER rows are deliberately absent. The per-item control clears an item's
 * own org rows and leaves named-person grants, per-member locks and per-member
 * denies standing; the vault-level control is the same control at vault scope,
 * so it must behave the same way.
 *
 * The membership subqueries mirror `GET /vaults/:vaultId/locks` — widened to
 * every collection of the org and to all four permissions. A row whose resource
 * no longer exists (or whose note is soft-deleted) produces no lateral row and
 * so drops out of the inner join, which is what keeps a deleted note's leftover
 * share off the list.
 */
async function teamOverrides(
  db: Queryable,
  orgId: string,
  vaultIds: string[],
): Promise<TeamAccessOverride[]> {
  return itemOverrides(db, orgId, vaultIds, "s.principal_type = 'org' AND s.principal_id = $2");
}

/**
 * The same rows for GROUP principals of this org: a group grant is a team
 * grant scoped to part of the team, so the vault-level control enforces over
 * it exactly as it does over org rows. Reported separately (`groupOverrides`)
 * rather than inside `overrides`, because the desktop reads every `overrides`
 * row as the item's TEAM mode (`lib/accessMode.ts buildOrgRowsByPath`) and a
 * department's grant on a folder is not "this folder is shared with the team".
 *
 * Includes a group's VAULT-scoped row (`resourceType: 'vault'`), which is the
 * one that otherwise survived Private: a sealed vault with a group's vault-wide
 * `edit` still in place.
 */
export interface GroupAccessOverride {
  id: string;
  groupId: string;
  vaultId: string | null;
  resourceType: "folder" | "file" | "vault";
  resourceId: string;
  permission: "edit" | "view";
}

async function groupOverrides(
  db: Queryable,
  orgId: string,
  vaultIds: string[],
): Promise<GroupAccessOverride[]> {
  const clause = "s.principal_type = 'group' AND s.principal_id IN (SELECT id FROM groups WHERE org_id = $2)";
  const items = await itemOverrides(db, orgId, vaultIds, clause, true);
  const { rows: vaultRows } = await db.query<{ id: string; principal_id: string; permission: "edit" | "view" }>(
    `SELECT s.id, s.principal_id, s.permission FROM shares s
      WHERE s.resource_type = 'vault' AND s.resource_id = $1 AND ${clause.replaceAll("$2", "$1")}
      ORDER BY s.id`,
    [orgId],
  );
  return [
    ...items.map((o) => ({
      id: o.id,
      groupId: o.principalId as string,
      vaultId: o.vaultId,
      resourceType: o.resourceType,
      resourceId: o.resourceId,
      permission: o.permission as "edit" | "view",
    })),
    ...vaultRows.map((r) => ({
      id: r.id,
      groupId: r.principal_id,
      vaultId: null,
      resourceType: "vault" as const,
      resourceId: orgId,
      permission: r.permission,
    })),
  ];
}

async function itemOverrides(
  db: Queryable,
  orgId: string,
  vaultIds: string[],
  principalClause: string,
  withPrincipal = false,
): Promise<Array<TeamAccessOverride & { principalId?: string }>> {
  if (vaultIds.length === 0) return [];
  const { rows } = await db.query<{
    id: string;
    vault_id: string;
    resource_type: "folder" | "file";
    resource_id: string;
    permission: "edit" | "view" | "locked" | "denied";
    principal_id: string;
  }>(
    `SELECT s.id, loc.vault_id, s.resource_type, s.resource_id, s.permission, s.principal_id
       FROM shares s
       JOIN LATERAL (
         SELECT f.vault_id FROM folders f
          WHERE s.resource_type = 'folder' AND f.id = s.resource_id
         UNION ALL
         SELECT n.vault_id FROM notes n
          WHERE s.resource_type = 'file' AND n.id = s.resource_id
            AND n.deleted_at IS NULL
         UNION ALL
         SELECT fi.vault_id FROM files fi
          WHERE s.resource_type = 'file' AND fi.id = s.resource_id
         LIMIT 1
       ) loc ON TRUE
      WHERE ${principalClause}
        AND s.resource_type IN ('folder', 'file')
        AND loc.vault_id = ANY($1::text[])
        -- A personal space ("My notes", migration 037) is private by its own
        -- org-deny row; enforcing a vault mode must not clear THAT row and open
        -- everyone's personal notes to the team. Any other org row on it (the
        -- owner shared it with the team) is enforced like any item row, and
        -- PUT puts the deny back in its place.
        AND NOT (s.resource_type = 'folder' AND s.permission = 'denied'
                 AND s.resource_id IN (SELECT folder_id FROM personal_spaces))
      ORDER BY s.resource_type, s.resource_id`,
    [vaultIds, orgId],
  );
  return rows.map((r) => ({
    id: r.id,
    vaultId: r.vault_id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    permission: r.permission,
    ...(withPrincipal ? { principalId: r.principal_id } : {}),
  }));
}

/**
 * Org rows stranded on SOFT-DELETED notes — the ones `teamOverrides` refuses to
 * report because the user cannot see the note they sit on.
 *
 * PUT clears them anyway, silently and uncounted: left behind, a restored note
 * would come back carrying the very override the whole-vault setting was
 * applied to remove. They are absent from the reported `cleared` count because
 * the user never saw them, and absent from the socket kick because a deleted
 * doc has no live editors for the row to have been protecting.
 *
 * Soft-deleted NOTES only. `shares.resource_id` has no foreign key, so a row on
 * a hard-deleted folder or file outlives its resource; those are inert garbage
 * that no resolver can reach, they predate this endpoint, and cleaning them up
 * is not this control's job.
 */
async function deadNoteOverrideIds(
  db: Queryable,
  orgId: string,
  vaultIds: string[],
): Promise<string[]> {
  if (vaultIds.length === 0) return [];
  const { rows } = await db.query<{ id: string }>(
    `SELECT s.id
       FROM shares s
       JOIN notes n ON n.id = s.resource_id
      WHERE (
              (s.principal_type = 'org' AND s.principal_id = $2)
              OR (s.principal_type = 'group' AND s.principal_id IN (SELECT id FROM groups WHERE org_id = $2))
            )
        AND s.resource_type = 'file'
        AND n.deleted_at IS NOT NULL
        AND n.vault_id = ANY($1::text[])`,
    [vaultIds, orgId],
  );
  return rows.map((r) => r.id);
}

/**
 * The org's own posture row on the vault resource. At most one: the unique key
 * is (resource_type, resource_id, principal_type, principal_id), so it is the
 * `principal_id = orgId` filter — not the key alone — that makes this single.
 * A row bearing some OTHER principal id is ignored here for the same reason
 * `sharePermission` ignores it: it grants that principal nothing on this org.
 */
async function vaultPostureRow(
  db: Queryable,
  orgId: string,
): Promise<{ id: string; permission: string; createdBy: string | null; createdAt: Date | null } | null> {
  const { rows } = await db.query<{
    id: string;
    permission: string;
    created_by: string | null;
    created_at: Date | null;
  }>(
    `SELECT id, permission, created_by, created_at FROM shares
      WHERE resource_type = 'vault' AND resource_id = $1
        AND principal_type = 'org' AND principal_id = $1`,
    [orgId],
  );
  const row = rows[0];
  // `created_by`/`created_at` are carried for `GET /locks`, which reports this
  // row in the same shape as the item rows beside it.
  return row
    ? { id: row.id, permission: row.permission, createdBy: row.created_by, createdAt: row.created_at }
    : null;
}

export interface ShareDeps {
  /** Force-close live sync sockets for a doc (instant revocation). */
  disconnectDoc: (vaultId: string, docId: string) => void;
  /** Notify the vault channel that shares changed so subscribers re-evaluate
   *  their readable-doc set (spec 05 §3.1). Optional; no-op if unset. */
  onAclChanged?: (vaultId: string) => void;
}

/** A failed `canManage` as a response: its message, its code when it has one. */
function refuseGate(
  c: Context,
  gate: { status?: number; error?: string; code?: string },
): Response {
  return c.json(
    { error: gate.error, ...(gate.code ? { code: gate.code } : {}) },
    (gate.status ?? 403) as 403 | 404,
  );
}

export function createShareRoutes(deps: ShareDeps): Hono {
  const app = new Hono();

  async function canManage(
    userId: string,
    // 'vault' = the vault-wide grant (resourceId is the organization id).
    resourceType: "folder" | "file" | "vault",
    resourceId: string,
  ): Promise<{
    ok: boolean;
    organizationId?: string;
    /** Note collections whose subscribers should re-evaluate on an ACL change. A
     *  folder/file touches one note collection; a vault-wide grant touches all
     *  of the org's. */
    vaultIds?: string[];
    status?: number;
    error?: string;
    /** Machine-readable refusal, when there is one (`personal_space`). */
    code?: string;
    /**
     * Set when the caller manages this resource ONLY as a department steward:
     * the highest permission their department holds on it. Everything a
     * steward writes is capped at this, and they never touch `locked` /
     * `denied` rows (see `POST /shares` and `DELETE /shares/:id`).
     */
    stewardCap?: "view" | "edit";
  }> {
    const info = await resolveResource(resourceType, resourceId);
    if (!info) return { ok: false, status: 404, error: "Unknown resource" };
    const role = await orgRole(info.organizationId, userId);
    const isAdmin = role === "owner" || role === "admin";
    // Someone else's personal space ("My notes") is theirs alone: no role, no
    // authorship and no department steward manages anything inside it, so
    // nobody can grant themselves in or lift its deny. The space's owner keeps
    // whatever they could do before (an admin owner manages it as an admin).
    const ctx = resourceType !== "vault" ? await buildAccessContext(resourceType, resourceId) : null;
    if (ctx) {
      const spaceOwner = await personalSpaceOwner(ctx.folderIds);
      if (spaceOwner !== null && spaceOwner !== userId) {
        return {
          ok: false,
          status: 403,
          code: "personal_space",
          error: "This is in someone's personal space; only they can share it",
        };
      }
    }
    // Vault posture (Open/Read-only/Private) is an owner/admin decision;
    // the per-resource "creator can manage" escape hatch doesn't apply.
    const isCreator =
      resourceType !== "vault" &&
      info.createdBy !== null &&
      info.createdBy === userId;
    // A department STEWARD manages shares on content granted to their
    // department (the resource itself or an ancestor folder carries a
    // view/edit row for it) — never the vault posture. See
    // `groups/store.ts stewardCapFor`.
    let isSteward = false;
    let stewardCap: "view" | "edit" | undefined;
    if (!isAdmin && !isCreator && resourceType !== "vault" && role !== null) {
      const cap = ctx
        ? await stewardCapFor(userId, info.organizationId, ctx.docId, ctx.folderIds)
        : "none";
      isSteward = cap !== "none";
      if (cap !== "none") stewardCap = cap;
    }
    if (!isAdmin && !isCreator && !isSteward) {
      return { ok: false, status: 403, error: "Not allowed to manage shares here" };
    }
    const vaultIds =
      resourceType === "vault"
        ? (
            await pool.query<{ id: string }>(
              "SELECT id FROM vaults WHERE organization_id = $1",
              [info.organizationId],
            )
          ).rows.map((r) => r.id)
        : [info.vaultId];
    return { ok: true, organizationId: info.organizationId, vaultIds, stewardCap };
  }

  // Create or update a share (upsert on the unique resource+principal key).
  // permission 'locked' is the deny overlay (spec 04 §3 extension): it caps
  // everyone it matches at read-only. principalType 'org' targets the whole
  // vault (principalId may be omitted — it becomes the organization id).
  app.post("/shares", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const resourceType = body.resourceType;
    const resourceId = body.resourceId;
    const principalType = body.principalType ?? "user";
    const permission = body.permission;
    if (
      (resourceType !== "folder" && resourceType !== "file" && resourceType !== "vault") ||
      typeof resourceId !== "string" ||
      (principalType !== "user" &&
        principalType !== "org" &&
        principalType !== "group" &&
        principalType !== "agent") ||
      (permission !== "view" &&
        permission !== "edit" &&
        permission !== "locked" &&
        permission !== "denied")
    ) {
      return c.json(
        {
          error:
            "resourceType(folder|file|vault), resourceId, principalType(user|org|group|agent), permission(view|edit|locked|denied) required",
        },
        400,
      );
    }
    // An org-wide edit/view grant on a folder/file is "Share with team" (spec:
    // private-by-default). On a vault resource it's the "Open"/"Read-only"
    // posture. Both are allowed; locks (cap overlays) may also be org-wide.
    //
    // `denied` comes in two shapes, both on a folder or file and never on the
    // vault resource (a vault-level deny is the Private posture, and would be a
    // way to lock an owner out of their own vault):
    //   - principal 'user' — the per-member Private: an absolute block.
    //   - principal 'org'  — the ITEM set to Private: it takes the item out of
    //     the team's reach. This is the row that makes item-Private possible at
    //     all; clearing an item's own grants could never achieve it, because a
    //     vault-wide Open grant still reached the item and the UI snapped back
    //     to Shared.
    //   - resource 'vault' + principal 'org' — the whole vault sealed. Written
    //     by `PUT /orgs/:orgId/team-access`, and accepted here so the two
    //     surfaces cannot disagree about what Private is.
    //
    // A per-USER deny on the vault resource stays refused: nothing reads it
    // (`isDenied` resolves folders and files), so it would be a row that looks
    // like a block and blocks nothing.
    if (permission === "denied" && resourceType === "vault" && principalType !== "org") {
      return c.json({ error: "a workspace-wide block applies to the team" }, 400);
    }

    // A group (or department) principal GRANTS only. `locked` and `denied`
    // stay user/org overlays: the resolver's caps (`isLocked`, `isDenied`) read
    // those two principal types and nothing else, so a group lock or block
    // would be a row that looks like a restriction and restricts nothing.
    if (principalType === "group" && permission !== "view" && permission !== "edit") {
      return c.json({ error: "a group share grants view or edit only" }, 400);
    }
    // An AGENT participant (migration 041) is a grant-only principal too, for
    // the same reason: nothing reads an agent lock or block.
    if (principalType === "agent" && permission !== "view" && permission !== "edit") {
      return c.json({ error: "an agent share grants view or edit only", code: "agent_grant_only" }, 400);
    }

    const gate = await canManage(session.userId, resourceType, resourceId);
    if (!gate.ok) return refuseGate(c, gate);

    const principalId =
      principalType === "org" ? gate.organizationId : body.principalId;
    if (typeof principalId !== "string" || !principalId) {
      return c.json({ error: "principalId required for user and group shares" }, 400);
    }
    if (principalType === "group") {
      const { rows: g } = await pool.query(
        "SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
        [principalId, gate.organizationId],
      );
      if (!g[0]) return c.json({ error: "Unknown group" }, 404);
    }
    if (principalType === "agent") {
      // Granting an agent is registering what it may reach, which stays an
      // owner/admin decision like creating the agent itself (ADR 0003, F14):
      // a note's creator or a department steward cannot do it.
      const role = await orgRole(gate.organizationId!, session.userId);
      if (role !== "owner" && role !== "admin") {
        return c.json({ error: "Only an owner or admin can grant an agent", code: "owner_or_admin_required" }, 403);
      }
      const { rows: a } = await pool.query(
        `SELECT 1 FROM participants
          WHERE id = $1 AND organization_id = $2 AND kind = 'agent' AND deactivated_at IS NULL`,
        [principalId, gate.organizationId],
      );
      if (!a[0]) return c.json({ error: "Unknown agent", code: "participant_not_found" }, 404);
    }

    // A steward is a delegate, not an admin. They can pass on what their
    // department holds here and no more: a grant (never a lock or a block),
    // at most at the department's own level, to a member or a live group of
    // this org (the org-wide principal included, at that same ceiling) — and
    // they may change only a row THEY created, never a `locked`/`denied` one.
    // Those last two are enforced by the upsert itself below (one statement,
    // so no admin write can slip between a check and the write).
    if (gate.stewardCap) {
      if (permission !== "view" && permission !== "edit") {
        return c.json({ error: "A steward cannot set locks or blocks" }, 403);
      }
      if (grantRank(permission) > grantRank(gate.stewardCap)) {
        return c.json({ error: `A steward can grant at most ${gate.stewardCap} here` }, 403);
      }
      if (principalType === "user") {
        const { rows: m } = await pool.query(
          `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
          [gate.organizationId, principalId],
        );
        if (!m[0]) return c.json({ error: "A steward can only share with members of this workspace" }, 403);
      }
    }

    // Managed spaces (S3c): a team-scoped GRANT (group, department or the
    // whole org) on managed content is a share out of the space unless it
    // names the space's owning department; only an owner/admin may make it.
    // Judged over every doc the grant would reach (a folder's whole subtree),
    // so sharing a parent cannot carry a managed child along, AND over every
    // managed folder it would reach even with no doc in it yet (the folder's
    // own chain and subtree; for the vault resource, every managed folder of
    // the org), so an EMPTY managed folder cannot be shared out ahead of the
    // drafts that will land in it. Audited.
    if ((permission === "view" || permission === "edit") && principalType !== "user") {
      const role = await orgRole(gate.organizationId!, session.userId);
      const reach = await docsForResource(resourceType, resourceId);
      const egress = await egressCheck(
        { kind: "user", userId: session.userId, organizationId: gate.organizationId! },
        reach.map((d) => d.docId),
        { type: "share", principalType, principalId },
        {
          isAdmin: role === "owner" || role === "admin",
          managedFolderIds: await managedFoldersForResource(resourceType, resourceId),
        },
      );
      if (!egress.allowed) return c.json(egressBody(egress.reason), 403);
    }

    // Locks are subsumption-aware: an Everyone/org lock on a resource makes any
    // per-user lock on the SAME resource redundant. Without this, a resource can
    // carry both an org lock and a user lock, and Unlock becomes misleading —
    // removing one leaves the resource locked by the other, so unlock appears to
    // do nothing. We keep a single authoritative lock per resource instead.
    if (permission === "locked" && principalType === "user") {
      // An org lock already covers everyone here — the per-user lock adds
      // nothing. No-op and report the effective (org) lock.
      const { rows: orgLock } = await pool.query<{ id: string }>(
        `SELECT id FROM shares
          WHERE resource_type = $1 AND resource_id = $2
            AND principal_type = 'org' AND permission = 'locked'
          LIMIT 1`,
        [resourceType, resourceId],
      );
      if (orgLock[0]) {
        return c.json(
          {
            id: orgLock[0].id,
            resourceType,
            resourceId,
            principalType: "org",
            principalId: gate.organizationId,
            permission: "locked",
            subsumed: true,
          },
          200,
        );
      }
    }

    const id = randomUUID();
    // For a steward the conflict branch only fires on a view/edit row the
    // steward created; anything else (an admin's grant, a row with no
    // recorded creator — treated as admin-made — a lock, a block) updates no
    // row, RETURNING is empty, and the request is refused. In the same
    // statement as the write, so an admin's lock landing a moment earlier is
    // seen rather than overwritten.
    // A group grant takes the group's row lock first, the lock every
    // membership write holds until it commits (`withAccessChange`). So a grant
    // never lands inside a concurrent removal's window: either the removal's
    // candidate snapshot sees it, or the grant waits and the departed member
    // no longer counts.
    const writer = await pool.connect();
    let rows: Array<{ id: string }>;
    try {
      await writer.query("BEGIN");
      if (principalType === "group") {
        const { rows: g } = await writer.query(
          "SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL FOR UPDATE",
          [principalId, gate.organizationId],
        );
        if (!g[0]) {
          await writer.query("ROLLBACK");
          return c.json({ error: "Unknown group" }, 404);
        }
      }
      ({ rows } = await writer.query<{ id: string }>(
      `INSERT INTO shares
         (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (resource_type, resource_id, principal_type, principal_id)
       ${
         gate.stewardCap
           ? `DO UPDATE SET permission = EXCLUDED.permission
              WHERE shares.permission IN ('view', 'edit') AND shares.created_by = $8`
           : // An owner/admin write takes ownership of the row: once an admin
             // has set a grant (say, narrowed a steward's edit to view), the
             // steward's own-rows rule no longer lets them put it back.
             `DO UPDATE SET permission = EXCLUDED.permission, created_by = EXCLUDED.created_by`
       }
       RETURNING id`,
      [
        id,
        gate.organizationId,
        resourceType,
        resourceId,
        principalType,
        principalId,
        permission,
        session.userId,
      ],
    ));
      await writer.query("COMMIT");
    } catch (err) {
      await writer.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      writer.release();
    }
    if (!rows[0]) {
      return c.json(
        { error: "A steward can only change view/edit shares they created", code: "steward_not_creator" },
        403,
      );
    }

    // An Everyone/org lock subsumes any per-user locks on the same resource —
    // drop them so a single Unlock actually unlocks. (Those users stay locked by
    // the org lock, so no access change and no socket kick is needed.)
    if (permission === "locked" && principalType === "org") {
      await pool.query(
        `DELETE FROM shares
          WHERE resource_type = $1 AND resource_id = $2
            AND principal_type = 'user' AND permission = 'locked'`,
        [resourceType, resourceId],
      );
    }

    // Any downgrade to read-only must reach live editors immediately — force
    // reconnect so open sessions come back with fresh (now read-only) sync
    // tokens, same as revocation does. This covers a lock, a per-user edit→view
    // change, and a vault Open→Read-only posture flip (all land as
    // view/locked) — and a `denied`, which has to eject the member outright.
    // An 'edit' grant only widens access, so it needs no kick;
    // the onAclChanged push below lets background subscribers pick it up.
    // Reconnect re-mints each client's own permission, so a peer who still has
    // edit gets edit back — this only tightens editors that should go read-only.
    if (permission === "locked" || permission === "view" || permission === "denied") {
      const docs = await docsForResource(resourceType, resourceId);
      for (const d of docs) {
        deps.disconnectDoc(d.vaultId, d.docId);
      }
    }

    // A new grant can expand a user's readable set — tell background subscribers.
    for (const v of gate.vaultIds ?? []) deps.onAclChanged?.(v);

    const shareRow = { resourceType, resourceId, principalType, principalId, permission };
    await auditByUser(session.userId, {
      orgId: gate.organizationId!,
      area: resourceType === "vault" ? "permissions" : principalType === "agent" ? "agents" : "sharing",
      action: "share.set",
      summary: await shareSummary("set", shareRow),
      target: { type: "share", id: rows[0].id },
      details: (await inPersonalSpace(resourceType, resourceId).catch(() => true)) ? { ...shareRow, resourceId: null } : shareRow,
    });

    return c.json(
      { id: rows[0].id, resourceType, resourceId, principalType, principalId, permission },
      201,
    );
  });

  // Every access OVERLAY row in a note collection: `locked` (read-only cap) and
  // `denied` (Private). Any member may read these — the client renders the
  // tree's lock badges and the Access panel's inherited-Private state from
  // them, and both need the whole vault's set, not one resource's.
  //
  // Still mounted at `/locks`: the shape is a superset and the client splits by
  // permission, so an older client that only understands `locked` is unaffected
  // by the extra rows only if it filters — which it does.
  //
  // Plus ONE synthetic row: a vault whose posture is Read-only is a lock on
  // everything, so it is reported as `resource_type: 'vault'` with
  // `permission: 'locked'` even though the stored row says `view`. Two reasons
  // for the rewrite rather than shipping the raw `view` row:
  //
  //  - It IS a lock to every reader. `vaultBaseline` caps the owner/admin and
  //    author shortcuts at view, so the sidebar has to put the same padlock on
  //    every folder and note that a per-item lock puts on one. Locking an item
  //    and making it read-only are the same thing to the person looking at it.
  //  - A vault-scoped `locked` row cannot exist in the table — it would collide
  //    with the vault GRANT on (resource_type, resource_id, principal_type,
  //    principal_id), which is exactly why `isLocked` is folder/file only. So
  //    `locked` is free on the wire and unambiguous: a `vault` row here always
  //    means the Read-only posture and never a stored lock.
  //
  // The `edit` posture is NOT reported: an open vault grants, it does not cap.
  // Neither is Private (no row at all) — that is a grant question, and the
  // per-item `denied` rows above already carry it.
  //
  // And when the posture IS Read-only, the LIFTS come with it. Read-only is a
  // baseline, not a ceiling: `sharePermission` takes the max over the vault
  // grant and every org/user row on the item and its ancestors, so a folder set
  // to Shared — or a personal `edit` grant on one note — puts the caller back
  // to edit inside it. A client that badged the posture alone would padlock a
  // folder the reader can write to and open its notes read-only on the first
  // frame. So the `edit` rows that can lift this caller ride along, at their
  // real permission, and the client subtracts their subtrees from the seed.
  //
  // Two rules on WHOSE rows: org-principal rows are the vault's own posture
  // exceptions and every member already sees their effect, so they are public
  // within the vault. Per-user rows are reported ONLY when they name the
  // CALLER — who else was lifted is nobody else's business, and a member must
  // not be able to enumerate their teammates' grants from a badge endpoint.
  app.get("/vaults/:vaultId/locks", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");

    const { rows: vrows } = await pool.query<{ organization_id: string }>(
      "SELECT organization_id FROM vaults WHERE id = $1",
      [vaultId],
    );
    const org = vrows[0]?.organization_id;
    if (!org) return c.json({ error: "Unknown workspace" }, 404);
    const role = await orgRole(org, session.userId);
    if (!role) return c.json({ error: "Not a member of this workspace" }, 403);

    const { rows } = await pool.query(
      `SELECT s.id, s.resource_type, s.resource_id, s.principal_type, s.principal_id,
              s.permission, s.created_by, s.created_at
         FROM shares s
        WHERE s.permission IN ('locked', 'denied')
          AND (
            (s.resource_type = 'folder' AND s.resource_id IN
               (SELECT id FROM folders WHERE vault_id = $1))
            OR (s.resource_type = 'file' AND s.resource_id IN
               (SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL
                UNION SELECT id FROM files WHERE vault_id = $1))
          )`,
      [vaultId],
    );

    const posture = await vaultPostureRow(pool, org);
    if (posture?.permission === "view") {
      rows.push({
        // NOT `posture.id`. That is the live vault GRANT row, and
        // `DELETE /shares/:id` would happily accept it from an owner — which is
        // "Entire vault → Private", silently, from something that looked like an
        // unlock. Nothing on the client reads this id (every unlock path
        // resolves a share by RESOURCE id, which the org id never matches), so
        // a deliberately non-routable value costs nothing and closes the hole.
        id: `vault:${org}`,
        resource_type: "vault",
        resource_id: org,
        principal_type: "org",
        principal_id: org,
        permission: "locked",
        created_by: posture.createdBy,
        created_at: posture.createdAt,
      });

      const { rows: lifts } = await pool.query(
        `SELECT s.id, s.resource_type, s.resource_id, s.principal_type, s.principal_id,
                s.permission, s.created_by, s.created_at
           FROM shares s
          WHERE s.permission = 'edit'
            AND (
              (s.principal_type = 'org' AND s.principal_id = $2)
              OR (s.principal_type = 'user' AND s.principal_id = $3)
              -- the caller's own groups/departments lift too; other groups'
              -- rows are, like other people's, nobody else's business
              OR (s.principal_type = 'group' AND s.principal_id IN ${userGroupIdsSql("$3", "$2")})
            )
            AND (
              (s.resource_type = 'folder' AND s.resource_id IN
                 (SELECT id FROM folders WHERE vault_id = $1))
              OR (s.resource_type = 'file' AND s.resource_id IN
                 (SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL
                  UNION SELECT id FROM files WHERE vault_id = $1))
            )`,
        [vaultId, org, session.userId],
      );
      rows.push(...lifts);
    }
    return c.json({ locks: rows });
  });

  // ── Whole-vault team access ────────────────────────────────────────────────
  //
  // The Access panel's vault-level control ("This vault, by default") used to
  // write the vault row and nothing else, so every per-folder/per-file override
  // survived it. People read the control as "make the WHOLE vault Shared /
  // Read-only / Private" and were right to: it is the per-item control at vault
  // scope. So it now enforces the mode across the vault, clearing the item-level
  // org rows exactly as the per-item control clears an item's own.
  //
  // It lives on the server because the client cannot do it: one round trip per
  // item, no atomicity, and no way to even enumerate the org `edit`/`view`
  // overrides (`/locks` reports only the `locked`/`denied` overlay).
  //
  // Owner/admin only, both verbs — `canManage` on the vault resource, which is
  // role-based on purpose (an owner must be able to lift a restriction they
  // applied to themselves; see the note at the top of this file).

  // Report the posture plus every per-item override that currently survives it.
  app.get("/orgs/:orgId/team-access", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");

    const gate = await canManage(session.userId, "vault", orgId);
    if (!gate.ok) return refuseGate(c, gate);

    // view/edit/denied all declare a posture — `vaultBaseline` reads the same
    // three. Anything else on that key (a stray `locked`) is inert and reads as
    // no posture at all.
    const row = await vaultPostureRow(pool, orgId);
    const posture =
      row?.permission === "edit" || row?.permission === "view" || row?.permission === "denied"
        ? row
        : null;
    return c.json({
      mode: modeOf(posture?.permission),
      grantId: posture?.id ?? null,
      overrides: await teamOverrides(pool, orgId, gate.vaultIds ?? []),
      groupOverrides: await groupOverrides(pool, orgId, gate.vaultIds ?? []),
    });
  });

  // Enforce a posture on the entire vault.
  app.put("/orgs/:orgId/team-access", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");

    const body = await c.req.json().catch(() => ({}));
    const mode = body?.mode as TeamAccessMode;
    if (mode !== "open" && mode !== "readonly" && mode !== "private") {
      return c.json({ error: "mode must be one of open|readonly|private" }, 400);
    }

    const gate = await canManage(session.userId, "vault", orgId);
    if (!gate.ok) return refuseGate(c, gate);

    const vaultIds = gate.vaultIds ?? [];
    const permission = MODE_PERMISSION[mode];
    // Group grants are cleared by an enforce like any other team-level
    // override, but the desktop's confirm dialog counts only `overrides` (the
    // org rows) — so a group grant must never disappear behind a count that
    // did not include it. Without an explicit opt-in the PUT refuses with the
    // group counts and writes nothing.
    const clearGroupGrants = body?.clearGroupGrants === true;

    // What has to be force-disconnected. NOT "everything that was deleted": a
    // client reconnects and re-mints its own token, so a change that gives
    // people MORE access arrives by itself and a kick would only cost a
    // reconnect. Only a narrowing has to reach open editors immediately, which
    // is the same rule `POST /shares` applies per resource.
    //
    //   item row   kicked iff grantRank(row) > grantRank(target)
    //   posture    kicked iff grantRank(old) > grantRank(new)
    //
    // So Read-only→Shared kicks nobody, Shared→Read-only kicks every doc, and a
    // cleared `locked`/`denied` row (rank 0) never kicks anyone at all.
    let itemKick: Array<{ resourceType: "folder" | "file"; resourceId: string }> = [];
    let vaultKick = false;
    // Reported separately, because the desktop says "N folder and note settings
    // cleared": `cleared` counts ITEM rows only — the ones GET would have
    // listed — and the posture is a yes/no of its own.
    let cleared = 0;
    let postureChanged = false;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const overrides = await teamOverrides(client, orgId, vaultIds);
      const groupRows = await groupOverrides(client, orgId, vaultIds);
      const dead = await deadNoteOverrideIds(client, orgId, vaultIds);
      const posture = await vaultPostureRow(client, orgId);
      if (groupRows.length > 0 && !clearGroupGrants) {
        const count = (t: string) => groupRows.filter((o) => o.resourceType === t).length;
        await client.query("ROLLBACK");
        return c.json(
          {
            error: "Group grants would be cleared; resend with clearGroupGrants: true to clear them",
            code: "group_overrides_present",
            groupOverrides: groupRows.length,
            counts: { folders: count("folder"), files: count("file"), vault: count("vault") },
            overrides: overrides.length,
          },
          409,
        );
      }
      // Compared as RAW permissions, not as modes. Sealing a vault that was
      // merely never shared is a change even though both read as Private — it
      // is the change that stops authorship keeping a note — and reporting it
      // as a no-op would skip the `onAclChanged` fan-out and leave every open
      // client on its old readable set.
      postureChanged = (posture?.permission ?? null) !== permission;
      cleared = overrides.length + groupRows.length;

      // Nothing deletes the posture row any more: all three modes upsert it in
      // place (Private writes `denied`), which keeps `grantId` stable for the
      // client and leaves no instant inside the transaction where the vault has
      // no row at all — an instant that used to read as "never shared", the one
      // state whose meaning is different.
      const ids = [...overrides.map((o) => o.id), ...groupRows.map((o) => o.id), ...dead];
      itemKick = [...overrides, ...groupRows.filter((o) => o.resourceType !== "vault")]
        .filter((o) => grantRank(o.permission) > grantRank(permission))
        .map((o) => ({ resourceType: o.resourceType as "folder" | "file", resourceId: o.resourceId }));
      // A group's vault-wide grant narrowed is a narrowing of every doc.
      const groupVaultKick = groupRows.some(
        (o) => o.resourceType === "vault" && grantRank(o.permission) > grantRank(permission),
      );
      // Sealing narrows even from no row at all: `denied` and absence both rank
      // 0, but absence lets people read what they wrote and `denied` does not,
      // so an author with the note open has to be disconnected.
      vaultKick =
        groupVaultKick ||
        grantRank(posture?.permission) > grantRank(permission) ||
        (permission === "denied" && posture?.permission !== "denied");
      if (ids.length > 0) {
        await client.query("DELETE FROM shares WHERE id = ANY($1::text[])", [ids]);
      }
      // A personal space whose team row was just cleared goes back to private
      // (its org deny), never to the vault mode. That narrows the team to
      // nothing on it, so its docs are kicked whatever the target mode.
      const clearedFolders = overrides.filter((o) => o.resourceType === "folder").map((o) => o.resourceId);
      if (clearedFolders.length > 0) {
        const { rows: restored } = await client.query<{ folder_id: string }>(
          `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
           SELECT gen_random_uuid()::text, $1, 'folder', p.folder_id, 'org', $1, 'denied', p.user_id
             FROM personal_spaces p WHERE p.folder_id = ANY($2::text[])
           ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING
           RETURNING resource_id AS folder_id`,
          [orgId, clearedFolders],
        );
        for (const r of restored) {
          if (!itemKick.some((k) => k.resourceType === "folder" && k.resourceId === r.folder_id)) {
            itemKick.push({ resourceType: "folder", resourceId: r.folder_id });
          }
        }
      }

      await client.query(
        `INSERT INTO shares
           (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
         VALUES ($1, $2, 'vault', $3, 'org', $4, $5, $6)
         ON CONFLICT (resource_type, resource_id, principal_type, principal_id)
         DO UPDATE SET permission = EXCLUDED.permission`,
        [randomUUID(), orgId, orgId, orgId, permission, session.userId],
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    // After the commit. A narrowed vault posture already reaches every doc in
    // every collection of the org, so the per-item walks underneath it are
    // pure duplication — resolve the one query and skip them. Otherwise the
    // items go in a single batch rather than one recursive walk apiece.
    // (The subtree walks still work: only `shares` rows were deleted.)
    const affected = vaultKick
      ? await docsForResource("vault", orgId)
      : await docsForResources(itemKick);

    // Best-effort, one doc at a time. The write is already committed, so a
    // transport that throws on one socket must not cost the caller a 500 and
    // must not strand the docs behind it on their old permission.
    let disconnected = 0;
    for (const d of affected) {
      try {
        deps.disconnectDoc(d.vaultId, d.docId);
        disconnected += 1;
      } catch {
        // The doc keeps its socket until the token expires; nothing else to do.
      }
    }
    // Only on a real change: an idempotent PUT would otherwise make every
    // vault-channel subscriber in every collection recompute its readable set
    // for nothing.
    if (cleared > 0 || postureChanged) for (const v of vaultIds) deps.onAclChanged?.(v);

    if (cleared > 0 || postureChanged) {
      const word = mode === "open" ? "Shared" : mode === "readonly" ? "Read-only" : "Private";
      await auditByUser(session.userId, {
        orgId,
        area: "permissions",
        action: "team_access.set",
        summary: `Set the whole workspace to ${word}${cleared > 0 ? ` and cleared ${cleared} item setting${cleared === 1 ? "" : "s"}` : ""}`,
        target: { type: "vault", id: orgId },
        details: { mode, cleared, postureChanged },
      });
    }

    return c.json({ mode, cleared, postureChanged, disconnectedDocs: disconnected });
  });

  // List shares for a resource.
  app.get("/shares", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const resourceType = c.req.query("resourceType");
    const resourceId = c.req.query("resourceId");
    if (
      (resourceType !== "folder" && resourceType !== "file" && resourceType !== "vault") ||
      !resourceId
    ) {
      return c.json({ error: "resourceType and resourceId query params required" }, 400);
    }
    const gate = await canManage(session.userId, resourceType, resourceId);
    if (!gate.ok) return refuseGate(c, gate);

    const { rows } = await pool.query(
      `SELECT id, resource_type, resource_id, principal_type, principal_id, permission, created_by, created_at
         FROM shares WHERE resource_type = $1 AND resource_id = $2`,
      [resourceType, resourceId],
    );
    return c.json({ shares: rows });
  });

  // Resolve WHO can access one resource: every vault member with their
  // effective permission (role + shares + inherited folder shares, capped by
  // locks) and its source. Powers the "who can access" view. Same canManage
  // gate as listing shares.
  app.get("/resolve-access", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const resourceType = c.req.query("resourceType");
    const resourceId = c.req.query("resourceId");
    if ((resourceType !== "folder" && resourceType !== "file") || !resourceId) {
      return c.json({ error: "resourceType and resourceId query params required" }, 400);
    }
    const gate = await canManage(session.userId, resourceType, resourceId);
    if (!gate.ok) return refuseGate(c, gate);

    const ctx = await buildAccessContext(resourceType, resourceId);
    if (!ctx) return c.json({ error: "Unknown resource" }, 404);

    const { rows: memberRows } = await pool.query<{
      user_id: string;
      role: string;
      name: string | null;
      email: string | null;
    }>(
      `SELECT m."userId" AS user_id, m.role, u.name, u.email
         FROM member m JOIN "user" u ON u.id = m."userId"
        WHERE m."organizationId" = $1
        ORDER BY m."createdAt", m."userId"`,
      [ctx.organizationId],
    );

    const members = await Promise.all(
      memberRows.map(async (m) => {
        const { permission, capped, denied } = await resolveAccessForUser(ctx, m.user_id, m.role);
        return {
          userId: m.user_id,
          name: m.name,
          email: m.email,
          role: m.role,
          permission,
          capped,
          denied: denied ?? false,
        };
      }),
    );
    // Agents (migration 041): every live agent participant whose Access grants
    // reach this resource. `grant` is the widest grant covering it; `permission`
    // is what the agent can ACTUALLY do here through its credentials, resolved
    // by the same code that enforces it — never more than the grant:
    //   - a service identity: `servicePermission` / `serviceFolderPermission`
    //     (personal spaces, item-Private, max_permission, locks);
    //   - agent tokens: for each live token, min(the minter's resolved access
    //     here, the grant), the widest of those.
    // An agent with a grant but no live credential reports `permission: "none"`.
    const { rows: agentRows } = await pool.query<{
      id: string;
      display_name: string;
      color: string;
      harness: string | null;
      resource_type: AgentGrant["resourceType"] | null;
      resource_id: string | null;
      permission: AgentGrant["permission"] | null;
    }>(
      `SELECT p.id, p.display_name, p.color, p.harness, s.resource_type, s.resource_id, s.permission
         FROM participants p
         JOIN shares s ON s.principal_type = 'agent' AND s.principal_id = p.id
          AND s.org_id = p.organization_id AND s.permission IN ('view', 'edit')
        WHERE p.organization_id = $1 AND p.kind = 'agent' AND p.deactivated_at IS NULL
        ORDER BY p.created_at, p.id`,
      [ctx.organizationId],
    );
    const byAgent = new Map<string, { row: (typeof agentRows)[number]; grants: AgentGrant[] }>();
    for (const r of agentRows) {
      const entry = byAgent.get(r.id) ?? { row: r, grants: [] };
      if (r.resource_type && r.resource_id && r.permission) {
        entry.grants.push({ resourceType: r.resource_type, resourceId: r.resource_id, permission: r.permission });
      }
      byAgent.set(r.id, entry);
    }
    const rank = { none: 0, view: 1, edit: 2 } as const;
    const lower = (x: Permission, y: Permission): Permission => (rank[x] <= rank[y] ? x : y);
    const agents = [];
    for (const { row, grants } of byAgent.values()) {
      const grant = grantCovering(grants, ctx.organizationId, ctx.docId, ctx.folderIds);
      if (grant === "none") continue;
      let permission: Permission = "none";
      const { rows: svc } = await pool.query<{ id: string }>(
        "SELECT id FROM service_identities WHERE participant_id = $1 AND revoked_at IS NULL",
        [row.id],
      );
      if (svc[0]) {
        const p =
          resourceType === "file"
            ? await servicePermission(svc[0].id, resourceId)
            : await serviceFolderPermission(svc[0].id, ctx.organizationId, resourceId);
        permission = lower(p, grant);
      }
      const { rows: minters } = await pool.query<{ user_id: string; role: string }>(
        `SELECT DISTINCT t.user_id, m.role
           FROM mcp_tokens t
           JOIN member m ON m."organizationId" = t.organization_id AND m."userId" = t.user_id
          WHERE t.participant_id = $1 AND t.kind = 'agent'
            AND (t.expires_at IS NULL OR t.expires_at > now())`,
        [row.id],
      );
      for (const m of minters) {
        const cap = (await resolveAccessForUser(ctx, m.user_id, m.role)).permission;
        const p = lower(cap, grant);
        if (rank[p] > rank[permission]) permission = p;
      }
      agents.push({
        participantId: row.id,
        displayName: row.display_name,
        color: row.color,
        harness: row.harness,
        grant,
        permission,
        capped: grant === "edit" && permission === "view",
      });
    }
    const readerIds = new Set(members.filter((m) => m.permission !== "none").map((m) => m.userId));
    const sharing = await sharingDetail(session.userId, resourceType, resourceId, ctx, readerIds);
    return c.json({ members, agents, ...sharing });
  });

  /**
   * What the web Share popover needs beyond the per-member answer, behind the
   * same gate: the view/edit grants that reach this resource (its own rows,
   * every ancestor folder's, and the vault-wide one), each with the names it
   * is drawn with and what THIS caller may do to it. Also the closest managed
   * space on the chain, the groups the add field may offer, the note's
   * creator, and a server-computed summary ("HR + 2 people").
   *
   * Three rules keep it honest and no wider than the routes it stands beside:
   *
   * - **Membership is an admin's to read** (`GET /orgs/:orgId/groups` is
   *   owner/admin only, `/teams` never lists members). `memberIds`,
   *   `stewardIds`, `managed.ownerMemberIds` and the org's `groups` go to an
   *   owner/admin; a department steward gets them for the departments THEY
   *   steward only; everyone else (a note's creator) gets counts and the
   *   summary, never who is in which group, and no group that is not already
   *   on the chain (the managed space's owning department is named by the
   *   notice anyway).
   * - **`canChange` / `canRemove` are the write routes' own decisions**:
   *   `canManage` on the row's own resource, the steward rules of
   *   `POST /shares` (created by them, at most their cap) and `DELETE
   *   /shares/:id` (created by them), and for a team-scoped row the very
   *   `egressCheck` `POST /shares` runs (dry, `audit: false`). A row a
   *   managed space will not let this caller re-grant is remove-only.
   * - **A grant that lets nobody in says so** (`effective`, `reach`): an org
   *   deny on the chain (the item set Private, every My notes note) drops
   *   every org and group grant exactly as `resolveAccessForUser` does, and an
   *   org lock caps an edit row at view.
   */
  async function sharingDetail(
    userId: string,
    resourceType: "folder" | "file",
    resourceId: string,
    ctx: NonNullable<Awaited<ReturnType<typeof buildAccessContext>>>,
    readerIds: Set<string>,
  ) {
    const orgId = ctx.organizationId;
    const role = await orgRole(orgId, userId);
    const isAdmin = role === "owner" || role === "admin";
    const { rows: stewardedRows } = await pool.query<{ group_id: string }>(
      `SELECT gs.group_id FROM group_stewards gs
         JOIN groups g ON g.id = gs.group_id AND g.deleted_at IS NULL
        WHERE gs.org_id = $1 AND gs.user_id = $2`,
      [orgId, userId],
    );
    const stewarded = new Set(stewardedRows.map((r) => r.group_id));
    /** May this caller see who is in `groupId`? */
    const mayList = (groupId: string) => isAdmin || stewarded.has(groupId);

    const { rows: shareRows } = await pool.query<{
      id: string;
      resource_type: "folder" | "file" | "vault";
      resource_id: string;
      principal_type: "user" | "org" | "group";
      principal_id: string;
      permission: "view" | "edit";
      created_by: string | null;
      created_by_name: string | null;
      folder_name: string | null;
      user_name: string | null;
      group_name: string | null;
      group_kind: "group" | "department" | null;
    }>(
      `SELECT s.id, s.resource_type, s.resource_id, s.principal_type, s.principal_id, s.permission,
              s.created_by, CASE WHEN cm."userId" IS NOT NULL THEN cu.name END AS created_by_name,
              f.name AS folder_name, pu.name AS user_name, g.name AS group_name, g.kind AS group_kind
         FROM shares s
         LEFT JOIN "user" cu ON cu.id = s.created_by
         LEFT JOIN member cm ON cm."userId" = s.created_by AND cm."organizationId" = s.org_id
         LEFT JOIN folders f ON s.resource_type = 'folder' AND f.id = s.resource_id
         LEFT JOIN "user" pu ON s.principal_type = 'user' AND pu.id = s.principal_id
         LEFT JOIN groups g ON s.principal_type = 'group' AND g.id = s.principal_id
                           AND g.org_id = s.org_id AND g.deleted_at IS NULL
        WHERE s.org_id = $1
          AND s.permission IN ('view', 'edit')
          AND s.principal_type IN ('user', 'org', 'group')
          AND ((s.resource_type = 'file' AND s.resource_id = $2)
            OR (s.resource_type = 'folder' AND s.resource_id = ANY($3::text[]))
            OR (s.resource_type = 'vault' AND s.resource_id = $1))
          AND (s.principal_type <> 'group' OR g.id IS NOT NULL)
        ORDER BY s.created_at, s.id`,
      [orgId, ctx.docId ?? "", ctx.folderIds],
    );
    const groupIds = [...new Set(shareRows.filter((r) => r.principal_type === "group").map((r) => r.principal_id))];

    // The same two overlays `resolveAccessForUser` reads for every member: an
    // ORG deny on the chain (item-Private) withdraws every org and group grant;
    // an ORG lock caps everyone at view.
    const itemPrivate = await isDenied(pool, "org", orgId, ctx.docId, ctx.folderIds);
    const { rows: orgLockRows } = await pool.query(
      `SELECT 1 FROM shares
        WHERE org_id = $1 AND permission = 'locked' AND principal_type = 'org'
          AND ((resource_type = 'file' AND resource_id = $2)
            OR (resource_type = 'folder' AND resource_id = ANY($3::text[])))
        LIMIT 1`,
      [orgId, ctx.docId ?? "", ctx.folderIds],
    );
    const orgLocked = orgLockRows.length > 0;

    const { rows: managedRows } = await pool.query<{
      folder_id: string;
      name: string;
      owner_group_id: string | null;
      owner_group_name: string | null;
      owner_group_kind: "group" | "department" | null;
    }>(
      `SELECT m.folder_id, f.name, m.owner_group_id, g.name AS owner_group_name, g.kind AS owner_group_kind
         FROM managed_folders m
         JOIN folders f ON f.id = m.folder_id
         LEFT JOIN groups g ON g.id = m.owner_group_id AND g.deleted_at IS NULL
        WHERE m.org_id = $1 AND m.folder_id = ANY($2::text[])`,
      [orgId, ctx.folderIds],
    );
    // `folderIds` runs from the resource's own folder up to the root, so the
    // first hit in that order is the closest space.
    const managedRow =
      ctx.folderIds.map((id) => managedRows.find((m) => m.folder_id === id)).find((m) => m !== undefined) ?? null;
    const ownerGroupId = managedRow?.owner_group_id && managedRow.owner_group_name ? managedRow.owner_group_id : null;
    if (ownerGroupId) groupIds.push(ownerGroupId);

    // Membership of the groups on the chain (live org members only). Read
    // here for counts and reach; only `mayList` groups' ids leave the server.
    const { rows: memberRows } = groupIds.length
      ? await pool.query<{ group_id: string; user_id: string }>(
          `SELECT gm.group_id, gm.user_id FROM group_members gm
             JOIN member m ON m."organizationId" = gm.org_id AND m."userId" = gm.user_id
            WHERE gm.org_id = $1 AND gm.group_id = ANY($2::text[])`,
          [orgId, groupIds],
        )
      : { rows: [] as { group_id: string; user_id: string }[] };
    const { rows: stewardRows } = groupIds.length
      ? await pool.query<{ group_id: string; user_id: string }>(
          `SELECT group_id, user_id FROM group_stewards WHERE org_id = $1 AND group_id = ANY($2::text[])`,
          [orgId, groupIds],
        )
      : { rows: [] as { group_id: string; user_id: string }[] };
    const idsOf = (rows: { group_id: string; user_id: string }[], g: string) =>
      rows.filter((r) => r.group_id === g).map((r) => r.user_id);

    // The groups the add field may offer: every live group for an owner/admin,
    // a steward's own departments, nothing else for anyone else.
    const { rows: groupRows } =
      isAdmin || stewarded.size
        ? await pool.query<{ id: string; name: string; kind: "group" | "department"; n: number }>(
            `SELECT g.id, g.name, g.kind, count(m."userId")::int AS n
               FROM groups g
               LEFT JOIN group_members gm ON gm.group_id = g.id
               LEFT JOIN member m ON m."organizationId" = g.org_id AND m."userId" = gm.user_id
              WHERE g.org_id = $1 AND g.deleted_at IS NULL AND ($2::boolean OR g.id = ANY($3::text[]))
              GROUP BY g.id ORDER BY lower(g.name), g.id`,
            [orgId, isAdmin, [...stewarded]],
          )
        : { rows: [] as { id: string; name: string; kind: "group" | "department"; n: number }[] };

    // One canManage per distinct resource a row sits on, and one dry egress
    // decision per (resource, team principal) for a caller who is not an
    // owner/admin (for whom `share` egress always allows).
    const gates = new Map<string, Awaited<ReturnType<typeof canManage>>>();
    for (const r of shareRows) {
      const key = `${r.resource_type}:${r.resource_id}`;
      if (r.resource_type !== "vault" && !gates.has(key)) gates.set(key, await canManage(userId, r.resource_type, r.resource_id));
    }
    const egressOk = new Map<string, boolean>();
    const reachCache = new Map<string, { docIds: string[]; managedFolderIds: string[] }>();
    const mayRegrant = async (r: (typeof shareRows)[number]): Promise<boolean> => {
      if (isAdmin || r.principal_type === "user" || r.resource_type === "vault") return true;
      const key = `${r.resource_type}:${r.resource_id}:${r.principal_type}:${r.principal_id}`;
      const known = egressOk.get(key);
      if (known !== undefined) return known;
      const rk = `${r.resource_type}:${r.resource_id}`;
      let reach = reachCache.get(rk);
      if (!reach) {
        const rt = r.resource_type as "folder" | "file";
        reach = {
          docIds: (await docsForResource(rt, r.resource_id)).map((d) => d.docId),
          managedFolderIds: await managedFoldersForResource(rt, r.resource_id),
        };
        reachCache.set(rk, reach);
      }
      const decision = await egressCheck(
        { kind: "user", userId, organizationId: orgId },
        reach.docIds,
        { type: "share", principalType: r.principal_type, principalId: r.principal_id },
        { isAdmin: false, managedFolderIds: reach.managedFolderIds, audit: false },
      );
      egressOk.set(key, decision.allowed);
      return decision.allowed;
    };

    const groupReach = new Map<string, number>();
    const grants = [];
    for (const r of shareRows) {
      const gate = gates.get(`${r.resource_type}:${r.resource_id}`);
      // The vault-wide row is the posture: it changes through team-access,
      // never from one note.
      const managing = r.resource_type !== "vault" && !!gate?.ok;
      // `DELETE /shares/:id`: a steward removes only a view/edit row they
      // created; `POST /shares`: and re-grants it at most at their cap.
      const ownRow = !gate?.stewardCap || r.created_by === userId;
      const canRemove = managing && ownRow;
      const canChange =
        canRemove &&
        (!gate?.stewardCap || grantRank(r.permission) <= grantRank(gate.stewardCap)) &&
        (await mayRegrant(r));
      const team = r.principal_type !== "user";
      const neutralised = team && itemPrivate;
      const effective: "view" | "edit" | "none" = neutralised
        ? "none"
        : orgLocked && r.permission === "edit"
          ? "view"
          : r.permission;
      const members = r.principal_type === "group" ? idsOf(memberRows, r.principal_id) : [];
      const reach = neutralised
        ? 0
        : r.principal_type === "group"
          ? members.filter((id) => readerIds.has(id)).length
          : r.principal_type === "org"
            ? readerIds.size
            : readerIds.has(r.principal_id)
              ? 1
              : 0;
      if (r.principal_type === "group" && reach > 0 && !groupReach.has(r.principal_id)) {
        groupReach.set(r.principal_id, reach);
      }
      const listed = r.principal_type === "group" && mayList(r.principal_id);
      grants.push({
        id: r.id,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        inherited: !(r.resource_type === resourceType && r.resource_id === resourceId),
        folderName: r.folder_name,
        principalType: r.principal_type,
        principalId: r.principal_id,
        principalName: r.principal_type === "user" ? r.user_name : r.principal_type === "group" ? r.group_name : null,
        groupKind: r.group_kind,
        memberCount: r.principal_type === "group" ? members.length : r.principal_type === "user" ? 1 : 0,
        memberIds: listed ? members : [],
        stewardIds: listed ? idsOf(stewardRows, r.principal_id) : [],
        permission: r.permission,
        effective,
        reach,
        createdBy: r.created_by,
        createdByName: r.created_by_name,
        canChange,
        canRemove,
      });
    }

    // "HR + 2 people": the groups that let someone in, then the readers no
    // such group accounts for. Counted here so no member list has to leave.
    const inGroups = new Set(
      [...groupReach.keys()].flatMap((g) => idsOf(memberRows, g).filter((id) => readerIds.has(id))),
    );
    const summary = {
      groups: [...groupReach.keys()].map((id) => ({
        id,
        name: shareRows.find((r) => r.principal_type === "group" && r.principal_id === id)?.group_name ?? null,
      })),
      others: [...readerIds].filter((id) => !inGroups.has(id)).length,
    };
    // The note creator's stewardships of departments granted here, for the
    // owner row ("HR steward"): told to an admin, to the creator about
    // themselves, and to a steward about their own departments.
    const ownerStewardOf = ctx.createdBy
      ? [
          ...new Set(
            shareRows
              .filter(
                (r) =>
                  r.principal_type === "group" &&
                  idsOf(stewardRows, r.principal_id).includes(ctx.createdBy!) &&
                  (isAdmin || ctx.createdBy === userId || stewarded.has(r.principal_id)),
              )
              .map((r) => r.group_name ?? "Group"),
          ),
        ]
      : [];
    const selfGate = await canManage(userId, resourceType, resourceId);
    const ownerMembers = ownerGroupId ? idsOf(memberRows, ownerGroupId) : [];
    return {
      grants,
      itemPrivate,
      summary,
      ownerStewardOf,
      managed: managedRow
        ? {
            folderId: managedRow.folder_id,
            name: managedRow.name,
            ownerGroupId,
            ownerGroupName: ownerGroupId ? managedRow.owner_group_name : null,
            ownerGroupKind: ownerGroupId ? managedRow.owner_group_kind : null,
            ownerMemberCount: ownerMembers.length,
            ownerMemberIds: ownerGroupId && mayList(ownerGroupId) ? ownerMembers : [],
          }
        : null,
      groups: groupRows.map((g) => ({ id: g.id, name: g.name, kind: g.kind, memberCount: g.n })),
      createdBy: ctx.createdBy,
      viewer: { userId, stewardCap: selfGate.stewardCap ?? null, isAdmin },
    };
  }

  // Revoke a share, then instant-kill affected live sockets.
  app.delete("/shares/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const shareId = c.req.param("id");

    const { rows } = await pool.query<{
      resource_type: "folder" | "file" | "vault";
      resource_id: string;
      permission: string;
      principal_type: string;
    }>("SELECT resource_type, resource_id, permission, principal_type FROM shares WHERE id = $1", [shareId]);
    const share = rows[0];
    if (!share) return c.json({ error: "Share not found" }, 404);

    const gate = await canManage(session.userId, share.resource_type, share.resource_id);
    if (!gate.ok) return refuseGate(c, gate);
    // An agent grant is created by an owner/admin only, so only an owner/admin
    // removes one: a note's creator or a steward managing the item cannot.
    if (share.principal_type === "agent") {
      const role = await orgRole(gate.organizationId!, session.userId);
      if (role !== "owner" && role !== "admin") {
        return c.json({ error: "Only an owner or admin can change an agent's grant", code: "owner_or_admin_required" }, 403);
      }
    }
    // Compute affected docs BEFORE deleting (folder subtree join needs the rows).
    const docs = await docsForResource(share.resource_type, share.resource_id);
    // Named BEFORE the delete, while the row still says who it was for.
    const { rows: who } = await pool.query<{ principal_id: string | null }>(`SELECT principal_id FROM shares WHERE id = $1`, [shareId]);
    const removedRow = {
      resourceType: share.resource_type,
      resourceId: share.resource_id,
      principalType: share.principal_type,
      principalId: who[0]?.principal_id ?? null,
      permission: share.permission,
    };
    const removedSummary = await shareSummary("removed", removedRow);
    const removedPrivate = await inPersonalSpace(removedRow.resourceType, removedRow.resourceId).catch(() => true);
    // A steward deletes only a view/edit row they created (removing a lock or
    // a block WIDENS access, and an admin's grant is the admin's). The rule is
    // part of the DELETE itself, so a row an admin turned into a lock after
    // the read above is not deleted.
    const { rowCount } = gate.stewardCap
      ? await pool.query(
          `DELETE FROM shares WHERE id = $1 AND permission IN ('view', 'edit') AND created_by = $2`,
          [shareId, session.userId],
        )
      : await pool.query("DELETE FROM shares WHERE id = $1", [shareId]);
    if (gate.stewardCap && !rowCount) {
      return c.json(
        { error: "A steward can only remove view/edit shares they created", code: "steward_not_creator" },
        403,
      );
    }
    // Someone else removed it first: nothing changed, so nothing to kick or log.
    if (!rowCount) return c.json({ error: "Share not found" }, 404);

    for (const d of docs) {
      deps.disconnectDoc(d.vaultId, d.docId);
    }
    // Revoking a grant can shrink a user's readable set — background subscribers
    // re-evaluate and drop the now-inaccessible docs.
    for (const v of gate.vaultIds ?? []) deps.onAclChanged?.(v);
    if (gate.organizationId) {
      await auditByUser(session.userId, {
        orgId: gate.organizationId,
        area: share.resource_type === "vault" ? "permissions" : share.principal_type === "agent" ? "agents" : "sharing",
        action: "share.remove",
        summary: removedSummary,
        target: { type: "share", id: shareId },
        details: removedPrivate ? { ...removedRow, resourceId: null } : removedRow,
      });
    }
    return c.json({ revoked: shareId, disconnectedDocs: docs.length });
  });

  return app;
}
