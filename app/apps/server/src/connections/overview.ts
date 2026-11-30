import type pg from "pg";
import { googleEnabled, oidcConfig } from "../auth/auth.js";
import { config } from "../config.js";
import { pool as defaultPool } from "../db/pool.js";
import { emailEnabled } from "../email/mailer.js";
import { listServiceIdentities } from "../mcp/service-tokens.js";
import { listScimTokens } from "../scim/tokens.js";
import { readAiSettings, signOutPreview, type AiSettingsView } from "./ai-settings.js";

/**
 * The admin Connections page in one read (owner/admin; the routes check the
 * role). Everything here is status and copy-ready values; no secret is ever
 * part of it. Sign-in methods (Google, the company's SSO) are set on the
 * server with environment variables, read once at startup, so the page shows
 * whether each is on and the exact addresses an identity provider asks for.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface ConnectionsOverview {
  ai: AiSettingsView & {
    /** What switching to "company AI only" would sign out right now. */
    signOutPreview: { tools: number; people: number };
  };
  signIn: {
    emailPassword: true;
    passwordReset: boolean;
    google: { on: boolean; redirectUrl: string };
    sso: {
      on: boolean;
      name: string | null;
      issuer: string | null;
      redirectUrl: string;
      initiateUrl: string;
      /** Where a test sign-in starts (opens the provider in a browser). */
      startUrl: string;
    };
  };
  directory: { scimUrl: string; tokens: number; lastUsedAt: string | null };
  agents: { serviceIdentities: number };
}

function base(): string {
  return config.betterAuthUrl.replace(/\/+$/, "");
}

export async function connectionsOverview(orgId: string, db: Queryable = defaultPool): Promise<ConnectionsOverview> {
  const [ai, preview, tokens, identities] = await Promise.all([
    readAiSettings(orgId, db),
    signOutPreview(orgId, db),
    listScimTokens(orgId, db),
    listServiceIdentities(orgId, db),
  ]);
  const lastUsed = tokens
    .map((t) => t.lastUsedAt)
    .filter((t): t is string => Boolean(t))
    .sort()
    .at(-1);
  return {
    ai: { ...ai, signOutPreview: preview },
    signIn: {
      emailPassword: true,
      passwordReset: emailEnabled(),
      google: { on: googleEnabled, redirectUrl: `${base()}/api/auth/callback/google` },
      sso: {
        on: Boolean(oidcConfig),
        name: oidcConfig?.displayName ?? null,
        issuer: oidcConfig?.issuer ?? null,
        redirectUrl: `${base()}/api/auth/sso/oidc/callback`,
        initiateUrl: `${base()}/api/auth/sso/oidc/initiate`,
        startUrl: `${base()}/api/auth/sso/oidc/start`,
      },
    },
    directory: { scimUrl: `${base()}/scim/v2`, tokens: tokens.length, lastUsedAt: lastUsed ?? null },
    agents: { serviceIdentities: identities.filter((i) => !i.revokedAt).length },
  };
}
