import { pool } from "../db/pool.js";
import { ensureKnowledgeBasePolicy, sweepOrg } from "../governance/sweep.js";
import { listReadableDocsInVault, listVisibleFolders } from "../permissions/vault-docs.js";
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

/**
 * Two reviewer lists name the same people and groups, whatever their order or
 * key order (a stored jsonb list comes back as `{id, kind}`, a parsed one as
 * `{kind, id}`).
 */
export function sameReviewers(a: KbSettings["reviewers"], b: KbSettings["reviewers"]): boolean {
  if (a === null || b === null) return a === b;
  const key = (l: NonNullable<KbSettings["reviewers"]>) => [...new Set(l.map((v) => `${v.kind}:${v.id}`))].sort().join("|");
  return key(a) === key(b);
}

/**
 * `opts.livePaths: false` (an agent token: it reads a knowledge base's
 * published text only) leaves out the live path of each page with a rule of
 * its own, which may be a draft's or a rename since publishing.
 */
export async function kbSettingsView(
  kb: KnowledgeBaseRow,
  userId: string,
  manage: "admin" | "lead",
  opts: { livePaths?: boolean } = {},
) {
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
  const livePaths = opts.livePaths ?? true;
  const pages = pageRows
    .filter((p) => readable.has(p.doc_id))
    .map((p) => ({ docId: p.doc_id, relPath: livePaths ? p.rel_path : null }));

  const { rows: secRows } = await pool.query<{ section_id: string; name: string; doc_id: string | null }>(
    `WITH RECURSIVE sec AS (
       SELECT id AS section_id, id FROM folders WHERE parent_id = $1
       UNION ALL
       SELECT s.section_id, f.id FROM folders f JOIN sec s ON f.parent_id = s.id
     ),
     all_secs AS (SELECT section_id, id FROM sec UNION ALL SELECT $1, $1)
     SELECT a.section_id, f.name, n.id AS doc_id
       FROM all_secs a
       JOIN folders f ON f.id = a.section_id
       LEFT JOIN notes n ON n.folder_id = a.id AND n.deleted_at IS NULL`,
    [kb.folderId],
  );
  const bySection = new Map<string, { name: string; pages: number }>();
  for (const r of secRows) {
    const e = bySection.get(r.section_id) ?? { name: r.name, pages: 0 };
    if (r.doc_id && readable.has(r.doc_id)) e.pages++;
    bySection.set(r.section_id, e);
  }
  // A section the caller cannot see (Private, denied) is never named here,
  // whatever their right to manage the settings.
  const visibleFolders = new Set((await listVisibleFolders(userId, kb.vaultId)).map((f) => f.id));
  const sections = [...bySection.entries()]
    .filter(([folderId]) => folderId === kb.folderId || visibleFolders.has(folderId))
    .map(([folderId, e]) => ({ folderId, name: folderId === kb.folderId ? "General" : e.name, pages: e.pages, general: folderId === kb.folderId }))
    .sort((a, b) => Number(a.general) - Number(b.general) || a.name.localeCompare(b.name));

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
      sectionReviewers: settings.sectionReviewers,
      alsoNotify: settings.alsoNotify,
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
      // Who is in a group is an admin's to read: a lead gets the count of
      // their own team only (CLAUDE.md, "membership is an admin's to read").
      groups: groups.map((g) => ({
        id: g.id,
        name: g.name,
        kind: g.kind,
        memberCount: manage === "admin" || g.id === kb.groupId ? g.n : null,
      })),
    },
    pageRules: { count: pages.length, pages: pages.slice(0, KB_PAGE_RULES_LIMIT) },
    // The rows of "Reviewers by section": each folder right under the
    // knowledge base, then General (its own folder, the pages right under it),
    // with how many of the caller's readable pages each holds.
    sections,
    manage,
    updatedBy: settings.updatedBy ? { id: settings.updatedBy, name: updatedByName } : null,
    updatedAt: settings.updatedAt,
  };
}

export type KbSettingsView = Awaited<ReturnType<typeof kbSettingsView>>;

/** Store `next` (a full, validated settings object), re-sweep, kick editors when who may edit changed. */
export async function applyKbSettings(
  kb: KnowledgeBaseRow,
  next: KbSettings,
  userId: string,
  effects: KbSettingsEffects,
  manage: "admin" | "lead",
  viewOpts: { livePaths?: boolean } = {},
) {
  // Compare against what the write actually replaced, read under its lock,
  // not an earlier read of the caller's, which an overlapping save may have outdated.
  const replaced = await writeKbSettings(kb, next, userId);
  await ensureKnowledgeBasePolicy(kb.orgId);
  const sweep = await sweepOrg(kb.orgId);

  // "Who can write drafts" and the reviewers decide who may edit, and an open
  // socket keeps the permission it connected with: when either changed, close
  // the knowledge base's sockets so every editor reconnects under the new rule.
  // A rule for a kind of page swaps in the knowledge base's reviewers for
  // that type's (a workspace type rule may name other verifiers, who read the
  // live draft), so a change to which types have a rule counts too.
  const ruledTypes = (s: KbSettings) => JSON.stringify(s.typeRules.map((r) => r.type).sort());
  const sectionsKey = (s: KbSettings) =>
    JSON.stringify(s.sectionReviewers.map((x) => [x.folderId, x.reviewers.map((v) => `${v.kind}:${v.id}`).sort()]));
  const writersChanged =
    replaced.draftWriters !== next.draftWriters ||
    !sameReviewers(replaced.reviewers, next.reviewers) ||
    sectionsKey(replaced) !== sectionsKey(next) ||
    ruledTypes(replaced) !== ruledTypes(next);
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
  return { ...(await kbSettingsView(kb, userId, manage, viewOpts)), sweep };
}
