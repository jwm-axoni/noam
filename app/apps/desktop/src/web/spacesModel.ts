import type { NeedsReviewCounts, NeedsReviewItem } from "../lib/reviewTypes";
import type { TeamRow, TeamSpaceRow } from "../lib/sidebarTypes";
import { colorSlot, listQuery, type DrawnSection, type ListSelection } from "./sidebarModel";
import type { WebTreeFolder, WebTreeNode } from "./tree";

// Spaces (picked option B1 "space cards in the menu", switching like A2:
// the sidebar is scoped to the picked space). There are exactly three kinds,
// and none of them is something a member makes:
//   - company: the vault itself, everyone in it;
//   - team: a group or department the person is IN, whose space is the
//     folders that team holds a grant on (admins make teams and grant them);
//   - personal: the person's own My notes folder.
// A space only narrows what the sidebar shows. It never decides what anyone
// can open: every list is still the server's readable set, intersected.

export type SpaceKind = "company" | "team" | "personal";

export interface Space {
  /** "company", "personal" or `team:<groupId>`; what the device remembers. */
  key: string;
  kind: SpaceKind;
  name: string;
  /** The card's second line: "Company · everyone", "Team · 4 people", "Personal · only you". */
  sub: string;
  /** Pages in it, as the sidebar counts them; null while unknown. */
  count: number | null;
  /** The card's monogram (a lock is drawn for personal instead). */
  initial: string;
  /** Palette slot 0-7 for a team's monogram. */
  color: number;
  groupId?: string;
  /** The folders the space is made of, in THIS vault: a team's granted folders, or My notes. */
  roots: { id: string; path: string }[];
  /**
   * Where a team sits for this person (the team tree): their own team, one
   * above it, or one under a team they lead. Absent on the company, My notes
   * and a team from the old flat list.
   */
  relation?: "own" | "above" | "under";
  /** The person leads this team. */
  isLead?: boolean;
  /** The team it is part of, when that one is a space here too. */
  parentId?: string | null;
  /** The teams directly inside it that are spaces here too. */
  childIds?: string[];
  /** Teams under it, all the way down (0 for a team with none). */
  teamCount?: number;
  /** Where New note lands: the team's own first folder (a roll-up's roots include its sub-teams'). */
  home?: { id: string; path: string } | null;
}

/** Cards the menu shows before "Show N more". */
export const MENU_MAX = 3;

export const COMPANY_KEY = "company";
export const PERSONAL_KEY = "personal";

function monogram(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
}

/** Every folder in the tree by id, with its path. */
export function folderIndex(tree: readonly WebTreeNode[]): Map<string, WebTreeFolder> {
  const out = new Map<string, WebTreeFolder>();
  const walk = (nodes: readonly WebTreeNode[]) => {
    for (const n of nodes) {
      if (n.kind !== "folder") continue;
      if (n.id) out.set(n.id, n);
      walk(n.children);
    }
  };
  walk(tree);
  return out;
}

/** Is `path` inside one of the folder paths (case-insensitive, like the server's paths)? */
export function underRoots(path: string, roots: readonly { path: string }[]): boolean {
  const p = path.toLowerCase();
  return roots.some((r) => p.startsWith(`${r.path.toLowerCase()}/`));
}

/** Pages under the roots, leaving out index pages and folder companions as every count does. */
export function countUnder(tree: readonly WebTreeNode[], roots: readonly { path: string }[]): number {
  let n = 0;
  const walk = (nodes: readonly WebTreeNode[]) => {
    for (const node of nodes) {
      if (node.kind === "folder") walk(node.children);
      else if (!node.hidden && underRoots(node.path, roots)) n++;
    }
  };
  walk(tree);
  return n;
}

