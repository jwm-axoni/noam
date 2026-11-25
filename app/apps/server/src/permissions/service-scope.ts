import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { ancestorFolderIds, maxPermission, type Permission } from "./resolver.js";
import { minPermission } from "./token-scope.js";
import { grantCovering, loadAgentGrants, type AgentGrant } from "./agent-grants.js";

/**
 * What a SERVICE IDENTITY may do (migration 033; S3c).
 *
 * A service identity is an org-level agent principal that is not a person, so
 * it has no role, no authorship and no per-user rows. Its OWN grants are:
 *
 *   - its group/department's `view`/`edit` share rows (`principal_type
 *     'group'`), on the doc, any ancestor folder or the vault — exactly what a
 *     member of that group gets from `resolver.ts sharePermission`, including
 *     the item-Private rule (an org `denied` on the doc or an ancestor drops a
 *     group grant) and nothing from the vault posture (there is no shortcut
 *     for it to withdraw);
 *   - each folder named in `service_identity_folders`, which reaches that
 *     folder's subtree at the identity's `max_permission` — the same standing
 *     as a per-user grant, so it survives item-Private like one does;
 *   - every Access grant naming its agent participant (`shares.principal_type
 *     'agent'`, migration 041; `agent-grants.ts`): a per-principal grant too,
 *     so it survives item-Private like a per-user grant and is then capped by
 *     `max_permission` and org locks like everything else here.
 *
 * Nothing at all reaches inside a PERSONAL SPACE ("My notes", migration 037
 * `personal_spaces`): a doc or folder whose chain contains one is `none` for
 * every service identity, whatever its group or scope folders — including a
 * scope folder that is an ancestor of the space, or one the space is later
 * moved under. Personal spaces are private to one person; a service identity
 * is never that person.
 *
 * The answer is the max of those, then `min(…, max_permission)`, then an org
 * LOCK caps it at view (a lock never grants). Nothing is cached: every call
 * re-reads the identity, its folders, its group and the share rows, so a
 * narrowed department grant or scope is seen by the very next MCP call.
 *
 * The point form ({@link servicePermission}) and the set form
 * ({@link listServiceReadableDocsInVault}) share {@link decide}; the set form
 * only batches the row reads. `tests/service-identities.test.ts` pins that
 * they agree.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface ServiceIdentity {
  id: string;
  organizationId: string;
  participantId: string;
  name: string;
  maxPermission: "view" | "edit";
  /** A LIVE group of the same org, or null (a deleted group grants nothing). */
  groupId: string | null;
  folderIds: string[];
  /** Access grants that name its participant (migration 041). */
  agentGrants: AgentGrant[];
}

/** The live identity, re-read on every call. Null when revoked or unknown. */
export async function loadServiceIdentity(
  identityId: string,
  db: Queryable = defaultPool,
): Promise<ServiceIdentity | null> {
  const { rows } = await db.query<{
    id: string;
    org_id: string;
    participant_id: string;
    name: string;
    max_permission: "view" | "edit";
    group_id: string | null;
    group_live: boolean | null;
  }>(
    `SELECT si.id, si.org_id, si.participant_id, si.name, si.max_permission, si.group_id,
            (g.id IS NOT NULL AND g.deleted_at IS NULL AND g.org_id = si.org_id) AS group_live
       FROM service_identities si
       LEFT JOIN groups g ON g.id = si.group_id
      WHERE si.id = $1 AND si.revoked_at IS NULL`,
    [identityId],
  );
  const r = rows[0];
  if (!r) return null;
  const { rows: f } = await db.query<{ folder_id: string }>(
    "SELECT folder_id FROM service_identity_folders WHERE identity_id = $1",
    [identityId],
  );
  return {
    id: r.id,
    organizationId: r.org_id,
    participantId: r.participant_id,
    name: r.name,
    maxPermission: r.max_permission,
    groupId: r.group_id && r.group_live ? r.group_id : null,
    folderIds: f.map((x) => x.folder_id),
    agentGrants: await loadAgentGrants(r.participant_id, db),
  };
}

