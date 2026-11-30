import { Hono } from "hono";
import type { Context } from "hono";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession } from "../session.js";
import { auditByUser, q } from "../../system/audit.js";
import { inPersonalSpace, resourceLabel } from "../../system/describe.js";
import { readAllowlist } from "../../egress/policy.js";
import {
  ServiceIdentityError,
  createServiceIdentity,
  findServiceIdentity,
  listServiceIdentities,
  listServiceTokens,
  mintServiceToken,
  revokeServiceIdentity,
  revokeServiceToken,
  updateServiceIdentity,
} from "../../mcp/service-tokens.js";
import type { LiveConnection } from "../../sync/hocuspocus.js";
import { loadAgentGrants } from "../../permissions/agent-grants.js";
import { ancestorFolderIds } from "../../permissions/resolver.js";
import { personalSpaceOwner } from "../../permissions/personal-spaces.js";

/**
 * Owner/admin routes for managed spaces, the egress allowlist, the egress
 * audit, service identities and the org activity view (S3c). The web's Vault
 * settings pages (Managed spaces, Service identities, Egress allowlist) read them.
 *
 *   GET    /orgs/:orgId/managed-folders
 *   PUT    /orgs/:orgId/managed-folders/:folderId   {ownerGroupId?, allowedModels?, allowedTools?}
 *   DELETE /orgs/:orgId/managed-folders/:folderId
 *   GET    /orgs/:orgId/egress-allowlist
 *   PUT    /orgs/:orgId/egress-allowlist             {models: string[], tools: string[]} (replaces)
 *   GET    /orgs/:orgId/egress-audit?limit=
 *   GET    /orgs/:orgId/service-identities
 *   POST   /orgs/:orgId/service-identities           {name, maxPermission, groupId?, folderIds?}
 *   PATCH  /orgs/:orgId/service-identities/:id       {maxPermission?, groupId?, folderIds?}
 *   DELETE /orgs/:orgId/service-identities/:id       (revoke: identity, tokens, participant)
 *   GET    /orgs/:orgId/service-identities/:id/grants (its agent's Access grants, named)
 *   GET    /orgs/:orgId/service-identities/:id/tokens
 *   POST   /orgs/:orgId/service-identities/:id/tokens {model, tool?, name?} → plaintext once
 *   DELETE /orgs/:orgId/service-identities/:id/tokens/:tokenId
 *   GET    /orgs/:orgId/activity
 */

export interface EgressRouteDeps {
  /** Live doc sockets on this process (`sync/hocuspocus.ts listLiveConnections`). */
  liveConnections?: () => LiveConnection[];
  /** Revoking an identity deactivates its participant: close its sockets and retract its chip. */
  disconnectParticipant?: (participantId: string) => void;
  onParticipantGone?: (organizationId: string, participantId: string) => void;
}

const NAME_MAX = 200;

function nameList(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 100) return null;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string" || !v.trim() || v.length > NAME_MAX) return null;
    out.push(v.trim());
  }
  return [...new Set(out)];
}

/** "Added api.example.com to the egress allowlist", or null when nothing changed. */
function allowlistChange(
  before: { models: string[]; tools: string[] },
  after: { models: string[]; tools: string[] },
): string | null {
  const parts: string[] = [];
  for (const [kind, b, a] of [
    ["model", before.models, after.models],
    ["tool", before.tools, after.tools],
  ] as const) {
    const added = a.filter((x) => !b.includes(x));
    const removed = b.filter((x) => !a.includes(x));
    if (added.length) parts.push(`added ${kind}${added.length === 1 ? "" : "s"} ${added.join(", ")}`);
    if (removed.length) parts.push(`removed ${kind}${removed.length === 1 ? "" : "s"} ${removed.join(", ")}`);
  }
  if (!parts.length) return null;
  const line = `${parts.join("; ")} on the egress allowlist`;
  return (line.charAt(0).toUpperCase() + line.slice(1)).slice(0, 480);
}

