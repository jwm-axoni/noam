import type { KnowledgeBaseTree } from "../lib/api";
import type { NoteListItem } from "../lib/sidebarTypes";
import { itemTitle } from "./sidebarModel";

// The knowledge base front page (picked option B "Wiki front page", mockups +
// parity list in docs/design/sidebar-v2/) and the list its "See all" opens
// (option A's list, grouped by section). Everything is cut from ONE read, the
// knowledge base's own tree, which already answers each reader with the pages
// and the text they may see (a published-only reader gets published pages).
//
// A SECTION is the first folder under the knowledge base: "Knowledge base/HR/
// Leave.md" is in HR. A page right under the knowledge base is in General.

export type KbPage = KnowledgeBaseTree["pages"][number];

export const GENERAL_SECTION = "General";
/** Pages a section's card lists before "See all". */
export const CARD_PAGES = 4;
export const RECENT_VERIFIED = 3;
/** Search results the front page lists under its box. */
export const SEARCH_RESULTS_MAX = 8;

/** The section a page sits in, by its path under the knowledge base (null = General). */
export function sectionOf(kbPath: string, relPath: string): string | null {
  const prefix = `${kbPath.toLowerCase()}/`;
  const rest = relPath.toLowerCase().startsWith(prefix) ? relPath.slice(prefix.length) : relPath;
  const parts = rest.split("/").filter(Boolean);
  return parts.length > 1 ? parts[0] : null;
}

export function sectionKey(name: string | null): string {
  return name === null ? "none" : `s:${name.toLowerCase()}`;
}

/** A tree page as a list row. `section` is what the list groups by. */
export function kbListItem(kbPath: string, p: KbPage): NoteListItem {
  return {
    docId: p.docId,
    relPath: p.relPath,
    excerpt: p.excerpt ?? null,
    // The shield means "what you are reading is the verified text"; a draft or a page in review says so.
    approval: p.status === "verified" || p.access === "published" ? "approved" : "draft",
    freshness: p.access === "live" && p.status === "in_review" ? "due" : null,
    team: null,
    updatedAt: p.updatedAt ?? p.publishedAt ?? null,
    ownerName: p.ownerName ?? null,
    tags: p.tags ?? [],
    icon: p.icon ?? null,
    type: p.type ?? null,
    section: sectionOf(kbPath, p.relPath) ?? GENERAL_SECTION,
  };
}

export function kbListItems(tree: KnowledgeBaseTree): NoteListItem[] {
  return tree.pages.map((p) => kbListItem(tree.knowledgeBase.path, p));
}

/** Newest first; a page with no date goes last, then by name so the order never jumps. */
function byNewest(a: NoteListItem, b: NoteListItem): number {
  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  return tb - ta || itemTitle(a.relPath).localeCompare(itemTitle(b.relPath));
}

/** The knowledge base list sorts in the browser (its rows are all loaded). */
export function sortKbRows(items: readonly NoteListItem[], sort: "updated" | "title" | "created"): NoteListItem[] {
  const out = [...items];
  if (sort === "title") out.sort((a, b) => itemTitle(a.relPath).localeCompare(itemTitle(b.relPath), undefined, { sensitivity: "base" }));
  else out.sort(byNewest);
  return out;
}

