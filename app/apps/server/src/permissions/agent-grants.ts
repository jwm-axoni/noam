import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { ancestorFolderIds, maxPermission, type Permission } from "./resolver.js";

/**
 * Access grants that name an AGENT PARTICIPANT (migration 041:
 * `shares.principal_type = 'agent'`, `principal_id` = participants.id).
 *
 * A grant reaches the agent through every credential bound to it:
 *
 *   - an agent token (`mcp_tokens.participant_id`): the grants are added to the
 *     token's own scope rows (`token-scope.ts`), and the result is still capped
 *     by the MINTER's `effectivePermission` (`mcp-access.ts`), so an Access
 *     grant can never take an agent past the person who minted its token;
 *   - a service identity (`service_identities.participant_id`): the grants are
 *     a per-principal grant in `service-scope.ts decide`, like its scope
 *     folders, then capped by `max_permission` and org locks.
 *
 * Semantics follow `mcp_token_scopes`: a folder grant covers its subtree, a
 * vault grant (resource id = the organization id) covers the whole org, a file
 * grant one doc. Only `view` / `edit` exist (a CHECK refuses anything else).
 * A deactivated participant holds nothing: the deactivation trigger deletes
 * its rows, and every read here also requires a LIVE agent row, so a racing
 * read can never see a grant on a dead agent.
 *
 * No user-keyed check reads these rows: `resolver.ts` and `vault-docs.ts`
 * name `principal_type` 'user' / 'org' / 'group' explicitly.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface AgentGrant {
  resourceType: "folder" | "file" | "vault";
  resourceId: string;
  permission: "view" | "edit";
}

/** Every Access grant of one LIVE agent participant. Empty for anyone else. */
export async function loadAgentGrants(
  participantId: string | null | undefined,
  db: Queryable = defaultPool,
): Promise<AgentGrant[]> {
  if (!participantId) return [];
  const { rows } = await db.query<{
    resource_type: AgentGrant["resourceType"];
    resource_id: string;
    permission: AgentGrant["permission"];
  }>(
    `SELECT s.resource_type, s.resource_id, s.permission
       FROM shares s
       JOIN participants p ON p.id = s.principal_id
        AND p.kind = 'agent' AND p.deactivated_at IS NULL
        AND p.organization_id = s.org_id
      WHERE s.principal_type = 'agent' AND s.principal_id = $1
        AND s.permission IN ('view', 'edit')
      ORDER BY s.resource_type, s.resource_id`,
    [participantId],
  );
  return rows.map((r) => ({
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    permission: r.permission,
  }));
}

/**
 * The widest grant covering `resource` (its own row, any ancestor folder, or
 * the vault), given the grants and the resource's folder chain. `docId` null
 * means a folder resource (or the root, with an empty chain).
 */
export function grantCovering(
  grants: AgentGrant[],
  organizationId: string,
  docId: string | null,
  folderChain: string[],
): Permission {
  let best: Permission = "none";
  for (const g of grants) {
    const hit =
      (g.resourceType === "vault" && g.resourceId === organizationId) ||
      (g.resourceType === "file" && docId !== null && g.resourceId === docId) ||
      (g.resourceType === "folder" && folderChain.includes(g.resourceId));
    if (hit) best = maxPermission(best, g.permission);
  }
  return best;
}

/**
 * The agent's Access grant on one doc, before any credential's own cap.
 * What the "who can access" view and a factory's run-as check report.
 */
export async function agentGrantPermission(
  participantId: string,
  docId: string,
  db: Queryable = defaultPool,
): Promise<Permission> {
  const grants = await loadAgentGrants(participantId, db);
  if (grants.length === 0) return "none";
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
  const loc = rows[0];
  if (!loc) return "none";
  const chain = await ancestorFolderIds(db, loc.folder_id);
  return grantCovering(grants, loc.organization_id, docId, chain);
}
