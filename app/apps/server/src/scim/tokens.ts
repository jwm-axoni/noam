import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

/**
 * SCIM bearer tokens (migration 030 `scim_tokens`). One org per token; the
 * token IS the IdP's credential for `/scim/v2`. Stored exactly like
 * `mcp_tokens`: sha256 of the plaintext plus a short display prefix, the
 * plaintext shown once at mint. Revoke = delete the row, which the next
 * request's lookup sees.
 */

type Queryable = Pick<pg.Pool, "query">;

const PREFIX = "scim_";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface ScimTokenRow {
  id: string;
  name: string;
  tokenPrefix: string;
  createdBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function mintScimToken(
  orgId: string,
  createdBy: string,
  name: string,
  db: Queryable = defaultPool,
): Promise<{ id: string; token: string; tokenPrefix: string }> {
  const token = PREFIX + randomBytes(32).toString("base64url");
  const id = randomUUID();
  const tokenPrefix = token.slice(0, 12);
  await db.query(
    `INSERT INTO scim_tokens (id, org_id, name, token_hash, token_prefix, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, orgId, name, hashToken(token), tokenPrefix, createdBy],
  );
  return { id, token, tokenPrefix };
}

export async function listScimTokens(orgId: string, db: Queryable = defaultPool): Promise<ScimTokenRow[]> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    token_prefix: string;
    created_by: string | null;
    created_at: Date;
    last_used_at: Date | null;
  }>(
    `SELECT id, name, token_prefix, created_by, created_at, last_used_at
       FROM scim_tokens WHERE org_id = $1 ORDER BY created_at`,
    [orgId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    tokenPrefix: r.token_prefix,
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

export async function revokeScimToken(orgId: string, id: string, db: Queryable = defaultPool): Promise<boolean> {
  const res = await db.query("DELETE FROM scim_tokens WHERE id = $1 AND org_id = $2", [id, orgId]);
  return (res.rowCount ?? 0) > 0;
}

/** The org a presented token provisions, or null. Re-read on every request. */
export async function verifyScimToken(token: string, db: Queryable = defaultPool): Promise<string | null> {
  if (!token.startsWith(PREFIX)) return null;
  const { rows } = await db.query<{ id: string; org_id: string }>(
    "SELECT id, org_id FROM scim_tokens WHERE token_hash = $1",
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  db.query("UPDATE scim_tokens SET last_used_at = now() WHERE id = $1", [row.id]).catch(() => {});
  return row.org_id;
}
