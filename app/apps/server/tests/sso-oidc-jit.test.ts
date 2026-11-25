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

  it("cleans a JIT user's name of control characters and drops a picture that carries one", async () => {
    idp.user = {
      sub: "idp-new",
      email: "sam@example.com",
      email_verified: true,
      name: "Sam\u0000 Sam\u0007ple",
      picture: "https://example.com/a\u0000.png",
    };
    const run = await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    expect(run.callback!.status).toBe(302);
    const { rows } = await pool.query(`SELECT name, image FROM "user" WHERE email = 'sam@example.com'`);
    expect(rows).toEqual([{ name: "Sam Sample", image: null }]);
  });

  it("keeps a clean picture", async () => {
    idp.user = { sub: "idp-new", email: "sam@example.com", email_verified: true, name: "Sam", picture: "https://example.com/sam.png" };
    await runSso(app, ORIGIN, `/api/auth/sso/oidc/start`, new CookieJar());
    const { rows } = await pool.query(`SELECT image FROM "user" WHERE email = 'sam@example.com'`);
    expect(rows).toEqual([{ image: "https://example.com/sam.png" }]);
  });

  it("two racing first sign-ins for the same new person both land on ONE account, no 500 or 409", async () => {
    // The interleaving is timing-dependent, so race several fresh people.
    for (let round = 0; round < 8; round++) {
      const email = `racer${round}@example.com`;
      idp.user = { sub: `idp-race-${round}`, email, email_verified: true, name: "Race Sample" };
      // Two browsers each get as far as the IdP's answer; then both callbacks fire at once.
      const pending: Array<{ jar: CookieJar; path: string }> = [];
      for (let i = 0; i < 2; i++) {
        const jar = new CookieJar();
        const begin = await app.fetch(new Request(`${ORIGIN}/api/auth/sso/oidc/start`));
        jar.absorb(begin);
        const back = new URL((await fetch(begin.headers.get("location")!, { redirect: "manual" })).headers.get("location")!);
        pending.push({ jar, path: back.pathname + back.search });
      }
      const results = await Promise.all(
        pending.map(({ jar, path }) => app.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie: jar.header() } }))),
      );
      for (const r of results) {
        expect(r.status, `round ${round}: ${r.headers.get("x-noam-error") ?? ""}`).toBe(302);
        expect(setsSession(r)).toBe(true);
      }
      const { rows } = await pool.query(`SELECT count(*)::int n FROM "user" WHERE email = $1`, [email]);
      expect(rows[0].n).toBe(1);
      const { rows: acc } = await pool.query(`SELECT count(*)::int n FROM account WHERE "accountId" = $1`, [
        `${idp.issuer}#idp-race-${round}`,
      ]);
      expect(acc[0].n).toBe(1);
    }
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
