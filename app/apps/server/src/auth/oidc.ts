import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { BRAND_NAME } from "../brand.js";
import { esc, page } from "../http/pages.js";
import { isLoopbackHost } from "../http/transport-security.js";

/**
 * Workforce SSO: Noam as an OpenID Connect **relying party** of the company IdP.
 *
 * (The other direction — Noam as an OIDC *provider* for MCP clients — is the
 * Better Auth `mcp` plugin in auth.ts. The two share nothing.)
 *
 * Hand-rolled on `jose` as a small Better Auth plugin rather than Better Auth's
 * `genericOAuth`: in 1.6 that plugin reads the ID token with `decodeJwt` (no
 * signature check against the JWKS, no `aud`/`exp` check of its own) and sends
 * no `nonce`, so it cannot meet the bar here. Being a plugin still buys the parts
 * that should stay Better Auth's: the signed cookies, the verification table for
 * one-time flow state, the user/account/session rows and the session cookie.
 *
 * Endpoints (under `/api/auth`, registered only when OIDC is configured — with
 * it off they don't exist and Better Auth answers 404):
 *
 *  - `GET /sso/oidc/start?next=<app path>` — SP-initiated: begin a code flow.
 *  - `GET /sso/oidc/initiate?iss=…[&target_link_uri=…][&login_hint=…]` — OIDC
 *    Core §4 third-party-initiated login, what an IdP dashboard tile points at.
 *    `iss` must equal the configured issuer (else 400); an off-origin
 *    `target_link_uri` is ignored. It only STARTS a normal code flow: no token
 *    is ever accepted here, so an unsolicited ID token has no way in.
 *  - `GET /sso/oidc/callback?code&state` — exchange the code (PKCE), verify the
 *    ID token (JWKS signature, iss, aud/azp, exp, nonce), link or (JIT) create
 *    the user, set the session cookie and redirect to `/app/after-sign-in` —
 *    the same landing step the password form and Google end in.
 */

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  displayName: string;
  scopes: string[];
  /** Create an account for an unknown (verified) email on first sign-in. */
  jit: boolean;
  /**
   * Same verified email at the IdP, but the local user's `emailVerified` is
   * false. Nothing tells the real owner apart from someone who registered their
   * address first (a pre-account squatter), so:
   *  - `reclaim`: link, mark verified, and in the same transaction remove every
   *    credential the earlier registrant could hold (see `linkExistingUser`);
   *  - `refuse`: don't link; 409 `sso_link_unverified`, an admin sorts it out.
   */
  linkUnverified: "reclaim" | "refuse";
  /** Public base URL of this server (BETTER_AUTH_URL). */
  appBaseUrl: string;
}

export interface OidcEnv {
  oidcIssuer?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
  oidcDisplayName?: string;
  oidcScopes?: string;
  oidcJit?: string;
  oidcLinkUnverified?: string;
  betterAuthUrl: string;
  /** Defaults to `NODE_ENV === "production"`; injectable for tests. */
  production?: boolean;
  /** `ALLOW_INSECURE_HTTP=on`: the closed-network opt-out, as for BETTER_AUTH_URL. */
  allowInsecureHttp?: boolean;
}

/** The provider id stored in `account."providerId"` for an IdP-linked user. */
export const OIDC_PROVIDER_ID = "oidc";

/**
 * `account."accountId"` for an IdP identity: `<issuer>#<sub>`. A subject is
 * only unique WITHIN its issuer, so after `OIDC_ISSUER` moves to another IdP,
 * subject "123" there must not inherit the old IdP's "123". `#` cannot occur in
 * a configured issuer (`resolveOidcConfig` refuses it), so the prefix
 * `<issuer>#` is unambiguous whatever the sub contains.
 */
export function oidcAccountId(issuer: string, sub: string): string {
  return `${issuer}#${sub}`;
}

/**
 * Off (null) unless issuer + client id + client secret are all set. A partial
 * set throws at startup, like a half-configured mailer: an admin who set two of
 * three would otherwise see SSO silently missing and no reason why.
 */
