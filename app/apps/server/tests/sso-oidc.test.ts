import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { startTestIdp, type TestIdp } from "./helpers/test-idp.js";
import { CookieJar, runSso, setsSession } from "./helpers/sso-flow.js";

/**
 * Workforce SSO over generic OIDC (auth/oidc.ts), JIT OFF (the default),
 * against an in-process test IdP. Everything that reads config is imported
 * AFTER the IdP is up and the OIDC_* env is set, because auth.ts decides at
 * import time whether to register the plugin (like Google).
 */

let idp: TestIdp;
let app: Hono;
let ORIGIN: string;
let pool: typeof import("../src/db/pool.js").pool;
let resetDb: () => Promise<void>;
let signUp: typeof import("./helpers/auth.js").signUp;
let signIn: typeof import("./helpers/auth.js").signIn;

beforeAll(async () => {
  idp = await startTestIdp();
  process.env.OIDC_ISSUER = idp.issuer;
  process.env.OIDC_CLIENT_ID = idp.clientId;
  process.env.OIDC_CLIENT_SECRET = idp.clientSecret;
  process.env.OIDC_DISPLAY_NAME = "Sample Co SSO";
  delete process.env.OIDC_JIT;
  const { config } = await import("../src/config.js");
  ORIGIN = new URL(config.betterAuthUrl).origin;
  const { createApp } = await import("../src/http/app.js");
  const { testAppDeps } = await import("./helpers/app.js");
  ({ pool, resetDb } = await import("./helpers/db.js"));
  ({ signUp, signIn } = await import("./helpers/auth.js"));
  app = createApp(testAppDeps({ webAppDir: null }));
});

afterAll(async () => {
  await idp?.close();
  // process.env outlives this file's module graph in a reused worker: leave
  // every later suite with OIDC off, as it expects.
  for (const k of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_DISPLAY_NAME", "OIDC_JIT"]) {
    delete process.env[k];
  }
});

beforeEach(async () => {
  await resetDb();
  idp.user = { sub: "idp-user-1", email: "alex@example.com", email_verified: true, name: "Alex Sample" };
  idp.tamper = null;
});

const get = (path: string, cookie = "") =>
  app.fetch(new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} }));

async function sessionUser(jar: CookieJar): Promise<{ id: string; email: string } | null> {
  const res = await get("/api/auth/get-session", jar.header());
  const body = (await res.json()) as { user?: { id: string; email: string } } | null;
  return body?.user ?? null;
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query(sql, params);
  return Number(rows[0].n);
}

const errorCode = (res: Response | undefined) => res?.headers.get("x-noam-error");

describe("GET /api/auth-methods", () => {
  it("advertises the OIDC method with its display name and start URL", async () => {
    const body = (await (await get("/api/auth-methods")).json()) as Record<string, unknown>;
    expect(body.oidc).toEqual({
      id: "oidc",
      name: "Sample Co SSO",
      startUrl: `${ORIGIN}/api/auth/sso/oidc/start`,
    });
    expect(body.emailPassword).toBe(true);
  });
});

