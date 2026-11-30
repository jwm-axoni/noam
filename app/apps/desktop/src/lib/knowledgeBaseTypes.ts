// Wire types of a knowledge base's settings (server `knowledge/base-settings-api.ts`,
// `GET|PUT /api/knowledge-bases/:folderId/settings`).

export type KbReviewer = { kind: "user" | "group"; id: string };
export type KbDraftWriters = "team" | "reviewers" | "company";
export type KbOverdueMode = "label" | "hide";

export interface KbTypeRule {
  type: string;
  /** null = never re-checked. */
  recheckDays: number | null;
  /** null = as the knowledge base says. */
  reviewersRequired: 1 | 2 | null;
}

export interface KbSettings {
  /** null = the default: the team's leads, else workspace owners and admins. */
  reviewers: KbReviewer[] | null;
  readScope: "company";
  draftWriters: KbDraftWriters;
  recheckDays: number;
  reviewersRequired: 1 | 2;
  overdueMode: KbOverdueMode;
  typeRules: KbTypeRule[];
  /** A section's own reviewers (a folder right under the knowledge base, or the knowledge base itself for General). An older server sends none. */
  sectionReviewers?: KbSectionReviewers[];
  /** People and groups who see pages needing a check in their Inbox, without publishing. An older server sends none. */
  alsoNotify?: KbReviewer[];
}

export interface KbSectionReviewers {
  folderId: string;
  reviewers: KbReviewer[];
}

/** One section of the knowledge base as the settings GET lists it; General (`general: true`) last. */
export interface KbSection {
  folderId: string;
  name: string;
  pages: number;
  general: boolean;
}

export interface KbSettingsView {
  knowledgeBase: { folderId: string; vaultId: string; name: string; path: string };
  space:
    | { kind: "team"; name: string; groupId: string; groupKind: string; memberCount: number }
    | { kind: "company"; name: string; groupId: null; groupKind: null; memberCount: null };
  companyName: string;
  settings: KbSettings;
  defaultReviewers: { kind: "leads"; teamName: string; people: { id: string; name: string }[] } | { kind: "admins" };
  directory: {
    people: { id: string; name: string }[];
    /** `memberCount` is null for a group a lead may not count (only their own team's). */
    groups: { id: string; name: string; kind: string; memberCount: number | null }[];
  };
  pageRules: { count: number; pages: { docId: string; relPath: string }[] };
  /** The sections the caller can see; an older server sends none. */
  sections?: KbSection[];
  manage: "admin" | "lead";
  updatedBy: { id: string; name: string | null } | null;
  updatedAt: string | null;
  /** Only on a PUT's answer. */
  sweep?: { evaluated: number };
}

/**
 * One row of `GET /api/orgs/:orgId/knowledge-bases` (any member). `canManage`
 * says whether the caller may open its Space settings.
 */
export interface KnowledgeBaseListItem {
  folderId: string;
  vaultId: string;
  /** null = the company's knowledge base. */
  groupId: string | null;
  path: string;
  writes: boolean;
  canManage?: boolean;
}