/** Drop roots nested inside another root, so a page is never counted or drawn twice. */
function outermost(roots: { id: string; path: string }[]): { id: string; path: string }[] {
  const sorted = [...roots].sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  const out: { id: string; path: string }[] = [];
  for (const r of sorted) if (!underRoots(r.path, out) && !out.some((o) => o.id === r.id)) out.push(r);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function peopleCount(n: number): string {
  return `${n} ${n === 1 ? "person" : "people"}`;
}

/**
 * A team card's second line (picked mockup A): "All your teams · 150 people"
 * for a team the person leads with teams under it, "Your team · 9 people" for
 * their own, "Team · 42 people" for one above or under theirs.
 */
export function teamSub(row: Pick<TeamSpaceRow, "relation" | "isLead" | "teamCount" | "memberCount">): string {
  const lead = row.relation === "own" && row.isLead && row.teamCount > 0;
  const what = lead ? "All your teams" : row.relation === "own" ? "Your team" : "Team";
  return `${what} · ${peopleCount(row.memberCount)}`;
}

/**
 * The spaces a person belongs to in this vault: the company first, then the
 * teams they are in (by name) whose folders are in this vault and in their
 * tree, then My notes. A team with no folder here is not a space here.
 */
export function buildSpaces(input: {
  vaultId: string;
  vaultName: string;
  companyCount: number | null;
  teams: readonly TeamRow[] | null;
  /** The team tree's spaces; when present they replace `teams`. */
  teamSpaces?: readonly TeamSpaceRow[] | null;
  personal: { folderId: string; path: string } | null;
  tree: readonly WebTreeNode[];
}): Space[] {
  const folders = folderIndex(input.tree);
  const rootsOf = (list: readonly { id: string; vaultId: string }[] | undefined) =>
    outermost(
      (list ?? [])
        .filter((f) => f.vaultId === input.vaultId)
        .map((f) => folders.get(f.id))
        .filter((f): f is WebTreeFolder => !!f && !!f.id)
        .map((f) => ({ id: f.id!, path: f.path })),
    );
  const spaces: Space[] = [
    {
      key: COMPANY_KEY,
      kind: "company",
      name: input.vaultName,
      sub: "Company · everyone",
      count: input.companyCount,
      initial: monogram(input.vaultName),
      color: colorSlot(input.vaultName),
      roots: [],
    },
  ];
  if (input.teamSpaces) {
    // The team tree: every team rolls up the ones inside it, so its roots are
    // the whole subtree's folders. A team with no folder here is not a space here.
    const rows = [...input.teamSpaces].sort((a, b) => a.name.localeCompare(b.name));
    const here = new Map<string, { row: TeamSpaceRow; roots: { id: string; path: string }[] }>();
    for (const row of rows) {
      const roots = rootsOf(row.folders);
      if (roots.length > 0) here.set(row.groupId, { row, roots });
    }
    for (const { row, roots } of here.values()) {
      spaces.push({
        key: `team:${row.groupId}`,
        kind: "team",
        name: row.name,
        sub: teamSub(row),
        count: countUnder(input.tree, roots),
        initial: monogram(row.name),
        color: colorSlot(row.name),
        groupId: row.groupId,
        roots,
        relation: row.relation,
        isLead: row.isLead,
        parentId: row.parentId && here.has(row.parentId) ? row.parentId : null,
        childIds: row.childIds.filter((id) => here.has(id)),
        teamCount: row.teamCount,
        home: rootsOf(row.folders.filter((f) => f.own))[0] ?? null,
      });
    }
  } else {
    const teams = [...(input.teams ?? [])]
      .filter((t) => t.isMember)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const t of teams) {
      const roots = rootsOf(t.folders);
      if (roots.length === 0) continue;
      const people = t.memberCount ?? null;
      spaces.push({
        key: `team:${t.groupId}`,
        kind: "team",
        name: t.name,
        sub: people === null ? "Team" : `Team · ${peopleCount(people)}`,
        count: countUnder(input.tree, roots),
        initial: monogram(t.name),
        color: colorSlot(t.name),
        groupId: t.groupId,
        roots,
      });
    }
  }
  if (input.personal) {
    const roots = [{ id: input.personal.folderId, path: input.personal.path }];
    spaces.push({
      key: PERSONAL_KEY,
      kind: "personal",
      name: "My notes",
      sub: "Personal · only you",
      count: countUnder(input.tree, roots),
      initial: "M",
      color: 0,
      roots,
    });
  }
  return spaces;
}

