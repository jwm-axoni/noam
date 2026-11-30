import { Hono, type Context } from "hono";
import { pool } from "../../db/pool.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession } from "../session.js";
import { auditByUser, personName, q } from "../../system/audit.js";
import { listScimTokens, mintScimToken, revokeScimToken, verifyScimToken } from "../../scim/tokens.js";
import {
  USERS,
  createGroup,
  createUser,
  deleteGroup,
  deleteUser,
  getGroupResource,
  getUser,
  listGroupResources,
  listUsers,
  patchGroup,
  patchUser,
  replaceGroup,
  replaceUser,
  NOAM_GROUP_EXT,
  SCIM_ERROR_SCHEMA,
  ScimError,
  type ScimDeps,
} from "../../scim/service.js";
import { getGroup, groupMembers, groupStewards, listGroups, lockGroups, setStewards } from "../../groups/store.js";

/**
 * SCIM 2.0 (RFC 7644 subset) at `/scim/v2`, authenticated by an org's SCIM
 * bearer token (`scim_…`, `scim/tokens.ts`). Every resource is scoped to the
 * token's org; an id from another org is a 404.
 *
 *   GET    /scim/v2/ServiceProviderConfig
 *   GET    /scim/v2/Users            ?filter=userName eq "…" | externalId eq "…"
 *   POST   /scim/v2/Users
 *   GET    /scim/v2/Users, one user by id
 *   PUT    /scim/v2/Users, one user by id
 *   PATCH  /scim/v2/Users, one user by id        replace active/userName/externalId/displayName
 *   DELETE /scim/v2/Users, one user by id
 *   GET    /scim/v2/Groups           ?filter=displayName eq "…" | externalId eq "…"
 *   POST   /scim/v2/Groups           kind via `urn:noam:params:scim:schemas:extension:2.0:Group`
 *   GET    /scim/v2/Groups/:id
 *   PUT    /scim/v2/Groups/:id
 *   PATCH  /scim/v2/Groups/:id       add/remove/replace members, replace displayName/externalId
 *   DELETE /scim/v2/Groups/:id
 *
 * Plus session-authenticated management under `/api` (owner/admin only):
 *   POST/GET /api/orgs/:orgId/scim-tokens, DELETE /api/orgs/:orgId/scim-tokens/:id
 *   GET      /api/orgs/:orgId/groups
 *   PUT      /api/orgs/:orgId/groups/:groupId/stewards { userIds }
 */

const SCIM_TYPE = "application/scim+json";
const MAX_COUNT = 200;

function scimJson(c: Context, body: unknown, status = 200) {
  return c.body(JSON.stringify(body), status as 200, { "content-type": SCIM_TYPE });
}

function scimError(c: Context, status: number, detail: string, scimType?: string) {
  return scimJson(
    c,
    { schemas: [SCIM_ERROR_SCHEMA], status: String(status), ...(scimType ? { scimType } : {}), detail },
    status,
  );
}

function paging(c: Context): { startIndex: number; count: number } {
  const start = Number.parseInt(c.req.query("startIndex") ?? "1", 10);
  const count = Number.parseInt(c.req.query("count") ?? "100", 10);
  return {
    startIndex: Number.isFinite(start) && start >= 1 ? start : 1,
    count: Number.isFinite(count) && count >= 0 ? Math.min(count, MAX_COUNT) : 100,
  };
}

async function body(c: Context): Promise<Record<string, unknown>> {
  const parsed = await c.req.json().catch(() => null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ScimError(400, "Body must be a JSON object", "invalidSyntax");
  }
  return parsed as Record<string, unknown>;
}

type Vars = { Variables: { orgId: string } };

export function createScimRoutes(deps: ScimDeps): Hono<Vars> {
  const app = new Hono<Vars>();

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    const orgId = m ? await verifyScimToken(m[1]) : null;
    if (!orgId) return scimError(c, 401, "A valid SCIM bearer token is required");
    c.set("orgId", orgId);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ScimError) return scimError(c, err.status, err.message, err.scimType);
    console.error("[scim]", err);
    return scimError(c, 500, "Internal error");
  });

  app.get("/ServiceProviderConfig", (c) =>
    scimJson(c, {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_COUNT },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        { type: "oauthbearertoken", name: "Bearer token", description: "Org SCIM token (scim_…)" },
      ],
      extensions: [NOAM_GROUP_EXT],
    }),
  );

  app.get("/Users", async (c) => {
    const { startIndex, count } = paging(c);
    return scimJson(c, await listUsers(c.get("orgId"), c.req.query("filter"), startIndex, count));
  });
  app.post("/Users", async (c) => scimJson(c, await createUser(deps, c.get("orgId"), await body(c)), 201));
  app.get(`${USERS}/:id`, async (c) => scimJson(c, await getUser(c.get("orgId"), c.req.param("id"))));
  app.put(`${USERS}/:id`, async (c) =>
    scimJson(c, await replaceUser(deps, c.get("orgId"), c.req.param("id"), await body(c))),
  );
  app.patch(`${USERS}/:id`, async (c) =>
    scimJson(c, await patchUser(deps, c.get("orgId"), c.req.param("id"), await body(c))),
  );
  app.delete(`${USERS}/:id`, async (c) => {
    await deleteUser(deps, c.get("orgId"), c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/Groups", async (c) => {
    const { startIndex, count } = paging(c);
    return scimJson(c, await listGroupResources(c.get("orgId"), c.req.query("filter"), startIndex, count));
  });
  app.post("/Groups", async (c) => scimJson(c, await createGroup(deps, c.get("orgId"), await body(c)), 201));
  app.get("/Groups/:id", async (c) => scimJson(c, await getGroupResource(c.get("orgId"), c.req.param("id"))));
  app.put("/Groups/:id", async (c) =>
    scimJson(c, await replaceGroup(deps, c.get("orgId"), c.req.param("id"), await body(c))),
  );
  app.patch("/Groups/:id", async (c) =>
    scimJson(c, await patchGroup(deps, c.get("orgId"), c.req.param("id"), await body(c))),
  );
  app.delete("/Groups/:id", async (c) => {
    await deleteGroup(deps, c.get("orgId"), c.req.param("id"));
    return c.body(null, 204);
  });

  return app;
}

