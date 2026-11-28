// A database page (picked option A: "Database is a page type, views as tabs",
// mockups and the parity list in docs/design/database/). A database is an
// ordinary page whose frontmatter says so; its ROWS are the pages of one type,
// each a normal page you can open, and its List / Table / Board tabs are three
// ways of looking at them.
//
//   noam_kind: database
//   noam_database_type: Project            which pages are its rows
//   noam_database_view: table              list | table | board (how it opens)
//   noam_database_columns: status, owner   the properties shown, in order
//   noam_database_group: status            the property a board's lanes come from
//   noam_database_sort: -due               name | updated | a property; "-" = Z to A
//
// So the `.md` file, MCP `read_note` and every client agree, and an agent sets
// one up with `create_database` / `update_database` (or an ordinary edit). The
// page's text under the frontmatter is its description.
//
// What the PAGE stores is how the database opens for everyone. What one person
// clicks (a tab, a sort, the properties shown) is remembered on their device,
// and an editor can make it the page's own with "Save for everyone". A click
// alone never edits the page, so flipping a tab never shows up as a change.
//
// Pure: every on-screen decision is tested without a browser.

import type { Text } from "@codemirror/state";
import { findFrontmatter } from "../lib/editor/frontmatter";
import { parseFrontmatter, type PropEntry, type PropValue } from "../lib/frontmatter/parse";
import type { PresentationPatch } from "../lib/presentation/edit";
import { planPatchOps, type CoverPlan } from "./coverModel";
import type { PageType } from "../lib/sidebarTypes";
import {
  DEFAULT_SORT,
  defaultColumns,
  isWritableKey,
  keyLabel,
  propertyKeys,
  seedFrontmatter,
  type SortColumn,
  type SortState,
  type ViewItem,
  type ViewMode,
} from "./viewsModel";

export const DATABASE_KIND = "database";

export const DATABASE_KEYS = {
  kind: "noam_kind",
  type: "noam_database_type",
  view: "noam_database_view",
  columns: "noam_database_columns",
  group: "noam_database_group",
  sort: "noam_database_sort",
} as const;

/** Keys the web's Properties row leaves out: the database draws them itself. */
export const DATABASE_PROPERTY_KEYS: readonly string[] = Object.values(DATABASE_KEYS);

/** The icon a new database page starts with. */
export const DATABASE_ICON = "table";

export const DATABASE_VIEWS: readonly ViewMode[] = ["list", "table", "board"];
export const DATABASE_TYPE_MAX = 40;
export const DATABASE_COLUMNS_MAX = 12;

/** How a database is drawn: the part a person can change by clicking. */
export interface DatabaseLook {
  view: ViewMode;
  /** The properties shown, in order; null = the type's own, else the ones the rows carry. */
  columns: string[] | null;
  /** The property a board groups by; null = the first one that can make lanes. */
  group: string | null;
  sort: SortState;
}

export interface DatabaseConfig extends DatabaseLook {
  /** The type whose pages are the rows; null until someone picks one. */
  type: string | null;
}

export const DEFAULT_LOOK: DatabaseLook = { view: "table", columns: null, group: null, sort: DEFAULT_SORT };

function scalar(entries: readonly PropEntry[], key: string): string | null {
  const v = entries.find((e) => e.key === key)?.value;
  if (!v) return null;
  if (v.kind === "list") return v.value.join(", ").trim() || null;
  return String(v.value).trim() || null;
}

/** `status, owner , due` → ["status", "owner", "due"]: each once (whatever its case), a writable key, a dozen at most. */
export function parseColumns(text: string | null): string[] | null {
  if (text === null) return null;
  const out: string[] = [];
  for (const part of text.split(",")) {
    const key = part.trim();
    if (!key || !isWritableKey(key) || key.toLowerCase() === "type") continue;
    if (out.some((k) => k.toLowerCase() === key.toLowerCase())) continue;
    out.push(key);
    if (out.length === DATABASE_COLUMNS_MAX) break;
  }
  return out;
}

/** `-due` → due, Z to A. `name` and `updated` are the two that are not properties. */
export function parseSort(text: string | null): SortState {
  if (!text) return DEFAULT_SORT;
  const desc = text.startsWith("-");
  const key = (desc ? text.slice(1) : text).trim();
  if (!key) return DEFAULT_SORT;
  const dir = desc ? "desc" : "asc";
  if (key.toLowerCase() === "name") return { column: { kind: "name" }, dir };
  if (key.toLowerCase() === "updated") return { column: { kind: "updated" }, dir };
  if (!isWritableKey(key)) return DEFAULT_SORT;
  return { column: { kind: "property", key }, dir };
}

export function sortText(sort: SortState): string {
  const key = sort.column.kind === "property" ? sort.column.key : sort.column.kind;
  return `${sort.dir === "desc" ? "-" : ""}${key}`;
}

