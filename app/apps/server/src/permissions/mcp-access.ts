import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import type { McpAuth } from "../mcp/tokens.js";
import { effectivePermission, publishedReadPermission, type Permission } from "./resolver.js";
import { knowledgeBaseOfDoc } from "../knowledge/base.js";
import { listPublishedReadableDocsInVault, listReadableDocsInVault, listVisibleFolders } from "./vault-docs.js";
import {
  listScopedDocsInVault,
  listScopedFoldersInVault,
  minPermission,
  scopeFolderPermission,
  scopePermission,
} from "./token-scope.js";
import {
  listServiceReadableDocsInVault,
  listServiceVisibleFolders,
  serviceFolderPermission,
  servicePermission,
} from "./service-scope.js";

/**
 * What an MCP caller may do, in one place (ADR 0003 item 2).
 *
 * For a `user` token or an OAuth session this is exactly `effectivePermission`
 * / `listReadableDocsInVault` for that user — nothing changes for them. For an
 * `agent` token every answer is
 *
 *     min(effectivePermission(minter, doc), scope(token, doc))
 *
 * so the token can never exceed what its minter could do, and can be narrower.
 *
 * A `service` token (`svc_…`, S3c) has no minter in the loop: every answer for
 * it comes from `service-scope.ts` (its group's grants and scope folders,
 * capped at its `max_permission`), never from any user's grants.
 * The minter's grant is re-resolved on every call (a demoted or removed minter
 * takes their agents' reach with them), and a token with no scope rows gets
 * `none` on everything, which is what leaves it `list_vaults` and nothing else.
 */

type Queryable = Pick<pg.Pool, "query">;

/**
 * A SERVICE-IDENTITY token (`svc_…`) has no user behind it: every answer below
 * comes from `service-scope.ts` instead, never from a user's grants.
 */
function serviceIdentityId(auth: McpAuth): string | null {
  return auth.kind === "service" && auth.serviceIdentityId ? auth.serviceIdentityId : null;
}

function agentTokenId(auth: McpAuth): string | null {
  return auth.kind === "agent" && auth.tokenId ? auth.tokenId : null;
}

/** The caller's permission on one doc: the user's grant, capped by the token's scope. */
export async function mcpDocPermission(
  auth: McpAuth,
  docId: string,
  db: Queryable = defaultPool,
): Promise<Permission> {
  const svc = serviceIdentityId(auth);
  if (svc) {
    const p = await servicePermission(svc, docId, db);
    return p !== "none" && (await knowledgeBaseOfDoc(docId, db)) ? "none" : p;
  }
  const base = await effectivePermission(auth.userId, docId, db);
  const tokenId = agentTokenId(auth);
  if (!tokenId || base === "none") return base;
  // An agent token never gets a knowledge base page's live draft, whoever
  // minted it: agents read the published text (`read_approved_note`).
  if (await knowledgeBaseOfDoc(docId, db)) return "none";
  return minPermission(base, await scopePermission(tokenId, docId, db));
}

/**
 * The gate on a knowledge base page's PUBLISHED text for an MCP caller: the
 * same answer as `mcpDocPermission` without the knowledge base cap (and
 * without the agent/service knowledge base refusal). Only
 * `read_approved_note` uses it, and only to serve approved text.
 */
export async function mcpPublishedPermission(
  auth: McpAuth,
  docId: string,
  db: Queryable = defaultPool,
): Promise<Permission> {
  const svc = serviceIdentityId(auth);
  if (svc) return servicePermission(svc, docId, db);
  const base = await publishedReadPermission(auth.userId, docId, db);
  const tokenId = agentTokenId(auth);
  if (!tokenId || base === "none") return base;
  return minPermission(base, await scopePermission(tokenId, docId, db));
}

/**
 * The set form of `mcpPublishedPermission`: the docs whose PUBLISHED text the
 * caller may read (the readable set without the knowledge base cap). Only for
 * serving approved text.
 */