/** Owner/admin management of SCIM tokens, groups and department stewards. */
export function createGroupAdminRoutes(): Hono {
  const app = new Hono();

  async function adminGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") as string;
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Unknown workspace" }, 404);
    if (role !== "owner" && role !== "admin") return c.json({ error: "Owner or admin only" }, 403);
    return { userId: session.userId, orgId };
  }

  app.post("/orgs/:orgId/scim-tokens", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const b = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 100) : "SCIM";
    const minted = await mintScimToken(gate.orgId, gate.userId, name);
    await auditByUser(gate.userId, {
      orgId: gate.orgId,
      area: "sign_in",
      action: "scim_token.create",
      summary: `Created directory sync (SCIM) token ${q(name)}`,
      target: { type: "scim_token", id: minted.id },
      details: { prefix: minted.tokenPrefix },
    });
    // The plaintext is returned exactly once; only its sha256 is stored.
    return c.json({ id: minted.id, name, token: minted.token, tokenPrefix: minted.tokenPrefix }, 201);
  });

  app.get("/orgs/:orgId/scim-tokens", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json({ tokens: await listScimTokens(gate.orgId) });
  });

  app.delete("/orgs/:orgId/scim-tokens/:id", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const ok = await revokeScimToken(gate.orgId, c.req.param("id"));
    if (ok) {
      await auditByUser(gate.userId, {
        orgId: gate.orgId,
        area: "sign_in",
        action: "scim_token.revoke",
        summary: "Revoked a directory sync (SCIM) token",
        target: { type: "scim_token", id: c.req.param("id") },
      });
    }
    return ok ? c.json({ revoked: c.req.param("id") }) : c.json({ error: "Token not found" }, 404);
  });

  app.get("/orgs/:orgId/groups", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const groups = await listGroups(gate.orgId);
    return c.json({
      groups: await Promise.all(
        groups.map(async (g) => ({
          id: g.id,
          name: g.name,
          kind: g.kind,
          externalId: g.external_id,
          members: (await groupMembers(g.id)).map((m) => m.user_id),
          stewards: g.kind === "department" ? await groupStewards(g.id) : [],
        })),
      ),
    });
  });

  // Replace a department's stewards. Stewardship confers share MANAGEMENT on
  // content granted to the department (`shares.ts canManage`), never read
  // access, so changing it kicks nobody.
  app.put("/orgs/:orgId/groups/:groupId/stewards", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const group = await getGroup(gate.orgId, c.req.param("groupId"));
    if (!group) return c.json({ error: "Unknown group" }, 404);
    if (group.kind !== "department") return c.json({ error: "Only a department has stewards" }, 400);
    const b = (await c.req.json().catch(() => ({}))) as { userIds?: unknown };
    if (!Array.isArray(b.userIds) || !b.userIds.every((u) => typeof u === "string")) {
      return c.json({ error: "userIds (string[]) required" }, 400);
    }
    const userIds = b.userIds as string[];
    const { rows } = await pool.query<{ userId: string }>(
      `SELECT "userId" FROM member WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
      [gate.orgId, userIds],
    );
    const members = new Set(rows.map((r) => r.userId));
    const outsiders = userIds.filter((u) => !members.has(u));
    if (outsiders.length) return c.json({ error: "Stewards must be workspace members", outsiders }, 400);
    const client = await pool.connect();
    let notInDepartment: string[] = [];
    try {
      await client.query("BEGIN");
      await lockGroups(client, [group.id]);
      notInDepartment = await setStewards(client, group, userIds);
      await client.query(notInDepartment.length ? "ROLLBACK" : "COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (notInDepartment.length) {
      return c.json(
        { error: "Stewards must be members of the department", code: "not_in_department", outsiders: notInDepartment },
        400,
      );
    }
    const stewards = await groupStewards(group.id);
    const names = await Promise.all(stewards.map((u) => personName(u)));
    await auditByUser(gate.userId, {
      orgId: gate.orgId,
      area: "groups",
      action: "stewards.set",
      summary: names.length
        ? `Set the stewards of ${q(group.name)} to ${names.join(", ")}`.slice(0, 480)
        : `Removed every steward of ${q(group.name)}`,
      target: { type: "group", id: group.id },
      details: { stewards },
    });
    return c.json({ groupId: group.id, stewards });
  });

  return app;
}
