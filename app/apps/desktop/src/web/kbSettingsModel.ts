// Space settings › Knowledge base (picked option B "Plain settings", mockups
// in `docs/design/kb-settings/`). Pure: the page keeps one draft of the
// settings and every decision about it lives here, so it is unit-tested in Node.
//
// The server's `PUT /api/knowledge-bases/:folderId/settings` replaces the
// settings in full, so the draft is always a whole `KbSettings`.

import type {
  KbDraftWriters,
  KbOverdueMode,
  KbReviewer,
  KbSettings,
  KbSettingsView,
  KbTypeRule,
  KnowledgeBaseListItem,
} from "../lib/knowledgeBaseTypes";

/** The server's bounds (`base-settings.ts parseKbSettings`). */
export const RECHECK_MIN_DAYS = 1;
export const RECHECK_MAX_DAYS = 3650;
export const MAX_TYPE_RULES = 50;
export const TYPE_MAX_CHARS = 64;

export type RecheckUnit = "days" | "weeks" | "months" | "years";
/** Months are 30 days and years 365, as the server counts nothing but days. */
export const UNIT_DAYS: Record<RecheckUnit, number> = { days: 1, weeks: 7, months: 30, years: 365 };
export const RECHECK_UNITS: readonly RecheckUnit[] = ["days", "weeks", "months", "years"];

const UNIT_ONE: Record<RecheckUnit, string> = { days: "day", weeks: "week", months: "month", years: "year" };

export function unitLabel(unit: RecheckUnit, count: number): string {
  return count === 1 ? UNIT_ONE[unit] : unit;
}

/** A number of days as the field shows it: the largest unit that divides it evenly. */
export function splitDays(days: number): { count: number; unit: RecheckUnit } {
  for (const unit of ["years", "months", "weeks"] as const) {
    if (days >= UNIT_DAYS[unit] && days % UNIT_DAYS[unit] === 0) return { count: days / UNIT_DAYS[unit], unit };
  }
  return { count: days, unit: "days" };
}

export type DaysResult = { ok: true; days: number } | { ok: false; message: string };

/** What the count field and the unit pick add up to, or why that can't be saved. */
export function joinDays(countText: string, unit: RecheckUnit): DaysResult {
  const t = countText.trim();
  if (!/^\d+$/.test(t)) return { ok: false, message: "Enter a whole number." };
  const days = Number(t) * UNIT_DAYS[unit];
  if (days < RECHECK_MIN_DAYS) return { ok: false, message: "Enter at least 1." };
  if (days > RECHECK_MAX_DAYS) return { ok: false, message: "That's more than 10 years. Pick a shorter time." };
  return { ok: true, days };
}

/** "Every 90 days", "Every 6 months", "Every year", or "Never". */
export function everyText(days: number | null): string {
  if (days === null) return "Never";
  const { count, unit } = splitDays(days);
  return count === 1 ? `Every ${UNIT_ONE[unit]}` : `Every ${count} ${unit}`;
}

// ---- The space ----------------------------------------------------------------

/** The page's title words: the team's name, or the company's for the company's knowledge base. */
export function spaceName(view: KbSettingsView): string {
  return view.space.kind === "team" ? view.space.name : view.companyName;
}

/**
 * The knowledge base the space menu's "Space settings" opens for the space
 * in view, or null: a team space opens its team's knowledge base, the
 * company space the company's, and only when the caller may manage it.
 */
export function spaceSettingsTarget(
  kbs: readonly KnowledgeBaseListItem[] | null,
  space: { kind: "company" | "team" | "personal"; groupId?: string } | null,
  vaultId: string,
): string | null {
  if (!kbs || !space || space.kind === "personal") return null;
  const groupId = space.kind === "team" ? (space.groupId ?? null) : null;
  if (space.kind === "team" && groupId === null) return null;
  const kb = kbs.find((k) => k.vaultId === vaultId && k.groupId === groupId && k.canManage === true);
  return kb ? kb.folderId : null;
}

// ---- Who can read --------------------------------------------------------------

export interface Choice<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/**
 * "Who can read published pages". Only "Everyone at <company>" can be saved
 * today; "Only <team>" is drawn but not offered until the server can hide
 * a team's pages from everyone else (it says so in the option).
 */
export function readChoices(view: KbSettingsView): Choice<"company" | "team">[] {
  const company: Choice<"company"> = { value: "company", label: `Everyone at ${view.companyName}` };
  if (view.space.kind !== "team") return [company];
  return [company, { value: "team", label: `Only ${view.space.name} (coming soon)`, disabled: true }];
}

// ---- Who can write drafts ------------------------------------------------------

/**
 * "Who can write drafts". It only ever narrows who may edit; nobody gains
 * access from it, so the widest choice reads "Anyone who can edit it". A
 * company knowledge base has no team, so "team" there means the same as that
 * and only one of the two is offered.
 */
