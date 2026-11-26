import type pg from "pg";
import { pool } from "../db/pool.js";

/**
 * The team tree (migration 048): which team each team is part of and who
 * leads it, worked out from the company directory with an admin's fixes on
 * top. It decides what the web's space switcher LISTS and what a team space
 * rolls up; it never decides what anyone can read (that stays on folders).
 *
 * From the directory (each person's manager, SCIM enterprise `manager`):
 *   - a team's LEAD is the one member whose manager is outside the team; when
 *     several are, the one with the most direct reports inside the team (and
 *     at least one), else nobody. A one-person team is led by that person.
 *   - a team's PARENT is the team its lead's manager leads (a department
 *     first, then the biggest, then by name); if that manager leads none, the
 *     manager's department. No lead or no manager: no parent.
 * An admin fix (`*_override`) replaces the directory's answer for that one
 * team, `null` included. A cycle (the directory can describe one) is broken
 * by dropping a directory link, never an admin one; the admin route refuses
 * to write a cycle in the first place.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface TeamInput {
  id: string;
  name: string;
  kind: "group" | "department";
  parentOverride: boolean;
  parentId: string | null;
  leadOverride: boolean;
  leadUserId: string | null;
}

export type Source = "admin" | "directory" | null;

export interface TeamNode {
  id: string;
  name: string;
  kind: "group" | "department";
  parentId: string | null;
  parentSource: Source;
  leadUserId: string | null;
  leadSource: Source;
  /** Org members in the team. */
  members: ReadonlySet<string>;
}

export interface TeamTree {
  nodes: ReadonlyMap<string, TeamNode>;
  children: ReadonlyMap<string, readonly string[]>;
}

/** Most direct reports a candidate lead has inside the team. */
function reportsIn(userId: string, members: ReadonlySet<string>, managerOf: ReadonlyMap<string, string>): number {
  let n = 0;
  for (const m of members) if (m !== userId && managerOf.get(m) === userId) n++;
  return n;
}

export function directoryLead(members: ReadonlySet<string>, managerOf: ReadonlyMap<string, string>): string | null {
  const candidates = [...members].filter((m) => {
    const mgr = managerOf.get(m);
    return !mgr || !members.has(mgr);
  });
  if (candidates.length === 1) return candidates[0];
  let best: string | null = null;
  let bestN = 0;
  let tie = false;
  for (const c of candidates.sort()) {
    const n = reportsIn(c, members, managerOf);
    if (n > bestN) {
      best = c;
      bestN = n;
      tie = false;
    } else if (n === bestN && n > 0) {
      tie = true;
    }
  }
  return tie || bestN === 0 ? null : best;
}