/** An outline icon for a section, guessed from its name (a section has no icon of its own yet). */
export function sectionIcon(name: string): string {
  const n = name.toLowerCase();
  const has = (...words: string[]) => words.some((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(n));
  if (has("hr", "people", "hiring", "team", "onboarding")) return "users";
  if (has("finance", "expenses", "billing", "pricing", "payroll")) return "receipt-text";
  if (has("it", "security", "access", "privacy")) return "lock";
  if (has("legal", "compliance", "contracts")) return "scale";
  if (has("sales", "customers", "deals")) return "handshake";
  if (has("marketing", "brand", "news")) return "megaphone";
  if (has("engineering", "product", "data")) return "workflow";
  return "book-open";
}

export interface KbSection {
  key: string;
  name: string;
  icon: string;
  count: number;
  /** Its most recently verified (else updated) pages, at most {@link CARD_PAGES}. */
  top: NoteListItem[];
  /** The page "See all" opens beside the list: the section's newest. */
  firstDocId: string | null;
  /** The section's own folder, when this person's read lists it. General has none. */
  folderId: string | null;
}

/** The folders right under the knowledge base: its sections, by lowercased name. */
function sectionFolders(tree: KnowledgeBaseTree): Map<string, { id: string; name: string }> {
  const out = new Map<string, { id: string; name: string }>();
  for (const f of tree.folders) {
    if (f.parentId === tree.knowledgeBase.folderId) out.set(f.name.toLowerCase(), { id: f.id, name: f.name });
  }
  return out;
}

/**
 * One card per section, biggest first, General last. `withEmpty` adds the sections
 * that hold no page yet, for the people who manage the knowledge base: a section
 * just added shows at once. Everyone else's page is as it was.
 */
export function kbSections(tree: KnowledgeBaseTree, opts: { withEmpty?: boolean } = {}): KbSection[] {
  const folders = sectionFolders(tree);
  const by = new Map<string, { name: string; items: NoteListItem[] }>();
  // When each page was last VERIFIED. A row's own time is its last edit for someone
  // who reads drafts, so the cards never order by it.
  const verifiedAt = new Map(tree.pages.map((p) => [p.docId, p.publishedAt ? Date.parse(p.publishedAt) : 0]));
  const byVerified = (a: NoteListItem, b: NoteListItem) =>
    (verifiedAt.get(b.docId) ?? 0) - (verifiedAt.get(a.docId) ?? 0) || byNewest(a, b);
  for (const it of kbListItems(tree)) {
    const name = it.section ?? GENERAL_SECTION;
    const key = name === GENERAL_SECTION ? "none" : sectionKey(name);
    const g = by.get(key) ?? { name, items: [] };
    g.items.push(it);
    by.set(key, g);
  }
  if (opts.withEmpty) {
    for (const f of folders.values()) {
      // A folder named General is the General card: pages with no section sit there too.
      const key = f.name.toLowerCase() === GENERAL_SECTION.toLowerCase() ? "none" : sectionKey(f.name);
      if (!by.has(key)) by.set(key, { name: f.name, items: [] });
    }
  }
  return [...by.entries()]
    .map(([key, g]) => {
      const sorted = [...g.items].sort(byNewest);
      // Verified pages lead the card, the most recently verified first: the front page is the trusted view.
      const top = [
        ...sorted.filter((i) => i.approval === "approved").sort(byVerified),
        ...sorted.filter((i) => i.approval !== "approved"),
      ].slice(0, CARD_PAGES);
      // The folder's own spelling is the section's name, when this person's read has the folder.
      const folder = key === "none" ? null : (folders.get(g.name.toLowerCase()) ?? null);
      const name = folder?.name ?? g.name;
      return {
        key,
        name,
        icon: sectionIcon(name),
        count: g.items.length,
        top,
        firstDocId: sorted[0]?.docId ?? null,
        folderId: folder?.id ?? null,
      };
    })
    .sort((a, b) => {
      const lastA = a.key === "none" ? 1 : 0;
      const lastB = b.key === "none" ? 1 : 0;
      return lastA - lastB || b.count - a.count || a.name.localeCompare(b.name);
    });
}

/** "RECENTLY VERIFIED": the newest verifications this reader can see. */
export function recentlyVerified(tree: KnowledgeBaseTree): { item: NoteListItem; at: string }[] {
  const kbPath = tree.knowledgeBase.path;
  return tree.pages
    .filter((p) => p.publishedAt && (p.status === "verified" || p.access === "published"))
    .sort((a, b) => Date.parse(b.publishedAt!) - Date.parse(a.publishedAt!))
    .slice(0, RECENT_VERIFIED)
    .map((p) => ({ item: kbListItem(kbPath, p), at: p.publishedAt! }));
}

/** "Demo Team knowledge base" / "People team knowledge base". */
export function kbTitle(spaceName: string): string {
  return `${spaceName} knowledge base`;
}

/** The line under the title: who it is for, then "24 pages, 3 sections." */
export function kbSubtitle(kind: "company" | "team", pages: number, sections: number): string {
  const lead =
    kind === "company"
      ? "The company wiki. Every page here is verified by its owner."
      : "This team's wiki. Every page here is verified by its owner.";
  if (pages === 0) return lead;
  const p = `${pages.toLocaleString("en-US")} ${pages === 1 ? "page" : "pages"}`;
  const s = `${sections} ${sections === 1 ? "section" : "sections"}`;
  return `${lead} ${p}, ${s}.`;
}

/** The front page's box: pages whose name, preview, section or tags hold every typed word, best (name) matches first. */
export function searchKb(tree: KnowledgeBaseTree, text: string): NoteListItem[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: { it: NoteListItem; inName: number }[] = [];
  for (const it of kbListItems(tree)) {
    const name = itemTitle(it.relPath).toLowerCase();
    const hay = [name, it.excerpt ?? "", it.section ?? "", ...(it.tags ?? [])].join(" ").toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    scored.push({ it, inName: words.filter((w) => name.includes(w)).length });
  }
  return scored
    .sort((a, b) => b.inName - a.inName || byNewest(a.it, b.it))
    .slice(0, SEARCH_RESULTS_MAX)
    .map((s) => s.it);
}

/** What the front page shows when there is nothing to list. */
export function kbEmptyState(input: {
  hasKb: boolean;
  isAdmin: boolean;
  writes: boolean;
  spaceKind: "company" | "team";
}): { text: string; action: "setup" | "new-page" | null } {
  if (!input.hasKb) {
    return input.isAdmin
      ? {
          text:
            input.spaceKind === "company"
              ? "This workspace has no knowledge base yet. Set one up and the pages people verify will show here."
              : "This team has no knowledge base yet. Set one up and the pages the team verifies will show here.",
          action: "setup",
        }
      : { text: "There is no knowledge base here yet. A workspace owner or admin can set one up.", action: null };
  }
  return input.writes
    ? { text: "No pages yet. Write the first one, or publish a page you already have from its ⋯ menu.", action: "new-page" }
    : { text: "No verified pages yet. Pages show here once they are verified.", action: null };
}

// ---- Adding, renaming and deleting sections (picked option A "on the front page",
// mockups + parity list in docs/design/kb-sections/). A section IS a folder right
// under the knowledge base, so each of these is an ordinary folder write and adds
// no permission: the server refuses whoever may not edit that folder.

export const SECTION_NAME_MAX = 60;

/** Every section name this person's read knows, General included (it is taken too). */
export function sectionNames(tree: KnowledgeBaseTree): string[] {
  const names = new Map<string, string>();
  for (const f of sectionFolders(tree).values()) names.set(f.name.toLowerCase(), f.name);
  for (const p of tree.pages) {
    const n = sectionOf(tree.knowledgeBase.path, p.relPath);
    if (n && !names.has(n.toLowerCase())) names.set(n.toLowerCase(), n);
  }
  return [...names.values()];
}

/**
 * Why a typed name cannot be a section's, in plain words; null when it can.
 * `current` is the section being renamed: its own name (in any case) is not "taken".
 */
export function sectionNameProblem(typed: string, taken: readonly string[], current?: string): string | null {
  const name = typed.trim();
  if (!name) return "Give the section a name.";
  if (name.length > SECTION_NAME_MAX) return `Keep the name to ${SECTION_NAME_MAX} characters or fewer.`;
  // A section is a folder on every desktop that syncs this workspace: the same names a file may not have.
  if (/[\\/:*?"<>|]/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) return 'A name can\'t contain / \\ : * ? " < > |';
  if (name.startsWith(".")) return "A name can't start with a dot.";
  if (name.endsWith(".")) return "A name can't end with a dot.";
  // A page's file is "<name>.md": a section of that name would share a path with a page.
  if (/\.(md|html?)$/i.test(name)) return "A name can't end in .md or .html.";
  const lower = name.toLowerCase();
  if (lower === GENERAL_SECTION.toLowerCase()) return "General is where pages without a section go. Pick another name.";
  if (lower !== current?.toLowerCase() && taken.some((t) => t.toLowerCase() === lower)) {
    return "There is already a section with that name.";
  }
  return null;
}

/** Where a new section's folder goes. */
export function sectionPath(kbPath: string, name: string): string {
  return `${kbPath}/${name.trim()}`;
}

/** Why "Delete section" is off: a section goes only once it is empty. Null when it may go. */
export function deleteSectionBlock(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? "Move its 1 page out first" : `Move its ${count.toLocaleString("en-US")} pages out first`;
}

type SectionRefusal = { status?: number; body?: { code?: string } } | null;

/** Why a section was not added, renamed or deleted: by the server's `code` or status, never its wording. */
export function sectionError(action: "add" | "rename" | "delete", error: unknown): string {
  const e = error as SectionRefusal;
  const code = e?.body?.code;
  if (code === "folder_not_empty") {
    return "This section isn't empty. It may hold pages or folders you can't see. Move them out first.";
  }
  if (e?.status === 403) return "You can't change the sections of this knowledge base.";
  if (e?.status === 404) return action === "add" ? "This knowledge base is no longer there." : "This section is no longer there.";
  if (action === "rename" && e?.status === 400) return "There is already a section with that name.";
  return action === "add"
    ? "Couldn't add the section. Try again."
    : action === "rename"
      ? "Couldn't rename the section. Try again."
      : "Couldn't delete the section. Try again.";
}