export function resolveOidcConfig(env: OidcEnv): OidcConfig | null {
  const parts = {
    OIDC_ISSUER: env.oidcIssuer,
    OIDC_CLIENT_ID: env.oidcClientId,
    OIDC_CLIENT_SECRET: env.oidcClientSecret,
  };
  const missing = Object.entries(parts).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length === 3) return null;
  if (missing.length > 0) {
    throw new Error(`OIDC sign-in is half-configured: also set ${missing.join(", ")} (or unset all three).`);
  }
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(env.oidcIssuer!);
  } catch {
    throw new Error(`OIDC_ISSUER must be a URL (got "${env.oidcIssuer}")`);
  }
  if (issuerUrl.search || env.oidcIssuer!.includes("#")) {
    throw new Error("OIDC_ISSUER must not carry a query or fragment");
  }
  // The token exchange sends the client secret and the code to the issuer's
  // endpoints, so in production a plain-http issuer off loopback is refused
  // like a plain-http BETTER_AUTH_URL (`http/transport-security.ts`), with the
  // same ALLOW_INSECURE_HTTP opt-out. The discovery document's own endpoints
  // are not checked (docs/SECURITY.md, known gaps).
  if (
    (env.production ?? process.env.NODE_ENV === "production") &&
    !env.allowInsecureHttp &&
    issuerUrl.protocol !== "https:" &&
    !isLoopbackHost(issuerUrl.hostname)
  ) {
    throw new Error(
      `OIDC_ISSUER must be https in production (got "${issuerUrl.origin}"); ALLOW_INSECURE_HTTP=on accepts it on a closed network`,
    );
  }
  const scopes = (env.oidcScopes ?? "openid email profile").split(/\s+/).filter(Boolean);
  if (!scopes.includes("openid")) scopes.unshift("openid");
  const jitRaw = (env.oidcJit ?? "").trim().toLowerCase();
  if (jitRaw !== "" && !["true", "false", "1", "0"].includes(jitRaw)) {
    throw new Error(`OIDC_JIT must be true or false (got "${env.oidcJit}")`);
  }
  const linkRaw = (env.oidcLinkUnverified ?? "").trim().toLowerCase();
  if (linkRaw !== "" && linkRaw !== "reclaim" && linkRaw !== "refuse") {
    throw new Error(`OIDC_LINK_UNVERIFIED must be reclaim or refuse (got "${env.oidcLinkUnverified}")`);
  }
  return {
    issuer: env.oidcIssuer!,
    clientId: env.oidcClientId!,
    clientSecret: env.oidcClientSecret!,
    displayName: env.oidcDisplayName?.trim() || "Single sign-on",
    scopes,
    jit: jitRaw === "true" || jitRaw === "1",
    linkUnverified: linkRaw === "refuse" ? "refuse" : "reclaim",
    appBaseUrl: env.betterAuthUrl.replace(/\/+$/, ""),
  };
}

/** What `/api/auth-methods` advertises for this method. */
export function oidcMethod(cfg: OidcConfig): { id: string; name: string; startUrl: string } {
  return { id: OIDC_PROVIDER_ID, name: cfg.displayName, startUrl: `${cfg.appBaseUrl}/api/auth/sso/oidc/start` };
}

// ── Discovery (cached) ───────────────────────────────────────────────────────

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  algorithms: string[];
  tokenAuth: "client_secret_basic" | "client_secret_post";
}

const DISCOVERY_TTL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
/** Asymmetric algorithms only: an HS* ID token keyed by the client secret is
 *  refused, which also rules out any alg-confusion with a published key. */
const ASYMMETRIC = /^(RS|PS|ES)(256|384|512)$|^EdDSA$/;

export async function fetchDiscovery(issuer: string): Promise<Discovery> {
  const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`discovery ${res.status}`);
  const d = (await res.json()) as Record<string, unknown>;
  // OIDC Discovery §4.3: the document's issuer MUST be identical to the one we asked.
  if (d.issuer !== issuer) throw new Error(`discovery issuer mismatch: ${String(d.issuer)}`);
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (typeof d[k] !== "string") throw new Error(`discovery is missing ${k}`);
  }
  const advertised = Array.isArray(d.id_token_signing_alg_values_supported)
    ? (d.id_token_signing_alg_values_supported as unknown[]).filter((a): a is string => typeof a === "string")
    : ["RS256"];
  const algorithms = advertised.filter((a) => ASYMMETRIC.test(a));
  if (algorithms.length === 0) throw new Error("IdP advertises no asymmetric ID token algorithm");
  const methods = Array.isArray(d.token_endpoint_auth_methods_supported)
    ? (d.token_endpoint_auth_methods_supported as unknown[])
    : ["client_secret_basic"];
  const tokenAuth =
    methods.includes("client_secret_basic") || !methods.includes("client_secret_post")
      ? "client_secret_basic"
      : "client_secret_post";
  return {
    authorization_endpoint: d.authorization_endpoint as string,
    token_endpoint: d.token_endpoint as string,
    jwks_uri: d.jwks_uri as string,
    algorithms,
    tokenAuth,
  };
}

