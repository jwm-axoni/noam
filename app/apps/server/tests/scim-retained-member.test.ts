import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { addMembers, groupMembers as rows, insertGroup, replaceMembers } from "../src/groups/store.js";

const groupMembers = async (id: string) => (await rows(id)).map((r) => r.user_id);
import { resetDb } from "./helpers/db.js";
import { signUp } from "./helpers/auth.js";
import { seedMember, seedOrg } from "./helpers/seed.js";

/**
 * PR #58: a department rewrite must not pull a member it merely kept from its
 * snapshot back out of a department they moved to meanwhile. Codex's case: a
 * PATCH adds Y to department B, which holds X; X's move to C commits after B's
 * membership snapshot; the rewrite then re-inserted X into B (deleting C)
 * without locking or kicking X.
 */
describe("replaceMembers and a concurrently moved member", () => {
  beforeEach(resetDb);
  afterAll(() => pool.end());

  it("keeps the moved member in their new department and adds only the changed user", async () => {
    const x = await signUp("x-retained@example.com");
    const y = await signUp("y-retained@example.com");
    const org = await seedOrg("Sample Co", "sample-co-retained");
    await seedMember(org, x.userId, "member");
    await seedMember(org, y.userId, "member");
    const b = await insertGroup(pool, org, { name: "Sales", kind: "department" });
    const c = await insertGroup(pool, org, { name: "HR", kind: "department" });
    await addMembers(pool, b, [x.userId]);

    // The PATCH's snapshot of B is [X]; it will write [X, Y] and changes only Y.
    const snapshot = await groupMembers(b.id);
    expect(snapshot).toEqual([x.userId]);

    // X's move to C commits before the PATCH applies.
    await addMembers(pool, c, [x.userId]);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await replaceMembers(client, b, [...snapshot, y.userId], [y.userId]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    expect(await groupMembers(b.id)).toEqual([y.userId]);
    expect(await groupMembers(c.id)).toEqual([x.userId]);
  });

  it("still adds a user the write changes, and keeps a retained member who never left", async () => {
    const x = await signUp("x2-retained@example.com");
    const y = await signUp("y2-retained@example.com");
    const org = await seedOrg("Sample Co", "sample-co-retained-2");
    await seedMember(org, x.userId, "member");
    await seedMember(org, y.userId, "member");
    const b = await insertGroup(pool, org, { name: "Sales", kind: "department" });
    await addMembers(pool, b, [x.userId]);

    await replaceMembers(pool, b, [x.userId, y.userId], [y.userId]);
    expect((await groupMembers(b.id)).sort()).toEqual([x.userId, y.userId].sort());
  });
});
