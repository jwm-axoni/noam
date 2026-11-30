import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { config } from "../src/config.js";
import { oidcConfig } from "../src/auth/auth.js";
import { resolveOidcConfig } from "../src/auth/oidc.js";
import { testAppDeps } from "./helpers/app.js";

/**
 * With no OIDC_* env (the default for every other suite), workforce SSO does
 * not exist: no routes, nothing in /api/auth-methods. Plus the config resolver.
 */

const ORIGIN = new URL(config.betterAuthUrl).origin;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(testAppDeps({ webAppDir: null }));
});

describe("OIDC disabled", () => {
  it("is off when the env is unset", () => {
    expect(oidcConfig).toBeNull();
  });

  it("omits oidc from /api/auth-methods", async () => {
    const body = (await (await app.fetch(new Request(`${ORIGIN}/api/auth-methods`))).json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("oidc");
    expect(body.emailPassword).toBe(true);
  });

  it("registers no SSO routes", async () => {
    for (const path of [
      "/api/auth/sso/oidc/start",
      "/api/auth/sso/oidc/initiate?iss=http%3A%2F%2F127.0.0.1%3A1%2Fidp",
      "/api/auth/sso/oidc/callback?code=x&state=y",
    ]) {
      const res = await app.fetch(new Request(`${ORIGIN}${path}`));
      expect(res.status, path).toBe(404);
    }
  });
});

describe("resolveOidcConfig", () => {
  const base = { betterAuthUrl: "http://localhost:3010/" };
  const full = { ...base, oidcIssuer: "http://127.0.0.1:9/idp", oidcClientId: "c", oidcClientSecret: "s" };

  it("is null with nothing set and throws on a partial set", () => {
    expect(resolveOidcConfig(base)).toBeNull();
    expect(() => resolveOidcConfig({ ...base, oidcIssuer: "http://127.0.0.1:9/idp" })).toThrow(
      /OIDC_CLIENT_ID, OIDC_CLIENT_SECRET/,
    );
    expect(() => resolveOidcConfig({ ...full, oidcIssuer: "not a url" })).toThrow(/OIDC_ISSUER/);
    // `#` would make the `<issuer>#<sub>` account id ambiguous.
    expect(() => resolveOidcConfig({ ...full, oidcIssuer: "http://127.0.0.1:9/idp#" })).toThrow(/fragment/);
  });

  it("refuses a plain-http issuer off loopback in production", () => {
    const prod = { ...full, production: true };
    expect(() => resolveOidcConfig({ ...prod, oidcIssuer: "http://idp.example.com" })).toThrow(/must be https/);
    expect(resolveOidcConfig({ ...prod, oidcIssuer: "https://idp.example.com" })).not.toBeNull();
    expect(resolveOidcConfig(prod)).not.toBeNull(); // http://127.0.0.1 is loopback
    expect(resolveOidcConfig({ ...full, oidcIssuer: "http://idp.example.com", production: false })).not.toBeNull();
    expect(
      resolveOidcConfig({ ...prod, oidcIssuer: "http://idp.example.com", allowInsecureHttp: true }),
    ).not.toBeNull();
  });

  it("defaults the display name, scopes and JIT, and always asks for openid", () => {
    expect(resolveOidcConfig(full)).toMatchObject({
      displayName: "Single sign-on",
      scopes: ["openid", "email", "profile"],
      jit: false,
      appBaseUrl: "http://localhost:3010",
    });
    expect(resolveOidcConfig({ ...full, oidcScopes: "email groups" })!.scopes).toEqual(["openid", "email", "groups"]);
    expect(resolveOidcConfig({ ...full, oidcJit: "true" })!.jit).toBe(true);
    expect(() => resolveOidcConfig({ ...full, oidcJit: "yes please" })).toThrow(/OIDC_JIT/);
    expect(resolveOidcConfig(full)!.linkUnverified).toBe("reclaim");
    expect(resolveOidcConfig({ ...full, oidcLinkUnverified: "reclaim" })!.linkUnverified).toBe("reclaim");
    expect(resolveOidcConfig({ ...full, oidcLinkUnverified: "Refuse" })!.linkUnverified).toBe("refuse");
    expect(() => resolveOidcConfig({ ...full, oidcLinkUnverified: "maybe" })).toThrow(/OIDC_LINK_UNVERIFIED/);
  });
});
