import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { startTestIdp, type TestIdp } from "./helpers/test-idp.js";
import { CookieJar, runSso, setsSession } from "./helpers/sso-flow.js";

/**
 * Workforce SSO with OIDC_JIT=true: a verified, unknown email gets an account
 * on first sign-in; an unverified one still does not. (JIT is read at import,
 * so this lives in its own file; sso-oidc.test.ts covers JIT off.) This IdP
 * also accepts ONLY client_secret_post at its token endpoint, which pins the
 * relying party's choice of client authentication from discovery.
 */

let idp: TestIdp;
let app: Hono;
let ORIGIN: string;
let pool: typeof import("../src/db/pool.js").pool;
let resetDb: () => Promise<void>;

beforeAll(async () => {
  idp = await startTestIdp({ tokenAuth: "post" });
  process.env.OIDC_ISSUER = idp.issuer;
  process.env.OIDC_CLIENT_ID = idp.clientId;
  process.env.OIDC_CLIENT_SECRET = idp.clientSecret;
  process.env.OIDC_JIT = "true";
  const { config } = await import("../src/config.js");
  ORIGIN = new URL(config.betterAuthUrl).origin;
  const { createApp } = await import("../src/http/app.js");
  const { testAppDeps } = await import("./helpers/app.js");
  ({ pool, resetDb } = await import("./helpers/db.js"));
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
});

describe("OIDC JIT on", () => {
  it("creates a user + linked account for a verified unknown email and signs them in", async () => {
    idp.user = { sub: "idp-new", email: "Sam@Example.com", email_verified: true, name: "Sam Sample" };
    const jar = new CookieJar();
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, jar);
    expect(run.callback!.status).toBe(302);
    expect(setsSession(run.callback!)).toBe(true);
    expect(run.callback!.headers.get("location")).toBe(`${ORIGIN}/app/after-sign-in?next=%2F`);
    expect(idp.lastTokenAuth).toBe("post");

    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.name, u."emailVerified", a."accountId"
         FROM "user" u JOIN account a ON a."userId" = u.id AND a."providerId" = 'oidc'`,
    );
    expect(rows).toEqual([
      expect.objectContaining({ email: "sam@example.com", name: "Sam Sample", emailVerified: true, accountId: `${idp.issuer}#idp-new` }),
    ]);
    const session = await app.fetch(new Request(`${ORIGIN}/api/auth/get-session`, { headers: { cookie: jar.header() } }));
    expect(((await session.json()) as { user: { id: string } }).user.id).toBe(rows[0].id);
  });

  it("still refuses to create an account for an unverified email", async () => {
    idp.user = { sub: "idp-new", email: "sam@example.com", email_verified: false, name: "Sam Sample" };
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    expect(run.callback!.status).toBe(403);
    expect(run.callback!.headers.get("x-noam-error")).toBe("sso_email_unverified");
    const { rows } = await pool.query(`SELECT count(*)::int n FROM "user"`);
    expect(rows[0].n).toBe(0);
  });
});