export function writerChoices(view: KbSettingsView): Choice<KbDraftWriters>[] {
  if (view.space.kind === "team") {
    return [
      { value: "team", label: `Everyone on ${view.space.name}` },
      { value: "reviewers", label: "Only reviewers" },
      { value: "company", label: "Anyone who can edit it" },
    ];
  }
  return [
    { value: "team", label: "Anyone who can edit it" },
    { value: "reviewers", label: "Only reviewers" },
  ];
}

/** The select's value: a company knowledge base shows "company" as "team" (the same thing there). */
export function writerValue(view: KbSettingsView, writers: KbDraftWriters): KbDraftWriters {
  return view.space.kind !== "team" && writers === "company" ? "team" : writers;
}

// ---- Overdue -------------------------------------------------------------------

export const OVERDUE_CHOICES: readonly Choice<KbOverdueMode>[] = [
  { value: "label", label: "Show it with an Overdue label" },
  { value: "hide", label: "Hide it from Ask and agents" },
];

// ---- Reviewers -----------------------------------------------------------------

export interface ReviewerChip {
  /** `default`, or `user:<id>` / `group:<id>`. */
  key: string;
  label: string;
  initials: string;
  /** False for the default chip (it goes away by adding someone, not by removing it). */
  removable: boolean;
  reviewer: KbReviewer | null;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const letters = words.length === 1 ? [...words[0]].slice(0, 2) : [[...words[0]][0], [...words[1]][0]];
  return letters.join("").toUpperCase();
}

function reviewerKey(r: KbReviewer): string {
  return `${r.kind}:${r.id}`;
}

/** The default reviewers' chip text: "Deal desk leads · 2", else "Workspace owners and admins". */
export function defaultChipLabel(view: KbSettingsView): string {
  const d = view.defaultReviewers;
  return d.kind === "leads" ? `${d.teamName} leads · ${d.people.length}` : "Workspace owners and admins";
}

/** The chips the Reviewers row draws for a draft's `reviewers`. */
export function reviewerChips(view: KbSettingsView, reviewers: KbReviewer[] | null): ReviewerChip[] {
  if (reviewers === null) {
    const label = defaultChipLabel(view);
    // "Deal desk leads" → "DL": the team's first letter and the L of leads.
    const short = view.defaultReviewers.kind === "leads" ? `${view.defaultReviewers.teamName.trim().split(/\s+/)[0] ?? ""} leads` : "Owners admins";
    return [{ key: "default", label, initials: initials(short), removable: false, reviewer: null }];
  }
  return reviewers.map((r) => {
    if (r.kind === "user") {
      const name = view.directory.people.find((p) => p.id === r.id)?.name ?? "Someone who left";
      return { key: reviewerKey(r), label: name, initials: initials(name), removable: true, reviewer: r };
    }
    const g = view.directory.groups.find((x) => x.id === r.id);
    const name = g?.name ?? "A removed group";
    return {
      key: reviewerKey(r),
      label: g && g.memberCount !== null ? `${name} · ${g.memberCount}` : name,
      initials: initials(name),
      removable: true,
      reviewer: r,
    };
  });
}

export interface ReviewerOption {
  reviewer: KbReviewer;
  label: string;
  sub: string;
}

/** What "+ Add" offers: people and groups from the directory not chosen yet, filtered by `query`. */
export function reviewerOptions(view: KbSettingsView, reviewers: KbReviewer[] | null, query: string): ReviewerOption[] {
  const taken = new Set((reviewers ?? []).map(reviewerKey));
  const q = query.trim().toLowerCase();
  const match = (name: string) => q === "" || name.toLowerCase().includes(q);
  const groups = view.directory.groups
    .filter((g) => !taken.has(`group:${g.id}`) && match(g.name))
    .map((g) => ({
      reviewer: { kind: "group" as const, id: g.id },
      label: g.name,
      sub:
        (g.kind === "department" ? "Department" : "Group") +
        (g.memberCount === null ? "" : ` · ${g.memberCount} ${g.memberCount === 1 ? "person" : "people"}`),
    }));
  const people = view.directory.people
    .filter((p) => !taken.has(`user:${p.id}`) && match(p.name))
    .map((p) => ({ reviewer: { kind: "user" as const, id: p.id }, label: p.name, sub: "Person" }));
  return [...groups, ...people];
}

/** Adding someone replaces the default with an explicit list (the default leads are not kept). */
export function addReviewer(reviewers: KbReviewer[] | null, r: KbReviewer): KbReviewer[] {
  const list = reviewers ?? [];
  return list.some((x) => reviewerKey(x) === reviewerKey(r)) ? list : [...list, r];
}

