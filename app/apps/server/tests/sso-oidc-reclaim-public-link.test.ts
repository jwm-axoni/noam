import { afterAll, beforeAll, expect, it } from "vitest";
import type { Hono } from "hono";
import { startTestIdp, type TestIdp } from "./helpers/test-idp.js";
import { CookieJar, runSso } from "./helpers/sso-flow.js";

let idp: TestIdp;
let app: Hono;
let ORIGIN: string;

beforeAll(async () => {
  idp = await startTestIdp({ path: "reclaim-public-link" });
  process.env.OIDC_ISSUER = idp.issuer;
  process.env.OIDC_CLIENT_ID = idp.clientId;
  process.env.OIDC_CLIENT_SECRET = idp.clientSecret;
  const { config } = await import("../src/config.js");
  ORIGIN = new URL(config.betterAuthUrl).origin;
  const { createApp } = await import("../src/http/app.js");
  const { testAppDeps, memoryDocWriter } = await import("./helpers/app.js");
  const dw = memoryDocWriter();
  (globalThis as any).__dw = dw;
  app = createApp(testAppDeps({ webAppDir: null, docWriter: dw }));
});
afterAll(async () => {
  await idp?.close();
  for (const k of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]) delete process.env[k];
});

it("an SSO reclaim revokes every public link the earlier registrant minted", async () => {
  const { resetDb } = await import("./helpers/db.js");
  const { signUp, createOrg, authHeaders } = await import("./helpers/auth.js");
  const { seedMember, seedVault, seedVaultGrant, seedNote } = await import("./helpers/seed.js");
  await resetDb();
  const admin = await signUp("admin@corp.test");
  const org = await createOrg(admin, "Corp", `corp-${Date.now()}`);
  const vault = await seedVault(org.id);
  await seedVaultGrant(org.id, "edit");
  const docId = await seedNote(vault, null, "secret.md");
  (globalThis as any).__dw.store.set(docId, "# Corp secret");
  // Squatter registers the victim's address; SCIM/admin later adds that "user" to the company org.
  const squatter = await signUp("alex@example.com", "attacker-pass-123");
  await seedMember(org.id, squatter.userId, "member");
  const { pool } = await import("./helpers/db.js");
  await pool.query("UPDATE notes SET created_by = $1 WHERE id = $2", [squatter.userId, docId]);
  const minted = await app.fetch(new Request(`${ORIGIN}/api/notes/${docId}/public-link`, { method: "POST", headers: authHeaders(squatter) }));
  expect(minted.status).toBe(201);
  const { token } = (await minted.json()) as { token: string };
  // Real Alex reclaims via SSO.
  idp.user = { sub: "idp-alex", email: "alex@example.com", email_verified: true, name: "Alex" };
  const run = await runSso(app, ORIGIN, "/api/auth/sso/oidc/start", new CookieJar());
  expect(run.callback!.status).toBe(302);
  (globalThis as any).__dw.store.set(docId, "# Alex wrote this AFTER reclaim");
  // The squatter's unauthenticated capability is gone with the reclaim.
  const page = await app.fetch(new Request(`${ORIGIN}/p/${token}`));
  expect(page.status).not.toBe(200);
  expect((await page.text()).includes("AFTER reclaim")).toBe(false);
  const { rows } = await pool.query("SELECT 1 FROM public_links WHERE created_by = $1", [squatter.userId]);
  expect(rows).toHaveLength(0);
});
