// Wire shapes for the org Home page (banner, link tiles, announcement) and the
// "What's new" feed, as served by `GET /api/orgs/:orgId/home` and
// `GET /api/orgs/:orgId/whats-new`. Kept apart from `api.ts` so the pure web
// models can import them without the client.

export interface HomePerson {
  id: string;
  name: string;
}

export interface HomeBanner {
  title: string;
  body: string;
  updatedBy: HomePerson | null;
  updatedAt: string | null;
}

export type HomeLinkTarget =
  | {
      kind: "note";
      docId: string;
      vaultId?: string | null;
      /** True when the viewer can't read the note: no title or path is sent, and the tile is not drawn. */
      restricted?: boolean;
      title?: string | null;
      relPath?: string | null;
    }
  | { kind: "url"; href: string };

export interface HomeLink {
  label: string;
  icon: string;
  color: number;
  target: HomeLinkTarget;
}

export interface HomeLinkGroup {
  title: string;
  links: HomeLink[];
}

export interface HomeAnnouncement {
  title: string;
  body: string;
  pinnedBy: HomePerson | null;
  pinnedAt: string | null;
}

export interface OrgHome {
  banner: HomeBanner | null;
  linkGroups: HomeLinkGroup[];
  announcement: HomeAnnouncement | null;
  updatedAt?: string | null;
  /** Owner/admin: may edit the banner, links and announcement. */
  canEdit?: boolean;
}

export type WhatsNewFilter = "everything" | "approved" | "my-teams";

export type WhatsNewKind = "approved" | "updated" | "created" | "factory_output";

export interface WhatsNewItem {
  kind: WhatsNewKind;
  docId: string;
  vaultId: string;
  title: string;
  relPath: string;
  team: string | null;
  actor: HomePerson | null;
  at: string;
  approval: "approved" | "draft" | "none";
  excerpt: string | null;
  /** The note is flagged by freshness governance (not fresh). */
  stale?: boolean;
}

export interface WhatsNewPage {
  items: WhatsNewItem[];
  nextCursor: string | null;
}