describe("SP-initiated sign-in", () => {
  it("links a verified email to the existing user, sets a session cookie and lands via /app/after-sign-in", async () => {
    const existing = await signUp("alex@example.com");
    const jar = new CookieJar();
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, jar);

    // The authorize request carried PKCE S256, a nonce and the state.
    const q = idp.lastAuthorize!;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toBeTruthy();
    expect(q.get("nonce")).toBeTruthy();
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/sso/oidc/callback`);

    expect(run.callback!.status).toBe(302);
    expect(setsSession(run.callback!)).toBe(true);
    expect(run.callback!.headers.get("location")).toBe(`${ORIGIN}/app/after-sign-in?next=%2F`);

    // The shared landing step sends the signed-in browser to "/", where the
    // client opens the person's last vault.
    const land = await get("/app/after-sign-in?next=%2F", jar.header());
    expect(land.status).toBe(302);
    expect(land.headers.get("location")).toBe("/");

    expect(await sessionUser(jar)).toMatchObject({ id: existing.userId, email: "alex@example.com" });
    expect(
      await count(`SELECT count(*) n FROM account WHERE "userId" = $1 AND "providerId" = 'oidc' AND "accountId" = $2`, [
        existing.userId,
        `${idp.issuer}#idp-user-1`,
      ]),
    ).toBe(1);
  });

  it("linking to a locally UNVERIFIED user verifies it and drops its password and sessions (pre-account takeover)", async () => {
    // An attacker registers the victim's address by password before the victim
    // ever signs in; nothing verified it locally.
    const attacker = await signUp("alex@example.com", "attacker-pass-123");
    const before = await app.fetch(
      new Request(`${ORIGIN}/api/auth/get-session`, { headers: { authorization: `Bearer ${attacker.token}` } }),
    );
    expect(((await before.json()) as { user?: { id: string } } | null)?.user?.id).toBe(attacker.userId);

    // The squatter also arms every other credential this server issues: an
    // `mcp_` user token, an agent-kind token row, and an MCP OAuth connector
    // (application, consent, access token, vault binding).
    const { createOrg } = await import("./helpers/auth.js");
    const { createMcpToken, createAgentToken, verifyMcpToken } = await import("../src/mcp/tokens.js");
    const { createAgentParticipant } = await import("../src/registry/participants.js");
    const { resolveOAuthMcpAuth } = await import("../src/mcp/oauth.js");
    const org = await createOrg(attacker, "Squat", `squat-${Date.now()}`);
    const { token: mcpToken } = await createMcpToken({ userId: attacker.userId, organizationId: org.id }, "squat");
    const agent = await createAgentParticipant({
      organizationId: org.id,
      displayName: "Squat agent",
      harness: "custom",
      createdBy: attacker.userId,
    });
    const { token: agentToken } = await createAgentToken({
      organizationId: org.id,
      mintedBy: attacker.userId,
      participantId: agent.id,
      name: "squat agent",
      scopes: [],
    });
    const clientId = `squat-client-${Date.now()}`;
    const accessToken = `squat-at-${Date.now()}`;
    await pool.query(
      `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ($1, 'Squat connector', $1, 'http://127.0.0.1/cb', 'public')`,
      [clientId],
    );
    await pool.query(
      `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "consentGiven") VALUES ($1, $1, $2, 'openid', true)`,
      [clientId, attacker.userId],
    );
    await pool.query(
      `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
       VALUES ($1, $1, $1 || '-r', now() + interval '1 hour', now() + interval '30 days', $2, $3, 'openid')`,
      [accessToken, clientId, attacker.userId],
    );
    await pool.query(`INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ($1, $2, $3)`, [
      clientId,
      attacker.userId,
      org.id,
    ]);
    const oauthHeaders = () => new Headers({ authorization: `Bearer ${accessToken}` });
    expect(await verifyMcpToken(mcpToken)).not.toBeNull();
    expect(await verifyMcpToken(agentToken)).not.toBeNull();
    expect(await resolveOAuthMcpAuth(oauthHeaders())).not.toBeNull();

    // The real Alex signs in through the IdP, which verified the address.
    const jar = new CookieJar();
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, jar);
    expect(run.callback!.status).toBe(302);
    expect((await sessionUser(jar))?.id).toBe(attacker.userId);

    // The attacker's bearer session is dead, and so is their password.
    const after = await app.fetch(
      new Request(`${ORIGIN}/api/auth/get-session`, { headers: { authorization: `Bearer ${attacker.token}` } }),
    );
    expect(((await after.json()) as { user?: unknown } | null)?.user ?? null).toBeNull();
    await expect(signIn("alex@example.com", "attacker-pass-123")).rejects.toThrow();
    expect(await count(`SELECT count(*) n FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`, [attacker.userId])).toBe(0);
    expect(await count(`SELECT count(*) n FROM "user" WHERE id = $1 AND "emailVerified" = true`, [attacker.userId])).toBe(1);
    // Exactly one session survives: the one SSO just made.
    expect(await count(`SELECT count(*) n FROM session WHERE "userId" = $1`, [attacker.userId])).toBe(1);

    // Every MCP credential the squatter held is refused, at the verifier and over HTTP.
    expect(await verifyMcpToken(mcpToken)).toBeNull();
    expect(await verifyMcpToken(agentToken)).toBeNull();
    expect(await resolveOAuthMcpAuth(oauthHeaders())).toBeNull();
    const tools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const bearer of [mcpToken, agentToken, accessToken]) {
      const res = await app.fetch(
        new Request(`${ORIGIN}/api/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify(tools),
        }),
      );
      expect(res.status, bearer.slice(0, 10)).toBe(401);
    }
    expect(await count(`SELECT count(*) n FROM mcp_tokens WHERE user_id = $1`, [attacker.userId])).toBe(0);
    expect(await count(`SELECT count(*) n FROM "oauthConsent" WHERE "userId" = $1`, [attacker.userId])).toBe(0);
    expect(await count(`SELECT count(*) n FROM mcp_oauth_vault WHERE user_id = $1`, [attacker.userId])).toBe(0);
  });

  it("carries a same-origin ?next through to the landing step", async () => {
    await signUp("alex@example.com");
    const jar = new CookieJar();
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start?next=${encodeURIComponent("/v/handbook/n/1")}`, jar);
    expect(run.callback!.headers.get("location")).toBe(
      `${ORIGIN}/app/after-sign-in?next=${encodeURIComponent("/v/handbook/n/1")}`,
    );
    const land = await get(`/app/after-sign-in?next=${encodeURIComponent("/v/handbook/n/1")}`, jar.header());
    expect(land.headers.get("location")).toBe("/v/handbook/n/1");
  });

  it("signs a linked user in by subject afterwards, even when the IdP stops marking the email verified", async () => {
    const existing = await signUp("alex@example.com");
    await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    idp.user = { ...idp.user, email_verified: false };
    const jar = new CookieJar();
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, jar);
    expect(run.callback!.status).toBe(302);
    expect((await sessionUser(jar))?.id).toBe(existing.userId);
  });

  it("links a locally VERIFIED user as-is: password and existing sessions keep working", async () => {
    const user = await signUp("alex@example.com");
    await pool.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [user.userId]);
    await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    const still = await app.fetch(
      new Request(`${ORIGIN}/api/auth/get-session`, { headers: { authorization: `Bearer ${user.token}` } }),
    );
    expect(((await still.json()) as { user?: { id: string } } | null)?.user?.id).toBe(user.userId);
    const again = await signIn("alex@example.com");
    expect(again.token).toBeTruthy();
  });
});