/** Pure: the tree from groups, memberships and managers. */
export function deriveTeamTree(
  teams: readonly TeamInput[],
  membersOf: ReadonlyMap<string, ReadonlySet<string>>,
  managerOf: ReadonlyMap<string, string>,
  orgMembers: ReadonlySet<string>,
): TeamTree {
  const byId = new Map(teams.map((t) => [t.id, t]));
  const empty: ReadonlySet<string> = new Set();
  const lead = new Map<string, { userId: string | null; source: Source }>();
  for (const t of teams) {
    const members = membersOf.get(t.id) ?? empty;
    if (t.leadOverride) {
      lead.set(t.id, { userId: t.leadUserId && orgMembers.has(t.leadUserId) ? t.leadUserId : null, source: "admin" });
    } else {
      const u = directoryLead(members, managerOf);
      lead.set(t.id, { userId: u, source: u ? "directory" : null });
    }
  }
  // Teams each person leads, and each person's department.
  const leads = new Map<string, string[]>();
  for (const [gid, l] of lead) if (l.userId) leads.set(l.userId, [...(leads.get(l.userId) ?? []), gid]);
  const departmentOf = new Map<string, string>();
  for (const t of teams) {
    if (t.kind !== "department") continue;
    for (const m of membersOf.get(t.id) ?? empty) departmentOf.set(m, t.id);
  }
  const size = (id: string) => (membersOf.get(id) ?? empty).size;
  const rank = (a: string, b: string) => {
    const ta = byId.get(a)!;
    const tb = byId.get(b)!;
    if (ta.kind !== tb.kind) return ta.kind === "department" ? -1 : 1;
    return size(b) - size(a) || ta.name.localeCompare(tb.name) || (a < b ? -1 : 1);
  };

  const parent = new Map<string, { id: string | null; source: Source }>();
  for (const t of teams) {
    if (t.parentOverride) {
      const p = t.parentId && byId.has(t.parentId) && t.parentId !== t.id ? t.parentId : null;
      parent.set(t.id, { id: p, source: "admin" });
      continue;
    }
    const l = lead.get(t.id)?.userId ?? null;
    const mgr = l ? managerOf.get(l) : undefined;
    let p: string | null = null;
    if (mgr && mgr !== l) {
      const led = (leads.get(mgr) ?? []).filter((g) => g !== t.id).sort(rank);
      p = led[0] ?? null;
      if (!p) {
        const d = departmentOf.get(mgr);
        p = d && d !== t.id ? d : null;
      }
    }
    parent.set(t.id, { id: p, source: p ? "directory" : null });
  }

  // Break cycles: walk up from each team; on a revisit cut the first
  // directory link on the loop (in walk order from the smallest id).
  for (const start of [...byId.keys()].sort()) {
    const seen: string[] = [];
    let cur: string | null = start;
    while (cur) {
      const at = seen.indexOf(cur);
      if (at >= 0) {
        const loop = seen.slice(at);
        const cut = loop.find((g) => parent.get(g)?.source === "directory") ?? loop[0];
        parent.set(cut, { id: null, source: null });
        break;
      }
      seen.push(cur);
      cur = parent.get(cur)?.id ?? null;
    }
  }

  const nodes = new Map<string, TeamNode>();
  const children = new Map<string, string[]>();
  for (const t of teams) {
    const p = parent.get(t.id)!;
    const l = lead.get(t.id)!;
    nodes.set(t.id, {
      id: t.id,
      name: t.name,
      kind: t.kind,
      parentId: p.id,
      parentSource: p.source,
      leadUserId: l.userId,
      leadSource: l.source,
      members: membersOf.get(t.id) ?? empty,
    });
    if (p.id) children.set(p.id, [...(children.get(p.id) ?? []), t.id]);
  }
  for (const [k, v] of children) children.set(k, v.sort((a, b) => nodes.get(a)!.name.localeCompare(nodes.get(b)!.name) || (a < b ? -1 : 1)));
  return { nodes, children };
}

/** The team and everything under it, the team first. */
export function subtree(tree: TeamTree, id: string): string[] {
  const out: string[] = [];
  const stack = [id];
  const seen = new Set<string>();
  while (stack.length) {
    const g = stack.pop()!;
    if (seen.has(g) || !tree.nodes.has(g)) continue;
    seen.add(g);
    out.push(g);
    for (const c of [...(tree.children.get(g) ?? [])].reverse()) stack.push(c);
  }
  return out;
}

/** The teams above `id`, nearest first. */
export function ancestors(tree: TeamTree, id: string): string[] {
  const out: string[] = [];
  let cur = tree.nodes.get(id)?.parentId ?? null;
  while (cur && !out.includes(cur) && cur !== id) {
    out.push(cur);
    cur = tree.nodes.get(cur)?.parentId ?? null;
  }
  return out;
}

/** Would making `parentId` the parent of `id` loop? (`parentId` is `id` or under it.) */
export function wouldLoop(tree: TeamTree, id: string, parentId: string): boolean {
  return subtree(tree, id).includes(parentId);
}

/**
 * Read the org's tree. Managers are resolved inside the org: a SCIM
 * `manager.value` may be the manager's Noam id (what Noam's SCIM ids are),
 * their IdP externalId or their userName.
 */
