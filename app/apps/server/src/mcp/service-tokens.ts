import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import {
  createAgentParticipant,
  deactivateParticipant,
  DuplicateAgentNameError,
} from "../registry/participants.js";
import type { McpAuth } from "./tokens.js";

/**
 * Service identities and their `svc_…` tokens (migration 033; S3c).
 *
 * A service identity is an org-level AGENT principal: one agent participant
 * row (migration 027) plus a scope (`permissions/service-scope.ts`). Its
 * tokens authenticate at `POST /api/mcp` exactly like an `mcp_` token, and
 * resolve to an {@link McpAuth} of kind `service`. Only sha256(token) is
 * stored; the plaintext is returned once, at mint.
 *
 * Everything is re-read per request: a revoked token or identity, a
 * deactivated participant, or a narrowed scope is seen by the next call.
 */

type Queryable = Pick<pg.Pool, "query">;

const PREFIX = "svc_";
const DISPLAY_LEN = PREFIX.length + 6;
/** Longest model / tool name we accept (mirrors the column CHECKs). */
const NAME_MAX = 200;

export class ServiceIdentityError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(code);
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface ServiceIdentityRow {
  id: string;
  organizationId: string;
  participantId: string;
  name: string;
  maxPermission: "view" | "edit";
  groupId: string | null;
  folderIds: string[];
  createdAt: string;
  revokedAt: string | null;
}

export interface ServiceTokenRow {
  id: string;
  identityId: string;
  name: string;
  tokenPrefix: string;
  model: string;
  tool: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
  revokedAt: string | null;
}

/** Validate the scope fields against the org: a live group, folders of this org. */
async function validateScope(
  db: Queryable,
  organizationId: string,
  input: { maxPermission?: unknown; groupId?: unknown; folderIds?: unknown },
  partial: boolean,
): Promise<{ maxPermission?: "view" | "edit"; groupId?: string | null; folderIds?: string[] }> {
  const out: { maxPermission?: "view" | "edit"; groupId?: string | null; folderIds?: string[] } = {};
  if (input.maxPermission !== undefined || !partial) {
    if (input.maxPermission !== "view" && input.maxPermission !== "edit") {
      throw new ServiceIdentityError("invalid_max_permission");
    }
    out.maxPermission = input.maxPermission;
  }
  if (input.groupId !== undefined) {
    if (input.groupId !== null && typeof input.groupId !== "string") {
      throw new ServiceIdentityError("invalid_group");
    }
    if (typeof input.groupId === "string") {
      const { rows } = await db.query(
        "SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
        [input.groupId, organizationId],
      );
      if (!rows[0]) throw new ServiceIdentityError("unknown_group", 404);
    }
    out.groupId = input.groupId as string | null;
  }
  if (input.folderIds !== undefined) {
    if (
      !Array.isArray(input.folderIds) ||
      input.folderIds.length > 64 ||
      !input.folderIds.every((f) => typeof f === "string" && f.length > 0)
    ) {
      throw new ServiceIdentityError("invalid_folders");
    }
    const ids = [...new Set(input.folderIds as string[])];
    if (ids.length > 0) {
      const { rows } = await db.query<{ id: string }>(
        `SELECT f.id FROM folders f JOIN vaults v ON v.id = f.vault_id
          WHERE f.id = ANY($1::text[]) AND v.organization_id = $2`,
        [ids, organizationId],
      );
      if (rows.length !== ids.length) throw new ServiceIdentityError("folder_outside_org", 404);
      // A personal space (or anything inside one) is never a scope. The
      // resolver refuses its contents anyway (`service-scope.ts decide`), which
      // also covers an ancestor scope; this says so up front.
      const { rows: personal } = await db.query(
        `WITH RECURSIVE up AS (
            SELECT id, parent_id FROM folders WHERE id = ANY($1::text[])
            UNION ALL
            SELECT f.id, f.parent_id FROM folders f JOIN up u ON f.id = u.parent_id
         )
         SELECT 1 FROM up JOIN personal_spaces p ON p.folder_id = up.id LIMIT 1`,
        [ids],
      );
      if (personal[0]) throw new ServiceIdentityError("personal_space_folder", 400);
    }
    out.folderIds = ids;
  }
  // An identity with no group and no folders is allowed: it reaches nothing,
  // like an agent token with no scopes, until a scope is set.
  return out;
}

async function inTransaction<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function findServiceIdentity(
  organizationId: string,
  id: string,
  db: Queryable = defaultPool,
): Promise<ServiceIdentityRow | null> {
  const { rows } = await db.query<{
    id: string;
    org_id: string;
    participant_id: string;
    name: string;
    max_permission: "view" | "edit";
    group_id: string | null;
    created_at: Date;
    revoked_at: Date | null;
  }>(
    `SELECT id, org_id, participant_id, name, max_permission, group_id, created_at, revoked_at
       FROM service_identities WHERE id = $1 AND org_id = $2`,
    [id, organizationId],
  );
  const r = rows[0];
  if (!r) return null;
  const { rows: f } = await db.query<{ folder_id: string }>(
    "SELECT folder_id FROM service_identity_folders WHERE identity_id = $1 ORDER BY folder_id",
    [id],
  );
  return {
    id: r.id,
    organizationId: r.org_id,
    participantId: r.participant_id,
    name: r.name,
    maxPermission: r.max_permission,
    groupId: r.group_id,
    folderIds: f.map((x) => x.folder_id),
    createdAt: new Date(r.created_at).toISOString(),
    revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
  };
}