function discoveryCache(issuer: string) {
  let cached: { at: number; value: Discovery; jwks: ReturnType<typeof createRemoteJWKSet> } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached;
    const value = await fetchDiscovery(issuer);
    // jose caches the key set and refetches on an unknown `kid` (key rotation).
    const jwks =
      cached && cached.value.jwks_uri === value.jwks_uri ? cached.jwks : createRemoteJWKSet(new URL(value.jwks_uri));
    cached = { at: Date.now(), value, jwks };
    return cached;
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const FLOW_TTL_SECONDS = 10 * 60;
const STATE_COOKIE = "oidc_state";
const flowKey = (state: string) => `oidc-sso:${state}`;
const random = () => randomBytes(32).toString("base64url");

interface FlowState {
  codeVerifier: string;
  nonce: string;
  next: string;
}

/** Backslashes and control characters: what browser URL-normalisation tricks
 *  (`/\host` read as `//host`) are built from, and never part of an app path. */
const UNSAFE_PATH_CHARS = /[\\\u0000-\u001f\u007f]/;

/**
 * A path this flow may carry to `/app/after-sign-in`: rooted, not
 * protocol-relative, no backslash or control character. Anything else is
 * dropped to `/`. (`safeAppPath` there re-checks; this is the first wall, so
 * the stored flow state itself never holds an off-origin target.)
 */
export function flowPath(raw: string | null | undefined): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (UNSAFE_PATH_CHARS.test(raw)) return "/";
  return raw;
}

/**
 * The app path `target_link_uri` points at, or null when it is not on this
 * server's origin (ignored, per the brief: an IdP tile cannot send people off
 * the server) or would only resolve to a protocol-relative / backslash path
 * (`/v/../../\evil` resolves to `//evil`).
 */
export function sameOriginPath(raw: string | null | undefined, appBaseUrl: string): string | null {
  if (!raw || UNSAFE_PATH_CHARS.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, appBaseUrl);
  } catch {
    return null;
  }
  if (url.origin !== new URL(appBaseUrl).origin) return null;
  const path = url.pathname + url.search + url.hash;
  return flowPath(path) === path ? path : null;
}

/** An IdP claim we store or look up by: a non-empty string of at most `max`
 *  chars with no control character (Postgres refuses NUL in text outright). */
function cleanClaim(v: unknown, max: number): string | null {
  if (typeof v !== "string" || v.length === 0 || v.length > max) return null;
  return /[\u0000-\u001f\u007f]/.test(v) ? null : v;
}

/** A plain branded error page: the browser is mid-redirect, so JSON would just
 *  be dumped on screen. `code` is stable for tests and support. */
function refuse(status: number, code: string, message: string): Response {
  const html = page({
    title: "Sign-in failed",
    body: `<h1>Couldn't sign you in</h1>
<p>${esc(message)}</p>
<p class="muted">Code: <code data-code="${esc(code)}">${esc(code)}</code></p>
<p><a href="/sign-in">Back to ${esc(BRAND_NAME)} sign-in</a></p>`,
  });
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-noam-error": code },
  });
}

function emailVerified(claims: JWTPayload): boolean {
  // Some IdPs send the boolean as a string; anything else is "not verified".
  return claims.email_verified === true || claims.email_verified === "true";
}

// ── Plugin ───────────────────────────────────────────────────────────────────

/**
 * Link `accountId` to an existing user in ONE transaction.
 *
 * When the local user's email was never verified, the IdP's verification is
 * the first proof of who owns the address, and nothing distinguishes the real
 * owner from someone who registered it first (a pre-account squatter). Under
 * `reclaim` the same transaction marks the email verified and removes EVERY
 * credential the earlier registrant could hold:
 *   - Better Auth sessions (cookie and bearer alike),
 *   - the `credential` (password) account,
 *   - MCP tokens of both kinds (`mcp_tokens`: `user` and `agent`),
 *   - MCP OAuth access/refresh tokens (`oauthAccessToken`), consents
 *     (`oauthConsent`) and the vault each OAuth client was bound to
 *     (`mcp_oauth_vault`).
 * Not covered (a documented gap): an already-minted per-doc sync / vault JWT
 * (HS256, `SYNC_TOKEN_TTL_SECONDS`, default 10 min) and a doc or vault socket
 * opened with one stay usable until that TTL; this branch has no per-user
 * socket kick, and the plugin is built before the sync server exists.
 * Under `refuse` nothing is written. A locally verified user just gets the link.
 */
