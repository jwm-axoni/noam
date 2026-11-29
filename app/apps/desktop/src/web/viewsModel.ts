// Table and board views of a list of pages (a type, a team, a folder): which
// columns to show, how to sort, which property a board can group by, the
// lanes, and what moving a card writes. Pure, so every on-screen decision is
// tested without a browser.
//
// The data is `notes-list?properties=1`: each row's flat frontmatter as text
// (lists flattened) and whether the caller may change it. A board move is ONE
// `PUT /api/notes/:docId/property` — the page's own `.md` changes, so the
// board, the page and every agent read the same value.

import { noteLabel } from "../lib/notePath";
import type { NoteListItem } from "../lib/sidebarTypes";
import { verifiedLockedText } from "./verificationModel";

export type ViewMode = "list" | "table" | "board";

export interface ViewItem extends NoteListItem {
  /** Flat frontmatter, `null` while the page's text has not reached the server. */
  properties?: Record<string, string[]> | null;
  canEdit?: boolean;
  /** When the current approval was made, only while the live text is the approved text. */
  approvedAt?: string | null;
}

/** Keys the table never offers as a column (the list already says them, or they are plumbing). */
const HIDDEN_COLUMNS = new Set(["type", "title", "aliases", "cssclasses", "source", "source_id", "source_url"]);

/** The column order people expect first, then everything else by how many pages carry it. */
const PREFERRED = ["status", "owner", "team", "due", "priority", "tags"];

/** At most this many property columns show by default (more are under Columns). */
export const DEFAULT_PROPERTY_COLUMNS = 4;

/** Keys the property write accepts (the server's `PROPERTY_KEY`, minus `noam_*`). */
const WRITABLE_KEY = /^[A-Za-z0-9_][A-Za-z0-9_ -]{0,62}[A-Za-z0-9_]$|^[A-Za-z0-9_]$/;
export function isWritableKey(key: string): boolean {
  return WRITABLE_KEY.test(key) && !/^noam_/.test(key);
}

/** A board needs a property with a handful of values; past this it is not a board. */
export const MAX_LANES = 12;

function lower(s: string): string {
  return s.toLowerCase();
}

