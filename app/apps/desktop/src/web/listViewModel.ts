import type { NoteListItem } from "../lib/sidebarTypes";
import { itemPill, itemTitle } from "./sidebarModel";
import { propertyKeys, valuesOf } from "./viewsModel";

// The notes-list column's View menu (picked option A "One View menu", mockups
// + parity list in docs/design/list-header/): how the pages of one list are
// grouped, sorted and what each row shows. Nothing here reaches the server
// except the sort; the choice is device-local, per list.

export type ListGroup = "none" | "section" | "date" | "tag" | "status" | "owner";
export type ListSort = "updated" | "title" | "created";
export type RowField = "tags" | "status" | "preview" | "owner";

export interface ListViewPrefs {
  group: ListGroup;
  sort: ListSort;
  show: Record<RowField, boolean>;
  /** Page properties (frontmatter keys) drawn on each row as a chip, in the order they were turned on. */
  props: string[];
}

export const DEFAULT_LIST_VIEW: ListViewPrefs = {
  group: "none",
  sort: "updated",
  show: { tags: true, status: true, preview: true, owner: true },
  props: [],
};

/**
 * The knowledge base list opens grouped by section, each row its name, preview and time, as drawn: the
 * shield already says a page is verified. Tags, status and owner are one click away in View.
 */
export const KB_LIST_VIEW: ListViewPrefs = {
  group: "section",
  sort: "updated",
  show: { tags: false, status: false, preview: true, owner: false },
  props: [],
};

/**
 * The status a row spells out under its text. A verified page says so once, with the shield beside its
 * name (as drawn); only a state the shield cannot show (Needs review, Stale, Draft) gets words.
 */
export function rowPill(item: NoteListItem): ReturnType<typeof itemPill> {
  const pill = itemPill(item);
  return pill?.tone === "approved" ? null : pill;
}

/** A list name this long gets the header's room: in a narrow column the sort shows as its icon alone. */
export const LONG_TITLE_CHARS = 12;
/**
 * The quiet column (Serenity) is set in Inter, which is wider: at 9 characters ("All notes") the
 * name, its count and the sort's label no longer fit the 340 px column, and main cut it to "All no…".
 */
export const LONG_TITLE_CHARS_QUIET = 9;
export function longTitle(title: string, quiet = false): boolean {
  return title.trim().length >= (quiet ? LONG_TITLE_CHARS_QUIET : LONG_TITLE_CHARS);
}

/**
 * The quiet column (Serenity refresh PR 3b, picked option 2, "Quiet column"): the Inbox and every
 * page list sit on the page's paper, a row is its name, one line and the time, and actions show on
 * the row in hand. Serenity only, and wider than a phone only: at the app's phone width (`phone`,
 * `sidebarRail.ts RAIL_PHONE_QUERY`, 700 px and under, a narrow desktop window included) the column is
 * main's, as is every other colour theme's. web.css draws it under the same rule, `(min-width: 701px)`.
 */
export function quietList(preset: string | null, phone: boolean): boolean {
  return preset === "serenity" && !phone;
}

/**
 * A page list in the quiet column starts as drawn: name, one preview line and the time. Tags,
 * status and owner are one click away in View, and a list whose view was ever changed keeps it.
 */
export const QUIET_LIST_VIEW: ListViewPrefs = {
  group: "none",
  sort: "updated",
  show: { tags: false, status: false, preview: true, owner: false },
  props: [],
};

export function defaultListView(listKind: string, quiet = false): ListViewPrefs {
  if (listKind === "kb") return KB_LIST_VIEW;
  return quiet ? QUIET_LIST_VIEW : DEFAULT_LIST_VIEW;
}

/**
 * Where a row says when it changed and who owns it. The quiet row puts the time beside the name
 * (as drawn) and keeps the owner, when it is switched on, on the line under it; off the quiet column
 * (every other theme, and Serenity at 700 px and under) both stay on the row's last line ("2h ago · Priya Nair").
 */
export function rowMeta(when: string, owner: string | null, quiet: boolean): { top: string | null; foot: string } {
  if (quiet) return { top: when || null, foot: owner ?? "" };
  return { top: null, foot: [when, owner ?? ""].filter(Boolean).join(" · ") };
}

/** "Section" is only offered where pages have one: the knowledge base list. */
export function groupOptions(listKind: string): { value: ListGroup; label: string }[] {
  return listKind === "kb" ? [GROUP_OPTIONS[0], { value: "section", label: "Section" }, ...GROUP_OPTIONS.slice(1)] : GROUP_OPTIONS;
}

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

/** Page properties a row can show at once, and how many the View menu offers. */
export const ROW_PROPS_MAX = 6;
export const MENU_PROPS_MAX = 8;
const ROW_PROP_KEY_CHARS = 64;
/** Properties a row already says another way (its tags have their own switch). */
const ROW_SAID = new Set(["tags"]);

/**
 * The page properties the View menu offers for these rows: the ones the list's pages carry, the usual
 * ones first and then the most common, {@link MENU_PROPS_MAX} at most. A property that is switched on is
 * always listed, even when no loaded row has it, so it can be switched off again.
 */
export function rowPropertyKeys(items: NoteListItem[], on: readonly string[], max = MENU_PROPS_MAX): string[] {
  const found = propertyKeys(items).filter((k) => !ROW_SAID.has(k.toLowerCase()) && k.length <= ROW_PROP_KEY_CHARS);
  const listed = found.slice(0, max);
  return [...listed, ...on.filter((k) => !listed.includes(k))];
}