/** The rows {@link decide} needs, for one resource or a whole collection. */
interface ShareFacts {
  /** Group grants keyed `${resource_type}:${resource_id}` → best permission. */
  groupGrants: Map<string, Permission>;
  /** `${resource_type}:${resource_id}` carrying an org `denied` row. */
  orgDenied: Set<string>;
  /** `${resource_type}:${resource_id}` carrying an org `locked` row. */
  orgLocked: Set<string>;
  /** Folder ids that are a personal space's root. */
  personal: Set<string>;
}

/**
 * The single decision, given the doc (null for a folder resource), its folder
 * chain (self + ancestors) and the rows. Both forms call this.
 */
function decide(
  identity: ServiceIdentity,
  docId: string | null,
  folderChain: string[],
  facts: ShareFacts,
): Permission {
  const keys = [
    ...(docId ? [`file:${docId}`] : []),
    ...folderChain.map((f) => `folder:${f}`),
  ];
  if (folderChain.some((f) => facts.personal.has(f))) return "none";
  const itemPrivate = keys.some((k) => facts.orgDenied.has(k));
  let granted: Permission = "none";
  if (identity.groupId && !itemPrivate) {
    for (const k of [...keys, `vault:${identity.organizationId}`]) {
      const p = facts.groupGrants.get(k);
      if (p) granted = maxPermission(granted, p);
    }
  }
  if (folderChain.some((f) => identity.folderIds.includes(f))) {
    granted = maxPermission(granted, identity.maxPermission);
  }
  granted = maxPermission(
    granted,
    grantCovering(identity.agentGrants, identity.organizationId, docId, folderChain),
  );
  granted = minPermission(granted, identity.maxPermission);
  if (granted !== "none" && keys.some((k) => facts.orgLocked.has(k))) return "view";
  return granted;
}

async function loadFacts(
  db: Queryable,
  identity: ServiceIdentity,
  resourceIds: string[],
): Promise<ShareFacts> {
  const { rows } = await db.query<{
    resource_type: string;
    resource_id: string;
    principal_type: string;
    permission: string;
  }>(
    `SELECT resource_type, resource_id, principal_type, permission FROM shares
      WHERE (
              (principal_type = 'group' AND principal_id = $3 AND permission IN ('view', 'edit'))
              OR (principal_type = 'org' AND principal_id = $1 AND permission IN ('denied', 'locked'))
            )
        AND (
              (resource_type = 'vault' AND resource_id = $1)
              OR (resource_type IN ('folder', 'file') AND resource_id = ANY($2::text[]))
            )`,
    [identity.organizationId, resourceIds, identity.groupId],
  );
  const { rows: personal } = await db.query<{ folder_id: string }>(
    "SELECT folder_id FROM personal_spaces WHERE folder_id = ANY($1::text[])",
    [resourceIds],
  );
  const facts: ShareFacts = {
    groupGrants: new Map(),
    orgDenied: new Set(),
    orgLocked: new Set(),
    personal: new Set(personal.map((r) => r.folder_id)),
  };
  for (const r of rows) {
    const key = `${r.resource_type}:${r.resource_id}`;
    if (r.principal_type === "group") {
      const p = r.permission as Permission;
      facts.groupGrants.set(key, maxPermission(facts.groupGrants.get(key) ?? "none", p));
    } else if (r.permission === "denied" && r.resource_type !== "vault") {
      facts.orgDenied.add(key);
    } else if (r.permission === "locked" && r.resource_type !== "vault") {
      facts.orgLocked.add(key);
    }
  }
  return facts;
}

async function docLocation(
  db: Queryable,
  docId: string,
): Promise<{ organizationId: string; folderId: string | null } | null> {
  const { rows } = await db.query<{ organization_id: string; folder_id: string | null }>(
    `SELECT v.organization_id, loc.folder_id
       FROM (
         SELECT vault_id, folder_id FROM notes WHERE id = $1 AND deleted_at IS NULL
         UNION ALL
         SELECT vault_id, folder_id FROM files WHERE id = $1
       ) loc JOIN vaults v ON v.id = loc.vault_id
      LIMIT 1`,
    [docId],
  );
  const r = rows[0];
  return r ? { organizationId: r.organization_id, folderId: r.folder_id } : null;
}

/** A service identity's permission on one doc. */
export async function servicePermission(
  identityId: string,
  docId: string,
  db: Queryable = defaultPool,
): Promise<Permission> {
  const identity = await loadServiceIdentity(identityId, db);
  if (!identity) return "none";
  const loc = await docLocation(db, docId);
  if (!loc || loc.organizationId !== identity.organizationId) return "none";
  const chain = await ancestorFolderIds(db, loc.folderId);
  const facts = await loadFacts(db, identity, [docId, ...chain]);
  return decide(identity, docId, chain, facts);
}

