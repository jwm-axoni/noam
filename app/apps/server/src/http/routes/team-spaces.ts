import { Hono, type Context } from "hono";
import { pool } from "../../db/pool.js";
import { ancestors, loadTeamTree, subtree, visibleSpaces, type TeamTree } from "../../groups/tree.js";
import { orgRole } from "../../permissions/lookup.js";
import { listKnowledgeBases, publishedRelPath } from "../../knowledge/base.js";
import { listPublishedReadableDocsInVault, listVisibleFolders } from "../../permissions/vault-docs.js";
import { hiddenNotesAmong } from "../../registry/note-kinds.js";
import { typeReader } from "../../pagetypes/store.js";
import { parsePlacement, placementView, setPlacement } from "../../groups/placement.js";
import { getSession } from "../session.js";
import { approvalState, docsReachedByGroups, listProperties, teamNames } from "./sidebar-lists.js";
import { gate as vaultGate } from "./vault-reads.js";

/**
 * Team spaces from the company directory (picked option A, the blend; the
 * team tree is `groups/tree.ts`, migration 048):
 *
 *   GET /api/orgs/:orgId/team-spaces              member: the spaces the caller's
 *                                                 switcher lists, with the tree
 *   GET /api/vaults/:vaultId/team-spaces/:groupId/home
 *                                                 member: a team's linked home
 *   GET /api/orgs/:orgId/groups/:groupId/placement  owner/admin: part of + lead,
 *                                                 the directory's answer and any fix
 *   PUT /api/orgs/:orgId/groups/:groupId/placement  owner/admin: fix or hand back
 *
 * Who sees which space (the owner's pick, 2026-11-26): a member sees their own teams and
 * every team above them; a lead also sees every team under the teams they
 * lead. Every team space ROLLS UP the teams under it. A space is a filter
 * over the one pool of pages and decides nothing about access: every page,
 * count and name below comes from the caller's readable set.
 */

export const TEAM_HOME_ROWS = 3;
export const CHANGED_DAYS = 7;
/** Faces drawn on a team home's People row. */
const PEOPLE_SAMPLE = 3;
/** Notes a team home reads frontmatter from (the newest first). */
const HOME_SCAN_MAX = 5000;
const HEAD_CHARS = 8192;

/**
 * The pages of the knowledge bases of `teamIds` in one workspace, split by
 * how the caller reads them: `live` (in their readable set: draft writers,
 * reviewers, owners/admins) and `published` (only the approved text reaches
 * them). Each folder belongs to its closest knowledge base, as in
 * `knowledge/base.ts knowledgeBaseOfChain`.
 */