/** A click on a property's switch: off drops it; on adds it last, the oldest giving way past the cap. */
export function toggleRowProp(props: readonly string[], key: string, max = ROW_PROPS_MAX): string[] {
  if (props.includes(key)) return props.filter((k) => k !== key);
  return [...props, key].slice(-max);
}

/** A value that is one link to a page (a relationship) reads as the page's name: `[[HR/Travel|the trip page]]` is "Travel". */
function plainLink(value: string): string {
  const m = /^\[\[([^[\]|#]+)(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]$/.exec(value);
  if (!m) return value;
  const target = m[1]!.trim().replace(/\.md$/i, "");
  return target.slice(target.lastIndexOf("/") + 1) || value;
}

/** What a page says for each switched-on property, in that order; a property the page lacks is left out. */
export function rowProps(item: NoteListItem, keys: readonly string[]): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const key of keys) {
    const value = (valuesOf(item, key) ?? []).map((v) => (typeof v === "string" ? plainLink(v.trim()) : "")).filter(Boolean).join(", ");
    if (value) out.push({ key, value });
  }
  return out;
}

export function listViewKey(vaultId: string, listKey: string): string {
  return `noam.web.listView.${vaultId}.${listKey}`;
}

const GROUPS = new Set<string>([...GROUP_OPTIONS.map((o) => o.value), "section"]);
const SORTS = new Set<string>(SORT_OPTIONS.map((o) => o.value));

/** Whatever localStorage held, as a valid choice (anything unknown falls back to the default). */
export function parseListView(raw: unknown, listKind = "all", quiet = false): ListViewPrefs {
  const base = defaultListView(listKind, quiet);
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const show = { ...base.show };
  if (r.show && typeof r.show === "object") {
    for (const f of ROW_FIELDS) {
      const v = (r.show as Record<string, unknown>)[f.value];
      if (typeof v === "boolean") show[f.value] = v;
    }
  }
  const group = typeof r.group === "string" && GROUPS.has(r.group) ? (r.group as ListGroup) : base.group;
  const props: string[] = [];
  // The knowledge base list's rows carry no properties, so it keeps none.
  if (Array.isArray(r.props) && listKind !== "kb") {
    for (const k of r.props) {
      if (typeof k !== "string" || k.trim() === "" || k.length > ROW_PROP_KEY_CHARS || props.includes(k)) continue;
      if (props.length < ROW_PROPS_MAX) props.push(k);
    }
  }
  return {
    // Only the knowledge base has sections.
    group: group === "section" && listKind !== "kb" ? "none" : group,
    sort: typeof r.sort === "string" && SORTS.has(r.sort) ? (r.sort as ListSort) : base.sort,
    show,
    props,
  };
}

/** What the server is asked for: "Title A to Z" is by the name each row shows (`sort=name`). */
export function serverSort(sort: ListSort): "updated" | "created" | "name" {
  return sort === "title" ? "name" : sort;
}

export function sortShort(sort: ListSort): string {
  return SORT_OPTIONS.find((o) => o.value === sort)?.short ?? "Updated";
}

/** The word beside the count: how the list is arranged ("Section" while it is cut into sections, else the sort). */
export function arrangedBy(view: Pick<ListViewPrefs, "group" | "sort">): string {
  return view.group === "section" ? "Section" : sortShort(view.sort);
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
    if (group === "section") {
      const sec = it.section?.trim() || "General";
      add(sec === "General" ? "none" : `s:${sec.toLowerCase()}`, sec, it);
    } else if (group === "date") {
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
  kind: "all" | "type" | "team" | "mine" | "kb" | "filter" | "folder",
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

/** Chips a row shows before the rest fold into "+N": the row is one line, always. */
export const ROW_CHIPS_MAX = 2;
export const CHIP_SHORT_CHARS = 4;

/**
 * A row's chips: the page properties the person switched on first (they asked for them), then the
 * team, then the page's tags (a tag that repeats the team's name is said once). Only the first
 * {@link ROW_CHIPS_MAX} are drawn; `more` is how many are behind "+N", and `rest` names them for its
 * tooltip. A `short` chip is drawn whole; when a row runs out of room the long ones are cut with "…" first.
 */
export interface RowChip {
  text: string;
  kind: "prop" | "team" | "tag";
  short: boolean;
  /** A property chip's name ("due"); its `text` is the value. */
  key?: string;
}

export function rowChips(
  team: string | null | undefined,
  tags: readonly string[] | undefined,
  max = ROW_CHIPS_MAX,
  props: readonly { key: string; value: string }[] = [],
): { shown: RowChip[]; more: number; rest: string } {
  const t = team?.trim() ?? "";
  const all: Omit<RowChip, "short">[] = [
    ...props.map((p) => ({ text: p.value, kind: "prop" as const, key: p.key })),
    ...(t ? [{ text: t, kind: "team" as const }] : []),
    ...(tags ?? []).filter((x) => x.trim() !== "" && x.toLowerCase() !== t.toLowerCase()).map((x) => ({ text: x, kind: "tag" as const })),
  ];
  const said = (c: Omit<RowChip, "short">) => (c.key ? `${c.key}: ${c.text}` : c.text);
  const hidden = all.slice(max);
  return {
    shown: all.slice(0, max).map((c) => ({ ...c, short: !c.key && c.text.length <= CHIP_SHORT_CHARS })),
    more: hidden.length,
    rest: hidden.map(said).join(", "),
  };
}
