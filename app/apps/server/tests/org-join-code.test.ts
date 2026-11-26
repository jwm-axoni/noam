import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { recordingAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp } from "./helpers/auth.js";

// GET /api/orgs/:orgId/join-code: the org-scoped twin of /api/orgs/join-code,
// so a page can read one vault's code without switching the session's active
// vault (which raced with other tabs and requests).

const rec = recordingAppDeps();
const app = createApp(rec.deps);

function get(path: string, token: string | null) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return app.fetch(new Request(`http://local${path}`, { headers }));
}

async function code(path: string, token: string): Promise<string> {
  const res = await get(path, token);
  expect(res.status).toBe(200);
  return ((await res.json()) as { code: string }).code;
}

describe("GET /api/orgs/:orgId/join-code", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  it("answers for the vault in the path, whichever vault is active", async () => {
    const owner = await signUp("owner@ojc1.test");
    const { id: a } = await createOrg(owner, "Alpha", "alpha-ojc1");
    const { id: b } = await createOrg(owner, "Beta", "beta-ojc1");

    const codeA = await code(`/api/orgs/${a}/join-code`, owner.token);
    const codeB = await code(`/api/orgs/${b}/join-code`, owner.token);
    expect(codeA).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(codeB).not.toBe(codeA);

    // Stable, and the same code the active-vault route hands out for that vault.
    expect(await code(`/api/orgs/${a}/join-code`, owner.token)).toBe(codeA);
    const { rows } = await pool.query("SELECT organization_id, code FROM org_join_codes ORDER BY code");
    expect(rows.map((r) => r.code).sort()).toEqual([codeA, codeB].sort());
    const active = await code("/api/orgs/join-code", owner.token);
    expect([codeA, codeB]).toContain(active);
  });

  it("is owner/admin only: a member gets 403, a stranger 404, nobody 401", async () => {
    const owner = await signUp("owner@ojc2.test");
    const { id: org } = await createOrg(owner, "Acme", "acme-ojc2");
    const value = await code(`/api/orgs/${org}/join-code`, owner.token);

    const member = await signUp("member@ojc2.test");
    const joined = await app.fetch(
      new Request("http://local/api/orgs/join", {
        method: "POST",
        headers: { authorization: `Bearer ${member.token}`, "content-type": "application/json" },
        body: JSON.stringify({ code: value }),
      }),
    );
    expect(joined.status).toBe(200);
    expect((await get(`/api/orgs/${org}/join-code`, member.token)).status).toBe(403);

    const stranger = await signUp("stranger@ojc2.test");
    expect((await get(`/api/orgs/${org}/join-code`, stranger.token)).status).toBe(404);
    expect((await get(`/api/orgs/${org}/join-code`, null)).status).toBe(401);
  });

  it("an admin reads it too", async () => {
    const owner = await signUp("owner@ojc3.test");
    const { id: org } = await createOrg(owner, "Acme", "acme-ojc3");
    const admin = await signUp("admin@ojc3.test");
    await pool.query(
      `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'admin', now())`,
      [`m-${admin.userId}`, org, admin.userId],
    );
    expect(await code(`/api/orgs/${org}/join-code`, admin.token)).toMatch(/^[A-Z2-9]{8}$/);
  });
});

afterAll(async () => {
  await pool.end();
});
