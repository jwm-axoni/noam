import type { FactorySummary, NoteListItem, SidebarPrefs, SourceSummary, TeamRow, TypeCount } from "../lib/sidebarTypes";
import type { Participant } from "../lib/presence/participants";

// Every decision the sectioned sidebar (picked option A, three columns) and
// its middle note list make, kept pure. Sections are what a person SEES:
// the admin's features turn one off, the person's own prefs hide or reorder
// the rest, and nothing here decides what anyone can open.

/** Sections this build draws, in the mockup's order. */
export const DRAWN_SECTIONS = ["inbox", "all_notes", "teams", "factories", "agents", "sources", "types", "folders"] as const;
export type DrawnSection = (typeof DRAWN_SECTIONS)[number];

/** A section the admin can switch off, by its feature id. */
const SECTION_FEATURE: Partial<Record<DrawnSection, string>> = {
  factories: "factories_section",
  agents: "agents_section",
  sources: "sources_section",
};

/** Inbox and All notes are rows, not collapsible groups. */
export const COLLAPSIBLE: ReadonlySet<DrawnSection> = new Set(["teams", "factories", "agents", "sources", "types", "folders"]);

export function visibleSections(prefs: SidebarPrefs | null, enabledFeatures: readonly string[] | null): DrawnSection[] {
  const drawn = new Set<string>(DRAWN_SECTIONS);
  // An order nobody saved is the server's catalogue order; draw the mockup's instead.
  const chosen = prefs?.updatedAt ? prefs.order : [];
  const order = [...chosen.filter((s) => drawn.has(s)), ...DRAWN_SECTIONS];
  const hidden = new Set((prefs?.hidden ?? []).filter((s) => s !== "inbox"));
  const enabled = enabledFeatures ? new Set(enabledFeatures) : null;
  const out: DrawnSection[] = [];
  for (const s of order as DrawnSection[]) {
    if (out.includes(s) || hidden.has(s)) continue;
    const feature = SECTION_FEATURE[s];
    // Until features/me answers, a gated section stays out rather than flashing in.
    if (feature && (!enabled || !enabled.has(feature))) continue;
    out.push(s);
  }
  return out;
}

// ---- Collapsed state (device-local) ------------------------------------------

/** Every group starts collapsed so the sidebar isn't overwhelming; a click remembers. */
export function isCollapsed(stored: Record<string, boolean>, section: DrawnSection): boolean {
  return stored[section] ?? true;
}

export function toggleCollapsed(stored: Record<string, boolean>, section: DrawnSection): Record<string, boolean> {
  return { ...stored, [section]: !isCollapsed(stored, section) };
}

// ---- Rows ----------------------------------------------------------------------

/** One stable palette slot (0–7) per name, so a type or team keeps its colour. */
export function colorSlot(name: string): number {
  let h = 2166136261;
  for (const ch of name.toLowerCase()) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
  return h % 8;
}

export type TypeIcon = "project" | "decision" | "policy" | "meeting" | "person" | "doc";

export function typeIcon(value: string): TypeIcon {
  const v = value.trim().toLowerCase().replace(/ies$/, "y").replace(/s$/, "");
  if (v === "project") return "project";
  if (v === "decision" || v === "adr") return "decision";
  if (v === "policy") return "policy";
  if (v === "meeting" || v === "meeting-note") return "meeting";
  if (v === "person" || v === "people" || v === "contact") return "person";
  return "doc";
}

/** "policy" → "Policies", "Meeting" → "Meetings": a type reads as its plural list. */
export function typeLabel(value: string): string {
  const t = value.trim();
  if (!t) return "Untyped";
  const cap = t[0].toUpperCase() + t.slice(1);
  if (/(s|people)$/i.test(cap)) return cap;
  if (/[^aeiou]y$/i.test(cap)) return `${cap.slice(0, -1)}ies`;
  if (/(ch|sh|x)$/i.test(cap)) return `${cap}es`;
  if (/^person$/i.test(cap)) return "People";
  return `${cap}s`;
}

export function typeRows(types: readonly TypeCount[]) {
  return types
    .filter((t) => t.value.trim() !== "" && t.count > 0)
    .map((t) => ({ value: t.value, label: typeLabel(t.value), count: t.count, icon: typeIcon(t.value), color: colorSlot(t.value) }));
}

export function teamRows(teams: readonly TeamRow[]) {
  return [...teams]
    .sort((a, b) => Number(b.isMember) - Number(a.isMember) || a.name.localeCompare(b.name))
    .map((t) => ({ ...t, initial: (Array.from(t.name.trim())[0] ?? "?").toUpperCase(), color: colorSlot(t.name) }));
}

