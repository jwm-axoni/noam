import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import { startTestIdp, type TestIdp } from "./helpers/test-idp.js";
import { CookieJar, runSso, setsSession } from "./helpers/sso-flow.js";
import { fetchDiscovery } from "../src/auth/oidc.js";

/**
 * The IdP identity is (issuer, sub), not sub alone: after OIDC_ISSUER moves to
 * a different IdP, the same `sub` there is a different person. The server is
 * built twice in this file (config is read at import), once per issuer.
 * Also: the discovery checks, as units.
 */

const OIDC_KEYS = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_DISPLAY_NAME", "OIDC_JIT"];
const opened: TestIdp[] = [];
const pools: Array<{ end(): Promise<void> }> = [];

async function buildServer(idp: TestIdp): Promise<{ app: Hono; origin: string }> {
  vi.resetModules();
  process.env.OIDC_ISSUER = idp.issuer;
  process.env.OIDC_CLIENT_ID = idp.clientId;
  process.env.OIDC_CLIENT_SECRET = idp.clientSecret;
  delete process.env.OIDC_JIT;
  const { config } = await import("../src/config.js");
  const { createApp } = await import("../src/http/app.js");
  const { testAppDeps } = await import("./helpers/app.js");
  const { authPool } = await import("../src/auth/auth.js");
  const { pool } = await import("../src/db/pool.js");
  pools.push(authPool, pool);
  return { app: createApp(testAppDeps({ webAppDir: null })), origin: new URL(config.betterAuthUrl).origin };
}

afterAll(async () => {
  for (const i of opened) await i.close();
  for (const p of pools) await p.end().catch(() => {});
  for (const k of OIDC_KEYS) delete process.env[k];
});

describe("issuer-bound identities", () => {
  let first: TestIdp;
  let second: TestIdp;
  beforeAll(async () => {
    first = await startTestIdp({ path: "idp" });
    second = await startTestIdp({ path: "other-idp" });
    opened.push(first, second);
  });

  it("the same sub at a new issuer does not sign into the old issuer's account", async () => {
    // Issuer A: Alex links by verified email.
    let server = await buildServer(first);
    const { resetDb, pool } = await import("./helpers/db.js");
    const { signUp } = await import("./helpers/auth.js");
    await resetDb();
    const alex = await signUp("alex@example.com");
    first.user = { sub: "123", email: "alex@example.com", email_verified: true, name: "Alex Sample" };
    const a = await runSso(server.app, server.origin, "/api/auth/sso/oidc/start", new CookieJar());
    expect(a.callback!.status).toBe(302);

    // The admin points OIDC_ISSUER at issuer B, where subject "123" is someone else.
    server = await buildServer(second);
    second.user = { sub: "123", email: "sam@example.com", email_verified: true, name: "Sam Sample" };
    const jar = new CookieJar();
    const b = await runSso(server.app, server.origin, "/api/auth/sso/oidc/start", jar);
    expect(b.callback!.status).toBe(403);
    expect(b.callback!.headers.get("x-noam-error")).toBe("sso_no_account");
    expect(setsSession(b.callback!)).toBe(false);

    const { rows } = await pool.query(`SELECT "accountId" FROM account WHERE "userId" = $1 AND "providerId" = 'oidc'`, [
      alex.userId,
    ]);
    expect(rows.map((r) => r.accountId)).toEqual([`${first.issuer}#123`]);
  });
});

describe("fetchDiscovery", () => {
  it("refuses a discovery document whose issuer differs from the configured one", async () => {
    const idp = await startTestIdp({ path: "lying-idp", discoveryIssuer: "http://127.0.0.1:1/somebody-else" });
    opened.push(idp);
    await expect(fetchDiscovery(idp.issuer)).rejects.toThrow(/issuer mismatch/);
  });

  it("keeps only asymmetric ID token algorithms, and refuses an IdP with none", async () => {
    const mixed = await startTestIdp({ path: "mixed-idp", algs: ["HS256", "RS256", "none", "ES256"] });
    const hsOnly = await startTestIdp({ path: "hs-idp", algs: ["HS256", "none"] });
    opened.push(mixed, hsOnly);
    expect((await fetchDiscovery(mixed.issuer)).algorithms).toEqual(["RS256", "ES256"]);
    await expect(fetchDiscovery(hsOnly.issuer)).rejects.toThrow(/no asymmetric/);
  });

  it("chooses client_secret_post only when that is all the IdP supports", async () => {
    const post = await startTestIdp({ path: "post-idp", tokenAuth: "post" });
    const basic = await startTestIdp({ path: "basic-idp" });
    opened.push(post, basic);
    expect((await fetchDiscovery(post.issuer)).tokenAuth).toBe("client_secret_post");
    expect((await fetchDiscovery(basic.issuer)).tokenAuth).toBe("client_secret_basic");
  });
});
