import type { NoteListItem } from "../lib/sidebarTypes";
import { itemPill, itemTitle } from "./sidebarModel";

// The notes-list column's View menu (picked option A "One View menu", mockups
// + parity list in docs/design/list-header/): how the pages of one list are
// grouped, sorted and what each row shows. Nothing here reaches the server
// except the sort; the choice is device-local, per list.

export type ListGroup = "none" | "date" | "tag" | "status" | "owner";
export type ListSort = "updated" | "title" | "created";
export type RowField = "tags" | "status" | "preview" | "owner";

export interface ListViewPrefs {
  group: ListGroup;
  sort: ListSort;
  show: Record<RowField, boolean>;
}

export const DEFAULT_LIST_VIEW: ListViewPrefs = {
  group: "none",
  sort: "updated",
  show: { tags: true, status: true, preview: true, owner: true },
};

export const GROUP_OPTIONS: { value: ListGroup; label: string }[] = [
  { value: "none", label: "None" },
  { value: "date", label: "Date updated" },
  { value: "tag", label: "Tag" },
  { value: "status", label: "Status" },
  { value: "owner", label: "Owner" },
];

export const SORT_OPTIONS: { value: ListSort; label: string; hint: string; short: string }[] = [
  { value: "updated", label: "Last updated", hint: "newest first", short: "Updated" },
  { value: "title", label: "Title A to Z", hint: "", short: "Title" },
  { value: "created", label: "Date created", hint: "newest first", short: "Created" },
];

export const ROW_FIELDS: { value: RowField; label: string }[] = [
  { value: "tags", label: "Tags" },
  { value: "status", label: "Status" },
  { value: "preview", label: "Preview text" },
  { value: "owner", label: "Owner" },
];

export function listViewKey(vaultId: string, listKey: string): string {
  return `noam.web.listView.${vaultId}.${listKey}`;
}

const GROUPS = new Set<string>(GROUP_OPTIONS.map((o) => o.value));
const SORTS = new Set<string>(SORT_OPTIONS.map((o) => o.value));

/** Whatever localStorage held, as a valid choice (anything unknown falls back to the default). */
export function parseListView(raw: unknown): ListViewPrefs {
  if (!raw || typeof raw !== "object") return DEFAULT_LIST_VIEW;
  const r = raw as Record<string, unknown>;
  const show = { ...DEFAULT_LIST_VIEW.show };
  if (r.show && typeof r.show === "object") {
    for (const f of ROW_FIELDS) {
      const v = (r.show as Record<string, unknown>)[f.value];
      if (typeof v === "boolean") show[f.value] = v;
    }
  }
  return {
    group: typeof r.group === "string" && GROUPS.has(r.group) ? (r.group as ListGroup) : DEFAULT_LIST_VIEW.group,
    sort: typeof r.sort === "string" && SORTS.has(r.sort) ? (r.sort as ListSort) : DEFAULT_LIST_VIEW.sort,
    show,
  };
}

/** What the server is asked for: "Title A to Z" is by the name each row shows (`sort=name`). */
export function serverSort(sort: ListSort): "updated" | "created" | "name" {
  return sort === "title" ? "name" : sort;
}

export function sortShort(sort: ListSort): string {
  return SORT_OPTIONS.find((o) => o.value === sort)?.short ?? "Updated";
}