export function createEgressRoutes(deps: EgressRouteDeps = {}): Hono {
  const app = new Hono();

  async function adminGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") as string;
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Unknown workspace" }, 404);
    if (role !== "owner" && role !== "admin") return c.json({ error: "owner_or_admin_required" }, 403);
    return { userId: session.userId, orgId };
  }

  function refusal(c: Context, err: unknown): Response {
    if (err instanceof ServiceIdentityError) return c.json({ error: err.code }, err.status);
    throw err;
  }

  // ── managed folders ──────────────────────────────────────────────────────
  app.get("/orgs/:orgId/managed-folders", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const { rows } = await pool.query(
      `SELECT m.folder_id AS "folderId", f.vault_id AS "vaultId", f.path, m.owner_group_id AS "ownerGroupId",
              m.allowed_models AS "allowedModels", m.allowed_tools AS "allowedTools", m.created_at AS "createdAt"
         FROM managed_folders m JOIN folders f ON f.id = m.folder_id
        WHERE m.org_id = $1 ORDER BY f.path`,
      [gate.orgId],
    );
    return c.json({ managedFolders: rows });
  });

  app.put("/orgs/:orgId/managed-folders/:folderId", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const folderId = c.req.param("folderId");
    const { rows: f } = await pool.query(
      `SELECT 1 FROM folders f JOIN vaults v ON v.id = f.vault_id WHERE f.id = $1 AND v.organization_id = $2`,
      [folderId, gate.orgId],
    );
    if (!f[0]) return c.json({ error: "Unknown folder" }, 404);
    // A personal space ("My notes") is its owner's alone: marking it, or a
    // folder inside it, would put its path on this admin list, and the space
    // holds nothing an org policy should govern. Refused for everyone, like a
    // service identity's scope (`service-tokens.ts validateScope`).
    if (await personalSpaceOwner(await ancestorFolderIds(pool, folderId))) {
      return c.json(
        { error: "personal_space_folder", reason: "A personal space cannot be a managed space" },
        400,
      );
    }
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    let ownerGroupId: string | null = null;
    if (b.ownerGroupId !== undefined && b.ownerGroupId !== null) {
      if (typeof b.ownerGroupId !== "string") return c.json({ error: "invalid_owner_group" }, 400);
      const { rows: g } = await pool.query(
        "SELECT 1 FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
        [b.ownerGroupId, gate.orgId],
      );
      if (!g[0]) return c.json({ error: "Unknown group" }, 404);
      ownerGroupId = b.ownerGroupId;
    }
    const models = b.allowedModels === undefined || b.allowedModels === null ? null : nameList(b.allowedModels);
    const tools = b.allowedTools === undefined || b.allowedTools === null ? null : nameList(b.allowedTools);
    if ((b.allowedModels != null && !models) || (b.allowedTools != null && !tools)) {
      return c.json({ error: "invalid_allowlist" }, 400);
    }
    await pool.query(
      `INSERT INTO managed_folders (folder_id, org_id, owner_group_id, allowed_models, allowed_tools, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (folder_id) DO UPDATE
         SET owner_group_id = EXCLUDED.owner_group_id,
             allowed_models = EXCLUDED.allowed_models,
             allowed_tools = EXCLUDED.allowed_tools`,
      [folderId, gate.orgId, ownerGroupId, models, tools, gate.userId],
    );
    await auditByUser(gate.userId, {
      orgId: gate.orgId,
      area: "egress",
      action: "managed_space.set",
      summary: `Set ${await resourceLabel("folder", folderId)} as a managed space`,
      target: { type: "folder", id: folderId },
      details: { ownerGroupId, allowedModels: models, allowedTools: tools },
    });
    return c.json({ folderId, ownerGroupId, allowedModels: models, allowedTools: tools });
  });

  app.delete("/orgs/:orgId/managed-folders/:folderId", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const { rowCount } = await pool.query(
      "DELETE FROM managed_folders WHERE folder_id = $1 AND org_id = $2",
      [c.req.param("folderId"), gate.orgId],
    );
    if (!rowCount) return c.json({ error: "Not managed" }, 404);
    await auditByUser(gate.userId, {
      orgId: gate.orgId,
      area: "egress",
      action: "managed_space.remove",
      summary: `Stopped managing ${await resourceLabel("folder", c.req.param("folderId"))}`,
      target: (await inPersonalSpace("folder", c.req.param("folderId")).catch(() => true)) ? null : { type: "folder", id: c.req.param("folderId") },
    });
    return c.json({ unmanaged: c.req.param("folderId") });
  });

  // ── allowlist ────────────────────────────────────────────────────────────
  app.get("/orgs/:orgId/egress-allowlist", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json(await readAllowlist(gate.orgId));
  });

  app.put("/orgs/:orgId/egress-allowlist", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const models = nameList(b.models ?? []);
    const tools = nameList(b.tools ?? []);
    if (!models || !tools) return c.json({ error: "invalid_allowlist" }, 400);
    const before = await readAllowlist(gate.orgId);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM egress_allowlist WHERE org_id = $1", [gate.orgId]);
      for (const [kind, list] of [
        ["model", models],
        ["tool", tools],
      ] as const) {
        for (const name of list) {
          await client.query(
            "INSERT INTO egress_allowlist (org_id, kind, name, created_by) VALUES ($1, $2, $3, $4)",
            [gate.orgId, kind, name, gate.userId],
          );
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const after = await readAllowlist(gate.orgId);
    const change = allowlistChange(before, after);
    if (change) {
      await auditByUser(gate.userId, {
        orgId: gate.orgId,
        area: "egress",
        action: "allowlist.set",
        summary: change,
        details: { models: after.models, tools: after.tools },
      });
    }
    return c.json(after);
  });

  // ── audit ────────────────────────────────────────────────────────────────
  app.get("/orgs/:orgId/egress-audit", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const raw = Number.parseInt(c.req.query("limit") ?? "100", 10);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 500) : 100;
    const { rows } = await pool.query(
      `SELECT id::text, at, actor_kind AS "actorKind", actor_id AS "actorId", token_id AS "tokenId",
              participant_id AS "participantId", action, destination, doc_ids AS "docIds",
              managed_folder_ids AS "managedFolderIds", outcome, reason, tool
         FROM egress_audit WHERE org_id = $1 ORDER BY id DESC LIMIT $2`,
      [gate.orgId, limit],
    );
    return c.json({ entries: rows });
  });

  // ── service identities ───────────────────────────────────────────────────
  app.get("/orgs/:orgId/service-identities", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json({ identities: await listServiceIdentities(gate.orgId) });
  });

  app.post("/orgs/:orgId/service-identities", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const row = await createServiceIdentity({
        organizationId: gate.orgId,
        createdBy: gate.userId,
        name: b.name,
        maxPermission: b.maxPermission,
        groupId: b.groupId,
        folderIds: b.folderIds,
      });
      await auditByUser(gate.userId, {
        orgId: gate.orgId,
        area: "agents",
        action: "service_identity.create",
        summary: `Created service identity ${q(row.name)} (can ${row.maxPermission})`,
        target: { type: "service_identity", id: row.id },
        details: { maxPermission: row.maxPermission, groupId: row.groupId, folderIds: row.folderIds },
      });
      return c.json(row, 201);
    } catch (err) {
      return refusal(c, err);
    }
  });

  app.patch("/orgs/:orgId/service-identities/:id", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const row = await updateServiceIdentity(gate.orgId, c.req.param("id"), {
        maxPermission: b.maxPermission,
        groupId: b.groupId,
        folderIds: b.folderIds,
      });
      await auditByUser(gate.userId, {
        orgId: gate.orgId,
        area: "agents",
        action: "service_identity.update",
        summary: `Changed what service identity ${q(row.name)} can reach`,
        target: { type: "service_identity", id: row.id },
        details: { maxPermission: row.maxPermission, groupId: row.groupId, folderIds: row.folderIds },
      });
      return c.json(row);
    } catch (err) {
      return refusal(c, err);
    }
  });

  app.delete("/orgs/:orgId/service-identities/:id", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const row = await revokeServiceIdentity(gate.orgId, c.req.param("id"));
    if (!row) return c.json({ error: "not_found" }, 404);
    deps.disconnectParticipant?.(row.participantId);
    deps.onParticipantGone?.(gate.orgId, row.participantId);
    await auditByUser(gate.userId, {
      orgId: gate.orgId,
      area: "agents",
      action: "service_identity.revoke",
      summary: `Revoked service identity ${q(row.name)} and its tokens`,
      target: { type: "service_identity", id: row.id },
    });
    return c.json(row);
  });

  // What a service identity reaches through its agent participant's Access
  // grants (migration 041), on top of its group and scope folders. Each grant
  // is named for the admin: a folder or note by its vault path, the vault by
  // the org's name; a target that is gone (or outside this org) has no name.
  // A note, file or subfolder inside someone's personal space ("My notes") is
  // named only for that space's owner: anyone else gets `name: null` with
  // `private: true`, so a grant never shows another admin a private filename.
  // (The space folder itself is not hidden: `access-tree` lists it to them.)
  app.get("/orgs/:orgId/service-identities/:id/grants", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const identity = await findServiceIdentity(gate.orgId, c.req.param("id"));
    if (!identity) return c.json({ error: "not_found" }, 404);
    const grants = identity.revokedAt ? [] : await loadAgentGrants(identity.participantId);
    const ids = (t: string) => grants.filter((g) => g.resourceType === t).map((g) => g.resourceId);
    const [folders, notes, files, org, spaceOwners] = await Promise.all([
      pool.query<{ id: string; path: string }>(
        `SELECT f.id, f.path FROM folders f JOIN vaults v ON v.id = f.vault_id
          WHERE v.organization_id = $1 AND f.id = ANY($2::text[])`,
        [gate.orgId, ids("folder")],
      ),
      pool.query<{ id: string; path: string }>(
        `SELECT n.id, n.rel_path AS path FROM notes n JOIN vaults v ON v.id = n.vault_id
          WHERE v.organization_id = $1 AND n.id = ANY($2::text[]) AND n.deleted_at IS NULL`,
        [gate.orgId, ids("file")],
      ),
      pool.query<{ id: string; path: string }>(
        `SELECT f.id, f.path FROM files f JOIN vaults v ON v.id = f.vault_id
          WHERE v.organization_id = $1 AND f.id = ANY($2::text[])`,
        [gate.orgId, ids("file")],
      ),
      pool.query<{ name: string }>(`SELECT name FROM organization WHERE id = $1`, [gate.orgId]),
      personalOwners(ids("folder"), ids("file")),
    ]);
    const names = new Map<string, string>();
    for (const r of [...folders.rows, ...files.rows, ...notes.rows]) names.set(r.id, r.path);
    return c.json({
      grants: grants.map((g) => {
        const owner = g.resourceType === "vault" ? undefined : spaceOwners.get(g.resourceId);
        if (owner !== undefined && owner !== gate.userId) return { ...g, name: null, private: true };
        return {
          ...g,
          name: g.resourceType === "vault" ? (g.resourceId === gate.orgId ? (org.rows[0]?.name ?? null) : null) : (names.get(g.resourceId) ?? null),
        };
      }),
    });
  });

  app.get("/orgs/:orgId/service-identities/:id/tokens", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    if (!(await findServiceIdentity(gate.orgId, c.req.param("id")))) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json({ tokens: await listServiceTokens(gate.orgId, c.req.param("id")) });
  });

  app.post("/orgs/:orgId/service-identities/:id/tokens", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const { token, row } = await mintServiceToken({
        organizationId: gate.orgId,
        identityId: c.req.param("id"),
        createdBy: gate.userId,
        model: b.model,
        tool: b.tool,
        name: b.name,
      });
      await auditByUser(gate.userId, {
        orgId: gate.orgId,
        area: "tokens",
        action: "service_token.create",
        summary: `Created token ${q(row.name)} for a service identity (model ${row.model})`,
        target: { type: "service_token", id: row.id },
        details: { identityId: row.identityId, prefix: row.tokenPrefix, model: row.model, tool: row.tool },
      });
      // The plaintext is returned exactly once; only its sha256 is stored.
      return c.json({ token, ...row }, 201);
    } catch (err) {
      return refusal(c, err);
    }
  });

  app.delete("/orgs/:orgId/service-identities/:id/tokens/:tokenId", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const ok = await revokeServiceToken(gate.orgId, c.req.param("id"), c.req.param("tokenId"));
    if (!ok) return c.json({ error: "not_found" }, 404);
    await auditByUser(gate.userId, {
      orgId: gate.orgId,
      area: "tokens",
      action: "service_token.revoke",
      summary: "Revoked a service identity token",
      target: { type: "service_token", id: c.req.param("tokenId") },
      details: { identityId: c.req.param("id") },
    });
    return c.json({ revoked: c.req.param("tokenId") });
  });

  // ── activity: sessions vs collaborators vs agent runs ───────────────────
  //
  // Three separate lists with separate counts, never merged:
  //  - signedInSessions: members of this org with an unexpired `session` row
  //    (a session is per user, not per org: it says "signed in", not "here");
  //  - liveCollaborators: doc sockets open RIGHT NOW on this org's notes, per
  //    doc, from the sync server's own connection map (this process only);
  //  - activeAgentRuns: MCP credentials (mcp_ and svc_ tokens, and OAuth
  //    users) with a tool call in the last ACTIVITY_AGENT_WINDOW_MINUTES,
  //    with their last tool and doc, from `mcp_audit`.
  app.get("/orgs/:orgId/activity", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;

    const { rows: sessions } = await pool.query<{
      userId: string;
      name: string | null;
      email: string;
      sessions: number;
      lastSeenAt: string;
    }>(
      `SELECT s."userId" AS "userId", u.name, u.email, count(*)::int AS sessions,
              max(s."updatedAt") AS "lastSeenAt"
         FROM session s
         JOIN member m ON m."userId" = s."userId" AND m."organizationId" = $1
         JOIN "user" u ON u.id = s."userId"
        WHERE s."expiresAt" > now()
        GROUP BY s."userId", u.name, u.email
        ORDER BY max(s."updatedAt") DESC`,
      [gate.orgId],
    );

    const { rows: vaults } = await pool.query<{ id: string }>(
      "SELECT id FROM vaults WHERE organization_id = $1",
      [gate.orgId],
    );
    const vaultIds = new Set(vaults.map((v) => v.id));
    const byDoc = new Map<
      string,
      { vaultId: string; docId: string; connections: Array<{ userId: string | null; participantId: string | null; readOnly: boolean }> }
    >();
    let sockets = 0;
    for (const conn of deps.liveConnections?.() ?? []) {
      if (!vaultIds.has(conn.vaultId)) continue;
      sockets++;
      const entry = byDoc.get(conn.docId) ?? { vaultId: conn.vaultId, docId: conn.docId, connections: [] };
      entry.connections.push({ userId: conn.userId, participantId: conn.participantId, readOnly: conn.readOnly });
      byDoc.set(conn.docId, entry);
    }

    const { rows: runs } = await pool.query(
      `WITH recent AS (
          SELECT COALESCE(a.token_id, 'user:' || a.user_id) AS run_key, a.token_id, a.user_id,
                 a.participant_id, a.tool, a.doc_id, a.at, a.outcome
            FROM mcp_audit a
           WHERE a.organization_id = $1 AND a.at > now() - make_interval(mins => $2)
       ), last AS (
          SELECT DISTINCT ON (run_key) * FROM recent ORDER BY run_key, at DESC
       ), counts AS (
          SELECT run_key, count(*)::int AS calls FROM recent GROUP BY run_key
       )
       SELECT l.token_id AS "tokenId",
              CASE WHEN st.id IS NOT NULL THEN 'service'
                   WHEN mt.kind IS NOT NULL THEN mt.kind || '_token'
                   ELSE 'oauth' END AS kind,
              st.identity_id AS "serviceIdentityId",
              CASE WHEN st.id IS NOT NULL THEN NULL ELSE l.user_id END AS "userId",
              l.participant_id AS "participantId", p.display_name AS "participantName",
              l.tool AS "lastTool", l.doc_id AS "lastDocId", l.outcome AS "lastOutcome",
              l.at AS "lastAt", c.calls
         FROM last l
         JOIN counts c ON c.run_key = l.run_key
         LEFT JOIN service_tokens st ON st.id = l.token_id
         LEFT JOIN mcp_tokens mt ON mt.id = l.token_id
         LEFT JOIN participants p ON p.id = l.participant_id
        ORDER BY l.at DESC`,
      [gate.orgId, config.activityAgentWindowMinutes],
    );

    const liveCollaborators = [...byDoc.values()];
    return c.json({
      signedInSessions: sessions,
      liveCollaborators,
      activeAgentRuns: runs,
      counts: {
        signedInUsers: sessions.length,
        signedInSessions: sessions.reduce((n, s) => n + s.sessions, 0),
        liveDocs: liveCollaborators.length,
        liveSockets: sockets,
        activeAgentRuns: runs.length,
      },
      windows: { agentRunMinutes: config.activityAgentWindowMinutes },
    });
  });

  return app;
}

/**
 * Resource id -> the user whose personal space holds it, for folders strictly
 * inside a space and for notes/files anywhere in one (walking `parent_id` up).
 */
async function personalOwners(folderIds: string[], fileIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (folderIds.length === 0 && fileIds.length === 0) return out;
  const { rows } = await pool.query<{ rid: string; user_id: string }>(
    `WITH RECURSIVE start AS (
        SELECT id AS rid, parent_id AS fid FROM folders WHERE id = ANY($1::text[])
        UNION ALL SELECT id, folder_id FROM notes WHERE id = ANY($2::text[])
        UNION ALL SELECT id, folder_id FROM files WHERE id = ANY($2::text[])
     ), up AS (
        SELECT rid, fid AS id FROM start WHERE fid IS NOT NULL
        UNION ALL
        SELECT u.rid, f.parent_id FROM up u JOIN folders f ON f.id = u.id WHERE f.parent_id IS NOT NULL
     )
     SELECT DISTINCT up.rid, p.user_id FROM up JOIN personal_spaces p ON p.folder_id = up.id`,
    [folderIds, fileIds],
  );
  for (const r of rows) out.set(r.rid, r.user_id);
  return out;
}
