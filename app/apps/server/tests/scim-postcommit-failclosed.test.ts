import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// The resolver, passed through except for one switch: once armed, a call made
// WITHOUT a db argument throws. `withAccessChange` resolves its prior state on
// the transaction's client and its post-commit state on the pool (no
// argument), so arming it fails exactly the post-commit comparison.
const ctl = vi.hoisted(() => ({ armed: false }));
vi.mock("../src/permissions/resolver.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/permissions/resolver.js")>();
  return {
    ...real,
    effectivePermission: (...args: Parameters<typeof real.effectivePermission>) => {
      if (ctl.armed && args[2] === undefined) throw new Error("injected: resolver unavailable");
      return real.effectivePermission(...args);
    },
  };
});

import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { USERS } from "../src/scim/service.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp } from "./helpers/auth.js";
import { seedFolder, seedGroupShare, seedMember, seedNote, seedOrg, seedVault, sealVault } from "./helpers/seed.js";

/**
 * PR #58 fix round 3 (Codex P1): the membership write is committed before the
 * narrowing comparison runs. If that comparison throws, the affected users
 * must still be kicked and `acl-changed` still broadcast — a retry sees no
 * change and would never kick.
 */

const userKicks: Array<{ vaultId: string; docId: string; userId: string }> = [];
const rec = recordingAppDeps({
  disconnectUserDoc: (vaultId, docId, userId) => userKicks.push({ vaultId, docId, userId }),
});
const app = createApp(rec.deps);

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
});
beforeEach(async () => {
  await resetDb();
  rec.reset();
  userKicks.length = 0;
  ctl.armed = false;
});

describe("a failure after the commit fails closed", () => {
  it("kicks the removed member off every candidate doc and broadcasts acl-changed", async () => {
    const owner = await signUp("owner-fc@example.com");
    const org = await seedOrg("Sample Co", "sample-co-fc");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await sealVault(org);
    const token = (
      await (
        await app.fetch(
          new Request(`http://local/api/orgs/${org}/scim-tokens`, {
            method: "POST",
            headers: authHeaders(owner),
            body: JSON.stringify({ name: "IdP" }),
          }),
        )
      ).json()
    ).token as string;
    const u = (await (await scim(token, "POST", USERS, { userName: "hr@example.com", emails: [{ value: "hr@example.com" }] })).json())
      .id as string;
    const folder = await seedFolder(vault, null, "HR", "HR");
    const note = await seedNote(vault, folder, "HR/Salaries.md");
    const g = (await (await scim(token, "POST", "/Groups", { displayName: "HR", members: [{ value: u }] })).json()).id as string;
    await seedGroupShare(org, "folder", folder, g, "edit");
    rec.reset();
    userKicks.length = 0;

    ctl.armed = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await scim(token, "PATCH", `/Groups/${g}`, {
      Operations: [{ op: "remove", path: `members[value eq "${u}"]` }],
    });
    ctl.armed = false;
    errors.mockRestore();

    // The write itself happened (and is reported as such)...
    expect(res.status).toBe(200);
    const { rows } = await pool.query("SELECT 1 FROM group_members WHERE user_id = $1", [u]);
    expect(rows).toHaveLength(0);
    // ...and the failed comparison did not cost the kick or the broadcast.
    expect(userKicks).toContainEqual({ vaultId: vault, docId: note, userId: u });
    expect(rec.aclBroadcasts).toContain(vault);
  });
});