/** The search box: title, preview text and tags, case-insensitive; every word must match. */
export function filterRows(items: NoteListItem[], text: string): NoteListItem[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return items;
  return items.filter((it) => {
    const hay = [itemTitle(it.relPath), it.excerpt ?? "", ...(it.tags ?? [])].join(" ").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export interface RowGroup {
  key: string;
  /** Null for the one group of an ungrouped list (no group header is drawn). */
  label: string | null;
  /** Tag groups draw a "#". */
  hash?: boolean;
  items: NoteListItem[];
}

export const DATE_BUCKETS = ["Today", "Yesterday", "This week", "This month", "Earlier"] as const;

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Local calendar buckets: today, yesterday, the last 7 days, the last 30 days, earlier. */
export function dateBucket(iso: string | null | undefined, now: number): (typeof DATE_BUCKETS)[number] {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "Earlier";
  const today = startOfDay(now);
  const day = startOfDay(t);
  const days = Math.round((today - day) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "This week";
  if (days < 30) return "This month";
  return "Earlier";
}

const STATUS_ORDER = ["Stale", "Needs review", "Draft", "Approved"];

/**
 * The rows in the order the server sent them (already sorted), cut into
 * groups. A page with two tags shows under both; groups by tag or owner are
 * biggest first, "No tag" / "No status" / "No owner" last.
 */
export function groupRows(items: NoteListItem[], group: ListGroup, now: number): RowGroup[] {
  if (group === "none") return [{ key: "", label: null, items }];
  const by = new Map<string, { label: string; hash?: boolean; items: NoteListItem[] }>();
  const add = (key: string, label: string, it: NoteListItem, hash?: boolean) => {
    const g = by.get(key) ?? { label, hash, items: [] };
    g.items.push(it);
    by.set(key, g);
  };
  for (const it of items) {
    if (group === "date") {
      const b = dateBucket(it.updatedAt, now);
      add(b, b, it);
    } else if (group === "status") {
      const p = itemPill(it)?.text ?? "No status";
      add(p, p, it);
    } else if (group === "owner") {
      const o = it.ownerName?.trim() || "";
      add(o ? `o:${o.toLowerCase()}` : "none", o || "No owner", it);
    } else {
      const tags = it.tags ?? [];
      if (tags.length === 0) add("none", "No tag", it);
      for (const t of tags) add(`t:${t.toLowerCase()}`, t, it, true);
    }
  }
  const groups = [...by.entries()].map(([key, g]) => ({ key, label: g.label, hash: g.hash, items: g.items }));
  const rank = (g: RowGroup): number => {
    if (group === "date") return DATE_BUCKETS.indexOf(g.key as (typeof DATE_BUCKETS)[number]);
    if (group === "status") return g.key === "No status" ? 99 : STATUS_ORDER.indexOf(g.key);
    return 0;
  };
  return groups.sort((a, b) => {
    const lastA = a.key === "none" ? 1 : 0;
    const lastB = b.key === "none" ? 1 : 0;
    if (lastA !== lastB) return lastA - lastB;
    if (group === "date" || group === "status") return rank(a) - rank(b);
    return b.items.length - a.items.length || (a.label ?? "").localeCompare(b.label ?? "");
  });
}

/** The header's count: "7", or "50 of 6,056" while only some are loaded. */
export function pagesCount(shown: number, total: number): string {
  const n = (v: number) => v.toLocaleString("en-US");
  return total > shown ? `${n(shown)} of ${n(total)}` : n(total);
}

export function pagesWord(total: number): string {
  return total === 1 ? "page" : "pages";
}

/** "7 pages", "1 page", "50 of 120 pages". */
export function pagesLine(shown: number, total: number): string {
  return `${pagesCount(shown, total)} ${pagesWord(total)}`;
}

/**
 * Where the list's "+" puts a new page, or null when there is nowhere it can
 * safely go yet. `rowsFolder` is the folder most of the loaded rows live in
 * (null with no rows); `home` is where New note would put a page for this list
 * ("" = the root; the space's folder inside a team; the My notes folder for My
 * notes; null = not known).
 *
 * A type's page goes where that type's pages already live. All notes and My
 * notes never guess from the rows on screen: they use `home`, so an empty My
 * notes list can never drop a private page at the shared root.
 */
export function newPageFolder(
  kind: "all" | "type" | "team" | "mine",
  rowsFolder: string | null,
  home: string | null,
): string | null {
  // No home known: the space is still loading, so nothing is made anywhere yet.
  if (home === null) return kind === "team" ? rowsFolder : null;
  if (kind === "type") return rowsFolder ?? home;
  if (kind === "team") return rowsFolder;
  return home;
}

/**
 * Inside a team or My notes, the folder most rows live in only counts when it
 * is inside the space: a team's list also holds pages a wider grant reaches,
 * and a new page must not land outside the space it was made from.
 */
export function rowsFolderIn(folder: string | null, roots: readonly { path: string }[] | null): string | null {
  if (folder === null || roots === null) return folder;
  const f = folder.toLowerCase();
  return roots.some((r) => f === r.path.toLowerCase() || f.startsWith(`${r.path.toLowerCase()}/`)) ? folder : null;
}

/**
 * The person's remembered space (a team, My notes) is not the one in effect,
 * and what would bring it has not answered yet. A key that still has no space
 * once its source HAS answered is stale (they left the team): not pending.
 */
export function spacePending(
  pickedKey: string | null,
  currentKey: string | null,
  loaded: { teams: boolean; personal: boolean },
): boolean {
  if (!pickedKey || pickedKey === currentKey) return false;
  if (pickedKey.startsWith("team:")) return !loaded.teams;
  if (pickedKey === "personal") return !loaded.personal;
  return false;
}

/** Arrow keys in the View menu: a step, an end, or null for any other key. */
export function menuStep(key: string): 1 | -1 | "first" | "last" | null {
  if (key === "ArrowDown") return 1;
  if (key === "ArrowUp") return -1;
  if (key === "Home") return "first";
  if (key === "End") return "last";
  return null;
}