/**
 * The cards the menu draws: at most MENU_MAX until "Show more" is pressed.
 * The company and My notes always show (one each, and the two everyone has);
 * teams fill what is left, the current one first so the checked card is never hidden.
 */
export function menuSpaces(
  spaces: readonly Space[],
  currentKey: string,
  expanded: boolean,
): { shown: Space[]; more: number } {
  if (expanded || spaces.length <= MENU_MAX) return { shown: [...spaces], more: 0 };
  const company = spaces.filter((s) => s.kind === "company");
  const personal = spaces.filter((s) => s.kind === "personal");
  const teams = spaces.filter((s) => s.kind === "team");
  const room = Math.max(0, MENU_MAX - company.length - personal.length);
  const current = teams.find((t) => t.key === currentKey);
  const ordered = current ? [current, ...teams.filter((t) => t !== current)] : teams;
  const picked = new Set(ordered.slice(0, room));
  const shown = [...company, ...teams.filter((t) => picked.has(t)), ...personal];
  return { shown, more: spaces.length - shown.length };
}

/** A row in "Teams under you": a team, how deep it sits, and its own fold. */
export interface MenuTeamRow {
  space: Space;
  depth: number;
  /** Teams directly inside it that are spaces here; 0 draws its count instead of a fold. */
  children: number;
  open: boolean;
}

export interface SpaceMenu {
  /** "Your spaces": the person's own teams as cards, folded past MENU_MAX. */
  own: Space[];
  more: number;
  /** "Teams under you": under each team the person leads, the teams inside it, unfolded in place. */
  under: MenuTeamRow[];
  /** "Teams above yours": the teams the person's own sit inside, nearest first. */
  above: Space[];
  company: Space | null;
  personal: Space | null;
}

/**
 * The switcher's layout (picked mockup A for the exec, A for a member): own
 * teams as cards, the teams under a lead as rows that open in place ("5 teams ›"),
 * the teams above as rows, then the company and My notes as cards. `openTeams`
 * holds the rows the person unfolded; the current space's chain is always open,
 * so the checked row is never hidden.
 */
export function spaceMenu(
  spaces: readonly Space[],
  currentKey: string,
  opts: { expanded: boolean; openTeams: ReadonlySet<string> },
): SpaceMenu {
  const teams = spaces.filter((s) => s.kind === "team");
  const byGroup = new Map(teams.map((t) => [t.groupId!, t]));
  const own = teams.filter((t) => !t.relation || t.relation === "own");
  const under = teams.filter((t) => t.relation === "under");
  const company = spaces.find((s) => s.kind === "company") ?? null;
  const personal = spaces.find((s) => s.kind === "personal") ?? null;

  // Own cards: MENU_MAX of them before "Show N more teams" (the company and My notes have their own place below).
  const room = MENU_MAX;
  const current = own.find((t) => t.key === currentKey);
  const ordered = current ? [current, ...own.filter((t) => t !== current)] : own;
  const shownSet = new Set(opts.expanded || own.length <= room ? ordered : ordered.slice(0, room));
  const shownOwn = own.filter((t) => shownSet.has(t));

  // Rows under the person's teams: the current one's chain is open.
  const open = new Set(opts.openTeams);
  for (let at = byGroup.get(currentKey.replace(/^team:/, "")); at?.relation === "under"; ) {
    const parent = at.parentId ? byGroup.get(at.parentId) : undefined;
    if (!parent) break;
    open.add(parent.key);
    at = parent;
  }
  const kids = (t: Space) =>
    (t.childIds ?? [])
      .map((id) => byGroup.get(id))
      .filter((c): c is Space => !!c && c.relation === "under")
      .sort((a, b) => a.name.localeCompare(b.name));
  const rows: MenuTeamRow[] = [];
  const seen = new Set<string>();
  const add = (t: Space, depth: number) => {
    if (seen.has(t.key)) return;
    seen.add(t.key);
    const children = kids(t);
    const isOpen = children.length > 0 && open.has(t.key);
    rows.push({ space: t, depth, children: children.length, open: isOpen });
    if (isOpen) for (const c of children) add(c, depth + 1);
  };
  // Tops: an under team whose parent is not itself an under team (a team the person leads, or none here).
  const tops = under
    .filter((t) => !t.parentId || byGroup.get(t.parentId)?.relation !== "under")
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const t of tops) add(t, 0);

  // Above: walk up from each own team, nearest first; any left over (its child is not here) by name.
  const above: Space[] = [];
  for (const o of own) {
    for (let p = o.parentId ? byGroup.get(o.parentId) : undefined; p?.relation === "above"; p = p.parentId ? byGroup.get(p.parentId) : undefined) {
      if (!above.includes(p)) above.push(p);
    }
  }
  for (const t of teams.filter((x) => x.relation === "above").sort((a, b) => a.name.localeCompare(b.name))) {
    if (!above.includes(t)) above.push(t);
  }
  return { own: shownOwn, more: own.length - shownOwn.length, under: rows, above, company, personal };
}

