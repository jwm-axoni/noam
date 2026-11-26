// Wire shapes for the org Home page (banner, link tiles, Featured pages and
// News posts) and the Recent changes feed, as served by `GET /api/orgs/:orgId/home` and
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

/** A page's cover, read from its own frontmatter (`noam_cover`). */
export type HomeCover = { kind: "preset"; id: string } | { kind: "image"; path: string; y: number };

/**
 * A Featured card, resolved for the reader: a page they cannot open comes back
 * `restricted` with its ids only and is not drawn.
 */
export type HomeFeatured =
  | { docId: string; vaultId: string; restricted: true }
  | {
      docId: string;
      vaultId: string;
      restricted: false;
      title: string;
      relPath: string;
      /** The page's top-level folder. */
      team: string | null;
      owner: { id: string; name: string | null; color: string | null } | null;
      excerpt: string | null;
      cover: HomeCover | null;
      /** Its live text is the text of its current approval. */
      verified: boolean;
      stale?: boolean;
    };

export interface HomeNewsPost {
  id: string;
  title: string;
  body: string;
  /** The team it is from; null when none was picked or that team is gone. */
  group: { id: string; name: string } | null;
  groupId: string | null;
  /** Where it opens, or null. */
  target: HomeLinkTarget | null;
  postedBy: HomePerson | null;
  postedAt: string | null;
}

export interface OrgHome {
  banner: HomeBanner | null;
  linkGroups: HomeLinkGroup[];
  /** In the order the admins set. */
  featured: HomeFeatured[];
  /** Newest first. */
  news: HomeNewsPost[];
  updatedAt?: string | null;
  /** Owner/admin: may edit Home. */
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
  /** The agent that made the change, when one did (an automation's run-as agent). */
  agent?: { participantId: string; name: string; color: string | null } | null;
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