export function factoryRows(factories: readonly FactorySummary[]) {
  return [...factories]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => ({ id: f.id, name: f.name, note: f.status === "paused" ? "paused" : null }));
}

/** Live agent participants, by name. Humans never show here. */
export function agentRows(participants: readonly Participant[]) {
  return participants
    .filter((p) => p.kind === "agent")
    .map((p) => ({ id: p.id, name: p.displayName, color: p.color }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whole minutes/hours/days since the last run. The mockup says "synced 5m ago"; the sidebar row is
 * too narrow for that next to a name, so the row shows "5m ago" and the full phrase is its tooltip
 * (`syncedTitle`).
 */
export function syncedLabel(source: Pick<SourceSummary, "lastRunAt" | "lastRunStatus" | "enabled">, now: number): string {
  if (!source.enabled) return "paused";
  if (source.lastRunStatus === "failed") return "failed";
  if (source.lastRunStatus === "partial") return "incomplete";
  const at = source.lastRunAt ? Date.parse(source.lastRunAt) : NaN;
  if (Number.isNaN(at)) return "never synced";
  const mins = Math.max(0, Math.floor((now - at) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** The row's tooltip: the note in full words. */
export function syncedTitle(note: string): string {
  if (note === "never synced" || note === "paused") return `Not synced: ${note === "paused" ? "paused" : "never run"}`;
  if (note === "failed") return "The last sync failed";
  if (note === "incomplete") return "The last sync skipped some pages";
  return `Synced ${note}`;
}

export function sourceRows(sources: readonly SourceSummary[], now: number) {
  return [...sources]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({ id: s.id, name: s.name, note: syncedLabel(s, now), failed: s.lastRunStatus === "failed" || s.lastRunStatus === "partial" }));
}

/** Compact counts: 1,284 · 12.4k. */
export function countLabel(n: number): string {
  if (n < 10000) return n.toLocaleString("en-US");
  return `${(n / 1000).toFixed(n < 100000 ? 1 : 0).replace(/\.0$/, "")}k`;
}

// ---- The middle list -----------------------------------------------------------

export type ListSelection =
  | { kind: "all" }
  | { kind: "type"; value: string }
  | { kind: "team"; groupId: string; name: string }
  | { kind: "mine"; folderId: string };

export function listKey(s: ListSelection): string {
  if (s.kind === "mine") return "mine";
  return s.kind === "all" ? "all" : s.kind === "type" ? `type:${s.value}` : `team:${s.groupId}`;
}

export function sameList(a: ListSelection | null, b: ListSelection | null): boolean {
  return a !== null && b !== null && listKey(a) === listKey(b);
}

export function listTitle(s: ListSelection): string {
  if (s.kind === "mine") return "My notes";
  return s.kind === "all" ? "All notes" : s.kind === "type" ? typeLabel(s.value) : s.name;
}

export function listQuery(s: ListSelection): { type?: string; teamGroupId?: string; folderId?: string } {
  if (s.kind === "mine") return { folderId: s.folderId };
  return s.kind === "type" ? { type: s.value } : s.kind === "team" ? { teamGroupId: s.groupId } : {};
}

/** A remembered selection, read back defensively (it lives in localStorage). */
export function parseSelection(raw: unknown): ListSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === "all") return { kind: "all" };
  if (r.kind === "mine" && typeof r.folderId === "string" && r.folderId) return { kind: "mine", folderId: r.folderId };
  if (r.kind === "type" && typeof r.value === "string" && r.value) return { kind: "type", value: r.value };
  if (r.kind === "team" && typeof r.groupId === "string" && typeof r.name === "string") {
    return { kind: "team", groupId: r.groupId, name: r.name };
  }
  return null;
}

export type Pill = { text: string; tone: "review" | "approved" | "stale" | "draft" };

/** One status pill per row: the review state wins over approval. */
export function itemPill(item: NoteListItem): Pill | null {
  if (item.freshness === "stale") return { text: "Stale", tone: "stale" };
  if (item.freshness === "overdue" || item.freshness === "due" || item.freshness === "unapproved") {
    return { text: "Needs review", tone: "review" };
  }
  if (item.approval === "approved") return { text: "Approved", tone: "approved" };
  if (item.approval === "draft") return { text: "Draft", tone: "draft" };
  return null;
}

/** The filename stem is the note's name everywhere in the UI. */
export function itemTitle(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.md$/i, "") || base;
}

export function countLine(shown: number, total: number): string {
  return total > shown ? `${shown} of ${countLabel(total)}` : countLabel(total);
}
