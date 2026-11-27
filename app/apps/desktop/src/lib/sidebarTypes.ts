// The sectioned web sidebar (picked option A, three columns) and the note
// list beside it. Shapes mirror the server's vault/org read routes; all of
// them are computed over the caller's readable set, so nothing here can
// widen what a person sees.

export interface TypeCount {
  value: string;
  count: number;
}

export interface TeamRow {
  groupId: string;
  name: string;
  kind: "group" | "department";
  noteCount: number;
  locked?: boolean;
  isMember: boolean;
  /** The caller's own teams only: how many people are in it. */
  memberCount?: number;
  /** The caller's own teams only: the folders it holds a grant on (its space), ordered by path. */
  folders?: { id: string; vaultId: string }[];
}

export interface FactorySummary {
  id: string;
  name: string;
  status: "active" | "paused";
  vaultId: string;
  canReview: boolean;
}

/** An agent participant, as the participant registry lists it. */
export interface AgentRow {
  id: string;
  name: string;
  color: string;
}

/** A connected source the caller may see (owners/admins only; members get none). */
export interface SourceSummary {
  id: string;
  name: string;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  enabled: boolean;
}

export interface NoteListItem {
  docId: string;
  relPath: string;
  excerpt: string | null;
  approval: "approved" | "draft" | "none";
  freshness: "fresh" | "due" | "overdue" | "stale" | "unapproved" | null;
  team: string | null;
  updatedAt: string | null;
  ownerName: string | null;
  /** When the page was made (older servers leave it out). */
  createdAt?: string | null;
  /** Its frontmatter `tags`, at most 8 (older servers leave it out). */
  tags?: string[];
  /** Its page icon from `noam_icon` (an emoji, or a Lucide id + colour), else null. */
  icon?: NoteListIcon | null;
  /** Its first frontmatter `type` (older servers leave it out): a page with no icon of its own draws its type's. */
  type?: string | null;
  /** Client-only: the knowledge base section a row sits in (the knowledge base list groups by it). */
  section?: string | null;
  /** Only when asked with `properties=1`: its flat frontmatter as text, null while its text has not reached the server. */
  properties?: Record<string, string[]> | null;
}

export type NoteListIcon = { kind: "emoji"; value: string } | { kind: "lucide"; id: string; color: string | null };

export interface NoteListPage {
  items: NoteListItem[];
  nextCursor: string | null;
  total: number;
}

export interface NoteListQuery {
  type?: string;
  folderId?: string;
  teamGroupId?: string;
  /** `1` with `teamGroupId`: the team and every team under it (a team space rolls up). */
  subteams?: 1;
  cursor?: string;
  limit?: number;
  /** Newest edit first (the default), A to Z by index title, newest page first, or A to Z by the name a row shows. */
  sort?: "updated" | "title" | "created" | "name";
  /** `1` adds each row's frontmatter, `canEdit` and `approvedAt` (the list's page property chips; the table and board views). */
  properties?: 1;
  /** One of the caller's saved filters: only the pages that meet its rules. */
  filterId?: string;
}

export type FilterField = "type" | "team" | "tag" | "status" | "owner" | "updated";
export type FilterOp = "is" | "is_not" | "within";

/** One rule of a saved filter. `label` is the team's or person's name when `value` is an id (null once it is gone). */
export interface FilterRule {
  field: FilterField;
  op: FilterOp;
  value: string;
  label?: string | null;
}

/** A person's own saved list of pages (the sidebar's Filters group). */
export interface SavedFilter {
  id: string;
  name: string;
  rules: FilterRule[];
}

/** What a rule can be about, read off the pages this person can open. */
export interface FilterOptions {
  types: string[];
  tags: string[];
  teams: { id: string; name: string }[];
  owners: { id: string; name: string }[];
}

/** What a type's property holds (the type window's second pick). */
export type TypePropertyKind = "text" | "number" | "date" | "checkbox" | "tags" | "people" | "pages";

export interface PageTypeProperty {
  /** The frontmatter key, as pages write it. */
  key: string;
  kind: TypePropertyKind;
  /** A page with every required property counts as this type without saying so. */
  required: boolean;
}

/** A type as the workspace set it up: its name and its properties (`GET …/page-types`). */
export interface PageType {
  /** The name trimmed and lowercased; what the routes are keyed by. */
  key: string;
  name: string;
  properties: PageTypeProperty[];
  updatedAt?: string;
}

export interface SidebarPrefs {
  order: string[];
  hidden: string[];
  pinned: { kind: string; id: string }[];
  /** Null while the person has never saved prefs: the order is then the server's default, not a choice. */
  updatedAt?: string | null;
}

/**
 * A space in the person's switcher from the team tree (`GET /api/orgs/:orgId/team-spaces`):
 * a team they are in (`own`), one above it (`above`), or one under a team they lead
 * (`under`). Every one rolls up the teams inside it: `folders` is the whole subtree's.
 */
export interface TeamSpaceRow {
  groupId: string;
  name: string;
  kind: "group" | "department";
  relation: "own" | "above" | "under";
  /** The caller leads this team. */
  isLead: boolean;
  /** The team it is part of, when that one is in the caller's list too. */
  parentId: string | null;
  /** The teams directly inside it that are in the caller's list. */
  childIds: string[];
  /** People across the team and everything under it. */
  memberCount: number;
  /** Teams under it, all the way down. */
  teamCount: number;
  /** Every folder of the team and the teams under it; `own` marks the team's own. */
  folders: { id: string; vaultId: string; own?: boolean }[];
}

export interface TeamHomeRowBase {
  docId: string;
  relPath: string;
  /** The team the page belongs to (the closest one holding its folder). */
  team: string | null;
  updatedAt: string;
}

export interface TeamHomeSection<T> {
  total: number;
  items: (TeamHomeRowBase & T)[];
}

/** A team's linked home (`GET /api/vaults/:vaultId/team-spaces/:groupId/home`). */
export interface TeamHome {
  team: {
    groupId: string;
    name: string;
    relation: "own" | "above" | "under";
    isLead: boolean;
    /** It has teams under it: the home is a roll-up. */
    rollup: boolean;
    /** The teams it sits inside, the top first. */
    chain: { groupId: string; name: string; isSpace: boolean }[];
    lead: { name: string; color: string | null } | null;
    /** The teams right under it that are the reader's own spaces. */
    children: { groupId: string; name: string; isSpace: boolean }[];
    /** How many teams right under it are not the reader's spaces (never named). */
    hiddenTeams?: number;
    teamCount: number;
    people: { count: number; sample: { name: string; color: string | null }[] };
  };
  sections: {
    knowledgeBase: TeamHomeSection<{ status: "verified" | "in_review" | "draft" }>;
    projects: TeamHomeSection<{ owner: string | null; status: string | null }>;
    meetings: TeamHomeSection<{ date: string; people: number | null }>;
    working?: TeamHomeSection<{ editor: string | null }>;
    changed?: TeamHomeSection<{ change: "published" | "new" | "draft" | "edited" }>;
  };
}