export async function mcpPublishedReadableDocsInVault(
  auth: McpAuth,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const svc = serviceIdentityId(auth);
  if (svc) return listServiceReadableDocsInVault(svc, vaultId, db);
  const base = await listPublishedReadableDocsInVault(auth.userId, vaultId, db);
  const tokenId = agentTokenId(auth);
  if (!tokenId) return base;
  const scoped = await listScopedDocsInVault(tokenId, vaultId, db);
  if (scoped === "all") return base;
  return new Set([...base].filter((id) => scoped.has(id)));
}

/** Knowledge base notes of one vault (any kind), for capping agent/service sets. */
async function knowledgeBaseDocsInVault(vaultId: string, db: Queryable): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
        SELECT folder_id AS id FROM knowledge_bases WHERE vault_id = $1
        UNION ALL
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
     )
     SELECT n.id FROM notes n WHERE n.vault_id = $1 AND n.folder_id IN (SELECT id FROM subtree)`,
    [vaultId],
  );
  return new Set(rows.map((r) => r.id));
}

function without(a: Set<string>, b: Set<string>): Set<string> {
  if (b.size === 0) return a;
  return new Set([...a].filter((id) => !b.has(id)));
}

/**
 * The docs in one collection the caller may READ: the user's readable set,
 * intersected with the token's scoped set for an agent.
 */
export async function mcpReadableDocsInVault(
  auth: McpAuth,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const svc = serviceIdentityId(auth);
  if (svc) {
    return without(await listServiceReadableDocsInVault(svc, vaultId, db), await knowledgeBaseDocsInVault(vaultId, db));
  }
  const base = await listReadableDocsInVault(auth.userId, vaultId, db);
  const tokenId = agentTokenId(auth);
  if (!tokenId) return base;
  const kbDocs = await knowledgeBaseDocsInVault(vaultId, db);
  const scoped = await listScopedDocsInVault(tokenId, vaultId, db);
  if (scoped === "all") return without(base, kbDocs);
  return new Set([...base].filter((id) => scoped.has(id) && !kbDocs.has(id)));
}

/**
 * Is the caller's reach the minter's whole readable set? True for user tokens
 * and sessions, and for an agent token with a vault-wide scope row (any
 * permission: the readable set is the same). False for an agent scoped to
 * folders or notes, which is what keeps derived metadata (MCP `list_blocks`
 * blob references) from leaking past its scope.
 */
export async function mcpScopeIsVaultWide(
  auth: McpAuth,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  // A service identity never gets blob metadata: same reasoning as a
  // folder-scoped agent token (it could write the reference itself).
  if (serviceIdentityId(auth)) return false;
  const tokenId = agentTokenId(auth);
  if (!tokenId) return true;
  return (await listScopedDocsInVault(tokenId, vaultId, db)) === "all";
}

/**
 * The scope cap on a FOLDER (create/delete/move inside it; `null` = the vault
 * root). `edit` for non-agent callers, i.e. no cap: the caller's own folder
 * gate (`canEditFolder` / `vaultRootWritable`) is the whole answer for them.
 */
export async function mcpFolderScope(
  auth: McpAuth,
  folderId: string | null,
  db: Queryable = defaultPool,
): Promise<Permission> {
  const svc = serviceIdentityId(auth);
  if (svc) return serviceFolderPermission(svc, auth.organizationId, folderId, db);
  const tokenId = agentTokenId(auth);
  if (!tokenId) return "edit";
  return scopeFolderPermission(tokenId, auth.organizationId, folderId, db);
}

/**
 * Which folders of one collection the caller may LIST: the user's visible
 * folders (`listVisibleFolders`, the same private-by-default set the desktop
 * tree gets), intersected with the token's scoped subtrees for an agent. The
 * scope alone would let a vault- or folder-scoped token enumerate names and
 * hierarchy its minter cannot see.
 */
export async function mcpVisibleFolders(
  auth: McpAuth,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  const svc = serviceIdentityId(auth);
  if (svc) return listServiceVisibleFolders(svc, vaultId, db);
  const base = new Set((await listVisibleFolders(auth.userId, vaultId, db)).map((f) => f.id));
  const tokenId = agentTokenId(auth);
  if (!tokenId) return base;
  const scoped = await listScopedFoldersInVault(tokenId, vaultId, db);
  if (scoped === "all") return base;
  return new Set([...base].filter((id) => scoped.has(id)));
}