async function teamKnowledgeBasePages(
  orgId: string,
  vaultId: string,
  userId: string,
  teamIds: readonly string[],
  readableIds: Iterable<string>,
): Promise<{ live: Set<string>; published: Set<string> }> {
  const readable = new Set(readableIds);
  const live = new Set<string>();
  const published = new Set<string>();
  const teams = new Set(teamIds);
  const all = (await listKnowledgeBases(orgId)).filter((k) => k.vaultId === vaultId);
  const mine = all.filter((k) => k.groupId !== null && teams.has(k.groupId));
  if (mine.length === 0) return { live, published };
  const { rows } = await pool.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
        SELECT id FROM folders WHERE id = ANY($2::text[])
        UNION ALL
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
         WHERE NOT (f.id = ANY($3::text[]))
     )
     SELECT n.id FROM notes n
      WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.folder_id IN (SELECT id FROM subtree)`,
    [vaultId, mine.map((k) => k.folderId), all.map((k) => k.folderId)],
  );
  if (rows.length === 0) return { live, published };
  let pub: Set<string> | null = null;
  for (const { id } of rows) {
    if (readable.has(id)) {
      live.add(id);
      continue;
    }
    pub ??= await listPublishedReadableDocsInVault(userId, vaultId);
    if (pub.has(id)) published.add(id);
  }
  return { live, published };
}

/** Distinct org members across a team and everything under it. */
function peopleIn(tree: TeamTree, ids: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const id of ids) for (const m of tree.nodes.get(id)?.members ?? []) out.add(m);
  return out;
}

async function folderGrants(orgId: string, groupIds: string[]): Promise<Map<string, Array<{ id: string; vaultId: string; path: string }>>> {
  const out = new Map<string, Array<{ id: string; vaultId: string; path: string }>>();
  if (groupIds.length === 0) return out;
  const { rows } = await pool.query<{ gid: string; id: string; vault_id: string; path: string }>(
    `SELECT DISTINCT s.principal_id AS gid, f.id, f.vault_id, f.path
       FROM shares s
       JOIN folders f ON f.id = s.resource_id
       JOIN vaults v ON v.id = f.vault_id AND v.organization_id = $1
      WHERE s.org_id = $1 AND s.principal_type = 'group' AND s.resource_type = 'folder'
        AND s.permission IN ('view', 'edit') AND s.principal_id = ANY($2::text[])
      ORDER BY f.path, f.id`,
    [orgId, groupIds],
  );
  for (const r of rows) out.set(r.gid, [...(out.get(r.gid) ?? []), { id: r.id, vaultId: r.vault_id, path: r.path }]);
  return out;
}

interface Person {
  userId: string;
  name: string;
  color: string;
}

async function people(orgId: string, userIds: string[]): Promise<Map<string, Person>> {
  const out = new Map<string, Person>();
  if (userIds.length === 0) return out;
  const { rows } = await pool.query<{ user_id: string; display_name: string; color: string }>(
    `SELECT user_id, display_name, color FROM participants
      WHERE organization_id = $1 AND kind = 'human' AND deactivated_at IS NULL AND user_id = ANY($2::text[])`,
    [orgId, userIds],
  );
  for (const r of rows) out.set(r.user_id, { userId: r.user_id, name: r.display_name, color: r.color });
  return out;
}

function first(props: Record<string, string[]>, key: string): string | null {
  const k = Object.keys(props).find((x) => x.toLowerCase() === key);
  const v = k ? props[k]?.[0] : undefined;
  return v === undefined || v === "" ? null : v.replace(/^\[\[|\]\]$/g, "");
}

function count(props: Record<string, string[]>, key: string): number | null {
  const k = Object.keys(props).find((x) => x.toLowerCase() === key);
  return k ? props[k].filter((v) => v !== "").length : null;
}

export function createTeamSpaceRoutes(): Hono {
  const routes = new Hono();

  // ── the switcher's spaces ────────────────────────────────────────────────
  routes.get("/orgs/:orgId/team-spaces", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "Not a member of this workspace" }, 403);

    const tree = await loadTeamTree(orgId);
    const vis = visibleSpaces(tree, session.userId);
    const grants = await folderGrants(orgId, [...tree.nodes.keys()]);
    const { rows: vaults } = await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [orgId]);
    const visible = new Set<string>();
    if (vis.size > 0) for (const v of vaults) for (const f of await listVisibleFolders(session.userId, v.id)) visible.add(f.id);

    const spaces = [...vis.values()].map((s) => {
      const node = tree.nodes.get(s.groupId)!;
      const under = subtree(tree, s.groupId);
      // The team's own folders first (and marked), so New note lands in its own, not a sub-team's.
      const folders = new Map<string, { id: string; vaultId: string; own?: true }>();
      for (const g of under)
        for (const f of grants.get(g) ?? [])
          if (visible.has(f.id) && !folders.has(f.id))
            folders.set(f.id, g === s.groupId ? { id: f.id, vaultId: f.vaultId, own: true } : { id: f.id, vaultId: f.vaultId });
      const parent = node.parentId && vis.has(node.parentId) ? node.parentId : null;
      return {
        groupId: s.groupId,
        name: node.name,
        kind: node.kind,
        relation: s.relation,
        isLead: s.isLead,
        parentId: parent,
        childIds: (tree.children.get(s.groupId) ?? []).filter((id) => vis.has(id)),
        memberCount: peopleIn(tree, under).size,
        teamCount: under.length - 1,
        folders: [...folders.values()],
      };
    });
    return c.json({ spaces });
  });

  // ── a team's linked home ─────────────────────────────────────────────────
  routes.get("/vaults/:vaultId/team-spaces/:groupId/home", async (c) => {
    const g = await vaultGate(c);
    if (!g.ok) return g.res;
    const { rows: vr } = await pool.query<{ organization_id: string }>("SELECT organization_id FROM vaults WHERE id = $1", [g.vaultId]);
    const orgId = vr[0].organization_id;
    const groupId = c.req.param("groupId");
    const tree = await loadTeamTree(orgId);
    const vis = visibleSpaces(tree, g.userId);
    const me = vis.get(groupId);
    // Not one of the caller's spaces looks exactly like no such team.
    if (!me) return c.json({ error: "Unknown team space", code: "unknown_space" }, 404);
    const node = tree.nodes.get(groupId)!;
    const under = subtree(tree, groupId);
    const rollup = under.length > 1;

    // The pages: the caller's readable set, minus hidden kinds, that the
    // team or a team under it reaches. Never a copy per team.
    let ids = await docsReachedByGroups(orgId, under, g.readable);
    // The Knowledge base section is the pages in the knowledge bases of this
    // team and the teams under it (migration 046). A reader the knowledge base
    // caps to published text is not given those pages by the readable set, so
    // they come from the published-readable set, and only once approved (the
    // product rule: hidden until first verified).
    const kb = await teamKnowledgeBasePages(orgId, g.vaultId, g.userId, under, g.readable);
    ids = [...new Set([...ids, ...kb.live, ...kb.published])];
    if (ids.length > 0) {
      const hidden = await hiddenNotesAmong(ids, g.vaultId);
      if (hidden.size > 0) ids = ids.filter((id) => !hidden.has(id));
    }
    const { rows } = ids.length
      ? await pool.query<{
          id: string;
          rel_path: string;
          at: Date;
          changed_at: Date;
          created_at: Date;
          owner_name: string | null;
          editor_name: string | null;
          head: string | null;
          approval_revision: string | null;
          approved_at: Date | null;
          approved_rel_path: string | null;
          live_revision: string | null;
          lifecycle: string | null;
        }>(
          `WITH base AS (
             SELECT n.id, n.rel_path, COALESCE(n.last_edited_at, n.updated_at) AS at, n.created_at,
                    n.created_by, n.last_edited_by,
                    -- Publishing is a change too: a knowledge base page written
                    -- long ago and published today belongs in this week's changes.
                    GREATEST(COALESCE(n.last_edited_at, n.updated_at),
                             (SELECT max(a.approved_at) FROM note_approvals a WHERE a.doc_id = n.id)) AS changed_at
               FROM notes n
              WHERE n.vault_id = $1 AND n.deleted_at IS NULL AND n.id = ANY($2::text[])
              ORDER BY changed_at DESC, n.id DESC
              LIMIT ${HOME_SCAN_MAX}
           )
           SELECT b.id, b.rel_path, b.at, b.changed_at, b.created_at,
                  cu.name AS owner_name, eu.name AS editor_name,
                  left(ni.content, ${HEAD_CHARS}) AS head,
                  ap.revision AS approval_revision, ap.approved_at, ap.rel_path AS approved_rel_path,
                  ks.source_revision AS live_revision,
                  lc.state AS lifecycle
             FROM base b
             LEFT JOIN "user" cu ON cu.id = b.created_by
             LEFT JOIN "user" eu ON eu.id = b.last_edited_by
             LEFT JOIN note_index ni ON ni.doc_id = b.id AND ni.vault_id = $1
             LEFT JOIN note_knowledge_state ks ON ks.doc_id = b.id
             LEFT JOIN note_lifecycle lc ON lc.doc_id = b.id
             LEFT JOIN LATERAL (
               SELECT a.revision, a.approved_at, a.rel_path FROM note_approvals a WHERE a.doc_id = b.id ORDER BY a.id DESC LIMIT 1
             ) ap ON true
            ORDER BY b.at DESC, b.id DESC`,
          [g.vaultId, ids],
        )
      : { rows: [] };

    type Row = (typeof rows)[number] & { props: Record<string, string[]>; type: string | null; kb: "verified" | "in_review" | "draft" | null };
    const all: Row[] = [];
    // A page's type as every list reads it: what it says, else the set-up type its properties file it under.
    const types = await typeReader(g.vaultId);
    for (const r of rows) {
      const live = r.live_revision ?? null;
      if (kb.published.has(r.id)) {
        // Published text only: the approved name and time, nothing about
        // the draft (no editor, no frontmatter, no review state). A page
        // never approved does not exist for this reader.
        if (!r.approval_revision || !r.approved_at) continue;
        const at = r.approved_at;
        all.push({
          ...r,
          rel_path: publishedRelPath(r.rel_path, r.approved_rel_path),
          at,
          changed_at: at,
          owner_name: null,
          editor_name: null,
          head: null,
          lifecycle: null,
          props: {},
          type: null,
          kb: "verified",
        });
        continue;
      }
      const props = r.head === null ? {} : listProperties(r.head);
      const type = r.head === null ? null : (types.typesOf(r.head)?.[0]?.toLowerCase() ?? null);
      // A page in a knowledge base reads as the knowledge base page does
      // (the kb-status words): In review, else Verified while the live text
      // is the approved text, else Draft.
      const status = kb.live.has(r.id)
        ? r.lifecycle === "in_review"
          ? "in_review"
          : approvalState(r.approval_revision, live) === "approved"
            ? "verified"
            : "draft"
        : null;
      all.push({ ...r, props, type, kb: status });
    }
    const base = (r: Row) => ({ docId: r.id, relPath: r.rel_path, team: teamOf.get(r.id) ?? null, updatedAt: r.at.toISOString() });

    const kbRows = all.filter((r) => r.kb !== null).sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1));
    const projects = all.filter((r) => r.kb === null && r.type === "project");
    const meetings = all
      .filter((r) => r.kb === null && r.type === "meeting")
      .map((r) => ({ r, date: first(r.props, "date") }))
      .sort((a, b) => (b.date ?? b.r.at.toISOString()).localeCompare(a.date ?? a.r.at.toISOString()));
    const working = all.filter((r) => r.kb === null && r.type !== "project" && r.type !== "meeting");
    const since = Date.now() - CHANGED_DAYS * 86_400_000;
    // Newest change first. Publishing a knowledge base page is a change too,
    // even when its text was written weeks ago.
    const changedAt = (r: Row) => (r.kb !== null ? r.changed_at : r.at);
    const changed = all
      .filter((r) => changedAt(r).getTime() >= since)
      .sort((a, b) => changedAt(b).getTime() - changedAt(a).getTime() || (a.id < b.id ? 1 : -1));
    // Team names for exactly the rows drawn (a roll-up's rows can sit anywhere in `all`).
    const drawn = [
      ...kbRows.slice(0, TEAM_HOME_ROWS),
      ...projects.slice(0, TEAM_HOME_ROWS),
      ...meetings.slice(0, TEAM_HOME_ROWS).map((m) => m.r),
      ...(rollup ? changed : working).slice(0, TEAM_HOME_ROWS),
    ];
    const teamOf = await teamNames(orgId, [...new Set(drawn.map((r) => r.id))]);

    const sections = {
      knowledgeBase: {
        total: kbRows.length,
        items: kbRows.slice(0, TEAM_HOME_ROWS).map((r) => ({ ...base(r), status: r.kb! })),
      },
      projects: {
        total: projects.length,
        items: projects.slice(0, TEAM_HOME_ROWS).map((r) => ({
          ...base(r),
          owner: first(r.props, "owner") ?? r.owner_name,
          status: first(r.props, "status"),
        })),
      },
      meetings: {
        total: meetings.length,
        items: meetings.slice(0, TEAM_HOME_ROWS).map(({ r, date }) => ({
          ...base(r),
          date: date && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : r.at.toISOString().slice(0, 10),
          people: count(r.props, "attendees"),
        })),
      },
      ...(rollup
        ? {
            changed: {
              total: changed.length,
              items: changed.slice(0, TEAM_HOME_ROWS).map((r) => ({
                ...base(r),
                updatedAt: changedAt(r).toISOString(),
                change:
                  r.approved_at && r.approved_at.getTime() >= since && r.kb === "verified"
                    ? "published"
                    : r.created_at.getTime() >= since
                      ? "new"
                      : r.kb === "draft"
                        ? "draft"
                        : "edited",
              })),
            },
          }
        : {
            working: {
              total: working.length,
              items: working.slice(0, TEAM_HOME_ROWS).map((r) => ({ ...base(r), editor: r.editor_name ?? r.owner_name })),
            },
          }),
    };

    // The team itself: where it sits, who leads it, who is in it. Faces only
    // for a team the caller is in (or leads, or leads a team above); anyone
    // else gets the count.
    const chain = ancestors(tree, groupId)
      .reverse()
      .map((id) => ({ groupId: id, name: tree.nodes.get(id)!.name, isSpace: vis.has(id) }));
    const members = peopleIn(tree, under);
    const close =
      node.members.has(g.userId) ||
      node.leadUserId === g.userId ||
      ancestors(tree, groupId).some((a) => tree.nodes.get(a)!.leadUserId === g.userId);
    const sample = close ? [...members].filter((u) => u !== node.leadUserId).sort() : [];
    const faces = await people(orgId, [...(node.leadUserId ? [node.leadUserId] : []), ...sample.slice(0, PEOPLE_SAMPLE + 1)]);
    const lead = node.leadUserId ? (faces.get(node.leadUserId) ?? null) : null;
    const shown = close
      ? [...(lead ? [lead] : []), ...sample.map((u) => faces.get(u)).filter((p): p is Person => !!p)].slice(0, PEOPLE_SAMPLE)
      : [];

    const allChildren = tree.children.get(groupId) ?? [];
    return c.json({
      team: {
        groupId,
        name: node.name,
        relation: me.relation,
        isLead: me.isLead,
        rollup,
        chain,
        lead: lead ? { name: lead.name, color: lead.color } : null,
        // Only the teams under it that are the caller's own spaces are named;
        // the rest are a count (a member looking at the team above theirs
        // learns how many teams sit beside theirs, never their names).
        children: allChildren.filter((id) => vis.has(id)).map((id) => ({ groupId: id, name: tree.nodes.get(id)!.name, isSpace: true })),
        hiddenTeams: allChildren.filter((id) => !vis.has(id)).length,
        teamCount: under.length - 1,
        people: { count: members.size, sample: shown.map((p) => ({ name: p.name, color: p.color })) },
      },
      sections,
    });
  });

  // ── placement: part of + lead (owner/admin) ──────────────────────────────
  async function adminGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") as string;
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Unknown workspace" }, 404);
    if (role !== "owner" && role !== "admin") return c.json({ error: "Owner or admin only" }, 403);
    return { userId: session.userId, orgId };
  }

  routes.get("/orgs/:orgId/groups/:groupId/placement", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const view = await placementView(gate.orgId, c.req.param("groupId"));
    return view ? c.json(view) : c.json({ error: "Unknown group" }, 404);
  });

  /** Body: see `groups/placement.ts parsePlacement`. It moves no access, so it kicks nobody. */
  routes.put("/orgs/:orgId/groups/:groupId/placement", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const body = parsePlacement(await c.req.json().catch(() => null));
    if ("error" in body) return c.json({ error: body.error, code: "invalid_body" }, 400);
    const r = await setPlacement(gate.orgId, c.req.param("groupId"), body);
    if (!r.ok) return c.json({ error: r.error, code: r.code }, r.status);
    return c.json(r.view);
  });

  return routes;
}