export async function loadTeamTree(
  orgId: string,
  db: Queryable = pool,
  opts: { ignoreFixesOf?: string } = {},
): Promise<TeamTree> {
  const { rows: groups } = await db.query<{
    id: string;
    name: string;
    kind: "group" | "department";
    parent_override: boolean;
    parent_group_id: string | null;
    lead_override: boolean;
    lead_user_id: string | null;
  }>(
    `SELECT g.id, g.name, g.kind, g.parent_override, p.id AS parent_group_id, g.lead_override, g.lead_user_id
       FROM groups g
       LEFT JOIN groups p ON p.id = g.parent_group_id AND p.deleted_at IS NULL
      WHERE g.org_id = $1 AND g.deleted_at IS NULL`,
    [orgId],
  );
  const { rows: mem } = await db.query<{ group_id: string; user_id: string }>(
    `SELECT gm.group_id, gm.user_id FROM group_members gm
       JOIN member m ON m."organizationId" = gm.org_id AND m."userId" = gm.user_id
      WHERE gm.org_id = $1`,
    [orgId],
  );
  const { rows: orgMem } = await db.query<{ userId: string }>(
    `SELECT "userId" FROM member WHERE "organizationId" = $1`,
    [orgId],
  );
  const { rows: mgr } = await db.query<{ user_id: string; manager_id: string }>(
    `SELECT s.user_id, coalesce(byid.user_id, byext.user_id, byname.user_id) AS manager_id
       FROM scim_users s
       LEFT JOIN scim_users byid ON byid.org_id = s.org_id AND byid.user_id = s.manager_ref
       LEFT JOIN scim_users byext ON byext.org_id = s.org_id AND byext.external_id = s.manager_ref
       LEFT JOIN scim_users byname ON byname.org_id = s.org_id AND lower(byname.user_name) = lower(s.manager_ref)
      WHERE s.org_id = $1 AND s.manager_ref IS NOT NULL`,
    [orgId],
  );
  const membersOf = new Map<string, Set<string>>();
  for (const r of mem) {
    const s = membersOf.get(r.group_id) ?? new Set<string>();
    s.add(r.user_id);
    membersOf.set(r.group_id, s);
  }
  const managerOf = new Map<string, string>();
  for (const r of mgr) if (r.manager_id && r.manager_id !== r.user_id) managerOf.set(r.user_id, r.manager_id);
  return deriveTeamTree(
    groups.map((g) => ({
      id: g.id,
      name: g.name,
      kind: g.kind,
      parentOverride: g.parent_override && g.id !== opts.ignoreFixesOf,
      parentId: g.parent_group_id,
      leadOverride: g.lead_override && g.id !== opts.ignoreFixesOf,
      leadUserId: g.lead_user_id,
    })),
    membersOf,
    managerOf,
    new Set(orgMem.map((r) => r.userId)),
  );
}

export type SpaceRelation = "own" | "above" | "under";

export interface VisibleSpace {
  groupId: string;
  relation: SpaceRelation;
  /** The caller leads this team. */
  isLead: boolean;
}

/**
 * The spaces one person's switcher lists, in tree order: own teams (member or
 * lead), the teams above them, and under each team they lead everything below.
 */
export function visibleSpaces(tree: TeamTree, userId: string): Map<string, VisibleSpace> {
  const out = new Map<string, VisibleSpace>();
  const own = [...tree.nodes.values()].filter((n) => n.members.has(userId) || n.leadUserId === userId);
  for (const n of own) out.set(n.id, { groupId: n.id, relation: "own", isLead: n.leadUserId === userId });
  for (const n of own) {
    for (const a of ancestors(tree, n.id)) {
      if (!out.has(a)) out.set(a, { groupId: a, relation: "above", isLead: false });
    }
    if (n.leadUserId !== userId) continue;
    for (const d of subtree(tree, n.id).slice(1)) {
      if (!out.has(d)) out.set(d, { groupId: d, relation: "under", isLead: false });
    }
  }
  return out;
}