export async function listServiceIdentities(
  organizationId: string,
  db: Queryable = defaultPool,
): Promise<ServiceIdentityRow[]> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM service_identities WHERE org_id = $1 ORDER BY created_at",
    [organizationId],
  );
  const out: ServiceIdentityRow[] = [];
  for (const r of rows) {
    const row = await findServiceIdentity(organizationId, r.id, db);
    if (row) out.push(row);
  }
  return out;
}

/**
 * Create an identity: a new agent participant (harness `custom`) plus the
 * scope, in one transaction. The participant name must be free among the
 * org's live agents (409 `duplicate_agent_name`).
 */
export async function createServiceIdentity(
  input: {
    organizationId: string;
    createdBy: string;
    name: unknown;
    maxPermission: unknown;
    groupId?: unknown;
    folderIds?: unknown;
  },
  pool: pg.Pool = defaultPool,
): Promise<ServiceIdentityRow> {
  if (typeof input.name !== "string" || !input.name.trim() || input.name.length > NAME_MAX) {
    throw new ServiceIdentityError("invalid_name");
  }
  const name = input.name.trim();
  const scope = await validateScope(pool, input.organizationId, input, false);
  const id = randomUUID();
  try {
    await inTransaction(pool, async (client) => {
      const participant = await createAgentParticipant(
        { organizationId: input.organizationId, displayName: name, harness: "custom", createdBy: input.createdBy },
        client,
      );
      await client.query(
        `INSERT INTO service_identities (id, org_id, participant_id, name, max_permission, group_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, input.organizationId, participant.id, name, scope.maxPermission, scope.groupId ?? null, input.createdBy],
      );
      for (const f of scope.folderIds ?? []) {
        await client.query(
          "INSERT INTO service_identity_folders (identity_id, folder_id) VALUES ($1, $2)",
          [id, f],
        );
      }
    });
  } catch (err) {
    if (err instanceof DuplicateAgentNameError) throw new ServiceIdentityError("duplicate_agent_name", 409);
    throw err;
  }
  return (await findServiceIdentity(input.organizationId, id, pool))!;
}

/**
 * Change an identity's scope. Applies at once: the next MCP call re-reads it.
 * `folderIds`, when given, REPLACES the folder list.
 */
export async function updateServiceIdentity(
  organizationId: string,
  id: string,
  input: { maxPermission?: unknown; groupId?: unknown; folderIds?: unknown },
  pool: pg.Pool = defaultPool,
): Promise<ServiceIdentityRow> {
  const current = await findServiceIdentity(organizationId, id, pool);
  if (!current || current.revokedAt) throw new ServiceIdentityError("not_found", 404);
  const scope = await validateScope(pool, organizationId, input, true);
  await inTransaction(pool, async (client) => {
    if (scope.maxPermission) {
      await client.query("UPDATE service_identities SET max_permission = $2 WHERE id = $1", [
        id,
        scope.maxPermission,
      ]);
    }
    if (scope.groupId !== undefined) {
      await client.query("UPDATE service_identities SET group_id = $2 WHERE id = $1", [id, scope.groupId]);
    }
    if (scope.folderIds) {
      await client.query("DELETE FROM service_identity_folders WHERE identity_id = $1", [id]);
      for (const f of scope.folderIds) {
        await client.query(
          "INSERT INTO service_identity_folders (identity_id, folder_id) VALUES ($1, $2)",
          [id, f],
        );
      }
    }
  });
  return (await findServiceIdentity(organizationId, id, pool))!;
}

/** Revoke an identity: it, every token of it, and its participant row stop at once. */
export async function revokeServiceIdentity(
  organizationId: string,
  id: string,
  pool: pg.Pool = defaultPool,
): Promise<ServiceIdentityRow | null> {
  const current = await findServiceIdentity(organizationId, id, pool);
  if (!current) return null;
  await inTransaction(pool, async (client) => {
    await client.query(
      "UPDATE service_identities SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1",
      [id],
    );
    await client.query(
      "UPDATE service_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE identity_id = $1",
      [id],
    );
    await deactivateParticipant(organizationId, current.participantId, client);
  });
  return findServiceIdentity(organizationId, id, pool);
}

function tokenRow(r: {
  id: string;
  identity_id: string;
  name: string;
  token_prefix: string;
  model: string;
  tool: string | null;
  created_at: Date;
  last_used_at: Date | null;
  use_count: number;
  revoked_at: Date | null;
}): ServiceTokenRow {
  return {
    id: r.id,
    identityId: r.identity_id,
    name: r.name,
    tokenPrefix: r.token_prefix,
    model: r.model,
    tool: r.tool,
    createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    useCount: Number(r.use_count ?? 0),
    revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
  };
}

const TOKEN_COLUMNS = `id, identity_id, name, token_prefix, model, tool, created_at, last_used_at, use_count, revoked_at`;

/**
 * Mint a token for a live identity. `model` is required: it is the egress
 * destination of everything this token reads (`egress/policy.ts`). Returns
 * the PLAINTEXT once.
 */
export async function mintServiceToken(
  input: {
    organizationId: string;
    identityId: string;
    createdBy: string;
    model: unknown;
    tool?: unknown;
    name?: unknown;
  },
  db: Queryable = defaultPool,
): Promise<{ token: string; row: ServiceTokenRow }> {
  const identity = await findServiceIdentity(input.organizationId, input.identityId, db);
  if (!identity || identity.revokedAt) throw new ServiceIdentityError("not_found", 404);
  if (typeof input.model !== "string" || !input.model.trim() || input.model.length > NAME_MAX) {
    throw new ServiceIdentityError("model_required");
  }
  if (
    input.tool !== undefined &&
    input.tool !== null &&
    (typeof input.tool !== "string" || !input.tool.trim() || input.tool.length > NAME_MAX)
  ) {
    throw new ServiceIdentityError("invalid_tool");
  }
  const token = PREFIX + randomBytes(24).toString("base64url");
  const id = randomUUID();
  const name =
    typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, NAME_MAX) : identity.name;
  const { rows } = await db.query(
    `INSERT INTO service_tokens
       (id, identity_id, org_id, name, token_hash, token_prefix, model, tool, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${TOKEN_COLUMNS}`,
    [
      id,
      identity.id,
      input.organizationId,
      name,
      hashToken(token),
      token.slice(0, DISPLAY_LEN) + "…",
      input.model.trim(),
      typeof input.tool === "string" ? input.tool.trim() : null,
      input.createdBy,
    ],
  );
  return { token, row: tokenRow(rows[0]) };
}

export async function listServiceTokens(
  organizationId: string,
  identityId: string,
  db: Queryable = defaultPool,
): Promise<ServiceTokenRow[]> {
  const { rows } = await db.query(
    `SELECT ${TOKEN_COLUMNS} FROM service_tokens
      WHERE org_id = $1 AND identity_id = $2 ORDER BY created_at`,
    [organizationId, identityId],
  );
  return rows.map(tokenRow);
}

export async function revokeServiceToken(
  organizationId: string,
  identityId: string,
  tokenId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE service_tokens SET revoked_at = COALESCE(revoked_at, now())
      WHERE id = $1 AND identity_id = $2 AND org_id = $3`,
    [tokenId, identityId, organizationId],
  );
  return (rowCount ?? 0) > 0;
}

export function isServiceToken(token: string | null | undefined): boolean {
  return !!token && token.startsWith(PREFIX);
}

/**
 * Resolve a presented `svc_` token. Null when unknown, revoked, its identity
 * revoked, or its participant deactivated. Stamps `last_used_at` best-effort.
 */
export async function verifyServiceToken(
  token: string,
  db: Queryable = defaultPool,
): Promise<McpAuth | null> {
  if (!isServiceToken(token)) return null;
  const { rows } = await db.query<{
    id: string;
    identity_id: string;
    org_id: string;
    model: string;
    tool: string | null;
    participant_id: string;
  }>(
    `SELECT t.id, t.identity_id, t.org_id, t.model, t.tool, si.participant_id
       FROM service_tokens t
       JOIN service_identities si ON si.id = t.identity_id AND si.revoked_at IS NULL
       JOIN participants p ON p.id = si.participant_id AND p.deactivated_at IS NULL
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL`,
    [hashToken(token)],
  );
  const r = rows[0];
  if (!r) return null;
  db.query("UPDATE service_tokens SET last_used_at = now() WHERE id = $1", [r.id]).catch(() => {});
  return serviceAuth(r);
}

function serviceAuth(r: {
  id: string;
  identity_id: string;
  org_id: string;
  model: string;
  tool: string | null;
  participant_id: string;
}): McpAuth {
  return {
    userId: `svc:${r.identity_id}`,
    organizationId: r.org_id,
    tokenId: r.id,
    kind: "service",
    participantId: r.participant_id,
    serviceIdentityId: r.identity_id,
    model: r.model,
    tool: r.tool,
  };
}

/** Is this service token still live right now? (re-checked between batched calls). */
export async function isServiceTokenLive(tokenId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM service_tokens t
       JOIN service_identities si ON si.id = t.identity_id AND si.revoked_at IS NULL
       JOIN participants p ON p.id = si.participant_id AND p.deactivated_at IS NULL
      WHERE t.id = $1 AND t.revoked_at IS NULL`,
    [tokenId],
  );
  return rows.length > 0;
}

export function bumpServiceTokenUsage(tokenId: string, count: number, db: Queryable = defaultPool): void {
  if (count <= 0) return;
  db.query("UPDATE service_tokens SET use_count = use_count + $2 WHERE id = $1", [tokenId, count]).catch(
    () => {},
  );
}