async function linkExistingUser(
  db: pg.Pool,
  userId: string,
  issuer: string,
  accountId: string,
  linkUnverified: "reclaim" | "refuse",
): Promise<"linked" | "conflict" | "unverified_refused" | "raced"> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ emailVerified: boolean }>(
      `SELECT "emailVerified" FROM "user" WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    const { rows: same } = await client.query<{ accountId: string }>(
      `SELECT "accountId" FROM account WHERE "userId" = $1 AND "providerId" = $2 AND starts_with("accountId", $3)`,
      [userId, OIDC_PROVIDER_ID, `${issuer}#`],
    );
    if (same.length > 0) {
      await client.query("ROLLBACK");
      // Exactly this identity, linked by a concurrent first sign-in that won
      // the race (this user row is locked FOR UPDATE, so it committed first).
      return same.some((r) => r.accountId === accountId) ? "linked" : "conflict";
    }
    if (rows[0] && !rows[0].emailVerified) {
      if (linkUnverified === "refuse") {
        await client.query("ROLLBACK");
        return "unverified_refused";
      }
      await client.query(`UPDATE "user" SET "emailVerified" = true, "updatedAt" = now() WHERE id = $1`, [userId]);
      await client.query(`DELETE FROM session WHERE "userId" = $1`, [userId]);
      await client.query(`DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [userId]);
      await client.query(`DELETE FROM mcp_tokens WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM "oauthAccessToken" WHERE "userId" = $1`, [userId]);
      await client.query(`DELETE FROM "oauthConsent" WHERE "userId" = $1`, [userId]);
      await client.query(`DELETE FROM mcp_oauth_vault WHERE user_id = $1`, [userId]);
      // A public link is an unauthenticated capability the earlier registrant
      // may have minted; it would keep rendering the reclaimed owner's writes.
      await client.query(`DELETE FROM public_links WHERE created_by = $1`, [userId]);
      // So is a service-identity token they minted: it authenticates on its
      // own, with no session, and would outlive the reclaim.
      await client.query(
        `UPDATE service_tokens SET revoked_at = now() WHERE created_by = $1 AND revoked_at IS NULL`,
        [userId],
      );
      // A SCIM token they minted as an org admin authenticates on its hash
      // alone and can provision users and members; revoke = delete the row.
      await client.query(`DELETE FROM scim_tokens WHERE created_by = $1`, [userId]);
    }
    try {
      await client.query(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, now(), now())`,
        [randomUUID(), accountId, OIDC_PROVIDER_ID, userId],
      );
    } catch (e) {
      // account_oidc_identity_uidx (migration 032): a concurrent first sign-in
      // of this same identity got its row in first. Undo everything here
      // (including any reclaim) and let the caller follow that row.
      if ((e as { code?: string }).code === "23505") {
        await client.query("ROLLBACK");
        return "raced";
      }
      throw e;
    }
    await client.query("COMMIT");
    return "linked";
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** The user `accountId` is linked to, polled briefly (a racing creator may be
 *  between its user insert and its account insert). */
async function waitForLinkedUser(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapter: any,
  accountId: string,
  tries = 20,
  delayMs = 25,
): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const found = await adapter.findAccountByProviderId(accountId, OIDC_PROVIDER_ID);
    if (found) return found.userId as string;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}

