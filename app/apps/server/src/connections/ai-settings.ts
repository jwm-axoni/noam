import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type pg from "pg";
import { askProviderFromEnv, createAnthropicAskProvider, DEFAULT_ASK_MODEL, type AskProvider } from "../ask/provider.js";
import { config } from "../config.js";
import { pool as defaultPool } from "../db/pool.js";

/**
 * Workspace AI settings (migration 055), set on the admin Connections page:
 *
 *   - whose AI people may use (picked option A, one company-wide choice):
 *     `allowed` = the Ask and people's own MCP tools; `company_only` = the
 *     Ask only. Enforced at `POST /api/mcp` (`personalToolsBlocked`): a
 *     person's own credential (`kind: "user"`, an OAuth sign-in or a personal
 *     token) is refused. Agent and service tokens are company agents and are
 *     not touched. Switching to `company_only` also signs every person's tools
 *     out of the workspace in the same transaction, so nothing lingers.
 *   - the Anthropic API key the Ask uses, encrypted at rest. The server's
 *     `ASK_ANTHROPIC_API_KEY` always wins; a stored key is used only when it
 *     is unset. The key is never returned: only where it comes from and its
 *     last four characters.
 *
 * This module checks no role: the routes and MCP tools do.
 */

type Queryable = Pick<pg.Pool, "query">;

export type PersonalTools = "allowed" | "company_only";

export interface AiSettingsView {
  personalTools: PersonalTools;
  /** `unreadable`: a stored key the server can no longer decrypt (its secret was rotated); the Ask is off. */
  anthropicKey: { source: "server" | "workspace" | null; last4: string | null; unreadable: boolean };
  /** The model the Ask runs on (ASK_MODEL, else the default). */
  model: string;
  updatedAt: string | null;
}

export class AiSettingsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function keyMaterial(): Buffer {
  const material = process.env.SOURCES_SECRET_KEY || config.jwtSecret;
  return Buffer.from(hkdfSync("sha256", material, "noam-ai-settings", "anthropic-key-v1", 32));
}

