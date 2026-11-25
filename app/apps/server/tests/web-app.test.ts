import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { safeAppPath } from "../src/http/web-app.js";
import { config } from "../src/config.js";
import { auth } from "../src/auth/auth.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp } from "./helpers/auth.js";
import { seedFolder, seedNote, seedVault } from "./helpers/seed.js";
import { testAppDeps } from "./helpers/app.js";

/**
 * The server-hosted web app (W2): static files + SPA fallback, browser cookie
 * sessions on the API routes the web client calls, and the shared
 * `/app/after-sign-in` landing step.
 */

const INDEX_HTML = "<!doctype html><html><body><div id=\"root\"></div>web-app-index</body></html>";
const ORIGIN = new URL(config.betterAuthUrl).origin;

let dir: string;
let outside: string;
let app: ReturnType<typeof createApp>;

function get(path: string, headers: Record<string, string> = {}) {
  return app.fetch(new Request(`${ORIGIN}${path}`, { headers }));
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "noam-web-app-"));
  writeFileSync(join(dir, "index.html"), INDEX_HTML);
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-abc123.js"), "console.log('app');");
  writeFileSync(join(dir, "favicon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  // A file whose path collides with an API route must never be served.
  mkdirSync(join(dir, "api"));
  writeFileSync(join(dir, "api", "vaults"), "not-the-api");
  // Symlinks INSIDE the build that point OUTSIDE it: a file link and a
  // directory link. Neither target may ever be served.
  outside = mkdtempSync(join(tmpdir(), "noam-web-outside-"));
  writeFileSync(join(outside, "secret.txt"), "outside-secret");
  symlinkSync(join(outside, "secret.txt"), join(dir, "assets", "leak.js"));
  symlinkSync(outside, join(dir, "linked"));
  // A link that stays inside the build is still fine.
  symlinkSync(join(dir, "favicon.svg"), join(dir, "icon-link.svg"));
  app = createApp(testAppDeps({ webAppDir: dir }));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("web app: static files + SPA fallback", () => {
  it("serves index.html for the app routes", async () => {
    for (const path of ["/", "/sign-in", "/v/team/n/doc-1", "/v/some-vault"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toMatch(/^text\/html/);
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
      expect(await res.text(), path).toContain("web-app-index");
    }
  });

  it("serves built assets with their content type", async () => {
    const js = await get("/assets/index-abc123.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect(await js.text()).toBe("console.log('app');");

    const svg = await get("/favicon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
  });

  it("does not shadow the API, the sync paths, public pages or server pages", async () => {
    const health = await get("/health");
    expect(await health.json()).toEqual({ ok: true });

    const vaults = await get("/api/vaults");
    expect(vaults.status).toBe(401);
    expect(await vaults.text()).not.toContain("not-the-api");

    const unknownApi = await get("/api/does-not-exist");
    expect(unknownApi.status).toBe(404);
    expect(await unknownApi.text()).not.toContain("web-app-index");

    for (const path of ["/sync", "/vault-sync", "/p/not-a-real-token", "/forgot-password", "/invite/nope"]) {
      const res = await get(path);
      expect(await res.text(), path).not.toContain("web-app-index");
    }
    expect((await get("/forgot-password")).status).toBe(200);
  });

  it("404s unknown non-app paths and refuses path traversal", async () => {
    expect((await get("/not-an-app-route")).status).toBe(404);
    expect((await get("/assets/missing.js")).status).toBe(404);
    expect((await get("/assets/%2e%2e/%2e%2e/etc/passwd")).status).toBe(404);
    expect((await get("/..%2f..%2fetc%2fpasswd")).status).toBe(404);
  });

  it("never serves a symlink that resolves outside the build directory", async () => {
    for (const path of ["/assets/leak.js", "/linked/secret.txt"]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("outside-secret");
    }
    const inside = await get("/icon-link.svg");
    expect(inside.status).toBe(200);
    expect(inside.headers.get("content-type")).toBe("image/svg+xml");
  });

  it("serves nothing when no web app directory is configured", async () => {
    const off = createApp(testAppDeps({ webAppDir: null }));
    const res = await off.fetch(new Request(`${ORIGIN}/`));
    expect(res.status).toBe(404);
    const sign = await off.fetch(new Request(`${ORIGIN}/sign-in`));
    expect(sign.status).toBe(404);
  });
});

/** `name=value; name2=value2` from every Set-Cookie on a response. */
function cookieHeader(res: Response): string {
  const all = res.headers.getSetCookie();
  return all.map((c) => c.split(";")[0]).join("; ");
}

describe("web app: browser cookie session", () => {
  const email = "web-reader@example.com";
  const password = "password12345";
  let vaultId: string;
  let docId: string;
  let cookie: string;

  beforeAll(async () => {
    await resetDb();
    const owner = await signUp(email, password, "Web Reader");
    const org = await createOrg(owner, "Team Handbook", "team-handbook");
    vaultId = await seedVault(org.id, "Team Handbook");
    const folder = await seedFolder(vaultId, null, "Guides", "Guides", owner.userId);
    docId = await seedNote(vaultId, folder, "Guides/Welcome.md", owner.userId);

    // The browser's own sign-in: same-origin POST, no bearer anywhere.
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      }),
    );
    expect(res.status).toBe(200);
    cookie = cookieHeader(res);
  });

  it("sign-in by email/password sets an HttpOnly session cookie", async () => {
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email, password }),
      }),
    );
    const session = res.headers.getSetCookie().find((c) => /session_token=/.test(c));
    expect(session).toBeTruthy();
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/SameSite=Lax/i);
  });

  it("the API routes the web client calls accept the cookie alone", async () => {
    const session = await get("/api/auth/get-session", { cookie });
    expect(((await session.json()) as { user: { email: string } }).user.email).toBe(email);

    const vaults = await get("/api/vaults", { cookie });
    expect(vaults.status).toBe(200);
    const vaultRows = ((await vaults.json()) as { vaults: Array<{ id: string }> }).vaults;
    expect(vaultRows.map((v) => v.id)).toEqual([vaultId]);

    const folders = await get(`/api/folders?vaultId=${vaultId}`, { cookie });
    expect(folders.status).toBe(200);
    expect(((await folders.json()) as { folders: Array<{ path: string }> }).folders.map((f) => f.path)).toEqual([
      "Guides",
    ]);

    const notes = await get(`/api/notes?vaultId=${vaultId}`, { cookie });
    expect(notes.status).toBe(200);
    expect(((await notes.json()) as { notes: Array<{ id: string }> }).notes.map((n) => n.id)).toEqual([docId]);

    const methods = await get("/api/auth-methods", { cookie });
    expect(((await methods.json()) as { emailPassword: boolean }).emailPassword).toBe(true);

    const token = await app.fetch(
      new Request(`${ORIGIN}/api/sync-token`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ docId }),
      }),
    );
    expect(token.status).toBe(200);
    expect(((await token.json()) as { docId: string }).docId).toBe(docId);
  });

  it("the same routes refuse a request with no cookie", async () => {
    expect((await get("/api/vaults")).status).toBe(401);
    expect((await get(`/api/notes?vaultId=${vaultId}`)).status).toBe(401);
    expect((await get(`/api/folders?vaultId=${vaultId}`)).status).toBe(401);
    const token = await app.fetch(
      new Request(`${ORIGIN}/api/sync-token`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ docId }),
      }),
    );
    expect(token.status).toBe(401);
    expect(await token.text()).not.toContain("token\":");
  });

  // Better Auth skips its own origin check when NODE_ENV=test (vitest), so a
  // cross-origin POST cannot be refused in-process; `scripts/web-e2e.mjs`
  // proves the refusal against the real server. Here: nothing in our config
  // turns the check off or trusts every origin.
  it("leaves Better Auth's CSRF/origin checks configured on", () => {
    const advanced = (auth.options as { advanced?: { disableCSRFCheck?: boolean; disableOriginCheck?: boolean } })
      .advanced;
    expect(advanced?.disableCSRFCheck).not.toBe(true);
    expect(advanced?.disableOriginCheck).not.toBe(true);
    const trusted = auth.options.trustedOrigins as string[];
    expect(trusted).not.toContain("*");
    expect(trusted).toContain(config.betterAuthUrl);
  });

  describe("GET /app/after-sign-in", () => {
    const land = (query: string, headers: Record<string, string> = {}) =>
      get(`/app/after-sign-in${query}`, headers);

    it("sends a signed-in browser into the app", async () => {
      const res = await land("", { cookie });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
      expect(res.headers.get("cache-control")).toBe("no-store");

      const deep = await land(`?next=${encodeURIComponent("/v/team-handbook/n/abc")}`, { cookie });
      expect(deep.headers.get("location")).toBe("/v/team-handbook/n/abc");
    });

    it("refuses every external or non-app redirect target", async () => {
      for (const next of [
        "https://evil.example/",
        "//evil.example/v/x",
        "/\\evil.example",
        "\\\\evil.example",
        "javascript:alert(1)",
        "/api/vaults",
        "/sign-in",
        "/p/token",
        "http:/evil.example",
      ]) {
        const res = await land(`?next=${encodeURIComponent(next)}`, { cookie });
        expect(res.status, next).toBe(302);
        expect(res.headers.get("location"), next).toBe("/");
      }
    });

    it("sends a browser with no session to /sign-in, keeping a safe next", async () => {
      const res = await land(`?next=${encodeURIComponent("/v/a/n/b")}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`/sign-in?next=${encodeURIComponent("/v/a/n/b")}`);
      const evil = await land(`?next=${encodeURIComponent("https://evil.example")}`);
      expect(evil.headers.get("location")).toBe("/sign-in");
    });
  });
});

describe("safeAppPath", () => {
  it("keeps same-origin app paths and drops everything else", () => {
    expect(safeAppPath("/")).toBe("/");
    expect(safeAppPath("/v/x/n/y?a=1#h")).toBe("/v/x/n/y?a=1#h");
    expect(safeAppPath(undefined)).toBe("/");
    expect(safeAppPath("")).toBe("/");
    expect(safeAppPath("v/x")).toBe("/");
    expect(safeAppPath("//evil.example")).toBe("/");
    expect(safeAppPath("/\\evil.example")).toBe("/");
    expect(safeAppPath("/v/\u0000x")).toBe("/");
    expect(safeAppPath("https://evil.example/v/x")).toBe("/");
    expect(safeAppPath("/api/notes")).toBe("/");
  });
});