/** Removing the last one goes back to the default, since a knowledge base always has reviewers. */
export function removeReviewer(reviewers: KbReviewer[] | null, r: KbReviewer): KbReviewer[] | null {
  const next = (reviewers ?? []).filter((x) => reviewerKey(x) !== reviewerKey(r));
  return next.length === 0 ? null : next;
}

// ---- Different rules for a kind of page ---------------------------------------

/** The type as the server keys it. */
export function normalizeType(raw: string): string {
  return raw.trim().toLowerCase();
}

/** "policy" → "Policy", as the table draws it. */
export function typeLabel(type: string): string {
  return type === "" ? type : type[0].toUpperCase() + type.slice(1);
}

export interface TypeRuleDraft {
  type: string;
  /** "never", or a count with a unit. */
  unit: RecheckUnit | "never";
  count: string;
}

export function typeRuleDraft(rule: KbTypeRule | null): TypeRuleDraft {
  if (!rule) return { type: "", unit: "months", count: "3" };
  if (rule.recheckDays === null) return { type: rule.type, unit: "never", count: "" };
  const { count, unit } = splitDays(rule.recheckDays);
  return { type: rule.type, unit, count: String(count) };
}

export type TypeRuleResult = { ok: true; rule: KbTypeRule } | { ok: false; message: string };

/**
 * A row's draft as a rule, or why not. `editing` is the type of the row being
 * changed (null for a new one), so it doesn't clash with itself. The two-reviewer
 * column is kept as it was: it isn't offered yet.
 */
export function checkTypeRule(
  draft: TypeRuleDraft,
  rules: readonly KbTypeRule[],
  editing: string | null,
  reviewersRequired: KbTypeRule["reviewersRequired"] = null,
): TypeRuleResult {
  const type = normalizeType(draft.type);
  if (type === "") return { ok: false, message: "Name the page type, like Policy." };
  if (type.length > TYPE_MAX_CHARS) return { ok: false, message: `Keep the page type under ${TYPE_MAX_CHARS} characters.` };
  if (/[\u0000-\u001f\u007f]/.test(type)) return { ok: false, message: "That name has a character it can't use." };
  if (type !== editing && rules.some((r) => r.type === type)) {
    return { ok: false, message: `${typeLabel(type)} already has a rule. Edit that one.` };
  }
  if (editing === null && rules.length >= MAX_TYPE_RULES) return { ok: false, message: `You can have up to ${MAX_TYPE_RULES} rules.` };
  if (draft.unit === "never") return { ok: true, rule: { type, recheckDays: null, reviewersRequired } };
  const days = joinDays(draft.count, draft.unit);
  if (!days.ok) return days;
  return { ok: true, rule: { type, recheckDays: days.days, reviewersRequired } };
}

/** Put a checked rule in place of `editing` (or at the end), keeping the table's order. */
export function upsertTypeRule(rules: readonly KbTypeRule[], editing: string | null, rule: KbTypeRule): KbTypeRule[] {
  if (editing === null) return [...rules, rule];
  return rules.map((r) => (r.type === editing ? rule : r));
}

export function removeTypeRule(rules: readonly KbTypeRule[], type: string): KbTypeRule[] {
  return rules.filter((r) => r.type !== type);
}

// ---- Rules for a single page ---------------------------------------------------

export function pageRulesText(count: number): string {
  if (count === 0) return "Set from the page's own menu. No page has its own rule yet.";
  if (count === 1) return "Set from the page's own menu. 1 page has its own rule.";
  return `Set from the page's own menu. ${count} pages have their own rule.`;
}

/** "HR/Policies/Leave.md" → "Leave". */
export function pageStem(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.md$/i, "");
}

// ---- The whole draft -----------------------------------------------------------

/** The settings with a stable key order, so two equal drafts compare equal. */
function canonical(s: KbSettings): string {
  return JSON.stringify({
    // The same people and groups in any order are the same reviewers.
    reviewers:
      s.reviewers === null
        ? null
        : s.reviewers
            .map((r) => ({ kind: r.kind, id: r.id }))
            .sort((a, b) => reviewerKey(a).localeCompare(reviewerKey(b))),
    readScope: s.readScope,
    draftWriters: s.draftWriters,
    recheckDays: s.recheckDays,
    reviewersRequired: s.reviewersRequired,
    overdueMode: s.overdueMode,
    typeRules: s.typeRules.map((r) => ({ type: r.type, recheckDays: r.recheckDays, reviewersRequired: r.reviewersRequired })),
    // An empty section list is no list (the server drops it), and order never matters.
    sectionReviewers: (s.sectionReviewers ?? [])
      .filter((x) => x.reviewers.length > 0)
      .map((x) => ({ folderId: x.folderId, reviewers: sortedReviewers(x.reviewers) }))
      .sort((a, b) => a.folderId.localeCompare(b.folderId)),
    alsoNotify: sortedReviewers(s.alsoNotify ?? []),
  });
}

