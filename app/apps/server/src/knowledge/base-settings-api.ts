import { pool } from "../db/pool.js";
import { ensureKnowledgeBasePolicy, sweepOrg } from "../governance/sweep.js";
import { listReadableDocsInVault } from "../permissions/vault-docs.js";
import {
  readKbSettings,
  teamLeads,
  writeKbSettings,
  type KbSettings,
  type KnowledgeBaseRow,
} from "./base-settings.js";

/**
 * The one read and the one write of a knowledge base's settings, shared by
 * the HTTP route (`http/routes/knowledge-base-settings.ts`, the web's Space
 * settings) and the MCP tools (`knowledge/mcp.ts`), so people and agents see
 * and change exactly the same thing. Callers gate first
 * (`canManageKnowledgeBase`).
 */

export interface KbSettingsEffects {
  /** Close live sockets on a doc, so a narrowed "who can write drafts" applies now. */
  disconnectDoc: (vaultId: string, docId: string) => void;
  onAclChanged?: (vaultId: string) => void;
}

/** Pages a "Rules for a single page" list shows at most. */
export const KB_PAGE_RULES_LIMIT = 100;

export async function kbSettingsView(kb: KnowledgeBaseRow, userId: string, manage: "admin" | "lead") {
  const settings = await readKbSettings(kb.folderId);
  const { rows: org } = await pool.query<{ name: string }>("SELECT name FROM organization WHERE id = $1", [kb.orgId]);
  const companyName = org[0]?.name ?? "";
  let team: { groupId: string; name: string; kind: string; memberCount: number } | null = null;
  if (kb.groupId) {
    const { rows } = await pool.query<{ id: string; name: string; kind: string; n: number }>(
      `SELECT g.id, g.name, g.kind,
              (SELECT count(*)::int FROM group_members gm WHERE gm.group_id = g.id) AS n
         FROM groups g WHERE g.id = $1 AND g.org_id = $2`,
      [kb.groupId, kb.orgId],
    );
    if (rows[0]) team = { groupId: rows[0].id, name: rows[0].name, kind: rows[0].kind, memberCount: rows[0].n };
  }
  const leads = await teamLeads(kb);

  // The directory "+ Add" picks from: the workspace's people and live groups.
  const { rows: people } = await pool.query<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = $1 ORDER BY u.name, u.id`,
    [kb.orgId],
  );
  const { rows: groups } = await pool.query<{ id: string; name: string; kind: string; n: number }>(
    `SELECT g.id, g.name, g.kind,
            (SELECT count(*)::int FROM group_members gm WHERE gm.group_id = g.id) AS n
       FROM groups g WHERE g.org_id = $1 AND g.deleted_at IS NULL ORDER BY g.name, g.id`,
    [kb.orgId],
  );

  // Pages inside it with a rule of their own, only those the caller can read.
  const readable = await listReadableDocsInVault(userId, kb.vaultId);
  const { rows: pageRows } = await pool.query<{ doc_id: string; rel_path: string }>(
    `WITH RECURSIVE sub AS (
       SELECT id FROM folders WHERE id = $1
       UNION ALL
       SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
     )
     SELECT n.id AS doc_id, n.rel_path FROM page_verification pv
       JOIN notes n ON n.id = pv.doc_id AND n.deleted_at IS NULL
      WHERE n.folder_id IN (SELECT id FROM sub)
      ORDER BY n.rel_path`,
    [kb.folderId],
  );
  const pages = pageRows.filter((p) => readable.has(p.doc_id)).map((p) => ({ docId: p.doc_id, relPath: p.rel_path }));

  let updatedByName: string | null = null;
  if (settings.updatedBy) {
    const { rows } = await pool.query<{ name: string }>('SELECT name FROM "user" WHERE id = $1', [settings.updatedBy]);
    updatedByName = rows[0]?.name ?? null;
  }
  return {
    knowledgeBase: { folderId: kb.folderId, vaultId: kb.vaultId, name: kb.folderName, path: kb.folderPath },
    space: team
      ? { kind: "team" as const, name: team.name, groupId: team.groupId, groupKind: team.kind, memberCount: team.memberCount }
      : { kind: "company" as const, name: companyName, groupId: null, groupKind: null, memberCount: null },
    companyName,
    settings: {
      reviewers: settings.reviewers,
      readScope: settings.readScope,
      draftWriters: settings.draftWriters,
      recheckDays: settings.recheckDays,
      reviewersRequired: settings.reviewersRequired,
      overdueMode: settings.overdueMode,
      typeRules: settings.typeRules,
    },
    // Who reviews when the setting is left at its default.
    defaultReviewers:
      leads.length > 0
        ? { kind: "leads" as const, teamName: team?.name ?? "", people: leads }
        : { kind: "admins" as const },
    directory: {
      people,
      groups: groups.map((g) => ({ id: g.id, name: g.name, kind: g.kind, memberCount: g.n })),
    },
    pageRules: { count: pages.length, pages: pages.slice(0, KB_PAGE_RULES_LIMIT) },
    manage,
    updatedBy: settings.updatedBy ? { id: settings.updatedBy, name: updatedByName } : null,
    updatedAt: settings.updatedAt,
  };
}

export type KbSettingsView = Awaited<ReturnType<typeof kbSettingsView>>;

/** Store `next` (a full, validated settings object), re-sweep, kick editors when who may edit changed. */
export async function applyKbSettings(
  kb: KnowledgeBaseRow,
  before: KbSettings,
  next: KbSettings,
  userId: string,
  effects: KbSettingsEffects,
  manage: "admin" | "lead",
) {
  await writeKbSettings(kb, next, userId);
  await ensureKnowledgeBasePolicy(kb.orgId);
  const sweep = await sweepOrg(kb.orgId);

  // "Who can write drafts" and the reviewers decide who may edit, and an open
  // socket keeps the permission it connected with: when either changed, close
  // the knowledge base's sockets so every editor reconnects under the new rule.
  const writersChanged =
    before.draftWriters !== next.draftWriters || JSON.stringify(before.reviewers) !== JSON.stringify(next.reviewers);
  if (writersChanged) {
    const { rows } = await pool.query<{ id: string }>(
      `WITH RECURSIVE sub AS (
         SELECT id FROM folders WHERE id = $1
         UNION ALL
         SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
       )
       SELECT id FROM notes WHERE folder_id IN (SELECT id FROM sub)`,
      [kb.folderId],
    );
    for (const r of rows) effects.disconnectDoc(kb.vaultId, r.id);
    effects.onAclChanged?.(kb.vaultId);
  }
  return { ...(await kbSettingsView(kb, userId, manage)), sweep };
}