/**
 * A service identity's permission on a FOLDER resource (create/move/delete
 * inside it). `null` is the vault root, which only a group's vault-scoped
 * grant reaches.
 */
export async function serviceFolderPermission(
  identityId: string,
  organizationId: string,
  folderId: string | null,
  db: Queryable = defaultPool,
): Promise<Permission> {
  const identity = await loadServiceIdentity(identityId, db);
  if (!identity || identity.organizationId !== organizationId) return "none";
  if (folderId) {
    const { rows } = await db.query<{ organization_id: string }>(
      "SELECT v.organization_id FROM folders f JOIN vaults v ON v.id = f.vault_id WHERE f.id = $1",
      [folderId],
    );
    if (rows[0]?.organization_id !== organizationId) return "none";
  }
  const chain = await ancestorFolderIds(db, folderId);
  const facts = await loadFacts(db, identity, chain);
  return decide(identity, null, chain, facts);
}

interface VaultShape {
  parent: Map<string, string | null>;
  docs: Array<{ id: string; folderId: string | null }>;
}

async function vaultShape(db: Queryable, vaultId: string): Promise<VaultShape> {
  const { rows: folders } = await db.query<{ id: string; parent_id: string | null }>(
    "SELECT id, parent_id FROM folders WHERE vault_id = $1",
    [vaultId],
  );
  const { rows: docs } = await db.query<{ id: string; folder_id: string | null }>(
    `SELECT id, folder_id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL
     UNION ALL
     SELECT id, folder_id FROM files WHERE vault_id = $1`,
    [vaultId],
  );
  return {
    parent: new Map(folders.map((f) => [f.id, f.parent_id])),
    docs: docs.map((d) => ({ id: d.id, folderId: d.folder_id })),
  };
}

function chainOf(parent: Map<string, string | null>, folderId: string | null): string[] {
  const out: string[] = [];
  let cur = folderId;
  while (cur && !out.includes(cur)) {
    out.push(cur);
    cur = parent.get(cur) ?? null;
  }
  return out;
}

async function vaultOrgId(db: Queryable, vaultId: string): Promise<string | null> {
  const { rows } = await db.query<{ organization_id: string }>(
    "SELECT organization_id FROM vaults WHERE id = $1",
    [vaultId],
  );
  return rows[0]?.organization_id ?? null;
}

/** Every doc in one collection the identity may READ (the set form). */
export async function listServiceReadableDocsInVault(
  identityId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const identity = await loadServiceIdentity(identityId, db);
  if (!identity || (await vaultOrgId(db, vaultId)) !== identity.organizationId) return new Set();
  const shape = await vaultShape(db, vaultId);
  const facts = await loadFacts(db, identity, [
    ...shape.parent.keys(),
    ...shape.docs.map((d) => d.id),
  ]);
  const out = new Set<string>();
  for (const d of shape.docs) {
    if (decide(identity, d.id, chainOf(shape.parent, d.folderId), facts) !== "none") out.add(d.id);
  }
  return out;
}

/**
 * Folders of one collection the identity may LIST: folders it can read as a
 * resource, the folders holding a readable doc, and the ancestors of both.
 */
export async function listServiceVisibleFolders(
  identityId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const identity = await loadServiceIdentity(identityId, db);
  if (!identity || (await vaultOrgId(db, vaultId)) !== identity.organizationId) return new Set();
  const shape = await vaultShape(db, vaultId);
  const facts = await loadFacts(db, identity, [
    ...shape.parent.keys(),
    ...shape.docs.map((d) => d.id),
  ]);
  const visible = new Set<string>();
  const addUp = (folderId: string | null) => {
    for (const f of chainOf(shape.parent, folderId)) visible.add(f);
  };
  for (const f of shape.parent.keys()) {
    if (decide(identity, null, chainOf(shape.parent, f), facts) !== "none") addUp(f);
  }
  for (const d of shape.docs) {
    if (decide(identity, d.id, chainOf(shape.parent, d.folderId), facts) !== "none") addUp(d.folderId);
  }
  return visible;
}
