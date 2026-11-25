import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// A tiny pool, set before `db/pool.ts` is imported: the defect this pins is a
// transaction that holds one connection and asks the pool for a second, so
// more concurrent requests than PG_POOL_MAX each hold one and wait forever.
const prevPoolMax = vi.hoisted(() => {
  const prev = process.env.PG_POOL_MAX;
  process.env.PG_POOL_MAX = "3";
  return prev;
});

import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { USERS } from "../src/scim/service.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp } from "./helpers/auth.js";
import { seedFolder, seedGroupShare, seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * PR #58 fix round 2, P1: `withAccessChange` resolved prior permissions on
 * the POOL while holding its own transaction's connection (and SCIM PATCH
 * checked member ids on the pool inside the same transaction). With more
 * concurrent membership writes than the pool has connections, every one of
 * them held a connection and waited for another, until all timed out.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const N = 8;

function scim(token: string, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local/scim/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

afterAll(async () => {
  await pool.end();
  if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX;
  else process.env.PG_POOL_MAX = prevPoolMax;
});
beforeEach(async () => {
  await resetDb();
  rec.reset();
});

describe("concurrent SCIM membership writes on a pool smaller than the request count", () => {
  it(`all ${N} PATCHes finish (pool max 3)`, async () => {
    expect(pool.options.max).toBe(3);
    const owner = await signUp("owner-dl@example.com");
    const org = await seedOrg("Sample Co", "sample-co-dl");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    const tokenRes = await app.fetch(
      new Request(`http://local/api/orgs/${org}/scim-tokens`, {
        method: "POST",
        headers: authHeaders(owner),
        body: JSON.stringify({ name: "IdP" }),
      }),
    );
    const token = (await tokenRes.json()).token as string;

    // One group per request, each granted a folder with a note, so every
    // PATCH has (user, doc) pairs to resolve inside its transaction.
    const work: Array<{ group: string; user: string }> = [];
    for (let i = 0; i < N; i++) {
      const u = await scim(token, "POST", USERS, { userName: `u${i}@example.com`, emails: [{ value: `u${i}@example.com` }] });
      const user = (await u.json()).id as string;
      const g = await scim(token, "POST", "/Groups", { displayName: `Team ${i}` });
      const group = (await g.json()).id as string;
      const folder = await seedFolder(vault, null, `Team${i}`, `Team${i}`);
      await seedNote(vault, folder, `Team${i}/Plan.md`);
      await seedGroupShare(org, "folder", folder, group, "edit");
      work.push({ group, user });
    }

    const results = await Promise.all(
      work.map(({ group, user }) =>
        scim(token, "PATCH", `/Groups/${group}`, {
          Operations: [{ op: "add", path: "members", value: [{ value: user }] }],
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(N).fill(200));
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM group_members");
    expect(rows[0].n).toBe(N);
  }, 60_000);
});
