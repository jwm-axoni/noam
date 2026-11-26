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
}

export interface NoteListPage {
  items: NoteListItem[];
  nextCursor: string | null;
  total: number;
}

export interface NoteListQuery {
  type?: string;
  folderId?: string;
  teamGroupId?: string;
  cursor?: string;
  limit?: number;
  /** `1` adds each row's frontmatter, `canEdit` and `approvedAt` (the table and board views). */
  properties?: 1;
}

export interface SidebarPrefs {
  order: string[];
  hidden: string[];
  pinned: { kind: string; id: string }[];
  /** Null while the person has never saved prefs: the order is then the server's default, not a choice. */
  updatedAt?: string | null;
}