// The workspace id is the GCM additional data, so a ciphertext copied into another workspace's row does not decrypt.
function encrypt(plain: string, orgId: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyMaterial(), iv);
  c.setAAD(Buffer.from(orgId, "utf8"));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}`;
}

function decrypt(stored: string, orgId: string): string | null {
  try {
    if (!stored.startsWith("v1:")) return null;
    const raw = Buffer.from(stored.slice(3), "base64");
    const d = createDecipheriv("aes-256-gcm", keyMaterial(), raw.subarray(0, 12));
    d.setAAD(Buffer.from(orgId, "utf8"));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    // The secret key was rotated: the stored key is unreadable and the Ask is off until it is entered again.
    return null;
  }
}

const serverKeySet = (env: NodeJS.ProcessEnv = process.env) => Boolean(env.ASK_ANTHROPIC_API_KEY?.trim());
const askModel = (env: NodeJS.ProcessEnv = process.env) => env.ASK_MODEL?.trim() || DEFAULT_ASK_MODEL;

interface Row {
  personal_tools: PersonalTools;
  anthropic_key_enc: string | null;
  anthropic_key_last4: string | null;
  updated_at: Date;
}

async function row(orgId: string, db: Queryable): Promise<Row | null> {
  const { rows } = await db.query<Row>(
    `SELECT personal_tools, anthropic_key_enc, anthropic_key_last4, updated_at FROM org_ai_settings WHERE org_id = $1`,
    [orgId],
  );
  return rows[0] ?? null;
}

export async function readAiSettings(orgId: string, db: Queryable = defaultPool): Promise<AiSettingsView> {
  const r = await row(orgId, db);
  const source = serverKeySet() ? "server" : r?.anthropic_key_enc ? "workspace" : null;
  return {
    personalTools: r?.personal_tools ?? "allowed",
    anthropicKey: {
      source,
      last4: source === "workspace" ? (r?.anthropic_key_last4 ?? null) : null,
      unreadable: source === "workspace" && r?.anthropic_key_enc ? decrypt(r.anthropic_key_enc, orgId) === null : false,
    },
    model: askModel(),
    updatedAt: r ? r.updated_at.toISOString() : null,
  };
}

/** True when this workspace allows only the company's AI. */
export async function personalToolsBlocked(orgId: string, db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query<{ blocked: boolean }>(
    `SELECT personal_tools = 'company_only' AS blocked FROM org_ai_settings WHERE org_id = $1`,
    [orgId],
  );
  return rows[0]?.blocked ?? false;
}

/**
 * Every (person, OAuth client) acting in `orgId`: a member's client bound to
 * it, or unbound while it is that member's only workspace (the
 * `resolveOAuthMcpAuth` fallback). `live` keeps only clients that can still act.
 */
const ACTING_CLIENTS = (live: boolean) => `
  SELECT DISTINCT t."userId" AS user_id, t."clientId" AS client_id
    FROM "oauthAccessToken" t
    JOIN member m ON m."userId" = t."userId" AND m."organizationId" = $1
    LEFT JOIN mcp_oauth_vault b ON b.client_id = t."clientId" AND b.user_id = t."userId"
   WHERE (b.organization_id = $1
          OR (b.organization_id IS NULL AND (SELECT count(*) FROM member m2 WHERE m2."userId" = t."userId") = 1))
     ${
       live
         ? `AND (t."accessTokenExpiresAt" > now()
                 OR (t."refreshTokenExpiresAt" > now() AND ' ' || t.scopes || ' ' LIKE '% offline\\_access %'))`
         : ""
     }`;

const PERSONAL_TOKENS = `FROM mcp_tokens WHERE organization_id = $1 AND kind = 'user'`;

/** What switching to `company_only` would sign out: live tools and the people they belong to. */
export async function signOutPreview(orgId: string, db: Queryable = defaultPool): Promise<{ tools: number; people: number }> {
  const { rows } = await db.query<{ tools: number; people: number }>(
    `WITH c AS (${ACTING_CLIENTS(true)}),
          t AS (SELECT id, user_id ${PERSONAL_TOKENS} AND (expires_at IS NULL OR expires_at > now()))
     SELECT (SELECT count(*) FROM c)::int + (SELECT count(*) FROM t)::int AS tools,
            (SELECT count(*) FROM (SELECT user_id FROM c UNION SELECT user_id FROM t) p)::int AS people`,
    [orgId],
  );
  return rows[0] ?? { tools: 0, people: 0 };
}

/**
 * Set whose AI people may use. Switching to `company_only` signs every
 * person's own tools out of this workspace in the same transaction (their
 * OAuth tokens, consent and workspace pick for this workspace, and their
 * personal tokens here); a client acting in another workspace is untouched.
 * Answers how many it signed out.
 */
export async function setPersonalTools(
  orgId: string,
  value: PersonalTools,
  by: string,
  db: pg.Pool = defaultPool,
): Promise<{ signedOut: { tools: number; people: number } }> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('org_ai_settings:' || $1))`, [orgId]);
    let signedOut = { tools: 0, people: 0 };
    if (value === "company_only") {
      signedOut = await signOutPreview(orgId, client);
      const { rows } = await client.query<{ user_id: string; client_id: string }>(ACTING_CLIENTS(false), [orgId]);
      for (const r of rows) {
        // Hold the client's workspace pick and check it still acts here, so a
        // re-consent into another workspace landing meanwhile is left alone
        // (as `disconnectSignIn` does).
        await client.query(`SELECT 1 FROM mcp_oauth_vault WHERE client_id = $1 AND user_id = $2 FOR UPDATE`, [r.client_id, r.user_id]);
        const still = await client.query(`SELECT 1 FROM (${ACTING_CLIENTS(false)}) a WHERE a.user_id = $2 AND a.client_id = $3`, [
          orgId,
          r.user_id,
          r.client_id,
        ]);
        if (still.rowCount === 0) continue;
        await client.query(`DELETE FROM "oauthAccessToken" WHERE "userId" = $1 AND "clientId" = $2`, [r.user_id, r.client_id]);
        await client.query(`DELETE FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" = $2`, [r.user_id, r.client_id]);
        await client.query(`DELETE FROM mcp_oauth_vault WHERE user_id = $1 AND client_id = $2`, [r.user_id, r.client_id]);
      }
      await client.query(`DELETE ${PERSONAL_TOKENS}`, [orgId]);
    }
    await client.query(
      `INSERT INTO org_ai_settings (org_id, personal_tools, updated_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id) DO UPDATE SET personal_tools = EXCLUDED.personal_tools, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [orgId, value, by],
    );
    await client.query("COMMIT");
    return { signedOut };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** A key as typed: one line, no spaces, 20 to 400 characters. */
export function parseAnthropicKey(input: unknown): string {
  if (typeof input !== "string") throw new AiSettingsError("invalid_key", "Paste the API key");
  const key = input.trim();
  if (key.length < 20 || key.length > 400 || /\s/.test(key)) {
    throw new AiSettingsError("invalid_key", "That doesn't look like an API key");
  }
  return key;
}

/** Store (or, with null, remove) the workspace's Anthropic key. */
export async function setAnthropicKey(orgId: string, key: string | null, by: string, db: Queryable = defaultPool): Promise<void> {
  await db.query(
    `INSERT INTO org_ai_settings (org_id, anthropic_key_enc, anthropic_key_last4, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET anthropic_key_enc = EXCLUDED.anthropic_key_enc,
       anthropic_key_last4 = EXCLUDED.anthropic_key_last4, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [orgId, key === null ? null : encrypt(key, orgId), key === null ? null : key.slice(-4), by],
  );
  providerCache.delete(orgId);
}

const providerCache = new Map<string, { fingerprint: string; provider: AskProvider }>();

/**
 * The Ask provider for one workspace: the server's (ASK_ANTHROPIC_API_KEY)
 * when it is set, else one built from the workspace's stored key, else null
 * (Ask off, 503). Built providers are cached per workspace and key.
 */
let envProvider: { key: string; provider: AskProvider | null } | null = null;

export async function askProviderForOrg(orgId: string, db: Queryable = defaultPool): Promise<AskProvider | null> {
  const envKey = `${process.env.ASK_ANTHROPIC_API_KEY ?? ""}\u0000${askModel()}`;
  if (!envProvider || envProvider.key !== envKey) envProvider = { key: envKey, provider: askProviderFromEnv() };
  if (envProvider.provider) return envProvider.provider;
  const r = await row(orgId, db);
  if (!r?.anthropic_key_enc) return null;
  const fingerprint = createHash("sha256").update(r.anthropic_key_enc).digest("hex");
  const hit = providerCache.get(orgId);
  if (hit && hit.fingerprint === fingerprint) return hit.provider;
  const apiKey = decrypt(r.anthropic_key_enc, orgId);
  if (!apiKey) return null;
  const provider = createAnthropicAskProvider({ apiKey, model: askModel() });
  providerCache.set(orgId, { fingerprint, provider });
  return provider;
}
