import type pg from "pg";
import { config } from "../config.js";
import { pool as defaultPool } from "../db/pool.js";
import { listMcpTokens } from "../mcp/tokens.js";
import { personalToolsBlocked } from "./ai-settings.js";

/**
 * "Your settings › Connections": the AI tools a person has connected to ONE
 * workspace, as that person. Two kinds reach `POST /api/mcp` as the person:
 *
 *   - `signin`: an MCP client that signed in through the browser (OAuth, the
 *     Better Auth `mcp` plugin). Claude Code, Codex, Claude Desktop and any
 *     other MCP client that supports sign-in land here. The workspace it acts
 *     in is the one picked on the consent screen (`mcp_oauth_vault`), or the
 *     person's only workspace when no pick was recorded (`resolveOAuthMcpAuth`).
 *   - `token`: a personal `mcp_` token minted before personal tokens were
 *     sunset. It still works until its `expiresAt`.
 *
 * Agent tokens (an agent participant's credential, minted by an owner/admin)
 * are NOT listed: they are company agents, managed under Service identities and
 * the Access panel, and do not act as the person.
 *
 * This module checks no membership: the route does.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface SignInConnection {
  kind: "signin";
  /** The OAuth client id; what a disconnect names. */
  id: string;
  /** The name the client registered with ("Claude Code", "codex-mcp-client"…). */
  name: string;
  connectedAt: string;
  /** When its access was last issued or refreshed: the closest thing to "last used" OAuth records. */
  refreshedAt: string;
  /** When the client must sign in again if it never refreshes. */
  expiresAt: string;
}

export interface TokenConnection {
  kind: "token";
  id: string;
  name: string;
  tokenPrefix: string;
  connectedAt: string;
  lastUsedAt: string | null;
  lastClient: string | null;
  expiresAt: string | null;
}

export type MyConnection = SignInConnection | TokenConnection;

export interface MyConnections {
  /** The address an MCP client is pointed at. */
  mcpUrl: string;
  /** False when the workspace allows only the company's AI (`connections/ai-settings.ts`). */
  ownToolsAllowed: boolean;
  connections: MyConnection[];
}

export function mcpServerUrl(): string {
  return `${config.betterAuthUrl.replace(/\/+$/, "")}/api/mcp`;
}

/**
 * The OAuth clients whose tokens act in `orgId` for `userId`: those bound to
 * it, plus unbound ones while it is the person's only workspace (the same
 * fallback `resolveOAuthMcpAuth` uses). A client is connected while it holds an
 * access token that has not expired, or a refresh token that has not expired
 * and can be used (issued with `offline_access`).
 */
const SIGNIN_SQL = `
  SELECT a."clientId" AS id, a.name,
         min(t."createdAt") AS connected_at,
         max(t."updatedAt") AS refreshed_at,
         max(t."refreshTokenExpiresAt") AS expires_at
    FROM "oauthAccessToken" t
    JOIN "oauthApplication" a ON a."clientId" = t."clientId"
    LEFT JOIN mcp_oauth_vault b ON b.client_id = t."clientId" AND b.user_id = t."userId"
   WHERE t."userId" = $1
     AND (t."accessTokenExpiresAt" > now()
          OR (t."refreshTokenExpiresAt" > now() AND ' ' || t.scopes || ' ' LIKE '% offline\_access %'))
     AND (b.organization_id = $2
          OR (b.organization_id IS NULL
              AND (SELECT array_agg(m."organizationId") FROM member m WHERE m."userId" = $1) = ARRAY[$2::text]))
   GROUP BY a."clientId", a.name
   ORDER BY max(t."updatedAt") DESC`;

const iso = (v: Date | string): string => new Date(v).toISOString();

export async function listMyConnections(userId: string, orgId: string, db: Queryable = defaultPool): Promise<MyConnections> {
  const { rows } = await db.query<{ id: string; name: string; connected_at: Date; refreshed_at: Date; expires_at: Date }>(
    SIGNIN_SQL,
    [userId, orgId],
  );
  const signins: SignInConnection[] = rows.map((r) => ({
    kind: "signin",
    id: r.id,
    name: r.name,
    connectedAt: iso(r.connected_at),
    refreshedAt: iso(r.refreshed_at),
    expiresAt: iso(r.expires_at),
  }));
  const tokens: TokenConnection[] = (await listMcpTokens({ userId, organizationId: orgId }, db))
    .filter((t) => t.kind === "user" && t.userId === userId && !(t.expiresAt && Date.parse(t.expiresAt) <= Date.now()))
    .map((t) => ({
      kind: "token",
      id: t.id,
      name: t.name,
      tokenPrefix: t.tokenPrefix,
      connectedAt: iso(t.createdAt),
      lastUsedAt: t.lastUsedAt ? iso(t.lastUsedAt) : null,
      lastClient: t.lastClient,
      expiresAt: t.expiresAt,
    }));
  const ownToolsAllowed = !(await personalToolsBlocked(orgId, db));
  return { mcpUrl: mcpServerUrl(), ownToolsAllowed, connections: [...signins, ...tokens] };
}

/**
 * Sign a client out of `orgId` for `userId`: its access and refresh tokens,
 * its consent and its workspace pick go, in one transaction, so it has to go
 * through sign-in again (while the person's browser is still signed in to
 * Noam that can be one click, which is why the page says "sign back in"). Only a client that acts in `orgId` (the listing's
 * rule) is touched: disconnecting in one workspace never signs a client out of
 * another. False when there was nothing to disconnect.
 */
export async function disconnectSignIn(userId: string, orgId: string, clientId: string, db: pg.Pool = defaultPool): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Hold the client's workspace pick, so a re-consent into another workspace
    // cannot land between the check and the deletes.
    await client.query(`SELECT 1 FROM mcp_oauth_vault WHERE client_id = $1 AND user_id = $2 FOR UPDATE`, [clientId, userId]);
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM (${SIGNIN_SQL}) s WHERE s.id = $3`,
      [userId, orgId, clientId],
    );
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(`DELETE FROM "oauthAccessToken" WHERE "userId" = $1 AND "clientId" = $2`, [userId, clientId]);
    await client.query(`DELETE FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" = $2`, [userId, clientId]);
    await client.query(`DELETE FROM mcp_oauth_vault WHERE user_id = $1 AND client_id = $2`, [userId, clientId]);
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Revoke one of the person's own personal tokens in `orgId`. False when none matched. */
export async function disconnectToken(userId: string, orgId: string, tokenId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM mcp_tokens WHERE id = $1 AND user_id = $2 AND organization_id = $3 AND kind = 'user'`,
    [tokenId, userId, orgId],
  );
  return (rowCount ?? 0) > 0;
}