/** The fold on a row with teams inside it: "5 teams". */
export function teamsLabel(n: number): string {
  return `${n} ${n === 1 ? "team" : "teams"}`;
}

/** Only teams are ever folded away, so the row names them. */
export function moreLabel(more: number): string {
  return `Show ${more} more ${more === 1 ? "team" : "teams"}`;
}

/** A remembered key, read back defensively (it lives in localStorage). */
export function parseSpaceKey(raw: unknown): string | null {
  if (raw === COMPANY_KEY || raw === PERSONAL_KEY) return raw;
  if (typeof raw === "string" && /^team:[^\s]{1,200}$/.test(raw)) return raw;
  return null;
}

/** The remembered space if it still exists, else the company (a team left, a feature turned off). */
export function resolveSpace(spaces: readonly Space[], key: string | null): Space {
  return spaces.find((s) => s.key === key) ?? spaces[0];
}

/** The line under the space's name on the switcher button. */
export function switcherSub(space: Space, vaultName: string): string {
  if (space.kind === "company") return "Company space";
  // A team from the tree says where it sits ("All your teams · 150 people"), as its card does.
  if (space.kind === "team" && space.relation) return space.sub;
  return `${space.kind === "team" ? "Team" : "Personal"} space · ${vaultName}`;
}

/**
 * Sections each kind of space draws. The company draws them all; a team or
 * personal space keeps only what it can scope: Inbox, All notes and Types.
 * Automations, Agents and Sources belong to the company.
 */
const SCOPED_SECTIONS: ReadonlySet<DrawnSection> = new Set(["inbox", "all_notes", "types"]);
export function sectionsFor(space: Space, sections: readonly DrawnSection[]): DrawnSection[] {
  if (space.kind === "company") return [...sections];
  return sections.filter((s) => SCOPED_SECTIONS.has(s));
}

/** The server filter that narrows a list to the space (none for the company). */
export function spaceScope(space: Space): { teamGroupId?: string; folderId?: string; subteams?: 1 } {
  if (space.kind === "team" && space.groupId) {
    // A team from the tree rolls up the teams inside it, as its roots do.
    return space.relation ? { teamGroupId: space.groupId, subteams: 1 } : { teamGroupId: space.groupId };
  }
  if (space.kind === "personal" && space.roots[0]) return { folderId: space.roots[0].id };
  return {};
}

/**
 * A list's query inside a space. Inside a team or personal space a
 * company-only selection (another team, My notes) reads as All notes.
 */
export function scopedListQuery(
  space: Space,
  list: ListSelection,
): { type?: string; teamGroupId?: string; folderId?: string; subteams?: 1; filterId?: string } {
  if (space.kind === "company") return listQuery(list);
  // A type or a saved filter narrows inside the space; it never leaves it.
  const type = list.kind === "type" ? { type: list.value } : list.kind === "filter" ? { filterId: list.id } : {};
  return { ...type, ...spaceScope(space) };
}