/** Every property key across the rows, in display order. */
export function propertyKeys(items: ViewItem[]): string[] {
  const counts = new Map<string, number>();
  for (const it of items) {
    for (const key of Object.keys(it.properties ?? {})) {
      if (HIDDEN_COLUMNS.has(lower(key))) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const rank = (k: string) => {
    const i = PREFERRED.indexOf(lower(k));
    return i < 0 ? PREFERRED.length : i;
  };
  return [...counts.keys()].sort(
    (a, b) => rank(a) - rank(b) || (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
  );
}

/**
 * A page's values for `key`, read as an OWN key only: a page without
 * `constructor` must not find `Object.prototype.constructor` instead.
 */
export function valuesOf(item: ViewItem, key: string): string[] | undefined {
  const props = item.properties;
  if (!props || !Object.prototype.hasOwnProperty.call(props, key)) return undefined;
  const values = props[key];
  return Array.isArray(values) ? values : undefined;
}

/** Lanes kept on the board this visit, per group-by key (own keys only, like `valuesOf`). */
export type KeptLanes = Record<string, string[]>;

export function keptLanes(all: KeptLanes, key: string): string[] {
  const l = Object.prototype.hasOwnProperty.call(all, key) ? all[key] : undefined;
  return Array.isArray(l) ? l : [];
}

/** `all` with `value` kept under `key` (case-insensitive, so a lane is kept once). */
export function withKeptLane(all: KeptLanes, key: string, value: string): KeptLanes {
  const l = keptLanes(all, key);
  if (l.some((v) => v.toLowerCase() === value.toLowerCase())) return all;
  return Object.fromEntries([...Object.entries(all).filter(([k]) => k !== key), [key, [...l, value]]]);
}

/** The property columns shown when the person has not chosen: the first few keys. */
export function defaultColumns(items: ViewItem[]): string[] {
  return propertyKeys(items).slice(0, DEFAULT_PROPERTY_COLUMNS);
}

/** A cell's text: list members joined, or null for "—". */
export function cellText(item: ViewItem, key: string): string | null {
  const values = valuesOf(item, key);
  if (!values || values.length === 0) return null;
  return values.join(", ");
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Within this many days of today a date reads without its year ("Feb 4", not "Feb 4, 2027"). */
const NEAR_DAYS = 300;

/** `2026-12-12` → "Dec 12" (the year only when it is far from `nowMs`); anything else unchanged. */
export function displayValue(text: string, nowMs: number = Date.now()): string {
  if (!ISO_DATE.test(text)) return text;
  const [y, m, d] = text.split("-").map(Number) as [number, number, number];
  if (m < 1 || m > 12 || d < 1 || d > 31) return text;
  const near = Math.abs(Date.UTC(y, m - 1, d) - nowMs) < NEAR_DAYS * 86_400_000;
  return `${MONTHS[m - 1]} ${d}${near ? "" : `, ${y}`}`;
}

export type SortColumn = { kind: "name" } | { kind: "updated" } | { kind: "property"; key: string };
export interface SortState {
  column: SortColumn;
  dir: "asc" | "desc";
}

export const DEFAULT_SORT: SortState = { column: { kind: "name" }, dir: "asc" };

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Sorted copy. Empty cells sort last in both directions; ties fall back to the name. */
export function sortItems(items: ViewItem[], sort: SortState): ViewItem[] {
  const name = (it: ViewItem) => noteLabel(it.relPath);
  const key = (it: ViewItem): string | null => {
    const c = sort.column;
    if (c.kind === "name") return name(it);
    if (c.kind === "updated") return it.updatedAt;
    return cellText(it, c.key);
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka === null && kb !== null) return 1;
    if (kb === null && ka !== null) return -1;
    const primary = ka === null || kb === null ? 0 : collator.compare(ka, kb) * sign;
    return primary || collator.compare(name(a), name(b)) || (a.docId < b.docId ? -1 : 1);
  });
}

/** Clicking a header: same column flips the direction, a new one starts ascending (Updated: newest first). */
export function nextSort(current: SortState, column: SortColumn): SortState {
  const same =
    current.column.kind === column.kind &&
    (column.kind !== "property" || (current.column.kind === "property" && current.column.key === column.key));
  if (same) return { column, dir: current.dir === "asc" ? "desc" : "asc" };
  return { column, dir: column.kind === "updated" ? "desc" : "asc" };
}

/** The server cuts a property value at this length; a cut value is no lane to write back. */
export const LIST_VALUE_CHARS = 200;

function groupable(items: ViewItem[], key: string, minCarried: number): boolean {
  // A board whose cards could never move is no board.
  if (!isWritableKey(key)) return false;
  const seen = new Set<string>();
  let carried = 0;
  for (const it of items) {
    const values = valuesOf(it, key);
    if (!values || values.length === 0) continue;
    if (values.length > 1) return false;
    const v = values[0]!;
    if (ISO_DATE.test(v) || v.length >= LIST_VALUE_CHARS) return false;
    carried++;
    seen.add(v);
    if (seen.size > MAX_LANES) return false;
  }
  return carried >= minCarried;
}

/**
 * Keys a board can group by: single values only (a list can't sit in one
 * lane), at most {@link MAX_LANES} distinct values, carried by at least two
 * pages, not a date and not cut short by the server. `status` first when it
 * qualifies.
 */
export function groupKeys(items: ViewItem[]): string[] {
  return propertyKeys(items).filter((key) => groupable(items, key, 2));
}

/**
 * The group-by key to use: the person's choice (or the board's current key)
 * while one page still carries it, so moving cards into the "No" lane never
 * swaps the board out from under them; else the first candidate.
 */
export function chooseGroupKey(items: ViewItem[], wanted: string | null): string | null {
  if (wanted && propertyKeys(items).includes(wanted) && groupable(items, wanted, 1)) return wanted;
  return groupKeys(items)[0] ?? null;
}

/** Workflow-ish values in the order a board reads left to right. Matched case-insensitively. */
const LANE_ORDER = [
  ["backlog", "idea", "proposed", "draft", "not started", "to do", "todo", "planned", "open", "new"],
  ["in progress", "doing", "active", "started", "in review", "review", "testing"],
  ["blocked", "on hold", "paused", "waiting"],
  ["done", "complete", "completed", "closed", "shipped", "approved", "accepted", "published", "resolved"],
  ["cancelled", "canceled", "rejected", "archived", "obsolete", "superseded"],
];

function laneRank(value: string): number {
  const v = lower(value);
  for (const [i, group] of LANE_ORDER.entries()) {
    const j = group.indexOf(v);
    if (j >= 0) return i * 100 + j;
  }
  return 1000;
}

export interface Lane {
  /** The property value, or null for the "No <key>" lane. */
  value: string | null;
  label: string;
  items: ViewItem[];
}

/**
 * One lane per value of `key` (workflow order, then alphabetical), plus a
 * trailing "No <key>" lane when some pages have none. `keep` adds lanes that
 * hold no card (one the person added, or emptied by a move). Each lane's cards
 * keep the order of `items`; a lane that has pages is labelled by their spelling.
 */
export function lanesFor(items: ViewItem[], key: string, keep: string[] = []): Lane[] {
  const byValue = new Map<string, ViewItem[]>();
  const none: ViewItem[] = [];
  for (const it of items) {
    const v = valuesOf(it, key)?.[0];
    if (v === undefined) {
      none.push(it);
      continue;
    }
    // Lanes are case-insensitive ("done" and "Done" are one lane, labelled by the first seen).
    const existing = [...byValue.keys()].find((k) => lower(k) === lower(v));
    const at = existing ?? v;
    byValue.set(at, [...(byValue.get(at) ?? []), it]);
  }
  // Lanes the person made or emptied this visit stay on the board, so a card can go back.
  for (const v of keep) {
    if (v && ![...byValue.keys()].some((k) => lower(k) === lower(v))) byValue.set(v, []);
  }
  const lanes: Lane[] = [...byValue.entries()]
    .sort(([a], [b]) => laneRank(a) - laneRank(b) || collator.compare(a, b))
    .map(([value, list]) => ({ value, label: value, items: list }));
  if (none.length > 0) lanes.push({ value: null, label: `No ${key}`, items: none });
  return lanes;
}

export type MovePlan =
  | { ok: true; docId: string; key: string; value: string | null }
  | { ok: false; reason: string };

/** What dropping `item` on the lane `to` writes, or why it can't move. */
export function planMove(item: ViewItem, key: string, to: string | null): MovePlan {
  if (!item.canEdit) return { ok: false, reason: "You can read this page but not change it." };
  if (!item.properties) return { ok: false, reason: "This page hasn't finished syncing yet." };
  const current = valuesOf(item, key);
  if (current && current.length > 1) return { ok: false, reason: `This page has more than one ${key}.` };
  const from = current?.[0] ?? null;
  if ((from === null && to === null) || (from !== null && to !== null && lower(from) === lower(to))) {
    return { ok: false, reason: "" };
  }
  return { ok: true, docId: item.docId, key, value: to };
}

/** The rows with one page's property changed, as the write will leave them (optimistic paint). */
export function withMoved(items: ViewItem[], docId: string, key: string, value: string | null): ViewItem[] {
  return items.map((it) => {
    if (it.docId !== docId || !it.properties) return it;
    // fromEntries, so even a key like `__proto__` stays an own key.
    const kept = Object.entries(it.properties).filter(([k]) => k !== key);
    const next = Object.fromEntries(value === null ? kept : [...kept, [key, [value]]]);
    return { ...it, properties: next };
  });
}

/** A refused write in plain words, from the property route's `code`. */
export function moveErrorText(code: string | undefined): string {
  switch (code) {
    case "no_write_access":
      return "You can read this page but not change it.";
    case "content_not_on_server":
      return "This page hasn't finished syncing yet. Try again in a moment.";
    case "verified_locked":
      return verifiedLockedText();
    case "unsupported_value":
    case "duplicate_key":
    case "unsupported_frontmatter":
      return "This page's properties are written in a way the board can't change. Open the page to edit it.";
    case "not_found":
      return "This page is gone or no longer shared with you.";
    case "invalid_key":
    case "invalid_value":
      return "The board can't write that value. Open the page to edit it.";
    default:
      return "Couldn't move the card. Try again.";
  }
}

/** Board keyboard: `[` / `]` (or Shift+Arrow) step a card one lane; returns the target lane index or null. */
export function laneStep(lanes: Lane[], fromIndex: number, delta: -1 | 1): number | null {
  const to = fromIndex + delta;
  return to < 0 || to >= lanes.length ? null : to;
}

// ---- Cells, cards and the toolbar ---------------------------------------------------

export interface VerifiedCell {
  text: string;
  tone: "verified" | "overdue" | "stale" | "none";
}

/** The table's Verified column: the byline badge's words, or "—". */
export function verifiedCell(item: ViewItem, nowMs: number = Date.now()): VerifiedCell {
  if (item.freshness === "overdue") return { text: "Review overdue", tone: "overdue" };
  if (item.freshness === "stale") return { text: "Stale", tone: "stale" };
  if (item.approval === "approved") {
    const day = item.approvedAt ? displayValue(item.approvedAt.slice(0, 10), nowMs) : null;
    return { text: day ? `Verified · ${day}` : "Verified", tone: "verified" };
  }
  return { text: "—", tone: "none" };
}

/** Who a card names: the page's `owner` property, else whoever created it. */
export function ownerOf(item: ViewItem): string | null {
  return cellText(item, "owner") ?? item.ownerName ?? null;
}

/** The card's date: the page's `due` property, shown short. */
export function dueOf(item: ViewItem, nowMs: number = Date.now()): string | null {
  const due = item.properties?.due?.[0];
  return due ? displayValue(due, nowMs) : null;
}

/** Rows whose name or any property value contains every word of `query` (case-insensitive). */
export function filterItems(items: ViewItem[], query: string): ViewItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return items;
  return items.filter((it) => {
    const hay = [noteLabel(it.relPath), it.team ?? "", ...Object.values(it.properties ?? {}).flat()]
      .join("\n")
      .toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** "9 pages · type: project" / "9 pages · grouped by Status" under the list's name. */
export function subtitle(count: number, mode: ViewMode, opts: { type?: string; groupKey?: string | null }): string {
  const pages = `${count} ${count === 1 ? "page" : "pages"}`;
  if (mode === "board" && opts.groupKey) return `${pages} · grouped by ${keyLabel(opts.groupKey)}`;
  if (opts.type) return `${pages} · type: ${opts.type}`;
  return pages;
}

/** A property key as a header: `due` → "Due", `review_date` → "Review date". */
export function keyLabel(key: string): string {
  const spaced = key.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : key;
}

/**
 * What a new page made from this view starts with: the list's type, and on a
 * board the lane it was made in. Only keys the property write accepts.
 */
export function newPageProps(opts: { type?: string | null; groupKey?: string | null; lane?: string | null }): Record<string, string> {
  const out: Record<string, string> = {};
  if (opts.type) out.type = opts.type;
  if (opts.groupKey && opts.lane && isWritableKey(opts.groupKey)) out[opts.groupKey] = opts.lane;
  return out;
}

const YAML_NUMBERISH =
  /^[-+]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

function isRealDay(value: string): boolean {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/**
 * The frontmatter a new page is seeded with (values quoted only when YAML needs
 * it). `emptyKeys` are written after them with no value (`date:`): the fields a
 * page of its type is expected to fill in.
 */
export function seedFrontmatter(props: Record<string, string>, emptyKeys: readonly string[] = []): string {
  const keys = Object.keys(props);
  const empty = emptyKeys.filter((k) => !(k in props));
  if (keys.length === 0 && empty.length === 0) return "";
  // The server's `serializePropertyValue` rules: plain only when YAML reads it back as that string.
  const quote = (v: string) =>
    (/^\d{4}-\d{2}-\d{2}$/.test(v) && isRealDay(v)) ||
    (/^[A-Za-z0-9][A-Za-z0-9 ._/()+&-]*$/.test(v) &&
      !/\s$/.test(v) &&
      !/^(?:~|null|true|false|yes|no|on|off)$/i.test(v) &&
      !YAML_NUMBERISH.test(v) &&
      !/^\d{4}-\d{2}-\d{2}$/.test(v))
      ? v
      : JSON.stringify(v);
  return `---\n${[...keys.map((k) => `${k}: ${quote(props[k]!)}`), ...empty.map((k) => `${k}:`)].join("\n")}\n---\n`;
}

/** The folder most of these pages live in ("" = the vault root), where a new one goes. */
export function commonFolder(items: ViewItem[]): string {
  const counts = new Map<string, number>();
  for (const it of items) {
    const dir = it.relPath.includes("/") ? it.relPath.slice(0, it.relPath.lastIndexOf("/")) : "";
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  let best = "";
  let n = 0;
  for (const [dir, c] of counts) if (c > n || (c === n && dir < best)) [best, n] = [dir, c];
  return best;
}

// ---- What a person chose for a list, remembered on this device ----------------------

export interface ViewPrefs {
  mode: ViewMode;
  /** Property columns the person picked; null = the defaults. */
  columns: string[] | null;
  groupKey: string | null;
}

export const DEFAULT_PREFS: ViewPrefs = { mode: "list", columns: null, groupKey: null };

export function viewPrefsKey(vaultId: string, listKey: string): string {
  return `noam.web.view.${vaultId}.${listKey}`;
}

/** Read back defensively: it lives in localStorage. */
export function parseViewPrefs(raw: unknown): ViewPrefs {
  if (!raw || typeof raw !== "object") return DEFAULT_PREFS;
  const r = raw as Record<string, unknown>;
  const mode: ViewMode = r.mode === "table" || r.mode === "board" ? r.mode : "list";
  const columns =
    Array.isArray(r.columns) && r.columns.every((c) => typeof c === "string") ? (r.columns as string[]).slice(0, 30) : null;
  const groupKey = typeof r.groupKey === "string" && r.groupKey ? r.groupKey : null;
  return { mode, columns, groupKey };
}

/** The columns to draw: the person's pick (only keys these rows still carry), else the defaults. */
export function shownColumns(items: ViewItem[], picked: string[] | null): string[] {
  if (picked === null) return defaultColumns(items);
  const keys = new Set(propertyKeys(items));
  return picked.filter((k) => keys.has(k));
}