export function workforceOidc(cfg: OidcConfig, db: pg.Pool): BetterAuthPlugin {
  const discover = discoveryCache(cfg.issuer);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Ctx = any;

  /** Store the one-time flow state, bind it to this browser, go to the IdP. */
  async function beginFlow(ctx: Ctx, next: string, loginHint: string | null): Promise<Response> {
    let d: Discovery;
    try {
      d = (await discover()).value;
    } catch (e) {
      ctx.context.logger.error("OIDC discovery failed", e);
      return refuse(502, "sso_unavailable", "The sign-in provider can't be reached right now. Try again in a minute.");
    }
    const state = random();
    const flow: FlowState = { codeVerifier: random(), nonce: random(), next };
    await ctx.context.internalAdapter.createVerificationValue({
      identifier: flowKey(state),
      value: JSON.stringify(flow),
      expiresAt: new Date(Date.now() + FLOW_TTL_SECONDS * 1000),
    });
    // The state must come back to the SAME browser that started the flow
    // (login CSRF): it is also kept in a signed, HttpOnly, Lax cookie, which a
    // top-level redirect back from the IdP carries.
    const cookie = ctx.context.createAuthCookie(STATE_COOKIE, { maxAge: FLOW_TTL_SECONDS, sameSite: "lax" });
    await ctx.setSignedCookie(cookie.name, state, ctx.context.secret, cookie.attributes);

    const url = new URL(d.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", cfg.clientId);
    url.searchParams.set("redirect_uri", `${ctx.context.baseURL}/sso/oidc/callback`);
    url.searchParams.set("scope", cfg.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", flow.nonce);
    url.searchParams.set("code_challenge", createHash("sha256").update(flow.codeVerifier).digest("base64url"));
    url.searchParams.set("code_challenge_method", "S256");
    if (loginHint) url.searchParams.set("login_hint", loginHint);
    throw ctx.redirect(url.toString());
  }

  const query = (ctx: Ctx) => new URL(ctx.request?.url ?? "http://x/").searchParams;

  return {
    id: "workforce-oidc",
    endpoints: {
      oidcSsoStart: createAuthEndpoint("/sso/oidc/start", { method: "GET" }, async (ctx: Ctx) => {
        return beginFlow(ctx, flowPath(query(ctx).get("next")), null);
      }),

      oidcSsoInitiate: createAuthEndpoint("/sso/oidc/initiate", { method: "GET" }, async (ctx: Ctx) => {
        const q = query(ctx);
        if (q.get("iss") !== cfg.issuer) {
          return refuse(400, "sso_issuer_mismatch", "This sign-in link is for a different identity provider.");
        }
        const next = sameOriginPath(q.get("target_link_uri"), cfg.appBaseUrl) ?? "/";
        return beginFlow(ctx, next, q.get("login_hint"));
      }),

      oidcSsoCallback: createAuthEndpoint("/sso/oidc/callback", { method: "GET" }, async (ctx: Ctx) => {
        const q = query(ctx);
        const state = q.get("state") ?? "";
        const cookie = ctx.context.createAuthCookie(STATE_COOKIE);
        const bound = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
        // Single use either way: the cookie is cleared and the row consumed.
        ctx.setCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 });
        if (!state || !bound || bound !== state) {
          return refuse(400, "sso_state_mismatch", "This sign-in didn't start in this browser, or it expired. Start again.");
        }
        const row = await ctx.context.internalAdapter.consumeVerificationValue(flowKey(state));
        if (!row) return refuse(400, "sso_state_mismatch", "This sign-in expired or was already used. Start again.");
        const flow = JSON.parse(row.value) as FlowState;

        const idpError = q.get("error");
        const code = q.get("code");
        if (idpError || !code) {
          return refuse(400, "sso_idp_error", `The identity provider declined the sign-in${idpError ? ` (${idpError})` : ""}.`);
        }

        let d: Discovery;
        let jwks: ReturnType<typeof createRemoteJWKSet>;
        try {
          const got = await discover();
          d = got.value;
          jwks = got.jwks;
        } catch (e) {
          ctx.context.logger.error("OIDC discovery failed", e);
          return refuse(502, "sso_unavailable", "The sign-in provider can't be reached right now. Try again in a minute.");
        }

        // ── Code → tokens (PKCE) ──
        let idToken: string;
        try {
          const body = new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: `${ctx.context.baseURL}/sso/oidc/callback`,
            code_verifier: flow.codeVerifier,
          });
          const headers: Record<string, string> = {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          };
          if (d.tokenAuth === "client_secret_basic") {
            // RFC 6749 §2.3.1: form-encode each half before base64.
            const basic = `${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`;
            headers.authorization = `Basic ${Buffer.from(basic).toString("base64")}`;
          } else {
            body.set("client_id", cfg.clientId);
            body.set("client_secret", cfg.clientSecret);
          }
          const res = await fetch(d.token_endpoint, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
          const json = (await res.json().catch(() => ({}))) as { id_token?: unknown };
          if (!res.ok || typeof json.id_token !== "string") throw new Error(`token endpoint ${res.status}`);
          idToken = json.id_token;
        } catch (e) {
          ctx.context.logger.error("OIDC code exchange failed", e);
          return refuse(400, "sso_token_exchange_failed", "The identity provider didn't confirm the sign-in.");
        }

        // ── Verify the ID token ──
        let claims: JWTPayload;
        try {
          ({ payload: claims } = await jwtVerify(idToken, jwks, {
            issuer: cfg.issuer,
            audience: cfg.clientId,
            algorithms: d.algorithms,
            requiredClaims: ["sub", "exp", "iat"],
            clockTolerance: 60,
          }));
          // OIDC Core §3.1.3.7: several audiences ⇒ azp must be us.
          if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== cfg.clientId) {
            throw new Error("azp does not name this client");
          }
          if (claims.nonce !== flow.nonce) throw new Error("nonce mismatch");
        } catch (e) {
          ctx.context.logger.error("OIDC ID token rejected", e);
          return refuse(400, "sso_invalid_id_token", "The identity provider's answer couldn't be verified.");
        }

        // ── Find, link or create the user ──
        const sub = cleanClaim(claims.sub, 255);
        const rawEmail = claims.email === undefined ? "" : cleanClaim(claims.email, 320);
        if (sub === null || rawEmail === null) {
          return refuse(400, "sso_invalid_claims", "The identity provider sent an account id or email this server can't accept.");
        }
        const accountId = oidcAccountId(cfg.issuer, sub);
        const adapter = ctx.context.internalAdapter;
        let userId: string | null = null;
        try {
          const linked = await adapter.findAccountByProviderId(accountId, OIDC_PROVIDER_ID);
          if (linked) {
            userId = linked.userId; // (issuer, sub) is the identity once linked
          } else {
            const email = rawEmail.trim().toLowerCase();
            if (!email) return refuse(400, "sso_email_missing", "The identity provider didn't share an email address.");
            // Linking by email hands an existing account to whoever the IdP says
            // owns the address, so it needs the IdP to have VERIFIED it. The same
            // rule guards JIT creation (an unverified address could be squatted).
            if (!emailVerified(claims)) {
              return refuse(403, "sso_email_unverified", "Your identity provider hasn't verified your email address, so it can't be used to sign in here. Ask your administrator.");
            }
            const existing = await adapter.findUserByEmail(email);
            if (existing) {
              const outcome = await linkExistingUser(db, existing.user.id, cfg.issuer, accountId, cfg.linkUnverified);
              if (outcome === "conflict") {
                return refuse(409, "sso_account_conflict", "This account is already linked to a different identity at your provider. Ask your administrator.");
              }
              if (outcome === "raced") {
                userId = await waitForLinkedUser(adapter, accountId);
                if (!userId) throw new Error("OIDC identity raced but no linked account appeared");
              } else if (outcome === "unverified_refused") {
                return refuse(409, "sso_link_unverified", `A ${BRAND_NAME} account for ${email} already exists but its email address was never confirmed here, so single sign-on can't take it over automatically. Ask your administrator to link it.`);
              } else {
                userId = existing.user.id;
              }
            } else if (cfg.jit) {
              // A display name is kept, minus any control character; a picture
              // URL that carries one is dropped.
              const named =
                typeof claims.name === "string" ? claims.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) : "";
              const picture = cleanClaim(claims.picture, 2048);
              try {
                const created = await adapter.createOAuthUser(
                  { email, name: named || email.split("@")[0], emailVerified: true, image: picture },
                  { providerId: OIDC_PROVIDER_ID, accountId },
                );
                userId = created.user.id;
              } catch (e) {
                // Two first sign-ins of the same new person can race: the loser
                // trips the email unique index. The winner's account row lands
                // moments later, so look it up instead of failing.
                userId = await waitForLinkedUser(adapter, accountId);
                if (!userId) throw e;
              }
            } else {
              return refuse(403, "sso_no_account", `There's no ${BRAND_NAME} account for ${email} yet. Ask your administrator to add you.`);
            }
          }
        } catch (e) {
          ctx.context.logger.error("OIDC account resolution failed", e);
          return refuse(500, "sso_failed", "Something went wrong signing you in. Try again, or ask your administrator.");
        }

        const user = await adapter.findUserById(userId);
        if (!user) return refuse(403, "sso_no_account", "That account no longer exists.");
        const session = await adapter.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        throw ctx.redirect(`${cfg.appBaseUrl}/app/after-sign-in?next=${encodeURIComponent(flow.next)}`);
      }),
    },
  } satisfies BetterAuthPlugin;
}