function sortedReviewers(list: KbReviewer[]): KbReviewer[] {
  return list.map((r) => ({ kind: r.kind, id: r.id })).sort((a, b) => reviewerKey(a).localeCompare(reviewerKey(b)));
}

export function isDirty(saved: KbSettings, draft: KbSettings): boolean {
  return canonical(saved) !== canonical(draft);
}

/** The PUT body: the draft in full (the server replaces everything). */
export function saveBody(draft: KbSettings): KbSettings {
  return JSON.parse(canonical(draft)) as KbSettings;
}

/** The Advanced row's words, closed and open (two reviewers aren't offered yet). */
export function advancedSummary(open: boolean): string {
  return open ? "most teams never open this" : "overdue pages, rules for one page type or one page";
}

/** "Last changed by Dana Ruiz on 26 Nov 2026", or null if nobody has changed them. */
export function lastChangedText(view: KbSettingsView, locale?: string): string | null {
  if (!view.updatedAt) return null;
  const when = new Date(view.updatedAt);
  if (Number.isNaN(when.getTime())) return null;
  const date = when.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
  const who = view.updatedBy?.name;
  return who ? `Last changed by ${who} on ${date}` : `Last changed on ${date}`;
}

/** A refusal in the server's own words, else a plain fallback. */
export function saveErrorText(error: unknown): string {
  const body = (error as { body?: unknown } | null)?.body;
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    return (body as { error: string }).error;
  }
  return "Couldn't save. Try again.";
}

// ---- Reviewers by section and "Also tell" (option A, docs/design/space-admins/) ----

export interface SectionRow {
  folderId: string;
  name: string;
  pages: number;
  general: boolean;
  /** The section's own reviewers; empty when it uses the knowledge base's. */
  reviewers: KbReviewer[];
  chips: ReviewerChip[];
  /** "Uses the reviewers above (Priya Shah)" when it has none of its own, else null. */
  fallback: string | null;
}

/** The sections table, in the server's order (biggest name order, General last). */
export function sectionRows(view: KbSettingsView, draft: KbSettings): SectionRow[] {
  const above = aboveNames(view, draft.reviewers);
  return (view.sections ?? []).map((sec) => {
    const reviewers = sectionReviewersOf(draft, sec.folderId);
    return {
      folderId: sec.folderId,
      name: sec.name,
      pages: sec.pages,
      general: sec.general,
      reviewers,
      chips: reviewerChips(view, reviewers),
      fallback: reviewers.length === 0 ? `Uses the reviewers above (${above})` : null,
    };
  });
}

/** Who "the reviewers above" are, by name: the team's leads by default, else the list. */
function aboveNames(view: KbSettingsView, reviewers: KbReviewer[] | null): string {
  if (reviewers === null) {
    if (view.defaultReviewers.kind === "admins") return "workspace owners and admins";
    const names = view.defaultReviewers.people.map((p) => p.name);
    return names.length > 0 ? names.join(", ") : defaultChipLabel(view);
  }
  return reviewerChips(view, reviewers)
    .map((c) => c.label)
    .join(", ");
}

/**
 * Whether the page draws the sections table: once the knowledge base has more than one section, and also
 * when only General is left but a section list is still stored (saved or in the draft), so its reviewers,
 * who still decide approvals there, can be seen and removed.
 */
export function showSectionsTable(view: KbSettingsView, draft: KbSettings): boolean {
  const sections = view.sections ?? [];
  if (sections.length > 1) return true;
  return sections.some(
    (sec) => sectionReviewersOf(view.settings, sec.folderId).length > 0 || sectionReviewersOf(draft, sec.folderId).length > 0,
  );
}

export function sectionReviewersOf(draft: KbSettings, folderId: string): KbReviewer[] {
  return (draft.sectionReviewers ?? []).find((x) => x.folderId === folderId)?.reviewers ?? [];
}

/** The draft's section lists with one section's replaced; an empty list removes the section's own reviewers. */
export function setSectionReviewers(
  current: KbSettings["sectionReviewers"] | undefined,
  folderId: string,
  reviewers: KbReviewer[],
): KbSettings["sectionReviewers"] {
  const rest = (current ?? []).filter((x) => x.folderId !== folderId);
  return reviewers.length === 0 ? rest : [...rest, { folderId, reviewers }];
}

/** Remove one person or group from a plain list (a section's reviewers, Also tell); empty stays empty. */
export function removeFromList(list: KbReviewer[], r: KbReviewer): KbReviewer[] {
  return list.filter((x) => reviewerKey(x) !== reviewerKey(r));
}