/** The list a space can show: company-only selections fall back to All notes. */
export function listInSpace(space: Space, list: ListSelection | null): ListSelection | null {
  if (!list || space.kind === "company") return list;
  // A team has its own knowledge base; My notes has none.
  if (list.kind === "kb") return space.kind === "team" ? list : { kind: "all" };
  return list.kind === "type" || list.kind === "filter" ? list : { kind: "all" };
}

/**
 * A team list opened in the company space: one saved from the old Teams
 * section, which spaces replaced. If it is one of the person's team spaces,
 * that space opens with its All notes; otherwise the list closes. `null`
 * means nothing to change.
 */
export function upgradeTeamList(
  spaces: readonly Space[],
  current: Space,
  list: ListSelection | null,
): { spaceKey: string | null; list: ListSelection | null } | null {
  if (!list || list.kind !== "team" || current.kind !== "company") return null;
  const team = spaces.find((s) => s.kind === "team" && s.key === `team:${list.groupId}`);
  return team ? { spaceKey: team.key, list: { kind: "all" } } : { spaceKey: null, list: null };
}

/** The middle list's second line: "HR · 5 pages". */
export function listSubtitle(space: Space, total: string): string {
  return space.kind === "company" ? total : `${space.name} · ${total}`;
}

/**
 * The Folders section inside a space. One root draws its contents (HR's
 * Onboarding and Policies, not a lone HR row); several draw the roots.
 */
export function scopedTree(tree: readonly WebTreeNode[], space: Space): WebTreeNode[] {
  if (space.kind === "company") return [...tree];
  const roots = space.roots.map((r) => findFolder(tree, r)).filter((f): f is WebTreeFolder => !!f);
  if (roots.length === 1) return roots[0].children;
  return roots;
}

/**
 * A space's folder in the tree, by id, else by path: a folder the registry
 * does not list (an owner's own My notes before its first listed note) is
 * still drawn from its notes' paths, with no id.
 */
export function findFolder(tree: readonly WebTreeNode[], root: { id: string; path: string }): WebTreeFolder | null {
  const byId = folderIndex(tree).get(root.id);
  if (byId) return byId;
  const want = root.path.toLowerCase();
  const walk = (nodes: readonly WebTreeNode[]): WebTreeFolder | null => {
    for (const n of nodes) {
      if (n.kind !== "folder") continue;
      if (n.path.toLowerCase() === want) return n;
      if (want.startsWith(`${n.path.toLowerCase()}/`)) return walk(n.children);
    }
    return null;
  };
  return walk(tree);
}

/** A card's count, short enough for the menu: 228, 6.1k, 12k. */
export function cardCount(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`;
}

/** Pages under a folder node, for its count pill (index pages and companions left out). */
export function folderNoteCount(folder: WebTreeFolder): number {
  let n = 0;
  for (const c of folder.children) n += c.kind === "folder" ? folderNoteCount(c) : c.hidden ? 0 : 1;
  return n;
}

/** Where New note puts a page: the space's first folder; the vault root for the company. */
export function newNoteFolder(space: Space): { id: string; path: string } | null {
  return space.kind === "company" ? null : (space.home ?? space.roots[0] ?? null);
}

const EMPTY_COUNTS: NeedsReviewCounts = { in_review: 0, overdue: 0, stale: 0, unapproved: 0, due: 0, total: 0 };

/** The Needs review feed inside a space: its pages only, counts taken from what is left. */
export function scopeFeed<F extends { items: NeedsReviewItem[]; counts: NeedsReviewCounts }>(
  feed: F,
  space: Space,
  vaultId: string,
): F {
  if (space.kind === "company") return feed;
  const items = feed.items.filter((i) => i.vaultId === vaultId && underRoots(i.relPath, space.roots));
  const counts = { ...EMPTY_COUNTS };
  for (const i of items) {
    const k = i.state as keyof NeedsReviewCounts;
    if (k in counts && k !== "total") counts[k] += 1;
    counts.total += 1;
  }
  return { ...feed, items, counts };
}