/**
 * The database a page's text describes, or null when the page is not one. A
 * frontmatter Noam won't parse (nested YAML) is no database here; its YAML is
 * still shown as source.
 */
export function readDatabase(doc: Text): DatabaseConfig | null {
  const fm = findFrontmatter(doc);
  if (!fm) return null;
  const parsed = parseFrontmatter(doc, fm);
  if (!parsed.ok) return null;
  if (scalar(parsed.entries, DATABASE_KEYS.kind) !== DATABASE_KIND) return null;
  const type = scalar(parsed.entries, DATABASE_KEYS.type);
  const view = scalar(parsed.entries, DATABASE_KEYS.view);
  const group = scalar(parsed.entries, DATABASE_KEYS.group);
  return {
    type: type && type.length <= DATABASE_TYPE_MAX ? type : null,
    view: DATABASE_VIEWS.includes(view as ViewMode) ? (view as ViewMode) : DEFAULT_LOOK.view,
    columns: parseColumns(scalar(parsed.entries, DATABASE_KEYS.columns)),
    group: group && isWritableKey(group) ? group : null,
    sort: parseSort(scalar(parsed.entries, DATABASE_KEYS.sort)),
  };
}

const text = (value: string): PropValue => ({ kind: "text", value });

/** The frontmatter change that stores this look in the page (only the parts given). */
export function lookPatch(look: Partial<DatabaseLook>): PresentationPatch {
  const patch: PresentationPatch = {};
  if (look.view !== undefined) patch[DATABASE_KEYS.view] = text(look.view);
  if (look.columns !== undefined) patch[DATABASE_KEYS.columns] = look.columns === null ? null : text(look.columns.join(", "));
  if (look.group !== undefined) patch[DATABASE_KEYS.group] = look.group === null ? null : text(look.group);
  if (look.sort !== undefined) patch[DATABASE_KEYS.sort] = sameSort(look.sort, DEFAULT_SORT) ? null : text(sortText(look.sort));
  return patch;
}

/** Store a look, or the type whose pages are the rows, as editor ops (one transaction). */
export function planSetLook(doc: Text, look: Partial<DatabaseLook>): CoverPlan {
  return planPatchOps(doc, lookPatch(look));
}

export function planSetType(doc: Text, type: string): CoverPlan {
  return planPatchOps(doc, { [DATABASE_KEYS.type]: text(type.trim()) });
}

/**
 * The text a new database page starts with. The version line is the bare
 * number every reader of `noam_icon` expects.
 */
export function databaseSeed(type: string | null): string {
  const typeLine = type ? seedFrontmatter({ [DATABASE_KEYS.type]: type.trim() }).split("\n")[1]! : null;
  return [
    "---",
    `${DATABASE_KEYS.kind}: ${DATABASE_KIND}`,
    "noam_presentation_version: 1",
    `noam_icon: lucide:${DATABASE_ICON}`,
    ...(typeLine ? [typeLine] : []),
    `${DATABASE_KEYS.view}: ${DEFAULT_LOOK.view}`,
    "---",
    "",
  ].join("\n");
}

// ---- What one person clicked, remembered on this device -----------------------------

export function lookPrefsKey(docId: string): string {
  return `noam.web.database.${docId}`;
}

export function sameColumn(a: SortColumn, b: SortColumn): boolean {
  return a.kind === b.kind && (a.kind !== "property" || (b.kind === "property" && a.key === b.key));
}

export function sameSort(a: SortState, b: SortState): boolean {
  return a.dir === b.dir && sameColumn(a.column, b.column);
}