describe("SP-initiated ?next hygiene", () => {
  it("drops a protocol-relative or backslash ?next on /start", async () => {
    await signUp("alex@example.com");
    for (const next of ["/\\evil.example", "//evil.example", "/v/x\\y", "/v/\u0000x"]) {
      const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start?next=${encodeURIComponent(next)}`, new CookieJar());
      expect(run.callback!.headers.get("location"), JSON.stringify(next)).toBe(`${ORIGIN}/app/after-sign-in?next=%2F`);
    }
  });
});

describe("IdP-initiated login (/sso/oidc/initiate)", () => {
  it("with the configured iss starts a code flow and lands on target_link_uri", async () => {
    await signUp("alex@example.com");
    const jar = new CookieJar();
    const target = `${ORIGIN}/v/handbook`;
    const run = await runSso(
      app,
      ORIGIN,
      `/api/auth/sso/oidc/initiate?iss=${encodeURIComponent(idp.issuer)}&target_link_uri=${encodeURIComponent(target)}&login_hint=alex%40example.com`,
      jar,
    );
    expect(run.begin.status).toBe(302);
    expect(idp.lastAuthorize!.get("login_hint")).toBe("alex@example.com");
    expect(run.callback!.headers.get("location")).toBe(`${ORIGIN}/app/after-sign-in?next=${encodeURIComponent("/v/handbook")}`);
    expect(setsSession(run.callback!)).toBe(true);
  });

  it("answers 400 to a wrong or missing iss, and never reaches the IdP", async () => {
    idp.lastAuthorize = null;
    for (const iss of ["http://127.0.0.1:1/other", ""]) {
      const res = await get(`/api/auth/sso/oidc/initiate${iss ? `?iss=${encodeURIComponent(iss)}` : ""}`);
      expect(res.status, iss).toBe(400);
      expect(errorCode(res)).toBe("sso_issuer_mismatch");
      expect(res.headers.get("location")).toBeNull();
      expect(setsSession(res)).toBe(false);
    }
    expect(idp.lastAuthorize).toBeNull();
  });

  it("ignores an off-origin target_link_uri and lands on /", async () => {
    await signUp("alex@example.com");
    for (const target of ["https://evil.example/v/handbook", "//evil.example/v/x"]) {
      const jar = new CookieJar();
      const run = await runSso(
        app,
        ORIGIN,
        `/api/auth/sso/oidc/initiate?iss=${encodeURIComponent(idp.issuer)}&target_link_uri=${encodeURIComponent(target)}`,
        jar,
      );
      expect(run.callback!.headers.get("location"), target).toBe(`${ORIGIN}/app/after-sign-in?next=%2F`);
    }
  });

  it("never turns target_link_uri into a protocol-relative or backslash path", async () => {
    await signUp("alex@example.com");
    for (const target of ["/v/../../\\evil.example", `${ORIGIN}/v/../..//evil.example`, "/\\evil.example/v"]) {
      const run = await runSso(
        app,
        ORIGIN,
        `/api/auth/sso/oidc/initiate?iss=${encodeURIComponent(idp.issuer)}&target_link_uri=${encodeURIComponent(target)}`,
        new CookieJar(),
      );
      expect(run.callback!.headers.get("location"), target).toBe(`${ORIGIN}/app/after-sign-in?next=%2F`);
    }
  });

  it("accepts no ID token on the initiate URI (unsolicited tokens have no way in)", async () => {
    // An unsigned `alg: none` JWT, built at runtime so secret scanners don't flag a literal token.
    const unsigned = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.e30.`;
    const res = await get(
      `/api/auth/sso/oidc/initiate?iss=${encodeURIComponent(idp.issuer)}&id_token=${unsigned}`,
    );
    // It just starts a normal flow at the IdP; no session is issued.
    expect(res.status).toBe(302);
    expect(res.headers.get("location")!.startsWith(`${idp.issuer}/authorize?`)).toBe(true);
    expect(setsSession(res)).toBe(false);
  });
});

describe("ID token and state verification", () => {
  const cases: Array<[string, () => void]> = [
    ["bad signature", () => (idp.tamper = { foreignKey: true })],
    ["wrong aud", () => (idp.tamper = { claims: { aud: "some-other-client" } })],
    ["expired", () => (idp.tamper = { claims: { exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 } })],
    ["nonce mismatch", () => (idp.tamper = { claims: { nonce: "not-the-nonce" } })],
    ["wrong iss", () => (idp.tamper = { claims: { iss: "http://127.0.0.1:1/idp" } })],
    ["HS256 signed with the client secret", () => (idp.tamper = { hs256WithClientSecret: true })],
    ["several audiences without azp", () => (idp.tamper = { claims: { aud: [idp.clientId, "another-client"] } })],
    ["several audiences with someone else's azp", () => (idp.tamper = { claims: { aud: [idp.clientId, "another-client"], azp: "another-client" } })],
  ];
  for (const [label, arm] of cases) {
    it(`refuses ${label} with no session`, async () => {
      await signUp("alex@example.com");
      const sessionsBefore = await count(`SELECT count(*) n FROM session`);
      arm();
      const jar = new CookieJar();
      const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, jar);
      expect(run.callback!.status).toBe(400);
      expect(errorCode(run.callback)).toBe("sso_invalid_id_token");
      expect(setsSession(run.callback!)).toBe(false);
      expect(await count(`SELECT count(*) n FROM session`)).toBe(sessionsBefore);
      expect(await count(`SELECT count(*) n FROM account WHERE "providerId" = 'oidc'`)).toBe(0);
    });
  }

  it("refuses a state that does not match this browser's state cookie", async () => {
    await signUp("alex@example.com");
    // Browser A starts; the IdP's answer is replayed into browser B, whose own
    // flow has a different state cookie (login CSRF).
    const a = new CookieJar();
    const b = new CookieJar();
    b.absorb(await app.fetch(new Request(`${ORIGIN}/api/auth/sso/oidc/start`)));
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, a, { callbackJar: b });
    expect(run.callback!.status).toBe(400);
    expect(errorCode(run.callback)).toBe("sso_state_mismatch");
    expect(setsSession(run.callback!)).toBe(false);
    expect(await count(`SELECT count(*) n FROM session`)).toBe(1); // signUp's only
  });

  it("refuses a tampered state and a callback with no state cookie", async () => {
    await signUp("alex@example.com");
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar(), {
      mutateCallback: (u) => u.searchParams.set("state", "forged"),
    });
    expect(errorCode(run.callback)).toBe("sso_state_mismatch");
    const bare = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar(), {
      callbackJar: new CookieJar(),
    });
    expect(errorCode(bare.callback)).toBe("sso_state_mismatch");
    expect(await count(`SELECT count(*) n FROM session`)).toBe(1);
  });

  it("refuses to replay a used callback", async () => {
    await signUp("alex@example.com");
    const jar = new CookieJar();
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, jar);
    expect(run.callback!.status).toBe(302);
    // Re-send the same callback with the state cookie the flow started with.
    const stateCookie = run.begin.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const url = new URL(run.callbackUrl!);
    const replay = await app.fetch(
      new Request(`${ORIGIN}${url.pathname}${url.search}`, { headers: { cookie: stateCookie } }),
    );
    expect(replay.status).toBe(400);
    expect(errorCode(replay)).toBe("sso_state_mismatch");
    expect(setsSession(replay)).toBe(false);
  });
});

describe("hostile claim values", () => {
  for (const [label, user] of [
    ["NUL in email", { sub: "idp-user-1", email: "alex\u0000@example.com", email_verified: true }],
    ["control char in email", { sub: "idp-user-1", email: "alex\u0007@example.com", email_verified: true }],
    ["NUL in sub", { sub: "idp\u0000user", email: "alex@example.com", email_verified: true }],
    ["control char in sub", { sub: "idp\nuser", email: "alex@example.com", email_verified: true }],
  ] as const) {
    it(`refuses ${label} with a branded sso_* page, not a 500`, async () => {
      await signUp("alex@example.com");
      idp.user = { ...user, name: "Alex Sample" };
      const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
      expect(run.callback!.status).toBe(400);
      expect(errorCode(run.callback)).toBe("sso_invalid_claims");
      expect(setsSession(run.callback!)).toBe(false);
    });
  }
});

describe("account linking and JIT (off)", () => {
  it("does not link an existing user when the IdP says the email is unverified", async () => {
    await signUp("alex@example.com");
    idp.user = { ...idp.user, email_verified: false };
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    expect(run.callback!.status).toBe(403);
    expect(errorCode(run.callback)).toBe("sso_email_unverified");
    expect(setsSession(run.callback!)).toBe(false);
    expect(await count(`SELECT count(*) n FROM account WHERE "providerId" = 'oidc'`)).toBe(0);
  });

  it("refuses a person with no account when JIT is off, creating nothing", async () => {
    idp.user = { sub: "idp-new", email: "sam@example.com", email_verified: true, name: "Sam Sample" };
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    expect(run.callback!.status).toBe(403);
    expect(errorCode(run.callback)).toBe("sso_no_account");
    expect(setsSession(run.callback!)).toBe(false);
    expect(await count(`SELECT count(*) n FROM "user" WHERE email = 'sam@example.com'`)).toBe(0);
  });

  it("refuses to attach a second IdP subject to an already-linked user", async () => {
    await signUp("alex@example.com");
    await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    idp.user = { ...idp.user, sub: "idp-user-2" };
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    expect(run.callback!.status).toBe(409);
    expect(errorCode(run.callback)).toBe("sso_account_conflict");
    expect(setsSession(run.callback!)).toBe(false);
  });
});
