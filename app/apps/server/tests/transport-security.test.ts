import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  HSTS_VALUE,
  isLoopbackHost,
  publicUrlProblem,
  securityHeaders,
} from "../src/http/transport-security.js";

// Transport security: production refuses a plain-http public address, and
// every response carries HSTS (over https) plus the baseline headers. Pure, no
// database.

describe("isLoopbackHost", () => {
  it.each(["localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "127.8.9.10", "[::1]", "::1"])(
    "%s is loopback",
    (h) => expect(isLoopbackHost(h)).toBe(true),
  );
  it.each(["example.com", "192.168.1.5", "10.0.0.1", "localhost.example.com", "128.0.0.1", "0.0.0.0"])(
    "%s is not",
    (h) => expect(isLoopbackHost(h)).toBe(false),
  );
});

describe("publicUrlProblem", () => {
  const prod = { production: true, allowInsecureHttp: false };

  it("accepts https in production", () => {
    expect(publicUrlProblem("https://notes.example.com", prod)).toBeNull();
    expect(publicUrlProblem("https://intranet.example.com/noam", prod)).toBeNull();
  });

  it("refuses plain http off loopback in production", () => {
    for (const url of ["http://notes.example.com", "http://192.168.1.5:3010", "http://0.0.0.0:3010"]) {
      const p = publicUrlProblem(url, prod);
      expect(p).toMatch(/plain http/);
      expect(p).toMatch(/ALLOW_INSECURE_HTTP/);
    }
  });

  it("allows loopback http in production (nothing leaves the machine)", () => {
    expect(publicUrlProblem("http://localhost:3010", prod)).toBeNull();
    expect(publicUrlProblem("http://127.0.0.1:4000", prod)).toBeNull();
    expect(publicUrlProblem("http://[::1]:3010", prod)).toBeNull();
  });

  it("allows plain http with the explicit opt-out, and outside production", () => {
    expect(publicUrlProblem("http://notes.example.com", { production: true, allowInsecureHttp: true })).toBeNull();
    expect(publicUrlProblem("http://notes.example.com", { production: false, allowInsecureHttp: false })).toBeNull();
  });

  it("refuses something that is not an http(s) URL in production, and leaves dev alone", () => {
    expect(publicUrlProblem("notes.example.com", prod)).toMatch(/not a valid URL/);
    expect(publicUrlProblem("ftp://notes.example.com", prod)).toMatch(/http\(s\)/);
    const dev = { production: false, allowInsecureHttp: false };
    expect(publicUrlProblem("localhost:3010", dev)).toBeNull();
  });
});

function appFor(publicUrl: string): Hono {
  const app = new Hono();
  app.use("*", securityHeaders(publicUrl));
  app.get("/api/thing", (c) => c.json({ ok: true }));
  app.get("/own", (c) => {
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "SAMEORIGIN");
    return c.text("own");
  });
  app.get("/p/:token", (c) => {
    c.header("Referrer-Policy", "no-referrer");
    return c.html("<p>public</p>");
  });
  // A Response built outside Hono whose headers are immutable.
  app.get("/redirect", () => Response.redirect("https://notes.example.com/elsewhere", 302));
  return app;
}

describe("securityHeaders", () => {
  it("sends HSTS and the baseline headers when the public address is https", async () => {
    const res = await appFor("https://notes.example.com").request("/api/thing");
    expect(res.status).toBe(200);
    expect(res.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(await res.json()).toEqual({ ok: true });
  });

  it("sends no HSTS over a plain-http public address (a browser would ignore it)", async () => {
    const res = await appFor("http://localhost:3010").request("/api/thing");
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("keeps a header a route set itself", async () => {
    const res = await appFor("https://notes.example.com").request("/own");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
  });

  it("leaves the public page frameable and keeps its no-referrer", async () => {
    const res = await appFor("https://notes.example.com").request("/p/abc");
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
  });

  it("sets headers on a response whose headers are immutable", async () => {
    const res = await appFor("https://notes.example.com").request("/redirect");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://notes.example.com/elsewhere");
    expect(res.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("config refuses a plain-http public address in production", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    vi.resetModules();
  });

  async function load(env: Record<string, string>) {
    vi.resetModules();
    Object.assign(process.env, { JWT_SECRET: "a-real-secret-for-this-test-only-xyz", ...env });
    return import("../src/config.js");
  }

  it("throws at startup for http off loopback", async () => {
    await expect(load({ NODE_ENV: "production", BETTER_AUTH_URL: "http://notes.example.com" })).rejects.toThrow(
      /plain http/,
    );
  });

  it("starts with https, with loopback, and with the explicit opt-out", async () => {
    const a = await load({ NODE_ENV: "production", BETTER_AUTH_URL: "https://notes.example.com" });
    expect(a.config.betterAuthUrl).toBe("https://notes.example.com");
    const b = await load({ NODE_ENV: "production", BETTER_AUTH_URL: "http://127.0.0.1:3010" });
    expect(b.config.betterAuthUrl).toBe("http://127.0.0.1:3010");
    const c = await load({
      NODE_ENV: "production",
      BETTER_AUTH_URL: "http://notes.example.com",
      ALLOW_INSECURE_HTTP: "on",
    });
    expect(c.config.betterAuthUrl).toBe("http://notes.example.com");
  });
});
