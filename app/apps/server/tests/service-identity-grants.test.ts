import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * `GET /api/orgs/:orgId/service-identities/:id/grants`: what a service
 * identity reaches through its agent participant's Access grants (migration
 * 041), named for the admin, so the web's "Can reach" never under-reports.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);

afterAll(async () => {
  await pool.end();
});

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function agentShare(org: string, id: string, type: string, resource: string, permission: string) {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, $3, $4, 'agent', $5, $6)`,
    [`${id}-${resource}`, org, type, resource, id, permission],
  );
}

describe("service identity grants", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  it("lists the agent's folder, note and vault grants by name, for owners and admins only", async () => {
    const owner = await signUp("owner@example.com");
    const admin = await signUp("admin@example.com");
    const member = await signUp("member@example.com");
    const stranger = await signUp("stranger@example.com");
    const org = await seedOrg("Sample Co", "sample-co-grants");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, admin.userId, "admin");
    await seedMember(org, member.userId, "member");
    const vault = await seedVault(org);
    const hr = await seedFolder(vault, null, "HR", "HR");
    const note = await seedNote(vault, null, "Handbook.md");

    const created = await req(owner, "POST", `/api/orgs/${org}/service-identities`, { name: "Helper", maxPermission: "view" });
    expect(created.status).toBe(201);
    const svc = (await created.json()) as { id: string; participantId: string };
    const path = `/api/orgs/${org}/service-identities/${svc.id}/grants`;

    expect(await (await req(owner, "GET", path)).json()).toEqual({ grants: [] });

    await agentShare(org, svc.participantId, "folder", hr, "edit");
    await agentShare(org, svc.participantId, "file", note, "view");
    await agentShare(org, svc.participantId, "vault", org, "view");

    const res = await req(admin, "GET", path);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { grants: Array<Record<string, unknown>> };
    expect(body.grants).toEqual(
      expect.arrayContaining([
        { resourceType: "folder", resourceId: hr, permission: "edit", name: "HR" },
        { resourceType: "file", resourceId: note, permission: "view", name: "Handbook.md" },
        { resourceType: "vault", resourceId: org, permission: "view", name: "Sample Co" },
      ]),
    );
    expect(body.grants).toHaveLength(3);

    expect((await req(member, "GET", path)).status).toBe(403);
    expect((await req(stranger, "GET", path)).status).toBe(404);
    expect((await req(owner, "GET", `/api/orgs/${org}/service-identities/nope/grants`)).status).toBe(404);

    // A revoked identity reaches nothing (its agent's shares are deleted too).
    expect((await req(owner, "DELETE", `/api/orgs/${org}/service-identities/${svc.id}`)).status).toBe(200);
    expect(await (await req(owner, "GET", path)).json()).toEqual({ grants: [] });
  });

  it("never names a resource of another org", async () => {
    const owner = await signUp("owner@example.com");
    const org = await seedOrg("Sample Co", "sample-co-a");
    const other = await seedOrg("Other Co", "other-co-b");
    await seedMember(org, owner.userId, "owner");
    const otherVault = await seedVault(other);
    const secret = await seedFolder(otherVault, null, "Secret", "Secret");
    const created = await req(owner, "POST", `/api/orgs/${org}/service-identities`, { name: "Helper", maxPermission: "view" });
    const svc = (await created.json()) as { id: string; participantId: string };
    await agentShare(org, svc.participantId, "folder", secret, "view");
    const body = (await (await req(owner, "GET", `/api/orgs/${org}/service-identities/${svc.id}/grants`)).json()) as {
      grants: Array<{ name: string | null }>;
    };
    expect(body.grants.map((g) => g.name)).toEqual([null]);
  });
});