function sameColumns(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** Read back defensively: it lives in localStorage. */
export function parseLookPrefs(raw: unknown): Partial<DatabaseLook> {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: Partial<DatabaseLook> = {};
  if (typeof r.view === "string" && DATABASE_VIEWS.includes(r.view as ViewMode)) out.view = r.view as ViewMode;
  if (Array.isArray(r.columns) && r.columns.every((c) => typeof c === "string")) out.columns = parseColumns((r.columns as string[]).join(",")) ?? [];
  if (typeof r.group === "string" && isWritableKey(r.group)) out.group = r.group;
  if (typeof r.sort === "string") out.sort = parseSort(r.sort);
  return out;
}

export function lookPrefsJson(look: Partial<DatabaseLook>): string {
  return JSON.stringify({
    ...(look.view !== undefined ? { view: look.view } : {}),
    ...(look.columns ? { columns: look.columns } : {}),
    ...(look.group ? { group: look.group } : {}),
    ...(look.sort !== undefined ? { sort: sortText(look.sort) } : {}),
  });
}

/** The page's look with this person's own choices over it. */
export function mergeLook(page: DatabaseLook, mine: Partial<DatabaseLook>): DatabaseLook {
  return {
    view: mine.view ?? page.view,
    columns: mine.columns ?? page.columns,
    group: mine.group ?? page.group,
    sort: mine.sort ?? page.sort,
  };
}

/** The parts of `mine` that differ from the page: what "Save for everyone" would write. Empty = nothing to save. */
export function lookChanges(page: DatabaseLook, mine: Partial<DatabaseLook>): Partial<DatabaseLook> {
  const out: Partial<DatabaseLook> = {};
  if (mine.view !== undefined && mine.view !== page.view) out.view = mine.view;
  if (mine.columns !== undefined && mine.columns !== null && !sameColumns(mine.columns, page.columns)) out.columns = mine.columns;
  if (mine.group !== undefined && mine.group !== null && mine.group !== page.group) out.group = mine.group;
  if (mine.sort !== undefined && !sameSort(mine.sort, page.sort)) out.sort = mine.sort;
  return out;
}

// ---- Columns, sort and the toolbar's words ------------------------------------------

/** How many of a type's properties a table shows before anyone chooses. */
export const DEFAULT_TYPE_COLUMNS = 6;

/**
 * The property columns to draw: the ones picked (kept even while no row has a
 * value, so a new database shows its headers), else the type's own properties
 * when the workspace set the type up, else the ones the rows carry.
 */
export function databaseColumns(picked: string[] | null, def: PageType | null, items: ViewItem[]): string[] {
  if (picked !== null) return picked;
  const own = (def?.properties ?? []).map((p) => p.key).filter((k) => isWritableKey(k));
  if (own.length > 0) return own.slice(0, DEFAULT_TYPE_COLUMNS);
  return defaultColumns(items);
}

/** Every property the Properties menu can offer: shown ones first (in their order), then the type's, then the rows'. */
export function offeredColumns(shown: readonly string[], def: PageType | null, items: ViewItem[]): string[] {
  const out: string[] = [];
  const add = (key: string) => {
    if (!isWritableKey(key) || key.toLowerCase() === "type") return;
    if (!out.some((k) => k.toLowerCase() === key.toLowerCase())) out.push(key);
  };
  shown.forEach(add);
  (def?.properties ?? []).forEach((p) => add(p.key));
  propertyKeys(items).forEach(add);
  return out;
}

export function sortLabel(sort: SortState): string {
  if (sort.column.kind === "name") return "Name";
  if (sort.column.kind === "updated") return "Updated";
  return keyLabel(sort.column.key);
}

/** What the Sort menu offers: the name, each shown property, then when it last changed. */
export function sortChoices(columns: readonly string[], current: SortState): { label: string; column: SortColumn }[] {
  const out: { label: string; column: SortColumn }[] = [{ label: "Name", column: { kind: "name" } }];
  for (const key of columns) out.push({ label: keyLabel(key), column: { kind: "property", key } });
  // A sort the page stores on a property that is not shown still shows as the pick.
  if (current.column.kind === "property" && !columns.includes(current.column.key)) {
    out.push({ label: keyLabel(current.column.key), column: current.column });
  }
  out.push({ label: "Updated", column: { kind: "updated" } });
  return out;
}

// ---- A new row, a new database ------------------------------------------------------

/**
 * The empty properties a new row starts with: the set-up type's, else the
 * columns the database shows, minus what the row is already given.
 */
export function rowSeedKeys(def: PageType | null, columns: readonly string[], given: readonly string[]): string[] {
  const skip = new Set(["type", ...given].map((k) => k.toLowerCase()));
  const keys = def && def.properties.length > 0 ? def.properties.map((p) => p.key) : [...columns];
  return keys.filter((k) => isWritableKey(k) && !skip.has(k.toLowerCase()));
}

/** The folder a row made from a database with no rows yet goes in: beside the database page. */
export function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** The same names a set-up page type may have (`typesModel.ts`), so every type offered can be picked. */
const TYPE_OK = /^[\p{L}\p{N}][\p{L}\p{N} ._&+-]*$/u;

/** Why this can't be a database's type, or null. */
export function databaseTypeProblem(typed: string): string | null {
  const name = typed.trim();
  if (name === "") return "Say which pages are its rows.";
  if (name.length > DATABASE_TYPE_MAX) return `A type's name can be ${DATABASE_TYPE_MAX} characters at most.`;
  if (!TYPE_OK.test(name)) return "A type's name starts with a letter or number, and can use spaces and . _ & + -";
  return null;
}

/** A type's name as a menu shows it: pages often write `project`, a person reads "Project". */
export function typeLabel(type: string): string {
  return type ? type.charAt(0).toUpperCase() + type.slice(1) : type;
}

/** The types a database can be pointed at: set-up ones first, then the ones pages already say, each once. */
export function typeChoices(defs: readonly PageType[] | null, used: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of [...(defs ?? []).map((d) => d.name), ...used]) {
    const clean = name.trim();
    if (clean && !out.some((t) => t.toLowerCase() === clean.toLowerCase())) out.push(clean);
  }
  return out;
}
